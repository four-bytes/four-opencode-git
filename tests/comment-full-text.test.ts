// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// #128: comment texts are never truncated, on any backend. A 2000-char, 20-line
// comment must reach the output of every comment-reading formatter in full.

import { describe, it, expect } from 'bun:test';
import { formatCommentBlock, normalizeCommentBody } from '../src/lib/comment-text';
import { formatGhThreads, mapGhThreads, summarizeGhReviews } from '../src/lib/gh-reviews';
import { formatGhPrComments } from '../src/tools/gh-pr-comments';
import { formatGitlabMrComments, formatGitlabThreads, mapGitlabThreads } from '../src/lib/gitlab-discussions';
import { summarizeReviews } from '../src/lib/forgejo-reviews';
import { formatForgejoPrComments } from '../src/tools/forgejo-pr-comments';
import { formatForgejoIssueComments } from '../src/tools/forgejo-issue-comments';
import { formatGhIssueComments } from '../src/tools/forge-issue-comment-list';

const LONG = Array.from({ length: 20 }, (_, i) => `line ${String(i + 1).padStart(2, '0')} ${'x'.repeat(92)}`).join('\n');
const REPLY = 'Reply with reasoning\nand a second line';

/** Every line of LONG appears, indented, in the order written; no ellipsis, no "(+N lines)". */
function expectFull(out: string, indent: string, body = LONG) {
  expect(out).toContain(body.split('\n').map((l) => `${indent}${l}`).join('\n'));
  expect(out).not.toContain('…');
  expect(out).not.toMatch(/\(\+\d+ lines\)/);
}

describe('comment-text', () => {
  it('the fixture is a 2000-char, 20-line comment', () => {
    expect(LONG.length).toBeGreaterThanOrEqual(2000);
    expect(LONG.split('\n')).toHaveLength(20);
  });

  it('keeps blank lines and inner indentation, normalizes CRLF, adds no trailing spaces', () => {
    const out = formatCommentBlock('  head', 'a\r\n\r\n  code\r\n');
    expect(out).toBe('  head:\n    a\n\n      code');
    expect(normalizeCommentBody('\n\n  x  \n')).toBe('  x');
  });

  it('an empty body yields the header alone', () => {
    expect(formatCommentBlock('  2026-01-01 bob APPROVED', '  ')).toBe('  2026-01-01 bob APPROVED');
  });
});

describe('GitHub', () => {
  const rawThread = {
    id: 'PRRT_1',
    isResolved: false,
    isOutdated: false,
    isCollapsed: false,
    path: 'src/a.ts',
    line: 3,
    comments: {
      nodes: [
        { id: 'n1', databaseId: 11, author: { login: 'linus' }, body: LONG, createdAt: '2026-12-14T09:00:00Z' },
        { id: 'n2', databaseId: 12, author: { login: 'robby' }, body: REPLY, createdAt: '2026-12-15T09:00:00Z' },
      ],
    },
  };

  it('forge_pr_comments: inline comment and conversation comment in full', () => {
    const summary = summarizeGhReviews(
      [],
      [{ ...rawThread, comments: { nodes: rawThread.comments.nodes } }],
      'robby'
    );
    const out = formatGhPrComments(1, [{ user: { login: 'linus' }, body: LONG, created_at: '2026-12-13T00:00:00Z' }], summary, 20);
    expectFull(out, '    ');
    expect(out.split(LONG.split('\n')[0]!).length - 1).toBeGreaterThanOrEqual(2);
  });

  it('forge_pr_threads: every comment of the thread in full', () => {
    const out = formatGhThreads(1, mapGhThreads([rawThread]), 0);
    expectFull(out, '      ');
    expectFull(out, '      ', REPLY);
    expect(out).toContain('2026-12-15 @robby (12):');
  });

  it('forge_issue_comment_list: full text', () => {
    expectFull(formatGhIssueComments([{ user: { login: 'linus' }, created_at: '2026-12-14T00:00:00Z', body: LONG }], 5, 10), '    ');
  });
});

describe('GitLab', () => {
  const discussion = {
    id: 'd1',
    individual_note: false,
    notes: [
      { id: 21, type: 'DiffNote', body: LONG, author: { username: 'linus' }, created_at: '2026-12-14T09:00:00Z', system: false, resolvable: true, resolved: false, position: { new_path: 'src/a.php', new_line: 187 } },
      { id: 22, type: 'DiffNote', body: REPLY, author: { username: 'robby' }, created_at: '2026-12-15T09:00:00Z', system: false, resolvable: true, resolved: false, position: { new_path: 'src/a.php', new_line: 187 } },
    ],
  };

  it('forge_pr_comments: full text', () => {
    const out = formatGitlabMrComments(1069, [discussion], 20);
    expectFull(out, '    ');
    expectFull(out, '    ', REPLY);
  });

  it('forge_pr_threads: every note of the discussion in full', () => {
    const out = formatGitlabThreads(1069, mapGitlabThreads([discussion]), 0);
    expectFull(out, '      ');
    expectFull(out, '      ', REPLY);
    expect(out).toContain('2026-12-15 @robby (22):');
  });
});

describe('Forgejo', () => {
  it('forge_pr_comments: conversation, review body and inline comment in full', () => {
    const summary = summarizeReviews(
      [{ id: 3, user: { login: 'linus' }, state: 'REQUEST_CHANGES', submitted_at: '2026-12-14T00:00:00Z', body: LONG }],
      { 3: [{ id: 30, user: { login: 'linus' }, path: 'x.ts', position: 9, body: LONG, resolver: null, created_at: '2026-12-14T00:00:01Z' }] },
      'robby'
    );
    const out = formatForgejoPrComments(20, [{ user: { login: 'linus' }, created_at: '2026-12-13T00:00:00Z', body: LONG }], summary, 20);
    expectFull(out, '    ');
    expect(out.split(LONG.split('\n')[19]!).length - 1).toBe(3);
  });

  it('forgejo_issue_comments: full text', () => {
    expectFull(formatForgejoIssueComments([{ user: { login: 'linus' }, created_at: '2026-12-14T00:00:00Z', body: LONG }], 5, 10), '    ');
  });
});

describe('GitHub count caps are marked, never silent (#128)', () => {
  const node = (i: number, comments: number, total: number) => ({
    id: `PRRT_${i}`,
    isResolved: false,
    isOutdated: false,
    isCollapsed: false,
    path: 'a.ts',
    line: i,
    comments: {
      totalCount: total,
      nodes: Array.from({ length: comments }, (_, k) => ({
        id: `n${i}_${k}`,
        databaseId: i * 1000 + k,
        author: { login: 'linus' },
        body: `c${k}`,
        createdAt: '2026-12-14T00:00:00Z',
      })),
    },
  });

  it('forge_pr_threads marks a thread list above 100 and a thread above 100 comments', () => {
    const threads = mapGhThreads([node(1, 100, 130), node(2, 1, 1)]);
    const out = formatGhThreads(7, threads, 0, 140);
    expect(out.split('\n')[0]).toBe('GH PR #7 — 2 review thread(s) (thread list truncated: first 2 of 140 read)');
    expect(out).toContain('    [comments truncated: first 100 of 130 read]');
    expect(out.match(/comments truncated/g)).toHaveLength(1);
  });

  it('prints no marker when nothing was cut', () => {
    const out = formatGhThreads(7, mapGhThreads([node(1, 2, 2)]), 0, 1);
    expect(out).not.toContain('truncated');
  });

  it('forge_pr_comments / status line marks a capped thread read', () => {
    const capped = summarizeGhReviews([], [node(1, 100, 101)], 'robby');
    expect(capped.truncated).toBe(true);
    expect(formatGhPrComments(7, [], capped, 20)).toContain(
      'review threads truncated (first 100 threads / 100 comments per thread read)'
    );
    expect(summarizeGhReviews([], [node(1, 1, 1)], 'robby', 150).truncated).toBe(true);
    const full = summarizeGhReviews([], [node(1, 1, 1)], 'robby', 1);
    expect(full.truncated).toBe(false);
    expect(formatGhPrComments(7, [], full, 20)).not.toContain('truncated');
  });
});
