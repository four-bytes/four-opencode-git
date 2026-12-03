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
  let shuttingDown = false;
  const shutdown = (code: number): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void built.server.close().finally(() => process.exit(code));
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
