// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// forge_issue_edit (#108): Forgejo through a mocked fetch, GitHub through a
// mocked runGh, plus argument validation and the read-only boundary.

import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test';

const runGhMock = mock();

// The mock below is process-wide in Bun: keep a copy of the real module and put
// it back after this file, or later test files get the fixture output (#118).
const realGhUtils = { ...require('../src/lib/gh-utils') };
afterAll(() => {
  mock.module('../src/lib/gh-utils', () => realGhUtils);
});

mock.module('../src/lib/gh-utils', () => ({
  ...require('../src/lib/gh-utils'),
  runGh: runGhMock,
}));

import { forgeIssueEditTool, ghIssueEditArgs, issueEditFields } from '../src/tools/forge-issue-edit';
import { toolAccess } from '../src/mcp/adapter';
import { API, HOST, ctx, exampleRepo, withForgejo } from './forgejo-helpers';

describe('forge_issue_edit — arguments', () => {
  it('requires title or body and rejects an empty title', () => {
    expect(issueEditFields(undefined, undefined)).toContain('nothing to update');
    expect(issueEditFields('  ', 'x')).toContain('title must not be empty');
    expect(issueEditFields(' New title ', undefined)).toEqual({ title: 'New title' });
    expect(issueEditFields(undefined, '')).toEqual({ body: '' });
  });

  it('is classified as mutating, so read-only MCP mode withholds it', () => {
    expect(toolAccess('forge_issue_edit')).toBe('mutating');
  });

  it('returns the validation error before resolving a backend', async () => {
    const out = await forgeIssueEditTool.execute({ issue: 1, backend: 'github', repo: 'a/b' }, ctx('/tmp'));
    expect(out).toBe('Error: nothing to update — pass title, body and/or milestone.');
  });
});

describe('forge_issue_edit — Forgejo', () => {
  const route = (req: { method: string; url: string }) =>
    req.method === 'PATCH' && req.url === `${API}/issues/7`
      ? { json: { number: 7, html_url: `${HOST}/acme/widgets/issues/7` } }
      : undefined;

  it('PATCHes only the title', async () => {
    const dir = exampleRepo();
    await withForgejo(route, async (calls) => {
      const out = await forgeIssueEditTool.execute({ issue: 7, title: 'Renamed' }, ctx(dir));
      expect(calls).toHaveLength(1);
      expect(calls[0]!.body).toEqual({ title: 'Renamed' });
      expect(out).toBe(`[forgejo] ✓ Issue #7 updated (title)  ${HOST}/acme/widgets/issues/7`);
    });
  });

  it('PATCHes only the body', async () => {
    const dir = exampleRepo();
    await withForgejo(route, async (calls) => {
      const out = await forgeIssueEditTool.execute({ issue: 7, body: '## New\n\ntext' }, ctx(dir));
      expect(calls[0]!.body).toEqual({ body: '## New\n\ntext' });
      expect(out).toContain('updated (body)');
    });
  });

  it('PATCHes title and body together', async () => {
    const dir = exampleRepo();
    await withForgejo(route, async (calls) => {
      const out = await forgeIssueEditTool.execute({ issue: 7, title: 'T', body: 'B' }, ctx(dir));
      expect(calls[0]!.body).toEqual({ title: 'T', body: 'B' });
      expect(out).toContain('updated (title, body)');
    });
  });

  it('reports a 404 for an unknown issue', async () => {
    const dir = exampleRepo();
    await withForgejo(route, async () => {
      const out = String(await forgeIssueEditTool.execute({ issue: 999, title: 'x' }, ctx(dir)));
      expect(out).toBe('[forgejo] ✗ Editing issue #999 failed (HTTP 404: not found)');
    });
  });
});

describe('forge_issue_edit — GitHub', () => {
  beforeEach(() => runGhMock.mockReset());

  it('builds a PATCH with raw-string fields', () => {
    expect(ghIssueEditArgs('a/b', 5, { title: 'T', body: '@file' })).toEqual([
      'api',
      '--method',
      'PATCH',
      'repos/a/b/issues/5',
      '-f',
      'title=T',
      '-f',
      'body=@file',
    ]);
  });

  it('sends only the title', async () => {
    runGhMock.mockResolvedValueOnce(JSON.stringify({ html_url: 'https://github.com/a/b/issues/5' }));
    const out = await forgeIssueEditTool.execute(
      { issue: 5, title: 'T', backend: 'github', repo: 'a/b' },
      ctx('/tmp')
    );
    expect(runGhMock.mock.calls[0]![0]).toEqual(['api', '--method', 'PATCH', 'repos/a/b/issues/5', '-f', 'title=T']);
    expect(out).toBe('[github] ✓ Issue #5 updated (title)  https://github.com/a/b/issues/5');
  });

  it('sends only the body', async () => {
    runGhMock.mockResolvedValueOnce('{}');
    const out = await forgeIssueEditTool.execute(
      { issue: 5, body: 'B', backend: 'github', repo: 'a/b' },
      ctx('/tmp')
    );
    expect(runGhMock.mock.calls[0]![0]).toEqual(['api', '--method', 'PATCH', 'repos/a/b/issues/5', '-f', 'body=B']);
    expect(out).toBe('[github] ✓ Issue #5 updated (body)');
  });

  it('sends title and body together', async () => {
    runGhMock.mockResolvedValueOnce('{}');
    const out = await forgeIssueEditTool.execute(
      { issue: 5, title: 'T', body: 'B', backend: 'github', repo: 'a/b' },
      ctx('/tmp')
    );
    expect(runGhMock.mock.calls[0]![0]).toContain('title=T');
    expect(runGhMock.mock.calls[0]![0]).toContain('body=B');
    expect(out).toContain('updated (title, body)');
  });

  it('surfaces a 404 from gh as an error', async () => {
    runGhMock.mockRejectedValueOnce(new Error('gh exited with code 1: Not Found (HTTP 404)'));
    const out = String(
      await forgeIssueEditTool.execute({ issue: 999, title: 'x', backend: 'github', repo: 'a/b' }, ctx('/tmp'))
    );
    expect(out.startsWith('Error editing issue:')).toBe(true);
    expect(out).toContain('404');
  });
});
