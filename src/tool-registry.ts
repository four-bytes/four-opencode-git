// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * The tool map, extracted from the plugin entry so a second consumer can read
 * it without loading the opencode V2 runtime (`@opencode/plugin`). Extracted for
 * four-bytes/four-opencode-plugins#95 — the MCP entry (`src/mcp.ts`) must not
 * pull plugin-runtime code into a process whose stdout is a JSON-RPC channel.
 * Behaviour is unchanged: `src/four-opencode-git.ts` imports from here.
 */

import type { ToolDefinition } from '@opencode-ai/plugin';
import { gitDiffTool } from './tools/git-diff';
import { gitStatusTool } from './tools/git-status';
import { gitLogStructuredTool } from './tools/git-log-structured';
import { gitAnalyze } from './tools/git-analyze';
import { gitFetchTool } from './tools/git-fetch';
import { gitPullTool } from './tools/git-pull';
import { gitBranchTool } from './tools/git-branch';
import { gitWorktreeTool } from './tools/git-worktree';
import { gitCommitTool } from './tools/git-commit';
import { gitMergeTool } from './tools/git-merge';
import { gitPushTool } from './tools/git-push';
import { gitPostMergeCleanupTool } from './tools/git-post-merge-cleanup';
import { forgeBranchCleanupTool } from './tools/forge-branch-cleanup';
import { ghIssueListTool } from './tools/gh-issue-list';
import { ghIssueCloseTool } from './tools/gh-issue-close';
import { ghIssueCreateTool } from './tools/gh-issue-create';
import { ghPrStatusTool } from './tools/gh-pr-status';
import { ghBranchCleanupTool } from './tools/gh-branch-cleanup';
import { ghReleaseInfoTool } from './tools/gh-release-info';
import { ghPrCreateTool } from './tools/gh-pr-create';
import { ghPrCommentTool } from './tools/gh-pr-comment';
import { ghPrCommentsTool } from './tools/gh-pr-comments';
import { ghPrReviewTool } from './tools/gh-pr-review';
import { ghPrMergeTool } from './tools/gh-pr-merge';
import { ghPrCloseTool } from './tools/gh-pr-close';
import { ghIssueEditTool } from './tools/gh-issue-edit';
import { ghIssueViewTool } from './tools/gh-issue-view';
import { ghBotReviewTool } from './tools/gh-bot-review';
import { gitlabMrCreateTool } from './tools/gitlab-mr-create';
import { gitlabMrCommentTool } from './tools/gitlab-mr-comment';
import { gitlabMrStatusTool } from './tools/gitlab-mr-status';
import { gitlabIssueListTool } from './tools/gitlab-issue-list';
import { issueListTool } from './tools/issue-list';
import { forgeIssueEditTool } from './tools/forge-issue-edit';
import { forgeIssueCreateTool } from './tools/forge-issue-create';
import { forgeIssueCloseTool } from './tools/forge-issue-close';
import { forgeIssueGetTool } from './tools/forge-issue-get';
import { forgeIssueCommentListTool } from './tools/forge-issue-comment-list';
import { forgeIssueCommentCreateTool } from './tools/forge-issue-comment-create';
import { forgePrCreateTool } from './tools/forge-pr-create';
import { forgePrStatusTool } from './tools/forge-pr-status';
import { forgePrCommentsTool } from './tools/forge-pr-comments';
import { forgePrThreadsTool } from './tools/forge-pr-threads';
import { forgePrResolveThreadTool } from './tools/forge-pr-resolve-thread';
import { forgePrReplyThreadTool } from './tools/forge-pr-reply-thread';
import { forgePrReviewTool } from './tools/forge-pr-review';
import { forgePrMergeTool } from './tools/forge-pr-merge';
import { forgePrCloseTool } from './tools/forge-pr-close';
import { forgePrWaitReviewTool } from './tools/forge-pr-wait-review';
import { forgeLabelListTool } from './tools/forge-label-list';
import { forgeLabelCreateTool } from './tools/forge-label-create';
import { forgeLabelApplyTool } from './tools/forge-label-apply';
import { forgeLabelRemoveTool } from './tools/forge-label-remove';
import { forgeReactionAddTool } from './tools/forge-reaction-add';
import { forgeReactionListTool } from './tools/forge-reaction-list';
import { forgeWorkflowDispatchTool } from './tools/forge-workflow-dispatch';
import { forgeCiRunsTool } from './tools/forge-ci-runs';
import { forgeCiLogTool } from './tools/forge-ci-log';
import { forgeCiRetryTool } from './tools/forge-ci-retry';
import { forgeMilestoneListTool } from './tools/forge-milestone-list';
import { forgeMilestoneCreateTool } from './tools/forge-milestone-create';
import { forgeMilestoneEditTool } from './tools/forge-milestone-edit';
import { forgejoIssueListTool } from './tools/forgejo-issue-list';
import { forgejoIssueViewTool } from './tools/forgejo-issue-view';
import { forgejoIssueCloseTool } from './tools/forgejo-issue-close';
import { forgejoPrStatusTool } from './tools/forgejo-pr-status';
import { forgejoIssueCreateTool } from './tools/forgejo-issue-create';
import { forgejoIssueCommentTool } from './tools/forgejo-issue-comment';
import { forgejoIssueCommentsTool } from './tools/forgejo-issue-comments';
import { forgejoPrCreateTool } from './tools/forgejo-pr-create';
import { forgejoPrMergeTool } from './tools/forgejo-pr-merge';
import { forgejoPrCloseTool } from './tools/forgejo-pr-close';
import { forgejoPrCommentsTool } from './tools/forgejo-pr-comments';
import { forgejoRepoListTool } from './tools/forgejo-repo-list';
import { forgejoRepoCreateTool } from './tools/forgejo-repo-create';
import { forgejoRepoArchiveTool } from './tools/forgejo-repo-archive';


// Provider-specific tools that DUPLICATE forge_* / issue_list are legacy: off by
// default, re-enabled with FOUR_GIT_LEGACY_TOOLS=1. Use the forge_* tools instead.
// Provider-only tools with no forge_* equivalent stay always-on (see below).
export function legacyToolsEnabled(): boolean {
  return process.env.FOUR_GIT_LEGACY_TOOLS === '1';
}

/**
 * The single source of truth for tool names and implementations. Both the V1
 * `tool` map and the V2 `ctx.tool.transform` registration are built from this.
 */
export function buildToolMap(legacyEnabled: boolean): Record<string, ToolDefinition> {
  return {
    // ── Always on: git core, forge-agnostic dispatchers ──
    git_diff: gitDiffTool,
    git_status: gitStatusTool,
    git_log_structured: gitLogStructuredTool,
    git_analyze: gitAnalyze,
    git_fetch: gitFetchTool,
    git_pull: gitPullTool,
    git_branch: gitBranchTool,
    git_worktree: gitWorktreeTool,
    git_commit: gitCommitTool,
    git_merge: gitMergeTool,
    git_push: gitPushTool,
    git_post_merge_cleanup: gitPostMergeCleanupTool,
    issue_list: issueListTool,
    forge_issue_close: forgeIssueCloseTool,
    forge_issue_create: forgeIssueCreateTool,
    forge_issue_edit: forgeIssueEditTool,
    forge_issue_get: forgeIssueGetTool,
    forge_issue_comment_list: forgeIssueCommentListTool,
    forge_issue_comment_create: forgeIssueCommentCreateTool,
    forge_pr_create: forgePrCreateTool,
    forge_pr_status: forgePrStatusTool,
    forge_pr_comments: forgePrCommentsTool,
    forge_pr_threads: forgePrThreadsTool,
    forge_pr_resolve_thread: forgePrResolveThreadTool,
    forge_pr_reply_thread: forgePrReplyThreadTool,
    forge_pr_review: forgePrReviewTool,
    forge_pr_merge: forgePrMergeTool,
    forge_pr_close: forgePrCloseTool,
    forge_pr_wait_review: forgePrWaitReviewTool,
    forge_label_list: forgeLabelListTool,
    forge_label_create: forgeLabelCreateTool,
    forge_label_apply: forgeLabelApplyTool,
    forge_label_remove: forgeLabelRemoveTool,
    forge_reaction_add: forgeReactionAddTool,
    forge_reaction_list: forgeReactionListTool,
    forge_workflow_dispatch: forgeWorkflowDispatchTool,
    forge_ci_runs: forgeCiRunsTool,
    forge_ci_log: forgeCiLogTool,
    forge_ci_retry: forgeCiRetryTool,
    forge_milestone_list: forgeMilestoneListTool,
    forge_milestone_create: forgeMilestoneCreateTool,
    forge_milestone_edit: forgeMilestoneEditTool,
    forge_branch_cleanup: forgeBranchCleanupTool,

    // ── Always on: provider-specific tools with no forge_* equivalent ──
    gh_bot_review: ghBotReviewTool,
    gh_release_info: ghReleaseInfoTool,
    gh_pr_comment: ghPrCommentTool,
    forgejo_repo_list: forgejoRepoListTool,
    forgejo_repo_create: forgejoRepoCreateTool,
    forgejo_repo_archive: forgejoRepoArchiveTool,
    gitlab_mr_comment: gitlabMrCommentTool,

    // ── Legacy profile: provider-specific duplicates of forge_* / issue_list ──
    ...(legacyEnabled
      ? {
          gh_issue_list: ghIssueListTool,
          gh_branch_cleanup: ghBranchCleanupTool, // GitHub-only predecessor of forge_branch_cleanup
          gh_issue_close: ghIssueCloseTool,
          gh_issue_create: ghIssueCreateTool,
          gh_pr_status: ghPrStatusTool,
          gh_pr_create: ghPrCreateTool,
          gh_pr_comments: ghPrCommentsTool,
          gh_pr_review: ghPrReviewTool,
          gh_pr_merge: ghPrMergeTool,
          gh_pr_close: ghPrCloseTool,
          gh_issue_view: ghIssueViewTool,
          gh_issue_edit: ghIssueEditTool,
          gitlab_mr_create: gitlabMrCreateTool,
          gitlab_mr_status: gitlabMrStatusTool,
          gitlab_issue_list: gitlabIssueListTool,
          forgejo_issue_list: forgejoIssueListTool,
          forgejo_issue_view: forgejoIssueViewTool,
          forgejo_issue_close: forgejoIssueCloseTool,
          forgejo_issue_create: forgejoIssueCreateTool,
          forgejo_issue_comment: forgejoIssueCommentTool,
          forgejo_issue_comments: forgejoIssueCommentsTool,
          forgejo_pr_status: forgejoPrStatusTool,
          forgejo_pr_create: forgejoPrCreateTool,
          forgejo_pr_merge: forgejoPrMergeTool,
          forgejo_pr_close: forgejoPrCloseTool,
          forgejo_pr_comments: forgejoPrCommentsTool,
        }
      : {}),
  };
}
