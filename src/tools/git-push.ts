// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { describeAuth, gitAuthFor, looksLikeOption, runGitAuthed } from '../lib/git-auth';
import { currentBranch, git, gitError, protectedLocalNames, short } from '../lib/git-write';
import { logDebugEvent } from '../lib/debug-logger';

export const gitPushTool = tool({
  description:
    'Push the current branch to the branch of the same name on the remote (explicit refspec, never another branch); sets the upstream. One line of output. Refuses a detached HEAD, a default/protected branch (main, master, the remote default, FOUR_GIT_PROTECTED_BRANCHES) and a branch whose upstream is a different branch. force:true uses --force-with-lease against the last fetched remote state, never a plain --force. Credentials like git_fetch: the configured forge token for that exact HTTPS host, gh for github.com, ssh as is — never the credential helper, no browser prompt.',
  args: {
    remote: tool.schema.string().optional().describe('Remote (default: the upstream remote, else origin)'),
    force: tool.schema.boolean().optional().describe('Overwrite the remote branch with --force-with-lease (default false)'),
  },
  async execute(args, ctx) {
    const cwd = ctx.directory;
    const branch = await currentBranch(cwd);
    if (!branch) return '✗ git_push: HEAD is detached — switch to a branch first';

    const upRemote = (await git(['config', '--get', `branch.${branch}.remote`], cwd)).stdout;
    const upMerge = (await git(['config', '--get', `branch.${branch}.merge`], cwd)).stdout;
    const remote = (args.remote as string | undefined)?.trim() || upRemote || 'origin';
    if (remote === '.' || looksLikeOption(remote)) return `✗ git_push: invalid remote "${remote}"`;
    if ((await protectedLocalNames(cwd, remote)).has(branch)) {
      return `✗ git_push: ${branch} is a default/protected branch — never pushed directly`;
    }
    // A branch created from origin/main may track it: pushing "upstream" would land on main.
    if (upMerge && (upMerge !== `refs/heads/${branch}` || (upRemote && upRemote !== remote))) {
      return `✗ git_push ${branch}: its upstream is ${upRemote || '?'} ${upMerge}, not ${remote} refs/heads/${branch} — refusing`;
    }

    const head = (await git(['rev-parse', 'HEAD'], cwd)).stdout;
    const tracking = `refs/remotes/${remote}/${branch}`;
    const old = (await git(['rev-parse', '--verify', '--quiet', tracking], cwd)).stdout;
    const pushArgs = ['push', '--no-follow-tags', '--set-upstream'];
    // Lease on the last fetched state; '' = the remote branch must not exist yet.
    if (args.force === true) pushArgs.push(`--force-with-lease=refs/heads/${branch}:${old}`);
    pushArgs.push(remote, `refs/heads/${branch}:refs/heads/${branch}`);

    logDebugEvent('git_push.start', { branch, remote, force: args.force === true });
    const plan = await gitAuthFor(cwd, remote, true);
    const r = await runGitAuthed(pushArgs, cwd, plan);
    const auth = describeAuth(plan);
    if (!r.ok) {
      const out = `${r.stderr}\n${r.stdout}`;
      if (/stale info/i.test(out)) {
        return `✗ git_push ${branch}: lease failed — ${remote}/${branch} changed since the last fetch; git_fetch and check, nothing pushed (${auth})`;
      }
      if (/non-fast-forward|\[rejected\]|fetch first/i.test(out)) {
        return `✗ git_push ${branch}: rejected — ${remote}/${branch} has commits this branch lacks; git_pull, or force:true to overwrite (${auth})`;
      }
      return `✗ git_push ${branch}: ${gitError(r)} (${auth})`;
    }

    let what: string;
    if (!old) what = `new branch at ${short(head)}`;
    else if (old === head) what = `already up to date at ${short(head)}`;
    else if ((await git(['merge-base', '--is-ancestor', old, head], cwd)).ok) {
      const n = (await git(['rev-list', '--count', `${old}..${head}`], cwd)).stdout;
      what = `${short(old)} → ${short(head)} (${n} commit(s))`;
    } else what = `forced ${short(old)} → ${short(head)} (with lease)`;
    return `✓ pushed ${branch} to ${remote}: ${what}, upstream ${remote}/${branch} (${auth})`;
  },
});
