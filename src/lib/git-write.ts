// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * Local state checks for the git write tools (#124). Every write tool refuses
 * on a doubtful state instead of guessing; these helpers answer the questions
 * it asks (dirty tree, current branch, default branch, ref existence).
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { GitResult } from './git-auth';

/** `git <args>` without credentials or network, never throws. Prompts off. */
export async function git(args: string[], cwd: string): Promise<GitResult> {
  let proc;
  try {
    proc = Bun.spawn(['git', ...args], {
      cwd,
      stdout: 'pipe',
      stderr: 'pipe',
      stdin: 'ignore',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
  } catch (err) {
    return { ok: false, code: -1, stdout: '', stderr: err instanceof Error ? err.message : String(err) };
  }
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { ok: code === 0, code, stdout: stdout.trim(), stderr: stderr.trim() };
}

/** First line of git's error output, for a one-line refusal. */
export function gitError(r: GitResult): string {
  const line = (r.stderr || r.stdout).split('\n').map((l) => l.replace(/^(?:error|fatal):\s*/, '').trim()).find((l) => l !== '');
  return line ?? `git exited with code ${r.code}`;
}

/** Tracked changes (staged or not) or an unfinished merge/rebase; untracked files do not count. */
export async function dirtyReason(cwd: string): Promise<string | null> {
  const status = await git(['status', '--porcelain=v1', '--untracked-files=no'], cwd);
  if (!status.ok) return gitError(status);
  const lines = status.stdout.split('\n').filter((l) => l.trim() !== '');
  if (lines.some((l) => /^(?:DD|AU|UD|UA|DU|AA|UU)/.test(l))) return 'unresolved merge conflicts';
  if (lines.length > 0) return `${lines.length} uncommitted change(s) to tracked files`;
  return inProgressReason(cwd);
}

/** An unfinished merge, rebase, cherry-pick or revert, or null. */
export async function inProgressReason(cwd: string): Promise<string | null> {
  const markers: [string, string][] = [
    ['MERGE_HEAD', 'merge'],
    ['rebase-merge', 'rebase'],
    ['rebase-apply', 'rebase'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'],
    ['REVERT_HEAD', 'revert'],
  ];
  for (const [marker, what] of markers) {
    const p = await git(['rev-parse', '--git-path', marker], cwd);
    if (p.ok && existsSync(resolve(cwd, p.stdout))) return `an unfinished ${what} is in progress`;
  }
  return null;
}

/** True when a merge (MERGE_HEAD) is in progress. */
export async function mergeInProgress(cwd: string): Promise<boolean> {
  const p = await git(['rev-parse', '--git-path', 'MERGE_HEAD'], cwd);
  return p.ok && existsSync(resolve(cwd, p.stdout));
}

/** Paths with unresolved conflicts (index stage > 0), relative to the repository root, unquoted. */
export async function conflictedPaths(cwd: string): Promise<string[]> {
  // -z: no C-quoting of non-ASCII names ("\303\244.txt"), which would make a later lookup miss.
  const r = await git(['diff', '--name-only', '-z', '--diff-filter=U'], cwd);
  return r.ok ? [...new Set(r.stdout.split('\0').filter((p) => p !== ''))] : [];
}

/** Absolute repository root of cwd, or cwd itself when git cannot say. */
export async function repoRoot(cwd: string): Promise<string> {
  const r = await git(['rev-parse', '--show-toplevel'], cwd);
  return r.ok && r.stdout ? r.stdout : cwd;
}

/** Co-author trailers and tool signatures: never written by the write tools, refused in a message. */
const CO_AUTHOR = /^\s*co-authored-by\s*:/im;
/** A "Generated with/by …" signature counts only in the trailer block (last paragraph). */
const GENERATED = /^\s*generated (?:with|by)\b/im;

export function hasSignature(message: string): boolean {
  if (CO_AUTHOR.test(message) || message.includes('🤖')) return true;
  const paragraphs = message.trim().split(/\n\s*\n/);
  return paragraphs.length > 1 && GENERATED.test(paragraphs[paragraphs.length - 1]!);
}

/** `git diff/show --numstat` lines (`added<TAB>deleted<TAB>path`, `-` for binary) → `2 file(s), +10 -2`. */
export function numstat(out: string): string {
  let files = 0;
  let added = 0;
  let deleted = 0;
  for (const line of out.split('\n')) {
    const [a, d] = line.split('\t');
    if (d === undefined) continue;
    files++;
    added += Number(a) || 0;
    deleted += Number(d) || 0;
  }
  return `${files} file(s), +${added} -${deleted}`;
}

/** Current branch name, null when HEAD is detached. */
export async function currentBranch(cwd: string): Promise<string | null> {
  // Full ref, not --short: --short says `heads/x` when a tag is also named x.
  const r = await git(['symbolic-ref', '--quiet', 'HEAD'], cwd);
  return r.ok && r.stdout.startsWith('refs/heads/') ? r.stdout.slice('refs/heads/'.length) : null;
}

/** `https://Host/a/b.git`, `git@host:a/b`, `ssh://git@host:22/a/b` → `host/a/b`; paths absolute. */
export function normalizeRemoteUrl(url: string, cwd: string): string {
  const u = url.trim();
  const strip = (p: string) => p.replace(/\.git\/?$/, '').replace(/\/+$/, '');
  const scp = u.match(/^[^/@\s]+@([^:/\s]+):(.+)$/);
  if (scp) return `${scp[1]!.toLowerCase()}/${strip(scp[2]!.replace(/^\/+/, ''))}`;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) {
    try {
      const parsed = new URL(u);
      return `${parsed.hostname.toLowerCase()}/${strip(parsed.pathname.replace(/^\/+/, ''))}`;
    } catch {
      return u;
    }
  }
  return strip(resolve(cwd, u));
}

/** Configured and effective (insteadOf-expanded) URLs of a remote. */
async function remoteUrls(cwd: string, remote: string): Promise<string[]> {
  const raw = (await git(['config', '--get', `remote.${remote}.url`], cwd)).stdout;
  const expanded = (await git(['remote', 'get-url', remote], cwd)).stdout;
  return [raw, expanded].filter((u) => u !== '').map((u) => normalizeRemoteUrl(u, cwd));
}

/**
 * The forge tools resolve the forge from `origin`; a remote_name used next to them must
 * point to the same repository, or a fetch/prune would act on one repo and the API on another.
 */
export async function sameRepoAsOrigin(cwd: string, remote: string): Promise<boolean> {
  if (remote === 'origin') return true;
  const [mine, origin] = await Promise.all([remoteUrls(cwd, remote), remoteUrls(cwd, 'origin')]);
  return mine.some((u) => origin.includes(u));
}

export async function refExists(cwd: string, ref: string): Promise<boolean> {
  return (await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd)).ok;
}

export async function localBranchExists(cwd: string, name: string): Promise<boolean> {
  return (await git(['show-ref', '--verify', '--quiet', `refs/heads/${name}`], cwd)).ok;
}

/**
 * Default branch: `refs/remotes/<remote>/HEAD`, else `main`, else `master`
 * (local or remote-tracking). Null when none exists.
 */
export async function defaultBranch(cwd: string, remote = 'origin'): Promise<string | null> {
  const head = await git(['symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`], cwd);
  if (head.ok && head.stdout.startsWith(`${remote}/`)) return head.stdout.slice(remote.length + 1);
  for (const name of ['main', 'master']) {
    if ((await localBranchExists(cwd, name)) || (await refExists(cwd, `refs/remotes/${remote}/${name}`))) return name;
  }
  return null;
}

/**
 * Branch names that must never be deleted, committed to or pushed to directly:
 * main, master, the remote's default branch, plus the comma-separated
 * `FOUR_GIT_PROTECTED_BRANCHES` (e.g. `develop`).
 */
/** main, master plus `FOUR_GIT_PROTECTED_BRANCHES` (comma-separated): the one definition. */
export function protectedBaseNames(): Set<string> {
  const names = new Set(['main', 'master']);
  for (const extra of (process.env.FOUR_GIT_PROTECTED_BRANCHES ?? '').split(',')) {
    if (extra.trim()) names.add(extra.trim());
  }
  return names;
}

export async function protectedLocalNames(cwd: string, remote = 'origin'): Promise<Set<string>> {
  const names = protectedBaseNames();
  const def = await defaultBranch(cwd, remote);
  if (def) names.add(def);
  return names;
}

/** `refs/remotes/<remote>/*` → sha, for before/after counts. */
export async function remoteRefs(cwd: string, remote: string): Promise<Map<string, string>> {
  const r = await git(['for-each-ref', '--format=%(refname:strip=3) %(objectname)', `refs/remotes/${remote}/`], cwd);
  const map = new Map<string, string>();
  if (!r.ok) return map;
  for (const line of r.stdout.split('\n')) {
    const [name, sha] = line.split(' ');
    if (name && sha && name !== 'HEAD') map.set(name, sha);
  }
  return map;
}

/** `+2 new, ~1 updated, -3 pruned` style counts between two snapshots; `no changes` when equal. */
export function describeRefChanges(before: Map<string, string>, after: Map<string, string>): string {
  let added = 0;
  let updated = 0;
  let removed = 0;
  for (const [name, sha] of after) {
    if (!before.has(name)) added++;
    else if (before.get(name) !== sha) updated++;
  }
  for (const name of before.keys()) if (!after.has(name)) removed++;
  if (added + updated + removed === 0) return 'no changes';
  return [
    added ? `${added} new` : '',
    updated ? `${updated} updated` : '',
    removed ? `${removed} pruned` : '',
  ]
    .filter(Boolean)
    .join(', ');
}

/** Valid branch name per `git check-ref-format --branch`. */
export async function validBranchName(cwd: string, name: string): Promise<boolean> {
  if (!name || name.startsWith('-')) return false;
  return (await git(['check-ref-format', '--branch', name], cwd)).ok;
}

export const short = (sha: string) => sha.slice(0, 7);
