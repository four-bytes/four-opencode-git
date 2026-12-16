// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { branchRemote, protectedBranchesFor } from '../lib/default-branch';
import { currentBranch, git, gitError, inProgressReason, short } from '../lib/git-write';
import { logDebugEvent } from '../lib/debug-logger';

/** Co-author trailers and tool signatures: never written by this tool, refused in a message. */
const SIGNATURE = /^\s*(?:co-authored-by\s*:|generated (?:with|by)\b)|🤖/im;

/** `git show --numstat` lines (`added<TAB>deleted<TAB>path`, `-` for binary) → `2 file(s), +10 -2`. */
function numstat(out: string): string {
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

export const gitCommitTool = tool({
  description:
    'Commit on the current branch; one line of output. paths: stage exactly these paths (new, changed and deleted files under them) and commit only them; all:true commits every change to tracked files; neither: commits what is staged. Refuses a detached HEAD, a default/protected branch (main, master, the remote default, FOUR_GIT_PROTECTED_BRANCHES), an unfinished merge/rebase and an empty commit. Never adds a co-author or tool signature, and refuses a message that carries one. Commit hooks run.',
  args: {
    message: tool.schema.string().describe('Commit message: subject line, optionally a blank line and a body'),
    paths: tool.schema.array(tool.schema.string()).optional().describe('Paths to stage and commit (relative to the repo directory)'),
    all: tool.schema.boolean().optional().describe('Commit all changes to tracked files (default false)'),
  },
  async execute(args, ctx) {
    const cwd = ctx.directory;
    const message = String(args.message ?? '').trim();
    const paths = ((args.paths as string[] | undefined) ?? []).map((p) => String(p).trim()).filter((p) => p !== '');
    const all = args.all === true;
    if (message === '') return '✗ git_commit: empty message';
    if (SIGNATURE.test(message)) return '✗ git_commit: message carries a co-author or tool signature — remove it';
    if (all && paths.length > 0) return '✗ git_commit: give paths or all, not both';

    const branch = await currentBranch(cwd);
    if (!branch) return '✗ git_commit: HEAD is detached — switch to a branch first';
    const remote = await branchRemote(cwd, branch);
    const guarded = await protectedBranchesFor(cwd, remote);
    if (!guarded.ok) return `✗ git_commit ${branch}: ${guarded.error}`;
    if (guarded.names.has(branch)) return `✗ git_commit: ${branch} is a default/protected branch — commit on a feature branch`;
    const busy = await inProgressReason(cwd);
    if (busy) return `✗ git_commit ${branch}: ${busy} — finish or abort it first`;

    logDebugEvent('git_commit.start', { branch, paths: paths.length, all });
    let commitArgs: string[];
    if (paths.length > 0) {
      const added = await git(['add', '--all', '--', ...paths], cwd);
      if (!added.ok) return `✗ git_commit ${branch}: ${gitError(added)}`;
      if ((await git(['diff', '--cached', '--quiet', '--', ...paths], cwd)).ok) return `✗ git_commit ${branch}: nothing to commit`;
      commitArgs = ['commit', '--quiet', `--message=${message}`, '--only', '--', ...paths];
    } else if (all) {
      const unchanged = (await git(['diff', '--quiet'], cwd)).ok && (await git(['diff', '--cached', '--quiet'], cwd)).ok;
      if (unchanged) return `✗ git_commit ${branch}: nothing to commit`;
      commitArgs = ['commit', '--quiet', '--all', `--message=${message}`];
    } else {
      const staged = await git(['diff', '--cached', '--quiet'], cwd);
      if (staged.ok) return `✗ git_commit ${branch}: nothing staged — give paths or all:true`;
      commitArgs = ['commit', '--quiet', `--message=${message}`];
    }

    const before = (await git(['rev-parse', '--verify', '--quiet', 'HEAD'], cwd)).stdout;
    const r = await git(commitArgs, cwd);
    const after = (await git(['rev-parse', '--verify', '--quiet', 'HEAD'], cwd)).stdout;
    if (!r.ok) return `✗ git_commit ${branch}: ${gitError(r)}`;
    if (after === before) return `✗ git_commit ${branch}: nothing to commit`;
    const stat = await git(['show', '--numstat', '--format=', 'HEAD'], cwd);
    const subject = message.split('\n')[0];
    return `✓ committed ${short(after)} on ${branch}: ${subject} (${numstat(stat.stdout)})`;
  },
});
