// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// Live default-branch lookup (#124): bounded against a hanging forge and a hung
// gh, relative path remotes, and the same live default for the cleanup target.

import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DEFAULT_BRANCH_TIMEOUTS, protectedBranchesFor } from '../src/lib/default-branch';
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

function commit(cwd: string, file: string, msg: string): string {
  writeFileSync(join(cwd, file), `${msg}\n`);
  sh(cwd, 'add', file);
  sh(cwd, 'commit', '-q', '-m', msg);
  return sh(cwd, 'rev-parse', 'HEAD');
}

const ctx = (directory: string): any => ({ directory, worktree: directory, sessionID: 't', messageID: 't', agent: 't' });
const realFetch = globalThis.fetch;
const realForgeMs = DEFAULT_BRANCH_TIMEOUTS.forgeMs;
afterEach(() => {
  globalThis.fetch = realFetch;
  DEFAULT_BRANCH_TIMEOUTS.forgeMs = realForgeMs;
  delete process.env.FORGEJO_HOST_HANG;
  delete process.env.FORGEJO_TOKEN_HANG;
});

/**
 * origin = https://127.0.0.1:<port>/acme/widgets.git on a configured Forgejo host
 * whose API never answers; the port itself hangs up at once (ls-remote fails fast).
 * origin/HEAD is cached → main.
 */
function hangingForgeRepo(): { work: string; stop: () => void } {
  const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { open: (s) => s.end(), data() {} } });
  const work = mkdtempSync(join(tmpdir(), 'git-hang-'));
  sh(work, 'init', '-q', '-b', 'main');
  sh(work, 'config', 'user.name', 't');
  sh(work, 'config', 'user.email', 't@example.test');
  commit(work, 'a.txt', 'init');
  sh(work, 'remote', 'add', 'origin', `https://127.0.0.1:${server.port}/acme/widgets.git`);
  sh(work, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  sh(work, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  process.env.FORGEJO_HOST_HANG = `https://127.0.0.1:${server.port}`;
  process.env.FORGEJO_TOKEN_HANG = 'hang-token';
  return { work, stop: () => server.stop(true) };
}

describe('live lookup is bounded', () => {
  it('a forge API that never answers is aborted; the cached default is used', async () => {
    const { work, stop } = hangingForgeRepo();
    let aborted = false;
    globalThis.fetch = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        });
      })) as unknown as typeof fetch;
    DEFAULT_BRANCH_TIMEOUTS.forgeMs = 300;
    try {
      const started = Date.now();
      const r = await protectedBranchesFor(work, 'origin');
      expect(r).toMatchObject({ ok: true, defaultName: 'main', source: 'origin default main (cached)' });
      expect(Date.now() - started).toBeLessThan(5000);
      expect(aborted).toBe(true);

      sh(work, 'switch', '-q', '-c', 'feat/x');
      writeFileSync(join(work, 'a.txt'), 'changed\n');
      expect(await gitCommitTool.execute({ message: 'x', all: true }, ctx(work))).toMatch(/^✓ committed [0-9a-f]{7} on feat\/x/);
      expect(Date.now() - started).toBeLessThan(8000);
    } finally {
      stop();
    }
  }, 20000);

  it('a lookup that ignores the abort signal is cut off by the race guard', async () => {
    const { work, stop } = hangingForgeRepo();
    globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;
    DEFAULT_BRANCH_TIMEOUTS.forgeMs = 300;
    try {
      const started = Date.now();
      expect(await protectedBranchesFor(work, 'origin')).toMatchObject({ ok: true, defaultName: 'main' });
      expect(Date.now() - started).toBeLessThan(5000);
    } finally {
      stop();
    }
  }, 20000);

  it('runGh kills a hung gh after its timeout', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fake-gh-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
    const script = join(dir, 'run.ts');
    const ghUtils = resolve(import.meta.dir, '../src/lib/gh-utils');
    writeFileSync(
      script,
      `import { runGh } from ${JSON.stringify(ghUtils)};\n` +
        `const t = Date.now();\n` +
        `try { await runGh(['api', 'x'], process.cwd(), 300); console.log('no timeout'); }\n` +
        `catch (e) { console.log(String((e as Error).message), Date.now() - t < 3000); }\n`
    );
    // Bun resolves executables from the PATH it started with: run in a child with the fake gh first.
    const r = Bun.spawnSync(['bun', script], { cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdout: 'pipe', stderr: 'pipe' });
    expect(r.stdout.toString().trim()).toBe('gh timed out after 0s true');
  }, 20000);
});

describe('relative path remote without a slash', () => {
  it('push to `remote.git` asks that repository for its default (trunk) and refuses', async () => {
    const root = mkdtempSync(join(tmpdir(), 'git-relpath-'));
    const work = join(root, 'work');
    sh(root, 'init', '-q', '-b', 'trunk', work);
    sh(work, 'config', 'user.name', 't');
    sh(work, 'config', 'user.email', 't@example.test');
    commit(work, 'a.txt', 'init');
    sh(work, 'init', '-q', '--bare', '-b', 'trunk', 'remote.git');
    sh(work, 'push', '-q', 'remote.git', 'trunk');
    commit(work, 'b.txt', 'local');
    const r = await protectedBranchesFor(work, 'remote.git');
    expect(r).toMatchObject({ ok: true, defaultName: 'trunk' });
    expect(await gitPushTool.execute({ remote: 'remote.git' }, ctx(work))).toBe(
      '✗ git_push: trunk is a default/protected branch — never pushed directly'
    );
  });
});

describe('cleanup target is the live default', () => {
  it('a stale origin/HEAD does not redirect the switch and fast-forward', async () => {
    const root = mkdtempSync(join(tmpdir(), 'git-cleanup-live-'));
    const bare = join(root, 'remote.git');
    sh(root, 'init', '-q', '--bare', '-b', 'main', bare);
    const work = join(root, 'work');
    sh(root, 'clone', '-q', bare, work);
    sh(work, 'config', 'user.name', 't');
    sh(work, 'config', 'user.email', 't@example.test');
    commit(work, 'a.txt', 'init');
    sh(work, 'push', '-q', 'origin', 'main');
    // Stale cache: origin/HEAD → origin/old, an older branch that still exists.
    sh(work, 'push', '-q', 'origin', 'main:old');
    sh(work, 'fetch', '-q', 'origin');
    sh(work, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/old');
    sh(work, 'switch', '-q', '--no-track', '-c', 'feat/x', 'origin/main');
    commit(work, 'f.txt', 'feature');
    sh(work, 'push', '-q', 'origin', 'feat/x:main');

    const out = await gitPostMergeCleanupTool.execute({}, ctx(work));
    expect(out).toStartWith('✓ cleanup feat/x: on main ');
    expect(out).toContain('deleted feat/x locally (merged)');
    expect(sh(work, 'branch', '--show-current')).toBe('main');
    expect(sh(work, 'branch', '--list', 'old')).toBe('');
  });
});

describe('push rejection reasons without git prose', () => {
  it('a hook rejection is passed on as the remote reason, not mistaken for non-fast-forward', async () => {
    const root = mkdtempSync(join(tmpdir(), 'git-hook-reject-'));
    const bare = join(root, 'remote.git');
    sh(root, 'init', '-q', '--bare', '-b', 'main', bare);
    writeFileSync(join(bare, 'hooks', 'pre-receive'), '#!/bin/sh\necho "policy says no" >&2\nexit 1\n', { mode: 0o755 });
    const work = join(root, 'work');
    sh(root, 'init', '-q', '-b', 'main', work);
    sh(work, 'config', 'user.name', 't');
    sh(work, 'config', 'user.email', 't@example.test');
    commit(work, 'a.txt', 'init');
    sh(work, 'remote', 'add', 'origin', bare);
    sh(work, 'switch', '-q', '-c', 'feat/x');
    expect(await gitPushTool.execute({}, ctx(work))).toBe(
      '✗ git_push feat/x: [remote rejected] (pre-receive hook declined) (no credentials)'
    );
  });
});
