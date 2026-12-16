// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { resolveForgeContext, type Backend } from '../lib/forge-resolver';
import { fetchGhThreadData, formatGhThreads, ghReviewThreads, mapGhThreads } from '../lib/gh-reviews';
import {
  countThreads,
  describeFilter,
  filterReviewThreads,
  formatStructuredThreads,
  parseThreadFilter,
  splitForText,
  withFilterNote,
} from '../lib/review-threads';
import { logDebugEvent } from '../lib/debug-logger';
import { getGitlabMrThreads } from '../lib/gitlab-discussions';

export const forgePrThreadsTool = tool({
  description:
    `List a PR's inline review threads with the id needed to resolve them, regardless of forge — one header line per thread (id, state (resolved/outdated/collapsed), path:line, first author, comment count), followed by every comment of the thread with author, date and its full text. Comment texts are never truncated (#128). Open threads block merge where the branch ruleset requires thread resolution. Resolved threads are hidden unless state=all/resolved (or include_resolved). Filters since (strict ISO date), author and path (exact or directory prefix) combine with state in both formats; format=structured gives a fixed key/value work list (see format). Each thread prints its reply target (the first comment id, the only id forge_pr_reply_thread accepts). The query is capped at the first 100 threads and 100 comments per thread with no cursor following, so a very busy PR may omit threads; a hit cap is printed (thread list / comments truncated), and it limits count, never text. On GitLab a thread is a resolvable merge request discussion; its discussion id is both the resolve handle and the reply target, and up to 1000 discussions are read. Detects GitHub/GitLab from the origin remote (override with backend); Forgejo has no thread resolution API yet.`,
  args: {
    pr: tool.schema.number().describe('PR number (GitLab: merge request !N)'),
    format: tool.schema
      .enum(['text', 'structured'])
      .optional()
      .describe(
        'text (default): the listing above. structured: fixed key/value lines per thread (thread, state open/resolved/comment, outdated, path, line, commit, severity, reply_to, comments) with every comment in full, plus a header with total/open/resolved/general counts, the applied filter and count-cap markers; general comments (review bodies, conversation comments, GitLab individual notes) appear as threads with path -'
      ),
    state: tool.schema
      .enum(['open', 'resolved', 'all'])
      .optional()
      .describe('Threads by state (default: open). General comments are listed with all only. Replaces include_resolved'),
    include_resolved: tool.schema
      .boolean()
      .optional()
      .describe('Alias of state=all (kept for compatibility; state wins when both are set)'),
    since: tool.schema
      .string()
      .optional()
      .describe('Strict ISO 8601 date or timestamp (YYYY-MM-DD = UTC midnight; a timestamp without Z/offset is UTC): threads with at least one comment at or after it. Anything else is rejected'),
    author: tool.schema.string().optional().describe('Threads this login commented in (case-insensitive, leading @ ignored)'),
    path: tool.schema.string().optional().describe('File path, or a directory: matches it and everything below it (src/foo matches src/foo/x.ts, not src/foobar.ts)'),
    repo: tool.schema.string().optional().describe('Repo in owner/repo format (overrides detection target)'),
    backend: tool.schema.enum(['github', 'gitlab', 'forgejo']).describe('Force a backend').optional(),
  },
  async execute(args, ctx) {
    const pr = args.pr as number;
    const format = (args.format as 'text' | 'structured' | undefined) ?? 'text';
    const repo = args.repo as string | undefined;
    const backendOverride = args.backend as Backend | undefined;
    const cwd = ctx.directory;

    const parsed = parseThreadFilter(args);
    if (!parsed.ok) return `Error reading review threads: ${parsed.error}`;
    const filter = parsed.filter;

    logDebugEvent('forge_pr_threads.start', { pr, format, filter: describeFilter(filter, true) });

    try {
      const resolved = await resolveForgeContext(cwd, { backend: backendOverride, repo });
      if (!resolved.ok) return resolved.message;
      const { backend, repo: target } = resolved.ctx;

      logDebugEvent('forge_pr_threads.target', { backend, repo: target });

      if (backend === 'gitlab') return await getGitlabMrThreads(target!, pr, filter, format, cwd);
      if (backend !== 'github') return 'Forgejo review threads are not supported yet.';

      const { pullRequest } = await fetchGhThreadData(target!, pr, cwd);

      if (format === 'structured') {
        const { threads: all, truncation } = ghReviewThreads(pullRequest);
        const shown = filterReviewThreads(all, filter);
        logDebugEvent('forge_pr_threads.done', { pr, threads: shown.length });
        return formatStructuredThreads(
          { target: `GITHUB PR #${pr}`, ...countThreads(all), filter, truncation },
          shown
        );
      }

      const nodes: any[] = pullRequest.reviewThreads.nodes;
      const { threads, hidden } = splitForText(mapGhThreads(nodes), filter, (t) => ({
        resolved: t.isResolved,
        path: t.path || null,
        comments: t.comments,
      }));
      const total = pullRequest.reviewThreads.totalCount;
      logDebugEvent('forge_pr_threads.done', { pr, threads: threads.length, hiddenResolved: hidden });
      return withFilterNote(
        formatGhThreads(pr, threads, hidden, typeof total === 'number' ? total : nodes.length, nodes.length),
        filter
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logDebugEvent('forge_pr_threads.error', { error: msg });
      return `Error reading review threads: ${msg}`;
    }
  },
});
