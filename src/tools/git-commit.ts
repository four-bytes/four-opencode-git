// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tool } from '@opencode-ai/plugin';
import { branchRemote, protectedBranchesFor } from '../lib/default-branch';
import { conflictedPaths, currentBranch, git, gitError, hasSignature, inProgressReason, mergeInProgress, numstat, repoRoot, short } from '../lib/git-write';
import { logDebugEvent } from '../lib/debug-logger';

const MARKER = /^(?:<{7}|>{7})(?: |$)/m;

/** True when the file still carries a `<<<<<<<` or `>>>>>>>` conflict marker line; fails closed. */
function hasConflictMarkers(file: string): boolean {
  try {
    return MARKER.test(readFileSync(file, 'utf8'));
  } catch (err) {
    // Deleted in the resolution: no markers. Any other read error: assume markers, never commit blind.
    return (err as NodeJS.ErrnoException)?.code !== 'ENOENT';
  }
}

/** Concludes a merge in progress: stage the resolutions, refuse open conflicts, commit the whole merge. */
async function concludeMerge(cwd: string, branch: string, message: string, paths: string[], all: boolean): Promise<string> {
  // A cherry-pick/revert stopped alongside: not ours to conclude.
  for (const [marker, what] of [['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert'], ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase']] as const) {
    const p = await git(['rev-parse', '--git-path', marker], cwd);
    if (p.ok && existsSync(resolve(cwd, p.stdout))) return `✗ git_commit ${branch}: an unfinished ${what} is in progress — finish or abort it first`;
  }
  // Staging a conflicted file marks it resolved, markers and all: refuse while any still has them.
  // Conflicted paths are relative to the repository root, not to cwd (a subdirectory).
  const root = await repoRoot(cwd);
  const marked = (await conflictedPaths(cwd)).filter((p) => hasConflictMarkers(resolve(root, p)));
  if (marked.length > 0) {
    return `✗ git_commit ${branch}: conflict markers left in ${marked.slice(0, 10).join(', ')} — resolve them first`;
  }
  if (paths.length > 0) {
    const added = await git(['--literal-pathspecs', 'add', '--all', '--', ...paths], cwd);
    if (!added.ok) return `✗ git_commit ${branch}: ${gitError(added)}`;
  } else if (all) {
    const added = await git(['add', '--update'], cwd);
    if (!added.ok) return `✗ git_commit ${branch}: ${gitError(added)}`;
  }
  const conflicts = await conflictedPaths(cwd);
  if (conflicts.length > 0) {
    const shown = conflicts.slice(0, 10).join(', ');
    return `✗ git_commit ${branch}: merge has ${conflicts.length} unresolved conflict(s) — ${shown}; resolve and stage them (paths or all:true)`;
  }
  // A merge commit is always whole: no --only/--all here.
  const r = await git(['commit', '--quiet', ...(message ? [`--message=${message}`] : ['--no-edit'])], cwd);
  if (!r.ok) return `✗ git_commit ${branch}: ${gitError(r)}`;
  const head = (await git(['rev-parse', 'HEAD'], cwd)).stdout;
  const stat = await git(['diff', '--numstat', 'HEAD^1', 'HEAD'], cwd);
  const subject = (await git(['log', '-1', '--format=%s', 'HEAD'], cwd)).stdout;
  return `✓ concluded merge ${short(head)} on ${branch}: ${subject} (${numstat(stat.stdout)})`;
}

export const gitCommitTool = tool({
  description:
    'Commit on the current branch; one line of output. paths: stage exactly these paths (new, changed and deleted files under them) and commit only them; all:true commits every change to tracked files; neither: commits what is staged. During a merge (after git_merge reported conflicts) it concludes the merge: paths/all stage the resolved files, the commit takes the whole merge, message defaults to git\'s merge message; refuses while conflicts remain. Refuses a detached HEAD, a default/protected branch (main, master, the remote default, FOUR_GIT_PROTECTED_BRANCHES), an unfinished rebase/cherry-pick/revert and an empty commit. Never adds a co-author or tool signature, and refuses a message that carries one. Commit hooks run.',
  args: {
    message: tool.schema.string().optional().describe('Commit message: subject line, optionally a blank line and a body (optional only when concluding a merge)'),
    paths: tool.schema.array(tool.schema.string()).optional().describe('Paths to stage and commit (relative to the repo directory)'),
    all: tool.schema.boolean().optional().describe('Commit all changes to tracked files (default false)'),
  },
  async execute(args, ctx) {
    const cwd = ctx.directory;
    const message = String(args.message ?? '').trim();
    // Paths are taken as given (a name may start or end with a space); an empty one is an error,
    // never dropped: dropping the last one would fall through to committing whatever is staged.
    const paths = ((args.paths as string[] | undefined) ?? []).map((p) => String(p));
    if (paths.some((p) => p.trim() === '')) return '✗ git_commit: empty entry in paths';
    const all = args.all === true;
    if (message && hasSignature(message)) return '✗ git_commit: message carries a co-author or tool signature — remove it';
    if (all && paths.length > 0) return '✗ git_commit: give paths or all, not both';

    const branch = await currentBranch(cwd);
    if (!branch) return '✗ git_commit: HEAD is detached — switch to a branch first';
    const remote = await branchRemote(cwd, branch);
    const guarded = await protectedBranchesFor(cwd, remote);
    if (!guarded.ok) return `✗ git_commit ${branch}: ${guarded.error}`;
    if (guarded.names.has(branch)) return `✗ git_commit: ${branch} is a default/protected branch — commit on a feature branch`;
    if (await mergeInProgress(cwd)) return concludeMerge(cwd, branch, message, paths, all);
    if (message === '') return '✗ git_commit: empty message';
    const busy = await inProgressReason(cwd);
    if (busy) return `✗ git_commit ${branch}: ${busy} — finish or abort it first`;

    logDebugEvent('git_commit.start', { branch, paths: paths.length, all });
    let commitArgs: string[];
    if (paths.length > 0) {
      // --literal-pathspecs: `:(exclude)x` or `*` is a file name here, never pathspec magic.
      const added = await git(['--literal-pathspecs', 'add', '--all', '--', ...paths], cwd);
      if (!added.ok) return `✗ git_commit ${branch}: ${gitError(added)}`;
      if ((await git(['--literal-pathspecs', 'diff', '--cached', '--quiet', '--', ...paths], cwd)).ok) {
        return `✗ git_commit ${branch}: nothing to commit`;
      }
      commitArgs = ['--literal-pathspecs', 'commit', '--quiet', `--message=${message}`, '--only', '--', ...paths];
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
