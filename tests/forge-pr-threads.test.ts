// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// forge_pr_threads / forge_pr_resolve_thread / forge_pr_reply_thread (#96):
// exact GraphQL/REST shapes, the documented thread mapping and the read-only
// boundary are covered here; the MCP registry counts live in tests/mcp.test.ts.

import { beforeEach, describe, expect, it, mock } from 'bun:test';

// One module mock drives all three tools without the gh CLI (same pattern as
// tests/gh-pr-merge-execute.test.ts).
const runGhMock = mock();

mock.module('../src/lib/gh-utils', () => ({
  ...require('../src/lib/gh-utils'),
  runGh: runGhMock,
}));

import {
  GH_RESOLVE_THREAD_MUTATION,
  GH_THREADS_QUERY,
  mapGhThreads,
  parseGraphqlData,
} from '../src/lib/gh-reviews';
import { forgePrThreadsTool } from '../src/tools/forge-pr-threads';
import { forgePrResolveThreadTool } from '../src/tools/forge-pr-resolve-thread';
import { forgePrReplyThreadTool } from '../src/tools/forge-pr-reply-thread';

const ctx = { directory: '/tmp' } as never;
const REPO = 'acme/widgets';
const PR = 7;

interface CommentFixture {
  dbId: number;
  login: string;
  body?: string;
}

function threadFixture(opts: {
  id: string;
  path: string;
  line?: number | null;
  isResolved?: boolean;
  isOutdated?: boolean;
  isCollapsed?: boolean;
  comments: CommentFixture[];
}) {
  return {
    id: opts.id,
    isResolved: opts.isResolved ?? false,
    isOutdated: opts.isOutdated ?? false,
    isCollapsed: opts.isCollapsed ?? false,
    path: opts.path,
    line: opts.line === undefined ? null : opts.line,
    comments: {
      nodes: opts.comments.map((c, i) => ({
        id: `PRRC_node_${i}`,
        databaseId: c.dbId,
        author: { login: c.login },
        body: c.body ?? 'comment body',
      })),
    },
  };
}

const threadsPayload = (nodes: unknown[]) =>
  JSON.stringify({
    data: { repository: { pullRequest: { reviewThreads: { nodes } } } },
  });

const FIXTURES = [
  threadFixture({
    id: 'PRRT_open',
    path: 'src/a.ts',
    line: 12,
    comments: [
      { dbId: 101, login: 'bob', body: 'Fix this' },
      { dbId: 102, login: 'erin', body: 'On it' },
    ],
  }),
  threadFixture({
    id: 'PRRT_resolved',
    path: 'src/b.ts',
    line: 3,
    isResolved: true,
    comments: [{ dbId: 201, login: 'bob', body: 'Done' }],
  }),
  threadFixture({
    id: 'PRRT_outdated',
    path: 'src/c.ts',
    line: null,
    isOutdated: true,
    isCollapsed: true,
    comments: [{ dbId: 301, login: 'coderabbitai[bot]', body: 'Nit' }],
  }),
];

beforeEach(() => {
  runGhMock.mockReset();
});

describe('forge_pr_threads', () => {
  it('sends the documented GraphQL query with owner/name/pr as typed variables', async () => {
    runGhMock.mockImplementation(async () => threadsPayload([]));

    await forgePrThreadsTool.execute({ pr: PR, repo: REPO, backend: 'github' }, ctx);

    expect(runGhMock).toHaveBeenCalledTimes(1);
    expect(runGhMock.mock.calls[0]![0]).toEqual([
      'api',
      'graphql',
      '-F',
      'owner=acme',
      '-F',
      'name=widgets',
      '-F',
      `pr=${PR}`,
      '-f',
      `query=${GH_THREADS_QUERY}`,
    ]);
  });

  it('maps a thread response to the documented shape (resolved and outdated included)', () => {
    const mapped = mapGhThreads(FIXTURES);

    expect(mapped).toHaveLength(3);
    expect(mapped[0]).toEqual({
      id: 'PRRT_open',
      path: 'src/a.ts',
      line: 12,
      isResolved: false,
      isOutdated: false,
      isCollapsed: false,
      author: 'bob',
      comments: [
        { id: '101', author: 'bob', createdAt: '', body: 'Fix this' },
        { id: '102', author: 'erin', createdAt: '', body: 'On it' },
      ],
      commentTotal: 2,
      replyTargetId: '101',
      commentIds: ['101', '102'],
    });
    expect(mapped[1]).toMatchObject({ id: 'PRRT_resolved', isResolved: true });
    expect(mapped[2]).toMatchObject({
      id: 'PRRT_outdated',
      line: null,
      isOutdated: true,
      isCollapsed: true,
      replyTargetId: '301',
      commentIds: ['301'],
    });
  });

  it('never truncates: a 2000-char, 20-line comment and every reply arrive in full (#128)', async () => {
    const long = Array.from({ length: 20 }, (_, i) => `line ${String(i + 1).padStart(2, '0')} ${'x'.repeat(92)}`).join('\n');
    expect(long.length).toBeGreaterThanOrEqual(2000);
    const [mapped] = mapGhThreads([
      threadFixture({
        id: 'PRRT_long',
        path: 'a',
        comments: [
          { dbId: 1, login: 'bob', body: long },
          { dbId: 2, login: 'erin', body: 'Reply one\nwith a second line' },
        ],
      }),
    ]);
    expect(mapped!.comments[0]!.body).toBe(long);

    runGhMock.mockImplementation(async () =>
      threadsPayload([
        threadFixture({
          id: 'PRRT_long',
          path: 'a',
          comments: [
            { dbId: 1, login: 'bob', body: long },
            { dbId: 2, login: 'erin', body: 'Reply one\nwith a second line' },
          ],
        }),
      ])
    );
    const out = await forgePrThreadsTool.execute({ pr: PR, repo: REPO, backend: 'github' }, ctx);
    for (const line of long.split('\n')) expect(out).toContain(`      ${line}\n`);
    expect(out).toContain('    ????-??-?? @erin (2):\n      Reply one\n      with a second line');
    expect(out).not.toContain('…');
  });

  it('hides resolved threads by default and lists them with include_resolved', async () => {
    runGhMock.mockImplementation(async () => threadsPayload(FIXTURES));

    const openOnly = await forgePrThreadsTool.execute({ pr: PR, repo: REPO, backend: 'github' }, ctx);
    expect(openOnly).toContain('GH PR #7 — 2 open review thread(s)');
    expect(openOnly).toContain('PRRT_open [open] src/a.ts:12 @bob (2 comment(s)');
    expect(openOnly).toContain('@bob (101):\n      Fix this\n    ????-??-?? @erin (102):\n      On it');
    expect(openOnly).toContain('PRRT_outdated [open, outdated, collapsed] src/c.ts');
    expect(openOnly).toContain('1 resolved hidden');
    expect(openOnly).not.toContain('PRRT_resolved');

    const everything = await forgePrThreadsTool.execute(
      { pr: PR, repo: REPO, include_resolved: true, backend: 'github' },
      ctx
    );
    expect(everything).toContain('GH PR #7 — 3 review thread(s)');
    expect(everything).toContain('PRRT_resolved [resolved] src/b.ts:3');
    expect(everything).toContain('reply target 201 (first)');
  });

  it('names the first comment id as the reply target so a later id is never picked', async () => {
    runGhMock.mockImplementation(async () => threadsPayload(FIXTURES));

    const output = await forgePrThreadsTool.execute({ pr: PR, repo: REPO, backend: 'github' }, ctx);

    // Two comments: the target is marked first, the rest stay visible as non-targets.
    expect(output).toContain('(2 comment(s); reply target 101 (first); all ids 101, 102)');
    expect(output).not.toContain('reply target 102');
  });

  it('reports non-GitHub backends as unsupported instead of guessing', async () => {
    const output = await forgePrThreadsTool.execute(
      { pr: PR, repo: 'o/r', backend: 'forgejo' },
      ctx
    );
    expect(output).toBe('Forgejo review threads are not supported yet.');
    expect(runGhMock).not.toHaveBeenCalled();
  });
});

describe('forge_pr_resolve_thread', () => {
  it('sends the resolveReviewThread mutation and returns the new isResolved', async () => {
    runGhMock.mockImplementation(async () => JSON.stringify({
        data: { resolveReviewThread: { thread: { id: 'PRRT_open', isResolved: true } } },
      })
    );

    const output = await forgePrResolveThreadTool.execute(
      { threadId: 'PRRT_open', repo: REPO, backend: 'github' },
      ctx
    );

    expect(runGhMock.mock.calls[0]![0]).toEqual([
      'api',
      'graphql',
      '-F',
      'threadId=PRRT_open',
      '-f',
      `query=${GH_RESOLVE_THREAD_MUTATION}`,
    ]);
    expect(output).toContain('✓ Review thread PRRT_open is resolved (isResolved=true).');
  });

  it('does not claim success when GitHub reports isResolved=false', async () => {
    runGhMock.mockImplementation(async () => JSON.stringify({
        data: { resolveReviewThread: { thread: { id: 'PRRT_open', isResolved: false } } },
      })
    );

    const output = await forgePrResolveThreadTool.execute(
      { threadId: 'PRRT_open', repo: REPO, backend: 'github' },
      ctx
    );

    expect(output).toContain('✗ Review thread PRRT_open is still unresolved');
    expect(output).not.toContain('✓');
  });

  it('reports a response without resolveReviewThread.thread instead of claiming success', async () => {
    runGhMock.mockImplementation(async () => JSON.stringify({
        data: { resolveReviewThread: { thread: null } },
      })
    );

    const output = await forgePrResolveThreadTool.execute(
      { threadId: 'PRRT_open', repo: REPO, backend: 'github' },
      ctx
    );

    expect(output).toContain('Error resolving review thread:');
    expect(output).toContain('GraphQL response did not report isResolved for the thread');
    expect(output).not.toContain('✓');
  });

  it('surfaces a GraphQL errors[] payload as a readable error, not a silent success', async () => {
    runGhMock.mockImplementation(async () => JSON.stringify({ errors: [{ message: 'Could not resolve to a node with the global id' }] })
    );

    const output = await forgePrResolveThreadTool.execute(
      { threadId: 'PRRT_missing', repo: REPO, backend: 'github' },
      ctx
    );

    expect(output).toContain('Error resolving review thread:');
    expect(output).toContain('GraphQL error: Could not resolve to a node with the global id');
    expect(output).not.toContain('✓');
  });

  it('parseGraphqlData rejects an errors[] payload and unparseable output', () => {
    expect(() => parseGraphqlData('{"errors":[{"message":"nope"}]}')).toThrow(
      /GraphQL error: nope/
    );
    expect(() => parseGraphqlData('not json')).toThrow(/unparseable JSON/);
    expect(() => parseGraphqlData('{"data":null}')).toThrow(/no data/);
  });
});

describe('forge_pr_reply_thread', () => {
  it('posts the REST reply with the exact URL and body payload', async () => {
    runGhMock.mockImplementation(async () => JSON.stringify({
        id: 555,
        html_url: 'https://github.com/acme/widgets/pull/7#discussion_r555',
      })
    );

    const output = await forgePrReplyThreadTool.execute(
      { pr: PR, commentId: '101', body: 'Fixed in abc123', repo: REPO, backend: 'github' },
      ctx
    );

    expect(runGhMock.mock.calls[0]![0]).toEqual([
      'api',
      '--method',
      'POST',
      'repos/acme/widgets/pulls/7/comments/101/replies',
      '-f',
      'body=Fixed in abc123',
    ]);
    expect(output).toContain('✓ Reply posted on PR #7 as comment 555.');
    expect(output).toContain('discussion_r555');
    expect(output).toContain('forge_pr_resolve_thread');
  });

  it('fails visibly when gh does not return the created reply', async () => {
    runGhMock.mockImplementation(async () => '{}');

    const output = await forgePrReplyThreadTool.execute(
      { pr: PR, commentId: '101', body: 'x', repo: REPO, backend: 'github' },
      ctx
    );

    expect(output).toContain('Error replying to review thread:');
    expect(output).toContain('did not return the created reply id');
  });
});
