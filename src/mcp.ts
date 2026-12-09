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

import { assertRoot, McpConfigError, parseArgs, USAGE, UsageError } from './mcp/args';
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

/**
 * Waits until every response already handed to stdout has left the process.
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
 * the loop end once the buffer is empty (see {@link main}). This function
 * returns `'timeout'` when the bound expires with the stream still blocked, so
 * a stuck reader is reported as a truncated run instead of a silent success.
 */
export async function flushResponses(
  boundMs = STDOUT_FLUSH_MS,
): Promise<'flushed' | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onDrain: (() => void) | undefined;

  try {
    const flushed = new Promise<'flushed'>((resolve) => {
      // Empty write: no bytes on the protocol channel, but ordered after every
      // response already queued, so its callback waits for them.
      if (!process.stdout.write('', () => resolve('flushed'))) {
        onDrain = () => resolve('flushed');
        process.stdout.once('drain', onDrain);
      }
    });
    const bound = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), boundMs);
    });
    return await Promise.race([flushed, bound]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onDrain !== undefined) process.stdout.off('drain', onDrain);
  }
}

/**
 * Runs the CLI and returns the process exit code.
 *
 * Returning 0 for a *server* run does not exit: the transport keeps the process
 * alive until stdin closes; {@link main} has installed the shutdown handlers.
 */
export async function main(argv: string[], io: CliIO = defaultIO): Promise<number> {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`four-opencode-git-mcp: ${error.message}\n\n${USAGE}`);
      return 2;
    }
    throw error;
  }

  if (args.help) {
    io.stdout(USAGE);
    return 0;
  }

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
    }
    return 0;
  }

  let root: string;
  let built: ReturnType<typeof buildMcpServer>;
  try {
    root = assertRoot(args.root);
    built = buildMcpServer({ root, readOnly: args.readOnly });
  } catch (error) {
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
  let shuttingDown = false;
  const shutdown = (code: number): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void (async () => {
      const outcome = await drainInFlight(built.inFlight);
      // The exit code alone hides how much was lost; capture the count before
      // closing the server so the diagnostic names the real backlog.
      const pending = built.inFlight.size();
      await built.server.close().catch(() => undefined);
      // Flush *after* the close: the response of the last handler is sent one
      // promise link later, and only then is it queued on stdout (#114).
      const flushed = await flushResponses();
      // A truncated run must not look successful, and the code alone is not a
      // diagnostic: say that the grace bound expired and how much was running.
      if (outcome === 'timeout') {
        io.stderr(
          `four-opencode-git-mcp: shutdown after ${SHUTDOWN_GRACE_MS} ms with ` +
            `${pending} call(s) still in flight; exiting 1\n`,
        );
      }
      if (flushed === 'timeout') {
        io.stderr(
          `four-opencode-git-mcp: stdout still blocked after ${STDOUT_FLUSH_MS} ms; ` +
            'responses may be truncated, exiting 1\n',
        );
        process.exit(1);
      }
      // Never `process.exit()` on the success path: measured in Bun, an exit
      // right after the flush callback still dropped three quarters of a 1 MB
      // response, because the callback fires while the pipe buffer is pending.
      // Setting the code and letting the loop run empty is the only wait that
      // is ordered behind the actual writes.
      process.exitCode = outcome === 'timeout' ? 1 : code;
      // ...bounded, so a reader that never drains cannot hang the process: the
      // unref'd timer does not keep the loop alive itself, it only fires if the
      // pending stdout write does.
      setTimeout(() => {
        io.stderr(
          `four-opencode-git-mcp: stdout not drained ${STDOUT_FLUSH_MS} ms after shutdown; ` +
            'responses may be truncated, exiting 1\n',
        );
        process.exit(1);
      }, STDOUT_FLUSH_MS).unref();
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
