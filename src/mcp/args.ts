// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * CLI arguments for the `four-opencode-git` MCP server (#95).
 *
 * No argument-parser dependency: four flags, and every one must fail loudly
 * instead of being silently ignored. Unknown flags and positional arguments are
 * usage errors (exit 2), matching the four-mcp CLI.
 */

import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { McpConfigError } from './adapter';

export class UsageError extends Error {
  override readonly name = 'UsageError';
}

export interface McpArgs {
  /** Absolute workspace root the server owns. `undefined` only for `--help`/`--list-tools`. */
  readonly root: string | undefined;
  /** `true` unless `--allow-write` was passed. */
  readonly readOnly: boolean;
  readonly listTools: boolean;
  readonly help: boolean;
}

function readFlag(argv: string[], index: number, flag: string): { value: string; nextIndex: number } {
  const arg = argv[index]!;
  if (arg === flag) {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('-')) {
      throw new UsageError(`${flag} needs a value.`);
    }
    return { value: next, nextIndex: index + 1 };
  }
  const value = arg.slice(flag.length + 1);
  if (value === '') throw new UsageError(`${flag} needs a value.`);
  return { value, nextIndex: index };
}

export function parseArgs(argv: string[]): McpArgs {
  let root: string | undefined;
  let readOnly = true;
  let listTools = false;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;

    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--list-tools') {
      listTools = true;
      continue;
    }
    if (arg === '--read-only') {
      readOnly = true;
      continue;
    }
    if (arg === '--allow-write') {
      readOnly = false;
      continue;
    }
    if (arg === '--root' || arg.startsWith('--root=')) {
      const read = readFlag(argv, index, '--root');
      root = read.value;
      index = read.nextIndex;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new UsageError(`Unknown flag: ${arg}`);
    }
    throw new UsageError(`Unexpected argument: ${arg} (the server takes flags only).`);
  }

  return { root, readOnly, listTools, help };
}

function fileSystemErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * `--root` is mandatory (SPIKE-s2 constraint 2): 27 of 31 tools read
 * `ctx.directory` with no per-call override, so starting without a root silently
 * answers from the client's cwd — the #82 defect. Refuse to start instead.
 */
export function assertRoot(value: string | undefined, cwd = process.cwd()): string {
  if (value === undefined || value.trim() === '') {
    throw new UsageError(
      '--root is required: the server must own the repository directory it reports on.\n' +
        'Pass it explicitly, e.g. --root "$CLAUDE_PROJECT_DIR" or --root /path/to/repo.',
    );
  }

  const absolute = resolve(cwd, value);
  try {
    if (!statSync(absolute).isDirectory()) {
      throw new UsageError(`--root ${absolute} is not a directory.`);
    }
  } catch (error) {
    if (error instanceof UsageError) throw error;
    const code = fileSystemErrorCode(error);
    if (code === 'EACCES' || code === 'EPERM') {
      throw new UsageError(`--root ${absolute} cannot be accessed: permission denied.`);
    }
    if (code === 'ENOENT') {
      throw new UsageError(`--root ${absolute} does not exist.`);
    }
    throw new UsageError(
      `--root ${absolute} cannot be inspected as a directory${code === undefined ? '' : ` (${code})`}.`,
    );
  }
  return absolute;
}

export const USAGE = `four-opencode-git MCP server — stdio (JSON-RPC)

Usage:
  four-opencode-git-mcp --root <dir> [--allow-write]
  four-opencode-git-mcp --root <dir> --list-tools
  four-opencode-git-mcp --help

Flags:
  --root <dir>     Workspace root the server owns. Mandatory; exit 2 when
                   missing, inaccessible or not a directory.
  --read-only      Default. Mutating tools are not registered at all, so they
                   are absent from tools/list.
  --allow-write    Opt out of read-only mode and register mutating tools
                   (issue/PR/label/reaction writes, repo archive, branch delete).
  --list-tools     Print the tool list for the current mode, then exit 0.
  -h, --help       Print this help, then exit 0.

stdout carries JSON-RPC only. All diagnostics go to stderr.
`;

/** Re-exported so the CLI has a single error type to catch. */
export { McpConfigError };
