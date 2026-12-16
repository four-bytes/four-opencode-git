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

/**
 * `ref: refs/heads/trunk\tHEAD` from `git ls-remote --symref <remote> HEAD`. Null when
 * the remote answered without a HEAD (empty repository), undefined when it could not be asked.
 */
async function lsRemoteDefault(cwd: string, remote: string): Promise<string | null | undefined> {
  const plan = await gitAuthFor(cwd, remote);
  const r = await runGitAuthed(['ls-remote', '--symref', remote, 'HEAD'], cwd, plan, DEFAULT_BRANCH_TIMEOUTS.lsRemoteMs);
  if (!r.ok) return undefined;
  return r.stdout.match(/^ref: refs\/heads\/(\S+)\tHEAD$/m)?.[1] ?? null;
}

/**
 * Default branch from the forge API, for `origin` only (the forge is resolved from origin).
 * Bounded twice: the API call itself (abort / kill) and a race around the whole lookup, so
 * nothing on the way (forge detection included) can hang; null on timeout.
 */
async function forgeDefault(cwd: string): Promise<string | null> {
  const ms = DEFAULT_BRANCH_TIMEOUTS.forgeMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms + 250);
  });
  try {
    return await Promise.race([forgeDefaultUnbounded(cwd, ms), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function forgeDefaultUnbounded(cwd: string, ms: number): Promise<string | null> {
  try {
    const resolved = await resolveForgeContext(cwd, {});
    if (!resolved.ok) return null;
    const api = forgeBranchApi(resolved.ctx.backend, resolved.ctx.repo!, cwd);
    if (!api.ok) return null;
    const def = await api.value.defaultBranch(ms);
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
  const live = fromForge ?? (await lsRemoteDefault(cwd, remote));
  if (live) {
    names.add(live);
    return { ok: true, names, defaultName: live, source: `${remote} default ${live}` };
  }
  if (cached) return { ok: true, names, defaultName: cached, source: `${remote} default ${cached} (cached)` };
  // Reachable but without a HEAD: an empty repository has no default branch to protect yet.
  if (live === null) return { ok: true, names, defaultName: null, source: `${remote} is empty` };
  return {
    ok: false,
    error: `cannot determine the default branch of ${remote} (remote unreachable, no cached ${remote}/HEAD) — refusing`,
  };
}

/** The remote a branch belongs to: its upstream remote, else origin. */
export async function branchRemote(cwd: string, branch: string): Promise<string> {
  const r = (await git(['config', '--get', `branch.${branch}.remote`], cwd)).stdout;
  return r && r !== '.' ? r : 'origin';
}
