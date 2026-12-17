// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * CLI arguments for the `four-opencode-git` MCP server (#95).
 *
 * No argument-parser dependency: every flag must fail loudly instead of being
 * silently ignored. Unknown flags and positional arguments are usage errors
 * (exit 2), matching the four-mcp CLI.
 */

import { accessSync, constants, statSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  DEFAULT_CLIENT_PROFILE,
  isClientProfile,
  resolveClientProfileFromEnv,
  type ClientProfile,
} from '../lib/client-profile';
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
  /** Client token profile: `--client` flag > `FOUR_GIT_CLIENT` env > `opencode`. */
  readonly client: ClientProfile;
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

export function parseArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env
): McpArgs {
  let root: string | undefined;
  let readOnly = true;
  let listTools = false;
  let help = false;
  let clientFlag: ClientProfile | undefined;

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
    if (arg === '--client' || arg.startsWith('--client=')) {
      const read = readFlag(argv, index, '--client');
      if (!isClientProfile(read.value)) {
        throw new UsageError(`--client must be claude or opencode (got "${read.value}").`);
      }
      clientFlag = read.value;
      index = read.nextIndex;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new UsageError(`Unknown flag: ${arg}`);
    }
    throw new UsageError(`Unexpected argument: ${arg} (the server takes flags only).`);
  }

  let client: ClientProfile;
  if (clientFlag !== undefined) {
    client = clientFlag;
  } else {
    const resolved = resolveClientProfileFromEnv(env);
    if (resolved.ok) {
      client = resolved.profile;
    } else if (help) {
      client = DEFAULT_CLIENT_PROFILE;
    } else {
      throw new McpConfigError(resolved.message);
    }
  }

  return { root, readOnly, listTools, help, client };
}

/**
 * The two filesystem probes `assertRoot` needs, injectable so the
 * permission-denied path is testable without `chmod` (which is a no-op for
 * root, and that is why the old root test skipped silently — #148).
 */
export interface RootFs {
  statSync(path: string): { isDirectory(): boolean };
  accessSync(path: string, mode: number): void;
}

const realRootFs: RootFs = { statSync, accessSync };

function fileSystemErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * `--root` is mandatory (SPIKE-s2 constraint 2): 33 of 37 tools read
 * `ctx.directory` with no per-call override, so starting without a root silently
 * answers from the client's cwd — the #82 defect. Refuse to start instead.
 *
 * A directory that merely *exists* is not enough (#114): it must also be
 * searchable and readable. Without that check a chmod-000 root started the
 * server and degraded into "config missing" / "not a git repository" on every
 * call, which looks like a broken repo instead of a broken argument. Both
 * checks run before the transport opens, so the failure is one exit-2 usage
 * error.
 */
export function assertRoot(
  value: string | undefined,
  cwd = process.cwd(),
  fs: RootFs = realRootFs,
): string {
  if (value === undefined || value.trim() === '') {
    throw new UsageError(
      '--root is required: the server must own the repository directory it reports on.\n' +
        'Pass it explicitly, e.g. --root "$CLAUDE_PROJECT_DIR" or --root /path/to/repo.',
    );
  }

  const absolute = resolve(cwd, value);
  try {
    if (!fs.statSync(absolute).isDirectory()) {
      throw new UsageError(`--root ${absolute} is not a directory.`);
    }
    // Why both bits, and why on the root itself (#148): `X_OK` is traversal —
    // every `git -C <root>` and every `stat` of `.git/HEAD` needs it. `R_OK` is
    // reading what the server reads *beneath* the root: `.git` metadata and the
    // config files (`.git/config`, forge/remote config) it opens per call. The
    // root directory is never listed, so `R_OK` is not about listing. Without a
    // read bit, `git` can still be entered but every metadata read fails, which
    // is the "not a git repository" degradation this guard is meant to prevent.
    //
    // `accessSync` is evaluated with the *real* UID/GID, while the later
    // `readFileSync`/`git` reads run with the *effective* IDs. The two differ
    // only for a setuid/setgid binary, and this CLI is neither; the probe is a
    // startup courtesy that turns a broken argument into one exit-2 message, not
    // an authorization boundary, so the divergence is acceptable. Making the
    // probe effective-ID based would require `process.seteuid` juggling for no
    // gain (#148).
    fs.accessSync(absolute, constants.R_OK | constants.X_OK);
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
  four-opencode-git-mcp --root <dir> [--client claude|opencode] [--allow-write]
  four-opencode-git-mcp --root <dir> --list-tools
  four-opencode-git-mcp --help

Flags:
  --root <dir>     Workspace root the server owns. Mandatory; exit 2 when
                   missing, inaccessible or not a directory.
  --client <name>  Client token profile: claude or opencode (default opencode;
                   FOUR_GIT_CLIENT env is used when the flag is absent). Selects
                   the fixed per-repo directory .local/<client>/ for GitLab
                   token files; there is no cross-client fallback. Invalid
                   value is a usage error (exit 2).
  --read-only      Default. Mutating tools are not registered at all, so they
                   are absent from tools/list.
  --allow-write    Opt out of read-only mode and register mutating tools
                   (issue/PR/label/reaction/milestone writes, repo archive, branch delete).
  --list-tools     Print the tool list for the current mode, then exit 0.
  -h, --help       Print this help, then exit 0.

stdout carries JSON-RPC only. All diagnostics go to stderr.
`;

/** Re-exported so the CLI has a single error type to catch. */
export { McpConfigError };
