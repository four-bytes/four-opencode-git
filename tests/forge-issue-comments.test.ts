// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { afterAll, beforeAll, describe, it, expect, mock } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Mock runGh so the GitHub execute path can be driven without gh.
const runGhMock = mock();

mock.module('../src/lib/gh-utils', () => ({
  ...require('../src/lib/gh-utils'),
  runGh: runGhMock,
}));

import {
  formatGhIssueComments,
  forgeIssueCommentListTool,
} from '../src/tools/forge-issue-comment-list';
import { forgeIssueCommentCreateTool } from '../src/tools/forge-issue-comment-create';

const ctx = { directory: '/tmp', worktree: '/tmp', sessionID: 't', messageID: 't', agent: 't' };

let previousXdg: string | undefined;
beforeAll(() => {
  previousXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), 'forge-issue-comments-xdg-'));
});
afterAll(() => {
  if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousXdg;
});

const fixture = [
  {
    created_at: '2026-06-10T12:00:00Z',
    user: { login: 'alice' },
    body: 'first comment\nsecond line',
  },
  {
    created_at: '2026-06-11T12:00:00Z',
    user: { login: 'bob' },
    body: 'newest comment',
  },
];

describe('formatGhIssueComments', () => {
  it('reports no comments for an empty array', () => {
    expect(formatGhIssueComments([], 1, 10)).toBe('GH COMMENTS — #1 — none');
  });

  it('formats one line per comment with header and author', () => {
    const out = formatGhIssueComments(fixture, 1, 10);
    expect(out).toContain('GH COMMENTS — #1 — 2');
    expect(out).toContain('alice:');
    expect(out).toContain('bob:');
  });

  it('slices to the newest `limit` comments', () => {
    const out = formatGhIssueComments(fixture, 1, 1);
    expect(out).toContain('last 1 of 2');
    expect(out).toContain('bob:');
    expect(out).not.toContain('alice:');
  });

  it('sorts newest-first input chronologically and keeps the newest with limit 1', () => {
    const newestFirst = [
      { created_at: '2026-06-12T12:00:00Z', user: { login: 'carol' }, body: 'newest comment' },
      { created_at: '2026-06-10T12:00:00Z', user: { login: 'alice' }, body: 'oldest comment' },
      { created_at: '2026-06-11T12:00:00Z', user: { login: 'bob' }, body: 'middle comment' },
    ];

    const limited = formatGhIssueComments(newestFirst, 1, 1);
    expect(limited).toBe(
      ['GH COMMENTS — #1 — last 1 of 3', '', '  2026-06-12 carol:', '    newest comment'].join('\n')
    );

    const all = formatGhIssueComments(newestFirst, 1, 10);
    expect(all.indexOf('alice:')).toBeLessThan(all.indexOf('bob:'));
    expect(all.indexOf('bob:')).toBeLessThan(all.indexOf('carol:'));
  });
});

describe('forge_issue_comment_list', () => {
  it('returns the newest of three GitHub comments with limit 1', async () => {
    const comments = [
      { created_at: '2026-06-12T12:00:00Z', user: { login: 'carol' }, body: 'newest comment' },
      { created_at: '2026-06-11T12:00:00Z', user: { login: 'bob' }, body: 'middle comment' },
      { created_at: '2026-06-10T12:00:00Z', user: { login: 'alice' }, body: 'oldest comment' },
    ];
    runGhMock.mockReset();
    runGhMock.mockImplementation(async () => JSON.stringify([comments]));

    const out = await forgeIssueCommentListTool.execute(
      { issue: 5, limit: 1, backend: 'github', repo: 'acme/widgets' },
      ctx as any
    );

    expect(out).toBe(
      ['GH COMMENTS — #5 — last 1 of 3', '', '  2026-06-12 carol:', '    newest comment'].join('\n')
    );
    expect(runGhMock).toHaveBeenCalledTimes(1);
  });

  it('reports missing GitLab config rather than an unsupported backend', async () => {
    const output = await forgeIssueCommentListTool.execute(
      { issue: 1, backend: 'gitlab', repo: 'g/p' },
      ctx as any
    );
    expect(output).toContain('GitLab not configured');
    expect(output).not.toContain('not supported');
  });
});

describe('forge_issue_comment_create', () => {
  it('reports missing GitLab config rather than an unsupported backend', async () => {
    const output = await forgeIssueCommentCreateTool.execute(
      { issue: 1, body: 'x', backend: 'gitlab', repo: 'g/p' },
      ctx as any
    );
    expect(output).toContain('GitLab not configured');
    expect(output).not.toContain('not supported');
  });

  it('rejects an empty body', async () => {
    const output = await forgeIssueCommentCreateTool.execute(
      { issue: 1, body: '   ', backend: 'gitlab', repo: 'g/p' },
      ctx as any
    );
    expect(output).toContain('must not be empty');
  });
});
