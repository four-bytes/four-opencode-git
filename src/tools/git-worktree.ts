// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { tool } from '@opencode-ai/plugin';
import { git, gitError, inProgressReason, localBranchExists, refExists, short, validBranchName } from '../lib/git-write';
import { logDebugEvent } from '../lib/debug-logger';

interface Worktree {
  path: string;
  head: string;
  branch: string | null;
  bare: boolean;
  locked: boolean;
}

/** Pure: `git worktree list --porcelain` → entries. Exported for tests. */
export function parseWorktrees(porcelain: string): Worktree[] {
  const out: Worktree[] = [];
  for (const block of porcelain.split(/\n\s*\n/)) {
    const lines = block.split('\n').filter((l) => l.trim() !== '');
    const path = lines.find((l) => l.startsWith('worktree '))?.slice(9);
    if (!path) continue;
    const branch = lines.find((l) => l.startsWith('branch '))?.slice(7).replace(/^refs\/heads\//, '') ?? null;
    out.push({
      path,
      head: lines.find((l) => l.startsWith('HEAD '))?.slice(5) ?? '',
      branch,
      bare: lines.includes('bare'),
      locked: lines.some((l) => l.startsWith('locked')),
    });
  }
  return out;
}

async function list(cwd: string): Promise<string> {
  const r = await git(['worktree', 'list', '--porcelain'], cwd);
  if (!r.ok) return `✗ git_worktree list: ${gitError(r)}`;
  const trees = parseWorktrees(r.stdout);
  return [
    `GIT WORKTREES — ${trees.length}`,
    ...trees.map(
      (t, i) =>
        `  ${t.path}  ${t.bare ? '(bare)' : t.branch ?? `(detached ${short(t.head)})`}${t.head && !t.bare ? ` ${short(t.head)}` : ''}${i === 0 ? '  [main]' : ''}${t.locked ? '  [locked]' : ''}`
    ),
  ].join('\n');
}

async function add(cwd: string, path: string, branch: string, from: string | undefined): Promise<string> {
  if (existsSync(path)) return `✗ git_worktree add: ${path} already exists`;
  if (!(await validBranchName(cwd, branch))) return `✗ git_worktree add: invalid branch name "${branch}"`;
  const exists = await localBranchExists(cwd, branch);
  if (exists && from) return `✗ git_worktree add: ${branch} already exists — omit from to check it out`;
  if (exists) {
    const r = await git(['worktree', 'add', '--quiet', path, branch], cwd);
    if (!r.ok) return `✗ git_worktree add: ${gitError(r)}`;
    return `✓ worktree ${path} on existing ${branch} (${short((await git(['rev-parse', branch], cwd)).stdout)})`;
  }
  const start = from || 'HEAD';
  if (start.startsWith('-')) return '✗ git_worktree add: from must not start with "-"';
  if (!(await refExists(cwd, start))) return `✗ git_worktree add: ${start} is not a commit`;
  // --no-track: a branch made from origin/main must never push back to main.
  const r = await git(['worktree', 'add', '--quiet', '--no-track', '-b', branch, path, start], cwd);
  if (!r.ok) return `✗ git_worktree add: ${gitError(r)}`;
  return `✓ worktree ${path} on new ${branch} from ${start} (${short((await git(['rev-parse', branch], cwd)).stdout)})`;
}

async function remove(cwd: string, path: string, discardIgnored: boolean): Promise<string> {
  const r = await git(['worktree', 'list', '--porcelain'], cwd);
  if (!r.ok) return `✗ git_worktree remove: ${gitError(r)}`;
  const trees = parseWorktrees(r.stdout);
  const real = (p: string) => resolve(p).replace(/\/+$/, '');
  const index = trees.findIndex((t) => real(t.path) === real(path));
  if (index === -1) return `✗ git_worktree remove: ${path} is not a worktree of this repository`;
  if (index === 0) return '✗ git_worktree remove: that is the main worktree — never removed';
  const tree = trees[index]!;
  if (tree.locked) return `✗ git_worktree remove: ${path} is locked`;
  if (existsSync(tree.path)) {
    const status = await git(['status', '--porcelain=v1'], tree.path);
    if (!status.ok) return `✗ git_worktree remove: ${gitError(status)}`;
    const changes = status.stdout.split('\n').filter((l) => l.trim() !== '').length;
    if (changes > 0) return `✗ git_worktree remove: ${path} has ${changes} uncommitted or untracked file(s) — nothing removed`;
    // A clean status does not rule out a pending merge/rebase (e.g. merge --no-commit -s ours).
    const busy = await inProgressReason(tree.path);
    if (busy) return `✗ git_worktree remove: ${path} has ${busy} — nothing removed`;
    // git worktree remove deletes ignored files (.env, node_modules, builds) without asking.
    if (!discardIgnored) {
      const ignored = await git(['status', '--porcelain=v1', '--ignored=matching'], tree.path);
      const n = ignored.ok ? ignored.stdout.split('\n').filter((l) => l.startsWith('!! ')).length : 0;
      if (n > 0) {
        return `✗ git_worktree remove: ${path} has ${n} ignored path(s) (e.g. .env, build output) that would be deleted — discard_ignored:true to remove anyway`;
      }
    }
  }
  // No --force: git refuses on its own if anything is left to lose.
  const rm = await git(['worktree', 'remove', tree.path], cwd);
  if (!rm.ok) return `✗ git_worktree remove: ${gitError(rm)}`;
  return `✓ removed worktree ${tree.path}${tree.branch ? ` (branch ${tree.branch} kept)` : ''}`;
}

export const gitWorktreeTool = tool({
  description:
    'Manage worktrees. add: new worktree at path on a new branch from a ref (default HEAD, never tracking it), or on an existing branch when from is omitted; refuses an existing path. list: one line per worktree (path, branch, head; main marked). remove: refuses the main worktree, a locked one, any worktree with uncommitted or untracked files or an unfinished merge/rebase, and one with ignored files (deleted by the removal) unless discard_ignored:true; never --force; the branch is kept. One line for add/remove.',
  args: {
    action: tool.schema.enum(['add', 'list', 'remove']).describe('add | list | remove'),
    path: tool.schema.string().optional().describe('add/remove: worktree path (relative to the repository or absolute)'),
    branch: tool.schema.string().optional().describe('add: branch for the worktree (new unless it exists)'),
    from: tool.schema.string().optional().describe('add: start point for a new branch (default HEAD), e.g. origin/main'),
    discard_ignored: tool.schema.boolean().optional().describe('remove: also when ignored files (.env, node_modules, builds) would be deleted (default false)'),
  },
  async execute(args, ctx) {
    const cwd = ctx.directory;
    const action = args.action as 'add' | 'list' | 'remove';
    const rawPath = (args.path as string | undefined)?.trim();
    const path = rawPath ? (isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath)) : '';
    logDebugEvent('git_worktree.start', { action, path });
    if (action === 'list') return list(cwd);
    if (!path) return `✗ git_worktree ${action}: path is required`;
    if (action === 'add') {
      const branch = String(args.branch ?? '').trim();
      if (!branch) return '✗ git_worktree add: branch is required';
      return add(cwd, path, branch, (args.from as string | undefined)?.trim() || undefined);
    }
    if (action === 'remove') return remove(cwd, path, args.discard_ignored === true);
    return `✗ git_worktree: unknown action ${String(action)}`;
  },
});
