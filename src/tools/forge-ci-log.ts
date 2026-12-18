// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { resolveForgeContext, type Backend } from '../lib/forge-resolver';
import { runGh } from '../lib/gh-utils';
import { type ForgejoConfig, forgejoApi, forgejoApiText, getForgejoConfig } from '../lib/forgejo-utils';
import { MAX_TAIL, clampTail, formatRun, ndjsonToText, normalizeForgejoRun, normalizeGhRun, tailLog } from '../lib/forge-ci';
import { decodeGitlabProjectPath, gitlabApi, gitlabApiText, getGitLabConfig } from '../lib/gitlab-utils';
import { CI_JOB_PAGES, fetchGitlabJobs, normalizeGitlabPipeline } from '../lib/gitlab-ci';
import { logDebugEvent } from '../lib/debug-logger';

/** Jobs whose log is printed when no `job` is given. */
const MAX_JOBS = 3;
const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);
const FORGEJO_FINAL = new Set(['success', 'failure', 'cancelled', 'skipped']);
/** Pages of `actions/tasks` (50 each) searched for a run's jobs on Forgejo. */
const TASK_PAGES = 4;

interface Job {
  id: number | string;
  name: string;
  status: string;
  conclusion: string;
  failedSteps: string[];
}

/** Pure: which jobs to print — the given one, else the failed ones, else the last. Exported for testing. */
export function pickJobs(jobs: Job[], jobId?: number | string): Job[] {
  if (jobId !== undefined) return jobs.filter((j) => String(j.id) === String(jobId));
  const failed = jobs.filter((j) => FAILED.has(j.conclusion));
  if (failed.length > 0) return failed.slice(0, MAX_JOBS);
  return jobs.length > 0 ? [jobs[jobs.length - 1]!] : [];
}

function jobLine(j: Job): string {
  const state = j.conclusion ? `${j.status}/${j.conclusion}` : j.status;
  const steps = j.failedSteps.length > 0 ? `  failed steps: ${j.failedSteps.join(', ')}` : '';
  return `  job ${j.id}  ${j.name}  ${state}${steps}`;
}

// ────────────────────────────────────────────────────────────────
// GitHub
// ────────────────────────────────────────────────────────────────

async function githubLog(repo: string, run: number, jobId: number | undefined, tail: number, cwd: string): Promise<string> {
  const runData = JSON.parse((await runGh(['api', `repos/${repo}/actions/runs/${run}`], cwd)) || '{}');
  const jobsData = JSON.parse(
    (await runGh(['api', `repos/${repo}/actions/runs/${run}/jobs?per_page=100`], cwd)) || '{}'
  );
  const jobs: Job[] = (Array.isArray(jobsData?.jobs) ? jobsData.jobs : []).map((j: any) => ({
    id: j?.id,
    name: String(j?.name ?? ''),
    status: String(j?.status ?? '').toLowerCase(),
    conclusion: String(j?.conclusion ?? '').toLowerCase(),
    failedSteps: (Array.isArray(j?.steps) ? j.steps : [])
      .filter((s: any) => FAILED.has(String(s?.conclusion ?? '').toLowerCase()))
      .map((s: any) => String(s?.name ?? '')),
  }));

  const out = [`[github] CI LOG — ${repo}`, `  ${formatRun(normalizeGhRun(runData))}`, ...jobs.map(jobLine)];
  const picked = pickJobs(jobs, jobId);
  if (jobId !== undefined && picked.length === 0) return `Error: job ${jobId} is not part of run ${run}.`;

  for (const j of picked) {
    out.push('', `── job ${j.id} ${j.name}`);
    try {
      const text = await runGh(['api', `repos/${repo}/actions/jobs/${j.id}/logs`], cwd);
      out.push(tailLog(text, tail));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      out.push(`  log not available (${msg.split('\n')[0]}) — a running job has no log yet.`);
    }
  }
  return out.join('\n');
}

// ────────────────────────────────────────────────────────────────
// Forgejo
// ────────────────────────────────────────────────────────────────

/** Forgejo 17 `ActionRunJob` → Job. Forgejo has one `status`; a final value is the conclusion. */
function forgejoJob(j: any): Job {
  const raw = String(j?.status ?? '').toLowerCase();
  const final = FORGEJO_FINAL.has(raw);
  return { id: j?.id, name: String(j?.name ?? ''), status: final ? 'completed' : raw, conclusion: final ? raw : '', failedSteps: [] };
}

/** Forgejo 15.x: jobs only as "tasks" (one per attempt), found by run number. */
async function forgejoTaskJobs(repo: string, runNumber: number | string | undefined, config: ForgejoConfig): Promise<Job[]> {
  const jobs: Job[] = [];
  for (let page = 1; page <= TASK_PAGES; page++) {
    const tasks = await forgejoApi(`/repos/${repo}/actions/tasks?limit=50&page=${page}`, config);
    if (!tasks.ok) break;
    const list: any[] = Array.isArray(tasks.data?.workflow_runs) ? tasks.data.workflow_runs : [];
    for (const t of list) {
      if (String(t?.run_number) === String(runNumber)) jobs.push(forgejoJob(t));
    }
    const oldest = list[list.length - 1];
    if (list.length < 50 || (oldest && Number(oldest.run_number) < Number(runNumber))) break;
  }
  return jobs.reverse(); // tasks come newest first; show jobs in run order
}

async function forgejoLog(repo: string, run: number, jobId: number | undefined, tail: number, cwd: string): Promise<string> {
  const cfg = getForgejoConfig(cwd);
  if (!cfg.ok) return cfg.message;
  const config = cfg.config;
  const web = `${config.host}/${repo}`;

  const runRes = await forgejoApi(`/repos/${repo}/actions/runs/${run}`, config);
  if (!runRes.ok) return `Failed to read CI run ${run}: ${runRes.error} (pass the run id from forge_ci_runs)`;
  const ciRun = normalizeForgejoRun(runRes.data, web);

  // Forgejo 17+: the run's jobs with their own ids. 15.x answers 404 — then the
  // only job list is the per-attempt "tasks" scan, whose ids are task ids.
  const jobsRes = await forgejoApi(`/repos/${repo}/actions/runs/${run}/jobs`, config);
  let jobs: Job[];
  let hasJobApi = true;
  if (jobsRes.ok) {
    jobs = (Array.isArray(jobsRes.data) ? jobsRes.data : []).map(forgejoJob);
  } else if (jobsRes.status === 404) {
    hasJobApi = false;
    jobs = await forgejoTaskJobs(repo, ciRun.number, config);
  } else {
    return `Failed to list the jobs of CI run ${run}: ${jobsRes.error}`;
  }

  const picked = pickJobs(jobs, jobId);
  if (jobId !== undefined && picked.length === 0) return `Error: job ${jobId} is not part of run ${run}.`;

  // Failed steps come only with the single-job endpoint (17+).
  if (hasJobApi) {
    for (const j of picked) {
      if (!FAILED.has(j.conclusion)) continue;
      const one = await forgejoApi(`/repos/${repo}/actions/jobs/${j.id}`, config);
      const steps: any[] = one.ok && Array.isArray(one.data?.steps) ? one.data.steps : [];
      j.failedSteps = steps
        .filter((st) => FAILED.has(String(st?.status ?? '').toLowerCase()))
        .map((st) => String(st?.name ?? ''));
    }
  }

  const out = [`[forgejo] CI LOG — ${repo}`, `  ${formatRun(ciRun)}`, ...jobs.map(jobLine)];
  const runUrl = ciRun.url || `${web}/actions/runs/${ciRun.number}`;

  for (const j of picked) {
    out.push('', `── job ${j.id} ${j.name}`);
    if (!hasJobApi) {
      out.push(`  job logs need Forgejo 17+ (actions/jobs/{id}/logs); this instance answers 404 — open ${runUrl}`);
      break;
    }
    const log = await forgejoApiText(`/repos/${repo}/actions/jobs/${j.id}/logs`, config);
    if (log.ok) {
      out.push(tailLog(ndjsonToText(String(log.data)), tail));
    } else if (log.status === 404) {
      out.push(`  no log for this job (404) — a job that never ran has none: ${runUrl}`);
    } else {
      out.push(`  log not available (${log.error})`);
    }
  }
  return out.join('\n');
}

// ────────────────────────────────────────────────────────────────
// GitLab
// ────────────────────────────────────────────────────────────────

async function gitlabLog(projectId: string, run: number, jobId: number | undefined, tail: number, cwd: string): Promise<string> {
  const cfg = getGitLabConfig(cwd);
  if (!cfg.ok) return cfg.message;
  const pipelineRes = await gitlabApi(`projects/${projectId}/pipelines/${run}`, cfg.config);
  if (!pipelineRes.ok) {
    return `Failed to read CI pipeline ${run}: ${pipelineRes.error} (pass the pipeline id from forge_ci_runs)`;
  }
  const ciRun = normalizeGitlabPipeline(pipelineRes.data);

  const jobsRes = await fetchGitlabJobs(projectId, run, cfg.config);
  if (!jobsRes.ok) return jobsRes.error;
  // GitLab lists jobs newest first; pickJobs expects the last element to be the newest.
  const jobs = [...jobsRes.jobs].sort((a, b) => Number(a.id) - Number(b.id));
  const picked = pickJobs(jobs, jobId);
  if (jobId !== undefined && picked.length === 0) {
    return jobsRes.capped
      ? `Error: job ${jobId} membership in run ${run} is unknown — the job list is capped at the newest ${CI_JOB_PAGES * 100} jobs.`
      : `Error: job ${jobId} is not part of run ${run}.`;
  }

  const out = [`[gitlab] CI LOG — ${decodeGitlabProjectPath(projectId)}`, `  ${formatRun(ciRun)}`, ...jobs.map(jobLine)];
  if (jobsRes.capped) out.push(`  (job list capped at the newest ${CI_JOB_PAGES * 100} jobs)`);

  for (const j of picked) {
    out.push('', `── job ${j.id} ${j.name}`);
    const log = await gitlabApiText(`projects/${projectId}/jobs/${j.id}/trace`, cfg.config);
    if (log.ok) out.push(tailLog(log.text, tail));
    else if (log.status === 404) out.push('  log not available (HTTP 404) — no trace is available or the job was not found.');
    else out.push(`  log not available (${log.error})`);
  }
  return out.join('\n');
}

// ────────────────────────────────────────────────────────────────
// Tool definition
// ────────────────────────────────────────────────────────────────

export const forgeCiLogTool = tool({
  description:
    `Read one CI run (GitHub Actions / Forgejo Actions / GitLab pipelines) of the current repo regardless of forge: the run line, its jobs with state (GitHub: also the failed steps), then the log tail of the failed jobs (or of \`job\`, or of the last job; Forgejo 17+ also names failed steps) — error lines first, then the last \`tail\` lines (default 80, max ${MAX_TAIL}), timestamps and colour codes stripped. \`run\` is the run id from forge_ci_runs (GitLab: the pipeline id). Forgejo before 17 has no job-log API: job states and the run link only. GitLab reads the pipeline jobs and each job trace; a 404 trace means no trace is available or the job was not found.`,
  args: {
    run: tool.schema.number().describe('Run id (the "id" column of forge_ci_runs; GitLab: pipeline id)'),
    job: tool.schema.number().optional().describe('Job id to print (default: failed jobs, else the last job)'),
    tail: tool.schema.number().optional().describe(`Log lines per job (default 80, max ${MAX_TAIL})`),
    repo: tool.schema.string().optional().describe('Repo in owner/repo format (overrides detection target)'),
    backend: tool.schema.enum(['github', 'gitlab', 'forgejo']).describe('Force a backend').optional(),
  },
  async execute(args, ctx) {
    const run = args.run as number;
    const job = args.job as number | undefined;
    const tail = clampTail(args.tail as number | undefined);
    const repoArg = args.repo as string | undefined;
    const backendOverride = args.backend as Backend | undefined;
    const cwd = ctx.directory;

    logDebugEvent('forge_ci_log.start', { run, job, tail });

    try {
      if (!Number.isInteger(run) || run <= 0) return 'Error: run must be a positive run id.';

      const resolved = await resolveForgeContext(cwd, { backend: backendOverride, repo: repoArg });
      if (!resolved.ok) return resolved.message;
      const { backend, repo } = resolved.ctx;

      if (backend === 'gitlab') return await gitlabLog(repo!, run, job, tail, cwd);
      return backend === 'forgejo'
        ? await forgejoLog(repo!, run, job, tail, cwd)
        : await githubLog(repo!, run, job, tail, cwd);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logDebugEvent('forge_ci_log.error', { error: msg });
      return `Error reading CI log: ${msg}`;
    }
  },
});
