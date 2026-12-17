// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { getGitLabConfig, getGitLabProjectId, gitlabApi } from '../lib/gitlab-utils';
import { logDebugEvent } from '../lib/debug-logger';
import { formatGitlabReviewLines, gitlabProjectPath } from '../lib/gitlab-discussions';
import { fetchGitlabMergeAccess, formatGitlabMergeAccessLine } from '../lib/gitlab-permissions';

// ────────────────────────────────────────────────────────────────
// Core — reusable, takes an already-resolved project id
// ────────────────────────────────────────────────────────────────

/** Single-MR status. `projectId` is the url-encoded group/project, `iid` the `!number`. */
export async function getGitlabMrStatus(
  projectId: string,
  iid: number,
  cwd: string
): Promise<string> {
  const cfg = getGitLabConfig(cwd);
  if (!cfg.ok) return cfg.message;

  const project = gitlabProjectPath(projectId);
  const result = await gitlabApi(`projects/${project}/merge_requests/${iid}`, cfg.config);

  if (!result.ok) return `Failed to get MR: ${result.error}`;

  const approvals = await gitlabApi(`projects/${project}/merge_requests/${iid}/approvals`, cfg.config);

  const mr = result.data;
  const projectResult = await gitlabApi(`projects/${project}`, cfg.config);
  const mergeAccess = await fetchGitlabMergeAccess(
    project,
    mr?.target_branch,
    projectResult.ok ? projectResult.data : null,
    cfg.config
  );
  const lines = [
    `MR !${mr.iid}: ${mr.title}`,
    `  State:     ${mr.state}`,
    `  Mergeable: ${mr.merge_status}`,
    `  ${formatGitlabMergeAccessLine(mergeAccess)}`,
    `  Source:    ${mr.source_branch} → ${mr.target_branch}`,
    `  Author:    ${mr.author?.name || 'unknown'}`,
    ...formatGitlabReviewLines(mr, approvals.ok ? approvals.data : null),
    mr.web_url ? `  URL:       ${mr.web_url}` : '',
  ];
  return lines.filter(Boolean).join('\n');
}

// ────────────────────────────────────────────────────────────────
// Tool definition
// ────────────────────────────────────────────────────────────────

export const gitlabMrStatusTool = tool({
  description: 'Check GitLab merge request status — state, mergeability, blocking threads, reviewers, approvals.',

  args: {
    mrIid: tool.schema
      .number()
      .optional()
      .describe('MR internal ID (!number). If omitted, lists all open MRs for the project.'),
  },

  async execute(args, ctx) {
    const { mrIid } = args;

    logDebugEvent('gitlab_mr_status.start', { mrIid });

    try {
      const projectId = await getGitLabProjectId(ctx.directory);
      if (!projectId) return 'Could not determine GitLab project ID.';

      if (mrIid) {
        // Single MR
        return await getGitlabMrStatus(projectId, mrIid, ctx.directory);
      } else {
        // List open MRs
        const cfg = getGitLabConfig(ctx.directory);
        if (!cfg.ok) return cfg.message;

        const result = await gitlabApi(
          `projects/${projectId}/merge_requests?state=opened&per_page=10`,
          cfg.config
        );

        if (!result.ok) return `Failed to list MRs: ${result.error}`;

        const mrs = result.data as any[];
        if (!mrs || mrs.length === 0) return 'No open merge requests.';

        const lines = [`${mrs.length} open MR(s):`];
        for (const mr of mrs) {
          lines.push(
            `  !${mr.iid}: ${mr.title} [${mr.merge_status}] (${mr.source_branch} → ${mr.target_branch})`
          );
        }
        return lines.join('\n');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return `Error: ${msg}`;
    }
  },
});
