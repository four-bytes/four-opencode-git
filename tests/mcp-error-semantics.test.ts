// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// #114 — failures inside a tool must reach the client as `isError: true`, not as
// an ordinary answer. Every entry of `FAILURE_PREFIXES` is exercised through a
// real `tools/call` round trip (in-memory transport), so the list and the
// handler cannot drift apart: a new failure string added to a tool and not to
// the list leaves its prefix untested, and the "empty answer" test pins the
// other direction (no informational result may become an error).

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { tool } from '@opencode-ai/plugin';
import type { ToolDefinition } from '@opencode-ai/plugin';
import {
  armForcedExit,
  awaitFlush,
  drainInFlight,
  flushResponses,
  FORCED_EXIT_MS,
  needsDrainWatchdog,
  STDOUT_FLUSH_MS,
} from '../src/mcp';
import type { StdoutStream, Watchdog, WatchdogArmer } from '../src/mcp';
import { toCallToolResult } from '../src/mcp/adapter';
import { buildMcpServer, FAILURE_PREFIXES, InFlightTracker, isFailureText } from '../src/mcp/server';

/**
 * Answers with its own `text` argument, so one connection can drive every
 * prefix through the real handler. `git_status` is used as the registered name
 * because the registry only accepts classified tools; the definition itself is
 * replaced, so no git process runs.
 */
function echoTool(): ToolDefinition {
  return {
    description: 'Test tool: returns the text argument unchanged.',
    args: { text: tool.schema.string() },
    execute: async (input: { text: string }) => input.text,
  } as unknown as ToolDefinition;
}

function throwingTool(): ToolDefinition {
  return {
    description: 'Test tool: always throws.',
    args: {},
    execute: async () => {
      throw new Error('boom: subprocess died');
    },
  } as unknown as ToolDefinition;
}

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'four-git-mcp-errors-'));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

async function connect(definition: ToolDefinition) {
  const built = buildMcpServer({ root, readOnly: true, registry: { git_status: definition } });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await built.server.connect(serverTransport);

  const client = new Client({ name: 'four-git-mcp-errors', version: '0.0.0' });
  await client.connect(clientTransport);

  return {
    client,
    built,
    async close() {
      await client.close();
      await built.server.close();
    },
    async text(result: Awaited<ReturnType<Client['callTool']>>): Promise<string> {
      return (result.content as { type: string; text: string }[])[0]!.text;
    },
  };
}

describe('mcp failure semantics (#114)', () => {
  test('a throwing tool returns isError with its message instead of a JSON-RPC error', async () => {
    const conn = await connect(throwingTool());
    try {
      // A rejected promise here would mean the throw became a protocol fault.
      const result = await conn.client.callTool({ name: 'git_status', arguments: {} });

      expect(result.isError).toBe(true);
      expect(await conn.text(result)).toBe('boom: subprocess died');
    } finally {
      await conn.close();
    }
  });

  test('every FAILURE_PREFIXES entry reaches the client as isError: true', async () => {
    // The list is the contract: no duplicates, no empty entry that would match
    // every result.
    expect(new Set(FAILURE_PREFIXES).size).toBe(FAILURE_PREFIXES.length);
    for (const prefix of FAILURE_PREFIXES) expect(prefix.length).toBeGreaterThan(1);

    const conn = await connect(echoTool());
    try {
      for (const prefix of FAILURE_PREFIXES) {
        const text = `${prefix}detail from the tool body`;
        const result = await conn.client.callTool({ name: 'git_status', arguments: { text } });

        expect({ prefix, isError: result.isError }).toEqual({ prefix, isError: true });
        expect(await conn.text(result)).toBe(text);
      }
    } finally {
      await conn.close();
    }
  });

  test('a leading [backend] prefix does not hide a provider failure', async () => {
    const conn = await connect(echoTool());
    try {
      for (const text of [
        '[gitlab] ✗ Issue not created — unknown label(s): nope',
        '[gitlab] Error creating issue: 422 Unprocessable Entity',
        '[github] Error creating issue: 422 Unprocessable Entity',
        '[forgejo] ✗ Issue not created — unknown label(s): nope',
      ]) {
        const result = await conn.client.callTool({ name: 'git_status', arguments: { text } });
        expect({ text, isError: result.isError }).toEqual({ text, isError: true });
        expect(await conn.text(result)).toBe(text);
      }

      for (const text of [
        '[gitlab] ✓ Created #56 [bug] [FEAT] x',
        '[github] PR #7 is already merged. Nothing to close.',
        '[forgejo] ✓ Issue #7 updated (milestone: v1.0)',
      ]) {
        const result = await conn.client.callTool({ name: 'git_status', arguments: { text } });
        expect({ text, isError: result.isError }).toEqual({ text, isError: undefined });
      }
    } finally {
      await conn.close();
    }
  });

  /**
   * The loop above proves that *the handler* matches the list. This test takes
   * the other direction: the strings are copied verbatim from the return
   * statements, with the `file:line` in a comment, so the list is measured
   * against the tools instead of against itself. A message that changes shape
   * in a tool, or a prefix that never matched it, fails here.
   */
  test('verbatim tool messages land on the right side of the list', async () => {
    const cases: ReadonlyArray<{ where: string; text: string; isError: boolean }> = [
      // src/tools/git-status.ts:433
      { where: 'git_status outside a repository', text: 'Not a git repository.', isError: true },
      // src/tools/git-log-structured.ts:40
      {
        where: 'git_log_structured input validation',
        text: 'Error: pickaxe and grep_diff are mutually exclusive',
        isError: true,
      },
      // src/tools/git-diff.ts:185
      {
        where: 'git_diff failure',
        text: 'Error getting diff: fatal: bad revision HEAD',
        isError: true,
      },
      // src/tools/pr-risk.ts:113 (same string for `base` and `head`)
      {
        where: 'pr_risk non-empty ref validation',
        text: 'PR RISK — `base` must be a non-empty git ref',
        isError: true,
      },
      // src/tools/pr-risk.ts:90
      {
        where: 'pr_risk without a resolvable default base',
        text: 'PR RISK — no base ref found (tried origin/main, main); pass `base` explicitly.',
        isError: true,
      },
      // src/tools/pr-risk.ts:154
      {
        where: 'pr_risk with an unresolvable base',
        text: 'PR RISK — base ref `nope` does not resolve in /tmp/repo',
        isError: true,
      },
      // src/tools/pr-risk.ts:72
      {
        where: 'pr_risk with an unknown argument',
        text: 'PR RISK — unknown argument: `path`. pr_risk accepts `base` and `head`; use `directory` for the repository root.',
        isError: true,
      },
      // src/lib/gitlab-utils.ts:135
      {
        where: 'missing GitLab token',
        text: 'No GitLab token for gitlab.example.invalid (set GITLAB_TOKEN_EXAMPLE)',
        isError: true,
      },
      // src/tools/forge-pr-close.ts:35 — provider surface, starts with `GitLab `
      {
        where: 'GitLab unsupported operation',
        text: 'GitLab merge-request close is not supported yet.',
        isError: true,
      },
      // Counter-examples: the call delivered what was asked, so it stays a
      // result. src/tools/gh-pr-close.ts:41
      {
        where: 'gh_pr_close on an already merged PR',
        text: 'PR #7 is already merged. Nothing to close.',
        isError: false,
      },
      // src/tools/forgejo-repo-create.ts:117
      {
        where: 'forgejo_repo_create on an existing repo',
        text: 'Repository acme/widgets already exists.',
        isError: false,
      },
    ];

    const conn = await connect(echoTool());
    try {
      for (const { where, text, isError } of cases) {
        const result = await conn.client.callTool({ name: 'git_status', arguments: { text } });
        expect({ where, isError: result.isError }).toEqual({
          where,
          isError: isError ? true : undefined,
        });
      }
    } finally {
      await conn.close();
    }
  });

  test('an empty answer stays a successful result, not isError', async () => {
    const conn = await connect(echoTool());
    try {
      for (const text of [
        'No changes to show.',
        'No git history found',
        'No bot findings on PR #12',
        'No review comments on PR #12.',
        'No open merge requests.',
        'No source files in directory',
        'GIT LOG — no commits found',
        'PR RISK — 0 commits, 0 files between main and HEAD',
        'PR RISK — no uncommitted changes (staged or unstaged); pass `base`/`head`',
        '✓ Created label "bug" (#ff0000) in four-bytes/four-opencode-git',
        'GH ISSUE LIST — four-bytes/four-opencode-git — no open issues found.',
      ]) {
        const result = await conn.client.callTool({ name: 'git_status', arguments: { text } });
        expect({ text, isError: result.isError }).toEqual({ text, isError: undefined });
      }
    } finally {
      await conn.close();
    }
  });

  test('isFailureText only looks at the leading text', () => {
    expect(isFailureText('Fixed an error in git_status')).toBe(false);
    expect(isFailureText('  Error: padded but still a failure')).toBe(true);
    expect(isFailureText('Not a git repository.')).toBe(true);
    // A failure appended to a multi-line success report is not promoted: the
    // operation itself did happen.
    expect(isFailureText('✓ Issue #3 closed\n⚠ Failed to post comment: boom')).toBe(false);
  });

  /**
   * The trade-off, stated instead of hidden: `Error ` is a prefix, not a
   * sentence parser. A successful answer that merely *begins* with the word
   * (`Error handling options are documented in docs/errors.md`) is classified as
   * a failure. That is deliberate — the alternative is a verb list guessing at
   * intent, which is exactly what this prefix list replaced. The enforceable
   * rule is a contract on tool output: a success message must not begin with
   * `Error `; a tool that emits one is fixed at the source, not here.
   */
  test('leading Error is a failure by contract, not a heuristic', async () => {
    // Accepted collateral, not a bug in the list: the text begins with `Error `.
    expect(isFailureText('Error handling options are documented in docs/errors.md')).toBe(true);

    const conn = await connect(echoTool());
    try {
      for (const text of [
        'Error handling options are documented in docs/errors.md',
        'Error closing issue: 422 Unprocessable Entity',
      ]) {
        const result = await conn.client.callTool({ name: 'git_status', arguments: { text } });
        expect({ text, isError: result.isError }).toEqual({ text, isError: true });
      }

      // The other side of the contract: the counter-examples from the verbatim
      // test stay successful results.
      for (const text of [
        'PR #7 is already merged. Nothing to close.',
        'Repository acme/widgets already exists.',
        'No changes to show.',
      ]) {
        const result = await conn.client.callTool({ name: 'git_status', arguments: { text } });
        expect({ text, isError: result.isError }).toEqual({ text, isError: undefined });
      }
    } finally {
      await conn.close();
    }
  });

  test('toCallToolResult omits isError for a normal result and sets it on request', () => {
    expect(toCallToolResult('plain output')).toEqual({
      content: [{ type: 'text', text: 'plain output' }],
    });
    expect(toCallToolResult('Error: boom', { isError: true })).toEqual({
      content: [{ type: 'text', text: 'Error: boom' }],
      isError: true,
    });
    // The flag is never `false`: absent keeps the shape every client knows.
    expect('isError' in toCallToolResult('ok', { isError: false })).toBe(false);
  });
});

describe('mcp shutdown drain (#114)', () => {
  test('drainInFlight returns settled immediately when nothing is in flight', async () => {
    const tracker = new InFlightTracker();
    expect(tracker.size()).toBe(0);
    expect(await drainInFlight(tracker, 1000)).toBe('settled');
  });

  test('drainInFlight waits for a pending call to settle', async () => {
    const tracker = new InFlightTracker();
    let release: (() => void) | undefined;
    const work = new Promise<void>((resolve) => {
      release = resolve;
    });
    void tracker.track(work);
    expect(tracker.size()).toBe(1);

    setTimeout(() => release?.(), 20);
    expect(await drainInFlight(tracker, 2000)).toBe('settled');
    expect(tracker.size()).toBe(0);
  });

  test('drainInFlight reports timeout when the bound expires with work pending', async () => {
    const tracker = new InFlightTracker();
    void tracker.track(new Promise<void>(() => undefined));

    expect(await drainInFlight(tracker, 20)).toBe('timeout');
    expect(tracker.size()).toBe(1);
  });

  // #148: the bound chose an exit code but did not end the process; the forced
  // exit is the piece that actually caps it, so its contract is pinned here:
  // one timer, the force window, exit 1 — and nothing fires before it.
  test('armForcedExit arms one timer that exits 1', () => {
    const { arm, armed } = recordingArmer();
    const codes: number[] = [];

    armForcedExit({ exit: (code) => void codes.push(code), arm });

    expect(armed).toHaveLength(1);
    expect(armed[0]!.ms).toBe(FORCED_EXIT_MS);
    expect(codes).toEqual([]);
    armed[0]!.fire();
    expect(codes).toEqual([1]);
  });

  test('armForcedExit honours a caller-supplied force window', () => {
    const { arm, armed } = recordingArmer();
    const codes: number[] = [];

    armForcedExit({ ms: 25, exit: (code) => void codes.push(code), arm });

    expect(armed[0]!.ms).toBe(25);
    armed[0]!.fire();
    expect(codes).toEqual([1]);
  });

  test('a call that starts while draining is awaited as well', async () => {
    const tracker = new InFlightTracker();
    let releaseSecond: (() => void) | undefined;
    const second = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });

    // The first call settles immediately and, like stdin EOF racing a request,
    // another one starts while `settled()` is waiting.
    const first = tracker.track(Promise.resolve('done'));
    const draining = tracker.settled();
    void tracker.track(second);
    setTimeout(() => releaseSecond?.(), 20);

    await expect(first).resolves.toBe('done');
    await draining;
    expect(tracker.size()).toBe(0);
  });
});

/**
 * A stdout stand-in whose sentinel callback and `'drain'` event are fired by
 * the test, so the flush behaviour is deterministic instead of timing-based.
 */
function controlledStdout(options: { accepted: boolean }): {
  stream: StdoutStream;
  settle(error?: Error | null): void;
  drain(): void;
  drainListeners(): number;
} {
  let callback: ((error?: Error | null) => void) | undefined;
  const listeners = new Set<() => void>();
  const stream: StdoutStream = {
    write(_chunk, cb) {
      callback = cb;
      return options.accepted;
    },
    on(_event, listener) {
      listeners.add(listener);
      return undefined;
    },
    off(_event, listener) {
      listeners.delete(listener);
      return undefined;
    },
  };
  return {
    stream,
    settle: (error) => callback?.(error ?? null),
    drain: () => {
      for (const listener of [...listeners]) listener();
    },
    drainListeners: () => listeners.size,
  };
}

/** Records every arming so a test can assert the count, the bound and the cancel. */
function recordingArmer(): {
  arm: WatchdogArmer;
  armed: { cancelled: boolean; ms: number; fire: () => void }[];
} {
  const armed: { cancelled: boolean; ms: number; fire: () => void }[] = [];
  return {
    armed,
    arm: (onBound, ms): Watchdog => {
      const entry = { cancelled: false, ms, fire: onBound };
      armed.push(entry);
      return { cancel: () => void (entry.cancelled = true) };
    },
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('mcp stdout flush (#114)', () => {
  // A false truncation report is worse than none: the decision, not a spawned
  // process, is what has to be right, so it lives in a pure function.
  test('needsDrainWatchdog arms only while a drain is pending', () => {
    // Backpressure: 'drain' is still owed, the wait must be bounded.
    expect(needsDrainWatchdog(false)).toBe(true);
    // Accepted write: the callback ends the flush, nothing is queued behind it.
    expect(needsDrainWatchdog(true)).toBe(false);
    // No sentinel result at all: no drain to bound.
    expect(needsDrainWatchdog(undefined)).toBe(false);
  });

  test('awaitFlush arms nothing for a completed sentinel write', async () => {
    const stdout = controlledStdout({ accepted: true });
    const { arm, armed } = recordingArmer();
    let fired = false;

    const watched = awaitFlush({
      flush: flushResponses(STDOUT_FLUSH_MS, stdout.stream),
      onBound: () => {
        fired = true;
      },
      arm,
    });
    stdout.settle();

    expect(await watched).toEqual({ outcome: 'flushed' });
    // `undefined` watchdog: no timer was created, so nothing can fire later.
    expect(armed).toHaveLength(0);
    expect(fired).toBe(false);
  });

  test('awaitFlush arms while draining and cancels the watchdog on completion', async () => {
    const stdout = controlledStdout({ accepted: false });
    const { arm, armed } = recordingArmer();
    let fired = false;

    const watched = awaitFlush({
      flush: flushResponses(STDOUT_FLUSH_MS, stdout.stream),
      onBound: () => {
        fired = true;
      },
      arm,
    });
    expect(armed).toHaveLength(1);
    expect(stdout.drainListeners()).toBe(1);

    stdout.drain();

    expect(await watched).toEqual({ outcome: 'flushed' });
    // Both the timer and the stream listener are released on the success path.
    expect(armed[0]!.cancelled).toBe(true);
    expect(stdout.drainListeners()).toBe(0);
    expect(fired).toBe(false);
  });

  test('awaitFlush reports through onBound when the bound path is taken', async () => {
    const stdout = controlledStdout({ accepted: false });
    const { arm, armed } = recordingArmer();
    let fired = 0;

    // The flush keeps its own timer (long enough not to win) while the watchdog
    // is a recorded fake: the bound path is fired by the test, not by a race.
    const watched = awaitFlush({
      flush: flushResponses(50, stdout.stream),
      onBound: () => void (fired += 1),
      arm,
      boundMs: 20,
    });

    expect(armed).toHaveLength(1);
    expect(armed[0]!.ms).toBe(20);
    expect(stdout.drainListeners()).toBe(1);

    // Bound path: the drain outlived the watchdog, so the *caller's* report has
    // to run — this is what a broken wiring (a stub callback) would skip.
    armed[0]!.fire();
    expect(fired).toBe(1);
    // The flush is still pending, so the report is not on the success path and
    // the watchdog must not be cancelled early.
    expect(stdout.drainListeners()).toBe(1);
    expect(armed[0]!.cancelled).toBe(false);

    // Once the bound expires, the watchdog is released with the flush.
    expect(await watched).toEqual({ outcome: 'timeout' });
    expect(armed[0]!.cancelled).toBe(true);
    expect(stdout.drainListeners()).toBe(0);
    expect(fired).toBe(1);
  });

  // Requirement of the write-callback path: the bound is what keeps a broken
  // stream from hanging the process, whatever the callback does.
  test('the flush bound still expires when the write callback never fires', async () => {
    const stdout = controlledStdout({ accepted: true });

    expect(await flushResponses(20, stdout.stream).result).toEqual({ outcome: 'timeout' });
  });

  test('a failed write is reported as write-error, not as a clean flush', async () => {
    const stdout = controlledStdout({ accepted: true });
    const { arm } = recordingArmer();
    const failure = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });

    const watched = awaitFlush({
      flush: flushResponses(STDOUT_FLUSH_MS, stdout.stream),
      onBound: () => undefined,
      arm,
    });
    stdout.settle(failure);

    expect(await watched).toEqual({ outcome: 'write-error', error: failure });
  });

  // The regression this wave fixes: the old code armed a watchdog *after* the
  // flush and never cancelled it, so any unrelated live handle (a cached child,
  // a lingering socket) turned a loss-free run into exit 1 + "stdout not
  // drained". Here the flush is clean and the process provably stays alive
  // past the bound: no report may fire.
  test('a clean flush leaves no watchdog behind for an unrelated live handle', async () => {
    const stdout = controlledStdout({ accepted: true });
    const { arm, armed } = recordingArmer();
    let fired = false;

    const watched = awaitFlush({
      flush: flushResponses(20, stdout.stream),
      onBound: () => {
        fired = true;
      },
      arm,
      boundMs: 20,
    });
    stdout.settle();
    expect(await watched).toEqual({ outcome: 'flushed' });

    // Stand-in for that handle: the process is still running when the old
    // watchdog bound would have expired.
    await sleep(60);

    expect(armed).toHaveLength(0);
    expect(fired).toBe(false);
  });
});
