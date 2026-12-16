// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// forge_ci_runs / forge_ci_log (#115): Forgejo through a mocked fetch (field
// shapes as served by Forgejo 15), GitHub through a mocked runGh, plus the pure
// normalizers, the log tail and the read-only classification.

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

import {
  clampTail,
  filterRuns,
  formatRun,
  normalizeForgejoRun,
  normalizeGhRun,
  tailLog,
} from '../src/lib/forge-ci';
import { forgeCiRunsTool, ghRunsPath } from '../src/tools/forge-ci-runs';
import { forgeCiLogTool, pickJobs } from '../src/tools/forge-ci-log';
import { toolAccess } from '../src/mcp/adapter';
import { API, HOST, ctx, exampleRepo, withForgejo } from './forgejo-helpers';

const WEB = `${HOST}/acme/widgets`;

const fjRun = (id: number, index: number, status: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: `run ${index}`,
  workflow_id: 'demo-image.yml',
  index_in_repo: index,
  prettyref: 'main',
  commit_sha: `${index}`.padStart(7, 'a') + '0'.repeat(33),
  event: 'push',
  trigger_event: 'push',
  status,
  started: '2026-12-16T12:43:39Z',
  stopped: '2026-12-16T12:49:58Z',
  html_url: `${WEB}/actions/runs/${index}`,
  ...extra,
});

const ghRun = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  run_number: id - 100,
  name: 'CI',
  path: '.github/workflows/ci.yml',
  event: 'push',
  head_branch: 'main',
  head_sha: 'b'.repeat(40),
  status: 'completed',
  conclusion: 'failure',
  run_started_at: '2026-12-16T10:00:00Z',
  updated_at: '2026-12-16T10:03:12Z',
  html_url: `https://github.com/a/b/actions/runs/${id}`,
  ...extra,
});

describe('forge-ci helpers', () => {
  it('normalizes a Forgejo run: final status becomes the conclusion', () => {
    const r = normalizeForgejoRun(fjRun(1485, 142, 'success'), WEB);
    expect(r).toMatchObject({ id: 1485, number: 142, workflow: 'demo-image.yml', ref: 'main', status: 'completed', conclusion: 'success', duration: 379 });
    expect(formatRun(r)).toContain('#142 id 1485  demo-image.yml  push  main  aaaa142  completed/success  2026-12-16 12:43  6m19s');
  });

  it('treats the zero start time of a run cancelled before start as unknown', () => {
    const r = normalizeForgejoRun(fjRun(1, 1, 'cancelled', { started: '1970-01-01T00:00:00Z', stopped: '1970-01-01T00:00:00Z' }), WEB);
    expect(r.started).toBeUndefined();
    expect(r.duration).toBeUndefined();
  });

  it('normalizes the older Forgejo task shape and a running state', () => {
    const r = normalizeForgejoRun(
      { id: 9, name: 'build', head_branch: 'main', head_sha: 'c'.repeat(40), run_number: 7, event: 'push', status: 'running', workflow_id: 'ci.yml', run_started_at: '2026-12-16T12:51:52Z' },
      WEB
    );
    expect(r).toMatchObject({ number: 7, status: 'running', conclusion: '', url: `${WEB}/actions/runs/7` });
  });

  it('normalizes a GitHub run and filters by ref, sha prefix, status and workflow', () => {
    const r = normalizeGhRun(ghRun(200));
    expect(r).toMatchObject({ workflow: 'ci.yml', conclusion: 'failure', duration: 192 });
    expect(filterRuns([r], { ref: 'refs/heads/main', sha: 'bbbb', status: 'failure', workflow: 'ci.yml' })).toHaveLength(1);
    expect(filterRuns([r], { status: 'success' })).toHaveLength(0);
    expect(filterRuns([r], { event: 'tag' })).toHaveLength(0);
  });

  it('tails a log: errors first, timestamps and ANSI stripped, tail clamped', () => {
    const lines = Array.from({ length: 200 }, (_, i) => `2026-12-16T10:00:00.1234567Z line ${i}`);
    lines.splice(50, 0, '2026-12-16T10:00:00Z \x1b[31m##[error]Process completed with exit code 1.\x1b[0m');
    const out = tailLog(lines.join('\n'), 5);
    expect(out).toContain('errors:');
    expect(out).toContain('##[error]Process completed with exit code 1.');
    expect(out).toContain('last 5 of 201 lines:');
    expect(out).toContain('line 199');
    expect(out).not.toContain('line 150');
    expect(out).not.toContain('2026-12-16T');
    expect(clampTail(undefined)).toBe(80);
    expect(clampTail(10_000)).toBe(400);
    expect(clampTail(0)).toBe(1);
  });

  it('picks the given job, else the failed jobs, else the last', () => {
    const jobs = [
      { id: 1, name: 'a', status: 'completed', conclusion: 'success', failedSteps: [] },
      { id: 2, name: 'b', status: 'completed', conclusion: 'failure', failedSteps: ['test'] },
    ];
    expect(pickJobs(jobs).map((j) => j.id)).toEqual([2]);
    expect(pickJobs(jobs, 1).map((j) => j.id)).toEqual([1]);
    expect(pickJobs([jobs[0]!]).map((j) => j.id)).toEqual([1]);
  });

  it('classifies both tools as read-only', () => {
    expect(toolAccess('forge_ci_runs')).toBe('read-only');
    expect(toolAccess('forge_ci_log')).toBe('read-only');
  });

  it('reports GitLab as not supported', async () => {
    expect(await forgeCiRunsTool.execute({ backend: 'gitlab', repo: 'g/p' }, ctx('/tmp'))).toContain('not supported');
    expect(await forgeCiLogTool.execute({ run: 1, backend: 'gitlab', repo: 'g/p' }, ctx('/tmp'))).toContain('not supported');
  });
});

describe('forge_ci_runs / forge_ci_log — Forgejo', () => {
  it('lists runs newest first and filters client-side', async () => {
    const dir = exampleRepo();
    await withForgejo(
      (req) =>
        req.url === `${API}/actions/runs?limit=50`
          ? { json: { workflow_runs: [fjRun(1478, 140, 'cancelled'), fjRun(1488, 143, 'running'), fjRun(1485, 142, 'failure')], total_count: 3 } }
          : undefined,
      async () => {
        const all = String(await forgeCiRunsTool.execute({}, ctx(dir)));
        expect(all).toContain('[forgejo] CI RUNS — acme/widgets (3)');
        expect(all.indexOf('#143')).toBeLessThan(all.indexOf('#142'));
        const failed = String(await forgeCiRunsTool.execute({ status: 'failure' }, ctx(dir)));
        expect(failed).toContain('(1)');
        expect(failed).toContain('#142 id 1485');
      }
    );
  });

  it('falls back to actions/tasks when actions/runs is missing', async () => {
    const dir = exampleRepo();
    await withForgejo(
      (req) =>
        req.url === `${API}/actions/tasks?limit=50`
          ? {
              json: {
                workflow_runs: [
                  { id: 11, name: 'deploy', run_number: 5, status: 'failure', workflow_id: 'ci.yml', head_branch: 'main', head_sha: 'd'.repeat(40), event: 'push' },
                  { id: 10, name: 'build', run_number: 5, status: 'success', workflow_id: 'ci.yml', head_branch: 'main', head_sha: 'd'.repeat(40), event: 'push' },
                ],
              },
            }
          : undefined,
      async () => {
        const out = String(await forgeCiRunsTool.execute({}, ctx(dir)));
        expect(out).toContain('(1)');
        expect(out).toContain('from actions/tasks');
      }
    );
  });

  it('shows the run and its jobs, the failed job log tail, and a pointer when no log API exists', async () => {
    const dir = exampleRepo();
    const tasks = {
      workflow_runs: [
        { id: 21, name: 'deploy', run_number: 142, status: 'failure' },
        { id: 20, name: 'build', run_number: 142, status: 'success' },
        { id: 19, name: 'build', run_number: 141, status: 'success' },
      ],
    };
    await withForgejo(
      (req) => {
        if (req.url === `${API}/actions/runs/1485`) return { json: fjRun(1485, 142, 'failure') };
        if (req.url === `${API}/actions/tasks?limit=50&page=1`) return { json: tasks };
        return undefined; // job log → 404
      },
      async (calls) => {
        const out = String(await forgeCiLogTool.execute({ run: 1485 }, ctx(dir)));
        expect(out).toContain('[forgejo] CI LOG — acme/widgets');
        expect(out).toContain('job 20  build  completed/success');
        expect(out).toContain('job 21  deploy  completed/failure');
        expect(out).toContain('── job 21 deploy');
        expect(out).toContain('serves no job logs over the API');
        expect(out).toContain(`${WEB}/actions/runs/142`);
        expect(calls.some((c) => c.url === `${API}/actions/jobs/21/logs`)).toBe(true);
      }
    );
  });

  it('prints the log tail when the job-log endpoint answers', async () => {
    const dir = exampleRepo();
    const realFetch = globalThis.fetch;
    await withForgejo(
      (req) => {
        if (req.url === `${API}/actions/runs/1485`) return { json: fjRun(1485, 142, 'failure') };
        if (req.url.startsWith(`${API}/actions/tasks`)) return { json: { workflow_runs: [{ id: 21, name: 'deploy', run_number: 142, status: 'failure' }] } };
        return undefined;
      },
      async () => {
        const routed = globalThis.fetch;
        globalThis.fetch = (async (url: string, init?: RequestInit) =>
          String(url) === `${API}/actions/jobs/21/logs`
            ? new Response('step 1\n::error::boom\nlast line\n', { status: 200 })
            : routed(url, init)) as unknown as typeof fetch;
        const out = String(await forgeCiLogTool.execute({ run: 1485, tail: 2 }, ctx(dir)));
        expect(out).toContain('::error::boom');
        expect(out).toContain('last 2 of 3 lines:');
        expect(out).toContain('last line');
      }
    );
    expect(globalThis.fetch).toBe(realFetch);
  });

  it('names the run id when the run does not exist', async () => {
    const dir = exampleRepo();
    await withForgejo(
      () => undefined,
      async () => {
        const out = String(await forgeCiLogTool.execute({ run: 142 }, ctx(dir)));
        expect(out.startsWith('Failed to read CI run 142')).toBe(true);
      }
    );
  });
});

describe('forge_ci_runs / forge_ci_log — GitHub', () => {
  beforeEach(() => runGhMock.mockReset());

  it('builds the runs query with server-side filters', () => {
    expect(ghRunsPath('a/b', { workflow: 'ci.yml', ref: 'refs/tags/v1.0.3', event: 'push', status: 'failure', sha: 'abc' }, 50)).toBe(
      'repos/a/b/actions/workflows/ci.yml/runs?per_page=50&branch=v1.0.3&event=push&status=failure'
    );
    expect(ghRunsPath('a/b', { sha: 'f'.repeat(40) }, 50)).toBe(`repos/a/b/actions/runs?per_page=50&head_sha=${'f'.repeat(40)}`);
  });

  it('lists runs one line each, limited', async () => {
    runGhMock.mockResolvedValueOnce(JSON.stringify({ workflow_runs: [ghRun(201), ghRun(200, { conclusion: 'success' })] }));
    const out = String(await forgeCiRunsTool.execute({ limit: 1, backend: 'github', repo: 'a/b' }, ctx('/tmp')));
    expect(out).toContain('[github] CI RUNS — a/b (1)');
    expect(out).toContain('#101 id 201  ci.yml  push  main  bbbbbbb  completed/failure  2026-12-16 10:00  3m12s  https://github.com/a/b/actions/runs/201');
  });

  it('prints failed jobs with failed steps and their log tail', async () => {
    runGhMock.mockImplementation(async (args: string[]) => {
      const path = args[1];
      if (path === 'repos/a/b/actions/runs/201') return JSON.stringify(ghRun(201));
      if (path === 'repos/a/b/actions/runs/201/jobs?per_page=100') {
        return JSON.stringify({
          jobs: [
            { id: 1, name: 'lint', status: 'completed', conclusion: 'success', steps: [] },
            { id: 2, name: 'test', status: 'completed', conclusion: 'failure', steps: [{ name: 'Run tests', conclusion: 'failure' }] },
          ],
        });
      }
      if (path === 'repos/a/b/actions/jobs/2/logs') return '2026-12-16T10:00:01.0000000Z ok\n2026-12-16T10:00:02.0000000Z ##[error]exit 1';
      throw new Error(`unexpected ${path}`);
    });
    const out = String(await forgeCiLogTool.execute({ run: 201, backend: 'github', repo: 'a/b' }, ctx('/tmp')));
    expect(out).toContain('job 2  test  completed/failure  failed steps: Run tests');
    expect(out).toContain('── job 2 test');
    expect(out).toContain('##[error]exit 1');
    expect(out).not.toContain('── job 1 lint');
  });

  it('rejects a job that is not part of the run', async () => {
    runGhMock.mockResolvedValueOnce(JSON.stringify(ghRun(201))).mockResolvedValueOnce(JSON.stringify({ jobs: [] }));
    const out = String(await forgeCiLogTool.execute({ run: 201, job: 9, backend: 'github', repo: 'a/b' }, ctx('/tmp')));
    expect(out).toBe('Error: job 9 is not part of run 201.');
  });
});
