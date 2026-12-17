// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { afterAll, beforeAll, describe, it, expect } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forgeIssueCreateTool } from '../src/tools/forge-issue-create';

const ctx = { directory: '/tmp', worktree: '/tmp', sessionID: 't', messageID: 't', agent: 't' };

let previousXdg: string | undefined;
beforeAll(() => {
  previousXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), 'forge-issue-create-xdg-'));
});
afterAll(() => {
  if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousXdg;
});

describe('forge_issue_create', () => {
  it('reports missing GitLab config rather than an unsupported backend', async () => {
    const output = await forgeIssueCreateTool.execute(
      { title: 't', backend: 'gitlab', repo: 'g/p' },
      ctx as any
    );
    expect(output).toContain('GitLab not configured');
    expect(output).not.toContain('not supported');
  });
});
