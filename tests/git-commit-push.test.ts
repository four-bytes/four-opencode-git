// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// git_commit / git_push / git_post_merge_cleanup (#124 part B) on real
// repositories: a bare "remote" plus clones in a temp dir. No network, no forge.

import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitCommitTool } from '../src/tools/git-commit';
import { gitPushTool } from '../src/tools/git-push';
import { gitPostMergeCleanupTool } from '../src/tools/git-post-merge-cleanup';

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.test',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.test',
};

function sh(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(['git', ...args], { cwd, env: ENV, stdout: 'pipe', stderr: 'pipe' });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

function commit(cwd: string, file: string, content: string, msg: string): string {
  writeFileSync(join(cwd, file), content);
  sh(cwd, 'add', file);
  sh(cwd, 'commit', '-q', '-m', msg);
  return sh(cwd, 'rev-parse', 'HEAD');
}

/** bare remote with main, a clone `work` on a new feat/x (no upstream) and a second clone `other`. */
function setup(): { root: string; bare: string; work: string; other: string } {
  const root = mkdtempSync(join(tmpdir(), 'git-commit-push-'));
  const bare = join(root, 'remote.git');
  sh(root, 'init', '-q', '--bare', '-b', 'main', bare);
  const seed = join(root, 'seed');
  sh(root, 'init', '-q', '-b', 'main', seed);
  commit(seed, 'a.txt', 'a\n', 'init');
  sh(seed, 'remote', 'add', 'origin', bare);
  sh(seed, 'push', '-q', 'origin', 'main');
  const work = join(root, 'work');
  const other = join(root, 'other');
  sh(root, 'clone', '-q', bare, work);
  sh(root, 'clone', '-q', bare, other);
  for (const dir of [work, other]) {
    sh(dir, 'config', 'user.name', 't');
    sh(dir, 'config', 'user.email', 't@example.test');
  }
  sh(work, 'switch', '-q', '--no-track', '-c', 'feat/x', 'origin/main');
  return { root, bare, work, other };
}

const ctx = (directory: string): any => ({ directory, worktree: directory, sessionID: 't', messageID: 't', agent: 't' });
const run = (t: any, args: Record<string, unknown>, dir: string): Promise<string> => t.execute(args, ctx(dir));

const savedProtected = process.env.FOUR_GIT_PROTECTED_BRANCHES;
afterEach(() => {
  if (savedProtected === undefined) delete process.env.FOUR_GIT_PROTECTED_BRANCHES;
  else process.env.FOUR_GIT_PROTECTED_BRANCHES = savedProtected;
});

describe('git_commit', () => {
  it('paths: stages and commits exactly those paths (new, changed, deleted), the message verbatim', async () => {
    const { work } = setup();
    writeFileSync(join(work, 'new.txt'), 'n\n');
    writeFileSync(join(work, 'a.txt'), 'changed\n');
    writeFileSync(join(work, 'other.txt'), 'o\n');
    sh(work, 'add', 'other.txt'); // staged, but not part of this commit
    const out = await run(gitCommitTool, { message: 'feat: add new\n\nBody line.', paths: ['new.txt', 'a.txt'] }, work);
    expect(out).toMatch(/^✓ committed [0-9a-f]{7} on feat\/x: feat: add new \(2 file\(s\), \+2 -1\)$/);
    expect(sh(work, 'log', '-1', '--format=%B')).toBe('feat: add new\n\nBody line.');
    expect(sh(work, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort()).toEqual(['a.txt', 'new.txt']);
    expect(sh(work, 'diff', '--cached', '--name-only')).toBe('other.txt');
  });

  it('all: commits tracked changes, never untracked files; default: commits what is staged', async () => {
    const { work } = setup();
    writeFileSync(join(work, 'a.txt'), 'changed\n');
    writeFileSync(join(work, 'untracked.txt'), 'u\n');
    expect(await run(gitCommitTool, { message: 'chore: all', all: true }, work)).toContain('(1 file(s), +1 -1)');
    expect(sh(work, 'status', '--porcelain')).toBe('?? untracked.txt');

    expect(await run(gitCommitTool, { message: 'chore: nothing' }, work)).toBe('✗ git_commit feat/x: nothing staged — give paths or all:true');
    sh(work, 'add', 'untracked.txt');
    expect(await run(gitCommitTool, { message: 'chore: staged' }, work)).toMatch(/^✓ committed .* chore: staged \(1 file/);
    expect(await run(gitCommitTool, { message: 'chore: again', all: true }, work)).toBe('✗ git_commit feat/x: nothing to commit');
  });

  it('refuses default/protected branches, detached HEAD, signatures, bad args and an unfinished merge', async () => {
    const { work } = setup();
    writeFileSync(join(work, 'a.txt'), 'changed\n');
    for (const message of ['x\n\nCo-Authored-By: Someone <a@b>', 'x\n\n🤖 Generated with a tool', 'x\n\nGenerated with Something']) {
      expect(await run(gitCommitTool, { message, all: true }, work)).toBe('✗ git_commit: message carries a co-author or tool signature — remove it');
    }
    expect(await run(gitCommitTool, { message: '  ', all: true }, work)).toBe('✗ git_commit: empty message');
    expect(await run(gitCommitTool, { message: 'x', all: true, paths: ['a.txt'] }, work)).toBe('✗ git_commit: give paths or all, not both');

    process.env.FOUR_GIT_PROTECTED_BRANCHES = 'develop, feat/x';
    expect(await run(gitCommitTool, { message: 'x', all: true }, work)).toBe(
      '✗ git_commit: feat/x is a default/protected branch — commit on a feature branch'
    );
    delete process.env.FOUR_GIT_PROTECTED_BRANCHES;

    sh(work, 'stash', '-q');
    sh(work, 'switch', '-q', 'main');
    writeFileSync(join(work, 'a.txt'), 'on main\n');
    expect(await run(gitCommitTool, { message: 'x', all: true }, work)).toBe(
      '✗ git_commit: main is a default/protected branch — commit on a feature branch'
    );
    sh(work, 'checkout', '-q', '--', 'a.txt');
    sh(work, 'checkout', '-q', '--detach');
    expect(await run(gitCommitTool, { message: 'x', all: true }, work)).toBe('✗ git_commit: HEAD is detached — switch to a branch first');

    // Unfinished merge: a conflicting merge leaves MERGE_HEAD.
    sh(work, 'switch', '-q', 'feat/x');
    commit(work, 'a.txt', 'feat side\n', 'feat side');
    sh(work, 'switch', '-q', '-c', 'feat/y', 'main');
    commit(work, 'a.txt', 'y side\n', 'y side');
    Bun.spawnSync(['git', 'merge', 'feat/x'], { cwd: work, env: ENV });
    expect(await run(gitCommitTool, { message: 'x', all: true }, work)).toBe(
      '✗ git_commit feat/y: an unfinished merge is in progress — finish or abort it first'
    );
  });
});

describe('git_push', () => {
  it('pushes a new branch to the same name, sets upstream, then reports commits and up to date', async () => {
    const { bare, work } = setup();
    const c1 = commit(work, 'f.txt', 'f\n', 'f');
    expect(await run(gitPushTool, {}, work)).toBe(
      `✓ pushed feat/x to origin: new branch at ${c1.slice(0, 7)}, upstream origin/feat/x (no credentials)`
    );
    expect(sh(bare, 'rev-parse', 'refs/heads/feat/x')).toBe(c1);
    expect(sh(work, 'rev-parse', '--abbrev-ref', '@{u}')).toBe('origin/feat/x');

    const c2 = commit(work, 'g.txt', 'g\n', 'g');
    expect(await run(gitPushTool, {}, work)).toBe(
      `✓ pushed feat/x to origin: ${c1.slice(0, 7)} → ${c2.slice(0, 7)} (1 commit(s)), upstream origin/feat/x (no credentials)`
    );
    expect(await run(gitPushTool, {}, work)).toContain('already up to date');
  });

  it('refuses main, a detached HEAD, a branch tracking another branch, and option-like remotes', async () => {
    const { bare, work } = setup();
    const mainBefore = sh(bare, 'rev-parse', 'refs/heads/main');
    sh(work, 'switch', '-q', 'main');
    commit(work, 'm.txt', 'm\n', 'm');
    expect(await run(gitPushTool, {}, work)).toBe('✗ git_push: main is a default/protected branch — never pushed directly');

    // A branch created with tracking from origin/main: plain `git push` would update main.
    sh(work, 'switch', '-q', '--track', '-c', 'feat/tracks-main', 'origin/main');
    commit(work, 't.txt', 't\n', 't');
    expect(await run(gitPushTool, {}, work)).toBe(
      '✗ git_push feat/tracks-main: its upstream is origin refs/heads/main, not origin refs/heads/feat/tracks-main — refusing'
    );
    expect(sh(bare, 'rev-parse', 'refs/heads/main')).toBe(mainBefore);

    expect(await run(gitPushTool, { remote: '--receive-pack=touch pwned' }, work)).toBe('✗ git_push: invalid remote "--receive-pack=touch pwned"');
    expect(existsSync(join(work, 'pwned'))).toBe(false);
    sh(work, 'checkout', '-q', '--detach');
    expect(await run(gitPushTool, {}, work)).toBe('✗ git_push: HEAD is detached — switch to a branch first');
  });

  it('non-fast-forward is rejected; force uses a lease that fails on a stale view and works after a fetch', async () => {
    const { bare, work, other } = setup();
    commit(work, 'f.txt', 'f\n', 'f');
    await run(gitPushTool, {}, work);

    sh(other, 'fetch', '-q', 'origin');
    sh(other, 'switch', '-q', 'feat/x');
    const theirs = commit(other, 'o.txt', 'o\n', 'theirs');
    sh(other, 'push', '-q', 'origin', 'feat/x');

    sh(work, 'commit', '-q', '--amend', '-m', 'f amended');
    const mine = sh(work, 'rev-parse', 'HEAD');
    expect(await run(gitPushTool, {}, work)).toStartWith(
      '✗ git_push feat/x: rejected — origin/feat/x has commits this branch lacks; git_pull, or force:true to overwrite'
    );
    // Our view of origin/feat/x is stale (their commit not fetched): the lease protects it.
    expect(await run(gitPushTool, { force: true }, work)).toStartWith(
      '✗ git_push feat/x: lease failed — origin/feat/x changed since the last fetch'
    );
    expect(sh(bare, 'rev-parse', 'refs/heads/feat/x')).toBe(theirs);

    sh(work, 'fetch', '-q', 'origin');
    expect(await run(gitPushTool, { force: true }, work)).toBe(
      `✓ pushed feat/x to origin: forced ${theirs.slice(0, 7)} → ${mine.slice(0, 7)} (with lease), upstream origin/feat/x (no credentials)`
    );
    expect(sh(bare, 'rev-parse', 'refs/heads/feat/x')).toBe(mine);
  });
});

describe('git_post_merge_cleanup', () => {
  it('after a fast-forward merge: switch to main, fast-forward, delete the branch, prune', async () => {
    const { work, other } = setup();
    commit(work, 'f.txt', 'f\n', 'feature');
    await run(gitPushTool, {}, work);
    // "Merge" on the remote: fast-forward main to the branch, delete the branch.
    sh(other, 'fetch', '-q', 'origin');
    sh(other, 'merge', '-q', '--ff-only', 'origin/feat/x');
    sh(other, 'push', '-q', 'origin', 'main', ':feat/x');

    const before = sh(work, 'rev-parse', 'main');
    const out = await run(gitPostMergeCleanupTool, {}, work);
    const tip = sh(work, 'rev-parse', 'HEAD');
    expect(out).toBe(
      `✓ cleanup feat/x: on main ${before.slice(0, 7)} → ${tip.slice(0, 7)} (1 commit(s)); deleted feat/x locally (merged); fetched origin: 1 updated, 1 pruned`
    );
    expect(sh(work, 'branch', '--show-current')).toBe('main');
    expect(sh(work, 'branch', '--list', 'feat/x')).toBe('');
  });

  it('keeps an unmerged branch and says so; refuses dirty trees and protected branches', async () => {
    const { work } = setup();
    commit(work, 'f.txt', 'f\n', 'feature');
    writeFileSync(join(work, 'a.txt'), 'dirty\n');
    expect(await run(gitPostMergeCleanupTool, {}, work)).toBe(
      '✗ git_post_merge_cleanup feat/x: 1 uncommitted change(s) to tracked files — commit or stash first'
    );
    sh(work, 'checkout', '-q', '--', 'a.txt');
    expect(await run(gitPostMergeCleanupTool, { branch: 'main' }, work)).toBe(
      '✗ git_post_merge_cleanup: main is a default/protected branch — nothing to clean up'
    );
    const tip = sh(work, 'rev-parse', 'feat/x');
    // No forge can confirm a squash merge (origin is a local path): the branch stays.
    expect(await run(gitPostMergeCleanupTool, {}, work)).toMatch(
      new RegExp(`^✗ git_post_merge_cleanup feat/x: on main at [0-9a-f]{7}; branch kept: feat/x is not merged and no merged PR/MR has its head ${tip.slice(0, 7)} — nothing deleted$`)
    );
    expect(sh(work, 'rev-parse', 'feat/x')).toBe(tip);
  });

  it('refuses when the default branch is checked out in another worktree', async () => {
    const { root, work } = setup();
    sh(work, 'switch', '-q', 'main');
    const wt = join(root, 'wt');
    sh(work, 'worktree', 'add', '-q', wt, 'feat/x');
    expect(await run(gitPostMergeCleanupTool, {}, wt)).toBe(
      `✗ git_post_merge_cleanup feat/x: main is checked out in ${work} — run the cleanup there, then git_worktree remove this one`
    );
  });
});
