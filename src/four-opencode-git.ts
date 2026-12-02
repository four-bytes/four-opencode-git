// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import type { Plugin as V1Plugin, ToolDefinition } from '@opencode-ai/plugin';
import { Plugin } from '@opencode/plugin';
import { toV2Registration } from './lib/v2-adapter';
import type { V2ToolEditor } from './lib/v2-adapter';
import { gitDiffTool } from './tools/git-diff';
import { gitStatusTool } from './tools/git-status';
import { gitLogStructuredTool } from './tools/git-log-structured';
import { gitAnalyze } from './tools/git-analyze';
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
import { forgeIssueCreateTool } from './tools/forge-issue-create';
import { forgeIssueCloseTool } from './tools/forge-issue-close';
import { forgeIssueGetTool } from './tools/forge-issue-get';
import { forgeIssueCommentListTool } from './tools/forge-issue-comment-list';
import { forgeIssueCommentCreateTool } from './tools/forge-issue-comment-create';
import { forgePrCreateTool } from './tools/forge-pr-create';
import { forgePrStatusTool } from './tools/forge-pr-status';
import { forgePrCommentsTool } from './tools/forge-pr-comments';
import { forgePrReviewTool } from './tools/forge-pr-review';
import { forgePrMergeTool } from './tools/forge-pr-merge';
import { forgePrCloseTool } from './tools/forge-pr-close';
import { forgeLabelListTool } from './tools/forge-label-list';
import { forgeLabelCreateTool } from './tools/forge-label-create';
import { forgeLabelApplyTool } from './tools/forge-label-apply';
import { forgeLabelRemoveTool } from './tools/forge-label-remove';
import { forgeReactionAddTool } from './tools/forge-reaction-add';
import { forgeReactionListTool } from './tools/forge-reaction-list';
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
import { setPluginClient, setPluginLogger } from './lib/plugin-log';
import { logDebugEvent } from './lib/debug-logger';
import { IssueSliceLayer } from './layers/issue-slice';

const PLUGIN_ID = 'four-opencode-git';

// Provider-specific tools that DUPLICATE forge_* / issue_list are legacy: off by
// default, re-enabled with FOUR_GIT_LEGACY_TOOLS=1. Use the forge_* tools instead.
// Provider-only tools with no forge_* equivalent stay always-on (see below).
function legacyToolsEnabled(): boolean {
  return process.env.FOUR_GIT_LEGACY_TOOLS === '1';
}

/**
 * The single source of truth for tool names and implementations. Both the V1
 * `tool` map and the V2 `ctx.tool.transform` registration are built from this.
 */
function buildToolMap(legacyEnabled: boolean): Record<string, ToolDefinition> {
  return {
    // ── Always on: git core, forge-agnostic dispatchers ──
    git_diff: gitDiffTool,
    git_status: gitStatusTool,
    git_log_structured: gitLogStructuredTool,
    git_analyze: gitAnalyze,
    issue_list: issueListTool,
    forge_issue_close: forgeIssueCloseTool,
    forge_issue_create: forgeIssueCreateTool,
    forge_issue_get: forgeIssueGetTool,
    forge_issue_comment_list: forgeIssueCommentListTool,
    forge_issue_comment_create: forgeIssueCommentCreateTool,
    forge_pr_create: forgePrCreateTool,
    forge_pr_status: forgePrStatusTool,
    forge_pr_comments: forgePrCommentsTool,
    forge_pr_review: forgePrReviewTool,
    forge_pr_merge: forgePrMergeTool,
    forge_pr_close: forgePrCloseTool,
    forge_label_list: forgeLabelListTool,
    forge_label_create: forgeLabelCreateTool,
    forge_label_apply: forgeLabelApplyTool,
    forge_label_remove: forgeLabelRemoveTool,
    forge_reaction_add: forgeReactionAddTool,
    forge_reaction_list: forgeReactionListTool,

    // ── Always on: provider-specific tools with no forge_* equivalent ──
    gh_bot_review: ghBotReviewTool,
    gh_branch_cleanup: ghBranchCleanupTool,
    gh_release_info: ghReleaseInfoTool,
    gh_pr_comment: ghPrCommentTool,
    gh_issue_edit: ghIssueEditTool,
    forgejo_repo_list: forgejoRepoListTool,
    forgejo_repo_create: forgejoRepoCreateTool,
    forgejo_repo_archive: forgejoRepoArchiveTool,
    gitlab_mr_comment: gitlabMrCommentTool,

    // ── Legacy profile: provider-specific duplicates of forge_* / issue_list ──
    ...(legacyEnabled
      ? {
          gh_issue_list: ghIssueListTool,
          gh_issue_close: ghIssueCloseTool,
          gh_issue_create: ghIssueCreateTool,
          gh_pr_status: ghPrStatusTool,
          gh_pr_create: ghPrCreateTool,
          gh_pr_comments: ghPrCommentsTool,
          gh_pr_review: ghPrReviewTool,
          gh_pr_merge: ghPrMergeTool,
          gh_pr_close: ghPrCloseTool,
          gh_issue_view: ghIssueViewTool,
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

// ────────────────────────────────────────────────────────────────
// V2 (Promise plugin API)
// ────────────────────────────────────────────────────────────────

const v2Plugin = Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    // V2 has no `client.app.log` (`App` is only `{ name, version, channel }`)
    // and console output in plugin mode breaks the TUI. Diagnostics go to the
    // plugin's JSONL debug channel instead
    // (~/.cache/opencode/four-opencode-git/debug-YYYY-MM-DD.jsonl, CC_DEBUG=true).
    setPluginClient(undefined);
    setPluginLogger((level, message) => {
      logDebugEvent('plugin.warn', { level, message });
    });

    const directory = ctx.location.directory;
    const toolMap = buildToolMap(legacyToolsEnabled());

    await ctx.tool.transform((editor) => {
      const v2Editor = editor as unknown as V2ToolEditor;
      for (const [name, def] of Object.entries(toolMap)) {
        v2Editor.add(toV2Registration(name, def, directory));
      }
    });

    const issueSlice = new IssueSliceLayer();
    await ctx.session.hook('context', async (event) => {
      try {
        const content = await issueSlice.generate();
        if (content.content.trim()) {
          event.system.push({ type: 'text', text: content.content });
        }
      } catch {
        // non-blocking
      }
    });
  },
});

// ────────────────────────────────────────────────────────────────
// V1 (object entrypoint, OpenCode >= 1.18.29)
// ────────────────────────────────────────────────────────────────

const server: V1Plugin = async (ctx) => {
  // A prior V2 setup may have installed a console logger; V1 must stay console-free.
  setPluginLogger(undefined);
  setPluginClient(ctx?.client);
  const issueSlice = new IssueSliceLayer();

  return {
    'experimental.chat.system.transform': async (_input: unknown, output: { system: string[] }) => {
      try {
        const content = await issueSlice.generate();
        if (content.content.trim()) output.system.push(content.content);
      } catch {
        // non-blocking
      }
    },
    tool: buildToolMap(legacyToolsEnabled()),
  };
};

// One default export: V2 calls `setup`, V1 (>= 1.18.29) calls `server`.
const FourOpencodeGit = {
  ...v2Plugin,
  server,
};

export default FourOpencodeGit;
