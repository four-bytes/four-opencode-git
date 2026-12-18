// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { forgeIssueCloseTool } from '../src/tools/forge-issue-close';
import { cleanupGitlabFixtures, HOST, gitlabCtx, installRealGit, realFetch, stubFetch } from './gitlab-fixture';

const API = `${HOST}/api/v4/projects/session-v2%2Fsw6`;
let restoreGit: () => void;
let savedXdg: string | undefined;

beforeAll(() => { restoreGit = installRealGit(); });
afterAll(() => { restoreGit(); cleanupGitlabFixtures(); });
beforeEach(() => { savedXdg = process.env.XDG_CONFIG_HOME; });
afterEach(() => {
  globalThis.fetch = realFetch;
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
});

const newCtx = () => gitlabCtx('git@gitlab.scale.sc:session-v2/sw6.git');
const run = (ctx: any, args: Record<string, unknown>) =>
  forgeIssueCloseTool.execute({ backend: 'gitlab', repo: 'session-v2/sw6', ...args } as any, ctx);

describe('forge_issue_close — GitLab', () => {
  it('posts the comment before the close PUT with the host token only', async () => {
    const calls = stubFetch((url, method) =>
      method === 'POST' && url === `${API}/issues/56/notes` ? { id: 1 }
        : method === 'PUT' && url === `${API}/issues/56` ? { iid: 56 }
          : { message: 'unexpected request' });
    const out = await run(newCtx(), { issue: 56, comment: 'Fixed in abc123' });
    expect(out).toBe('[gitlab] ✓ Closed issue #56 with comment');
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `POST ${API}/issues/56/notes`,
      `PUT ${API}/issues/56`,
    ]);
    expect(calls[0]!.body).toEqual({ body: 'Fixed in abc123' });
    expect(calls[1]!.body).toEqual({ state_event: 'close' });
    expect(calls.every((c) => c.token === 'test-token' && c.url.startsWith(`${HOST}/api/v4/`))).toBe(true);
  });

  it('maps not_planned to a plain close', async () => {
    const calls = stubFetch((url, method) => (method === 'PUT' && url === `${API}/issues/7` ? { iid: 7 } : {}));
    expect(await run(newCtx(), { issue: 7, reason: 'not_planned' })).toBe('[gitlab] ✓ Closed issue #7');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ state_event: 'close' });
  });

  it('reopens with state_event reopen, posting the comment first', async () => {
    const calls = stubFetch((url, method) =>
      method === 'POST' && url === `${API}/issues/8/notes` ? { id: 2 }
        : method === 'PUT' && url === `${API}/issues/8` ? { iid: 8 } : {});
    expect(await run(newCtx(), { issue: 8, reopen: true, comment: 'still happens' })).toBe(
      '[gitlab] ✓ Reopened issue #8 with comment'
    );
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `POST ${API}/issues/8/notes`,
      `PUT ${API}/issues/8`,
    ]);
    expect(calls[1]!.body).toEqual({ state_event: 'reopen' });
  });

  it('does not change state when posting the comment fails', async () => {
    const calls = stubFetch((url, method) =>
      method === 'POST' && url === `${API}/issues/9/notes`
        ? Response.json({ message: '422 Unprocessable Entity' }, { status: 422 }) : { iid: 9 });
    const out = await run(newCtx(), { issue: 9, comment: 'nope' });
    expect(out).toContain('Error posting comment on #9: 422 Unprocessable Entity');
    expect(out).toContain('state not changed');
    expect(calls).toHaveLength(1);
    expect(out).not.toContain('test-token');
  });

  it('reports reopen as unsupported on GitHub', async () => {
    const calls = stubFetch(() => ({}));
    const out = await forgeIssueCloseTool.execute(
      { issue: 1, reopen: true, backend: 'github', repo: 'a/b' }, newCtx()
    );
    expect(String(out).startsWith('Error: ')).toBe(true);
    expect(out).toContain('not supported on github');
    expect(out).toContain('GitLab only');
    expect(calls).toHaveLength(0);
  });

  it('reports that the comment was posted when the state PUT fails', async () => {
    const calls = stubFetch((url, method) =>
      method === 'POST' && url === `${API}/issues/10/notes`
        ? new Response('{"id":3}', { status: 201 })
        : method === 'PUT' && url === `${API}/issues/10`
          ? Response.json({ message: '500 Internal Server Error' }, { status: 500 })
          : { message: 'unexpected request' });
    const out = await run(newCtx(), { issue: 10, comment: 'fix this' });
    expect(out).toContain('Error closing issue #10: 500 Internal Server Error');
    expect(out).toContain('comment was posted; state update not confirmed');
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `POST ${API}/issues/10/notes`,
      `PUT ${API}/issues/10`,
    ]);
  });
});