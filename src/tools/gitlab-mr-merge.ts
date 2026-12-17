// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { logDebugEvent } from '../lib/debug-logger';
import {
  fetchGitlabDiscussions,
  formatGitlabThreadLine,
  gitlabProjectPath,
  mapGitlabThreads,
  openHumanThreads,
} from '../lib/gitlab-discussions';
import { getGitLabConfig, gitlabApi, type GitLabConfig } from '../lib/gitlab-utils';
import {
  fetchGitlabMergeAccess,
  formatGitlabMergePermissionFailure,
  gitlabMergeAccessRefusal,
  type GitlabMergeAccess,
} from '../lib/gitlab-permissions';

const METHODS = ['squash', 'merge', 'fast-forward-only'] as const;
export type GitlabMergeMethod = (typeof METHODS)[number];

/** Pre-merge refusal from the MR and project settings, or null when it may be merged. Pure — exported for testing. */
export function gitlabPreMergeRefusal(mr: any, project: any = {}): string | null {
  const n = mr?.iid ?? mr?.number;
  if (mr?.state === 'merged') return `MR !${n} is already merged. Nothing to do.`;
  if (mr?.state !== 'opened') return `✗ MR !${n} is ${mr?.state ?? 'not open'} — not merged.`;

  const needsRebase =
    mr?.detailed_merge_status === 'need_rebase' ||
    (mr?.detailed_merge_status == null &&
      mr?.merge_status === 'cannot_be_merged' &&
      mr?.has_conflicts !== true &&
      (project?.merge_method === 'ff' || project?.merge_method === 'rebase_merge'));
  if (mr?.has_conflicts === true || mr?.detailed_merge_status === 'conflict') {
    return `✗ MR !${n} has merge conflicts — rebase on ${mr?.target_branch ?? 'base'} and push first.`;
  }
  if (
    mr?.merge_status === 'cannot_be_merged' &&
    mr?.detailed_merge_status == null &&
    !needsRebase &&
    mr?.has_conflicts !== false
  ) {
    return `✗ MR !${n} has merge conflicts — rebase on ${mr?.target_branch ?? 'base'} and push first.`;
  }

  if (
    project?.only_allow_merge_if_all_discussions_are_resolved === true &&
    mr?.blocking_discussions_resolved === false
  ) {
    return `✗ MR !${n} not merged: the GitLab project requires all threads resolved — resolve open discussions with forge_pr_resolve_thread or in the GitLab UI.`;
  }
  if (mr?.detailed_merge_status === 'discussions_not_resolved') {
    return `✗ MR !${n} not merged: unresolved discussions — resolve them with forge_pr_resolve_thread or in the GitLab UI.`;
  }

  const pipelineStatus = mr?.head_pipeline?.status;
  if (
    mr?.detailed_merge_status === 'ci_must_pass' ||
    (project?.only_allow_merge_if_pipeline_succeeds === true &&
      typeof pipelineStatus === 'string' &&
      pipelineStatus !== 'success' &&
      pipelineStatus !== 'skipped')
  ) {
    const detail = pipelineStatus ? ` (head pipeline: ${pipelineStatus})` : '';
    return `✗ MR !${n} not merged: the GitLab project requires a successful pipeline${detail}.`;
  }
  if (mr?.detailed_merge_status === 'ci_still_running') {
    return `✗ MR !${n} not merged: the pipeline is still running — wait for it to succeed.`;
  }
  return null;
}

/** Whether a fast-forward / semi-linear merge needs a rebase first. Pure — exported for testing. */
export function gitlabNeedsRebase(mr: any, project: any): boolean {
  if (mr?.detailed_merge_status === 'need_rebase') return true;
  if (
    mr?.detailed_merge_status == null &&
    mr?.merge_status === 'cannot_be_merged' &&
    mr?.has_conflicts !== true &&
    (project?.merge_method === 'ff' || project?.merge_method === 'rebase_merge')
  ) {
    return true;
  }
  return false;
}

/** Squash refusal mapped from the project setting ("Do not allow"). Pure — exported for testing. */
export function gitlabSquashRefusal(n: number, method: string, project: any): string | null {
  if (method !== 'squash') return null;
  if (project?.squash_option === 'never') {
    return `✗ MR !${n} not merged: the GitLab project does not allow squash ("Do not allow") — use method "merge" or change Settings → Merge requests → Squash commits.`;
  }
  return null;
}

/** Fast-forward-only refusal when the project merge method is not ff. Pure — exported for testing. */
export function gitlabFastForwardRefusal(n: number, method: string, project: any): string | null {
  if (method !== 'fast-forward-only') return null;
  if (project?.merge_method !== 'ff') {
    return `✗ MR !${n} not merged: fast-forward-only needs the project merge method "Fast-forward merge" (project uses "${project?.merge_method ?? 'unknown'}") — use method "merge" or change Settings → Merge requests → Merge method.`;
  }
  return null;
}

/** Map a failed merge call to one line. Pure — exported for testing. */
export function formatGitlabMergeError(
  n: number,
  method: string,
  status: number,
  error?: string,
  permission?: GitlabMergeAccess | null
): string {
  if (status === 401 || status === 403) {
    return formatGitlabMergePermissionFailure(n, status, permission);
  }
  const detail = error ? `: ${error}` : '';
  const lower = (error ?? '').toLowerCase();
  if (lower.includes('squash')) {
    return `✗ GitLab refused the merge of !${n} (${status}${detail}): squash is not allowed by the project — use method "merge" or change the project squash setting.`;
  }
  if (lower.includes('rebase') || lower.includes('fast-forward') || lower.includes('fast forward')) {
    return `✗ Merge of !${n} needs a rebase before it can be merged (${status}${detail}) — re-run with rebase=true or rebase on the target and push.`;
  }
  if (lower.includes('pipeline')) {
    return `✗ Merge of !${n} refused (${status}${detail}) — the project requires a successful pipeline.`;
  }
  if (lower.includes('discussion') || lower.includes('thread')) {
    return `✗ Merge of !${n} refused (${status}${detail}) — the project requires all threads resolved.`;
  }
  if (status === 409) {
    return `✗ Merge of !${n} conflicted (409${detail}) — the head moved or the branch has conflicts. Re-check with forge_pr_status.`;
  }
  if (status === 405 || status === 406) {
    return `✗ GitLab refused the merge of !${n} (${status}${detail}). Check that the project allows "${method}" merges, that required approvals/threads/pipelines are met, and that the MR is not a draft.`;
  }
  return `✗ Merge of !${n} failed (HTTP ${status}${detail}).`;
}

async function fetchGitlabMr(
  project: string,
  iid: number,
  config: GitLabConfig
): Promise<{ ok: true; mr: any } | { ok: false; message: string }> {
  const result = await gitlabApi(`projects/${project}/merge_requests/${iid}`, config);
  if (!result.ok) return { ok: false, message: `Failed to get MR !${iid}: ${result.error}` };
  return { ok: true, mr: result.data };
}

// ────────────────────────────────────────────────────────────────
// Core — reusable, takes an already-resolved project id
// ────────────────────────────────────────────────────────────────

/** Gate + merge a GitLab MR via the API. */
export async function mergeGitlabMr(
  projectId: string,
  iid: number,
  method: string,
  title: string | undefined,
  message: string | undefined,
  deleteBranch: boolean,
  cwd: string,
  rebase = false
): Promise<string> {
  const cfg = getGitLabConfig(cwd);
  if (!cfg.ok) return cfg.message;
  const config = cfg.config;
  const project = gitlabProjectPath(projectId);

  const first = await fetchGitlabMr(project, iid, config);
  if (!first.ok) return first.message;
  let mr = first.mr;

  const projResult = await gitlabApi(`projects/${project}`, config);
  if (!projResult.ok) return `Failed to get GitLab project settings: ${projResult.error}`;
  const settings = projResult.data ?? {};

  let refusal = gitlabPreMergeRefusal(mr, settings);
  if (refusal) return refusal;

  // The token role must meet the target branch's protected-branch merge access.
  const mergeAccess = await fetchGitlabMergeAccess(project, mr?.target_branch, settings, config);
  const accessRefusal = gitlabMergeAccessRefusal(iid, mergeAccess);
  if (accessRefusal) return accessRefusal;

  // An open human thread blocks the merge regardless of project settings. If the
  // discussions cannot be read, refuse rather than merge blind.
  const discussions = await fetchGitlabDiscussions(projectId, iid, config);
  if (!discussions.ok) return `✗ Could not read discussions of MR !${iid} — not merged.`;
  const threads = mapGitlabThreads(discussions.discussions);
  if (openHumanThreads(threads).length > 0) {
    return `✗ MR !${iid} not merged: ${formatGitlabThreadLine(threads)}.`;
  }

  const squashRefusal = gitlabSquashRefusal(iid, method, settings);
  if (squashRefusal) return squashRefusal;
  const ffRefusal = gitlabFastForwardRefusal(iid, method, settings);
  if (ffRefusal) return ffRefusal;

  if (gitlabNeedsRebase(mr, settings)) {
    if (!rebase) {
      return `✗ MR !${iid} needs a rebase before it can be merged (fast-forward/semi-linear) — re-run with rebase=true or rebase on ${mr?.target_branch ?? 'the target branch'} and push.`;
    }
    const rebased = await gitlabApi(`projects/${project}/merge_requests/${iid}/rebase`, config, { method: 'PUT' });
    if (!rebased.ok) return `✗ Could not rebase MR !${iid}: ${rebased.error}`;

    const after = await fetchGitlabMr(project, iid, config);
    if (!after.ok) return after.message;
    mr = after.mr;
    refusal = gitlabPreMergeRefusal(mr, settings);
    if (refusal) return refusal;
    if (gitlabNeedsRebase(mr, settings)) {
      return `✗ MR !${iid} still needs a rebase after the rebase request — check forge_pr_status and try again.`;
    }
  }

  const body: Record<string, unknown> = {
    should_remove_source_branch: deleteBranch,
  };
  if (typeof mr?.sha === 'string' && mr.sha) body.sha = mr.sha;

  const subject = title?.trim() || mr?.title;
  const commitMessage = message !== undefined ? `${subject}\n\n${message}` : title?.trim() ? subject : undefined;
  if (method === 'squash') {
    body.squash = true;
    if (commitMessage) body.squash_commit_message = commitMessage;
  } else if (commitMessage) {
    body.merge_commit_message = commitMessage;
  }

  const result = await gitlabApi(`projects/${project}/merge_requests/${iid}/merge`, config, {
    method: 'PUT',
    body,
  });
  if (!result.ok) return formatGitlabMergeError(iid, method, result.status, result.error, mergeAccess);

  const merged = result.data ?? {};
  const sha = [merged.merge_commit_sha, merged.squash_commit_sha].find(
    (v: unknown): v is string => typeof v === 'string' && v.length > 0
  );
  const shaNote = sha ? ` (${sha.slice(0, 8)})` : '';
  const branchNote = deleteBranch ? ` · branch ${mr?.source_branch} deleted on the remote` : '';

  logDebugEvent('gitlab_mr_merge.done', { mr: iid, method });
  return [
    `✓ MR !${iid} merged via ${method}${shaNote} into ${mr?.target_branch}${branchNote}.`,
    `  local cleanup: git_post_merge_cleanup branch=${mr?.source_branch}`,
  ].join('\n');
}
