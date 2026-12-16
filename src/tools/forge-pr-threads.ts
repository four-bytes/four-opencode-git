// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { resolveForgeContext, type Backend } from '../lib/forge-resolver';
import {
  formatGhThreads,
  listGhReviewThreads,
} from '../lib/gh-reviews';
import { logDebugEvent } from '../lib/debug-logger';
import { getGitlabMrThreads } from '../lib/gitlab-discussions';

export const forgePrThreadsTool = tool({
  description:
    `List a PR's inline review threads with the id needed to resolve them, regardless of forge — one header line per thread (id, state (resolved/outdated/collapsed), path:line, first author, comment count), followed by every comment of the thread with author, date and its full text. Comment texts are never truncated (#128). Open threads block merge where the branch ruleset requires thread resolution. Resolved threads are hidden unless include_resolved is set. Each thread prints its reply target (the first comment id, the only id forge_pr_reply_thread accepts). The query is capped at the first 100 threads and 100 comments per thread with no cursor following, so a very busy PR may omit threads; a hit cap is printed (thread list / comments truncated), and it limits count, never text. On GitLab a thread is a resolvable merge request discussion; its discussion id is both the resolve handle and the reply target, and up to 1000 discussions are read. Detects GitHub/GitLab from the origin remote (override with backend); Forgejo has no thread resolution API yet.`,
  args: {
    pr: tool.schema.number().describe('PR number'),
    include_resolved: tool.schema
      .boolean()
      .optional()
      .describe('Also list resolved threads (default: false, open threads only)'),
    repo: tool.schema.string().optional().describe('Repo in owner/repo format (overrides detection target)'),
    backend: tool.schema.enum(['github', 'gitlab', 'forgejo']).describe('Force a backend').optional(),
  },
  async execute(args, ctx) {
    const pr = args.pr as number;
    const includeResolved = (args.include_resolved as boolean | undefined) ?? false;
    const repo = args.repo as string | undefined;
    const backendOverride = args.backend as Backend | undefined;
    const cwd = ctx.directory;

    logDebugEvent('forge_pr_threads.start', { pr, includeResolved });

    try {
      const resolved = await resolveForgeContext(cwd, { backend: backendOverride, repo });
      if (!resolved.ok) return resolved.message;
      const { backend, repo: target } = resolved.ctx;

      logDebugEvent('forge_pr_threads.target', { backend, repo: target });

      if (backend === 'gitlab') return await getGitlabMrThreads(target!, pr, includeResolved, cwd);
      if (backend !== 'github') return 'Forgejo review threads are not supported yet.';

      const { threads, hiddenResolved, totalThreads } = await listGhReviewThreads(
        target!,
        pr,
        includeResolved,
        cwd
      );
      logDebugEvent('forge_pr_threads.done', { pr, threads: threads.length, hiddenResolved });
      return formatGhThreads(pr, threads, hiddenResolved, totalThreads);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logDebugEvent('forge_pr_threads.error', { error: msg });
      return `Error reading review threads: ${msg}`;
    }
  },
});
