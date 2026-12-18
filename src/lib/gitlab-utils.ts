// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { clientTokenDir, resolveClientProfile, type ClientProfile } from './client-profile';
import { logDebugEvent } from './debug-logger';
import { originUrl, parseConfiguredHost, remoteHostname } from './forge-hosts';
import { warnOnce } from './plugin-log';
import { globalSecretsPath, isGroupOrWorldReadable, secretVars } from './secrets';

export interface GitLabConfig {
  token: string;
  /** API base (scheme + host[:port][/subpath]) — from the configured entry, never a token file. */
  host: string;
}

/**
 * Result of resolving GitLab config. `ok: false` carries a one-line message the
 * tool returns verbatim — it names host, variable or file, never a value.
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
const PROJECT_TOKEN_FILE = /^gitlab(?:-[a-z0-9_]+)?\.token$/;

const hostVar = (label: string) => (label ? `GITLAB_HOST_${label}` : 'GITLAB_HOST');
const tokenVar = (label: string) => (label ? `GITLAB_TOKEN_${label}` : 'GITLAB_TOKEN');

/**
 * Per-repo GitLab token file name: `gitlab-<label>.token` with the host entry's
 * label lowercased (`GITLAB_HOST_SCALE` → `gitlab-scale.token`), or
 * `gitlab.token` for the unlabelled `GITLAB_HOST`/bare-token entry.
 * Exported for tests and documentation.
 */
export function gitlabProjectTokenFilename(label: string): string {
  return label ? `gitlab-${label.toLowerCase()}.token` : 'gitlab.token';
}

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

type GitLabHostMatch =
  | { ok: true; entry: GitLabHostEntry }
  | { ok: false; kind: 'no-origin' | 'no-host-entry' | 'multiple'; message: string };

/**
 * Match the origin remote's hostname to exactly one configured host entry.
 * Pure. The base URL always comes from that entry.
 */
function matchGitLabHost(
  remoteUrl: string | null,
  vars: Record<string, string | undefined>,
  secretsPath: string
): GitLabHostMatch {
  const hostname = remoteHostname(remoteUrl);
  if (!hostname) {
    return { ok: false, kind: 'no-origin', message: 'GitLab not configured (no origin remote with a host)' };
  }

  const matches = collectGitLabHosts(vars).entries.filter((e) => e.hostname === hostname);

  if (matches.length === 0) {
    return {
      ok: false,
      kind: 'no-host-entry',
      message: `No GitLab token for ${hostname} (set GITLAB_HOST_<NAME>=${hostname} + GITLAB_TOKEN_<NAME> in ${secretsPath})`,
    };
  }
  if (matches.length > 1) {
    const names = matches.map((e) => hostVar(e.label)).join(', ');
    return {
      ok: false,
      kind: 'multiple',
      message: `GitLab host ${hostname} configured more than once (${names}) — keep one`,
    };
  }

  return { ok: true, entry: matches[0]! };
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
  const match = matchGitLabHost(remoteUrl, vars, secretsPath);
  if (!match.ok) return { ok: false, message: match.message };

  const entry = match.entry;
  if (!entry.token) {
    return { ok: false, message: `No GitLab token for ${entry.hostname} (set ${tokenVar(entry.label)})` };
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

/** Git worktree root for `cwd`, falling back to `cwd` when git cannot answer. */
function repoRoot(cwd: string): string {
  try {
    const result = Bun.spawnSync(['git', 'rev-parse', '--show-toplevel'], {
      cwd,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (result.exitCode === 0) {
      const top = result.stdout.toString().trim();
      if (top) return top;
    }
  } catch {
    // Fall back to the directory itself.
  }
  return cwd;
}

/** One `git rev-parse <arg>` run in `cwd`, or null when git cannot answer. */
function revParse(cwd: string, arg: string): string | null {
  try {
    const result = Bun.spawnSync(['git', 'rev-parse', arg], {
      cwd,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (result.exitCode === 0) {
      const value = result.stdout.toString().trim();
      if (value) return value;
    }
  } catch {
    // No answer from git.
  }
  return null;
}

/** Resolve symlinks when the path exists, else return the resolved path. */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Whether `root` shares the repository's common dir `common`. */
function isWorktreeOfCommon(root: string, common: string): boolean {
  const expected = realPath(common);
  const commonDir = revParse(root, '--git-common-dir');
  return !!commonDir && realPath(resolve(root, commonDir)) === expected;
}

/**
 * Whether `root` is the main checkout sharing `common`: its git dir and common
 * dir both resolve to `common`. Rejects linked worktrees (git dir differs) and
 * unrelated checkouts (e.g. a `core.worktree` hint pointing elsewhere), so
 * token lookup never reads another checkout's `.local/`.
 */
function isMainCheckoutFor(root: string, common: string): boolean {
  if (!isWorktreeOfCommon(root, common)) return false;
  const gitDir = revParse(root, '--git-dir');
  return !!gitDir && realPath(resolve(root, gitDir)) === realPath(common);
}

/** Absolute git common directory for `cwd`, or null when git cannot answer. */
function gitCommonDir(cwd: string): string | null {
  const common = revParse(cwd, '--git-common-dir');
  return common ? resolve(cwd, common) : null;
}

/**
 * Main worktree root for `cwd`: the first `worktree <path>` entry from
 * `git worktree list --porcelain` (main checkout first; bare blocks skipped;
 * a relocated git dir misreported as main is skipped too). With
 * `git init --separate-git-dir` git only records the main checkout in
 * `core.worktree` or the `<common>/gitdir` backlink (`git worktree repair`),
 * so those are checked before relying on the common dir's parent. Falls back
 * to the parent of `--git-common-dir`, then `cwd`. In a linked worktree it is
 * the main checkout, where gitignored `.local/` token files live.
 */
function mainWorktreeRoot(cwd: string): string {
  const common = gitCommonDir(cwd);

  if (common) {
    try {
      const config = Bun.spawnSync(
        ['git', `--git-dir=${common}`, 'config', '--get', 'core.worktree'],
        { cwd, stdout: 'pipe', stderr: 'pipe' }
      );
      if (config.exitCode === 0) {
        const value = config.stdout.toString().trim();
        const root = value ? resolve(common, value) : '';
        if (root && isMainCheckoutFor(root, common)) return root;
      }
    } catch {
      // No usable core.worktree hint.
    }
    try {
      const raw = readFileSync(join(common, 'gitdir'), 'utf-8').trim();
      if (raw) {
        const target = resolve(common, raw);
        const root = basename(target) === '.git' ? dirname(target) : target;
        if (isMainCheckoutFor(root, common)) return root;
      }
    } catch {
      // No backlink file.
    }
  }

  try {
    const result = Bun.spawnSync(['git', 'worktree', 'list', '--porcelain'], {
      cwd,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (result.exitCode === 0) {
      for (const block of result.stdout.toString().split(/\r?\n\r?\n/)) {
        const lines = block.split(/\r?\n/);
        const entry = lines.find((line) => line.startsWith('worktree '));
        if (!entry) continue;
        if (lines.some((line) => line.trim() === 'bare')) continue;
        const path = entry.slice('worktree '.length).trim();
        if (!path) continue;
        const abs = resolve(cwd, path);
        if (common && isMainCheckoutFor(abs, common)) return abs;
      }
    }
  } catch {
    // Fall through to --git-common-dir.
  }
  if (common) {
    const parent = dirname(common);
    if (isMainCheckoutFor(parent, common)) return parent;
  }
  return cwd;
}

/**
 * Roots searched for per-repo token files, in precedence order: the worktree
 * root first, then the main worktree root (only when it differs). `.local/` is
 * gitignored, so a linked worktree normally reads the main checkout's token.
 */
function tokenRoots(cwd: string): string[] {
  const root = repoRoot(cwd);
  const common = gitCommonDir(cwd);
  const main = mainWorktreeRoot(cwd);
  const roots: string[] = [];
  if (!common || isWorktreeOfCommon(root, common)) roots.push(root);
  if (main !== root) roots.push(main);
  return roots.length > 0 ? roots : [cwd];
}

type ProjectTokenRead =
  | { kind: 'none' }
  | { kind: 'ok'; token: string }
  | { kind: 'error'; message: string };

function listProjectTokenFilesIn(root: string, profile: ClientProfile): string[] {
  const dir = join(root, clientTokenDir(profile));
  try {
    return readdirSync(dir)
      .filter((name) => PROJECT_TOKEN_FILE.test(name))
      .sort();
  } catch {
    return [];
  }
}

function listProjectTokenFilesInRoots(roots: string[], profile: ClientProfile): string[] {
  for (const root of roots) {
    const names = listProjectTokenFilesIn(root, profile);
    if (names.length > 0) return names;
  }
  return [];
}

/**
 * Candidate per-repo GitLab token files in `<repo-root>/.local/<client>`:
 * `gitlab.token` and `gitlab-<label>.token`, sorted. `<client>` is the selected
 * profile (`claude` or `opencode`, default `opencode`). In a linked worktree
 * the worktree root is searched first, then the main worktree root. Missing
 * directories, unreadable paths and an invalid `FOUR_GIT_CLIENT` yield an
 * empty list.
 */
export function listGitlabProjectTokenFiles(
  cwd: string,
  env: Record<string, string | undefined> = process.env
): string[] {
  const client = resolveClientProfile(env);
  if (!client.ok) return [];
  return listProjectTokenFilesInRoots(tokenRoots(cwd), client.profile);
}

/**
 * Whether the repo has any per-repo GitLab token file. Used by backend
 * detection: the file marks the repo as GitLab, the origin remote supplies the
 * host and the token is only ever paired with that host.
 */
export function hasGitlabProjectTokenFile(
  cwd: string,
  env: Record<string, string | undefined> = process.env
): boolean {
  return listGitlabProjectTokenFiles(cwd, env).length > 0;
}

/**
 * Read a token file at `path`. Refuses group- or world-accessible files and
 * names only the file path, never the token value.
 */
function readGitlabProjectTokenFile(path: string): ProjectTokenRead {
  let stats;
  try {
    stats = statSync(path);
  } catch (err: any) {
    if (err?.code === 'ENOENT') return { kind: 'none' };
    return { kind: 'error', message: `Cannot read GitLab token file ${path}` };
  }

  if (!stats.isFile()) {
    return { kind: 'error', message: `GitLab token file ${path} is not a regular file` };
  }
  if ((stats.mode & 0o077) !== 0) {
    return {
      kind: 'error',
      message: `Refusing GitLab token file ${path}: group/world permissions — chmod 600 it`,
    };
  }

  let raw: string;
  try {
    raw = readFileSync(path, 'utf-8');
  } catch {
    return { kind: 'error', message: `Cannot read GitLab token file ${path}` };
  }

  const token = raw.trim();
  if (!token) {
    return { kind: 'error', message: `GitLab token file ${path} is empty` };
  }
  if (/\s/.test(token)) {
    return { kind: 'error', message: `GitLab token file ${path} must hold one token (no whitespace)` };
  }

  return { kind: 'ok', token };
}

/** Read `<repo-root>/.local/<client>/gitlab-<label>.token` and fall back to the main worktree root. */
function readGitlabProjectToken(
  roots: string[],
  profile: ClientProfile,
  label: string
): ProjectTokenRead {
  for (const root of roots) {
    const path = join(root, clientTokenDir(profile), gitlabProjectTokenFilename(label));
    const read = readGitlabProjectTokenFile(path);
    if (read.kind !== 'none') return read;
  }
  return { kind: 'none' };
}

/**
 * Read a per-repo token without a host-entry label: `gitlab.token` is accepted
 * directly; a single `gitlab-<label>.token` is accepted when it is the only
 * candidate. Several labelled files are refused — never guess which host/token
 * pair was meant. The worktree root wins over the main worktree root.
 */
function readGitlabProjectTokenWithoutLabel(
  roots: string[],
  profile: ClientProfile
): ProjectTokenRead {
  for (const root of roots) {
    const dir = join(root, clientTokenDir(profile));
    const names = listProjectTokenFilesIn(root, profile);
    if (names.length === 0) continue;

    if (names.includes('gitlab.token')) {
      const read = readGitlabProjectTokenFile(join(dir, 'gitlab.token'));
      if (read.kind !== 'none') return read;
      continue;
    }
    if (names.length > 1) {
      return {
        kind: 'error',
        message: `GitLab token files: multiple candidates in ${dir} (${names.join(', ')}) — keep exactly one or add gitlab.token`,
      };
    }
    const read = readGitlabProjectTokenFile(join(dir, names[0]!));
    if (read.kind !== 'none') return read;
  }
  return { kind: 'none' };
}

/**
 * Resolve the GitLab config for the repo at `cwd`: origin hostname → the one
 * configured entry with that hostname → its base, or without any host entry
 * the origin hostname itself (`https://<hostname>`). Token precedence, highest
 * first: the per-repo file `<repo-root>/.local/<client>/gitlab-<label>.token`,
 * then an exported variable, then `~/.config/four-git/secrets.env`. The client
 * profile (`--client` or `FOUR_GIT_CLIENT`, default `opencode`) picks the fixed
 * directory; there is no fallback to the other client's directory. The token
 * file only supplies the token; the API base always comes from the host entry
 * or the origin remote, never from the file.
 */
export function getGitLabConfig(
  cwd?: string,
  env: Record<string, string | undefined> = process.env
): GitLabConfigResult {
  const client = resolveClientProfile(env);
  if (!client.ok) {
    logDebugEvent('gitlab.config.missing', { reason: client.message });
    return { ok: false, message: client.message };
  }
  const profile = client.profile;

  const path = globalSecretsPath(env);
  if (isGroupOrWorldReadable(path)) {
    warnOnce('gitlab.secrets.mode', `${path} is readable by group/others — chmod 600 it`);
  }

  const vars = gitlabVars(env);
  for (const warning of collectGitLabHosts(vars).warnings) {
    warnOnce(`gitlab.config:${warning}`, warning);
  }

  const roots = cwd ? tokenRoots(cwd) : [];
  const root = roots[0];
  const tokenDir = clientTokenDir(profile);
  const remoteUrl = cwd ? originUrl(cwd) : null;
  const match = matchGitLabHost(remoteUrl, vars, path);
  if (!match.ok) {
    if (match.kind === 'no-host-entry' && cwd && root) {
      const hostname = remoteHostname(remoteUrl);
      if (hostname) {
        const projectToken = readGitlabProjectTokenWithoutLabel(roots, profile);
        if (projectToken.kind === 'error') {
          logDebugEvent('gitlab.config.missing', { reason: projectToken.message });
          return { ok: false, message: projectToken.message };
        }
        if (projectToken.kind === 'ok') {
          return { ok: true, config: { token: projectToken.token, host: `https://${hostname}` } };
        }
        const expected = `${join(root, tokenDir, 'gitlab.token')} or ${join(
          root,
          tokenDir,
          'gitlab-<label>.token'
        )}`;
        const missing = `${match.message}; expected token file: ${expected}`;
        logDebugEvent('gitlab.config.missing', { reason: missing });
        return { ok: false, message: missing };
      }
    }
    logDebugEvent('gitlab.config.missing', { reason: match.message });
    return { ok: false, message: match.message };
  }

  const entry = match.entry;
  if (root) {
    const projectToken = readGitlabProjectToken(roots, profile, entry.label);
    if (projectToken.kind === 'error') {
      logDebugEvent('gitlab.config.missing', { reason: projectToken.message });
      return { ok: false, message: projectToken.message };
    }
    if (projectToken.kind === 'ok') {
      return { ok: true, config: { token: projectToken.token, host: entry.base } };
    }
  }

  if (!entry.token) {
    const expected =
      root !== undefined
        ? `; expected token file: ${join(
            root,
            tokenDir,
            gitlabProjectTokenFilename(entry.label)
          )}`
        : '';
    const result = {
      ok: false as const,
      message: `No GitLab token for ${entry.hostname} (set ${tokenVar(entry.label)})${expected}`,
    };
    logDebugEvent('gitlab.config.missing', { reason: result.message });
    return result;
  }
  return { ok: true, config: { token: entry.token, host: entry.base } };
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

export interface GitLabApiTextResult {
  ok: boolean;
  status: number;
  text: string;
  error?: string;
}

/** Bounded rolling tail kept in memory for a job trace (tailLog outputs at most 16k chars). */
export const GITLAB_TRACE_MAX_CHARS = 64_000;

/**
 * GET a GitLab endpoint that answers plain text (a job trace). Same host-bound
 * token, `redirect: 'manual'` and signal handling as {@link gitlabApi}; the
 * token is never included in an error message. The body is streamed and only a
 * bounded tail is kept; an error response body is not read at all.
 */
export async function gitlabApiText(
  path: string,
  config: GitLabConfig,
  init?: Pick<GitLabApiInit, 'signal' | 'timeoutMs'>
): Promise<GitLabApiTextResult> {
  const url = `${config.host}/api/v4/${path}`;
  try {
    const opts: RequestInit = {
      method: 'GET',
      headers: { 'PRIVATE-TOKEN': config.token, Accept: 'text/plain' },
      redirect: 'manual',
    };
    const signals = [
      init?.signal,
      init?.timeoutMs !== undefined ? AbortSignal.timeout(init.timeoutMs) : undefined,
    ].filter((s): s is AbortSignal => s !== undefined);
    if (signals.length > 0) opts.signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);

    const response = await fetch(url, opts);
    if (response.status >= 300 && response.status < 400) {
      if (response.body) await response.body.cancel().catch(() => undefined);
      return {
        ok: false,
        status: response.status,
        text: '',
        error: `HTTP ${response.status} redirect to ${response.headers.get('location') ?? '?'} not followed — fix GITLAB_HOST`,
      };
    }
    if (!response.ok) {
      if (response.body) await response.body.cancel().catch(() => undefined);
      return { ok: false, status: response.status, text: '', error: `HTTP ${response.status}` };
    }

    let text: string;
    if (response.body) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let tail = '';
      let truncated = false;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        tail += decoder.decode(value, { stream: true });
        if (tail.length > GITLAB_TRACE_MAX_CHARS) {
          tail = tail.slice(-GITLAB_TRACE_MAX_CHARS);
          truncated = true;
        }
      }
      tail += decoder.decode();
      if (tail.length > GITLAB_TRACE_MAX_CHARS) {
        tail = tail.slice(-GITLAB_TRACE_MAX_CHARS);
        truncated = true;
      }
      text = truncated
        ? `… (trace truncated to the last ${GITLAB_TRACE_MAX_CHARS} characters)\n${tail}`
        : tail;
    } else {
      text = await response.text();
    }
    return { ok: true, status: response.status, text, error: undefined };
  } catch (err) {
    return { ok: false, status: 0, text: '', error: err instanceof Error ? err.message : String(err) };
  }
}

export interface GitLabPagedOptions {
  perPage?: number;
  maxPages?: number;
  signal?: AbortSignal;
}

export interface GitLabPagedResult {
  ok: boolean;
  status: number;
  items: any[];
  pages: number;
  truncated: boolean;
  error?: string;
}

/**
 * GET all pages of a list endpoint (`per_page`, `page`), bounded by `maxPages`.
 * Works for paths with or without an existing query string; every call goes
 * through `gitlabApi` (no redirects, host-bound token).
 */
export async function gitlabApiPaged(
  path: string,
  config: GitLabConfig,
  opts: GitLabPagedOptions = {}
): Promise<GitLabPagedResult> {
  const rawPerPage = opts.perPage;
  const perPage =
    typeof rawPerPage === 'number' && Number.isFinite(rawPerPage)
      ? Math.min(100, Math.max(1, Math.floor(rawPerPage)))
      : 100;
  const rawMaxPages = opts.maxPages;
  const maxPages =
    typeof rawMaxPages === 'number' && Number.isFinite(rawMaxPages)
      ? Math.max(1, Math.floor(rawMaxPages))
      : 10;
  const items: any[] = [];
  let lastStatus = 200;
  for (let page = 1; page <= maxPages; page++) {
    const sep = path.includes('?') ? '&' : '?';
    const result = await gitlabApi(`${path}${sep}per_page=${perPage}&page=${page}`, config, {
      signal: opts.signal,
    });
    if (!result.ok) {
      return {
        ok: false,
        status: result.status,
        items,
        pages: page,
        truncated: false,
        error: result.error,
      };
    }
    if (!Array.isArray(result.data)) {
      return {
        ok: false,
        status: result.status,
        items,
        pages: page,
        truncated: false,
        error: `GitLab returned no list (page ${page}) — check GITLAB_HOST`,
      };
    }
    lastStatus = result.status;
    const pageItems = result.data;
    items.push(...pageItems);
    if (pageItems.length < perPage) {
      return { ok: true, status: result.status, items, pages: page, truncated: false };
    }
  }
  return { ok: true, status: lastStatus, items, pages: maxPages, truncated: true };
}
