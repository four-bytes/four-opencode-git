// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { forgeCiRunsTool } from '../src/tools/forge-ci-runs';
import { forgeCiLogTool } from '../src/tools/forge-ci-log';
import { forgeCiRetryTool } from '../src/tools/forge-ci-retry';
import { toolAccess } from '../src/mcp/adapter';
import { cleanupGitlabFixtures, HOST, gitlabCtx, installRealGit, realFetch, stubFetch } from './gitlab-fixture';
import { gitlabApiText } from '../src/lib/gitlab-utils';

const PROJECT = 'session-v2%2Fpr-agent';
const API = `${HOST}/api/v4/projects/${PROJECT}`;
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
const newCtx = () => gitlabCtx('git@gitlab.scale.sc:session-v2/pr-agent.git');
const pipeline = (id: number, iid: number, status: string) => ({
  id, iid, name: 'review', source: 'merge_request_event', ref: 'feat/x', sha: 'a'.repeat(40), status,
  created_at: '2026-12-16T10:00:00Z', started_at: '2026-12-16T10:00:05Z',
  finished_at: '2026-12-16T10:02:05Z', updated_at: '2026-12-16T10:02:05Z',
  web_url: `${HOST}/session-v2/pr-agent/-/pipelines/${id}`,
});
const jobs = [
  { id: 501, name: 'build', stage: 'test', status: 'success' },
  { id: 502, name: 'review', stage: 'review', status: 'failed' },
];
const run = (ctx: any, args: Record<string, unknown>) =>
  forgeCiRunsTool.execute({ backend: 'gitlab', repo: 'session-v2/pr-agent', ...args } as any, ctx);
const log = (ctx: any, args: Record<string, unknown>) =>
  forgeCiLogTool.execute({ backend: 'gitlab', repo: 'session-v2/pr-agent', ...args } as any, ctx);

describe('forge_ci_runs / forge_ci_log — GitLab', () => {
  it('lists ref pipelines with the ref in the query, maps status and filters', async () => {
    const calls = stubFetch(() => [
      pipeline(103, 13, 'success'), pipeline(102, 12, 'failed'), pipeline(101, 11, 'running'),
    ]);
    const ctx = newCtx();
    const out = String(await run(ctx, { ref: 'feat/x' }));
    expect(calls[0]!.url).toBe(`${API}/pipelines?per_page=100&ref=feat%2Fx&page=1`);
    expect(out).toContain('[gitlab] CI RUNS — session-v2/pr-agent (3)');
    expect(out.indexOf('#13')).toBeLessThan(out.indexOf('#12'));
    expect(out).toContain('#13 id 103  review  merge_request_event  feat/x  aaaaaaa  completed/success  2026-12-16 10:00  2m00s');
    expect(out).toContain('#12 id 102  review  merge_request_event  feat/x  aaaaaaa  completed/failure');
    expect(out).toContain('#11 id 101  review  merge_request_event  feat/x  aaaaaaa  in_progress');
    const failed = String(await run(ctx, { ref: 'feat/x', status: 'failure' }));
    expect(failed).toContain('(1)');
    expect(failed).toContain('#12 id 102');
    expect(failed).not.toContain('#13');
  });

  it('lists MR pipelines via merge_requests and caps pipeline pagination', async () => {
    const calls = stubFetch(() => [pipeline(201, 21, 'canceled')]);
    const ctx = newCtx();
    const out = String(await run(ctx, { pr: 7 }));
    expect(calls.map((c) => c.url)).toEqual([`${API}/merge_requests/7/pipelines?per_page=100&page=1`]);
    expect(out).toContain('CI RUNS — session-v2/pr-agent (1)');
    expect(out).toContain('#21 id 201  review  merge_request_event  feat/x  aaaaaaa  completed/cancelled');
    expect(calls[0]!.token).toBe('test-token');
    const full = Array.from({ length: 100 }, (_, i) => pipeline(i + 1, i + 1, 'success'));
    const cappedCalls = stubFetch(() => full);
    expect(String(await run(ctx, {}))).toContain('pipeline list capped at the newest 500 pipelines');
    expect(cappedCalls).toHaveLength(5);
  });

  it('lists jobs, picks the failed job and tails its trace with ANSI/timestamps stripped', async () => {
    const calls = stubFetch((url) => url === `${API}/pipelines/102` ? pipeline(102, 12, 'failed')
      : url === `${API}/pipelines/102/jobs?per_page=100&page=1` ? jobs
        : url === `${API}/jobs/502/trace` ? new Response(
          '2026-12-16T10:00:00Z \x1b[31mfirst\x1b[0m\n2026-12-16T10:00:01Z second\n2026-12-16T10:00:02Z last line\n', { status: 200 }
        ) : { message: 'unexpected request' });
    const out = String(await log(newCtx(), { run: 102, tail: 2 }));
    expect(out).toContain('[gitlab] CI LOG — session-v2/pr-agent');
    expect(out).toContain('job 501  test: build  completed/success');
    expect(out).toContain('job 502  review: review  completed/failure');
    expect(out).toContain('── job 502 review: review');
    expect(out).not.toContain('── job 501');
    expect(out).toContain('last 2 of 3 lines:');
    expect(out).toContain('second\nlast line');
    expect(out).not.toContain('first');
    expect(out).not.toContain('\x1b');
    expect(out).not.toContain('2026-12-16T');
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${API}/pipelines/102`, `GET ${API}/pipelines/102/jobs?per_page=100&page=1`, `GET ${API}/jobs/502/trace`,
    ]);
    expect(calls.every((c) => c.token === 'test-token' && c.url.startsWith(`${HOST}/api/v4/`))).toBe(true);
  });

  it('prints an explicit job, clamps the tail, rejects an unknown job, handles 404 and missing pipeline', async () => {
    stubFetch((url) => url === `${API}/pipelines/102` ? pipeline(102, 12, 'failed')
      : url === `${API}/pipelines/102/jobs?per_page=100&page=1` ? jobs
        : url === `${API}/jobs/501/trace` ? new Response(Array.from({ length: 450 }, (_, i) => `line ${i}`).join('\n'), { status: 200 })
          : new Response(JSON.stringify({ message: '404 Not found' }), { status: 404 }));
    const ctx = newCtx();
    const explicit = String(await log(ctx, { run: 102, job: 501, tail: 10000 }));
    expect(explicit).toContain('── job 501 test: build');
    expect(explicit).not.toContain('── job 502');
    expect(explicit).toContain('last 400 of 450 lines:');
    expect(explicit).toContain('line 50');
    expect(explicit).toContain('line 449');
    expect(explicit).not.toContain('line 49');
    expect(String(await log(ctx, { run: 102, job: 999 }))).toBe('Error: job 999 is not part of run 102.');
    expect(String(await log(ctx, { run: 999 }))).toContain('Failed to read CI pipeline 999');
  });

  it('shows the HTTP 404 no-log line for a running job trace', async () => {
    stubFetch((url) => url === `${API}/pipelines/102` ? pipeline(102, 12, 'running')
      : url === `${API}/pipelines/102/jobs?per_page=100&page=1` ? [{ id: 501, name: 'build', stage: 'test', status: 'running' }]
        : url === `${API}/jobs/501/trace` ? new Response('', { status: 404 }) : {});
    const out = String(await log(newCtx(), { run: 102 }));
    expect(out).toContain('log not available (HTTP 404) — a running job has no log yet.');
  });
});

describe('forge_ci_retry', () => {
  it('POSTs the retry, prints the new job, is mutating and rejects other backends', async () => {
    expect(toolAccess('forge_ci_retry')).toBe('mutating');
    const calls = stubFetch((url, method) => method === 'POST' && url === `${API}/jobs/502/retry`
      ? { id: 601, name: 'review', status: 'pending', web_url: `${HOST}/session-v2/pr-agent/-/jobs/601` }
      : { message: 'unexpected request' });
    const ctx = newCtx();
    const out = String(await forgeCiRetryTool.execute({ job: 502, backend: 'gitlab', repo: 'session-v2/pr-agent' }, ctx));
    expect(out).toBe(`[gitlab] ✓ Retried job 502 → job 601 review (pending) ${HOST}/session-v2/pr-agent/-/jobs/601`);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`POST ${API}/jobs/502/retry`]);
    expect(calls[0]!.token).toBe('test-token');
    const other = String(await forgeCiRetryTool.execute({ job: 502, backend: 'github', repo: 'a/b' }, ctx));
    expect(other).toContain('not supported on github');
    expect(other).toContain('GitLab only');
    expect(calls).toHaveLength(1);
  });
});

describe('gitlabApiText', () => {
  const config = { token: 'secret-token', host: HOST };

  it('sends PRIVATE-TOKEN, does not follow redirects and never leaks the token', async () => {
    let seen: RequestInit | undefined;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      seen = init;
      return new Response(null, { status: 302, headers: { location: 'https://evil.example/' } });
    }) as unknown as typeof fetch;
    const res = await gitlabApiText('projects/x/jobs/1/trace', config);
    expect(seen?.headers).toEqual({ 'PRIVATE-TOKEN': 'secret-token', Accept: 'text/plain' });
    expect(seen?.redirect).toBe('manual');
    expect(res.ok).toBe(false);
    expect(res.status).toBe(302);
    expect(res.error).toContain('redirect to https://evil.example/ not followed');
    expect(res.error).not.toContain('secret-token');
  });

  it('returns the text on 200 and aborts on timeoutMs', async () => {
    globalThis.fetch = (async () => new Response('trace line\n', { status: 200 })) as unknown as typeof fetch;
    expect(await gitlabApiText('projects/x/jobs/1/trace', config)).toEqual({
      ok: true,
      status: 200,
      text: 'trace line\n',
      error: undefined,
    });
    globalThis.fetch = ((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      const abort = () => reject(new Error('aborted by signal'));
      if (init?.signal?.aborted) abort();
      else init?.signal?.addEventListener('abort', abort);
    })) as unknown as typeof fetch;
    const timed = await gitlabApiText('projects/x/jobs/1/trace', config, { timeoutMs: 5 });
    expect(timed.ok).toBe(false);
    expect(timed.status).toBe(0);
    expect(timed.error).toBeDefined();
  });
});
