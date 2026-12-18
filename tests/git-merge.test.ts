// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// git_merge and git_commit concluding a merge (#168) on real repositories:
// a bare "remote", a clone on a feature branch. No network, no forge.

import { afterAll, describe, expect, it } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitCommitTool } from '../src/tools/git-commit';
import { gitMergeTool } from '../src/tools/git-merge';

const tempDirs: string[] = [];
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

/** bare remote with main; `work` on feat/x from origin/main; `other` pushes to main. */
function setup(): { work: string; other: string } {
  const root = mkdtempSync(join(tmpdir(), 'git-merge-'));
  tempDirs.push(root);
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
  return { work, other };
}

/** `other` changes main on the remote, `work` fetches it. */
function advanceMain(work: string, other: string, file: string, content: string): void {
  commit(other, file, content, `main: ${file}`);
  sh(other, 'push', '-q', 'origin', 'main');
  sh(work, 'fetch', '-q', 'origin');
}

const ctx = (directory: string): any => ({ directory, worktree: directory, sessionID: 't', messageID: 't', agent: 't' });
const run = (t: any, args: Record<string, unknown>, dir: string): Promise<string> => t.execute(args, ctx(dir));

describe('git_merge', () => {
  it('clean: merges origin/main with --no-ff, reports the merge commit and its change', async () => {
    const { work, other } = setup();
    commit(work, 'feat.txt', 'f\n', 'feat');
    advanceMain(work, other, 'b.txt', 'b\nb2\n');
    const out = await run(gitMergeTool, { ref: 'origin/main' }, work);
    expect(out).toMatch(/^✓ merged origin\/main \([0-9a-f]{7}\) into feat\/x: [0-9a-f]{7} \(1 file\(s\), \+2 -0\)$/);
    expect(sh(work, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ')).toHaveLength(3);
    expect(sh(work, 'log', '-1', '--format=%s')).toContain("Merge remote-tracking branch 'origin/main'");
  });

  it('already contained: nothing to merge, no commit', async () => {
    const { work } = setup();
    const head = sh(work, 'rev-parse', 'HEAD');
    expect(await run(gitMergeTool, { ref: 'origin/main' }, work)).toMatch(/^✓ feat\/x already contains origin\/main/);
    expect(sh(work, 'rev-parse', 'HEAD')).toBe(head);
  });

  it('conflict: lists the paths, keeps the merge state; git_commit refuses until resolved, then concludes', async () => {
    const { work, other } = setup();
    commit(work, 'a.txt', 'feature\n', 'feat a');
    advanceMain(work, other, 'a.txt', 'main\n');
    expect(await run(gitMergeTool, { ref: 'origin/main' }, work)).toBe(
      '✗ git_merge feat/x: 1 conflict(s) merging origin/main — a.txt; fix them, then git_commit (paths or all:true) concludes the merge, or git_merge abort:true'
    );
    expect(readFileSync(join(work, 'a.txt'), 'utf8')).toContain('<<<<<<<');
    // Markers still in the file: refused even with all:true (staging would mark it resolved).
    expect(await run(gitCommitTool, { all: true }, work)).toBe('✗ git_commit feat/x: conflict markers left in a.txt — resolve them first');
    // A second merge is refused while one is in progress.
    expect(await run(gitMergeTool, { ref: 'origin/main' }, work)).toBe('✗ git_merge feat/x: an unfinished merge is in progress — finish or abort it first');
    writeFileSync(join(work, 'a.txt'), 'both\n');
    // Fixed but not staged: still an open conflict in the index.
    expect(await run(gitCommitTool, {}, work)).toBe(
      '✗ git_commit feat/x: merge has 1 unresolved conflict(s) — a.txt; resolve and stage them (paths or all:true)'
    );
    const out = await run(gitCommitTool, { paths: ['a.txt'] }, work);
    expect(out).toMatch(/^✓ concluded merge [0-9a-f]{7} on feat\/x: Merge remote-tracking branch 'origin\/main' into feat\/x \(1 file\(s\), \+1 -1\)$/);
    expect(sh(work, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ')).toHaveLength(3);
    expect(sh(work, 'status', '--porcelain')).toBe('');
  });

  it('abort: restores the branch; without a merge it says so', async () => {
    const { work, other } = setup();
    const head = commit(work, 'a.txt', 'feature\n', 'feat a');
    advanceMain(work, other, 'a.txt', 'main\n');
    await run(gitMergeTool, { ref: 'origin/main' }, work);
    expect(await run(gitMergeTool, { abort: true }, work)).toBe(`✓ merge aborted on feat/x (${head.slice(0, 7)})`);
    expect(sh(work, 'status', '--porcelain')).toBe('');
    expect(await run(gitMergeTool, { abort: true }, work)).toBe('✗ git_merge feat/x: no merge in progress');
  });

  it('refuses: protected branch, dirty tree, unknown or option-like ref, signature in the message', async () => {
    const { work, other } = setup();
    advanceMain(work, other, 'b.txt', 'b\n');
    sh(work, 'switch', '-q', 'main');
    expect(await run(gitMergeTool, { ref: 'origin/main' }, work)).toBe('✗ git_merge: main is a default/protected branch — merge into a feature branch');
    sh(work, 'switch', '-q', 'feat/x');
    expect(await run(gitMergeTool, { ref: '--strategy=ours' }, work)).toBe('✗ git_merge: ref must not start with "-"');
    expect(await run(gitMergeTool, { ref: 'origin/nope' }, work)).toBe('✗ git_merge feat/x: origin/nope is not a commit');
    expect(await run(gitMergeTool, { ref: 'origin/main', message: 'Merge\n\nCo-Authored-By: x <x@y>' }, work)).toBe(
      '✗ git_merge: message carries a co-author or tool signature — remove it'
    );
    writeFileSync(join(work, 'a.txt'), 'dirty\n');
    expect(await run(gitMergeTool, { ref: 'origin/main' }, work)).toBe('✗ git_merge feat/x: 1 uncommitted change(s) to tracked files — commit first');
  });

  it('message: used for the merge commit', async () => {
    const { work, other } = setup();
    advanceMain(work, other, 'b.txt', 'b\n');
    expect(await run(gitMergeTool, { ref: 'origin/main', message: 'merge: main nachgezogen' }, work)).toMatch(/^✓ merged/);
    expect(sh(work, 'log', '-1', '--format=%s')).toBe('merge: main nachgezogen');
  });
});

describe('git_merge / git_commit review hardening (#168)', () => {
  /** feat/x and main both change `file` (in dir sub/ when given) → a conflict on merge. */
  async function conflictOn(file: string): Promise<{ work: string }> {
    const { work, other } = setup();
    for (const dir of [work, other]) mkdirSync(join(dir, 'sub'), { recursive: true });
    commit(work, file, 'feature\n', 'feat side');
    commit(other, file, 'main\n', 'main side');
    sh(other, 'push', '-q', 'origin', 'main');
    sh(work, 'fetch', '-q', 'origin');
    await run(gitMergeTool, { ref: 'origin/main' }, work);
    return { work };
  }

  it('umlaut file name: markers are found (no C-quoted path), the name is shown plainly', async () => {
    const { work } = await conflictOn('ä.txt');
    expect(await run(gitCommitTool, { all: true }, work)).toBe('✗ git_commit feat/x: conflict markers left in ä.txt — resolve them first');
  });

  it('cwd in a subdirectory: root-relative conflict paths still resolve, markers are found', async () => {
    const { work } = await conflictOn('sub/b.txt');
    expect(await run(gitCommitTool, { all: true }, join(work, 'sub'))).toBe(
      '✗ git_commit feat/x: conflict markers left in sub/b.txt — resolve them first'
    );
  });

  it('paths during a merge: staging only some conflicts leaves the rest open', async () => {
    const { work, other } = setup();
    commit(work, 'a.txt', 'f\n', 'feat a');
    commit(work, 'c.txt', 'f\n', 'feat c');
    commit(other, 'a.txt', 'm\n', 'main a');
    commit(other, 'c.txt', 'm\n', 'main c');
    sh(other, 'push', '-q', 'origin', 'main');
    sh(work, 'fetch', '-q', 'origin');
    expect(await run(gitMergeTool, { ref: 'origin/main' }, work)).toContain('2 conflict(s) merging origin/main — a.txt, c.txt');
    writeFileSync(join(work, 'a.txt'), 'both\n');
    writeFileSync(join(work, 'c.txt'), 'both\n');
    expect(await run(gitCommitTool, { paths: ['a.txt'] }, work)).toBe(
      '✗ git_commit feat/x: merge has 1 unresolved conflict(s) — c.txt; resolve and stage them (paths or all:true)'
    );
    expect(await run(gitCommitTool, { paths: ['c.txt'], message: 'x\n\nCo-Authored-By: a <a@b>' }, work)).toBe(
      '✗ git_commit: message carries a co-author or tool signature — remove it'
    );
    expect(await run(gitCommitTool, { paths: ['c.txt'], message: 'merge: main' }, work)).toMatch(/^✓ concluded merge [0-9a-f]{7} on feat\/x: merge: main /);
  });

  it('a hook that refuses the merge commit: git\'s reason, not "0 conflict(s)"', async () => {
    const { work, other } = setup();
    advanceMain(work, other, 'b.txt', 'b\n');
    const hook = join(work, '.git', 'hooks', 'pre-merge-commit');
    writeFileSync(hook, '#!/bin/sh\necho "hook says no" >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    const out = await run(gitMergeTool, { ref: 'origin/main' }, work);
    expect(out).not.toContain('0 conflict(s)');
    expect(out).toMatch(/^✗ git_merge feat\/x: (merging origin\/main stopped — .*hook says no|hook says no)/);
  });

  it('detached HEAD: refused', async () => {
    const { work } = setup();
    sh(work, 'switch', '-q', '--detach', 'HEAD');
    expect(await run(gitMergeTool, { ref: 'origin/main' }, work)).toBe('✗ git_merge: HEAD is detached — switch to a branch first');
  });
});

describe('git_commit outside a merge', () => {
  it('still requires a message', async () => {
    const { work } = setup();
    writeFileSync(join(work, 'a.txt'), 'x\n');
    expect(await run(gitCommitTool, { all: true }, work)).toBe('✗ git_commit: empty message');
  });
});
