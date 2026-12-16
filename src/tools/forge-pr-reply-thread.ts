// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { resolveForgeContext, type Backend } from '../lib/forge-resolver';
import { replyToGhReviewThread } from '../lib/gh-reviews';
import { logDebugEvent } from '../lib/debug-logger';
import { getGitLabConfig } from '../lib/gitlab-utils';
import { replyGitlabThread } from '../lib/gitlab-discussions';

export const forgePrReplyThreadTool = tool({
  description:
    'Reply inside an existing inline review thread (REST POST /pulls/{pr}/comments/{commentId}/replies) — the first half of the reply-then-resolve workflow; the body is a tool argument, no shell. Replying does NOT resolve the thread, use forge_pr_resolve_thread afterwards. commentId must be the **first** (top-level) comment id of the thread — the `reply target` printed by forge_pr_threads; replies to replies are not supported by the GitHub API. On GitLab commentId is the discussion id printed by forge_pr_threads (POST .../discussions/{id}/notes). Detects GitHub/GitLab from the origin remote (override with backend); Forgejo is not supported yet.',
  args: {
    pr: tool.schema.number().describe('PR number (GitLab: merge request !N) the thread belongs to'),
    commentId: tool.schema
      .string()
      .describe(
        'GitHub: first (top-level) comment id of the thread — the `reply target` printed by forge_pr_threads; replies to replies are rejected by the API. GitLab: the discussion id printed by forge_pr_threads.'
      ),
    body: tool.schema.string().describe('Reply text (markdown)'),
    repo: tool.schema.string().optional().describe('Repo in owner/repo format (overrides detection target)'),
    backend: tool.schema.enum(['github', 'gitlab', 'forgejo']).describe('Force a backend').optional(),
  },
  async execute(args, ctx) {
    const pr = args.pr as number;
    const commentId = args.commentId as string;
    const body = args.body as string;
    const repo = args.repo as string | undefined;
    const backendOverride = args.backend as Backend | undefined;
    const cwd = ctx.directory;

    logDebugEvent('forge_pr_reply_thread.start', { pr, commentId, bodyLength: body.length });

    try {
      const resolved = await resolveForgeContext(cwd, { backend: backendOverride, repo });
      if (!resolved.ok) return resolved.message;
      const { backend, repo: target } = resolved.ctx;

      logDebugEvent('forge_pr_reply_thread.target', { backend, repo: target });

      if (backend === 'gitlab') {
        const cfg = getGitLabConfig(cwd);
        if (!cfg.ok) return cfg.message;
        const reply = await replyGitlabThread(target!, pr, commentId, body, cfg.config);
        if (!reply.ok) return `Error replying to review thread: ${reply.error}`;
        logDebugEvent('forge_pr_reply_thread.done', { commentId: reply.noteId });
        return `✓ Reply posted on MR !${pr} as note ${reply.noteId} in discussion ${commentId}. The thread stays open until forge_pr_resolve_thread is called.`;
      }
      if (backend !== 'github') return 'Forgejo review-thread replies are not supported yet.';

      const reply = await replyToGhReviewThread(target!, pr, commentId, body, cwd);
      logDebugEvent('forge_pr_reply_thread.done', { commentId: reply.commentId });
      const url = reply.url ? ` ${reply.url}` : '';
      return `✓ Reply posted on PR #${pr} as comment ${reply.commentId}.${url} The thread stays open until forge_pr_resolve_thread is called.`;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logDebugEvent('forge_pr_reply_thread.error', { error: msg });
      return `Error replying to review thread: ${msg}`;
    }
  },
});
