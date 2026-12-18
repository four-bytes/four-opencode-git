// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// #158: GitLab award emoji in forge_reaction_list and forge_pr_wait_review
// against a fake GitLab (throwaway repo + secrets.env + stubbed fetch).
import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forgePrWaitReviewTool } from '../src/tools/forge-pr-wait-review';
import { forgeReactionListTool } from '../src/tools/forge-reaction-list';
import { gitlabApiPaged } from '../src/lib/gitlab-utils';
import { evaluatePrAgentWait, securityConcernsFromBody, selectPrAgentStatusReaction } from '../src/lib/pr-agent-review';
const REMOTE = 'git@gitlab.example.test:grp/proj.git';
const BASE = 'https://gitlab.example.test/api/v4/projects/grp%2Fproj';
const MR = `${BASE}/merge_requests/5`;
const HEAD = 'abcdef1234567890';
const MARKER = '<!-- pr-agent:review:full -->';
let previousXdg: string | undefined;
let previousGitUtils: Record<string, unknown>;
const tempDirs: string[] = [];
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
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
interface Answer { status?: number; json?: unknown }
function setup(): { ctx: any } {
  const repo = mkdtempSync(join(tmpdir(), 'gl-wait-repo-'));
  tempDirs.push(repo);
  Bun.spawnSync(['git', 'init', '-q'], { cwd: repo });
  Bun.spawnSync(['git', 'remote', 'add', 'origin', REMOTE], { cwd: repo });
  const xdg = mkdtempSync(join(tmpdir(), 'gl-wait-xdg-'));
  tempDirs.push(xdg);
  mkdirSync(join(xdg, 'four-git'));
  writeFileSync(
    join(xdg, 'four-git', 'secrets.env'),
    'GITLAB_HOST_TEST=gitlab.example.test\nGITLAB_TOKEN_TEST=test-token\n',
    { mode: 0o600 }
  );
  process.env.XDG_CONFIG_HOME = xdg;
  return { ctx: { directory: repo, worktree: repo, sessionID: 't', messageID: 't', agent: 't' } };
}
function stubFetch(respond: (url: string, method: string) => Answer | undefined): string[] {
  const calls: string[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push(String(url));
    const answer = respond(String(url), method) ?? { status: 404, json: { message: 'not found' } };
    return Response.json(answer.json ?? null, { status: answer.status ?? 200 });
  }) as unknown as typeof fetch;
  return calls;
}
function pageOf(url: string): number {
  const match = url.match(/[?&]page=(\d+)/);
  return match ? Number(match[1]) : 1;
}
function reviewBody(
  headSha: string,
  opts: { active?: number; resolved?: number; concern?: boolean } = {}
): string {
  const findings = [
    ...Array.from({ length: opts.active ?? 0 }, () => ({ state: 'ACTIVE' })),
    ...Array.from({ length: opts.resolved ?? 0 }, () => ({ state: 'RESOLVED' })),
  ];
  const state = { last_run: { head_sha: headSha }, complete: true, findings };
  const security = opts.concern
    ? '## Security concerns\nSECRET-REVIEW-TEXT'
    : 'No security concerns identified';
  return `${MARKER}\n${security}\n<!-- pr-agent-review-state:v1 ${JSON.stringify(state)} -->`;
}
function note(body: string, createdAt = '2026-01-01T00:00:00Z', author = 'pr-agent-bot') {
  return { body, created_at: createdAt, author: { username: author } };
}
function emoji(name: string, user = 'pr-agent-bot', createdAt = '2026-01-01T00:00:00Z') {
  return { name, user: { username: user }, created_at: createdAt };
}
function routes(opts: {
  mr?: any;
  awards?: (page: number, call: number) => unknown[] | Answer;
  notes?: (page: number, call: number) => unknown[] | Answer;
  issueAwards?: (page: number) => unknown[] | Answer;
}) {
  let awardCalls = 0;
  let noteCalls = 0;
  const asAnswer = (value: unknown[] | Answer): Answer =>
    Array.isArray(value) ? { json: value } : value;
  return (url: string, method: string): Answer | undefined => {
    const path = url.split('?')[0]!;
    const page = pageOf(url);
    if (method === 'GET' && path === MR) return { json: opts.mr ?? { iid: 5, sha: HEAD } };
    if (method === 'GET' && path === `${MR}/award_emoji`) {
      return asAnswer(opts.awards ? opts.awards(page, ++awardCalls) : []);
    }
    if (method === 'GET' && path === `${MR}/notes`) {
      return asAnswer(opts.notes ? opts.notes(page, ++noteCalls) : []);
    }
    if (method === 'GET' && path === `${BASE}/issues/12/award_emoji`) {
      return asAnswer(opts.issueAwards ? opts.issueAwards(page) : []);
    }
    if (method === 'GET' && path === `${BASE}/merge_requests/12/award_emoji`) {
      return { status: 404, json: { message: 'not found' } };
    }
    return undefined;
  };
}
describe('pr-agent pure helpers', () => {
  it('parses security concerns and selects the newest reaction for a bot user', () => {
    expect(securityConcernsFromBody('No security concerns identified')).toBe('no');
    expect(securityConcernsFromBody('## Security concerns\nx')).toBe('yes');
    expect(securityConcernsFromBody('nothing')).toBe('no');
    expect(securityConcernsFromBody(undefined)).toBe('unknown');
    expect(securityConcernsFromBody(null)).toBe('unknown');
    expect(securityConcernsFromBody('')).toBe('unknown');
    expect(securityConcernsFromBody(42)).toBe('unknown');
    const constructorEmoji = selectPrAgentStatusReaction(
      [{ name: 'constructor', user: { username: 'bot' } }],
      'bot'
    );
    expect(constructorEmoji).toBeNull();
    const picked = selectPrAgentStatusReaction(
      [
        emoji('eyes', 'other', '2026-01-01T00:03:00Z'),
        emoji('eyes', 'bot', '2026-01-01T00:01:00Z'),
        emoji('warning', 'bot', '2026-01-01T00:02:00Z'),
      ],
      'BOT'
    );
    expect(picked?.status).toBe('findings');
    const evaluated = evaluatePrAgentWait(
      HEAD,
      [emoji('heavy_minus_sign')],
      [note('stale', '2026-01-01T00:00:00Z')]
    );
    expect(evaluated.done).toBe(true);
    expect(evaluated.status).toBe('skipped');
  });
});
describe('forge_pr_wait_review on GitLab', () => {
  it('waits while eyes + Preparing review..., then finishes clean with matching head', async () => {
    const { ctx } = setup();
    const awards = [
      emoji('eyes'),
      emoji('white_check_mark', 'pr-agent-bot', '2026-01-01T00:02:00Z'),
    ];
    const notes = [
      { body: 'Preparing review...', created_at: '2026-01-01T00:00:00Z' },
      note(reviewBody(HEAD, { resolved: 1 })),
    ];
    const calls = stubFetch(
      routes({
        awards: (_page, call) => [awards[Math.min(call - 1, awards.length - 1)]!],
        notes: (_page, call) => [notes[Math.min(call - 1, notes.length - 1)]!],
      })
    );
    const out = await forgePrWaitReviewTool.execute({ pr: 5, interval_s: 1, timeout_s: 3 }, ctx);
    expect(out).toContain('— done after');
    expect(out).toContain('status=clean');
    expect(out).toContain('head=abcdef1');
    expect(out).toContain('active=0');
    expect(out).toContain('resolved=1');
    expect(out).toContain('security concerns=no');
    expect(out).not.toContain('No security concerns identified');
    expect(out).not.toContain('\n');
    expect(calls.filter((url) => url.includes('/award_emoji')).length).toBe(2);
  });
  it('keeps polling on a stale review state head sha until it matches', async () => {
    const { ctx } = setup();
    const notes = [
      note(reviewBody('stale0000000000')),
      note(reviewBody(HEAD, { active: 1, concern: true }), '2026-01-01T00:01:00Z'),
    ];
    const calls = stubFetch(
      routes({
        awards: () => [emoji('warning')],
        notes: (_page, call) => [notes[Math.min(call - 1, notes.length - 1)]!],
      })
    );
    const out = await forgePrWaitReviewTool.execute({ pr: 5, interval_s: 1, timeout_s: 3, bot_user: 'PR-AGENT-BOT' }, ctx);
    expect(out).toContain('— done after');
    expect(out).toContain('status=findings');
    expect(out).toContain('active=1');
    expect(out).toContain('resolved=0');
    expect(out).toContain('security concerns=yes');
    expect(out).not.toContain('SECRET-REVIEW-TEXT');
    expect(calls.filter((url) => url.includes('/notes')).length).toBeGreaterThanOrEqual(2);
  });
  it('returns immediately on failed emoji even without a review state', async () => {
    const { ctx } = setup();
    const calls = stubFetch(routes({ awards: () => [emoji('x')], notes: () => [] }));
    const start = Date.now();
    const out = await forgePrWaitReviewTool.execute({ pr: 5, interval_s: 1, timeout_s: 3 }, ctx);
    expect(out).toContain('— done after');
    expect(out).toContain('status=failed');
    expect(out).toContain('head=abcdef1');
    expect(out).toContain('security concerns=unknown');
    expect(Date.now() - start).toBeLessThan(1000);
    expect(calls.some((url) => url.includes('/award_emoji'))).toBe(true);
    expect(calls.every((url) => !url.includes('/notes'))).toBe(true);
  });
  it('returns the last seen state on timeout', async () => {
    const { ctx } = setup();
    stubFetch(
      routes({
        awards: () => [emoji('eyes')],
        notes: () => [{ body: 'Preparing review...', created_at: '2026-01-01T00:00:00Z' }],
      })
    );
    const out = await forgePrWaitReviewTool.execute({ pr: 5, interval_s: 1, timeout_s: 0.05 }, ctx);
    expect(out).toContain('— timeout after');
    expect(out).toContain('status=running');
    expect(out).toContain('head=abcdef1');
    expect(out).toContain('security concerns=unknown');
    expect(out).not.toContain('done');
  });
  it('pages award emoji and notes across pages', async () => {
    const { ctx } = setup();
    const fillerAwards = Array.from({ length: 100 }, (_, i) =>
      emoji('tada', 'other', `2026-01-01T00:00:${String(i % 60).padStart(2, '0')}Z`)
    );
    const fillerNotes = Array.from({ length: 100 }, (_, i) => note(`plain note ${i}`));
    const calls = stubFetch(
      routes({
        awards: (page) => (page === 1 ? fillerAwards : [emoji('white_check_mark')]),
        notes: (page) =>
          page === 1 ? fillerNotes : [note(reviewBody(HEAD, { resolved: 2 }))],
      })
    );
    const out = await forgePrWaitReviewTool.execute({ pr: 5, interval_s: 1, timeout_s: 3 }, ctx);
    expect(out).toContain('status=clean');
    expect(out).toContain('resolved=2');
    expect(calls.some((url) => url.includes('/award_emoji') && url.includes('page=2'))).toBe(true);
    expect(calls.some((url) => url.includes('/notes') && url.includes('page=2'))).toBe(true);
    expect(
      calls.some(
        (url) =>
          url.includes('/notes') && url.includes('sort=desc') && url.includes('page=1')
      )
    ).toBe(true);
  });
  it('stops promptly when the abort signal fires', async () => {
    const { ctx } = setup();
    const controller = new AbortController();
    stubFetch(routes({ awards: () => [emoji('eyes')], notes: () => [] }));
    setTimeout(() => controller.abort(), 30);
    const start = Date.now();
    const out = await forgePrWaitReviewTool.execute(
      { pr: 5, interval_s: 5, timeout_s: 30 },
      { ...ctx, abort: controller.signal, signal: controller.signal }
    );
    expect(out).toContain('— aborted after');
    expect(out).toContain('status=running');
    expect(out).toContain('head=abcdef1');
    expect(Date.now() - start).toBeLessThan(1000);
  });
  it('bounds a hung request by timeout_s and reports timeout', async () => {
    const { ctx } = setup();
    globalThis.fetch = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) reject(new Error('aborted'));
        else signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      })) as unknown as typeof fetch;
    const start = Date.now();
    const out = await forgePrWaitReviewTool.execute({ pr: 5, interval_s: 1, timeout_s: 0.1 }, ctx);
    expect(out).toContain('— timeout after');
    expect(out).toContain('status=unknown');
    expect(out).toContain('security concerns=unknown');
    expect(Date.now() - start).toBeLessThan(1000);
  });
  it('ignores a newer human eyes when the bot left a clean review note', async () => {
    const { ctx } = setup();
    stubFetch(
      routes({
        awards: () => [
          emoji('eyes', 'human', '2026-01-01T00:05:00Z'),
          emoji('white_check_mark', 'pr-agent-bot', '2026-01-01T00:02:00Z'),
        ],
        notes: () => [note(reviewBody(HEAD, { resolved: 1 }), '2026-01-01T00:02:00Z')],
      })
    );
    const out = await forgePrWaitReviewTool.execute({ pr: 5, interval_s: 1, timeout_s: 3 }, ctx);
    expect(out).toContain('— done after');
    expect(out).toContain('status=clean');
    expect(out).toContain('resolved=1');
  });
  it('filters notes by bot_user so a newer attacker note is ignored', async () => {
    const { ctx } = setup();
    stubFetch(
      routes({
        awards: () => [emoji('white_check_mark')],
        notes: () => [
          note(reviewBody(HEAD, { resolved: 1 }), '2026-01-01T00:01:00Z'),
          note(reviewBody(HEAD, { active: 9, concern: true }), '2026-01-01T00:05:00Z', 'attacker'),
        ],
      })
    );
    const out = await forgePrWaitReviewTool.execute(
      { pr: 5, interval_s: 1, timeout_s: 3, bot_user: 'pr-agent-bot' },
      ctx
    );
    expect(out).toContain('status=clean');
    expect(out).toContain('active=0');
    expect(out).toContain('resolved=1');
    expect(out).toContain('security concerns=no');
  });
  it('fails when the award emoji list is truncated', async () => {
    const { ctx } = setup();
    const fillerAwards = Array.from({ length: 100 }, (_, i) =>
      emoji('tada', 'other', `2026-01-01T00:00:${String(i % 60).padStart(2, '0')}Z`)
    );
    stubFetch(routes({ awards: () => fillerAwards, notes: () => [] }));
    const out = await forgePrWaitReviewTool.execute({ pr: 5, interval_s: 1, timeout_s: 3 }, ctx);
    expect(out).toBe('Failed to read award emoji on !5: award emoji list truncated');
  });
});
describe('forge_reaction_list on GitLab', () => {
  it('pages >100 award emoji, groups users and falls back from MR to issue on 404', async () => {
    const { ctx } = setup();
    const page1 = Array.from({ length: 100 }, (_, i) =>
      emoji('eyes', i % 2 === 0 ? 'alice' : 'bob')
    );
    const page2 = [emoji('white_check_mark', 'alice'), emoji('eyes', 'bob')];
    const calls = stubFetch(
      routes({
        issueAwards: (page) => (page === 1 ? page1 : page2),
      })
    );
    const out = await forgeReactionListTool.execute({ issue: 12 }, ctx);
    expect(out).toContain('REACTIONS — issue #12 [gitlab]');
    expect(out).toContain('  eyes ×101 — @alice, @bob');
    expect(out).toContain('  white_check_mark ×1 — @alice');
    expect(out).toContain('(total 102)');
    expect(
      calls.some(
        (url) => url.includes('/merge_requests/12/award_emoji') && url.includes('page=1')
      )
    ).toBe(true);
    expect(
      calls.some((url) => url.includes('/issues/12/award_emoji') && url.includes('page=2'))
    ).toBe(true);
  });
  it('reports a clear error for a non-array award emoji response', async () => {
    const { ctx } = setup();
    stubFetch(routes({ issueAwards: () => ({ status: 200, json: { message: 'unexpected' } }) }));
    const out = await forgeReactionListTool.execute({ issue: 12 }, ctx);
    expect(out).toContain('GitLab returned no list');
    expect(out).not.toContain('none');
  });
});
describe('gitlabApiPaged', () => {
  it('clamps perPage and flags truncation when maxPages is exhausted', async () => {
    const items = Array.from({ length: 100 }, (_, i) => ({ id: i }));
    const calls = stubFetch((url) =>
      url.includes('/award_emoji') ? { json: items } : undefined
    );
    const cfg = { token: 't', host: 'https://gitlab.example.test' };
    const path = 'projects/grp%2Fproj/merge_requests/5/award_emoji';
    const clamped = await gitlabApiPaged(path, cfg, { maxPages: 1, perPage: 500 });
    expect(calls[0]).toContain('per_page=100');
    expect(clamped.ok).toBe(true);
    expect(clamped.items.length).toBe(100);
    expect(clamped.pages).toBe(1);
    expect(clamped.truncated).toBe(true);
    const nonFinite = await gitlabApiPaged(path, cfg, { maxPages: 1, perPage: Number.NaN });
    expect(calls[1]).toContain('per_page=100');
    expect(nonFinite.ok).toBe(true);
    expect(nonFinite.truncated).toBe(true);
  });
  it('falls back to the default page cap for non-finite maxPages', async () => {
    const items = Array.from({ length: 100 }, (_, i) => ({ id: i }));
    const calls = stubFetch((url) =>
      url.includes('/award_emoji') ? { json: items } : undefined
    );
    const cfg = { token: 't', host: 'https://gitlab.example.test' };
    const path = 'projects/grp%2Fproj/merge_requests/5/award_emoji';
    const nan = await gitlabApiPaged(path, cfg, { maxPages: Number.NaN });
    expect(nan.ok).toBe(true);
    expect(nan.pages).toBe(10);
    expect(nan.truncated).toBe(true);
    expect(calls).toHaveLength(10);
    const infinity = await gitlabApiPaged(path, cfg, { maxPages: Number.POSITIVE_INFINITY });
    expect(infinity.ok).toBe(true);
    expect(infinity.pages).toBe(10);
    expect(calls).toHaveLength(20);
  });
});
