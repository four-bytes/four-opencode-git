// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/** GitLab CI (#156): pipeline/job normalization, bounded fetch and job retry. */

import type { CiRun } from './forge-ci';
import { gitlabApi, type GitLabConfig } from './gitlab-utils';

export const CI_PIPELINE_PAGES = 5;
export const CI_JOB_PAGES = 10;
const PAGE_SIZE = 100;
const GITLAB_FINAL: Record<string, string> = { success: 'success', failed: 'failure', canceled: 'cancelled', skipped: 'skipped' };
const GITLAB_ACTIVE: Record<string, string> = {
  created: 'queued',
  pending: 'queued',
  preparing: 'in_progress',
  running: 'in_progress',
  canceling: 'in_progress',
  waiting_for_resource: 'waiting',
  waiting_for_callback: 'waiting',
  manual: 'waiting',
  scheduled: 'waiting',
};
const str = (v: unknown): string => (v === undefined || v === null ? '' : String(v));
export interface GitlabJob { id: number | string; name: string; status: string; conclusion: string; failedSteps: string[] }

function mapGitlabStatus(raw: unknown): { status: string; conclusion: string } {
  const value = str(raw).toLowerCase();
  const conclusion = GITLAB_FINAL[value];
  if (conclusion) return { status: 'completed', conclusion };
  return { status: GITLAB_ACTIVE[value] ?? value, conclusion: '' };
}
function seconds(from: unknown, to: unknown): number | undefined {
  const a = Date.parse(str(from));
  const b = Date.parse(str(to));
  if (Number.isNaN(a) || Number.isNaN(b) || b < a) return undefined;
  return Math.round((b - a) / 1000);
}
/** GitLab pipeline object → shared CiRun. Pure. */
export function normalizeGitlabPipeline(p: any): CiRun {
  const { status, conclusion } = mapGitlabStatus(p?.status);
  const started = str(p?.started_at || p?.created_at) || undefined;
  return {
    id: p?.id, number: p?.iid ?? p?.id, workflow: str(p?.name) || 'pipeline', event: str(p?.source),
    ref: str(p?.ref), sha: str(p?.sha), status, conclusion, started,
    duration: status === 'completed' ? seconds(started, p?.finished_at || p?.updated_at) : undefined,
    url: str(p?.web_url), title: str(p?.name) || undefined,
  };
}
/** GitLab job object → job display shape; name includes its stage when present. */
export function normalizeGitlabJob(j: any): GitlabJob {
  const { status, conclusion } = mapGitlabStatus(j?.status);
  const name = j?.stage ? `${str(j.stage)}: ${str(j.name)}` : str(j?.name);
  return { id: j?.id, name, status, conclusion, failedSteps: [] };
}

export type GitlabPipelinesResult =
  | { ok: true; runs: CiRun[]; capped: boolean }
  | { ok: false; error: string };

/** List pipelines of a project (optional `ref`) or of a merge request (`pr`), newest first. */
export async function fetchGitlabPipelines(
  projectId: string,
  opts: { ref?: string; pr?: number },
  config: GitLabConfig
): Promise<GitlabPipelinesResult> {
  const base = opts.pr !== undefined
    ? `projects/${projectId}/merge_requests/${opts.pr}/pipelines`
    : `projects/${projectId}/pipelines`;
  const q = new URLSearchParams({ per_page: String(PAGE_SIZE) });
  if (opts.pr === undefined && opts.ref) q.set('ref', opts.ref);
  const runs: CiRun[] = [];
  let capped = false;
  for (let page = 1; page <= CI_PIPELINE_PAGES; page++) {
    const res = await gitlabApi(`${base}?${q.toString()}&page=${page}`, config);
    if (!res.ok) return { ok: false, error: `Failed to list GitLab pipelines: ${res.error}` };
    const batch: any[] = Array.isArray(res.data) ? res.data : [];
    runs.push(...batch.map(normalizeGitlabPipeline));
    if (batch.length < PAGE_SIZE) break;
    if (page === CI_PIPELINE_PAGES) capped = true;
  }
  runs.sort((a, b) => Number(b.id) - Number(a.id));
  return { ok: true, runs, capped };
}
/** List a pipeline's jobs, bounded to `CI_JOB_PAGES` pages. */
export async function fetchGitlabJobs(
  projectId: string,
  run: number,
  config: GitLabConfig
): Promise<{ ok: true; jobs: GitlabJob[]; capped: boolean } | { ok: false; error: string }> {
  const jobs: GitlabJob[] = [];
  let capped = false;
  for (let page = 1; page <= CI_JOB_PAGES; page++) {
    const res = await gitlabApi(`projects/${projectId}/pipelines/${run}/jobs?per_page=${PAGE_SIZE}&page=${page}`, config);
    if (!res.ok) return { ok: false, error: `Failed to list jobs of pipeline ${run}: ${res.error}` };
    const batch: any[] = Array.isArray(res.data) ? res.data : [];
    jobs.push(...batch.map(normalizeGitlabJob));
    if (batch.length < PAGE_SIZE) break;
    if (page === CI_JOB_PAGES) capped = true;
  }
  return { ok: true, jobs, capped };
}

export interface GitlabRetriedJob { id: number | string; name: string; status: string; url: string }
/** `POST projects/<enc>/jobs/<id>/retry` — starts a new attempt, returns the new job. */
export async function retryGitlabJob(
  projectId: string,
  jobId: number,
  config: GitLabConfig
): Promise<{ ok: true; job: GitlabRetriedJob } | { ok: false; error: string }> {
  const res = await gitlabApi(`projects/${projectId}/jobs/${jobId}/retry`, config, { method: 'POST' });
  if (!res.ok) return { ok: false, error: res.error ?? `HTTP ${res.status}` };
  const raw = res.data ?? {};
  return { ok: true, job: { id: raw.id, name: str(raw.name), status: str(raw.status).toLowerCase(), url: str(raw.web_url) } };
}
