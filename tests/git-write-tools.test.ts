// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// git_fetch / git_pull / git_branch / git_worktree (#124) on real repositories:
// a bare "remote" plus clones in a temp dir. No network, no forge.

import { afterAll, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchRemote, gitFetchTool } from '../src/tools/git-fetch';
import { remoteUrl } from '../src/lib/git-auth';
import { gitPullTool } from '../src/tools/git-pull';
import { gitBranchTool } from '../src/tools/git-branch';
import { gitWorktreeTool, parseWorktrees } from '../src/tools/git-worktree';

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
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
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

/** bare remote with main (1 commit), a clone `work` and a second clone `other`. */
function setup(): { root: string; bare: string; work: string; other: string } {
  const root = tempDir('git-write-');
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
  return { root, bare, work, other };
}

const ctx = (directory: string): any => ({ directory, worktree: directory, sessionID: 't', messageID: 't', agent: 't' });
const run = (t: any, args: Record<string, unknown>, dir: string): Promise<string> => t.execute(args, ctx(dir));

describe('git_fetch', () => {
  it('reports new, updated and pruned remote branches in one line', async () => {
    const { work, other } = setup();
    sh(other, 'switch', '-q', '-c', 'feat/x');
    commit(other, 'x.txt', 'x\n', 'x');
    sh(other, 'push', '-q', 'origin', 'feat/x');
    expect(await run(gitFetchTool, {}, work)).toBe('✓ fetched origin: 1 new (no credentials)');

    sh(other, 'switch', '-q', 'main');
    commit(other, 'b.txt', 'b\n', 'b');
    sh(other, 'push', '-q', 'origin', 'main');
    sh(other, 'push', '-q', 'origin', '--delete', 'feat/x');
    expect(await run(gitFetchTool, {}, work)).toBe('✓ fetched origin: 1 updated, 1 pruned (no credentials)');
    expect(await run(gitFetchTool, {}, work)).toBe('✓ fetched origin: no changes (no credentials)');
  });

  it('fails in one line for an unknown remote and rejects option-like input', async () => {
    const { work } = setup();
    expect(await run(gitFetchTool, { remote: 'nope' }, work)).toStartWith('✗ git_fetch nope:');
    expect(await run(gitFetchTool, { ref: '--upload-pack=x' }, work)).toBe('✗ git_fetch: invalid ref "--upload-pack=x" — a branch or tag name, not a refspec');
    expect(await run(gitFetchTool, { remote: '--upload-pack=touch /tmp/x' }, work)).toBe('✗ git_fetch: invalid remote "--upload-pack=touch /tmp/x"');
  });

  it('refuses refspecs, so a fetch can never move a local branch', async () => {
    const { work, other } = setup();
    commit(other, 'b.txt', 'b\n', 'b');
    sh(other, 'push', '-q', 'origin', 'main');
    const before = sh(work, 'rev-parse', 'main');
    sh(work, 'switch', '-q', '-c', 'side');
    for (const ref of ['+refs/heads/main:refs/heads/main', 'main:main', 'refs/remotes/origin/main', '+main']) {
      expect(await run(gitFetchTool, { ref }, work)).toStartWith(`✗ git_fetch: invalid ref "${ref}"`);
    }
    expect(sh(work, 'rev-parse', 'main')).toBe(before);
    expect(await run(gitFetchTool, { ref: 'refs/heads/main' }, work)).toStartWith('✓ fetched origin refs/heads/main:');
    expect(sh(work, 'rev-parse', 'main')).toBe(before);
  });

  it('fetchRemote itself refuses option-like input from any caller', async () => {
    const { work } = setup();
    expect(await fetchRemote(work, '--upload-pack=touch x')).toEqual({ ok: false, error: 'invalid remote "--upload-pack=touch x"' });
    expect(await fetchRemote(work, 'origin', '--exec=x')).toMatchObject({ ok: false });
    expect(await remoteUrl(work, '--get-url')).toBeNull();
  });
});

describe('git_pull', () => {
  it('fast-forwards, reports up to date, refuses dirty, diverged and detached states', async () => {
    const { work, other } = setup();
    commit(other, 'b.txt', 'b\n', 'b');
    sh(other, 'push', '-q', 'origin', 'main');

    writeFileSync(join(work, 'a.txt'), 'changed\n');
    expect(await run(gitPullTool, {}, work)).toBe('✗ git_pull main: 1 uncommitted change(s) to tracked files — commit or stash first');
    sh(work, 'checkout', '-q', '--', 'a.txt');

    // Untracked files do not block.
    writeFileSync(join(work, 'untracked.txt'), 'u\n');
    expect(await run(gitPullTool, {}, work)).toMatch(/^✓ fast-forwarded main [0-9a-f]{7} → [0-9a-f]{7} \(1 commit\(s\) from origin\/main\)$/);
    expect(await run(gitPullTool, {}, work)).toMatch(/^✓ main is up to date with origin\/main/);

    commit(other, 'c.txt', 'c\n', 'c');
    sh(other, 'push', '-q', 'origin', 'main');
    commit(work, 'd.txt', 'd\n', 'd');
    const before = sh(work, 'rev-parse', 'HEAD');
    expect(await run(gitPullTool, {}, work)).toBe('✗ git_pull main: diverged from origin/main — not a fast-forward, nothing changed');
    expect(sh(work, 'rev-parse', 'HEAD')).toBe(before);

    sh(work, 'checkout', '-q', '--detach');
    expect(await run(gitPullTool, {}, work)).toBe('✗ git_pull: HEAD is detached — switch to a branch first');
  });

  it('refuses an option-like upstream remote from config (it can resolve as @{u})', async () => {
    const { work } = setup();
    sh(work, 'config', 'remote.--upload-pack=touch pwned.url', '/nonexistent');
    sh(work, 'config', 'remote.--upload-pack=touch pwned.fetch', '+refs/heads/*:refs/remotes/x/*');
    sh(work, 'update-ref', 'refs/remotes/x/main', 'HEAD');
    sh(work, 'config', 'branch.main.remote', '--upload-pack=touch pwned');
    expect(await run(gitPullTool, {}, work)).toStartWith('✗ git_pull main: refusing branch.main.remote/.merge from config');
    expect(existsSync(join(work, 'pwned'))).toBe(false);
  });

  it('refuses an option-like branch.<n>.merge from config (a wildcard fetch refspec makes it resolve)', async () => {
    const { work } = setup();
    sh(work, 'config', 'remote.o.url', '/nonexistent');
    sh(work, 'config', 'remote.o.fetch', '+*:refs/remotes/o/*');
    sh(work, 'update-ref', 'refs/remotes/o/--upload-pack=x', 'HEAD');
    sh(work, 'config', 'branch.main.remote', 'o');
    sh(work, 'config', 'branch.main.merge', '--upload-pack=x');
    expect(sh(work, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}')).toBe('o/--upload-pack=x');
    expect(await run(gitPullTool, {}, work)).toStartWith('✗ git_pull main: refusing branch.main.remote/.merge from config');
  });

    it('refuses a branch without upstream', async () => {
    const { work } = setup();
    sh(work, 'switch', '-q', '-c', 'local-only');
    expect(await run(gitPullTool, {}, work)).toBe('✗ git_pull local-only: no upstream branch set');
  });
});

describe('git_branch', () => {
  it('create never tracks its start point; switch:true checks it out', async () => {
    const { work } = setup();
    expect(await run(gitBranchTool, { action: 'create', name: 'feat/a', from: 'origin/main' }, work)).toMatch(
      /^✓ created feat\/a at [0-9a-f]{7} from origin\/main$/
    );
    expect(Bun.spawnSync(['git', 'config', '--get', 'branch.feat/a.merge'], { cwd: work }).exitCode).not.toBe(0);
    expect(sh(work, 'branch', '--show-current')).toBe('main');

    expect(await run(gitBranchTool, { action: 'create', name: 'feat/b', from: 'origin/main', switch: true }, work)).toMatch(/, switched to it$/);
    expect(sh(work, 'branch', '--show-current')).toBe('feat/b');
    expect(await run(gitBranchTool, { action: 'create', name: 'feat/a' }, work)).toBe('✗ git_branch create: feat/a already exists');
    expect(await run(gitBranchTool, { action: 'create', name: 'bad..name' }, work)).toBe('✗ git_branch: invalid branch name "bad..name"');
    expect(await run(gitBranchTool, { action: 'create', name: 'feat/c', from: 'no-such-ref' }, work)).toBe(
      '✗ git_branch create: no-such-ref is not a commit'
    );
  });

  it('switch refuses on tracked changes and tracks a remote-only branch', async () => {
    const { work, other } = setup();
    sh(other, 'switch', '-q', '-c', 'feat/remote');
    commit(other, 'r.txt', 'r\n', 'r');
    sh(other, 'push', '-q', 'origin', 'feat/remote');
    sh(work, 'fetch', '-q', 'origin');

    writeFileSync(join(work, 'a.txt'), 'dirty\n');
    expect(await run(gitBranchTool, { action: 'switch', name: 'feat/remote' }, work)).toBe(
      '✗ git_branch switch feat/remote: 1 uncommitted change(s) to tracked files — commit or stash first'
    );
    sh(work, 'checkout', '-q', '--', 'a.txt');
    expect(await run(gitBranchTool, { action: 'switch', name: 'feat/remote' }, work)).toBe(
      '✓ switched to new feat/remote tracking origin/feat/remote'
    );
    expect(await run(gitBranchTool, { action: 'switch', name: 'nope' }, work)).toBe(
      '✗ git_branch switch: no branch nope (local or origin/nope) — fetch or create it first'
    );
  });

  it('delete: merged branch goes, current/default/unmerged/checked-out ones stay', async () => {
    const { root, work } = setup();
    sh(work, 'branch', 'merged-one');
    expect(await run(gitBranchTool, { action: 'delete', name: 'merged-one' }, work)).toBe('✓ deleted merged-one locally (merged)');

    expect(await run(gitBranchTool, { action: 'delete', name: 'main' }, work)).toBe(
      '✗ git_branch delete: main is a default branch — never deleted'
    );
    sh(work, 'switch', '-q', '-c', 'feat/cur');
    expect(await run(gitBranchTool, { action: 'delete', name: 'feat/cur' }, work)).toBe(
      '✗ git_branch delete: feat/cur is checked out — switch away first'
    );
    const tip = commit(work, 'u.txt', 'u\n', 'unmerged');
    sh(work, 'switch', '-q', 'main');
    // origin is a local path, so no forge can confirm a squash merge: nothing is deleted.
    expect(await run(gitBranchTool, { action: 'delete', name: 'feat/cur' }, work)).toBe(
      `✗ git_branch delete: feat/cur is not merged and no merged PR/MR has its head ${tip.slice(0, 7)} — nothing deleted`
    );
    expect(sh(work, 'rev-parse', 'feat/cur')).toBe(tip);

    sh(work, 'worktree', 'add', '-q', join(root, 'wt'), 'feat/cur');
    expect(await run(gitBranchTool, { action: 'delete', name: 'feat/cur' }, work)).toBe(
      '✗ git_branch delete: feat/cur is checked out in another worktree — remove it first'
    );
    expect(await run(gitBranchTool, { action: 'delete', name: 'ghost' }, work)).toBe('✗ git_branch delete: no local branch ghost');
    expect(await run(gitBranchTool, { action: 'delete', name: 'x', remote: true, remote_name: '--upload-pack=x' }, work)).toBe(
      '✗ git_branch: invalid remote "--upload-pack=x"'
    );
  });
});

describe('git_worktree', () => {
  it('add (new and existing branch), list, remove with refusals', async () => {
    const { root, work } = setup();
    const wt = join(root, 'wt-a');
    expect(await run(gitWorktreeTool, { action: 'add', path: wt, branch: 'feat/wt', from: 'origin/main' }, work)).toMatch(
      new RegExp(`^✓ worktree ${wt} on new feat/wt from origin/main \\([0-9a-f]{7}\\)$`)
    );
    expect(Bun.spawnSync(['git', 'config', '--get', 'branch.feat/wt.merge'], { cwd: work }).exitCode).not.toBe(0);
    expect(await run(gitWorktreeTool, { action: 'add', path: wt, branch: 'other' }, work)).toBe(`✗ git_worktree add: ${wt} already exists`);

    sh(work, 'branch', 'existing');
    const wt2 = join(root, 'wt-b');
    expect(await run(gitWorktreeTool, { action: 'add', path: wt2, branch: 'existing' }, work)).toMatch(/^✓ worktree .* on existing existing/);
    expect(await run(gitWorktreeTool, { action: 'add', path: join(root, 'wt-c'), branch: 'existing', from: 'main' }, work)).toBe(
      '✗ git_worktree add: existing already exists — omit from to check it out'
    );

    const listed = await run(gitWorktreeTool, { action: 'list' }, work);
    expect(listed.split('\n')[0]).toBe('GIT WORKTREES — 3');
    expect(listed).toContain('[main]');
    expect(listed).toContain(`${wt}  feat/wt`);

    writeFileSync(join(wt, 'new.txt'), 'n\n');
    expect(await run(gitWorktreeTool, { action: 'remove', path: wt }, work)).toBe(
      `✗ git_worktree remove: ${wt} has 1 uncommitted or untracked file(s) — nothing removed`
    );
    expect(existsSync(wt)).toBe(true);
    expect(await run(gitWorktreeTool, { action: 'remove', path: work }, work)).toBe(
      '✗ git_worktree remove: that is the main worktree — never removed'
    );
    expect(await run(gitWorktreeTool, { action: 'remove', path: wt2 }, work)).toBe(`✓ removed worktree ${wt2} (branch existing kept)`);
    expect(existsSync(wt2)).toBe(false);
    expect(sh(work, 'branch', '--list', 'existing')).toContain('existing');
    expect(await run(gitWorktreeTool, { action: 'remove', path: join(root, 'nowhere') }, work)).toContain('is not a worktree of this repository');
  });

  it('parses porcelain output', () => {
    expect(
      parseWorktrees('worktree /r\nHEAD abc\nbranch refs/heads/main\n\nworktree /w\nHEAD def\ndetached\nlocked reason\n')
    ).toEqual([
      { path: '/r', head: 'abc', branch: 'main', bare: false, locked: false },
      { path: '/w', head: 'def', branch: null, bare: false, locked: true },
    ]);
  });
});
