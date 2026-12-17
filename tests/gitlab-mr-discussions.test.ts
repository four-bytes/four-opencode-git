// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// GitLab merge request discussions (#126): mapping and formatting on recorded
// API fixtures, plus the tool paths with a stubbed fetch. The token must only
// reach the configured host; no live calls.

import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  formatGitlabMrComments,
  formatGitlabReviewLines,
  formatGitlabThreads,
  gitlabProjectPath,
  mapGitlabThreads,
} from '../src/lib/gitlab-discussions';
import { forgePrCommentsTool } from '../src/tools/forge-pr-comments';
import { forgePrThreadsTool } from '../src/tools/forge-pr-threads';
import { forgePrResolveThreadTool } from '../src/tools/forge-pr-resolve-thread';
import { forgePrReplyThreadTool } from '../src/tools/forge-pr-reply-thread';
import { forgePrStatusTool } from '../src/tools/forge-pr-status';
import {
  ALL_DISCUSSIONS,
  BOT_THREAD,
  GENERAL_NOTE,
  INLINE_OPEN,
  INLINE_RESOLVED,
  SYSTEM_NOTE,
} from './fixtures/gitlab-mr-discussions';

describe('mapGitlabThreads', () => {
  it('keeps resolvable discussions only, system notes and plain comments dropped', () => {
    const threads = mapGitlabThreads(ALL_DISCUSSIONS);
    expect(threads.map((t) => t.id)).toEqual([INLINE_RESOLVED.id, INLINE_OPEN.id, BOT_THREAD.id]);
  });

  it('maps an open inline thread like the GitHub view', () => {
    const [open] = mapGitlabThreads([INLINE_OPEN]);
    expect(open).toEqual({
      id: INLINE_OPEN.id,
      path: 'src/Service/Foo.php',
      line: 42,
      isResolved: false,
      author: 'reviewer',
      bot: false,
      notes: [
        { id: '1126', author: 'reviewer', createdAt: '2026-12-15T10:00:00.000Z', body: 'This query runs inside the loop.\nPlease hoist it.' },
        { id: '1127', author: 'dev', createdAt: open!.notes[1]!.createdAt, body: 'Will do.' },
      ],
      noteIds: ['1126', '1127'],
    });
  });

  it('uses old_line for a comment on a removed line and reads resolved', () => {
    const [resolved] = mapGitlabThreads([INLINE_RESOLVED]);
    expect(resolved!.line).toBe(7);
    expect(resolved!.isResolved).toBe(true);
  });

  it('flags a bot author by the user flag', () => {
    expect(mapGitlabThreads([BOT_THREAD])[0]!.bot).toBe(true);
  });

  it('returns nothing for a system-only list', () => {
    expect(mapGitlabThreads([SYSTEM_NOTE, GENERAL_NOTE])).toEqual([]);
    expect(mapGitlabThreads(null)).toEqual([]);
  });
});

describe('formatGitlabThreads', () => {
  it('prints id, state, path:line, author, count, reply target and every note in full', () => {
    const all = mapGitlabThreads(ALL_DISCUSSIONS);
    const open = all.filter((t) => !t.isResolved);
    const out = formatGitlabThreads(5, open, all.length - open.length);
    expect(out.split('\n')).toEqual([
      'GITLAB MR !5 — 2 open review thread(s) (1 resolved hidden; include_resolved=true to show)',
      `  ${INLINE_OPEN.id} [open] src/Service/Foo.php:42 @reviewer (2 comment(s); reply target ${INLINE_OPEN.id})`,
      '    2026-12-15 @reviewer (1126):',
      '      This query runs inside the loop.',
      '      Please hoist it.',
      '    2026-12-15 @dev (1127):',
      '      Will do.',
      `  ${BOT_THREAD.id} [open] src/a.ts:3 @review_bot (bot) (1 comment(s); reply target ${BOT_THREAD.id})`,
      '    2026-12-15 @review_bot (1131):',
      '      Consider a constant here.',
    ]);
  });

  it('says none when there are no threads', () => {
    expect(formatGitlabThreads(5, [], 0)).toBe('GITLAB MR !5 — 0 review thread(s)\n  none');
  });
});

describe('formatGitlabMrComments', () => {
  it('lists non-system notes in time order with thread state', () => {
    const out = formatGitlabMrComments(5, ALL_DISCUSSIONS, 20);
    expect(out.split('\n')).toEqual([
      'GITLAB MR !5 — 5 comment(s)',
      '  threads   1 open human thread(s) (src/Service/Foo.php:42) — resolve with forge_pr_resolve_thread or in the GitLab UI',
      '',
      '  2026-12-15 reviewer resolved README.md:7:',
      '    Typo in the comment.',
      '  2026-12-15 reviewer:',
      '    Looks good overall.',
      '  2026-12-15 reviewer OPEN src/Service/Foo.php:42:',
      '    This query runs inside the loop.',
      '    Please hoist it.',
      '  2026-12-15 dev OPEN src/Service/Foo.php:42:',
      '    Will do.',
      '  2026-12-15 review_bot (bot) src/a.ts:3:',
      '    Consider a constant here.',
    ]);
    expect(out).not.toContain('added 1 commit');
  });

  it('applies the limit to the newest entries', () => {
    const out = formatGitlabMrComments(5, ALL_DISCUSSIONS, 2);
    expect(out).toStartWith('GITLAB MR !5 — last 2 of 5 comment(s)');
    expect(out).toContain('review_bot (bot)');
    expect(out).not.toContain('Looks good overall.');
  });

  it('reports no open threads when only bots or resolved threads remain', () => {
    const out = formatGitlabMrComments(5, [INLINE_RESOLVED, BOT_THREAD], 20);
    expect(out).toContain('  threads   no open human threads');
  });
});

describe('formatGitlabReviewLines', () => {
  it('reports blocking threads, reviewers and approvals', () => {
    const lines = formatGitlabReviewLines(
      { blocking_discussions_resolved: false, reviewers: [{ username: 'reviewer' }, { username: 'lead' }] },
      { approved_by: [{ user: { username: 'lead' } }], approvals_left: 1 }
    );
    expect(lines).toEqual([
      '  Threads:   unresolved blocking threads',
      '  Reviewers: reviewer, lead',
      '  Approvals: approved by lead · 1 more required',
    ]);
  });

  it('handles no reviewers, no approvals and a missing approvals endpoint', () => {
    expect(formatGitlabReviewLines({ blocking_discussions_resolved: true, reviewers: [] }, { approved_by: [] })).toEqual([
      '  Threads:   all blocking threads resolved',
      '  Reviewers: none',
      '  Approvals: no approvals',
    ]);
    expect(formatGitlabReviewLines({}, null)).toEqual([
      '  Reviewers: none',
      '  Approvals: unknown (approvals endpoint unavailable)',
    ]);
  });
});

describe('gitlabProjectPath', () => {
  it('encodes group/project and keeps an encoded id', () => {
    expect(gitlabProjectPath('customers/session/shopware-6')).toBe('customers%2Fsession%2Fshopware-6');
    expect(gitlabProjectPath('customers%2Fsession%2Fshopware-6')).toBe('customers%2Fsession%2Fshopware-6');
  });
});

// --- tool paths with a stubbed fetch -------------------------------------------------

const REMOTE = 'git@gitlab.example.test:grp/proj.git';
const PROJECT_API = 'https://gitlab.example.test/api/v4/projects/grp%2Fproj';
const API = `${PROJECT_API}/merge_requests/5`;

let previousXdg: string | undefined;
let previousGitUtils: Record<string, unknown>;
beforeAll(() => {
  // Other test files mock `git-utils` process-wide; these tests read a real `origin`.
  previousGitUtils = require('../src/lib/git-utils');
  mock.module('../src/lib/git-utils', () => ({
    ...previousGitUtils,
    runGit: async (args: string[], cwd: string) => {
      const proc = Bun.spawn(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (exitCode !== 0) throw new Error(stderr.trim() || `git exited with ${exitCode}`);
      return stdout.trim();
    },
  }));
  previousXdg = process.env.XDG_CONFIG_HOME;
});
afterAll(() => {
  mock.module('../src/lib/git-utils', () => ({ ...previousGitUtils }));
  if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousXdg;
});

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

interface Call {
  url: string;
  method: string;
  token: string | undefined;
  body: unknown;
}

/** Throwaway repo + secrets.env for the test host; returns the tool ctx. */
function setup(): { ctx: any } {
  const repo = mkdtempSync(join(tmpdir(), 'gl-disc-repo-'));
  Bun.spawnSync(['git', 'init', '-q'], { cwd: repo });
  Bun.spawnSync(['git', 'remote', 'add', 'origin', REMOTE], { cwd: repo });
  const xdg = mkdtempSync(join(tmpdir(), 'gl-disc-xdg-'));
  mkdirSync(join(xdg, 'four-git'));
  writeFileSync(
    join(xdg, 'four-git', 'secrets.env'),
    'GITLAB_HOST_TEST=gitlab.example.test\nGITLAB_TOKEN_TEST=test-token\n',
    { mode: 0o600 }
  );
  process.env.XDG_CONFIG_HOME = xdg;
  return { ctx: { directory: repo, worktree: repo, sessionID: 't', messageID: 't', agent: 't' } };
}

function stubFetch(respond: (url: string, method: string) => unknown): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({
      url: String(url),
      method,
      token: (init?.headers as Record<string, string>)['PRIVATE-TOKEN'],
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return Response.json(respond(String(url), method));
  }) as unknown as typeof fetch;
  return calls;
}

describe('GitLab tool paths', () => {
  it('forge_pr_comments reads discussions with the host token only', async () => {
    const { ctx } = setup();
    const calls = stubFetch(() => ALL_DISCUSSIONS);

    const out = await forgePrCommentsTool.execute({ pr: 5 }, ctx);

    expect(out).toStartWith('GITLAB MR !5 — 5 comment(s)');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${API}/discussions?per_page=100&page=1`);
    expect(calls[0]!.token).toBe('test-token');
    expect(process.env.GITLAB_TOKEN_TEST).toBeUndefined();
  });

  it('forge_pr_threads follows pages and hides resolved threads', async () => {
    const { ctx } = setup();
    const fullPage = Array.from({ length: 100 }, (_, i) => ({ ...GENERAL_NOTE, id: `g${i}` }));
    const calls = stubFetch((url) => (url.endsWith('page=1') ? fullPage : ALL_DISCUSSIONS));

    const out = await forgePrThreadsTool.execute({ pr: 5 }, ctx);

    expect(calls.map((c) => c.url)).toEqual([
      `${API}/discussions?per_page=100&page=1`,
      `${API}/discussions?per_page=100&page=2`,
    ]);
    expect(out).toStartWith('GITLAB MR !5 — 2 open review thread(s) (1 resolved hidden');
    expect(out).toContain(INLINE_OPEN.id);
    expect(out).not.toContain(INLINE_RESOLVED.id);
  });

  it('forge_pr_resolve_thread needs pr on GitLab and reports the returned state', async () => {
    const { ctx } = setup();
    const missing = await forgePrResolveThreadTool.execute({ threadId: INLINE_OPEN.id }, ctx);
    expect(missing).toContain('pass pr');

    const resolvedNotes = INLINE_OPEN.notes.map((n) => ({ ...n, resolved: true }));
    const calls = stubFetch(() => ({ ...INLINE_OPEN, notes: resolvedNotes }));

    const out = await forgePrResolveThreadTool.execute({ threadId: INLINE_OPEN.id, pr: 5 }, ctx);

    expect(out).toBe(`✓ Discussion ${INLINE_OPEN.id} on MR !5 is resolved (resolved=true).`);
    expect(calls).toEqual([
      { url: `${API}/discussions/${INLINE_OPEN.id}?resolved=true`, method: 'PUT', token: 'test-token', body: undefined },
    ]);
  });

  it('forge_pr_resolve_thread does not claim success when GitLab keeps it open', async () => {
    const { ctx } = setup();
    stubFetch(() => INLINE_OPEN);
    const out = await forgePrResolveThreadTool.execute({ threadId: INLINE_OPEN.id, pr: 5 }, ctx);
    expect(out).toStartWith('✗');
  });

  it('forge_pr_reply_thread posts a note into the discussion', async () => {
    const { ctx } = setup();
    const calls = stubFetch(() => ({ id: 2001 }));

    const out = await forgePrReplyThreadTool.execute({ pr: 5, commentId: INLINE_OPEN.id, body: 'Fixed in abc123.' }, ctx);

    expect(out).toStartWith(`✓ Reply posted on MR !5 as note 2001 in discussion ${INLINE_OPEN.id}.`);
    expect(calls).toEqual([
      {
        url: `${API}/discussions/${INLINE_OPEN.id}/notes`,
        method: 'POST',
        token: 'test-token',
        body: { body: 'Fixed in abc123.' },
      },
    ]);
  });

  it('forge_pr_status adds blocking threads, reviewers, approvals and the can-merge line', async () => {
    const { ctx } = setup();
    const calls = stubFetch((url) => {
      if (url.endsWith('/approvals')) {
        return { approved_by: [{ user: { username: 'lead' } }], approvals_left: 0 };
      }
      if (url === PROJECT_API) {
        return { permissions: { project_access: { access_level: 30 } } };
      }
      if (url === `${PROJECT_API}/protected_branches/develop`) {
        return { name: 'develop', merge_access_levels: [{ access_level: 40 }] };
      }
      return {
        iid: 5,
        title: 'MR',
        state: 'opened',
        merge_status: 'can_be_merged',
        source_branch: 'feat/x',
        target_branch: 'develop',
        author: { name: 'Dev' },
        blocking_discussions_resolved: false,
        reviewers: [{ username: 'reviewer' }],
      };
    });

    const out = await forgePrStatusTool.execute({ pr: 5 }, ctx);

    expect(calls.map((c) => c.url)).toEqual([
      API,
      `${API}/approvals`,
      PROJECT_API,
      `${PROJECT_API}/protected_branches/develop`,
    ]);
    expect(out).toContain('  can merge: no (Developer vs. allowed to merge: Maintainers)');
    expect(out).toContain('  Threads:   unresolved blocking threads');
    expect(out).toContain('  Reviewers: reviewer');
    expect(out).toContain('  Approvals: approved by lead');
  });

  it('forge_pr_threads lists resolved threads with include_resolved', async () => {
    const { ctx } = setup();
    stubFetch(() => ALL_DISCUSSIONS);
    const out = await forgePrThreadsTool.execute({ pr: 5, include_resolved: true }, ctx);
    expect(out.split('\n')[0]).toBe('GITLAB MR !5 — 3 review thread(s)');
    expect(out).toContain(`${INLINE_RESOLVED.id} [resolved] README.md:7`);
  });

  it('flags a discussion list cut at 10 pages', async () => {
    const { ctx } = setup();
    const fullPage = Array.from({ length: 100 }, (_, i) => ({ ...GENERAL_NOTE, id: `g${i}` }));
    const calls = stubFetch(() => fullPage);
    const out = await forgePrCommentsTool.execute({ pr: 5, limit: 1 }, ctx);
    expect(calls).toHaveLength(10);
    expect(out).toStartWith('GITLAB MR !5 — last 1 of 1000 comment(s) (discussion list truncated)');
  });

  it('treats a 200 without a discussion list as an error, not as no comments', async () => {
    const { ctx } = setup();
    globalThis.fetch = (async () =>
      new Response('<html>Sign in</html>', { status: 200, headers: { 'content-type': 'text/html' } })) as unknown as typeof fetch;
    const comments = await forgePrCommentsTool.execute({ pr: 5 }, ctx);
    expect(comments).toStartWith('Failed to read discussions of MR !5: GitLab returned no discussion list');
    const threads = await forgePrThreadsTool.execute({ pr: 5 }, ctx);
    expect(threads).toContain('GitLab returned no discussion list');
    expect(threads).not.toContain('review thread(s)');
  });

  it('reports HTTP 401 and 404 from GitLab', async () => {
    const { ctx } = setup();
    globalThis.fetch = (async () =>
      Response.json({ message: '401 Unauthorized' }, { status: 401 })) as unknown as typeof fetch;
    expect(await forgePrThreadsTool.execute({ pr: 5 }, ctx)).toBe(
      'Failed to read discussions of MR !5: 401 Unauthorized'
    );
    globalThis.fetch = (async () =>
      Response.json({ message: '404 Not found' }, { status: 404 })) as unknown as typeof fetch;
    expect(await forgePrCommentsTool.execute({ pr: 5 }, ctx)).toBe(
      'Failed to read discussions of MR !5: 404 Not found'
    );
    expect(await forgePrResolveThreadTool.execute({ threadId: INLINE_OPEN.id, pr: 5 }, ctx)).toBe(
      'Error resolving review thread: 404 Not found'
    );
  });

  it('rejects a blank thread id or body before any request', async () => {
    const { ctx } = setup();
    const calls = stubFetch(() => ({ id: 1 }));
    expect(await forgePrResolveThreadTool.execute({ threadId: '  ', pr: 5 }, ctx)).toBe(
      'Error resolving review thread: threadId is required'
    );
    expect(await forgePrReplyThreadTool.execute({ pr: 5, commentId: ' ', body: 'x' }, ctx)).toBe(
      'Error replying to review thread: commentId (the discussion id) is required'
    );
    expect(await forgePrReplyThreadTool.execute({ pr: 5, commentId: INLINE_OPEN.id, body: ' ' }, ctx)).toBe(
      'Error replying to review thread: body is required'
    );
    expect(calls).toHaveLength(0);
  });

  it('does not report a reply as posted without a note id', async () => {
    const { ctx } = setup();
    stubFetch(() => ({}));
    const out = await forgePrReplyThreadTool.execute({ pr: 5, commentId: INLINE_OPEN.id, body: 'x' }, ctx);
    expect(out).toBe('Error replying to review thread: GitLab did not return the created note id');
  });

  it('does not guess the resolved state when GitLab returns no discussion', async () => {
    const { ctx } = setup();
    stubFetch(() => ({}));
    const out = await forgePrResolveThreadTool.execute({ threadId: INLINE_OPEN.id, pr: 5 }, ctx);
    expect(out).toBe(
      'Error resolving review thread: GitLab did not return the discussion, so its resolved state is unknown'
    );
  });

  it('never sends the token to another host after a redirect', async () => {
    const { ctx } = setup();
    globalThis.fetch = (async () =>
      new Response(null, { status: 302, headers: { location: 'https://evil.example/' } })) as unknown as typeof fetch;
    const out = await forgePrThreadsTool.execute({ pr: 5 }, ctx);
    expect(out).toContain('redirect');
    expect(out).toContain('not followed');
  });
});
