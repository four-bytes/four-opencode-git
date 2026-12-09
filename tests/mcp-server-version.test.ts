// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// #136: the MCP `serverInfo.version` is derived from `package.json` instead of
// a hand-maintained literal. That literal went stale twice (0.8.2, 0.8.3), so
// it is now asserted at both ends: the exported constant matches package.json,
// and the build inlines the value into `dist/mcp.js` (a runtime file read would
// break the vendored copy that ships without a package.json beside it).

import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { SERVER_VERSION } from '../src/mcp/server';

const repoRoot = join(import.meta.dir, '..');
const packageJson = (await Bun.file(join(repoRoot, 'package.json')).json()) as {
  readonly version: string;
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

test('SERVER_VERSION mirrors package.json', async () => {
  expect(SERVER_VERSION).toBe(packageJson.version);

  // The guard against reintroducing the hand-synced literal (#136).
  const source = await Bun.file(join(repoRoot, 'src/mcp/server.ts')).text();
  expect(source).not.toMatch(/SERVER_VERSION\s*=\s*['"]\d/);
});

test('the built mcp bundle carries the version inline', async () => {
  const bundlePath = join(repoRoot, 'dist/mcp.js');
  const inputs = [join(repoRoot, 'package.json'), join(repoRoot, 'src/mcp/server.ts')];
  const newestInput = Math.max(...inputs.map((path) => statSync(path).mtimeMs));
  const stale = !existsSync(bundlePath) || statSync(bundlePath).mtimeMs < newestInput;

  if (stale) execFileSync('bun', ['run', 'build'], { cwd: repoRoot, stdio: 'ignore' });

  const bundle = await Bun.file(bundlePath).text();

  // `package.json` is a bundled JSON module, so its version literal is present…
  expect(bundle).toMatch(
    new RegExp(`version:\\s*["']${escapeRegExp(packageJson.version)}["']`),
  );
  // …and the server version is read from that inlined object, not hard-coded.
  expect(bundle).not.toMatch(/SERVER_VERSION\s*=\s*["']\d/);
});
