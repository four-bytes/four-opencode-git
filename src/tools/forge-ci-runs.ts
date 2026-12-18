// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { resolveForgeContext, type Backend } from '../lib/forge-resolver';
import { runGh } from '../lib/gh-utils';
import { forgejoApi, getForgejoConfig } from '../lib/forgejo-utils';
import {
  type CiRun,
  type CiRunFilter,
  filterRuns,
  formatRuns,
  normalizeForgejoRun,
  normalizeGhRun,
  shortRef,
} from '../lib/forge-ci';
import { getGitLabConfig, decodeGitlabProjectPath } from '../lib/gitlab-utils';
import { CI_PIPELINE_PAGES, fetchGitlabPipelines } from '../lib/gitlab-ci';
import { logDebugEvent } from '../lib/debug-logger';

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
/** Newest runs fetched before the client-side filter (one page). */
const FETCH = 50;

/** Forgejo: `actions/runs`, falling back to the older per-job `actions/tasks`. */
async function forgejoRuns(repo: string, cwd: string): Promise<{ runs?: CiRun[]; error?: string; note: string }> {
  const cfg = getForgejoConfig(cwd);
  if (!cfg.ok) return { error: cfg.message, note: '' };
  const web = `${cfg.config.host}/${repo}`;

  const runs = await forgejoApi(`/repos/${repo}/actions/runs?limit=${FETCH}`, cfg.config);
  if (runs.ok) {
    const list: any[] = Array.isArray(runs.data?.workflow_runs) ? runs.data.workflow_runs : [];
    const out = list.map((r) => normalizeForgejoRun(r, web));
    out.sort((a, b) => Number(b.id) - Number(a.id));
    return { runs: out, note: '' };
  }
  if (runs.status !== 404) return { error: `Failed to list CI runs: ${runs.error}`, note: '' };

  const tasks = await forgejoApi(`/repos/${repo}/actions/tasks?limit=${FETCH}`, cfg.config);
  if (!tasks.ok) return { error: `Failed to list CI runs: ${tasks.error}`, note: '' };
  const list: any[] = Array.isArray(tasks.data?.workflow_runs) ? tasks.data.workflow_runs : [];
  // Tasks are jobs: keep the first (newest) task per run number.
  const seen = new Set<string>();
  const out: CiRun[] = [];
  for (const t of list) {
    const run = normalizeForgejoRun(t, web);
    const key = String(run.number ?? run.id);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(run);
  }
  return { runs: out, note: '\n  (from actions/tasks: one job per run shown, status is that job\'s)' };
}

/** GitHub query: server-side filters where GitHub has them. Exported for testing. */
export function ghRunsPath(repo: string, f: CiRunFilter, perPage: number): string {
  const base = f.workflow
    ? `repos/${repo}/actions/workflows/${encodeURIComponent(f.workflow)}/runs`
    : `repos/${repo}/actions/runs`;
  const q = new URLSearchParams({ per_page: String(perPage) });
  if (f.ref) q.set('branch', shortRef(f.ref));
  if (f.event) q.set('event', f.event);
  if (f.status) q.set('status', f.status);
  if (f.sha && /^[0-9a-f]{40}$/i.test(f.sha)) q.set('head_sha', f.sha);
  return `${base}?${q.toString()}`;
}

async function githubRuns(repo: string, f: CiRunFilter, cwd: string): Promise<CiRun[]> {
  const raw = await runGh(['api', ghRunsPath(repo, f, FETCH)], cwd);
  const data = JSON.parse(raw || '{}');
  const list: any[] = Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];
  return list.map(normalizeGhRun);
}

export const forgeCiRunsTool = tool({
  description:
    'List the newest CI runs (GitHub Actions / Forgejo Actions / GitLab pipelines) of the current repo regardless of forge, one line each: run number, id, workflow, event, ref, short sha, status/conclusion, start (UTC), duration, url. Filter by `workflow` (file name), `ref` (branch or tag), `sha` (prefix), `event`, `status` (status or conclusion, e.g. failure). GitLab supports `ref` (sent as `&ref=`) and `pr` (merge request iid — lists that MR\'s pipelines); GitLab status mapping: success/failed/canceled/skipped become completed/success|failure|cancelled|skipped. Detects the forge from the origin remote (override with `backend`). Read with forge_ci_log.',
  args: {
    workflow: tool.schema.string().optional().describe('Workflow file name, e.g. "ci.yml"'),
    ref: tool.schema.string().optional().describe('Branch or tag name'),
    sha: tool.schema.string().optional().describe('Commit SHA or prefix'),
    event: tool.schema.string().optional().describe('Trigger event, e.g. push, tag, pull_request, workflow_dispatch'),
    status: tool.schema
      .string()
      .optional()
      .describe('Status or conclusion: queued, in_progress, waiting, completed, success, failure, cancelled'),
    pr: tool.schema.number().optional().describe('GitLab merge request iid — list that MR\'s pipelines instead (GitLab only)'),
    limit: tool.schema.number().optional().describe(`Runs to show (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT})`),
    repo: tool.schema.string().optional().describe('Repo in owner/repo format (overrides detection target)'),
    backend: tool.schema.enum(['github', 'gitlab', 'forgejo']).describe('Force a backend').optional(),
  },
  async execute(args, ctx) {
    const filter: CiRunFilter = {
      workflow: (args.workflow as string | undefined)?.trim() || undefined,
      ref: (args.ref as string | undefined)?.trim() || undefined,
      sha: (args.sha as string | undefined)?.trim() || undefined,
      event: (args.event as string | undefined)?.trim() || undefined,
      status: (args.status as string | undefined)?.trim() || undefined,
    };
    const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor((args.limit as number | undefined) ?? DEFAULT_LIMIT)));
    const pr = args.pr as number | undefined;
    const repoArg = args.repo as string | undefined;
    const backendOverride = args.backend as Backend | undefined;
    const cwd = ctx.directory;

    logDebugEvent('forge_ci_runs.start', { ...filter, limit });

    try {
      if (pr !== undefined && (!Number.isInteger(pr) || pr <= 0)) {
        return 'Error: pr must be a positive merge request iid.';
      }
      const resolved = await resolveForgeContext(cwd, { backend: backendOverride, repo: repoArg });
      if (!resolved.ok) return resolved.message;
      const { backend, repo } = resolved.ctx;

      if (pr !== undefined && backend !== 'gitlab') return 'Error: pr is only supported on GitLab (lists pipelines of a merge request).';

      let runs: CiRun[];
      let note = '';
      if (backend === 'gitlab') {
        const cfg = getGitLabConfig(cwd);
        if (!cfg.ok) return cfg.message;
        const res = await fetchGitlabPipelines(
          repo!,
          { ref: filter.ref ? shortRef(filter.ref) : undefined, pr },
          cfg.config
        );
        if (!res.ok) return res.error;
        runs = res.runs;
        if (res.capped) note = `\n  (pipeline list capped at the newest ${CI_PIPELINE_PAGES * 100} pipelines)`;
      } else if (backend === 'forgejo') {
        const res = await forgejoRuns(repo!, cwd);
        if (res.error !== undefined) return res.error;
        runs = res.runs!;
        note = res.note;
      } else {
        runs = await githubRuns(repo!, filter, cwd);
      }

      const fetched = runs.length;
      const shown = filterRuns(runs, filter).slice(0, limit);
      if (backend !== 'gitlab' && shown.length === 0 && fetched >= FETCH) {
        note += `\n  (searched the newest ${FETCH} runs only)`;
      }
      const displayRepo = backend === 'gitlab' ? decodeGitlabProjectPath(repo!) : repo!;
      return formatRuns(backend, displayRepo, shown, note);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logDebugEvent('forge_ci_runs.error', { error: msg });
      return `Error listing CI runs: ${msg}`;
    }
  },
});
