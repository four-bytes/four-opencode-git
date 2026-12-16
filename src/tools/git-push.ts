// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { describeAuth, gitAuthFor, looksLikeOption, remoteUrl, runGitAuthed, type GitAuthPlan } from '../lib/git-auth';
import { protectedBranchesFor } from '../lib/default-branch';
import { currentBranch, git, gitError, short } from '../lib/git-write';
import { logDebugEvent } from '../lib/debug-logger';

/**
 * Tip of `refs/heads/<branch>` on the push URL: sha, '' when absent, null when the
 * remote cannot be asked. Uses the push URL explicitly, so the push credentials
 * never go to a different fetch URL.
 */
async function remoteTip(cwd: string, remote: string, branch: string, plan: GitAuthPlan): Promise<string | null> {
  const target = (await remoteUrl(cwd, remote, true)) ?? remote;
  const r = await runGitAuthed(['ls-remote', target, `refs/heads/${branch}`], cwd, plan, 20_000);
  if (!r.ok) return null;
  return r.stdout.split('\n').find((l) => l.endsWith(`\trefs/heads/${branch}`))?.split('\t')[0] ?? '';
}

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
    const guarded = await protectedBranchesFor(cwd, remote);
    if (!guarded.ok) return `✗ git_push ${branch}: ${guarded.error}`;
    if (guarded.names.has(branch)) return `✗ git_push: ${branch} is a default/protected branch — never pushed directly`;
    // A branch created from origin/main may track it: pushing "upstream" would land on main.
    if (upMerge && (upMerge !== `refs/heads/${branch}` || (upRemote && upRemote !== remote))) {
      return `✗ git_push ${branch}: its upstream is ${upRemote || '?'} ${upMerge}, not ${remote} refs/heads/${branch} — refusing`;
    }

    const head = (await git(['rev-parse', 'HEAD'], cwd)).stdout;
    const tracking = `refs/remotes/${remote}/${branch}`;
    const old = (await git(['rev-parse', '--verify', '--quiet', tracking], cwd)).stdout;
    // --porcelain: one machine-readable status line per ref, independent of the locale.
    // --recurse-submodules=no: the askpass would answer a submodule's host with this token.
    const pushArgs = ['push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no', '--set-upstream'];
    // Lease on the last fetched state; '' = the remote branch must not exist yet.
    if (args.force === true) pushArgs.push(`--force-with-lease=refs/heads/${branch}:${old}`);
    pushArgs.push(remote, `refs/heads/${branch}:refs/heads/${branch}`);

    // git pushes to every push URL, but the token is planned for the first: one URL only.
    const pushUrls = await git(['remote', 'get-url', '--push', '--all', remote], cwd);
    if (pushUrls.ok && pushUrls.stdout.split('\n').filter((l) => l.trim() !== '').length > 1) {
      return `✗ git_push ${branch}: ${remote} has several push URLs — push to one destination per remote`;
    }

    logDebugEvent('git_push.start', { branch, remote, force: args.force === true });
    const plan = await gitAuthFor(cwd, remote, true);
    const r = await runGitAuthed(pushArgs, cwd, plan);
    const auth = describeAuth(plan);
    // `<flag>\t<from>:<to>\t<summary>`: * new, ' ' fast-forward, + forced, = up to date, ! rejected.
    const status = r.stdout.split('\n').find((l) => /^[ *+=!-]\t/.test(l) && l.includes(`:refs/heads/${branch}\t`));
    const flag = status?.[0];
    const summary = status?.split('\t')[2] ?? '';
    if (!r.ok || flag === '!') {
      // Why it was rejected, from the remote's actual branch tip, not from git's (translated) prose.
      const theirs = flag === '!' ? await remoteTip(cwd, remote, branch, plan) : null;
      if (theirs !== null) {
        if (args.force === true && theirs !== old) {
          return `✗ git_push ${branch}: lease failed — ${remote}/${branch} changed since the last fetch; git_fetch and check, nothing pushed (${auth})`;
        }
        if (args.force !== true && theirs !== '' && !(await git(['merge-base', '--is-ancestor', theirs, head], cwd)).ok) {
          return `✗ git_push ${branch}: rejected — ${remote}/${branch} has commits this branch lacks; git_pull, or force:true to overwrite (${auth})`;
        }
      }
      // Otherwise the remote refused it (hook, protection): pass its reason on, redacted.
      if (summary) return `✗ git_push ${branch}: ${summary} (${auth})`;
      return `✗ git_push ${branch}: ${gitError(r)} (${auth})`;
    }

    let what: string;
    // The porcelain flag decides; the tracking ref only adds a count when it exists.
    if (flag === '*') what = `new branch at ${short(head)}`;
    else if (flag === '=') what = `already up to date at ${short(head)}`;
    else if (flag === '+') what = old ? `forced ${short(old)} → ${short(head)} (with lease)` : `forced to ${short(head)} (with lease)`;
    else if (!old) what = `updated existing branch to ${short(head)}`;
    else {
      const n = (await git(['rev-list', '--count', `${old}..${head}`], cwd)).stdout;
      what = `${short(old)} → ${short(head)} (${n} commit(s))`;
    }
    return `✓ pushed ${branch} to ${remote}: ${what}, upstream ${remote}/${branch} (${auth})`;
  },
});
