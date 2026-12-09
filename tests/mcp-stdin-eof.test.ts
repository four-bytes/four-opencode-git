// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// #114 — stdin EOF must not drop in-flight `tools/call` handlers.
//
// Measured before the fix: a piped batch of `initialize` + `tools/list` + one
// `tools/call` returned the first two responses, never the call response, and
// exited 0 — a truncated run that looked successful.
//
// The child is the built bundle, because that is what a client runs. To keep a
// real tool call *in flight* when stdin closes, `PATH` gets a `git` shim that
// sleeps before delegating to the real binary: no production test hook, and the
// request ordering stays exactly like a piped batch (`write all`, then `end`).

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const repoRoot = join(import.meta.dir, '..');
const DIST = join(repoRoot, 'dist', 'mcp.js');

/** Hard ceiling for the child, so a regression fails the test instead of hanging. */
const CHILD_TIMEOUT_MS = 20000;

const created: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

/** Rebuilds when the bundle is older than the sources this feature touches. */
function ensureBundle(): void {
  const inputs = ['src/mcp.ts', 'src/mcp/server.ts', 'src/mcp/adapter.ts', 'src/mcp/args.ts', 'package.json'].map(
    (relative) => join(repoRoot, relative),
  );
  const newestInput = Math.max(...inputs.map((path) => statSync(path).mtimeMs));
  if (!existsSync(DIST) || statSync(DIST).mtimeMs < newestInput) {
    execFileSync('bun', ['run', 'build'], { cwd: repoRoot, stdio: 'ignore' });
  }
}

/**
 * A `git` that sleeps first, so any tool that shells out is still running when
 * the test closes stdin. Delegates to the real binary so the tool still answers.
 */
function installGitShim(delaySeconds: number): string {
  const dir = makeTempDir('four-git-mcp-shim-');
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const shim = join(dir, 'git');
  writeFileSync(shim, `#!/bin/sh\nsleep ${delaySeconds}\nexec ${realGit} "$@"\n`);
  chmodSync(shim, 0o755);
  return dir;
}

function makeRepo(): string {
  const dir = makeTempDir('four-git-mcp-eof-');
  git(dir, 'init', '--quiet', '--initial-branch=main');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'config', 'user.name', 'MCP EOF Test');
  writeFileSync(join(dir, 'tracked.txt'), 'first line\n');
  git(dir, 'add', 'tracked.txt');
  git(dir, 'commit', '--quiet', '-m', 'init');
  return dir;
}

interface JsonRpcResponse {
  id?: number;
  result?: { content?: { text?: string }[]; isError?: boolean };
}

interface PipedBatchOptions {
  readonly repo: string;
  /** Prepended to `PATH`; omit to use the real `git`. */
  readonly shimDir?: string;
  /** The `tools/call` in the batch (default: `git_status` without arguments). */
  readonly call?: { readonly name: string; readonly arguments: Record<string, unknown> };
  /**
   * Milliseconds between `stdin.end()` and the first stdout read. With a large
   * response this models a client that is not draining instantly; the delay is
   * what made the pre-#114 truncation deterministic instead of a race.
   */
  readonly readerDelayMs?: number;
}

/**
 * Pipes `initialize` + `tools/list` + one `tools/call`, closes stdin
 * immediately, and collects the responses plus the exit code.
 */
async function runPipedBatch(
  options: PipedBatchOptions,
): Promise<{ code: number; responses: JsonRpcResponse[]; stderr: string }> {
  const call = options.call ?? { name: 'git_status', arguments: {} };
  const bracket = [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'four-git-eof-test', version: '0.0.0' },
      },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: call.name, arguments: call.arguments },
    },
  ];

  const env = { ...process.env };
  if (options.shimDir !== undefined) {
    env.PATH = `${options.shimDir}:${process.env.PATH ?? ''}`;
  }

  const child = Bun.spawn([process.execPath, DIST, '--root', options.repo], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    env,
  });

  child.stdin.write(`${bracket.map((message) => JSON.stringify(message)).join('\n')}\n`);
  await child.stdin.flush();
  child.stdin.end();

  // Start reading before the child exits, so a full pipe buffer cannot block it.
  if (options.readerDelayMs !== undefined) {
    await new Promise<void>((resolve) => setTimeout(resolve, options.readerDelayMs));
  }
  const stdoutText = new Response(child.stdout).text();
  const stderrText = new Response(child.stderr).text();

  const timeout = new Promise<'timeout'>((resolve) => {
    setTimeout(() => resolve('timeout'), CHILD_TIMEOUT_MS);
  });
  const outcome = await Promise.race([child.exited, timeout]);
  if (outcome === 'timeout') {
    child.kill();
    throw new Error(`dist/mcp.js did not exit within ${CHILD_TIMEOUT_MS} ms after stdin EOF`);
  }

  const responses = (await stdoutText)
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as JsonRpcResponse);

  return { code: outcome, responses, stderr: await stderrText };
}

let repo: string;

/**
 * Trailing marker of the large payload below: the oldest commit's subject ends
 * with it, and `git_log_structured` prints newest-first, so it is the last line
 * of the response. A truncated response loses it.
 */
const PAYLOAD_END_MARKER = 'PAYLOAD-END-MARKER';
const LARGE_LOG_COMMITS = 4000;
const LARGE_LOG_SUBJECT_CHARS = 800;
const LARGE_PAYLOAD_MIN_BYTES = 256 * 1024;

/**
 * A repository whose `git log` is a multi-megabyte answer (4000 commits with
 * 800-char subjects → ~3.4 MB formatted). `git fast-import` builds it in one
 * process, so the fixture costs milliseconds instead of 4000 child processes.
 */
function makeLargeLogRepo(): string {
  const dir = makeTempDir('four-git-mcp-large-');
  git(dir, 'init', '--quiet', '--initial-branch=main');

  const chunks: string[] = [];
  for (let index = 0; index < LARGE_LOG_COMMITS; index += 1) {
    const subject =
      index === 0
        ? `${'c'.repeat(LARGE_LOG_SUBJECT_CHARS)} ${PAYLOAD_END_MARKER}`
        : `commit ${index} ${'x'.repeat(LARGE_LOG_SUBJECT_CHARS)}`;
    const message = `${subject}\n`;
    chunks.push(
      `commit refs/heads/main\nmark :${index + 1}\n` +
        `author Load Test <load@example.invalid> ${1700000000 + index} +0000\n` +
        `committer Load Test <load@example.invalid> ${1700000000 + index} +0000\n` +
        `data ${Buffer.byteLength(message)}\n${message}`,
    );
  }

  execFileSync('git', ['fast-import', '--quiet'], {
    cwd: dir,
    input: chunks.join(''),
    stdio: ['pipe', 'ignore', 'pipe'],
    maxBuffer: 8 * 1024 * 1024,
  });
  return dir;
}

beforeAll(() => {
  ensureBundle();
  repo = makeRepo();
});

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

describe('stdin EOF with in-flight tools/call (#114)', () => {
  test(
    'answers every request and exits 0 when the call finishes inside the grace window',
    async () => {
      const shim = installGitShim(1);
      const { code, responses, stderr } = await runPipedBatch({ repo, shimDir: shim });
      const ids = responses.map((response) => response.id);

      // All three responses: initialize, tools/list and the in-flight call.
      expect(ids).toEqual([1, 2, 3]);
      const call = responses.find((response) => response.id === 3)!;
      expect(call.result?.isError).not.toBe(true);
      expect(call.result?.content?.[0]?.text).toContain(`REPO — ${basename(repo)}`);
      expect(code).toBe(0);
      expect(stderr).toContain('server ready');
      // Exit 0 must not be accompanied by a truncation claim: the watchdog is
      // only armed while a drain is pending (#114).
      expect(stderr).not.toContain('stdout not drained');
      expect(stderr).not.toContain('may be truncated');
    },
    CHILD_TIMEOUT_MS + 5000,
  );

  test(
    'exits non-zero when the call outlives the shutdown bound',
    async () => {
      // 8 s of git against a 5 s bound: the drain must give up and say so.
      const shim = installGitShim(8);
      const { code, responses, stderr } = await runPipedBatch({ repo, shimDir: shim });
      const ids = responses.map((response) => response.id);

      expect(ids).toContain(1);
      expect(ids).toContain(2);
      // The truncated call: no response, and the exit code must not claim success.
      expect(ids).not.toContain(3);
      expect(code).not.toBe(0);
      // The exit code alone is not a diagnostic: the bound expiring with work
      // left must be visible on stderr.
      expect(stderr).toContain('shutdown after 5000 ms');
      expect(stderr).toContain('1 call(s) still in flight; exiting 1');
    },
    CHILD_TIMEOUT_MS + 5000,
  );

  test(
    'a multi-megabyte tools/call response arrives complete before the process exits',
    async () => {
      const large = makeLargeLogRepo();
      const { code, responses, stderr } = await runPipedBatch({
        repo: large,
        call: { name: 'git_log_structured', arguments: { count: LARGE_LOG_COMMITS } },
        // A client that is not draining instantly: with the old two-ticks
        // flush this lost everything past the pipe buffer (measured: the
        // response never parsed, exit code still 0).
        readerDelayMs: 100,
      });

      // A truncated line would already have thrown in the harness's JSON.parse;
      // these assertions pin the two things a partial read keeps intact.
      const call = responses.find((response) => response.id === 3);
      expect(call).toBeDefined();
      expect(call!.result?.isError).not.toBe(true);

      const text = call!.result?.content?.[0]?.text ?? '';
      const bytes = Buffer.byteLength(text, 'utf8');
      expect(bytes).toBeGreaterThanOrEqual(LARGE_PAYLOAD_MIN_BYTES);
      expect(text.trimEnd().endsWith(PAYLOAD_END_MARKER)).toBe(true);
      expect(stderr).not.toContain('may be truncated');
      expect(stderr).not.toContain('stdout not drained');
      expect(code).toBe(0);
    },
    CHILD_TIMEOUT_MS + 5000,
  );
});
