// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { resolveForgeContext, type Backend } from '../lib/forge-resolver';
import { getGitLabConfig } from '../lib/gitlab-utils';
import { retryGitlabJob } from '../lib/gitlab-ci';
import { logDebugEvent } from '../lib/debug-logger';

export const forgeCiRetryTool = tool({
  description:
    'Retry a GitLab CI job (`POST projects/<enc>/jobs/<job>/retry`) — starts a new attempt and returns its job id, name, status and url; GitLab only (GitHub/Forgejo report not supported yet). `job` is a job id printed by forge_ci_log. Mutating: only registered with `--allow-write`. Detects GitLab from the origin remote (override with `backend`).',
  args: {
    job: tool.schema.number().describe('GitLab job id to retry (the job id from forge_ci_log)'),
    repo: tool.schema.string().optional().describe('Repo in group/project format (overrides detection target)'),
    backend: tool.schema.enum(['github', 'gitlab', 'forgejo']).describe('Force a backend').optional(),
  },
  async execute(args, ctx) {
    const job = args.job as number;
    const repoArg = args.repo as string | undefined;
    const backendOverride = args.backend as Backend | undefined;
    const cwd = ctx.directory;
    logDebugEvent('forge_ci_retry.start', { job });
    try {
      if (!Number.isInteger(job) || job <= 0) return 'Error: job must be a positive job id.';
      const resolved = await resolveForgeContext(cwd, { backend: backendOverride, repo: repoArg });
      if (!resolved.ok) return resolved.message;
      const { backend, repo } = resolved.ctx;
      if (backend !== 'gitlab') return `CI job retry is not supported on ${backend} yet (GitLab only).`;
      const cfg = getGitLabConfig(cwd);
      if (!cfg.ok) return cfg.message;
      const res = await retryGitlabJob(repo!, job, cfg.config);
      if (!res.ok) return `Failed to retry job ${job}: ${res.error}`;
      const j = res.job;
      const line = `[gitlab] ✓ Retried job ${job} → job ${j.id} ${j.name} (${j.status})`;
      return j.url ? `${line} ${j.url}` : line;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logDebugEvent('forge_ci_retry.error', { error: msg });
      return `Error retrying CI job: ${msg}`;
    }
  },
});
