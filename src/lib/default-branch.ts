// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// Which branches git_commit / git_push / git_post_merge_cleanup must never
// touch: main, master, FOUR_GIT_PROTECTED_BRANCHES and the remote's default
// branch. The cached `refs/remotes/<remote>/HEAD` can be missing or stale and
// does not exist for a URL remote, so the default is asked live (forge API for
// a forge-hosted origin, else `git ls-remote --symref`); the cache only
// supplements it. When no source answers, callers refuse (fail safe).

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { gitAuthFor, looksLikeOption, runGitAuthed } from './git-auth';
import { git } from './git-write';
import { resolveForgeContext } from './forge-resolver';
import { forgeBranchApi } from './forge-branches';

/**
 * Bounds for the live lookups: an offline or blackholed host must not hold a commit.
 * Mutable for tests only.
 */
export const DEFAULT_BRANCH_TIMEOUTS = { forgeMs: 5_000, lsRemoteMs: 20_000 };

export type ProtectedBranches =
  /** `defaultName`: the remote's default branch, null when the repository has no such remote. */
  | { ok: true; names: Set<string>; defaultName: string | null; source: string }
  | { ok: false; error: string };

/** URL or scp-like address given in place of a remote name. */
export function looksLikeUrl(remote: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(remote) || /^[^/@\s]+@[^:/\s]+:/.test(remote);
}

function baseNames(): Set<string> {
  const names = new Set(['main', 'master']);
  for (const extra of (process.env.FOUR_GIT_PROTECTED_BRANCHES ?? '').split(',')) {
    if (extra.trim()) names.add(extra.trim());
  }
  return names;
}

/** What `git ls-remote --symref <remote>` says about the remote's default branch. */
type LsRemoteAnswer =
  | { state: 'default'; name: string }
  | { state: 'empty' }
  | { state: 'unknown'; why: string }
  | { state: 'unreachable' };

/** Bytes enough for a few ref lines: one line proves the remote is not empty. */
const NON_EMPTY_PROBE_BYTES = 4096;

/**
 * Cheap path first: `ls-remote --symref <remote> HEAD`. A `ref: refs/heads/<x>\tHEAD`
 * line (also for an unborn HEAD, when git reports it) is the default; a detached
 * `<sha>\tHEAD` leaves it unknown. Only without any HEAD line, a second `ls-remote`
 * capped at a few KiB (the child is killed at the cap) tells an empty remote (no refs:
 * first push allowed) from one with refs but an unborn or hidden HEAD (unknown).
 */
async function lsRemoteDefault(cwd: string, remote: string): Promise<LsRemoteAnswer> {
  const plan = await gitAuthFor(cwd, remote);
  const ms = DEFAULT_BRANCH_TIMEOUTS.lsRemoteMs;
  const head = await runGitAuthed(['ls-remote', '--symref', remote, 'HEAD'], cwd, plan, ms, { maxStdoutBytes: 64 * 1024, maxStderrBytes: 64 * 1024 });
  if (head.truncated) return { state: 'unknown', why: 'its HEAD answer is oversized' };
  if (!head.ok) return { state: 'unreachable' };
  const symref = head.stdout.match(/^ref: refs\/heads\/(\S+)\tHEAD$/m)?.[1];
  if (symref) return { state: 'default', name: symref };
  if (/^\S+\tHEAD$/m.test(head.stdout)) return { state: 'unknown', why: 'its HEAD is detached' };

  const any = await runGitAuthed(['ls-remote', remote], cwd, plan, ms, { maxStdoutBytes: NON_EMPTY_PROBE_BYTES, maxStderrBytes: 64 * 1024 });
  const hasRefs = any.truncated || any.stdout.split('\n').some((l) => l.trim() !== '');
  if (hasRefs) return { state: 'unknown', why: 'it has refs but no readable HEAD (unborn or hidden)' };
  if (!any.ok) return { state: 'unreachable' };
  return { state: 'empty' };
}

/**
 * Default branch from the forge API, for `origin` only (the forge is resolved from origin).
 * One deadline: when it passes, the lookup returns null and an AbortSignal stops every
 * step still running (forge detection probes, `gh` children, the API request). Exported for tests.
 */
export async function forgeDefault(cwd: string): Promise<string | null> {
  const ms = DEFAULT_BRANCH_TIMEOUTS.forgeMs;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      // Stops what is still running (gh child, probes, API request), not just the wait.
      controller.abort();
      resolve(null);
    }, ms);
  });
  try {
    return await Promise.race([forgeDefaultUnbounded(cwd, ms, controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function forgeDefaultUnbounded(cwd: string, ms: number, signal: AbortSignal): Promise<string | null> {
  try {
    const resolved = await resolveForgeContext(cwd, { signal });
    if (signal.aborted) return null;
    if (!resolved.ok) return null;
    const api = forgeBranchApi(resolved.ctx.backend, resolved.ctx.repo!, cwd);
    if (!api.ok) return null;
    const def = await api.value.defaultBranch(ms, signal);
    return def.ok && def.value ? def.value : null;
  } catch {
    return null;
  }
}

/**
 * Protected branch names for writes towards `remote` (a remote name or URL).
 * A repository without that remote has no remote default to protect.
 */
export async function protectedBranchesFor(cwd: string, remote: string): Promise<ProtectedBranches> {
  const names = baseNames();
  if (remote === '.' || looksLikeOption(remote)) return { ok: false, error: `invalid remote "${remote}"` };
  const configured = (await git(['config', '--get', `remote.${remote}.url`], cwd)).ok;
  // Not a configured remote: a URL or an existing path (also `remote.git`) is asked directly.
  const isUrl = !configured && (looksLikeUrl(remote) || remote.includes('/') || existsSync(resolve(cwd, remote)));
  if (!configured && !isUrl) return { ok: true, names, defaultName: null, source: `no remote ${remote}` };

  let cached: string | null = null;
  if (!isUrl) {
    const head = await git(['symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`], cwd);
    if (head.ok && head.stdout.startsWith(`${remote}/`)) cached = head.stdout.slice(remote.length + 1);
  }
  if (cached) names.add(cached);

  // Live first: the forge for a forge-hosted origin, ls-remote otherwise (and as second try).
  const fromForge = remote === 'origin' ? await forgeDefault(cwd) : null;
  const ls = fromForge ? null : await lsRemoteDefault(cwd, remote);
  const live = fromForge ?? (ls?.state === 'default' ? ls.name : null);
  if (live) {
    names.add(live);
    return { ok: true, names, defaultName: live, source: `${remote} default ${live}` };
  }
  if (cached) return { ok: true, names, defaultName: cached, source: `${remote} default ${cached} (cached)` };
  // No refs at all: an empty repository has no default branch to protect yet (first push).
  if (ls?.state === 'empty') return { ok: true, names, defaultName: null, source: `${remote} is empty` };
  const why = ls?.state === 'unknown' ? ls.why : 'remote unreachable';
  return {
    ok: false,
    error: `cannot determine the default branch of ${remote} (${why}, no cached ${remote}/HEAD) — refusing`,
  };
}

/** The remote a branch belongs to: its upstream remote, else origin. */
export async function branchRemote(cwd: string, branch: string): Promise<string> {
  const r = (await git(['config', '--get', `branch.${branch}.remote`], cwd)).stdout;
  return r && r !== '.' ? r : 'origin';
}
