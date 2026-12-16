// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { describeAuth, gitAuthFor, runGitAuthed } from '../lib/git-auth';
import { currentBranch, dirtyReason, git, gitError, short } from '../lib/git-write';
import { logDebugEvent } from '../lib/debug-logger';

export const gitPullTool = tool({
  description:
    'Fast-forward the current branch to its upstream (fetch + merge --ff-only). Refuses on a detached HEAD, a branch without upstream, uncommitted changes to tracked files or a diverged branch — never merges or rebases. One line. Same token auth as git_fetch.',
  args: {},
  async execute(_args, ctx) {
    const cwd = ctx.directory;
    const branch = await currentBranch(cwd);
    if (!branch) return '✗ git_pull: HEAD is detached — switch to a branch first';
    const dirty = await dirtyReason(cwd);
    if (dirty) return `✗ git_pull ${branch}: ${dirty} — commit or stash first`;

    const upstream = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], cwd);
    if (!upstream.ok) return `✗ git_pull ${branch}: no upstream branch set`;
    const remote = (await git(['config', '--get', `branch.${branch}.remote`], cwd)).stdout || 'origin';
    const merge = (await git(['config', '--get', `branch.${branch}.merge`], cwd)).stdout;
    // Config values reach git fetch as arguments: refuse option-like or refspec values.
    if (remote.startsWith('-') || merge.startsWith('-') || merge.includes(':')) {
      return `✗ git_pull ${branch}: refusing branch.${branch}.remote/.merge from config (${remote} ${merge})`;
    }
    if (remote === '.') return `✗ git_pull ${branch}: upstream is a local branch (${upstream.stdout}) — nothing to fetch`;

    logDebugEvent('git_pull.start', { branch, upstream: upstream.stdout });
    // Fetch exactly the upstream branch into its tracking ref; a custom remote.<name>.fetch
    // (--refmap=) can never update another ref, and submodules are not fetched.
    const tracking = (await git(['rev-parse', '--symbolic-full-name', '@{u}'], cwd)).stdout;
    if (!merge.startsWith('refs/heads/') || !tracking.startsWith('refs/remotes/')) {
      return `✗ git_pull ${branch}: upstream ${merge || '?'} → ${tracking || '?'} is not a remote branch`;
    }
    const plan = await gitAuthFor(cwd, remote);
    const fetched = await runGitAuthed(
      ['fetch', '--no-tags', '--no-recurse-submodules', '--refmap=', remote, `+${merge}:${tracking}`],
      cwd,
      plan
    );
    if (!fetched.ok) return `✗ git_pull ${branch}: fetch failed: ${gitError(fetched)} (${describeAuth(plan)})`;

    const before = (await git(['rev-parse', 'HEAD'], cwd)).stdout;
    const target = (await git(['rev-parse', '@{u}'], cwd)).stdout;
    if (before === target) return `✓ ${branch} is up to date with ${upstream.stdout} (${short(before)})`;
    if ((await git(['merge-base', '--is-ancestor', '@{u}', 'HEAD'], cwd)).ok) {
      const ahead = (await git(['rev-list', '--count', '@{u}..HEAD'], cwd)).stdout;
      return `✓ ${branch} is ahead of ${upstream.stdout} by ${ahead} commit(s) — nothing to pull`;
    }
    const ff = await git(['merge-base', '--is-ancestor', 'HEAD', '@{u}'], cwd);
    if (!ff.ok) return `✗ git_pull ${branch}: diverged from ${upstream.stdout} — not a fast-forward, nothing changed`;

    const merged = await git(['merge', '--ff-only', '--quiet', '@{u}'], cwd);
    if (!merged.ok) return `✗ git_pull ${branch}: ${gitError(merged)}`;
    const count = (await git(['rev-list', '--count', `${before}..HEAD`], cwd)).stdout;
    return `✓ fast-forwarded ${branch} ${short(before)} → ${short(target)} (${count} commit(s) from ${upstream.stdout})`;
  },
});
