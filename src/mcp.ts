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
 * Yields to the event loop before exit so the SDK can serialise and write the
 * responses it produced after a handler resolved (`Protocol._onrequest` sends a
 * result one link further down the promise chain than the handler itself).
 * One macrotask tick is enough to drain every queued microtask, including that
 * send; the extra tick is cheap insurance. `process.exit()` after this cannot
 * truncate a response that was already handed to stdout.
 */
export async function flushResponses(ticks = 2): Promise<void> {
  for (let index = 0; index < ticks; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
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
      await flushResponses();
      await built.server.close().catch(() => undefined);
      // A truncated run must not look successful, and the code alone is not a
      // diagnostic: say that the grace bound expired and how much was running.
      if (outcome === 'timeout') {
        io.stderr(
          `four-opencode-git-mcp: shutdown after ${SHUTDOWN_GRACE_MS} ms with ` +
            `${pending} call(s) still in flight; exiting 1\n`,
        );
      }
      process.exit(outcome === 'timeout' ? 1 : code);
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
