// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// Live default-branch lookup (#124): bounded against a hanging forge and a hung
// gh, relative path remotes, and the same live default for the cleanup target.

import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DEFAULT_BRANCH_TIMEOUTS, forgeDefault, protectedBranchesFor } from '../src/lib/default-branch';
import { planGitAuth, runGitAuthed, STDERR_TAIL_BYTES } from '../src/lib/git-auth';
import { gitFetchTool } from '../src/tools/git-fetch';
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
  const work = tempDir('git-hang-');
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
    const dir = tempDir('fake-gh-');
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
    expect(r.stdout.toString().trim()).toBe('gh timed out after 300ms true');
  }, 20000);
});

describe('relative path remote without a slash', () => {
  it('push to `remote.git` asks that repository for its default (trunk) and refuses', async () => {
    const root = tempDir('git-relpath-');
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
    const root = tempDir('git-cleanup-live-');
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
    const root = tempDir('git-hook-reject-');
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

describe('ls-remote: only a remote without any refs counts as empty', () => {
  /** A local repo on branch trunk (no upstream) and a bare remote prepared by `prepare`. */
  function remoteCase(prepare: (bare: string, work: string) => void): { work: string; bare: string } {
    const root = tempDir('git-lsremote-');
    const work = join(root, 'work');
    sh(root, 'init', '-q', '-b', 'trunk', work);
    sh(work, 'config', 'user.name', 't');
    sh(work, 'config', 'user.email', 't@example.test');
    commit(work, 'a.txt', 'init');
    const bare = join(root, 'remote.git');
    sh(root, 'init', '-q', '--bare', '-b', 'trunk', bare);
    prepare(bare, work);
    return { work, bare };
  }

  it('truly empty remote: allowed, no default yet', async () => {
    const { work, bare } = remoteCase(() => {});
    expect(await protectedBranchesFor(work, bare)).toMatchObject({ ok: true, defaultName: null, source: `${bare} is empty` });
  });

  it('refs but an unborn HEAD (HEAD → trunk, only feat/x exists): refused, trunk not pushed', async () => {
    const { work, bare } = remoteCase((b, w) => sh(w, 'push', '-q', b, 'trunk:feat/x'));
    expect(sh(bare, 'symbolic-ref', 'HEAD')).toBe('refs/heads/trunk');
    expect(await protectedBranchesFor(work, bare)).toEqual({
      ok: false,
      error: `cannot determine the default branch of ${bare} (it has refs but no readable HEAD (unborn or hidden), no cached ${bare}/HEAD) — refusing`,
    });
    expect(await gitPushTool.execute({ remote: bare }, ctx(work))).toStartWith('✗ git_push trunk: cannot determine the default branch');
    expect(Bun.spawnSync(['git', 'rev-parse', '--verify', '--quiet', 'refs/heads/trunk'], { cwd: bare }).exitCode).not.toBe(0);
  });

  it('detached HEAD on the remote: refused', async () => {
    const { work, bare } = remoteCase((b, w) => {
      sh(w, 'push', '-q', b, 'trunk:main');
      sh(b, 'update-ref', '--no-deref', 'HEAD', sh(b, 'rev-parse', 'refs/heads/main'));
    });
    expect(await protectedBranchesFor(work, bare)).toMatchObject({
      ok: false,
      error: expect.stringContaining('(its HEAD is detached, no cached'),
    });
  });

  it('normal remote: the symref names the default', async () => {
    const { work, bare } = remoteCase((b, w) => sh(w, 'push', '-q', b, 'trunk'));
    expect(await protectedBranchesFor(work, bare)).toMatchObject({ ok: true, defaultName: 'trunk' });
  });
});

describe('the forge lookup stops everything when its deadline passes', () => {
  it('no gh child survives the deadline (GitHub origin, gh hangs)', () => {
    const dir = tempDir('gh-deadline-');
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const pidfile = join(dir, 'gh.pid');
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho $$ >> ${pidfile}\nexec sleep 30\n`, { mode: 0o755 });
    const repo = join(dir, 'repo');
    sh(dir, 'init', '-q', repo);
    sh(repo, 'remote', 'add', 'origin', 'https://github.com/acme/widgets.git');
    const lib = resolve(import.meta.dir, '../src/lib/default-branch');
    const script = join(dir, 'run.ts');
    writeFileSync(
      script,
      `import { DEFAULT_BRANCH_TIMEOUTS, forgeDefault } from ${JSON.stringify(lib)};\n` +
        `DEFAULT_BRANCH_TIMEOUTS.forgeMs = 300;\n` +
        `const t = Date.now();\n` +
        `const r = await forgeDefault(process.cwd());\n` +
        `const ms = Date.now() - t;\n` +
        `await Bun.sleep(300);\n` +
        `const pids = (await Bun.file(${JSON.stringify(pidfile)}).text()).trim().split('\\n').map(Number);\n` +
        `const alive = pids.filter((p) => { try { process.kill(p, 0); return true; } catch { return false; } });\n` +
        `console.log(JSON.stringify({ r, fast: ms < 2000, started: pids.length, alive: alive.length }));\n`
    );
    const started = Date.now();
    // Bun resolves executables from the PATH it started with: run in a child with the fake gh first.
    const out = Bun.spawnSync(['bun', script], { cwd: repo, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdout: 'pipe', stderr: 'pipe' });
    expect(JSON.parse(out.stdout.toString().trim())).toEqual({ r: null, fast: true, started: 1, alive: 0 });
    // A surviving gh child would keep that process alive for its 30 s sleep.
    expect(Date.now() - started).toBeLessThan(10000);
  }, 40000);

  it('self-hosted detection probes are aborted at the deadline', async () => {
    const repo = tempDir('probe-deadline-');
    sh(repo, 'init', '-q');
    sh(repo, 'remote', 'add', 'origin', 'https://unknown-forge.example.test/acme/widgets.git');
    const aborted: string[] = [];
    globalThis.fetch = ((url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted.push(String(url));
          reject(new Error('aborted'));
        });
      })) as unknown as typeof fetch;
    process.env.FOUR_GIT_AUTO_DETECT_SELF_HOSTED = '1';
    DEFAULT_BRANCH_TIMEOUTS.forgeMs = 200;
    try {
      const started = Date.now();
      expect(await forgeDefault(repo)).toBeNull();
      expect(Date.now() - started).toBeLessThan(1000);
      await Bun.sleep(50);
      // The probe was cut at the deadline (well before its own 3 s), and no second probe started.
      expect(aborted).toEqual(['https://unknown-forge.example.test/api/v1/version']);
    } finally {
      delete process.env.FOUR_GIT_AUTO_DETECT_SELF_HOSTED;
    }
  });
});

describe('bounded output', () => {
  /** Bare remote with 5000 branches, HEAD → `head` (which may not exist). */
  function manyRefs(head: string): { work: string; bare: string } {
    const root = tempDir('git-manyrefs-');
    const work = join(root, 'work');
    sh(root, 'init', '-q', '-b', 'trunk', work);
    sh(work, 'config', 'user.name', 't');
    sh(work, 'config', 'user.email', 't@example.test');
    const sha = commit(work, 'a.txt', 'init');
    const bare = join(root, 'remote.git');
    sh(root, 'init', '-q', '--bare', '-b', head, bare);
    sh(work, 'push', '-q', bare, 'trunk:refs/heads/seed');
    const lines = Array.from({ length: 5000 }, (_, i) => `create refs/heads/b${String(i).padStart(5, '0')} ${sha}\n`).join('');
    const r = Bun.spawnSync(['git', 'update-ref', '--stdin'], { cwd: bare, stdin: Buffer.from(lines) });
    expect(r.exitCode).toBe(0);
    if (head !== 'missing') sh(bare, 'update-ref', `refs/heads/${head}`, sha);
    return { work, bare };
  }

  it('5000 refs, normal HEAD: the cheap HEAD-only query answers', async () => {
    const { work, bare } = manyRefs('trunk');
    const started = Date.now();
    expect(await protectedBranchesFor(work, bare)).toMatchObject({ ok: true, defaultName: 'trunk' });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('5000 refs, unborn HEAD: refused fast; the emptiness probe stops at its cap', async () => {
    const { work, bare } = manyRefs('missing');
    const started = Date.now();
    expect(await protectedBranchesFor(work, bare)).toMatchObject({
      ok: false,
      error: expect.stringContaining('has refs but no readable HEAD'),
    });
    expect(Date.now() - started).toBeLessThan(5000);
    const probe = await runGitAuthed(['ls-remote', bare], work, planGitAuth(null, { forgejo: {}, gitlab: {} }, '/x'), 10000, {
      maxStdoutBytes: 4096,
    });
    expect(probe.truncated).toBe(true);
    expect(probe.ok).toBe(false);
    expect(Buffer.byteLength(probe.stdout)).toBeLessThanOrEqual(4096);
  });

  it('the cap kills an endless writer, on stdout and on stderr', async () => {
    const repo = tempDir('git-cap-');
    sh(repo, 'init', '-q');
    const plan = planGitAuth(null, { forgejo: {}, gitlab: {} }, '/x');
    const started = Date.now();
    const out = await runGitAuthed(['-c', 'alias.flood=!yes', 'flood'], repo, plan, 10000, { maxStdoutBytes: 1000 });
    expect(out).toMatchObject({ ok: false, truncated: true, stderr: 'output over 1000 bytes — stopped' });
    expect(out.stdout.length).toBeLessThanOrEqual(1000);
    // stderr kill is opt-in (the ls-remote probes use it) and says so explicitly.
    const err = await runGitAuthed(['-c', 'alias.flood=!yes >&2', 'flood'], repo, plan, 10000, { maxStderrBytes: 1000 });
    expect(err).toMatchObject({ ok: false, stderrTruncated: true, stderr: 'error output over 1000 bytes — stopped' });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('by default a large stderr never stops the command; only its tail is kept', async () => {
    const repo = tempDir('git-cap-');
    sh(repo, 'init', '-q');
    const plan = { ...planGitAuth(null, { forgejo: {}, gitlab: {} }, '/x'), secret: 'tok-0123456789abcdef' };
    // ~500 KB of progress lines, a token cut across the dropped head, then the final message.
    const script = `!i=0; while [ $i -lt 20000 ]; do echo "line $i of progress output" >&2; i=$((i+1)); done; echo 'last: failed for tok-0123456789abcdef' >&2; echo done`;
    const r = await runGitAuthed(['-c', `alias.noisy=${script}`, 'noisy'], repo, plan, 30000);
    expect(r.ok).toBe(true);
    expect(r.stdout).toBe('done');
    expect(r.stderr.startsWith('[…] line ')).toBe(true);
    expect(r.stderr.endsWith('last: failed for ***')).toBe(true);
    expect(Buffer.byteLength(r.stderr)).toBeLessThanOrEqual(STDERR_TAIL_BYTES + 16);
    expect(r.stderrTruncated).toBeUndefined();
  });

  it('git_fetch of a remote with 2,500 new branches succeeds (stderr far over 64 KiB)', async () => {
    const root = tempDir('git-bigfetch-');
    const bare = join(root, 'remote.git');
    sh(root, 'init', '-q', '--bare', '-b', 'main', bare);
    const seed = join(root, 'seed');
    sh(root, 'init', '-q', '-b', 'main', seed);
    const sha = commit(seed, 'a.txt', 'init');
    sh(seed, 'push', '-q', bare, 'main');
    const work = join(root, 'work');
    sh(root, 'clone', '-q', bare, work);
    const lines = Array.from({ length: 2500 }, (_, i) => `create refs/heads/feature/branch-${String(i).padStart(5, '0')} ${sha}\n`).join('');
    expect(Bun.spawnSync(['git', 'update-ref', '--stdin'], { cwd: bare, stdin: Buffer.from(lines) }).exitCode).toBe(0);
    // Without -q, git writes one "* [new branch]" line per ref to stderr: well over 64 KiB.
    const raw = Bun.spawnSync(['git', 'ls-remote', bare], { cwd: work });
    expect(raw.stdout.toString().split('\n').length).toBeGreaterThan(2500);

    const out = await gitFetchTool.execute({}, ctx(work));
    expect(out).toBe('✓ fetched origin: 2500 new (no credentials)');
    expect(sh(work, 'for-each-ref', '--count=3000', '--format=x', 'refs/remotes/origin/feature/').split('\n')).toHaveLength(2500);
  }, 60000);

  it('a token cut at the cap is still redacted', async () => {
    const repo = tempDir('git-cap-');
    sh(repo, 'init', '-q');
    const plan = { ...planGitAuth(null, { forgejo: {}, gitlab: {} }, '/x'), secret: 'tok-0123456789abcdef' };
    const r = await runGitAuthed(['-c', "alias.say=!printf 'abc tok-0123456789abcdef'", 'say'], repo, plan, 10000, {
      maxStdoutBytes: 10,
    });
    expect(r.stdout).toBe('abc ***');
  });
});
