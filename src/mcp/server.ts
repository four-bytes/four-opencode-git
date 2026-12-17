// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * MCP server over stdio for the four-opencode-git tool set (#95).
 *
 * Both the transport entry (`src/mcp.ts`) and the in-memory transport test use
 * this factory, so what the test exercises is the code that serves a real client.
 *
 * Deliberately built on the SDK's low-level `Server` instead of `McpServer`:
 * `registerTool()` would re-derive each schema through its own converter, and the
 * point here is to serve the tool's Zod schema through `toJSONSchema(…, {io:'input'})`
 * unchanged (SPIKE-s2 §4.1).
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import type { CallToolRequest, CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import type { ToolDefinition, ToolResult } from '@opencode-ai/plugin';
import pkg from '../../package.json' with { type: 'json' };
import { buildToolMap, legacyToolsEnabled } from '../tool-registry';
import {
  DIRECTORY_ARG,
  makeToolContext,
  parseToolInput,
  resolveCallDirectory,
  selectTools,
  toCallToolResult,
  toInputSchema,
  toolAccess,
  withDirectoryArg,
} from './adapter';

export const SERVER_NAME = 'four-opencode-git';
/**
 * Read from `package.json` instead of a hand-synced literal (#136).
 *
 * The JSON module is bundled inline: `dist/mcp.js` carries the object literal,
 * so no `package.json` has to sit next to the bundle. A runtime file read would
 * break as soon as the bundle is vendored into another repo (four-forge ships
 * `server/mcp.js` without a package.json beside it).
 */
export const SERVER_VERSION = pkg.version;

export interface McpServerOptions {
  /** Absolute workspace root — becomes every tool's `ctx.directory`. */
  readonly root: string;
  /** Default true: mutating tools are withheld from the registry entirely. */
  readonly readOnly: boolean;
  /** Injection point for tests; defaults to the plugin's own tool map. */
  readonly registry?: Record<string, ToolDefinition>;
}

export interface BuiltMcpServer {
  readonly server: Server;
  /** Tool names in `tools/list`, in registry order. */
  readonly registered: readonly string[];
  /** Mutating tool names withheld in read-only mode (stderr diagnostics). */
  readonly skipped: readonly string[];
  /** `tools/call` handlers still running — awaited (bounded) on stdin EOF. */
  readonly inFlight: InFlightTracker;
}

export interface ToolPlan {
  readonly registered: ReadonlyArray<readonly [string, ToolDefinition]>;
  readonly registeredNames: readonly string[];
  readonly skipped: readonly string[];
}

// ────────────────────────────────────────────────────────────────
// Failure detection (#114)
// ────────────────────────────────────────────────────────────────

/**
 * Leading text that means "this result is a failure, not an answer".
 *
 * Why this list exists: every tool body catches its own exceptions and returns
 * a *string* (`Not a git repository.`, `Error: …`, `Failed to list issues: …`).
 * The `tools/call` handler therefore cannot tell a failure from a result, and
 * the model saw `git_status` failing outside a repository as a normal answer.
 * MCP has no exception channel for a completed call — the only signal is
 * `isError: true` on the result — so failures are recognised by what the tools
 * actually return.
 *
 * Why an explicit list instead of a heuristic: a fuzzy rule ("contains
 * 'error'") also matches legitimate answers (a commit titled "fix error
 * handling", a diff of an error-message change). Each entry below is a prefix
 * measured from a real return statement in `src/tools/` or `src/lib/`; every
 * one has a test in `tests/mcp-error-semantics.test.ts`.
 *
 * **A new failure string must be added here**, or it reaches the model as an
 * ordinary result. The rule for what belongs here: the call could not deliver
 * what was asked (command failed, argument invalid, backend unsupported, repo
 * or path missing). An *empty* answer is NOT a failure — `No changes to show.`,
 * `No git history found`, `No bot findings on PR #1`, `PR RISK — 0 commits…`
 * and the `⚠` warning lines stay successful results on purpose.
 *
 * Only the leading text is inspected: a failure appended to a multi-line
 * success report (e.g. `⚠ Failed to post comment: …` after a closed issue) is
 * deliberately not promoted to `isError`, because the operation itself did
 * happen.
 */
export const FAILURE_PREFIXES = [
  // Tool bodies: `Error: …`, `Error closing issue: …`, `Error computing …: …`,
  // `Error parsing gh … output. Raw output: …` (src/tools/*). The split by the
  // separator that follows the word is cosmetic, not protective: leading-text
  // matching is a **contract**, not a heuristic. Text that means "failure"
  // starts with one of these prefixes, and a *success* message must therefore
  // not begin with `Error ` — a tool returning successful text that starts with
  // `Error` is a defect to fix at its source, not a reason to weaken this list.
  'Error:',
  'Error ',
  // Provider helpers: `Failed to list issues: …`, `Failed to get PR !7: …`.
  'Failed to ',
  // Backend resolution: `Could not determine Forgejo repository …` /
  // `Could not determine GitLab project ID …` (src/tools/*, src/lib/*).
  'Could not ',
  // Refused or failed operation: `✗ PR #7 has merge conflicts — not merged.`,
  // `✗ Issue not created — unknown label(s) …`, `✗ Unknown label(s): …`.
  '✗ ',
  // Argument validation: `Merge method "fast-forward-only" is not supported …`.
  'Merge method "',
  // Unsupported operation on GitLab, plus missing/twice-configured GitLab host
  // (both surfaces start with the product name).
  'GitLab ',
  // Same for Forgejo, incl. `Forgejo review verdicts … are bundled into
  // forge_pr_comments — use that instead.`
  'Forgejo ',
  // Config resolution returns these with a leading `No` (src/lib/*-utils.ts).
  'No GitLab token for ',
  'No Forgejo token for ',
  // `git_status` outside a repository (src/tools/git-status.ts).
  'Not a git repository',
  // `ownership`: the requested path is not in the tree.
  'Path not found: ',
  // `blast_radius`: the requested file has no history.
  'File not found in git history: ',
  // `issue_list` on an unrecognised host (src/lib/forge-resolver.ts).
  'No issue backend for ',
  // `pr_risk` (src/tools/pr-risk.ts), in the order `execute()` reaches them:
  //   line 72  unknown argument        → invalid input
  //   line 113 `base`/`head` empty or not a string → invalid input
  //   line  90 no default base ref     → range mode without a resolvable base
  //   line 154/157 ref does not resolve → unreadable range
  // Every one of these means the call could not deliver what was asked. The
  // two *empty* answers of the same tool (line 145 no uncommitted changes,
  // line 165 zero commits/files) stay successful results and are not listed.
  'PR RISK — unknown argument',
  'PR RISK — `base` must be a non-empty git ref',
  'PR RISK — `head` must be a non-empty git ref',
  'PR RISK — no base ref found',
  'PR RISK — base ref ',
  'PR RISK — head ref ',
] as const;

/** True when a tool's returned text reports a failure (see {@link FAILURE_PREFIXES}). */
export function isFailureText(text: string): boolean {
  // `forge_issue_create` prefixes provider output with `[backend] ` (for
  // example `[gitlab] ✗ Issue not created — …`); strip it before matching so
  // provider failures stay errors.
  const head = text.trimStart().replace(/^\[(?:github|gitlab|forgejo)\] /, '');
  return FAILURE_PREFIXES.some((prefix) => head.startsWith(prefix));
}

// ────────────────────────────────────────────────────────────────
// In-flight bookkeeping (#114)
// ────────────────────────────────────────────────────────────────

/**
 * Tracks running `tools/call` handlers so stdin EOF can wait for them.
 *
 * Measured before this existed: a piped batch of `initialize` + `tools/list` +
 * two `tools/call` requests lost both call responses and exited 0 — the
 * shutdown handler called `server.close()` without awaiting the handlers, and a
 * truncated run looked like a successful one.
 */
export class InFlightTracker {
  readonly #pending = new Set<Promise<unknown>>();

  /** Number of tracked promises that have not settled yet. */
  size(): number {
    return this.#pending.size;
  }

  /** Keeps `work` counted until it settles, then returns it unchanged. */
  track<T>(work: Promise<T>): Promise<T> {
    const tracked: Promise<T> = work.then(
      (value) => {
        this.#pending.delete(tracked);
        return value;
      },
      (error: unknown) => {
        this.#pending.delete(tracked);
        throw error;
      },
    );
    this.#pending.add(tracked);
    return tracked;
  }

  /**
   * Resolves once nothing is pending — including work that starts while
   * waiting, so a request written just before EOF is not lost either.
   */
  async settled(): Promise<void> {
    while (this.#pending.size > 0) {
      await Promise.allSettled([...this.#pending]);
    }
  }
}

/**
 * Mode-dependent tool selection, without constructing a server — used by
 * `buildMcpServer` and by the `--list-tools` debug mode.
 */
export function planTools(options: {
  readOnly: boolean;
  registry?: Record<string, ToolDefinition>;
}): ToolPlan {
  const registry = options.registry ?? buildToolMap(legacyToolsEnabled());
  const { registered, skipped } = selectTools(registry, { readOnly: options.readOnly });
  return { registered, registeredNames: registered.map(([name]) => name), skipped };
}

export function buildMcpServer(options: McpServerOptions): BuiltMcpServer {
  const { registered, registeredNames, skipped } = planTools(options);

  const byName = new Map<string, ToolDefinition>(registered);
  const listedTools: Tool[] = registered.map(([name, definition]) => ({
    name,
    description: definition.description,
    inputSchema: withDirectoryArg(toInputSchema(definition)) as Tool['inputSchema'],
  }));

  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listedTools }));

  const inFlight = new InFlightTracker();

  async function callTool(
    request: CallToolRequest,
    signal: AbortSignal | undefined,
  ): Promise<CallToolResult> {
    const name = request.params.name;
    const definition = byName.get(name);
    if (definition === undefined) {
      // Also reached in read-only mode for a mutating tool: it is not registered.
      // Stays a JSON-RPC error: the call never started, so there is no result.
      throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${name}`);
    }

    let input: Parameters<typeof definition.execute>[0];
    let directory: string;
    try {
      const rawArguments = request.params.arguments;
      directory = resolveCallDirectory(options.root, rawArguments);
      // git_* declare `directory` themselves and resolve it against the process
      // cwd; hand them the already-resolved absolute path so both agree (#112).
      // Tools without the argument drop it in the Zod parse.
      // Rewrite whenever a value was supplied — also when it resolves to --root
      // (".", "sub/..") — so a raw relative string never reaches the tool.
      const supplied = rawArguments?.[DIRECTORY_ARG];
      const callArguments =
        typeof supplied === 'string' && supplied !== ''
          ? { ...rawArguments, [DIRECTORY_ARG]: directory }
          : rawArguments;
      input = parseToolInput(definition, callArguments);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new McpError(ErrorCode.InvalidParams, `Invalid arguments for ${name}: ${message}`);
    }

    let result: ToolResult;
    try {
      result = await definition.execute(input, makeToolContext(directory, signal));
    } catch (error) {
      // A throw must become a *result* with isError, not a JSON-RPC error:
      // clients surface the former to the model as a failed tool call and would
      // treat the latter as a protocol fault (#114).
      const message = error instanceof Error ? error.message : String(error);
      return toCallToolResult(message, { isError: true });
    }

    const text = typeof result === 'string' ? result : result.output;
    return toCallToolResult(result, { isError: isFailureText(text) });
  }

  server.setRequestHandler(CallToolRequestSchema, (request, extra) =>
    inFlight.track(callTool(request, extra.signal)),
  );

  return {
    server,
    registered: registered.map(([name]) => name),
    skipped,
    inFlight,
  };
}

/** `--list-tools` output: name, access class and the mode-dependent note. */
export function formatToolListing(
  names: readonly string[],
  skipped: readonly string[],
  readOnly: boolean,
): string {
  const mode = readOnly ? 'read-only' : 'allow-write';
  const width = Math.max(...names.map((name) => name.length), 4);
  const lines = [
    `${SERVER_NAME} ${SERVER_VERSION} — tools (${mode}, ${names.length} registered, ${skipped.length} withheld)`,
  ];

  for (const name of names) {
    lines.push(`  ${name.padEnd(width)}  ${toolAccess(name) ?? 'unclassified'}`);
  }
  if (skipped.length > 0) {
    lines.push('', `Withheld in read-only mode (need --allow-write): ${skipped.join(', ')}`);
  }
  if (names.length === 0) lines.push('  (no tools)');
  return lines.join('\n') + '\n';
}
