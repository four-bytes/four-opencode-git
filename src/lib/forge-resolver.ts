// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { runGit } from './git-utils';
import { resolveRepo } from './gh-utils';
import {
  forgejoVars,
  getForgejoRepo,
  isForgejoHost,
  remoteHostname,
} from './forgejo-utils';
import {
  encodeGitlabProjectPath,
  getGitLabProjectId,
  gitlabVars,
  hasGitlabProjectTokenFile,
  isGitLabHost,
} from './gitlab-utils';

export const BACKENDS = ['github', 'gitlab', 'forgejo'] as const;
export type Backend = (typeof BACKENDS)[number];

export function detectBackend(
  remoteUrl: string | null,
  env: Record<string, string | undefined>
): Backend | null {
  const host = remoteHostname(remoteUrl);
  if (host && (host === 'github.com' || host.endsWith('.github.com'))) return 'github';
  if (isForgejoHost(remoteUrl, env)) return 'forgejo';
  if (host === 'gitlab.com' || isGitLabHost(remoteUrl, env)) return 'gitlab';
  return null;
}

export function resolveBackend(
  remoteUrl: string | null,
  env: Record<string, string | undefined>,
  override?: Backend
): Backend | null {
  return override ?? detectBackend(remoteUrl, env);
}

export function noBackendMessage(remoteUrl: string | null): string {
  const host = remoteHostname(remoteUrl) ?? 'origin remote';
  return `No issue backend for ${host}.`;
}

const SELF_HOSTED_CACHE = new Map<string, 'forgejo' | 'gitlab' | null>();

interface ProbeResult {
  ok: boolean;
  status: number;
  data: any;
  headers: Headers;
  text: string;
}

async function probe(url: string, timeoutMs: number, signal?: AbortSignal): Promise<ProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(url, {
      redirect: 'manual',
      signal: controller.signal,
      credentials: 'omit',
    });
    const text = await res.text().catch(() => '');
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { ok: res.ok, status: res.status, data, headers: res.headers, text };
  } catch {
    return { ok: false, status: 0, data: null, headers: new Headers(), text: '' };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Current GitLab may require authentication for `/api/v4/version` and answer
 * 401. A GitLab-specific response header or body is still a GitLab signal.
 */
function isGitlabUnauthorizedSignal(result: ProbeResult): boolean {
  if (result.status !== 401) return false;
  let headerSignal = false;
  result.headers.forEach((value, name) => {
    if (/^x-gitlab(?:-|$)/i.test(name) || /gitlab/i.test(value)) headerSignal = true;
  });
  if (headerSignal) return true;
  if (/gitlab/i.test(result.text)) return true;
  const message = (result.data as any)?.message;
  return typeof message === 'string' && /^401 unauthorized$/i.test(message.trim());
}

/**
 * Bounded, read-only, credential-free detection of a self-hosted forge.
 * Gitea/Forgejo expose `/api/v1/version` ({version}), GitLab `/api/v4/version`.
 * Cached per host. Returns null when neither endpoint answers.
 */
export async function detectSelfHostedForge(
  host: string,
  signal?: AbortSignal
): Promise<'forgejo' | 'gitlab' | null> {
  const cached = SELF_HOSTED_CACHE.get(host);
  if (cached !== undefined) return cached;
  if (signal?.aborted) return null;

  let result: 'forgejo' | 'gitlab' | null = null;
  const gitea = await probe(`https://${host}/api/v1/version`, 3000, signal);
  if (gitea.ok && typeof (gitea.data as any)?.version === 'string') {
    result = 'forgejo';
  } else {
    if (signal?.aborted) return null;
    const gitlab = await probe(`https://${host}/api/v4/version`, 3000, signal);
    if (
      (gitlab.ok && typeof (gitlab.data as any)?.version === 'string') ||
      isGitlabUnauthorizedSignal(gitlab)
    ) {
      result = 'gitlab';
    }
  }
  // An aborted probe proves nothing: never cache its null.
  if (!signal?.aborted) SELF_HOSTED_CACHE.set(host, result);
  return result;
}

/** `FORGEJO_*`/`GITLAB_*` from secrets.env merged under the real environment. */
export function forgeEnv(
  env: Record<string, string | undefined> = process.env
): Record<string, string | undefined> {
  const base = env === process.env ? env : { ...process.env, ...env };
  return { ...base, ...forgejoVars(base), ...gitlabVars(base) };
}

/**
 * Sync detection first (configured host entries from env + secrets.env); then
 * a per-repo GitLab token file; then the bounded, read-only, credential-free
 * self-hosted probe (on by default, cached per host). The token file marks the
 * repo as GitLab; the origin remote still supplies the host.
 */
export async function resolveBackendWithSelfHosted(
  remoteUrl: string | null,
  env: Record<string, string | undefined>,
  override?: Backend,
  signal?: AbortSignal,
  cwd?: string
): Promise<Backend | null> {
  const backend = resolveBackend(remoteUrl, forgeEnv(env), override);
  if (backend) return backend;
  if (cwd && hasGitlabProjectTokenFile(cwd, env)) return 'gitlab';
  const host = remoteHostname(remoteUrl);
  if (!host) return null;
  return detectSelfHostedForge(host, signal);
}

export async function getRemoteUrl(cwd: string): Promise<string | null> {
  try {
    const url = await runGit(['remote', 'get-url', 'origin'], cwd);
    return url || null;
  } catch {
    return null;
  }
}

export interface ForgeBackendResolution {
  backend: Backend | null;
  remoteUrl: string | null;
}

/**
 * Shared backend resolution for every forge tool: reads the origin remote and
 * applies the one detection order (host entries → repo token file → probe).
 */
export async function resolveForgeBackend(
  cwd: string,
  opts: {
    backend?: Backend;
    signal?: AbortSignal;
    env?: Record<string, string | undefined>;
  } = {}
): Promise<ForgeBackendResolution> {
  const remoteUrl = await getRemoteUrl(cwd);
  const backend = await resolveBackendWithSelfHosted(
    remoteUrl,
    opts.env ?? process.env,
    opts.backend,
    opts.signal,
    cwd
  );
  return { backend, remoteUrl };
}

export interface ForgeContext {
  backend: Backend;
  remoteUrl: string | null;
  hostname: string | null;
  /** owner/repo (github/forgejo) or url-encoded group/subgroup/project (gitlab). */
  repo: string | null;
}

export type ForgeContextResult =
  | { ok: true; ctx: ForgeContext }
  | { ok: false; message: string };

export async function resolveForgeContext(
  cwd: string,
  opts: { backend?: Backend; repo?: string; signal?: AbortSignal } = {}
): Promise<ForgeContextResult> {
  const { backend, remoteUrl } = await resolveForgeBackend(cwd, {
    backend: opts.backend,
    signal: opts.signal,
  });
  if (!backend) return { ok: false, message: noBackendMessage(remoteUrl) };

  let repo = opts.repo ?? null;
  if (!repo) {
    try {
      if (backend === 'github') repo = await resolveRepo(undefined, cwd, opts.signal);
      else if (backend === 'forgejo') repo = await getForgejoRepo(cwd);
      else repo = await getGitLabProjectId(cwd);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, message: `Could not resolve repository: ${msg}` };
    }
  }
  if (!repo) {
    return { ok: false, message: `Could not determine ${backend} repository from origin remote.` };
  }
  // GitLab API paths need the full path encoded (`group/subgroup/project`).
  if (backend === 'gitlab') repo = encodeGitlabProjectPath(repo);

  return { ok: true, ctx: { backend, remoteUrl, hostname: remoteHostname(remoteUrl), repo } };
}
