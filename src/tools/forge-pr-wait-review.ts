// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
import { tool } from '@opencode-ai/plugin';
import { resolveForgeContext, type Backend } from '../lib/forge-resolver';
import { getGitLabConfig, gitlabApi, gitlabApiPaged, type GitLabConfig } from '../lib/gitlab-utils';
import { logDebugEvent } from '../lib/debug-logger';
import {
  evaluatePrAgentWait,
  formatPrWaitReview,
  selectPrAgentStatusReaction,
  type PrAgentWaitOutcome,
  type PrAgentWaitState,
} from '../lib/pr-agent-review';
function abortSignalOf(ctx: unknown): AbortSignal | undefined {
  const value = ctx as { abort?: AbortSignal; signal?: AbortSignal };
  return value?.abort ?? value?.signal;
}
// Sleep that resolves immediately when the signal aborts.
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout>;
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}
function mrHeadSha(mr: any): string | null {
  const sha = typeof mr?.sha === 'string' && mr.sha ? mr.sha : mr?.diff_refs?.head_sha;
  return typeof sha === 'string' && sha ? sha : null;
}
type PollResult = { ok: true; state: PrAgentWaitState } | { ok: false; error: string };
async function pollPrAgent(
  project: string,
  pr: number,
  config: GitLabConfig,
  botUser: string | undefined,
  signal?: AbortSignal
): Promise<PollResult> {
  const base = `projects/${project}/merge_requests/${pr}`;
  const mrRes = await gitlabApi(base, config, { signal });
  if (!mrRes.ok) return { ok: false, error: `Failed to get MR !${pr}: ${mrRes.error}` };
  const headSha = mrHeadSha(mrRes.data);
  const reactionsRes = await gitlabApiPaged(`${base}/award_emoji`, config, { signal });
  if (!reactionsRes.ok || reactionsRes.truncated) {
    const reason = reactionsRes.error ?? 'award emoji list truncated';
    return { ok: false, error: `Failed to read award emoji on !${pr}: ${reason}` };
  }
  const statusReaction = selectPrAgentStatusReaction(reactionsRes.items, botUser);
  const status = statusReaction?.status ?? 'unknown';
  if (status === 'skipped' || status === 'failed') {
    return {
      ok: true,
      state: { status, headSha, active: 0, resolved: 0, securityConcerns: 'unknown', done: true },
    };
  }
  const notesRes = await gitlabApiPaged(
    `${base}/notes?sort=desc&order_by=created_at`,
    config,
    { signal }
  );
  if (!notesRes.ok) {
    return { ok: false, error: `Failed to read review notes on !${pr}: ${notesRes.error}` };
  }
  const state = evaluatePrAgentWait(headSha, reactionsRes.items, notesRes.items, botUser);
  return { ok: true, state };
}
export const forgePrWaitReviewTool = tool({
  description:
    'Wait for pr-agent to finish on a GitLab merge request: polls every `interval_s` (default 60) until done or `timeout_s` (default 1800). Uses the MR head sha, the paged status award emoji (`eyes` running, `white_check_mark` clean, `warning` findings, `heavy_minus_sign` skipped, `x` failed; optional case-insensitive `bot_user`) and the paged review note state (`last_run.head_sha` must match; skipped/failed return immediately). Returns one compact line with status, short head sha, active/resolved findings and `security concerns=yes|no`, never the review body. Timeout/abort return the last seen state. GitHub/Forgejo: not supported yet.',
  args: {
    pr: tool.schema.number().describe('Merge request number (GitLab !N)'),
    interval_s: tool.schema.number().optional().describe('Seconds between status polls (default 60)'),
    timeout_s: tool.schema.number().optional().describe('Maximum wait in seconds (default 1800)'),
    bot_user: tool.schema
      .string()
      .optional()
      .describe('Only count status award emoji from this username (case-insensitive)'),
    repo: tool.schema.string().optional().describe('Repo in owner/repo format (overrides detection target)'),
    backend: tool.schema.enum(['github', 'gitlab', 'forgejo']).describe('Force a backend').optional(),
  },
  async execute(args, ctx) {
    const pr = args.pr as number;
    const intervalS =
      typeof args.interval_s === 'number' && Number.isFinite(args.interval_s)
        ? Math.max(1, args.interval_s)
        : 60;
    const timeoutS =
      typeof args.timeout_s === 'number' && Number.isFinite(args.timeout_s)
        ? Math.max(0, args.timeout_s)
        : 1800;
    const botUser =
      typeof args.bot_user === 'string' && args.bot_user.trim() ? args.bot_user.trim() : undefined;
    const repoArg = args.repo as string | undefined;
    const backendOverride = args.backend as Backend | undefined;
    const cwd = ctx.directory;
    const signal = abortSignalOf(ctx);
    const start = Date.now();
    let last: PrAgentWaitState = {
      status: 'unknown',
      headSha: null,
      active: 0,
      resolved: 0,
      securityConcerns: 'unknown',
      done: false,
    };
    const report = (outcome: PrAgentWaitOutcome): string =>
      formatPrWaitReview({ mr: pr, outcome, elapsedMs: Date.now() - start, ...last });
    logDebugEvent('forge_pr_wait_review.start', { pr });
    try {
      if (signal?.aborted) return report('aborted');
      const resolved = await resolveForgeContext(cwd, { backend: backendOverride, repo: repoArg, signal });
      if (signal?.aborted) return report('aborted');
      if (!resolved.ok) return resolved.message;
      const { backend, repo } = resolved.ctx;
      if (backend !== 'gitlab') {
        return `forge_pr_wait_review is not supported yet on ${backend} — only GitLab MRs are supported.`;
      }
      if (signal?.aborted) return report('aborted');
      const cfg = getGitLabConfig(cwd);
      if (!cfg.ok) return cfg.message;
      const project = repo!;
      const intervalMs = intervalS * 1000;
      const timeoutMs = timeoutS * 1000;
      let first = true;
      while (true) {
        if (signal?.aborted) return report('aborted');
        if (!first && Date.now() - start >= timeoutMs) return report('timeout');
        first = false;
        const remaining = timeoutMs - (Date.now() - start);
        const deadline = new AbortController();
        const deadlineTimer = setTimeout(() => deadline.abort(), Math.max(0, remaining));
        const pollSignal = signal
          ? AbortSignal.any([signal, deadline.signal])
          : deadline.signal;
        let poll: PollResult;
        try {
          poll = await pollPrAgent(project, pr, cfg.config, botUser, pollSignal);
        } finally {
          clearTimeout(deadlineTimer);
        }
        if (signal?.aborted) return report('aborted');
        if (deadline.signal.aborted) return report('timeout');
        if (!poll.ok) return poll.error;
        last = poll.state;
        if (last.done) {
          logDebugEvent('forge_pr_wait_review.done', { pr, status: last.status });
          return report('done');
        }
        const waitRemaining = timeoutMs - (Date.now() - start);
        if (waitRemaining <= 0) return report('timeout');
        await sleep(Math.min(intervalMs, waitRemaining), signal);
        if (signal?.aborted) return report('aborted');
        if (Date.now() - start >= timeoutMs) return report('timeout');
      }
    } catch (err) {
      if (signal?.aborted) return report('aborted');
      const msg = err instanceof Error ? err.message : String(err);
      logDebugEvent('forge_pr_wait_review.error', { error: msg });
      return `Error waiting for pr-agent on !${pr}: ${msg}`;
    }
  },
});
