// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { formatCommentBlock, sortCommentsAscending } from '../lib/comment-text';
import {
  forgejoApi,
  getForgejoConfig,
  getForgejoRepo,
} from '../lib/forgejo-utils';
import { logDebugEvent } from '../lib/debug-logger';

// ────────────────────────────────────────────────────────────────
// Output formatting
// ────────────────────────────────────────────────────────────────

/**
 * Newest `limit` comments in chronological order, each as `  2026-06-10 alice:`
 * followed by its full body indented below (#128: never truncated). Pure — exported for testing.
 */
export function formatForgejoIssueComments(raw: unknown, issue: number, limit: number): string {
  const all = sortCommentsAscending(Array.isArray(raw) ? raw : []);
  if (all.length === 0) return `FORGEJO COMMENTS — #${issue} — none`;

  const shown = all.slice(-limit);
  const header =
    shown.length < all.length
      ? `FORGEJO COMMENTS — #${issue} — last ${shown.length} of ${all.length}`
      : `FORGEJO COMMENTS — #${issue} — ${all.length}`;

  const lines = shown.map((c: any) => {
    const date = typeof c.created_at === 'string' ? c.created_at.slice(0, 10) : '????-??-??';
    const author = c.user?.login ?? 'unknown';
    return formatCommentBlock(`  ${date} ${author}`, typeof c.body === 'string' ? c.body : '');
  });

  return [header, '', ...lines].join('\n');
}

/** List comments on a Forgejo issue/PR (repo already resolved). */
export async function listForgejoIssueComments(repo: string, issueNum: number, limit: number, cwd: string): Promise<string> {
  const cfg = getForgejoConfig(cwd);
  if (!cfg.ok) return cfg.message;
  const result = await forgejoApi(`/repos/${repo}/issues/${issueNum}/comments`, cfg.config);
  if (!result.ok) return `Error reading comments on #${issueNum}: ${result.error}`;
  return formatForgejoIssueComments(result.data, issueNum, limit);
}

// ────────────────────────────────────────────────────────────────
// Tool definition
// ────────────────────────────────────────────────────────────────

export const forgejoIssueCommentsTool = tool({
  description:
    'Read the comments on a Forgejo issue or PR: each comment as a date/author line followed by its full text (never truncated), newest N. Use forgejo_issue_view for the issue itself.',

  args: {
    issue: tool.schema.number().describe('Issue or PR number'),
    limit: tool.schema
      .number()
      .optional()
      .describe('How many of the most recent comments to show (default: 10)'),
  },

  async execute(args, ctx) {
    const issueNum = args.issue as number;
    const limit = Math.max(1, (args.limit as number | undefined) ?? 10);
    const cwd = ctx.directory;

    logDebugEvent('forgejo_issue_comments.start', { issue: issueNum, limit });

    try {
      const repo = await getForgejoRepo(cwd);
      if (!repo) return 'Could not determine Forgejo repository from origin remote.';

      logDebugEvent('forgejo_issue_comments.done', { issue: issueNum });
      return listForgejoIssueComments(repo, issueNum, limit, cwd);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logDebugEvent('forgejo_issue_comments.error', { error: msg });
      return `Error reading comments: ${msg}`;
    }
  },
});
