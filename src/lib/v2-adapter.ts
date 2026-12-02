// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import type { ToolContext, ToolDefinition, ToolResult } from '@opencode-ai/plugin';

/**
 * Structural view of the OpenCode V2 tool context. The concrete type lives in
 * `@opencode/plugin`; the adapter only needs these fields, so it stays decoupled.
 */
export interface V2ExecuteContext {
  readonly sessionID: string;
  readonly messageID: string;
  readonly agent: string;
  readonly signal: AbortSignal;
}

/** Structural view of the V2 `ToolEditor` passed to `ctx.tool.transform`. */
export interface V2ToolEditor {
  add(tool: V2ToolRegistration): void;
}

/** V2 text content block, as accepted by `@opencode/plugin`'s `Tool.Result`. */
export interface V2TextContent {
  type: 'text';
  text: string;
}

/** V2 file content block, as accepted by `@opencode/plugin`'s `Tool.Result`. */
export interface V2FileContent {
  type: 'file';
  uri: string;
  mime: string;
  name?: string;
}

export type V2Content = V2TextContent | V2FileContent;

/** The `Tool.Result` subset V2 accepts: content/metadata (V2 has no `title`). */
export interface V2ToolResult {
  content: string | V2Content[];
  metadata?: Record<string, unknown>;
}

/** One tool registration the V2 fine-grained API accepts. */
export interface V2ToolRegistration {
  name: string;
  description: string;
  input: unknown;
  execute: (input: unknown, context: V2ExecuteContext) => Promise<V2ToolResult>;
}

/**
 * Converts a V1 zod-style argument shape to a JSON Schema for the V2 tool API.
 *
 * `io: 'input'` is required: it keeps optional and defaulted fields out of
 * `required`, so the model may omit them exactly like in V1.
 */
export function toJsonSchema(def: ToolDefinition): Record<string, unknown> {
  const schema = tool.schema.object(def.args);
  const json = tool.schema.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
  // A dialect marker is noise for the tool registry.
  delete json.$schema;
  // No-arg tools still need an object schema with an (empty) properties map.
  if (json.type !== 'object') json.type = 'object';
  if (!json.properties || typeof json.properties !== 'object') json.properties = {};
  return json;
}

/**
 * Normalises a V1 tool result into the V2 `Tool.Result` shape.
 *
 * V1's `{ title, output, metadata, attachments }` maps to V2 as: `output` →
 * `content`, `metadata` → `metadata`, and `attachments` → file content blocks
 * (`url`/`filename` become `uri`/`name`). V2 `Tool.Result` has no `title`
 * field, so the V1 title cannot be carried over.
 */
export function toV2Result(result: ToolResult): V2ToolResult {
  if (typeof result === 'string') return { content: result };

  const metadata = result.metadata as Record<string, unknown> | undefined;
  const extra = metadata ? { metadata } : {};
  const attachments = result.attachments ?? [];
  if (attachments.length === 0) return { content: result.output, ...extra };

  return {
    content: [
      { type: 'text', text: result.output },
      ...attachments.map((attachment) => ({
        type: 'file' as const,
        uri: attachment.url,
        mime: attachment.mime,
        ...(attachment.filename ? { name: attachment.filename } : {}),
      })),
    ],
    ...extra,
  };
}

/**
 * V2 tool context has no `directory`/`worktree`; it also calls the abort signal
 * `signal`, and has no `metadata`/`ask`. The tool implementations only read
 * `directory`, so a thin compatibility context keeps the shared execute code
 * unchanged.
 */
export function v1ToolContext(directory: string, context: V2ExecuteContext): ToolContext {
  return {
    sessionID: context.sessionID,
    messageID: context.messageID,
    agent: context.agent,
    directory,
    worktree: directory,
    // Lazy getter: only tools that actually read `abort` opt into the V2 cooperative stop.
    get abort() {
      return context.signal;
    },
    metadata: () => {},
    ask: async () => {},
  };
}

/**
 * Wraps one V1 tool definition as a V2 registration.
 *
 * The V2 `execute` re-parses the input through the original zod object so that
 * defaults and coercion behave exactly as they do in V1, then calls the shared
 * V1 execute with a reconstructed tool context.
 */
export function toV2Registration(
  name: string,
  definition: ToolDefinition,
  directory: string,
): V2ToolRegistration {
  const schema = tool.schema.object(definition.args);

  return {
    name,
    description: definition.description,
    input: toJsonSchema(definition),
    async execute(rawInput, context) {
      // Re-parse through zod so defaults/coercions behave exactly like V1.
      const input = schema.parse(rawInput ?? {}) as Parameters<typeof definition.execute>[0];
      const result = await definition.execute(input, v1ToolContext(directory, context));
      return toV2Result(result);
    },
  };
}
