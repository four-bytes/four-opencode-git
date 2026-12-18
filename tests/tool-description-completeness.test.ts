// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// #135: `tool.schema.enum(VALUES, 'text')` — Zod 4 reads the second positional
// argument as the zod *error message*, not as a description, so the text never
// reached the JSON Schema. (`{"type":"string","enum":[…]}` with no
// `description`.) Every argument a tool publishes is meant to explain itself, so
// this test walks the real registry in both profiles through the same converter
// the MCP server uses (`toInputSchema` → `toJSONSchema(…, {io:'input'})`) and
// names every property that publishes no description. No allowlist, no
// baseline: a property that cannot carry a description is a defect to report,
// not to exclude.

import { afterEach, describe, expect, test } from 'bun:test';
import type { ToolDefinition } from '@opencode-ai/plugin';
import { toInputSchema, selectTools } from '../src/mcp/adapter';
import { buildToolMap, legacyToolsEnabled } from '../src/tool-registry';

/** A property that publishes no description, as `tool.property`. */
interface Undescribed {
  readonly tool: string;
  readonly property: string;
}

interface JsonSchemaNode {
  readonly type?: unknown;
  readonly description?: unknown;
  readonly properties?: Record<string, JsonSchemaNode>;
}

/** Every `properties.*` without a non-empty description, recursing one object level. */
function findUndescribed(toolName: string, definition: ToolDefinition): Undescribed[] {
  const schema = toInputSchema(definition) as JsonSchemaNode;
  const missing: Undescribed[] = [];

  const walk = (prefix: string, properties: Record<string, JsonSchemaNode>, depth: number): void => {
    for (const [name, property] of Object.entries(properties)) {
      const path = prefix === '' ? name : `${prefix}.${name}`;
      const description = typeof property.description === 'string' ? property.description.trim() : '';
      if (description === '') missing.push({ tool: toolName, property: path });
      if (depth === 0 && property.type === 'object' && property.properties) {
        walk(path, property.properties, depth + 1);
      }
    }
  };

  walk('', schema.properties ?? {}, 0);
  return missing;
}

function registryFor(legacy: boolean): Record<string, ToolDefinition> {
  if (legacy) process.env.FOUR_GIT_LEGACY_TOOLS = '1';
  else delete process.env.FOUR_GIT_LEGACY_TOOLS;
  return buildToolMap(legacyToolsEnabled());
}

/** `tool.property` strings, one per line — a bare count says nothing actionable. */
function format(missing: readonly Undescribed[]): string {
  return missing.map((entry) => `${entry.tool}.${entry.property}`).join('\n');
}

afterEach(() => {
  delete process.env.FOUR_GIT_LEGACY_TOOLS;
});

describe('tool descriptions: both registry profiles', () => {
  test('default profile registers 48 tools (20 of them in read-only mode)', () => {
    const registry = registryFor(false);
    expect(Object.keys(registry)).toHaveLength(48);
    expect(selectTools(registry, { readOnly: true }).registered).toHaveLength(20);
    const missing = Object.entries(registry).flatMap(([name, definition]) =>
      findUndescribed(name, definition),
    );
    expect(`undescribed properties (${missing.length}):\n${format(missing)}`).toBe(
      'undescribed properties (0):\n',
    );
  });

  test('legacy profile (FOUR_GIT_LEGACY_TOOLS=1) registers 74 tools (32 read-only)', () => {
    const registry = registryFor(true);
    expect(Object.keys(registry)).toHaveLength(74);
    expect(selectTools(registry, { readOnly: true }).registered).toHaveLength(32);
    const missing = Object.entries(registry).flatMap(([name, definition]) =>
      findUndescribed(name, definition),
    );
    expect(`undescribed properties (${missing.length}):\n${format(missing)}`).toBe(
      'undescribed properties (0):\n',
    );
  });

  test('legacy profile: every argument property has a description', () => {
    const registry = registryFor(true);
    const missing = Object.entries(registry).flatMap(([name, definition]) =>
      findUndescribed(name, definition),
    );
    expect(`undescribed properties (${missing.length}):\n${format(missing)}`).toBe(
      'undescribed properties (0):\n',
    );
  });
});

describe('enum parameters carry their description', () => {
  const enumProperties = (legacy: boolean): Array<{ tool: string; property: string; schema: JsonSchemaNode }> => {
    const found: Array<{ tool: string; property: string; schema: JsonSchemaNode }> = [];
    for (const [toolName, definition] of Object.entries(registryFor(legacy))) {
      const schema = toInputSchema(definition) as JsonSchemaNode;
      for (const [name, property] of Object.entries(schema.properties ?? {})) {
        const isEnum =
          Array.isArray((property as { enum?: unknown }).enum) &&
          (property as { enum: unknown[] }).enum.length > 0;
        if (isEnum) found.push({ tool: toolName, property: name, schema: property });
      }
    }
    return found;
  };

  test('default profile: every enum argument keeps its description', () => {
    const enums = enumProperties(false);
    expect(enums.length).toBeGreaterThan(0);
    const missing = enums
      .filter((entry) => typeof entry.schema.description !== 'string' || entry.schema.description.trim() === '')
      .map((entry) => `${entry.tool}.${entry.property}`);
    expect(`enum arguments without description (${missing.length}):\n${missing.join('\n')}`).toBe(
      'enum arguments without description (0):\n',
    );
  });

  test('legacy profile: every enum argument keeps its description', () => {
    const enums = enumProperties(true);
    expect(enums.length).toBeGreaterThan(0);
    const missing = enums
      .filter((entry) => typeof entry.schema.description !== 'string' || entry.schema.description.trim() === '')
      .map((entry) => `${entry.tool}.${entry.property}`);
    expect(`enum arguments without description (${missing.length}):\n${missing.join('\n')}`).toBe(
      'enum arguments without description (0):\n',
    );
  });
});
