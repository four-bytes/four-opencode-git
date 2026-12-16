// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * Authentication for git commands that talk to a remote (#124): fetch, pull,
 * push. Never through the user's credential-helper chain, so no browser or
 * OAuth window can open.
 *
 * - The credential helpers are switched off (`-c credential.helper=`), terminal
 *   prompts too (`GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`).
 * - An https remote whose origin (scheme + host + port) equals a configured
 *   Forgejo or GitLab host gets that host's token through `GIT_ASKPASS`: a tiny
 *   script that prints a value from the child's environment. The token is never
 *   in argv, never in `.git/config`, never in a URL.
 * - github.com over https uses `gh auth git-credential` (non-interactive), so
 *   the token stays with the gh CLI.
 * - Redirects are not followed (`http.followRedirects=false`): the token reaches
 *   only the configured host (#15).
 * - ssh remotes are left to ssh as before; any other https host gets no token.
 */

import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { forgejoVars, resolveForgejoConfig } from './forgejo-utils';
import { gitlabVars, resolveGitLabConfig } from './gitlab-utils';

export type GitAuthMode = 'ssh' | 'token' | 'gh' | 'none';

export interface GitAuthPlan {
  mode: GitAuthMode;
  /** `forgejo` / `gitlab` for a token, else null. */
  forge: 'forgejo' | 'gitlab' | null;
  /** Lowercase host the credentials are for, null for ssh/none. */
  host: string | null;
  /** Global `-c` options, placed before the git subcommand. */
  configArgs: string[];
  /** Extra environment for the git child process only. */
  env: Record<string, string>;
  /** Secret to redact from any output, '' when none. */
  secret: string;
}

/** Always set: no helper chain, no askpass program from config, no redirect. */
const BASE_ARGS = ['-c', 'credential.helper=', '-c', 'core.askPass=', '-c', 'http.followRedirects=false'];
/**
 * Always set: no prompt of any kind. An empty `GIT_ASKPASS` stops git from falling back to
 * `core.askPass` or an inherited `SSH_ASKPASS`; ssh itself is told never to ask either.
 */
const BASE_ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
  GIT_ASKPASS: '',
  SSH_ASKPASS: '',
  SSH_ASKPASS_REQUIRE: 'never',
};

/** True for a value git would read as an option (argument injection), e.g. `--upload-pack=x`. */
export function looksLikeOption(value: string): boolean {
  return value.startsWith('-');
}

const ASKPASS_USER = 'FOUR_GIT_ASKPASS_USER';
const ASKPASS_PASS = 'FOUR_GIT_ASKPASS_PASS';

/** `https://Host:443/x` → `https://host` (default port dropped), null for non-https. */
function httpsOrigin(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || !u.hostname) return null;
    return `https://${u.hostname.toLowerCase()}${u.port && u.port !== '443' ? `:${u.port}` : ''}`;
  } catch {
    return null;
  }
}

/**
 * Pure: which credentials a remote URL gets. `vars` are the `FORGEJO_*` and
 * `GITLAB_*` variables (secrets file + environment). Exported for tests.
 */
export function planGitAuth(
  remoteUrl: string | null,
  vars: { forgejo: Record<string, string | undefined>; gitlab: Record<string, string | undefined> },
  askpassPath: string
): GitAuthPlan {
  const plain = (mode: GitAuthMode, host: string | null = null): GitAuthPlan => ({
    mode,
    forge: null,
    host,
    configArgs: [...BASE_ARGS],
    env: { ...BASE_ENV },
    secret: '',
  });

  const url = (remoteUrl ?? '').trim();
  if (url === '') return plain('none');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url) || /^ssh:\/\//i.test(url)) {
    // scp-like `git@host:o/r.git`, `ssh://…`, local paths: not ours to authenticate.
    return plain(/^(?:ssh:\/\/|[^/@]+@[^:/]+:)/i.test(url) ? 'ssh' : 'none');
  }

  const origin = httpsOrigin(url);
  // http:// never gets a token; credentials already in the URL are left alone.
  if (origin === null || /^https:\/\/[^/]*@/i.test(url)) return plain('none');
  const host = new URL(origin).hostname;

  if (host === 'github.com') {
    const p = plain('gh', host);
    p.configArgs.push('-c', 'credential.https://github.com.helper=!gh auth git-credential');
    return p;
  }

  for (const forge of ['forgejo', 'gitlab'] as const) {
    const resolved =
      forge === 'forgejo' ? resolveForgejoConfig(url, vars.forgejo) : resolveGitLabConfig(url, vars.gitlab);
    if (!resolved.ok) continue;
    // Same origin only: scheme https, same host and port as the configured entry.
    if (httpsOrigin(resolved.config.host) !== origin) continue;
    return {
      mode: 'token',
      forge,
      host,
      configArgs: [...BASE_ARGS, '-c', `core.askPass=${askpassPath}`],
      env: {
        ...BASE_ENV,
        GIT_ASKPASS: askpassPath,
        [ASKPASS_USER]: 'oauth2',
        [ASKPASS_PASS]: resolved.config.token,
      },
      secret: resolved.config.token,
    };
  }
  return plain('none', host);
}

/** The askpass script content: answers from the child's environment only. */
export const ASKPASS_SCRIPT = `#!/bin/sh
case "$1" in
  Username*) printf '%s\\n' "$${ASKPASS_USER}" ;;
  *) printf '%s\\n' "$${ASKPASS_PASS}" ;;
esac
`;

let askpassFile: string | null = null;
let cleanupRegistered = false;

/**
 * Writes the askpass script once per process into a private temp dir (0700) and
 * reuses it; the dir is removed when the process exits (see `cleanupAskpass`).
 */
export function askpassPath(): string {
  if (askpassFile && existsSync(askpassFile)) return askpassFile;
  const dir = mkdtempSync(join(tmpdir(), 'four-git-askpass-'));
  chmodSync(dir, 0o700);
  const file = join(dir, 'askpass.sh');
  writeFileSync(file, ASKPASS_SCRIPT, { mode: 0o700 });
  askpassFile = file;
  if (!cleanupRegistered) {
    cleanupRegistered = true;
    process.once('exit', cleanupAskpass);
  }
  return file;
}

/** Removes the askpass dir; the next `askpassPath()` writes a fresh one. */
export function cleanupAskpass(): void {
  if (!askpassFile) return;
  rmSync(dirname(askpassFile), { recursive: true, force: true });
  askpassFile = null;
}

/** URL of `remote` (push URL when `push`), or null. */
export async function remoteUrl(cwd: string, remote: string, push = false): Promise<string | null> {
  if (looksLikeOption(remote)) return null;
  const proc = Bun.spawn(['git', 'remote', 'get-url', ...(push ? ['--push'] : []), remote], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const code = await proc.exited;
  if (code !== 0) return null;
  return (await new Response(proc.stdout).text()).trim() || null;
}

/** Plan for a remote of the repo at `cwd`, reading the configured hosts. */
export async function gitAuthFor(cwd: string, remote: string, push = false): Promise<GitAuthPlan> {
  // A URL given in place of a remote name is planned for itself.
  const direct = !looksLikeOption(remote) && (/^[a-z][a-z0-9+.-]*:\/\//i.test(remote) || /^[^/@\s]+@[^:/\s]+:/.test(remote));
  const url = (await remoteUrl(cwd, remote, push)) ?? (direct ? remote : null);
  return planGitAuth(url, { forgejo: forgejoVars(), gitlab: gitlabVars() }, askpassPath());
}

export interface GitResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
  /** stdout went over its cap: the child was killed, `stdout` holds the first bytes only. */
  truncated?: boolean;
}

/** Caps on what a git child may write; above them it is killed and the rest is dropped. */
export interface OutputCaps {
  /** Default 8 MiB. */
  maxStdoutBytes?: number;
  /** Default 64 KiB (a remote can fill stderr with `remote:` lines). */
  maxStderrBytes?: number;
}

const DEFAULT_MAX_STDOUT = 8 * 1024 * 1024;
const DEFAULT_MAX_STDERR = 64 * 1024;

interface Capture {
  chunks: Uint8Array[];
  bytes: number;
  truncated: boolean;
  reader: ReadableStreamDefaultReader<Uint8Array>;
}

/** Reads `stream` until it ends or `max` bytes are held; calls `onOverflow` once at the cap. */
async function capture(c: Capture, max: number, onOverflow: () => void): Promise<void> {
  try {
    for (;;) {
      const { done, value } = await c.reader.read();
      if (done) return;
      if (c.bytes + value.byteLength > max) {
        c.chunks.push(value.subarray(0, max - c.bytes));
        c.bytes = max;
        c.truncated = true;
        onOverflow();
        return;
      }
      c.chunks.push(value);
      c.bytes += value.byteLength;
    }
  } catch {
    // Stream cancelled or broken: keep what was read.
  }
}

const decode = (c: Capture) => new TextDecoder().decode(Buffer.concat(c.chunks));

/**
 * Redacts `secret`, including a cut-off start of it at the very end of a truncated text,
 * so a cap can never expose part of a token.
 */
function redactTruncated(text: string, secret: string): string {
  let out = redact(text, secret);
  if (!secret) return out;
  for (let n = Math.min(secret.length - 1, out.length); n >= 4; n--) {
    if (out.endsWith(secret.slice(0, n))) return `${out.slice(0, -n)}***`;
  }
  return out;
}

/** Replace every occurrence of `secret` (if any) with `***`. */
export function redact(text: string, secret: string): string {
  return secret ? text.split(secret).join('***') : text;
}

/** Network git commands are killed after this long, so a dead host never hangs a tool. */
export const GIT_NETWORK_TIMEOUT_MS = 120_000;

/**
 * Runs `git <configArgs> <args>` with the plan's environment. Never throws on a
 * non-zero exit; output is trimmed and redacted. Killed after `timeoutMs`, or as soon
 * as stdout or stderr goes over its cap (`truncated` then says so for stdout).
 */
export async function runGitAuthed(
  args: string[],
  cwd: string,
  plan: GitAuthPlan,
  timeoutMs = GIT_NETWORK_TIMEOUT_MS,
  caps: OutputCaps = {}
): Promise<GitResult> {
  const proc = Bun.spawn(['git', ...plan.configArgs, ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
    env: { ...process.env, ...plan.env },
  });
  const out: Capture = { chunks: [], bytes: 0, truncated: false, reader: proc.stdout.getReader() };
  const err: Capture = { chunks: [], bytes: 0, truncated: false, reader: proc.stderr.getReader() };

  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: (why: 'timeout' | 'overflow') => void = () => {};
  const stopped = new Promise<'timeout' | 'overflow'>((resolve) => {
    stop = (why) => {
      proc.kill();
      resolve(why);
    };
    timer = setTimeout(() => stop('timeout'), timeoutMs);
  });
  // Race, not await: a helper child (git-remote-https) may keep the pipes open after the kill.
  const done = await Promise.race([
    Promise.all([
      proc.exited,
      capture(out, caps.maxStdoutBytes ?? DEFAULT_MAX_STDOUT, () => stop('overflow')),
      capture(err, caps.maxStderrBytes ?? DEFAULT_MAX_STDERR, () => stop('overflow')),
    ]),
    stopped,
  ]);
  clearTimeout(timer);
  if (done === 'timeout' || done === 'overflow') {
    // Stop reading: whatever is still buffered or still coming is dropped.
    out.reader.cancel().catch(() => {});
    err.reader.cancel().catch(() => {});
  }
  if (done === 'timeout') {
    return { ok: false, code: -1, stdout: '', stderr: `timed out after ${Math.round(timeoutMs / 1000)}s` };
  }
  const code = done === 'overflow' ? -1 : done[0];
  const stderr = redactTruncated(decode(err).trim(), plan.secret);
  return {
    ok: code === 0 && !out.truncated && !err.truncated,
    code,
    stdout: redactTruncated(decode(out).trim(), plan.secret),
    stderr: out.truncated ? `output over ${caps.maxStdoutBytes ?? DEFAULT_MAX_STDOUT} bytes — stopped` : stderr,
    ...(out.truncated ? { truncated: true } : {}),
  };
}

/** One-line description for tool output, e.g. `token for git.example.com`. */
export function describeAuth(plan: GitAuthPlan): string {
  switch (plan.mode) {
    case 'token':
      return `${plan.forge} token for ${plan.host}`;
    case 'gh':
      return 'gh credentials for github.com';
    case 'ssh':
      return 'ssh';
    default:
      return plan.host ? `no credentials for ${plan.host}` : 'no credentials';
  }
}
