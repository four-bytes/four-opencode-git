#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * Build script — two entry points, same target/flags as the previous inline
 * `bun build` call (#95):
 *
 *  - `dist/four-opencode-git.js` — the opencode plugin (`main` / `./server`).
 *    `@opencode/plugin` stays external: the host provides it.
 *  - `dist/mcp.js` — the stdio MCP server (`./mcp`). Same externals so both
 *    outputs share one dependency shape; the MCP entry never imports
 *    `@opencode/plugin` (see `src/tool-registry.ts`).
 *
 * `@opencode-ai/plugin` (and with it zod) is bundled into both outputs on
 * purpose: the tool schemas and the schema→JSON-Schema conversion must run on one
 * zod instance, or every `.describe()` disappears (SPIKE-s2 constraint 1).
 */

import { join } from 'node:path';

const repoRoot = join(import.meta.dir, '..');
const outdir = join(repoRoot, 'dist');
const external = ['@opencode/plugin'];

const entries = [
  { label: 'plugin', entrypoint: 'src/four-opencode-git.ts' },
  { label: 'mcp', entrypoint: 'src/mcp.ts' },
] as const;

for (const { label, entrypoint } of entries) {
  const result = await Bun.build({
    entrypoints: [join(repoRoot, entrypoint)],
    outdir,
    target: 'bun',
    format: 'esm',
    external,
  });

  if (!result.success) {
    for (const log of result.logs) console.error(log);
    console.error(`build failed: ${entrypoint}`);
    process.exit(1);
  }

  for (const output of result.outputs) {
    console.log(`${label}: ${output.path.replace(`${repoRoot}/`, '')}`);
  }
}
