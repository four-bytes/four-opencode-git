// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { resolveForgeContext, type Backend } from '../lib/forge-resolver';
import { resolveGhReviewThread } from '../lib/gh-reviews';
import { logDebugEvent } from '../lib/debug-logger';
import { getGitLabConfig } from '../lib/gitlab-utils';
import { resolveGitlabThread } from '../lib/gitlab-discussions';

export const forgePrResolveThreadTool = tool({
  description:
    'Resolve one inline review thread by its thread id (from forge_pr_threads) so a branch ruleset that requires review-thread resolution stops blocking the merge. Mutating: GitHub resolves the thread for every participant. Reports the isResolved state GitHub returns afterwards instead of assuming success. On GitLab pass the merge request number as pr and the discussion id from forge_pr_threads as threadId (PUT .../discussions/{id}?resolved=true). Detects GitHub/GitLab from the origin remote (override with backend); Forgejo has no thread resolution API yet.',
  args: {
    threadId: tool.schema
      .string()
      .describe('Review thread id, as printed by forge_pr_threads: PRRT_kwDO… on GitHub, the discussion id on GitLab (then pr is required)'),
    pr: tool.schema
      .number()
      .optional()
      .describe('Merge request number (!N); required on GitLab, ignored on GitHub'),
    repo: tool.schema.string().optional().describe('Repo in owner/repo format (overrides detection target)'),
    backend: tool.schema.enum(['github', 'gitlab', 'forgejo']).describe('Force a backend').optional(),
  },
  async execute(args, ctx) {
    const threadId = args.threadId as string;
    const repo = args.repo as string | undefined;
    const backendOverride = args.backend as Backend | undefined;
    const cwd = ctx.directory;

    logDebugEvent('forge_pr_resolve_thread.start', { threadId });

    try {
      const resolved = await resolveForgeContext(cwd, { backend: backendOverride, repo });
      if (!resolved.ok) return resolved.message;
      const { backend, repo: target } = resolved.ctx;

      logDebugEvent('forge_pr_resolve_thread.target', { backend });

      if (backend === 'gitlab') {
        const pr = args.pr as number | undefined;
        if (pr == null) return 'GitLab needs the merge request number: pass pr (the !N of the MR).';
        const cfg = getGitLabConfig(cwd);
        if (!cfg.ok) return cfg.message;
        const result = await resolveGitlabThread(target!, pr, threadId, cfg.config);
        if (!result.ok) return `Error resolving review thread: ${result.error}`;
        logDebugEvent('forge_pr_resolve_thread.done', { threadId, isResolved: result.isResolved });
        return result.isResolved
          ? `✓ Discussion ${threadId} on MR !${pr} is resolved (resolved=true).`
          : `✗ Discussion ${threadId} on MR !${pr} is still unresolved — it still blocks the merge.`;
      }
      if (backend !== 'github') return 'Forgejo review-thread resolution is not supported yet.';

      const result = await resolveGhReviewThread(threadId, cwd);
      logDebugEvent('forge_pr_resolve_thread.done', { ...result });
      return result.isResolved
        ? `✓ Review thread ${result.threadId} is resolved (isResolved=true).`
        : `✗ Review thread ${result.threadId} is still unresolved (isResolved=false) — it still blocks the merge.`;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logDebugEvent('forge_pr_resolve_thread.error', { error: msg });
      return `Error resolving review thread: ${msg}`;
    }
  },
});
