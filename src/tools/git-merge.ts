// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { branchRemote, protectedBranchesFor } from '../lib/default-branch';
import { conflictedPaths, currentBranch, dirtyReason, git, gitError, hasSignature, inProgressReason, mergeInProgress, numstat, refExists, short } from '../lib/git-write';
import { logDebugEvent } from '../lib/debug-logger';

function listPaths(paths: string[]): string {
  const shown = paths.slice(0, 10).join(', ');
  return paths.length > 10 ? `${shown}, … (+${paths.length - 10})` : shown;
}

export const gitMergeTool = tool({
  description:
    'Merge a ref into the current branch with --no-ff (e.g. origin/main into a feature branch, the way to stay current without a force push); one line. Clean: the merge commit with its change against the branch. Conflict: the conflicted paths, and the tree stays in the merge state — fix the files, then git_commit (paths or all:true) concludes the merge; abort:true aborts it. Refuses a detached HEAD, a default/protected branch, uncommitted changes to tracked files and an unfinished merge/rebase. Never adds a co-author or tool signature. Hooks run.',
  args: {
    ref: tool.schema.string().optional().describe('Ref to merge, e.g. origin/main (required unless abort)'),
    message: tool.schema.string().optional().describe('Merge commit message (default: git\'s "Merge … into …")'),
    abort: tool.schema.boolean().optional().describe('Abort the merge in progress (default false)'),
  },
  async execute(args, ctx) {
    const cwd = ctx.directory;
    const branch = await currentBranch(cwd);
    if (!branch) return '✗ git_merge: HEAD is detached — switch to a branch first';
    const remote = await branchRemote(cwd, branch);
    const guarded = await protectedBranchesFor(cwd, remote);
    if (!guarded.ok) return `✗ git_merge ${branch}: ${guarded.error}`;
    if (guarded.names.has(branch)) return `✗ git_merge: ${branch} is a default/protected branch — merge into a feature branch`;

    if (args.abort === true) {
      if (!(await mergeInProgress(cwd))) return `✗ git_merge ${branch}: no merge in progress`;
      const r = await git(['merge', '--abort'], cwd);
      if (!r.ok) return `✗ git_merge ${branch}: ${gitError(r)}`;
      return `✓ merge aborted on ${branch} (${short((await git(['rev-parse', 'HEAD'], cwd)).stdout)})`;
    }

    const ref = String(args.ref ?? '').trim();
    if (!ref) return '✗ git_merge: ref is required';
    if (ref.startsWith('-')) return '✗ git_merge: ref must not start with "-"';
    const message = String(args.message ?? '').trim();
    if (message && hasSignature(message)) return '✗ git_merge: message carries a co-author or tool signature — remove it';
    const busy = await inProgressReason(cwd);
    if (busy) return `✗ git_merge ${branch}: ${busy} — finish or abort it first`;
    const dirty = await dirtyReason(cwd);
    if (dirty) return `✗ git_merge ${branch}: ${dirty} — commit first`;
    if (!(await refExists(cwd, ref))) return `✗ git_merge ${branch}: ${ref} is not a commit`;
    const target = (await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd)).stdout;
    if ((await git(['merge-base', '--is-ancestor', target, 'HEAD'], cwd)).ok) {
      return `✓ ${branch} already contains ${ref} (${short(target)}) — nothing to merge`;
    }

    logDebugEvent('git_merge.start', { branch, ref });
    const before = (await git(['rev-parse', 'HEAD'], cwd)).stdout;
    // The ref by name (checked above: a commit, no option), so git's message names it.
    const mergeArgs = ['merge', '--no-ff', '--no-edit', ...(message ? [`--message=${message}`] : []), ref];
    const r = await git(mergeArgs, cwd);
    if (!r.ok) {
      if (await mergeInProgress(cwd)) {
        const conflicts = await conflictedPaths(cwd);
        // No conflicts, yet stopped (e.g. a hook refused the merge commit): git's own reason.
        if (conflicts.length === 0) {
          return `✗ git_merge ${branch}: merging ${ref} stopped — ${gitError(r)}; git_commit concludes the merge, or git_merge abort:true`;
        }
        return `✗ git_merge ${branch}: ${conflicts.length} conflict(s) merging ${ref} — ${listPaths(conflicts)}; fix them, then git_commit (paths or all:true) concludes the merge, or git_merge abort:true`;
      }
      return `✗ git_merge ${branch}: ${gitError(r)}`;
    }
    const after = (await git(['rev-parse', 'HEAD'], cwd)).stdout;
    const stat = await git(['diff', '--numstat', before, after], cwd);
    return `✓ merged ${ref} (${short(target)}) into ${branch}: ${short(after)} (${numstat(stat.stdout)})`;
  },
});
