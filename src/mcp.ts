#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * `four-opencode-git` MCP entry point (#95) — stdio, JSON-RPC.
 *
 * stdout is the protocol channel and carries JSON-RPC only. Every diagnostic,
 * including the startup line and the withheld-tool list, goes to stderr.
 * `--help` and `--list-tools` are terminal debug modes: they print to stdout and
 * return before the transport is opened.
 *
 * Constraints carried over from SPIKE-s2 (docs/plans/SPIKE-s2-adapter-proof.md in
 * the meta-repo): adapter lives in-repo (one zod instance), `--root` mandatory,
 * read-only by default.
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { ToolDefinition } from '@opencode-ai/plugin';

import { setClientProfile } from './lib/client-profile';
import { assertRoot, McpConfigError, parseArgs, USAGE, UsageError } from './mcp/args';
import type { RootFs } from './mcp/args';
import { buildMcpServer, formatToolListing, planTools } from './mcp/server';

export interface CliIO {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

const defaultIO: CliIO = {
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
};

/**
 * How long a shutdown waits for in-flight `tools/call` handlers before it gives
 * up (#114). The wait is bounded because the client that closed stdin is gone
 * and a wedged tool must not keep the process alive: 5 s is long enough for a
 * normal `git`/`gh` call to finish, and a call that outlives it is reported as a
 * truncated run (one stderr line plus a non-zero exit), never as success.
 */
export const SHUTDOWN_GRACE_MS = 5000;

/** The bit of in-flight bookkeeping the shutdown needs (see `InFlightTracker`). */
export interface InFlightWork {
  size(): number;
  settled(): Promise<void>;
}

/**
 * Waits for in-flight `tools/call` handlers, bounded by `graceMs`.
 *
 * `'settled'` means every response was produced; `'timeout'` means the bound
 * expired with work still pending, so the run is incomplete and the caller must
 * exit non-zero. No pending work returns immediately (the fast path).
 */
export async function drainInFlight(
  work: InFlightWork,
  graceMs = SHUTDOWN_GRACE_MS,
): Promise<'settled' | 'timeout'> {
  if (work.size() === 0) return 'settled';

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const bound = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), graceMs);
    });
    return await Promise.race([work.settled().then(() => 'settled' as const), bound]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Upper bound for the stdout flush (#114). Draining a pipe costs a few
 * syscalls even for a multi-megabyte response, and a client that stopped
 * reading is gone: it must not keep the process alive.
 */
export const STDOUT_FLUSH_MS = 1000;

/** What `process.stdout.write('', cb)` returned; `undefined` if it threw. */
export type SentinelWriteResult = boolean | undefined;

export type StdoutFlushOutcome = 'flushed' | 'timeout' | 'write-error';

export interface StdoutFlushResult {
  readonly outcome: StdoutFlushOutcome;
  /** Set when `outcome` is `'write-error'`: the argument of the write callback. */
  readonly error?: unknown;
}

/** The bit of the stdout stream the flush needs (injectable for tests). */
export interface StdoutStream {
  write(chunk: string, callback: (error?: Error | null) => void): boolean;
  on(event: 'drain', listener: () => void): unknown;
  off(event: 'drain', listener: () => void): unknown;
}

/**
 * A started flush: the wait itself plus the sentinel's return value.
 *
 * The write result is available synchronously on purpose — the drain decision
 * ({@link needsDrainWatchdog}) has to be taken *while* the flush is pending.
 */
export interface StdoutFlush {
  readonly result: Promise<StdoutFlushResult>;
  /** What the sentinel write returned (see {@link needsDrainWatchdog}). */
  readonly writeResult: SentinelWriteResult;
}

/**
 * Whether the shutdown has to bound the wait with the drain watchdog (#114).
 *
 * `writeResult` is what the sentinel `process.stdout.write('', cb)` returned:
 * - `false`: the pipe reported backpressure, so the callback has not fired yet
 *   and a `'drain'` event is still owed — the drain is genuinely pending and a
 *   bound must be enforced.
 * - `true`: the sentinel was accepted and its callback is what ends the flush.
 *   Arming a watchdog here is what turned an unrelated live handle (a lingering
 *   socket, a cached child) into a *false* `stdout not drained` report and exit
 *   1 for a run that lost nothing — worse than no report at all.
 * - `undefined`: no sentinel result (the write threw); nothing to bound.
 */
export function needsDrainWatchdog(writeResult: SentinelWriteResult): boolean {
  return writeResult === false;
}

/** A timer that must be cancelled once it is no longer needed. */
export interface Watchdog {
  cancel(): void;
}

/** Arms a bounded timer; injectable so the arming stays unit-testable. */
export type WatchdogArmer = (onBound: () => void, ms: number) => Watchdog;

/** Unref'd, so the watchdog itself can never keep the loop alive. */
const armUnrefTimer: WatchdogArmer = (onBound, ms) => {
  const timer = setTimeout(onBound, ms);
  timer.unref();
  return { cancel: () => clearTimeout(timer) };
};

/**
 * How long the shutdown keeps trying after the drain bound expired (#148).
 *
 * The drain bound alone only sets `process.exitCode`; it does not end anything.
 * A handler that never settles usually owns the live handle that keeps the loop
 * alive (a child process, a socket), so the process outlives the bound until
 * that handle goes away — measured: the old test only terminated because the
 * tool's own `AbortSignal.timeout(30 s)` fired 3 s after the 5 s bound. A few
 * hundred milliseconds is enough for the best-effort stdout flush to finish and
 * is short enough that the 5 s bound stays a bound.
 */
export const FORCED_EXIT_MS = 300;

/**
 * Last resort for a shutdown timeout: an **unref'd** timer that ends the
 * process even when a wedged handler owns a live handle (#148).
 *
 * Unref'd on purpose: it must never be the reason the loop stays alive, so a
 * run that drains on its own still exits through `process.exitCode`. Only the
 * caller decides *when* to arm it (the timeout path); a clean shutdown never
 * reaches this function.
 *
 * `exit` and `arm` are injectable so a unit test can assert the bound and the
 * exit code without killing the test runner.
 */
export function armForcedExit(options: {
  readonly ms?: number;
  readonly exit?: (code: number) => void;
  readonly arm?: WatchdogArmer;
} = {}): Watchdog {
  const { ms = FORCED_EXIT_MS, exit = (code: number) => process.exit(code) } = options;
  const arm = options.arm ?? armUnrefTimer;
  return arm(() => exit(1), ms);
}

/**
 * Starts waiting until every response already handed to stdout has left the
 * process.
 *
 * Why a write callback instead of event-loop ticks (#114): a `tools/call`
 * response is sent one promise link after its handler resolves
 * (`Protocol._onrequest`), and a large payload sits in the stream's buffer.
 * Two `setImmediate` turns were a guess — measured against a 1 MB response, two
 * ticks delivered only a quarter of it before `process.exit()`. A zero-length
 * write is ordered behind every response already queued, so its callback runs
 * only when that queue has been written out; a `false` return means the pipe is
 * full, and `'drain'` is the event that ends the backpressure.
 *
 * That callback is necessary but, measured in Bun, not sufficient: it resolves
 * while most of a 1 MB response is still buffered and `writableLength`/
 * `writableNeedDrain` already report zero. The caller therefore never
 * `process.exit()`s on the success path — it sets `process.exitCode` and lets
 * the loop end once the buffer is empty (see {@link main}). The result is
 * `'timeout'` when the bound expires with the stream still blocked, so a stuck
 * reader is reported as a truncated run instead of a silent success — the bound
 * also covers a callback that never fires, whatever the write returned.
 *
 * A failed write is not a clean flush: the callback's error argument is the
 * only signal that the responses never left the process, so it is reported as
 * `'write-error'` instead of being dropped on the floor (#114).
 */
export function flushResponses(
  boundMs = STDOUT_FLUSH_MS,
  stream: StdoutStream = process.stdout,
): StdoutFlush {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onDrain: (() => void) | undefined;
  let settled = false;
  let writeResult: SentinelWriteResult = undefined;

  const result = new Promise<StdoutFlushResult>((resolve) => {
    const finish = (outcome: StdoutFlushOutcome, error?: unknown): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (onDrain !== undefined) stream.off('drain', onDrain);
      resolve(error === undefined ? { outcome } : { outcome, error });
    };

    timer = setTimeout(() => finish('timeout'), boundMs);

    // Empty write: no bytes on the protocol channel, but ordered after every
    // response already queued, so its callback waits for them.
    writeResult = stream.write('', (error) => {
      if (error !== null && error !== undefined) finish('write-error', error);
      else finish('flushed');
    });

    if (writeResult === false) {
      onDrain = () => finish('flushed');
      stream.on('drain', onDrain);
    }
  });

  return { result, writeResult };
}

/**
 * Awaits a started flush with the watchdog armed **only while a drain is
 * actually pending**, and cancels it as soon as the flush settles (#114).
 *
 * The callbacks keep the process policy (stderr line, exit code) out of the
 * flush: `onBound` runs if the drain outlives `boundMs`, `arm` is injectable so
 * a test can assert that a clean write arms nothing at all.
 */
export async function awaitFlush(options: {
  readonly flush: StdoutFlush;
  readonly onBound: () => void;
  readonly arm?: WatchdogArmer;
  readonly boundMs?: number;
}): Promise<StdoutFlushResult> {
  const { flush, onBound, boundMs = STDOUT_FLUSH_MS } = options;
  const arm = options.arm ?? armUnrefTimer;
  const watchdog = needsDrainWatchdog(flush.writeResult) ? arm(onBound, boundMs) : undefined;
  try {
    return await flush.result;
  } finally {
    watchdog?.cancel();
  }
}

/** One stderr-safe line for an unknown write error. */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Injection points for {@link main}.
 *
 * The MCP entry is exercised as a child process (the bundle is what a client
 * runs), so a test cannot swap a wedged tool into the real registry otherwise.
 * Production callers pass nothing.
 */
export interface MainOptions {
  /** Registry override; defaults to the plugin's own tool map. */
  readonly registry?: Record<string, ToolDefinition>;
  /** Bounded wait for in-flight calls; defaults to {@link SHUTDOWN_GRACE_MS}. */
  readonly graceMs?: number;
  /** Forced-exit window after the bound expired; defaults to {@link FORCED_EXIT_MS}. */
  readonly forceExitMs?: number;
  /** Filesystem accessor `assertRoot` checks the root with; defaults to the real one. */
  readonly rootFs?: RootFs;
}

/**
 * Runs the CLI and returns the process exit code.
 *
 * Returning 0 for a *server* run does not exit: the transport keeps the process
 * alive until stdin closes; {@link main} has installed the shutdown handlers.
 */
export async function main(
  argv: string[],
  io: CliIO = defaultIO,
  options: MainOptions = {},
): Promise<number> {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`four-opencode-git-mcp: ${error.message}\n\n${USAGE}`);
      return 2;
    }
    if (error instanceof McpConfigError) {
      io.stderr(`four-opencode-git-mcp: ${error.message}\n`);
      return 2;
    }
    throw error;
  }

  if (args.help) {
    io.stdout(USAGE);
    return 0;
  }

  // Apply the resolved client profile before any tool can run. The setter is
  // restored after short-lived modes so in-process tests do not leak it.
  const previousClient = setClientProfile(args.client);
  const restoreClient = (): void => {
    setClientProfile(previousClient);
  };

  if (args.listTools) {
    try {
      const plan = planTools({ readOnly: args.readOnly });
      io.stdout(formatToolListing(plan.registeredNames, plan.skipped, args.readOnly));
    } catch (error) {
      if (error instanceof McpConfigError) {
        io.stderr(`four-opencode-git-mcp: ${error.message}\n`);
        return 2;
      }
      throw error;
    } finally {
      restoreClient();
    }
    return 0;
  }

  let root: string;
  let built: ReturnType<typeof buildMcpServer>;
  try {
    root = assertRoot(args.root, process.cwd(), options.rootFs);
    built = buildMcpServer({ root, readOnly: args.readOnly, registry: options.registry });
  } catch (error) {
    restoreClient();
    if (error instanceof UsageError || error instanceof McpConfigError) {
      io.stderr(`four-opencode-git-mcp: ${error.message}\n`);
      return 2;
    }
    throw error;
  }

  await built.server.connect(new StdioServerTransport());

  io.stderr(
    `four-opencode-git-mcp: server ready (root ${root}, ` +
      `${args.readOnly ? 'read-only' : 'allow-write'}, ` +
      `${built.registered.length} tools registered` +
      `${built.skipped.length > 0 ? `, ${built.skipped.length} withheld` : ''})\n`,
  );

  // A client that goes away closes stdin; that is a clean shutdown, not a crash.
  // In-flight `tools/call` handlers must still be awaited: a piped batch ends
  // stdin right after the last request, and exiting on the spot lost every call
  // response while still reporting success (#114).
  const graceMs = options.graceMs ?? SHUTDOWN_GRACE_MS;
  let shuttingDown = false;
  const shutdown = (code: number): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void (async () => {
      const outcome = await drainInFlight(built.inFlight, graceMs);
      // The exit code alone hides how much was lost; capture the count before
      // closing the server so the diagnostic names the real backlog.
      const pending = built.inFlight.size();
      await built.server.close().catch(() => undefined);
      restoreClient();
      // Flush *after* the close: the response of the last handler is sent one
      // promise link later, and only then is it queued on stdout (#114).
      // The watchdog is armed only while a drain is pending and cancelled the
      // moment the flush settles (#114): a timer that outlives the drain turns
      // every unrelated live handle into a false truncation report.
      const flushed = await awaitFlush({
        flush: flushResponses(),
        onBound: () => {
          io.stderr(
            `four-opencode-git-mcp: stdout not drained ${STDOUT_FLUSH_MS} ms after shutdown; ` +
              'responses may be truncated, exiting 1\n',
          );
          process.exit(1);
        },
      });
      if (flushed.outcome === 'write-error') {
        // A failed write means the responses are gone, not flushed: reporting
        // success here would hide the loss behind exit 0 (#114).
        io.stderr(
          `four-opencode-git-mcp: stdout write failed (${describeError(flushed.error)}); ` +
            'responses may be truncated, exiting 1\n',
        );
        process.exit(1);
      }
      if (flushed.outcome === 'timeout') {
        io.stderr(
          `four-opencode-git-mcp: stdout still blocked after ${STDOUT_FLUSH_MS} ms; ` +
            'responses may be truncated, exiting 1\n',
        );
        process.exit(1);
      }
      if (outcome === 'timeout') {
        // A truncated run must not look successful, and the code alone is not a
        // diagnostic: say that the grace bound expired and how much was running.
        io.stderr(
          `four-opencode-git-mcp: shutdown after ${graceMs} ms with ` +
            `${pending} call(s) still in flight; exiting 1\n`,
        );
        // The bound above only chose the exit code. A wedged handler normally
        // owns the live handle that kept the loop alive, so without this the
        // process would outlive the bound (#148); the timer is unref'd and only
        // armed on this path, so a clean shutdown still ends through the loop.
        armForcedExit({ ms: options.forceExitMs });
        process.exitCode = 1;
        return;
      }
      // Never `process.exit()` on the success path: measured in Bun, an exit
      // right after the flush callback still dropped three quarters of a 1 MB
      // response, because the callback fires while the pipe buffer is pending.
      // Setting the code and letting the loop run empty is the only wait that
      // is ordered behind the actual writes.
      process.exitCode = code;
    })();
  };

  process.stdin.on('end', () => shutdown(0));
  process.stdin.on('close', () => shutdown(0));
  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));
  if (process.stdin.readableEnded) shutdown(0);

  return 0;
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2));
  // A server run (0) stays alive on stdin; only usage/help exits immediately.
  if (code !== 0) process.exit(code);
}
