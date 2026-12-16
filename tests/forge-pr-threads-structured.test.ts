// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// forge_pr_threads format=structured and filters (#129) on GitHub and GitLab,
// plus the byte-identical regression of the default text output.

import { beforeEach, describe, expect, it, mock } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const runGhMock = mock();
mock.module('../src/lib/gh-utils', () => ({
  ...require('../src/lib/gh-utils'),
  runGh: runGhMock,
}));

import { forgePrThreadsTool } from '../src/tools/forge-pr-threads';
import { ghReviewThreads } from '../src/lib/gh-reviews';
import { gitlabReviewThreads } from '../src/lib/gitlab-discussions';
import { deriveSeverity, parseIsoInstant, parseThreadFilter, pathMatches } from '../src/lib/review-threads';
import { ALL_DISCUSSIONS, INLINE_OPEN } from './fixtures/gitlab-mr-discussions';
import { GH_PR, ghPayload } from './fixtures/gh-review-threads';

const GH = { pr: 7, repo: 'o/r', backend: 'github' as const };
const ghCtx = { directory: '/tmp' } as never;

/** Output of forge_pr_threads before #129 (generated from a62f022 with the same fixtures). */
const BASELINE = {
  ghDefault: "GH PR #7 — 2 open review thread(s) (1 resolved hidden; include_resolved=true to show)\n  PRRT_new [open] src/Service/Builder.php:362 @linus (2 comment(s); reply target 601 (first); all ids 601, 602)\n    2026-12-14 @linus (601):\n      **Important**: visitors on public account pages are sent to the login page.\n\n      Keep public routes.\n    2026-12-15 @robby (602):\n      Agreed, fixing.\n  PRRT_mid [open, outdated] src/Controller/X.php:10 @linus (1 comment(s); reply target 701 (first))\n    2026-12-10 @linus (701):\n      Why?",
  ghAll: "GH PR #7 — 3 review thread(s)\n  PRRT_old [resolved, outdated, collapsed] src/Old.php @linus (1 comment(s); reply target 501 (first))\n    2026-12-01 @linus (501):\n      **Nit**: rename this\n  PRRT_new [open] src/Service/Builder.php:362 @linus (2 comment(s); reply target 601 (first); all ids 601, 602)\n    2026-12-14 @linus (601):\n      **Important**: visitors on public account pages are sent to the login page.\n\n      Keep public routes.\n    2026-12-15 @robby (602):\n      Agreed, fixing.\n  PRRT_mid [open, outdated] src/Controller/X.php:10 @linus (1 comment(s); reply target 701 (first))\n    2026-12-10 @linus (701):\n      Why?",
  glDefault: "GITLAB MR !5 — 2 open review thread(s) (1 resolved hidden; include_resolved=true to show)\n  6a9c1750b37d513a43987b574953fceb50b03ce7 [open] src/Service/Foo.php:42 @reviewer (2 comment(s); reply target 6a9c1750b37d513a43987b574953fceb50b03ce7)\n    2026-12-15 @reviewer (1126):\n      This query runs inside the loop.\n      Please hoist it.\n    2026-12-15 @dev (1127):\n      Will do.\n  c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00 [open] src/a.ts:3 @review_bot (bot) (1 comment(s); reply target c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00)\n    2026-12-15 @review_bot (1131):\n      Consider a constant here.",
  glAll: "GITLAB MR !5 — 3 review thread(s)\n  b1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0 [resolved] README.md:7 @reviewer (1 comment(s); reply target b1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0)\n    2026-12-15 @reviewer (1130):\n      Typo in the comment.\n  6a9c1750b37d513a43987b574953fceb50b03ce7 [open] src/Service/Foo.php:42 @reviewer (2 comment(s); reply target 6a9c1750b37d513a43987b574953fceb50b03ce7)\n    2026-12-15 @reviewer (1126):\n      This query runs inside the loop.\n      Please hoist it.\n    2026-12-15 @dev (1127):\n      Will do.\n  c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00 [open] src/a.ts:3 @review_bot (bot) (1 comment(s); reply target c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00)\n    2026-12-15 @review_bot (1131):\n      Consider a constant here.",
};

function gitlabCtx(): any {
  const repo = mkdtempSync(join(tmpdir(), 'gl-threads-repo-'));
  Bun.spawnSync(['git', 'init', '-q'], { cwd: repo });
  Bun.spawnSync(['git', 'remote', 'add', 'origin', 'git@gitlab.example.test:grp/proj.git'], { cwd: repo });
  const xdg = mkdtempSync(join(tmpdir(), 'gl-threads-xdg-'));
  mkdirSync(join(xdg, 'four-git'));
  writeFileSync(
    join(xdg, 'four-git', 'secrets.env'),
    'GITLAB_HOST_TEST=gitlab.example.test\nGITLAB_TOKEN_TEST=test-token\n',
    { mode: 0o600 }
  );
  process.env.XDG_CONFIG_HOME = xdg;
  return { directory: repo, worktree: repo, sessionID: 't', messageID: 't', agent: 't' };
}

/** Discussions answer `/discussions`, the MR itself answers with `mr`. */
function stubGitlab(discussions: unknown, mr: unknown = { diff_refs: { head_sha: 'bbb' } }): string[] {
  const urls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    urls.push(String(url));
    return Response.json(String(url).includes('/discussions') ? discussions : mr);
  }) as unknown as typeof fetch;
  return urls;
}

const note = (id: number, author: string, at: string, body: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: 'DiffNote',
  body,
  author: { username: author },
  created_at: at,
  system: false,
  resolvable: true,
  resolved: false,
  ...extra,
});
const pos = (path: string, line: number, head: string) => ({
  position: { new_path: path, old_path: path, new_line: line, old_line: null, head_sha: head },
});

/** MR with an old resolved thread, a new open one with a reply, an older open one and a general note. */
const REVIEW_MR = [
  {
    id: 'd-old',
    individual_note: false,
    notes: [note(1, 'linus.jolmes', '2026-12-02T09:00:00Z', '**Nit**: typo', { ...pos('src/A.php', 5, 'old1'), resolved: true })],
  },
  {
    id: 'd-new',
    individual_note: false,
    notes: [
      note(2, 'linus.jolmes', '2026-12-14T10:00:00Z', '**Important**: guests can lose access to their order.\n\nUse the deep link code.', pos('src/B.php', 187, 'head9')),
      note(3, 'robby', '2026-12-15T08:00:00Z', 'Denke mal dass das einfach die falsche Variable ist.\nFix folgt.', pos('src/B.php', 187, 'head9')),
    ],
  },
  {
    id: 'd-stale',
    individual_note: false,
    notes: [note(4, 'linus.jolmes', '2026-12-10T10:00:00Z', 'Why?', pos('src/C.php', 9, 'old1'))],
  },
  {
    id: 'd-general',
    individual_note: true,
    notes: [{ ...note(5, 'linus.jolmes', '2026-12-14T11:00:00Z', 'Overall two findings.'), type: null, resolvable: false }],
  },
];

beforeEach(() => {
  runGhMock.mockReset();
  runGhMock.mockImplementation(async () => ghPayload());
});

describe('default text output is unchanged (regression)', () => {
  it('GitHub, without and with include_resolved', async () => {
    expect(await forgePrThreadsTool.execute({ ...GH }, ghCtx)).toBe(BASELINE.ghDefault);
    expect(await forgePrThreadsTool.execute({ ...GH, include_resolved: true }, ghCtx)).toBe(BASELINE.ghAll);
    expect(await forgePrThreadsTool.execute({ ...GH, format: 'text' }, ghCtx)).toBe(BASELINE.ghDefault);
    expect(await forgePrThreadsTool.execute({ ...GH, state: 'all' }, ghCtx)).toBe(BASELINE.ghAll);
  });

  it('GitLab, without and with include_resolved, and no extra MR request', async () => {
    const ctx = gitlabCtx();
    const urls = stubGitlab(ALL_DISCUSSIONS);
    expect(await forgePrThreadsTool.execute({ pr: 5 }, ctx)).toBe(BASELINE.glDefault);
    expect(await forgePrThreadsTool.execute({ pr: 5, include_resolved: true }, ctx)).toBe(BASELINE.glAll);
    expect(urls.every((u) => u.includes('/discussions'))).toBe(true);
  });
});

describe('format=structured', () => {
  it('AC: GitLab state=open since=2026-12-14 lists only the new open thread, every note in full', async () => {
    const ctx = gitlabCtx();
    stubGitlab(REVIEW_MR, { diff_refs: { head_sha: 'head9' } });
    const out = await forgePrThreadsTool.execute({ pr: 1069, format: 'structured', state: 'open', since: '2026-12-14' }, ctx);
    expect(out).toBe(
      [
        'REVIEW THREADS — GITLAB MR !1069',
        '  total     4 (2 open, 1 resolved, 1 general)',
        '  shown     1',
        '  filter    state=open since=2026-12-14',
        '  truncated no',
        '',
        'thread    d-new',
        'state     open',
        'outdated  no',
        'path      src/B.php',
        'line      187',
        'commit    head9',
        'severity  Important',
        'reply_to  d-new',
        'comments  2',
        'comment   2 @linus.jolmes 2026-12-14T10:00:00Z',
        '  **Important**: guests can lose access to their order.',
        '',
        '  Use the deep link code.',
        'comment   3 @robby 2026-12-15T08:00:00Z',
        '  Denke mal dass das einfach die falsche Variable ist.',
        '  Fix folgt.',
      ].join('\n')
    );
  });

  it('AC: GitHub state=open since=2026-12-14 lists only the new open thread', async () => {
    const out = await forgePrThreadsTool.execute({ ...GH, format: 'structured', state: 'open', since: '2026-12-14' }, ghCtx);
    expect(out).toContain('  total     5 (2 open, 1 resolved, 2 general)');
    expect(out).toContain('  shown     1');
    expect(out).toContain('thread    PRRT_new');
    expect(out).toContain('reply_to  601');
    expect(out).toContain('comment   602 @robby 2026-12-15T08:00:00Z\n  Agreed, fixing.');
    expect(out).toContain('  **Important**: visitors on public account pages are sent to the login page.\n\n  Keep public routes.');
    expect(out).not.toContain('PRRT_old');
    expect(out).not.toContain('PRRT_mid');
  });

  it('AC: outdated and commit from the GitHub fixture', () => {
    const { threads } = ghReviewThreads(GH_PR);
    const byId = Object.fromEntries(threads.map((t) => [t.id, t]));
    expect(byId['PRRT_old']).toMatchObject({ state: 'resolved', outdated: true, commit: 'aaa111', severity: 'Nit', line: null });
    expect(byId['PRRT_new']).toMatchObject({ state: 'open', outdated: false, commit: 'bbb222', severity: 'Important', line: 362 });
    expect(byId['PRRT_mid']).toMatchObject({ state: 'open', outdated: true, commit: 'ccc333' });
  });

  it('AC: outdated and commit from the GitLab fixture (head_sha against the MR head)', () => {
    const byId = Object.fromEntries(gitlabReviewThreads(REVIEW_MR, 'head9').map((t) => [t.id, t]));
    expect(byId['d-new']).toMatchObject({ outdated: false, commit: 'head9' });
    expect(byId['d-stale']).toMatchObject({ outdated: true, commit: 'old1', state: 'open' });
    expect(byId['d-general']).toMatchObject({ state: 'comment', path: null, commit: null, outdated: false });
    expect(gitlabReviewThreads(REVIEW_MR, null).find((t) => t.id === 'd-new')!.outdated).toBeNull();
    const [open] = gitlabReviewThreads([INLINE_OPEN], 'bbb');
    expect(open).toMatchObject({ outdated: false, commit: 'bbb', path: 'src/Service/Foo.php', line: 42 });
  });

  it('GitLab: an unreadable MR head prints outdated unknown', async () => {
    const ctx = gitlabCtx();
    stubGitlab(REVIEW_MR, {});
    const out = await forgePrThreadsTool.execute({ pr: 1069, format: 'structured', path: 'src/B.php' }, ctx);
    expect(out).toContain('outdated  unknown');
  });

  it('general comments appear with state=all as path-less threads, never with open', async () => {
    const all = await forgePrThreadsTool.execute({ ...GH, format: 'structured', state: 'all' }, ghCtx);
    expect(all).toContain('thread    comment:801\nstate     comment\noutdated  no\npath      -');
    expect(all).toContain('thread    review:902');
    expect(all).not.toContain('review:901');
    expect(all).toContain('reply_to  -');
    const open = await forgePrThreadsTool.execute({ ...GH, format: 'structured' }, ghCtx);
    expect(open).not.toContain('state     comment');
  });

  it('marks GitHub count caps in the header', async () => {
    runGhMock.mockImplementation(async () =>
      JSON.stringify({ data: { repository: { pullRequest: { ...GH_PR, reviewThreads: { ...GH_PR.reviewThreads, totalCount: 150 } } } } })
    );
    const out = await forgePrThreadsTool.execute({ ...GH, format: 'structured' }, ghCtx);
    expect(out).toContain('  truncated threads: first 3 of 150');
  });
});

describe('filters', () => {
  it('author and path prefix, in text mode with a filter note', async () => {
    const out = await forgePrThreadsTool.execute({ ...GH, author: '@Robby', path: 'src/Service/' }, ghCtx);
    expect(out.split('\n')[0]).toBe('GH PR #7 — 1 review thread(s) · filter state=open author=robby path=src/Service/');
    expect(out).toContain('PRRT_new');
    expect(out).not.toContain('PRRT_mid');
  });

  it('state=resolved lists resolved threads only', async () => {
    const out = await forgePrThreadsTool.execute({ ...GH, state: 'resolved' }, ghCtx);
    expect(out.split('\n')[0]).toBe('GH PR #7 — 1 review thread(s) · filter state=resolved');
    expect(out).toContain('PRRT_old [resolved');
  });

  it('GitLab text with since', async () => {
    const ctx = gitlabCtx();
    stubGitlab(REVIEW_MR);
    const out = await forgePrThreadsTool.execute({ pr: 1069, since: '2026-12-14' }, ctx);
    expect(out.split('\n')[0]).toBe('GITLAB MR !1069 — 1 review thread(s) · filter state=open since=2026-12-14');
    expect(out).toContain('d-new [open] src/B.php:187');
  });

  it('state wins over include_resolved; bad input is an error before any request', async () => {
    expect(parseThreadFilter({ include_resolved: true, state: 'open' })).toMatchObject({ ok: true, filter: { state: 'open' } });
    expect(parseThreadFilter({ include_resolved: true })).toMatchObject({ ok: true, filter: { state: 'all' } });
    expect(await forgePrThreadsTool.execute({ ...GH, since: 'yesterday' }, ghCtx)).toBe(
      'Error reading review threads: since is not an ISO 8601 date (YYYY-MM-DD or YYYY-MM-DDThh:mm[:ss][Z|±hh:mm]): yesterday'
    );
    expect(runGhMock).not.toHaveBeenCalled();
  });
});

describe('deriveSeverity', () => {
  it('reads a label at the start of the title only', () => {
    expect(deriveSeverity('**Important**: x')).toBe('Important');
    expect(deriveSeverity('[Nit] spacing')).toBe('Nit');
    expect(deriveSeverity('> **nit:** x')).toBe('Nit');
    expect(deriveSeverity('🔴 Blocker - x')).toBe('Blocker');
    expect(deriveSeverity('Severity: Major\nmore')).toBe('Major');
    expect(deriveSeverity('### Medium — flash')).toBe('Medium');
    expect(deriveSeverity('Important to note that')).toBe('');
    expect(deriveSeverity('This is important')).toBe('');
    expect(deriveSeverity('')).toBe('');
  });
});

describe('#132 review follow-ups', () => {
  it('since is strict ISO: invalid values fail before any request', async () => {
    for (const bad of ['12/14/2026', '2026-02-30', '2026-13-01', '2026-12-14T25:00', '2026-12-14T10:00+24:00', '14.12.2026', '2026-12-14 garbage']) {
      expect(parseIsoInstant(bad)).toBeNull();
      const out = await forgePrThreadsTool.execute({ ...GH, since: bad }, ghCtx);
      expect(out).toStartWith('Error reading review threads: since is not an ISO 8601 date');
    }
    expect(runGhMock).not.toHaveBeenCalled();
  });

  it('since does not depend on the time zone: date = UTC midnight, timestamp without offset = UTC', () => {
    expect(parseIsoInstant('2026-12-14')).toBe(Date.UTC(2026, 11, 14));
    expect(parseIsoInstant('2026-12-14T10:30')).toBe(Date.UTC(2026, 11, 14, 10, 30));
    expect(parseIsoInstant('2026-12-14T10:30:15.250Z')).toBe(Date.UTC(2026, 11, 14, 10, 30, 15, 250));
    expect(parseIsoInstant('2026-12-14T10:30:00+01:00')).toBe(Date.UTC(2026, 11, 14, 9, 30));
    expect(parseIsoInstant('2026-12-14T10:30:00-0530')).toBe(Date.UTC(2026, 11, 14, 16, 0));
    expect(parseIsoInstant('2024-02-29')).toBe(Date.UTC(2024, 1, 29));
    expect(parseIsoInstant('2026-02-29')).toBeNull();
    const tz = process.env.TZ;
    try {
      process.env.TZ = 'America/Los_Angeles';
      expect(parseIsoInstant('2026-12-14T10:30')).toBe(Date.UTC(2026, 11, 14, 10, 30));
    } finally {
      process.env.TZ = tz;
    }
  });

  it('path matches exactly or below a directory, never a sibling name', async () => {
    expect(pathMatches('src/foo/x.ts', 'src/foo')).toBe(true);
    expect(pathMatches('src/foo/x.ts', 'src/foo/')).toBe(true);
    expect(pathMatches('src/foo', 'src/foo')).toBe(true);
    expect(pathMatches('src/foobar.ts', 'src/foo')).toBe(false);
    const out = await forgePrThreadsTool.execute({ ...GH, path: 'src/Serv' }, ghCtx);
    expect(out.split('\n')[0]).toBe('GH PR #7 — 0 review thread(s) · filter state=open path=src/Serv');
  });

  it('GitLab general comments print reply_to -, resolvable threads their discussion id', async () => {
    const ctx = gitlabCtx();
    stubGitlab(REVIEW_MR, { diff_refs: { head_sha: 'head9' } });
    const out = await forgePrThreadsTool.execute({ pr: 1069, format: 'structured', state: 'all' }, ctx);
    expect(out).toContain('thread    d-general\nstate     comment\noutdated  no\npath      -\nline      -\ncommit    -\nseverity  -\nreply_to  -');
    expect(out).toContain('reply_to  d-new');
    expect(gitlabReviewThreads(REVIEW_MR, 'head9').find((t) => t.id === 'd-general')!.replyTarget).toBeNull();
  });

  it('GitLab: a failed MR request or an empty head sha leaves outdated unknown', async () => {
    const ctx = gitlabCtx();
    globalThis.fetch = (async (url: string) =>
      String(url).includes('/discussions')
        ? Response.json(REVIEW_MR)
        : Response.json({ message: '404 Not found' }, { status: 404 })) as unknown as typeof fetch;
    const failed = await forgePrThreadsTool.execute({ pr: 1069, format: 'structured', path: 'src/B.php' }, ctx);
    expect(failed).toContain('thread    d-new');
    expect(failed).toContain('outdated  unknown');

    stubGitlab(REVIEW_MR, { diff_refs: { head_sha: '' }, sha: '' });
    const empty = await forgePrThreadsTool.execute({ pr: 1069, format: 'structured', path: 'src/B.php' }, ctx);
    expect(empty).toContain('outdated  unknown');

    stubGitlab(REVIEW_MR, { diff_refs: { head_sha: '' }, sha: 'head9' });
    const fallback = await forgePrThreadsTool.execute({ pr: 1069, format: 'structured', path: 'src/B.php' }, ctx);
    expect(fallback).toContain('outdated  no');
  });
});

describe('#132 count caps', () => {
  const capped = (patch: Record<string, unknown>) =>
    runGhMock.mockImplementation(async () => JSON.stringify({ data: { repository: { pullRequest: { ...GH_PR, ...patch } } } }));

  it('GitHub: a thread with more comments than read is marked per thread and in the header', async () => {
    const [, newThread, ...rest] = GH_PR.reviewThreads.nodes;
    capped({
      reviewThreads: {
        totalCount: 3,
        nodes: [GH_PR.reviewThreads.nodes[0], { ...newThread, comments: { ...newThread!.comments, totalCount: 130 } }, ...rest],
      },
    });
    const out = await forgePrThreadsTool.execute({ ...GH, format: 'structured' }, ghCtx);
    expect(out).toContain('  truncated thread PRRT_new: first 2 of 130 comments');
    expect(out).toContain('thread    PRRT_new');
    expect(out).toContain('comments  2 of 130 (truncated)');
    const text = await forgePrThreadsTool.execute({ ...GH }, ghCtx);
    expect(text).toContain('    [comments truncated: first 2 of 130 read]');
  });

  it('GitHub: conversation comments and reviews above 100 are marked', async () => {
    capped({ comments: { ...GH_PR.comments, totalCount: 140 }, reviews: { ...GH_PR.reviews, totalCount: 120 } });
    const out = await forgePrThreadsTool.execute({ ...GH, format: 'structured', state: 'all' }, ghCtx);
    expect(out).toContain('  truncated reviews: first 2 of 120; comments: first 1 of 140');
  });

  it('GitLab: a discussion list cut at 10 pages is marked in structured mode', async () => {
    const ctx = gitlabCtx();
    const page = Array.from({ length: 100 }, (_, i) => ({ ...REVIEW_MR[1], id: `d${i}` }));
    const urls = stubGitlab(page, { diff_refs: { head_sha: 'head9' } });
    const out = await forgePrThreadsTool.execute({ pr: 1069, format: 'structured', since: '2027-01-01' }, ctx);
    expect(urls.filter((u) => u.includes('/discussions'))).toHaveLength(10);
    expect(out).toContain('  total     1000 (1000 open, 0 resolved, 0 general)');
    expect(out).toContain('  truncated discussions: first 10 pages of 100');
  });

  it('GitHub text under a filter: the cap counts threads read, not threads shown', async () => {
    const filtered = await forgePrThreadsTool.execute({ ...GH, author: 'robby' }, ghCtx);
    expect(filtered).not.toContain('truncated');
    capped({ reviewThreads: { ...GH_PR.reviewThreads, totalCount: 150 } });
    const cut = await forgePrThreadsTool.execute({ ...GH, author: 'robby' }, ghCtx);
    expect(cut.split('\n')[0]).toBe(
      'GH PR #7 — 1 review thread(s) (thread list truncated: first 3 of 150 read) · filter state=open author=robby'
    );
  });
});
