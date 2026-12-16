// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// git_commit / git_push / git_post_merge_cleanup (#124 part B) on real
// repositories: a bare "remote" plus clones in a temp dir. No network, no forge.

import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitCommitTool } from '../src/tools/git-commit';
import { gitPushTool } from '../src/tools/git-push';
import { gitPostMergeCleanupTool } from '../src/tools/git-post-merge-cleanup';

/** Temp dirs of this file, removed after the suite. */
const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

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
  const root = tempDir('git-commit-push-');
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
    commit(work, 'gone.txt', 'g\n', 'add gone');
    commit(work, 'keep.txt', 'k\n', 'add keep');
    rmSync(join(work, 'gone.txt'));
    writeFileSync(join(work, 'keep.txt'), 'unstaged change\n'); // tracked, changed, not listed
    writeFileSync(join(work, 'new.txt'), 'n\n');
    writeFileSync(join(work, 'a.txt'), 'changed\n');
    writeFileSync(join(work, 'other.txt'), 'o\n');
    sh(work, 'add', 'other.txt'); // staged, but not part of this commit
    const out = await run(gitCommitTool, { message: 'feat: add new\n\nBody line.', paths: ['new.txt', 'a.txt', 'gone.txt'] }, work);
    expect(out).toMatch(/^✓ committed [0-9a-f]{7} on feat\/x: feat: add new \(3 file\(s\), \+2 -2\)$/);
    expect(sh(work, 'log', '-1', '--format=%B')).toBe('feat: add new\n\nBody line.');
    expect(sh(work, 'show', '--name-status', '--format=', 'HEAD').split('\n').sort()).toEqual(['A\tnew.txt', 'D\tgone.txt', 'M\ta.txt']);
    // Paths not listed keep their state: staged stays staged, unstaged stays unstaged.
    expect(sh(work, 'diff', '--cached', '--name-only')).toBe('other.txt');
    expect(sh(work, 'diff', '--name-only')).toBe('keep.txt');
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

describe('git_commit review hardening (PR #134)', () => {
  it('takes paths literally, never as pathspec magic, and refuses an empty entry', async () => {
    const { work } = setup();
    writeFileSync(join(work, 'a.txt'), 'changed\n');
    writeFileSync(join(work, 'secret.txt'), 'secret\n');
    // With magic, ':(exclude)secret.txt' would stage everything except secret.txt.
    expect(await run(gitCommitTool, { message: 'x', paths: [':(exclude)secret.txt'] }, work)).toMatch(/^✗ git_commit feat\/x: /);
    expect(sh(work, 'diff', '--cached', '--name-only')).toBe('');
    expect(await run(gitCommitTool, { message: 'x', paths: ['  '] }, work)).toBe('✗ git_commit: empty entry in paths');
  });

  it('a "Generated by" line in the body is prose, only in the trailer block a signature', async () => {
    const { work } = setup();
    writeFileSync(join(work, 'a.txt'), 'changed\n');
    const out = await run(gitCommitTool, { message: 'chore: regen\n\nGenerated by protoc from api.proto.\n\nRefs #1', all: true }, work);
    expect(out).toMatch(/^✓ committed .* chore: regen/);
  });
});

describe('git_push', () => {
  it('refuses a remote with several push URLs (the token is planned for one destination)', async () => {
    const { bare, work } = setup();
    commit(work, 'f.txt', 'f\n', 'f');
    sh(work, 'remote', 'set-url', '--add', '--push', 'origin', bare);
    sh(work, 'remote', 'set-url', '--add', '--push', 'origin', `${bare}-mirror`);
    expect(await run(gitPushTool, {}, work)).toBe('✗ git_push feat/x: origin has several push URLs — push to one destination per remote');
  });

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

  it('refuses remote_name "." (no remote: the fast-forward would silently be skipped)', async () => {
    const { work } = setup();
    expect(await run(gitPostMergeCleanupTool, { remote_name: '.' }, work)).toBe('✗ git_post_merge_cleanup: invalid remote "."');
    expect(sh(work, 'branch', '--show-current')).toBe('feat/x');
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

/** Remote whose default branch is `trunk`, so main/master protection alone would not catch it. */
function trunkSetup(): { root: string; bare: string; work: string } {
  const root = tempDir('git-trunk-');
  const bare = join(root, 'remote.git');
  sh(root, 'init', '-q', '--bare', '-b', 'trunk', bare);
  const seed = join(root, 'seed');
  sh(root, 'init', '-q', '-b', 'trunk', seed);
  commit(seed, 'a.txt', 'a\n', 'init');
  sh(seed, 'push', '-q', bare, 'trunk');
  const work = join(root, 'work');
  sh(root, 'clone', '-q', bare, work);
  sh(work, 'config', 'user.name', 't');
  sh(work, 'config', 'user.email', 't@example.test');
  return { root, bare, work };
}

describe('protected remote default branch, resolved live', () => {
  it('missing origin/HEAD: commit and push on trunk are refused (ls-remote --symref)', async () => {
    const { bare, work } = trunkSetup();
    sh(work, 'remote', 'set-head', 'origin', '-d');
    writeFileSync(join(work, 'a.txt'), 'changed\n');
    expect(await run(gitCommitTool, { message: 'x', all: true }, work)).toBe(
      '✗ git_commit: trunk is a default/protected branch — commit on a feature branch'
    );
    sh(work, 'commit', '-q', '-am', 'local');
    const before = sh(bare, 'rev-parse', 'refs/heads/trunk');
    expect(await run(gitPushTool, {}, work)).toBe('✗ git_push: trunk is a default/protected branch — never pushed directly');
    expect(sh(bare, 'rev-parse', 'refs/heads/trunk')).toBe(before);
  });

  it('stale origin/HEAD pointing elsewhere: the live default still protects trunk', async () => {
    const { work } = trunkSetup();
    sh(work, 'update-ref', 'refs/remotes/origin/old', 'HEAD');
    sh(work, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/old');
    writeFileSync(join(work, 'a.txt'), 'changed\n');
    expect(await run(gitCommitTool, { message: 'x', all: true }, work)).toBe(
      '✗ git_commit: trunk is a default/protected branch — commit on a feature branch'
    );
  });

  it('commit checks the branch\'s upstream remote, not origin', async () => {
    const { root, bare, work } = trunkSetup();
    // origin now points to a repo whose default is main; trunk's upstream is `up` (default trunk).
    const otherBare = join(root, 'other.git');
    sh(root, 'init', '-q', '--bare', '-b', 'main', otherBare);
    sh(work, 'remote', 'rename', 'origin', 'up');
    sh(work, 'remote', 'add', 'origin', otherBare);
    expect(sh(work, 'config', '--get', 'branch.trunk.remote')).toBe('up');
    writeFileSync(join(work, 'a.txt'), 'changed\n');
    expect(await run(gitCommitTool, { message: 'x', all: true }, work)).toBe(
      '✗ git_commit: trunk is a default/protected branch — commit on a feature branch'
    );
    expect(bare).toBeTruthy();
  });

  it('remote given as a path/URL: push asks that remote for its default', async () => {
    const { bare, work } = trunkSetup();
    sh(work, 'branch', '--unset-upstream');
    sh(work, 'commit', '-q', '--allow-empty', '-m', 'local');
    expect(await run(gitPushTool, { remote: bare }, work)).toBe('✗ git_push: trunk is a default/protected branch — never pushed directly');
  });

  it('fails safe: an unreachable remote without a cached HEAD refuses the commit', async () => {
    const { work } = setup();
    sh(work, 'remote', 'set-head', 'origin', '-d');
    sh(work, 'remote', 'set-url', 'origin', join(work, 'no-such-remote.git'));
    writeFileSync(join(work, 'a.txt'), 'changed\n');
    expect(await run(gitCommitTool, { message: 'x', all: true }, work)).toBe(
      '✗ git_commit feat/x: cannot determine the default branch of origin (remote unreachable, no cached origin/HEAD) — refusing'
    );
  });

  it('a repository without any remote protects main and master only', async () => {
    const dir = tempDir('git-noremote-');
    sh(dir, 'init', '-q', '-b', 'main');
    commit(dir, 'a.txt', 'a\n', 'init');
    sh(dir, 'config', 'user.name', 't');
    sh(dir, 'config', 'user.email', 't@example.test');
    sh(dir, 'switch', '-q', '-c', 'feat/local');
    writeFileSync(join(dir, 'a.txt'), 'b\n');
    expect(await run(gitCommitTool, { message: 'local work', all: true }, dir)).toMatch(/^✓ committed [0-9a-f]{7} on feat\/local/);
  });
});

describe('locale independence', () => {
  it('commit and push results do not depend on translated git output', async () => {
    // Real translations need a git build with gettext catalogs; where they exist this runs
    // translated, elsewhere it still pins that only exit codes and --porcelain flags are read.
    const saved = { LANGUAGE: process.env.LANGUAGE, LC_ALL: process.env.LC_ALL, LANG: process.env.LANG };
    Object.assign(process.env, { LANGUAGE: 'de', LC_ALL: 'de_DE.UTF-8', LANG: 'de_DE.UTF-8' });
    try {
      const { work, other } = setup();
      expect(await run(gitCommitTool, { message: 'x', all: true }, work)).toBe('✗ git_commit feat/x: nothing to commit');
      writeFileSync(join(work, 'f.txt'), 'f\n');
      expect(await run(gitCommitTool, { message: 'x', paths: ['f.txt'] }, work)).toContain('(1 file(s), +1 -0)');
      expect(await run(gitCommitTool, { message: 'x', paths: ['f.txt'] }, work)).toBe('✗ git_commit feat/x: nothing to commit');
      expect(await run(gitPushTool, {}, work)).toContain(': new branch at ');
      expect(await run(gitPushTool, {}, work)).toContain(': already up to date at ');
      sh(other, 'fetch', '-q', 'origin');
      sh(other, 'switch', '-q', 'feat/x');
      commit(other, 'o.txt', 'o\n', 'theirs');
      sh(other, 'push', '-q', 'origin', 'feat/x');
      sh(work, 'commit', '-q', '--allow-empty', '-m', 'mine');
      expect(await run(gitPushTool, {}, work)).toStartWith('✗ git_push feat/x: rejected — origin/feat/x has commits');
      expect(await run(gitPushTool, { force: true }, work)).toStartWith('✗ git_push feat/x: lease failed');
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
