// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { logDebugEvent } from './debug-logger';
import { originUrl, parseConfiguredHost, remoteHostname } from './forge-hosts';
import { warnOnce } from './plugin-log';
import { globalSecretsPath, isGroupOrWorldReadable, secretVars } from './secrets';

export interface GitLabConfig {
  token: string;
  /** API base (scheme + host[:port][/subpath]) — always taken from the configured entry. */
  host: string;
}

/**
 * Result of resolving GitLab config. `ok: false` carries a one-line message the
 * tool returns verbatim — it names host and variable, never a value.
 */
export type GitLabConfigResult =
  | { ok: true; config: GitLabConfig }
  | { ok: false; message: string };

export interface GitLabApiResult {
  ok: boolean;
  status: number;
  data: any;
  error?: string;
}

export interface GitLabApiInit {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: object;
  /** Abort the request after this many ms (no limit when unset). */
  timeoutMs?: number;
  /** Abort the request with the caller. */
  signal?: AbortSignal;
}

/** One configured host: `GITLAB_HOST[_<LABEL>]` + `GITLAB_TOKEN[_<LABEL>]`. */
export interface GitLabHostEntry {
  /** `''` for the unlabelled pair (or the bare-token default), else the `<LABEL>` suffix. */
  label: string;
  /** Lowercase hostname, the only thing matched against the origin remote. */
  hostname: string;
  /** API base built from the configured value. */
  base: string;
  token?: string;
}

const HOST_KEY = /^GITLAB_HOST(?:_([A-Z0-9_]+))?$/;
const TOKEN_KEY = /^GITLAB_TOKEN(?:_([A-Z0-9_]+))?$/;

const hostVar = (label: string) => (label ? `GITLAB_HOST_${label}` : 'GITLAB_HOST');
const tokenVar = (label: string) => (label ? `GITLAB_TOKEN_${label}` : 'GITLAB_TOKEN');

/**
 * Collect configured hosts from `GITLAB_*` variables. Pure — exported for tests.
 *
 * A bare `GITLAB_TOKEN` without any `GITLAB_HOST[_<LABEL>]` is the documented
 * gitlab.com default and becomes one entry for `https://gitlab.com` only. A
 * labelled token without its host, and an unparseable host value, are returned
 * as `warnings` (variable names only).
 */
export function collectGitLabHosts(vars: Record<string, string | undefined>): {
  entries: GitLabHostEntry[];
  warnings: string[];
} {
  const entries: GitLabHostEntry[] = [];
  const warnings: string[] = [];

  for (const [key, value] of Object.entries(vars)) {
    const m = key.match(HOST_KEY);
    if (!m || value === undefined) continue;
    const label = m[1] ?? '';
    const parsed = parseConfiguredHost(value);
    if (!parsed) {
      warnings.push(`${key} is not a valid host — ignored`);
      continue;
    }
    entries.push({ label, ...parsed, token: vars[tokenVar(label)] || undefined });
  }

  // Documented default: a bare token with no host at all belongs to gitlab.com.
  const bareToken = vars.GITLAB_TOKEN;
  if (bareToken && vars.GITLAB_HOST === undefined) {
    entries.push({
      label: '',
      hostname: 'gitlab.com',
      base: 'https://gitlab.com',
      token: bareToken,
    });
  }

  for (const [key, value] of Object.entries(vars)) {
    const m = key.match(TOKEN_KEY);
    if (!m || !value) continue;
    const label = m[1] ?? '';
    // The bare token has the gitlab.com default; only labelled tokens can be orphaned.
    if (label !== '' && vars[hostVar(label)] === undefined) {
      warnings.push(`${key} has no ${hostVar(label)} — the token is never sent`);
    }
  }

  return { entries, warnings };
}

/**
 * Pick the token for a remote. Pure — exported for tests. The token is only ever
 * paired with the base of the entry whose hostname equals the remote's.
 */
export function resolveGitLabConfig(
  remoteUrl: string | null,
  vars: Record<string, string | undefined>,
  secretsPath = '~/.config/four-git/secrets.env'
): GitLabConfigResult {
  const hostname = remoteHostname(remoteUrl);
  if (!hostname) {
    return { ok: false, message: 'GitLab not configured (no origin remote with a host)' };
  }

  const matches = collectGitLabHosts(vars).entries.filter((e) => e.hostname === hostname);

  if (matches.length === 0) {
    return {
      ok: false,
      message: `No GitLab token for ${hostname} (set GITLAB_HOST_<NAME>=${hostname} + GITLAB_TOKEN_<NAME> in ${secretsPath})`,
    };
  }
  if (matches.length > 1) {
    const names = matches.map((e) => hostVar(e.label)).join(', ');
    return {
      ok: false,
      message: `GitLab host ${hostname} configured more than once (${names}) — keep one`,
    };
  }

  const entry = matches[0]!;
  if (!entry.token) {
    return { ok: false, message: `No GitLab token for ${hostname} (set ${tokenVar(entry.label)})` };
  }
  return { ok: true, config: { token: entry.token, host: entry.base } };
}

/** `GITLAB_*` from the secrets file, real environment on top. Private object. */
export function gitlabVars(
  env: Record<string, string | undefined> = process.env
): Record<string, string> {
  return secretVars('GITLAB_', env);
}

/** Whether the remote's hostname is a configured GitLab host (token or not). */
export function isGitLabHost(
  remoteUrl: string | null,
  vars: Record<string, string | undefined>
): boolean {
  const hostname = remoteHostname(remoteUrl);
  if (!hostname) return false;
  return collectGitLabHosts(vars).entries.some((e) => e.hostname === hostname);
}

/**
 * Resolve the GitLab config for the repo at `cwd`: origin hostname → the one
 * configured entry with that hostname → its token and base. Sources, lowest
 * priority first: `~/.config/four-git/secrets.env`, then the real environment.
 */
export function getGitLabConfig(
  cwd?: string,
  env: Record<string, string | undefined> = process.env
): GitLabConfigResult {
  const path = globalSecretsPath(env);
  if (isGroupOrWorldReadable(path)) {
    warnOnce('gitlab.secrets.mode', `${path} is readable by group/others — chmod 600 it`);
  }

  const vars = gitlabVars(env);
  for (const warning of collectGitLabHosts(vars).warnings) {
    warnOnce(`gitlab.config:${warning}`, warning);
  }

  const result = resolveGitLabConfig(cwd ? originUrl(cwd) : null, vars, path);
  if (!result.ok) logDebugEvent('gitlab.config.missing', { reason: result.message });
  return result;
}

/**
 * Full GitLab project path from a remote URL, without `.git` and without the
 * configured base subpath: nested groups (`group/subgroup/project`) are kept
 * whole. Handles `https://host/a/b/c.git`, `ssh://git@host:2222/a/b/c.git` and
 * `git@host:a/b/c.git`. Returns null when fewer than two segments exist.
 * Exported for testing.
 */
export function gitlabProjectFromRemoteUrl(
  remoteUrl: string | null,
  baseUrl?: string
): string | null {
  if (!remoteUrl) return null;
  const trimmed = remoteUrl.trim();
  let rawPath: string;
  if (trimmed.includes('://')) {
    try {
      rawPath = new URL(trimmed).pathname;
    } catch {
      return null;
    }
  } else {
    const scp = trimmed.match(/^[^@]+@[^:]+:(.+)$/);
    if (!scp) return null;
    rawPath = scp[1]!;
  }

  let path = rawPath.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '');
  if (baseUrl) {
    try {
      const basePath = new URL(baseUrl).pathname.replace(/^\/+/, '').replace(/\/+$/, '');
      if (basePath && (path === basePath || path.startsWith(`${basePath}/`))) {
        path = path.slice(basePath.length).replace(/^\/+/, '');
      }
    } catch {
      // An unparseable base URL cannot strip a subpath; keep the remote path.
    }
  }

  const parts = path.split('/').filter((p) => p !== '');
  if (parts.length < 2) return null;
  // Decode each segment so the caller encodes exactly once.
  return parts
    .map((p) => {
      try {
        return decodeURIComponent(p);
      } catch {
        return p;
      }
    })
    .join('/');
}

/**
 * Encode a project path for the GitLab API (`group/sub/project` →
 * `group%2Fsub%2Fproject`). A numeric project id and an already-encoded path
 * (no literal `/`) are returned unchanged. Exported for testing.
 */
export function encodeGitlabProjectPath(project: string): string {
  if (!project.includes('/')) return project;
  let decoded = project;
  try {
    decoded = decodeURIComponent(project);
  } catch {
    // Keep the input when it is not valid percent-encoding.
  }
  return encodeURIComponent(decoded);
}

/** `group%2Fsub%2Fproject` → `group/sub/project`; never throws. */
export function decodeGitlabProjectPath(project: string): string {
  try {
    return decodeURIComponent(project);
  } catch {
    return project;
  }
}

/** Full project path from the current repo's origin, or null. */
export function gitlabProjectFromRemote(cwd: string): string | null {
  const url = originUrl(cwd);
  if (!url) return null;
  const hostname = remoteHostname(url);
  let base: string | undefined;
  if (hostname) {
    const entry = collectGitLabHosts(gitlabVars()).entries.find((e) => e.hostname === hostname);
    base = entry?.base;
  }
  return gitlabProjectFromRemoteUrl(url, base);
}

/** Get project ID (url-encoded full path) from current repo's remote origin */
export async function getGitLabProjectId(cwd: string): Promise<string | null> {
  const path = gitlabProjectFromRemote(cwd);
  return path ? encodeGitlabProjectPath(path) : null;
}

/** Call GitLab v4 API. `path` starts with `projects/...`. */
export async function gitlabApi(
  path: string,
  config: GitLabConfig,
  init?: GitLabApiInit
): Promise<GitLabApiResult> {
  const url = `${config.host}/api/v4/${path}`;

  try {
    const headers: Record<string, string> = {
      'PRIVATE-TOKEN': config.token,
      Accept: 'application/json',
    };

    const opts: RequestInit = {
      method: init?.method ?? 'GET',
      headers,
      // Never follow a redirect: the token must reach only the configured host.
      redirect: 'manual',
    };
    const signals = [init?.signal, init?.timeoutMs !== undefined ? AbortSignal.timeout(init.timeoutMs) : undefined].filter(
      (s): s is AbortSignal => s !== undefined
    );
    if (signals.length > 0) opts.signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);
    if (init?.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(init.body);
    }

    const response = await fetch(url, opts);
    if (response.status >= 300 && response.status < 400) {
      return {
        ok: false,
        status: response.status,
        data: null,
        error: `HTTP ${response.status} redirect to ${response.headers.get('location') ?? '?'} not followed — fix GITLAB_HOST`,
      };
    }
    const data = await response.json().catch(() => null);

    return {
      ok: response.ok,
      status: response.status,
      data,
      error: response.ok ? undefined : (data as any)?.message || `HTTP ${response.status}`,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
