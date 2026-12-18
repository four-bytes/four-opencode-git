// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * `ToolDefinition` → MCP adapter (four-bytes/four-opencode-plugins#95).
 *
 * The schema, result and context mappings are NOT re-implemented here: they are
 * the same three functions the V2 plugin already uses, imported from
 * `src/lib/v2-adapter.ts`. MCP is their third consumer.
 *
 * Why in-repo: Zod 4 stores `.describe()` text in a module-level WeakMap keyed
 * by schema identity (SPIKE-s2, measured: 12/12 descriptions lost from an
 * out-of-tree adapter with its own zod copy). This file therefore has to share
 * the tool modules' `@opencode-ai/plugin` instance.
 */

import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { tool } from '@opencode-ai/plugin';
import type { ToolContext, ToolDefinition, ToolResult } from '@opencode-ai/plugin';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { toJsonSchema, v1ToolContext } from '../lib/v2-adapter';
import type { V2ExecuteContext } from '../lib/v2-adapter';

// ────────────────────────────────────────────────────────────────
// Schema + result + context
// ────────────────────────────────────────────────────────────────

/**
 * MCP `inputSchema` for one tool: the V2 JSON Schema, unchanged.
 *
 * `toJsonSchema` (`src/lib/v2-adapter.ts:59`) already uses
 * `toJSONSchema(schema, { io: 'input' })`, which keeps optional/defaulted fields
 * out of `required` — exactly what MCP clients need — and drops the `$schema`
 * dialect marker.
 */
export function toInputSchema(definition: ToolDefinition): Record<string, unknown> {
  return toJsonSchema(definition);
}

/**
 * Re-parses a call's arguments through the tool's original Zod object, so
 * defaults and coercion behave exactly as in opencode (same approach as
 * `toV2Registration` in `src/lib/v2-adapter.ts:129`). Throws a `ZodError` on
 * invalid input; the caller maps that to a JSON-RPC `-32602`.
 */
export function parseToolInput(
  definition: ToolDefinition,
  rawArguments: unknown,
): Parameters<typeof definition.execute>[0] {
  const schema = tool.schema.object(definition.args);
  return schema.parse(rawArguments ?? {}) as Parameters<typeof definition.execute>[0];
}

/**
 * The MCP `tools/call` result shape this adapter emits.
 *
 * The SDK's own type, not a hand-rolled literal: `isError` and
 * `structuredContent` are part of the protocol, and a local copy drifts the
 * moment the SDK adds a field (#114).
 */
export type McpCallToolResult = CallToolResult;

/** Options for {@link toCallToolResult}. */
export interface CallToolResultOptions {
  /**
   * Marks the text as a failure so the client shows it as an error instead of
   * an ordinary answer. Set by the `tools/call` handler for a thrown exception
   * and for a swallowed failure it recognises (see `FAILURE_PREFIXES` in
   * `src/mcp/server.ts`).
   */
  readonly isError?: boolean;
}

/**
 * Maps a `Tool.Result` to MCP content blocks.
 *
 * `ToolResult = string | { title?, output, metadata?, attachments? }`; MCP gets
 * the text only. Documented loss (all three branches are unreachable today —
 * 37/37 registered tools return a plain string):
 *
 * - `title`      — MCP 2025-06-18 has `title` on *tools*, not on call results.
 * - `metadata`   — would need a declared `outputSchema`/`structuredContent`,
 *                  which is never shown to the model as text.
 * - `attachments`— a `file://` URL is useless to a remote client; base64 image
 *                  blocks would need a second mapping for a dead branch.
 *
 * Dropping is deliberate and visible in exactly one place, so a future tool that
 * starts returning attachments cannot silently lose them unnoticed.
 *
 * `isError` is only written when true, so a successful result keeps the plain
 * `{ content: [...] }` shape every MCP client already understands.
 */
export function toCallToolResult(
  result: ToolResult,
  options: CallToolResultOptions = {},
): CallToolResult {
  const text = typeof result === 'string' ? result : result.output;
  const mapped: CallToolResult = { content: [{ type: 'text', text }] };
  if (options.isError === true) mapped.isError = true;
  return mapped;
}

/** Name of the per-call working-directory argument every MCP tool accepts (#112). */
export const DIRECTORY_ARG = 'directory';

const DIRECTORY_DESCRIPTION =
  'Repository to run in — absolute, or relative to the server --root (default: --root). ' +
  'Forge tools resolve backend and repo from its origin remote.';

/**
 * Adds the optional `directory` argument to a tool's MCP input schema (#112).
 *
 * Over MCP there is no client-supplied `ctx.directory`, so without this every
 * tool would be pinned to `--root`. Tools that already declare `directory`
 * (git_*) keep their own property and description; the injected one is never
 * listed in `required`.
 */
export function withDirectoryArg(schema: Record<string, unknown>): Record<string, unknown> {
  const properties = (schema.properties as Record<string, unknown> | undefined) ?? {};
  if (DIRECTORY_ARG in properties) return schema;
  return {
    ...schema,
    properties: {
      ...properties,
      [DIRECTORY_ARG]: { type: 'string', description: DIRECTORY_DESCRIPTION },
    },
  };
}

/**
 * Resolves the per-call `directory` argument against `--root` (#112).
 *
 * Returns `root` when the argument is absent or empty. A value that is not an
 * existing directory throws — the server maps that to `-32602` before the tool
 * runs, so a typo never silently falls back to the wrong repository. `--root`
 * stays a default, not a sandbox (same semantics as the git_* tools before).
 */
export function resolveCallDirectory(root: string, rawArguments: unknown): string {
  const value =
    rawArguments !== null && typeof rawArguments === 'object'
      ? (rawArguments as Record<string, unknown>)[DIRECTORY_ARG]
      : undefined;
  if (value === undefined || value === null || value === '') return root;
  if (typeof value !== 'string') throw new Error(`${DIRECTORY_ARG} must be a string`);

  const directory = resolve(root, value);
  let isDirectory = false;
  try {
    isDirectory = statSync(directory).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) throw new Error(`${DIRECTORY_ARG} is not an existing directory: ${directory}`);
  return directory;
}

/**
 * Builds the `ctx` the 37 tools expect. There is no client-supplied
 * `ctx.directory` over MCP, so the server passes the per-call `directory`
 * argument resolved by `resolveCallDirectory`, falling back to `--root` —
 * `v1ToolContext` (`src/lib/v2-adapter.ts:106`) is reused as-is with a
 * synthetic V2 context.
 */
export function makeToolContext(root: string, signal?: AbortSignal): ToolContext {
  const context: V2ExecuteContext = {
    sessionID: 'mcp',
    messageID: 'mcp',
    agent: 'mcp',
    signal: signal ?? new AbortController().signal,
  };
  return v1ToolContext(root, context);
}

// ────────────────────────────────────────────────────────────────
// Access classification (security-relevant)
// ────────────────────────────────────────────────────────────────

export type ToolAccess = 'read-only' | 'mutating';

/**
 * Tools that can change a remote, the working tree or a repository setting.
 * Decided from the implementation, not the name: each entry reaches a
 * POST/PATCH/PUT/DELETE request, a `gh` write subcommand or a branch deletion.
 */
const MUTATING_TOOLS = [
  // git write tools (#124): local refs/branches/worktrees, fetch with token auth
  'git_fetch', // git fetch --prune — updates remote-tracking refs
  'git_pull', // fetch + merge --ff-only — moves the current branch
  'git_branch', // create / switch / delete (local; remote=true: DELETE branch via forge API)
  'git_worktree', // worktree add / remove
  'git_commit', // commit on a feature branch
  'git_merge', // merge a ref into a feature branch (#168)
  'git_push', // push the current branch (force only with lease)
  'git_post_merge_cleanup', // switch default, fast-forward, delete merged branch
  'forge_branch_cleanup', // DELETE merged remote branches when dry_run=false
  // forge_* dispatchers → gh/forgejo/gitlab write helpers
  'forge_issue_close', // gh issue close / PATCH state=closed
  'forge_issue_create', // POST /repos/{repo}/issues
  'forge_issue_comment_create', // POST /issues/{n}/comments
  'forge_pr_create', // gh pr create / POST /pulls
  'forge_pr_merge', // gh pr merge / POST /pulls/{n}/merge
  'forge_pr_close', // gh pr close / PATCH state=closed
  'forge_pr_resolve_thread', // GraphQL resolveReviewThread mutation
  'forge_pr_reply_thread', // POST /pulls/{pr}/comments/{id}/replies
  'forge_label_create', // POST /labels (and one PUT when it already exists)
  'forge_label_apply', // POST/PUT /issues/{n}/labels
  'forge_label_remove', // DELETE/PUT /issues/{n}/labels
  'forge_reaction_add', // POST /reactions
  'forge_issue_edit', // PATCH issues/{n} (GitLab: PUT) — title/body/milestone
  'forge_milestone_create', // POST /repos/{repo}/milestones
  'forge_milestone_edit', // PATCH /repos/{repo}/milestones/{id}
  'forge_workflow_dispatch', // POST /actions/workflows/{file}/dispatches — starts a CI run
  'forge_ci_retry', // POST projects/<enc>/jobs/<job>/retry — starts a new CI job attempt
  // provider-specific, always on
  'gh_pr_comment', // gh api --method POST /issues/{pr}/comments
  'forgejo_repo_create', // POST /user/repos | /orgs/{org}/repos
  'forgejo_repo_archive', // PATCH archived
  'gitlab_mr_comment', // POST merge request notes
  // legacy profile (FOUR_GIT_LEGACY_TOOLS=1)
  'gh_branch_cleanup', // DELETE of merged remote branches when dry_run=false
  'gh_issue_close',
  'gh_issue_create',
  'gh_issue_edit', // gh issue edit (title/body)
  'gh_pr_create',
  'gh_pr_merge',
  'gh_pr_close',
  'gitlab_mr_create',
  'forgejo_issue_close',
  'forgejo_issue_create',
  'forgejo_issue_comment',
  'forgejo_pr_create',
  'forgejo_pr_merge',
  'forgejo_pr_close',
] as const;

/**
 * Tools that only read: `git` plumbing (`status`, `diff`, `log`, analysis) and
 * `gh`/Forgejo/GitLab GET paths (issue/PR/release/label/reaction listings,
 * review parsing). Listed explicitly so a new tool cannot become read-only by
 * omission — `selectTools` throws when a registered name is missing here.
 */
const READ_ONLY_TOOLS = [
  'git_diff',
  'git_status',
  'git_log_structured',
  'git_analyze',
  'issue_list',
  'forge_issue_get',
  'forge_issue_comment_list',
  'forge_pr_status',
  'forge_pr_comments',
  'forge_pr_threads', // GraphQL reviewThreads query only (read)
  'forge_pr_review',
  'forge_pr_wait_review', // GET MR, award emoji and notes (polling read)
  'forge_label_list',
  'forge_reaction_list',
  'forge_ci_runs', // GET actions/runs (Forgejo: + actions/tasks fallback)
  'forge_ci_log', // GET run, jobs/tasks and job logs
  'forge_milestone_list', // GET milestones / issues?milestone=
  'gh_bot_review',
  'gh_release_info',
  'forgejo_repo_list',
  // legacy profile (FOUR_GIT_LEGACY_TOOLS=1)
  'gh_issue_list',
  'gh_issue_view',
  'gh_pr_status',
  'gh_pr_comments',
  'gh_pr_review',
  'gitlab_mr_status',
  'gitlab_issue_list',
  'forgejo_issue_list',
  'forgejo_issue_view',
  'forgejo_issue_comments',
  'forgejo_pr_status',
  'forgejo_pr_comments',
] as const;

/** Classified names → access. Built once; duplicates are a programming error. */
const ACCESS = new Map<string, ToolAccess>();
for (const name of READ_ONLY_TOOLS) ACCESS.set(name, 'read-only');
for (const name of MUTATING_TOOLS) {
  if (ACCESS.has(name)) throw new Error(`MCP tool classification lists ${name} twice.`);
  ACCESS.set(name, 'mutating');
}

/** Startup error for a malformed configuration — the CLI turns it into exit 2. */
export class McpConfigError extends Error {
  override readonly name = 'McpConfigError';
}

/** Access class of one registered tool name, or `undefined` when unclassified. */
export function toolAccess(name: string): ToolAccess | undefined {
  return ACCESS.get(name);
}

export interface SelectedTools {
  /** `[name, definition]` pairs to register, order preserved from the registry. */
  readonly registered: ReadonlyArray<readonly [string, ToolDefinition]>;
  /** Mutating names withheld in read-only mode — stderr diagnostics only. */
  readonly skipped: readonly string[];
}

/**
 * Filters the registry for the requested mode.
 *
 * Read-only mode removes mutating tools from the registry entirely, so they are
 * absent from `tools/list` rather than rejected at call time (SPIKE-s2 §4.4:
 * an MCP write bypasses Claude's `Edit`/`Write` deny rules, so a hidden tool
 * that is still callable is not a boundary).
 *
 * A registered name without a classification is a startup error: a new tool must
 * be classified by hand, never defaulted into read-only mode.
 */
export function selectTools(
  registry: Record<string, ToolDefinition>,
  options: { readOnly: boolean },
): SelectedTools {
  const registered: Array<readonly [string, ToolDefinition]> = [];
  const skipped: string[] = [];
  const unclassified: string[] = [];

  for (const [name, definition] of Object.entries(registry)) {
    const access = toolAccess(name);
    if (access === undefined) {
      unclassified.push(name);
      continue;
    }
    if (options.readOnly && access === 'mutating') {
      skipped.push(name);
      continue;
    }
    registered.push([name, definition] as const);
  }

  if (unclassified.length > 0) {
    throw new McpConfigError(
      `MCP tool classification is incomplete — classify every tool in src/mcp/adapter.ts ` +
        `(read-only or mutating) before serving it:\n  ${unclassified.join('\n  ')}`,
    );
  }

  return { registered, skipped };
}
