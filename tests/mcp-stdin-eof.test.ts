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
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';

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

/**
 * Every file whose mtime can change the bundle (#148): all of `src/**\/*.ts`
 * plus the build script and `package.json` (the version is inlined by the
 * build).
 *
 * Derived by walking instead of a hand-kept list. The old list named five
 * files and missed `src/tool-registry.ts`, which `src/mcp/server.ts` imports,
 * so a change there was served from the stale bundle and the EOF tests measured
 * code that was not the code under test.
 */
export function collectBundleInputs(root: string): string[] {
  const sources = readdirSync(join(root, 'src'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => join(entry.parentPath, entry.name));
  return [...sources, join(root, 'package.json'), join(root, 'scripts', 'build.ts')].sort();
}

/** Rebuilds when the bundle is older than any input. */
function ensureBundle(): void {
  const newestInput = Math.max(...collectBundleInputs(repoRoot).map((path) => statSync(path).mtimeMs));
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
 * Waits for the child to exit within `ms`, killing it on the way out.
 *
 * The timer is cleared in `finally` (#148): an uncleared 20 s watchdog kept the
 * *test* process alive for the rest of its budget after every successful batch.
 */
async function exitWithin(
  child: { readonly exited: Promise<number>; kill(): void },
  ms: number,
  label: string,
): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), ms);
    });
    const outcome = await Promise.race([child.exited, timeout]);
    if (outcome === 'timeout') {
      child.kill();
      throw new Error(`${label} did not exit within ${ms} ms`);
    }
    return outcome;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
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

  const code = await exitWithin(child, CHILD_TIMEOUT_MS, 'dist/mcp.js');
  const responses = (await stdoutText)
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as JsonRpcResponse);

  return { code, responses, stderr: await stderrText };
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

// #148 — the shutdown bound must cap the *process*, not just pick an exit code.
//
// The fixture runs the real `main` with a tool whose call never settles and
// holds a live handle, and with no `AbortSignal` of its own: nothing but the
// forced exit can end it. The old code set `process.exitCode = 1` and left the
// handle alive, so the child outlived the bound until the test harness killed
// it (the previous 8 s test only terminated because the tool's own 30 s
// `AbortSignal.timeout` was still ahead — it proved the tool's timeout, not the
// shutdown bound).
const NEVER_SETTLING_FIXTURE = join(import.meta.dir, 'fixtures', 'mcp-never-settling.ts');
const NEVER_SETTLING_GRACE_MS = 500;
const NEVER_SETTLING_FORCE_MS = 300;
/** Slack on top of bound + force window for spawn and teardown. */
const NEVER_SETTLING_SLACK_MS = 3000;

describe('shutdown timeout caps the process (#148)', () => {
  test(
    'a call that never settles and has no abort still terminates within bound + force window',
    async () => {
      const root = makeTempDir('four-git-mcp-stuck-');
      const started = performance.now();
      const child = Bun.spawn([process.execPath, NEVER_SETTLING_FIXTURE, root], {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      });

      const bracket = [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'four-git-stuck-test', version: '0.0.0' },
          },
        },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'git_status', arguments: {} },
        },
      ];
      child.stdin.write(`${bracket.map((message) => JSON.stringify(message)).join('\n')}\n`);
      await child.stdin.flush();
      child.stdin.end();

      // Read before waiting, so a filled pipe cannot block the child.
      const stdoutText = new Response(child.stdout).text();
      const stderrText = new Response(child.stderr).text();

      const code = await exitWithin(child, CHILD_TIMEOUT_MS, 'the never-settling fixture');
      const elapsed = performance.now() - started;
      const stderr = await stderrText;
      const responses = (await stdoutText)
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as JsonRpcResponse);

      // The forced exit is a non-zero exit, and the bound is named on stderr:
      // a silent kill would be indistinguishable from a crash.
      expect(code).toBe(1);
      expect(stderr).toContain(`shutdown after ${NEVER_SETTLING_GRACE_MS} ms`);
      expect(stderr).toContain('1 call(s) still in flight; exiting 1');
      // Bound + force window is the contract; without the forced exit the live
      // handle keeps the process alive far beyond it (proved by removing the
      // call to `armForcedExit`).
      expect(elapsed).toBeLessThan(
        NEVER_SETTLING_GRACE_MS + NEVER_SETTLING_FORCE_MS + NEVER_SETTLING_SLACK_MS,
      );
      // The call never settled, so only `initialize` is answered.
      expect(responses.map((response) => response.id)).toEqual([1]);
    },
    CHILD_TIMEOUT_MS + 5000,
  );
});

describe('bundle input walk (#148)', () => {
  test('covers every src/**/*.ts plus the build inputs, so a new file cannot be missed', () => {
    const inputs = collectBundleInputs(repoRoot);
    const walked = readdirSync(join(repoRoot, 'src'), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
      .map((entry) => join(entry.parentPath, entry.name));

    // The historical omission: `src/mcp/server.ts` imports it, the old list missed it.
    expect(inputs).toContain(join(repoRoot, 'src', 'tool-registry.ts'));
    expect(inputs).toContain(join(repoRoot, 'package.json'));
    expect(inputs).toContain(join(repoRoot, 'scripts', 'build.ts'));
    for (const source of walked) expect(inputs).toContain(source);
    expect(inputs).toHaveLength(walked.length + 2);
  });

  test('a newly added source file is picked up without editing a list', () => {
    const root = makeTempDir('four-git-bundle-walk-');
    mkdirSync(join(root, 'src', 'deep'), { recursive: true });
    mkdirSync(join(root, 'scripts'), { recursive: true });
    writeFileSync(join(root, 'src', 'mcp.ts'), '');
    writeFileSync(join(root, 'src', 'deep', 'brand-new.ts'), '');
    writeFileSync(join(root, 'src', 'notes.md'), '');
    writeFileSync(join(root, 'package.json'), '{}');
    writeFileSync(join(root, 'scripts', 'build.ts'), '');

    expect(collectBundleInputs(root).map((path) => relative(root, path))).toEqual([
      'package.json',
      'scripts/build.ts',
      'src/deep/brand-new.ts',
      'src/mcp.ts',
    ]);
  });
});
