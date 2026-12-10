// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// Child process for the #148 forced-exit test: the *real* `main` from
// `src/mcp.ts`, run with two test-only overrides (a registry whose one tool
// never settles, and short shutdown timings). Nothing here exists in the
// bundle; the point is that the shutdown code under test is the production one.
//
// The tool holds a live handle (`setInterval`) and returns a promise that never
// settles — and it has no `AbortSignal`, so nothing but the forced exit can end
// the process once the drain bound expires. That is exactly the gap the old
// 5 s bound had: it set `process.exitCode` and left the handle alive.

import { main } from '../../src/mcp';
import type { ToolDefinition } from '@opencode-ai/plugin';

const root = process.argv[2];
if (root === undefined) {
  process.stderr.write('fixture needs a --root directory argument\n');
  process.exit(2);
}

/** Read-only name (so the registry classification accepts it), tool replaced. */
const neverSettling: ToolDefinition = {
  description: 'Never settles and holds a live handle; no abort signal involved.',
  args: {},
  execute: () => {
    // Keeps the event loop alive: without the forced exit the process would
    // outlive the shutdown bound indefinitely.
    setInterval(() => undefined, 1000);
    return new Promise<string>(() => undefined);
  },
};

const code = await main(['--root', root], undefined, {
  registry: { git_status: neverSettling },
  graceMs: 500,
  forceExitMs: 300,
});

// A non-zero usage exit still has to leave the process.
if (code !== 0) process.exit(code);
