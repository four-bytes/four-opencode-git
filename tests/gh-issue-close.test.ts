// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { beforeEach, describe, expect, it, mock } from 'bun:test';

// Mock runGh so closeGhIssue's full call sequence can be driven without gh.
// gh-issue-close.ts imports runGh from gh-utils, so one module mock covers it.
const runGhMock = mock();

mock.module('../src/lib/gh-utils', () => ({
  ...require('../src/lib/gh-utils'),
  runGh: runGhMock,
}));

import {
  closeGhIssue,
  interpretIssueView,
  parseClosedByPrRefs,
} from '../src/tools/gh-issue-close';

const REPO = 'acme/widgets';
const ISSUE = 95;

const view = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ number: ISSUE, title: 'Close tool is broken', state: 'OPEN', ...over });

const graphql = (nodes: Array<{ number: number; url: string }>) =>
  JSON.stringify({
    data: { repository: { issue: { closedByPullRequestsReferences: { nodes } } } },
  });

const REF = { number: 94, url: `https://github.com/${REPO}/pull/94` };

// ────────────────────────────────────────────────────────────────
// interpretIssueView — fixtures
// ────────────────────────────────────────────────────────────────

describe('interpretIssueView', () => {
  it('reports an already-closed issue with its PR references', () => {
    const result = interpretIssueView(view({ state: 'CLOSED' }), [REF]);

    expect(result.ok).toBe(true);
    expect(result.alreadyClosed).toBe(true);
    expect(result.state).toBe('CLOSED');
    expect(result.refs).toEqual([REF]);
  });

  it('reports an open issue as the close path', () => {
    const result = interpretIssueView(view({ state: 'OPEN' }));

    expect(result.ok).toBe(true);
    expect(result.alreadyClosed).toBe(false);
    expect(result.state).toBe('OPEN');
    expect(result.refs).toEqual([]);
  });

  it('handles a closed issue with no PR references', () => {
    const result = interpretIssueView(view({ state: 'CLOSED' }));

    expect(result.ok).toBe(true);
    expect(result.alreadyClosed).toBe(true);
    expect(result.refs).toEqual([]);
  });

  it('does not crash on unparseable gh output (an error message instead of JSON)', () => {
    const result = interpretIssueView('not JSON — gh printed a warning to stdout');

    expect(result.ok).toBe(false);
    expect(result.alreadyClosed).toBe(false);
    expect(result.error).toContain('unparseable gh issue view output');
  });

  it('treats a missing state as not closed', () => {
    const result = interpretIssueView(JSON.stringify({ number: ISSUE, title: 'x' }));

    expect(result.ok).toBe(true);
    expect(result.alreadyClosed).toBe(false);
    expect(result.state).toBe('');
  });
});

// ────────────────────────────────────────────────────────────────
// parseClosedByPrRefs
// ────────────────────────────────────────────────────────────────

describe('parseClosedByPrRefs', () => {
  it('extracts nodes', () => {
    expect(parseClosedByPrRefs(graphql([REF]))).toEqual([REF]);
  });

  it('returns null when the response is unusable so the caller can degrade', () => {
    expect(parseClosedByPrRefs('non-JSON garbage')).toBeNull();
    expect(parseClosedByPrRefs(JSON.stringify({ data: { repository: null } }))).toBeNull();
  });

  it('returns an empty array for a valid answer with no nodes', () => {
    expect(parseClosedByPrRefs(graphql([]))).toEqual([]);
  });
});

// ────────────────────────────────────────────────────────────────
// closeGhIssue — call sequence
// ────────────────────────────────────────────────────────────────

/**
 * Script the gh calls of one close: view → graphql refs → close → verify view
 * (+ optional comment). Records the order so tests can assert what happened.
 */
function scriptRunGh(opts: {
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  refs?: Array<{ number: number; url: string }> | 'fail';
  closeFails?: boolean;
  verifyFails?: boolean;
  commentFails?: boolean;
}): string[] {
  const calls: string[] = [];
  let viewCount = 0;

  runGhMock.mockImplementation(async (args: string[]) => {
    calls.push(args.join(' '));

    if (args[0] === 'issue' && args[1] === 'view') {
      viewCount += 1;
      if (viewCount === 1) return view(opts.before);
      if (opts.verifyFails) throw new Error('gh: network unreachable');
      return view(opts.after ?? { state: 'CLOSED' });
    }

    if (args[0] === 'api' && args[1] === 'graphql') {
      if (opts.refs === 'fail') throw new Error('gh: GraphQL error');
      return graphql(opts.refs ?? []);
    }

    if (args[0] === 'issue' && args[1] === 'close') {
      if (opts.closeFails) throw new Error('gh: close failed');
      return '';
    }

    if (args[0] === 'issue' && args[1] === 'comment') {
      if (opts.commentFails) throw new Error('gh: comment failed');
      return '';
    }

    throw new Error(`unexpected gh call: ${args.join(' ')}`);
  });

  return calls;
}

beforeEach(() => {
  runGhMock.mockReset();
});

describe('closeGhIssue', () => {
  it('requests only fields that exist on gh 2.45 and closes an open issue', async () => {
    const calls = scriptRunGh({ refs: [] });

    const output = await closeGhIssue(REPO, ISSUE, undefined, undefined, '/tmp');

    expect(calls[0]).toBe(
      `issue view ${ISSUE} --repo ${REPO} --json number,title,state`
    );
    expect(calls[0]).not.toContain('closedByPullRequestsReferences');
    expect(output).toContain('✓ Issue #95');
    expect(output).toContain('closed as "completed"');
  });

  it('verifies the state after the close and claims nothing when it is still open', async () => {
    const calls = scriptRunGh({ refs: [], after: { state: 'OPEN' } });

    const output = await closeGhIssue(REPO, ISSUE, undefined, undefined, '/tmp');

    // second view == verify
    expect(calls.filter((c) => c.startsWith('issue view'))).toHaveLength(2);
    expect(output).not.toContain('✓ Issue #');
    expect(output).toContain('✗ Issue #95 is still OPEN');
  });

  it('reports an unconfirmed close when the verification view fails, without a success line', async () => {
    const calls = scriptRunGh({ refs: [], verifyFails: true });

    const output = await closeGhIssue(REPO, ISSUE, undefined, 'should not post', '/tmp');

    // first view ok, second view (the verify) throws
    expect(calls.filter((c) => c.startsWith('issue view'))).toHaveLength(2);
    expect(output).toContain('Could not verify');
    expect(output).not.toContain('✓');
    expect(output).not.toContain('closed as "completed"');
    expect(calls.some((c) => c.startsWith('issue comment'))).toBe(false);
    expect(output).toContain('Comment skipped');
  });

  it('posts the comment only after a confirmed close', async () => {
    const calls = scriptRunGh({ refs: [] });

    const output = await closeGhIssue(REPO, ISSUE, 'not planned', 'done here', '/tmp');

    const closeAt = calls.findIndex((c) => c.startsWith('issue close'));
    const commentAt = calls.findIndex((c) => c.startsWith('issue comment'));
    const verifyAt = calls.findIndex(
      (c, i) => c.startsWith('issue view') && i > closeAt
    );

    expect(closeAt).toBeGreaterThan(-1);
    expect(verifyAt).toBeGreaterThan(closeAt);
    expect(commentAt).toBeGreaterThan(verifyAt);
    expect(output).toContain('closed as "not planned"');
    expect(output).toContain('✓ Comment posted on #95');
  });

  it('does not close again or comment on an already-closed issue', async () => {
    const calls = scriptRunGh({ refs: [REF], before: { state: 'CLOSED' } });

    const output = await closeGhIssue(REPO, ISSUE, undefined, 'should not post', '/tmp');

    expect(calls.some((c) => c.startsWith('issue close'))).toBe(false);
    expect(calls.some((c) => c.startsWith('issue comment'))).toBe(false);
    expect(output).toContain('is already closed. Nothing to do.');
    expect(output).toContain(`PR #94`);
  });

  it('still closes when the zombie lookup fails, saying detection is unavailable', async () => {
    const calls = scriptRunGh({ refs: 'fail' });

    const output = await closeGhIssue(REPO, ISSUE, undefined, undefined, '/tmp');

    expect(calls.some((c) => c.startsWith('issue close'))).toBe(true);
    expect(output).toContain('Zombie detection unavailable');
    expect(output).toContain('✓ Issue #95');
  });

  it('reports a failed close without posting the comment', async () => {
    const calls = scriptRunGh({ refs: [], closeFails: true });

    const output = await closeGhIssue(REPO, ISSUE, undefined, 'nope', '/tmp');

    expect(calls.some((c) => c.startsWith('issue comment'))).toBe(false);
    expect(output).toContain('✗ Failed to close issue');
  });

  it('flags an already-closed zombie issue instead of closing it', async () => {
    scriptRunGh({ refs: [REF], before: { state: 'closed' } });

    const output = await closeGhIssue(REPO, ISSUE, undefined, undefined, '/tmp');

    expect(output).toContain('is already closed. Nothing to do.');
  });
});
