// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { looksLikeOption } from '../lib/git-auth';
import { protectedBranchesFor } from '../lib/default-branch';
import {
  currentBranch,
  dirtyReason,
  git,
  gitError,
  localBranchExists,
  refExists,
  short,
  validBranchName,
} from '../lib/git-write';
import { parseWorktrees } from './git-worktree';
import { removeBranch } from './git-branch';
import { fetchRemote } from './git-fetch';
import { logDebugEvent } from '../lib/debug-logger';

const NAME = 'git_post_merge_cleanup';

export const gitPostMergeCleanupTool = tool({
  description:
    'After a PR/MR is merged: fetch --prune, switch to the default branch, fast-forward it to the remote, delete the merged branch. One line of output. The branch is deleted with the git_branch rules: merged by ancestry, a merged PR/MR with exactly its head (squash merges), or a verified source-branch/content match for a rebase merge whose head sha changed; otherwise it is kept and reported. remote:true also deletes it on the forge. Refuses uncommitted changes to tracked files, an unfinished merge/rebase, a default/protected branch and a default branch checked out in another worktree; never resets or forces.',
  args: {
    branch: tool.schema.string().optional().describe('Merged branch to clean up (default: the current branch)'),
    remote_name: tool.schema.string().optional().describe('Remote (default origin)'),
    remote: tool.schema.boolean().optional().describe('Also delete the branch on the forge if it still exists (default false)'),
  },
  async execute(args, ctx) {
    const cwd = ctx.directory;
    const remote = (args.remote_name as string | undefined)?.trim() || 'origin';
    if (remote === '.' || looksLikeOption(remote)) return `✗ ${NAME}: invalid remote "${remote}"`;
    const current = await currentBranch(cwd);
    const name = (args.branch as string | undefined)?.trim() || current;
    if (!name) return `✗ ${NAME}: HEAD is detached — give branch`;
    if (!(await validBranchName(cwd, name))) return `✗ ${NAME}: invalid branch name "${name}"`;

    // Same live answer for protection and for the switch/fast-forward target.
    const guarded = await protectedBranchesFor(cwd, remote);
    if (!guarded.ok) return `✗ ${NAME} ${name}: ${guarded.error}`;
    const def = guarded.defaultName;
    if (!def) return `✗ ${NAME} ${name}: no remote ${remote} — nothing to fast-forward`;
    if (guarded.names.has(name) || name === def) return `✗ ${NAME}: ${name} is a default/protected branch — nothing to clean up`;
    const dirty = await dirtyReason(cwd);
    if (dirty) return `✗ ${NAME} ${name}: ${dirty} — commit or stash first`;

    if (current !== def) {
      const wt = await git(['worktree', 'list', '--porcelain'], cwd);
      const here = (await git(['rev-parse', '--show-toplevel'], cwd)).stdout;
      const elsewhere = wt.ok ? parseWorktrees(wt.stdout).find((w) => w.branch === def && w.path !== here) : undefined;
      if (elsewhere) {
        return `✗ ${NAME} ${name}: ${def} is checked out in ${elsewhere.path} — run the cleanup there, then git_worktree remove this one`;
      }
    }

    logDebugEvent('git_post_merge_cleanup.start', { name, def, remote });
    const fetched = await fetchRemote(cwd, remote);
    if (!fetched.ok) return `✗ ${NAME} ${name}: fetch failed: ${fetched.error} — nothing changed`;

    const target = `refs/remotes/${remote}/${def}`;
    const hasTarget = await refExists(cwd, target);
    // Without the fetched default there is nothing to fast-forward to or check against: stop.
    if (!hasTarget) return `✗ ${NAME} ${name}: ${remote} has no ${def} after the fetch — nothing changed`;
    if (current !== def) {
      const sw = (await localBranchExists(cwd, def))
        ? await git(['switch', '--quiet', def], cwd)
        : hasTarget
          ? await git(['switch', '--quiet', '--track', '-c', def, `${remote}/${def}`], cwd)
          : null;
      if (!sw) return `✗ ${NAME} ${name}: no local or remote ${def} — nothing changed`;
      if (!sw.ok) return `✗ ${NAME} ${name}: switch to ${def} failed: ${gitError(sw)}`;
    }

    const before = (await git(['rev-parse', 'HEAD'], cwd)).stdout;
    let onDefault = `on ${def} at ${short(before)}`;
    if (hasTarget) {
      const goal = (await git(['rev-parse', target], cwd)).stdout;
      if (goal !== before) {
        if (!(await git(['merge-base', '--is-ancestor', 'HEAD', target], cwd)).ok) {
          return `✗ ${NAME} ${name}: switched to ${def}, but it diverged from ${remote}/${def} — not fast-forwarded, ${name} kept`;
        }
        const ff = await git(['merge', '--ff-only', '--quiet', target], cwd);
        if (!ff.ok) return `✗ ${NAME} ${name}: switched to ${def}, fast-forward failed: ${gitError(ff)} — ${name} kept`;
        const n = (await git(['rev-list', '--count', `${before}..HEAD`], cwd)).stdout;
        onDefault = `on ${def} ${short(before)} → ${short(goal)} (${n} commit(s))`;
      }
    }

    const fetchNote = fetched.line.replace(/ \([^)]*\)$/, '');
    if (!(await localBranchExists(cwd, name)) && args.remote !== true) {
      return `✓ cleanup ${name}: ${onDefault}; ${name} already gone locally; ${fetchNote}`;
    }
    const deleted = await removeBranch(cwd, name, args.remote === true, remote);
    if (deleted.startsWith('✗')) {
      return `✗ ${NAME} ${name}: ${onDefault}; branch kept: ${deleted.replace(/^✗ git_branch delete: /, '')}`;
    }
    // Local delete done, forge delete refused: not a success.
    if (deleted.includes('✗ remote not deleted')) return `✗ ${NAME} ${name}: ${onDefault}; ${deleted.slice(2)}; ${fetchNote}`;
    return `✓ cleanup ${name}: ${onDefault}; ${deleted.slice(2)}; ${fetchNote}`;
  },
});
