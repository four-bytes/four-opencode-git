// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { currentBranch, git, gitError, inProgressReason, protectedLocalNames, short } from '../lib/git-write';
import { logDebugEvent } from '../lib/debug-logger';

/** Co-author trailers and tool signatures: never written by this tool, refused in a message. */
const SIGNATURE = /^\s*(?:co-authored-by\s*:|generated (?:with|by)\b)|🤖/im;

/** `3 files changed, 10 insertions(+), 2 deletions(-)` → `3 files, +10 -2`. */
function shortstat(line: string): string {
  const n = (re: RegExp) => Number(line.match(re)?.[1] ?? 0);
  return `${n(/(\d+) files? changed/)} file(s), +${n(/(\d+) insertions?/)} -${n(/(\d+) deletions?/)}`;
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
    if ((await protectedLocalNames(cwd)).has(branch)) return `✗ git_commit: ${branch} is a default/protected branch — commit on a feature branch`;
    const busy = await inProgressReason(cwd);
    if (busy) return `✗ git_commit ${branch}: ${busy} — finish or abort it first`;

    logDebugEvent('git_commit.start', { branch, paths: paths.length, all });
    let commitArgs: string[];
    if (paths.length > 0) {
      const added = await git(['add', '--all', '--', ...paths], cwd);
      if (!added.ok) return `✗ git_commit ${branch}: ${gitError(added)}`;
      commitArgs = ['commit', '--quiet', `--message=${message}`, '--only', '--', ...paths];
    } else if (all) {
      commitArgs = ['commit', '--quiet', '--all', `--message=${message}`];
    } else {
      const staged = await git(['diff', '--cached', '--quiet'], cwd);
      if (staged.ok) return `✗ git_commit ${branch}: nothing staged — give paths or all:true`;
      commitArgs = ['commit', '--quiet', `--message=${message}`];
    }

    const before = (await git(['rev-parse', '--verify', '--quiet', 'HEAD'], cwd)).stdout;
    const r = await git(commitArgs, cwd);
    const after = (await git(['rev-parse', '--verify', '--quiet', 'HEAD'], cwd)).stdout;
    if (!r.ok || after === before) {
      const nothing = r.ok || /nothing (?:to commit|added)|no changes added/i.test(`${r.stdout}\n${r.stderr}`);
      return `✗ git_commit ${branch}: ${nothing ? 'nothing to commit' : gitError(r)}`;
    }
    const stat = await git(['show', '--shortstat', '--format=', 'HEAD'], cwd);
    const subject = message.split('\n')[0];
    return `✓ committed ${short(after)} on ${branch}: ${subject} (${shortstat(stat.stdout)})`;
  },
});
