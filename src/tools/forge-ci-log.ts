// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { resolveForgeContext, type Backend } from '../lib/forge-resolver';
import { runGh } from '../lib/gh-utils';
import { forgejoApi, forgejoApiText, getForgejoConfig } from '../lib/forgejo-utils';
import { MAX_TAIL, clampTail, formatRun, normalizeForgejoRun, normalizeGhRun, tailLog } from '../lib/forge-ci';
import { logDebugEvent } from '../lib/debug-logger';

/** Jobs whose log is printed when no `job` is given. */
const MAX_JOBS = 3;
const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);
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

async function forgejoLog(repo: string, run: number, jobId: number | undefined, tail: number, cwd: string): Promise<string> {
  const cfg = getForgejoConfig(cwd);
  if (!cfg.ok) return cfg.message;
  const config = cfg.config;
  const web = `${config.host}/${repo}`;

  const runRes = await forgejoApi(`/repos/${repo}/actions/runs/${run}`, config);
  if (!runRes.ok) return `Failed to read CI run ${run}: ${runRes.error} (pass the run id from forge_ci_runs)`;
  const ciRun = normalizeForgejoRun(runRes.data, web);

  // Forgejo lists jobs only as "tasks" (one per job attempt), keyed by run number.
  const jobs: Job[] = [];
  for (let page = 1; page <= TASK_PAGES; page++) {
    const tasks = await forgejoApi(`/repos/${repo}/actions/tasks?limit=50&page=${page}`, config);
    if (!tasks.ok) break;
    const list: any[] = Array.isArray(tasks.data?.workflow_runs) ? tasks.data.workflow_runs : [];
    for (const t of list) {
      if (String(t?.run_number) !== String(ciRun.number)) continue;
      const raw = String(t?.status ?? '').toLowerCase();
      const final = ['success', 'failure', 'cancelled', 'skipped'].includes(raw);
      jobs.push({ id: t?.id, name: String(t?.name ?? ''), status: final ? 'completed' : raw, conclusion: final ? raw : '', failedSteps: [] });
    }
    const oldest = list[list.length - 1];
    if (list.length < 50 || (oldest && Number(oldest.run_number) < Number(ciRun.number))) break;
  }
  jobs.reverse(); // tasks come newest first; show jobs in run order

  const out = [`[forgejo] CI LOG — ${repo}`, `  ${formatRun(ciRun)}`, ...jobs.map(jobLine)];
  const picked = pickJobs(jobs, jobId);
  if (jobId !== undefined && picked.length === 0) return `Error: job ${jobId} is not part of run ${run}.`;

  for (const j of picked) {
    out.push('', `── job ${j.id} ${j.name}`);
    const log = await forgejoApiText(`/repos/${repo}/actions/jobs/${j.id}/logs`, config);
    if (log.ok) {
      out.push(tailLog(String(log.data), tail));
    } else if (log.status === 404) {
      out.push(
        `  this Forgejo serves no job logs over the API (404); the web log needs a browser session: ${ciRun.url || `${web}/actions/runs/${ciRun.number}`}`
      );
      break;
    } else {
      out.push(`  log not available (${log.error})`);
    }
  }
  return out.join('\n');
}

// ────────────────────────────────────────────────────────────────
// Tool definition
// ────────────────────────────────────────────────────────────────

export const forgeCiLogTool = tool({
  description:
    `Read one CI run (GitHub Actions / Forgejo Actions) of the current repo regardless of forge: the run line, its jobs with state (GitHub: also the failed steps), then the log tail of the failed jobs (or of \`job\`, or of the last job) — error lines first, then the last \`tail\` lines (default 80, max ${MAX_TAIL}), timestamps and colour codes stripped. \`run\` is the run id from forge_ci_runs. Forgejo versions without a job-log API get the job states and the run link. GitLab is not supported.`,
  args: {
    run: tool.schema.number().describe('Run id (the "id" column of forge_ci_runs)'),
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

      if (backend === 'gitlab') return 'GitLab pipeline logs are not supported yet.';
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
