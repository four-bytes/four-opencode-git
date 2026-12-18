// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * GitLab issue backend (#141): create, view, comment and list comments, all
 * through `gitlabApi` (host-bound token, redirects not followed). Label names
 * are validated before a create, like the other providers.
 */

import { formatCommentBlock, sortCommentsAscending } from './comment-text';
import { findUnknownLabels, listGitlabLabels } from './forge-labels';
import {
  decodeGitlabProjectPath,
  getGitLabConfig,
  gitlabApi,
  type GitLabConfigResult,
} from './gitlab-utils';

/** Pages of 100 notes; an issue with more is reported as truncated. */
export const GITLAB_NOTE_PAGES = 10;

// ────────────────────────────────────────────────────────────────
// Issue create
// ────────────────────────────────────────────────────────────────

export interface GitlabIssueCreateInput {
  title: string;
  body: string;
  labels: string[];
}

/** Refusal line for unknown labels. Pure — exported for testing. */
export function formatUnknownGitlabLabels(unknown: string[], repo: string): string {
  return `✗ Issue not created — unknown label(s) in ${repo}: ${unknown.join(', ')}. Create them first, then retry.`;
}

/** Success line. Pure — exported for testing. */
export function formatGitlabIssueCreated(raw: any, labels: string[]): string {
  const labelPart = labels.length > 0 ? ` [${labels.join(', ')}]` : '';
  return `✓ Created #${raw?.iid}${labelPart} ${raw?.title ?? ''}\n  ${raw?.web_url ?? ''}`.trimEnd();
}

/** Create a GitLab issue after validating labels; never throws, never retries the POST. */
export async function createGitlabIssue(
  projectId: string,
  input: GitlabIssueCreateInput,
  cwd: string
): Promise<{ output: string; number: number | undefined }> {
  const cfg = getGitLabConfig(cwd);
  if (!cfg.ok) return { output: cfg.message, number: undefined };

  if (input.labels.length > 0) {
    const listed = await listGitlabLabels(projectId, cfg.config);
    if (!listed.ok) return { output: `Error reading labels: ${listed.error}`, number: undefined };
    const unknown = findUnknownLabels(
      input.labels,
      listed.labels.map((label) => label.name)
    );
    if (unknown.length > 0) {
      return {
        output: formatUnknownGitlabLabels(unknown, decodeGitlabProjectPath(projectId)),
        number: undefined,
      };
    }
  }

  const payload: Record<string, unknown> = {
    title: input.title,
    description: input.body,
  };
  if (input.labels.length > 0) payload.labels = input.labels.join(',');

  const result = await gitlabApi(`projects/${projectId}/issues`, cfg.config, {
    method: 'POST',
    body: payload,
  });
  if (!result.ok) return { output: `Error creating issue: ${result.error}`, number: undefined };

  return {
    output: formatGitlabIssueCreated(result.data, input.labels),
    number: typeof result.data?.iid === 'number' ? result.data.iid : undefined,
  };
}

// ────────────────────────────────────────────────────────────────
// Issue view
// ────────────────────────────────────────────────────────────────

export interface GitlabIssueView {
  number: number;
  title: string;
  state: string;
  labels: string[];
  assignees: string[];
  body: string;
  commentCount: number;
  url: string;
}

/** Map a raw GitLab issue object to the normalized shape. Pure — exported for testing. */
export function normalizeGitlabIssueView(raw: any, commentCountOverride?: number): GitlabIssueView {
  const commentCount =
    commentCountOverride ??
    (typeof raw?.user_notes_count === 'number' ? raw.user_notes_count : 0);

  return {
    number: raw?.iid,
    title: raw?.title ?? '',
    state: String(raw?.state ?? ''),
    labels: (raw?.labels || []).map((l: unknown) =>
      typeof l === 'string' ? l : ((l as { name?: string })?.name ?? String(l))
    ),
    assignees: (raw?.assignees || []).map((a: unknown) => {
      if (typeof a === 'string') return a;
      const user = a as { username?: string; name?: string };
      return user?.username ?? user?.name ?? String(a);
    }),
    body: typeof raw?.description === 'string' ? raw.description : '',
    commentCount,
    url: raw?.web_url ?? '',
  };
}

/** Pure formatter — exported for testing without a repo or API. */
export function formatGitlabIssueView(issue: GitlabIssueView, repo: string): string {
  const lines: string[] = [];

  lines.push(`GITLAB ISSUE #${issue.number} — ${issue.title}`);
  lines.push(`  repo       ${repo}`);
  lines.push(`  state      ${issue.state}`);
  lines.push(`  labels     ${issue.labels.length > 0 ? issue.labels.join(', ') : '—'}`);
  lines.push(`  assignees  ${issue.assignees.length > 0 ? issue.assignees.join(', ') : '—'}`);
  lines.push(`  comments   ${issue.commentCount}`);
  if (issue.url) lines.push(`  url        ${issue.url}`);

  if (issue.body) {
    lines.push('');
    lines.push(issue.body);
  }

  return lines.join('\n');
}

/** Fetch + format a single GitLab issue (`projectId` is url-encoded). */
export async function getGitlabIssue(
  projectId: string,
  issueNum: number,
  cwd: string
): Promise<string> {
  const cfg = getGitLabConfig(cwd);
  if (!cfg.ok) return cfg.message;

  const result = await gitlabApi(`projects/${projectId}/issues/${issueNum}`, cfg.config);
  if (!result.ok) return `Failed to get issue #${issueNum}: ${result.error}`;

  const raw = result.data ?? {};
  let commentCount: number | undefined =
    typeof raw.user_notes_count === 'number' ? raw.user_notes_count : undefined;
  if (commentCount === undefined) {
    const notes = await gitlabApi(
      `projects/${projectId}/issues/${issueNum}/notes?per_page=100`,
      cfg.config
    );
    commentCount =
      notes.ok && Array.isArray(notes.data)
        ? notes.data.filter((note: any) => note?.system !== true).length
        : 0;
  }

  return formatGitlabIssueView(
    normalizeGitlabIssueView(raw, commentCount),
    decodeGitlabProjectPath(projectId)
  );
}

// ────────────────────────────────────────────────────────────────
// Issue comments
// ────────────────────────────────────────────────────────────────

/**
 * Newest `limit` comments in chronological order, system notes filtered out,
 * each as `  2026-06-10 alice:` followed by its full body indented below (#128:
 * never truncated). Pure — exported for testing.
 */
export function formatGitlabIssueComments(
  raw: unknown,
  issue: number,
  limit: number,
  truncated = false
): string {
  const all = sortCommentsAscending(
    (Array.isArray(raw) ? raw : []).filter((note: any) => note?.system !== true)
  );
  if (all.length === 0) return `GITLAB COMMENTS — #${issue} — none`;

  const shown = all.slice(-limit);
  const suffix = truncated ? ' (note list truncated)' : '';
  const header =
    shown.length < all.length
      ? `GITLAB COMMENTS — #${issue} — last ${shown.length} of ${all.length}${suffix}`
      : `GITLAB COMMENTS — #${issue} — ${all.length}${suffix}`;

  const lines = shown.map((note: any) => {
    const date = typeof note.created_at === 'string' ? note.created_at.slice(0, 10) : '????-??-??';
    const author = note.author?.username ?? note.author?.name ?? 'unknown';
    return formatCommentBlock(`  ${date} ${author}`, typeof note.body === 'string' ? note.body : '');
  });

  return [header, '', ...lines].join('\n');
}

/** List comments on a GitLab issue (`projectId` is url-encoded). Paged, bounded. */
export async function listGitlabIssueComments(
  projectId: string,
  issueNum: number,
  limit: number,
  cwd: string
): Promise<string> {
  const cfg = getGitLabConfig(cwd);
  if (!cfg.ok) return cfg.message;

  const notes: unknown[] = [];
  let truncated = false;
  for (let page = 1; page <= GITLAB_NOTE_PAGES; page++) {
    const result = await gitlabApi(
      `projects/${projectId}/issues/${issueNum}/notes?per_page=100&page=${page}&sort=desc&order_by=created_at`,
      cfg.config
    );
    if (!result.ok) return `Error reading comments on #${issueNum}: ${result.error}`;
    if (!Array.isArray(result.data)) {
      return `Error reading comments on #${issueNum}: GitLab returned no note list`;
    }
    notes.push(...result.data);
    if (result.data.length < 100) break;
    if (page === GITLAB_NOTE_PAGES) truncated = true;
  }

  return formatGitlabIssueComments(notes, issueNum, limit, truncated);
}

/** Post a comment on a GitLab issue (`projectId` is url-encoded). */
export async function createGitlabIssueComment(
  projectId: string,
  issueNum: number,
  body: string,
  cwd: string
): Promise<string> {
  const cfg: GitLabConfigResult = getGitLabConfig(cwd);
  if (!cfg.ok) return cfg.message;

  const result = await gitlabApi(
    `projects/${projectId}/issues/${issueNum}/notes`,
    cfg.config,
    { method: 'POST', body: { body } }
  );
  if (!result.ok) return `Error commenting on #${issueNum}: ${result.error}`;

  const url = typeof result.data?.web_url === 'string' ? result.data.web_url : '';
  return `✓ Comment posted on #${issueNum}${url ? `\n  ${url}` : ''}`;
}

// ────────────────────────────────────────────────────────────────
// Issue close / reopen
// ────────────────────────────────────────────────────────────────

/**
 * Close or reopen a GitLab issue (`projectId` is url-encoded). The optional
 * comment is posted FIRST — when posting fails the state is left unchanged.
 */
export async function changeGitlabIssueState(
  projectId: string,
  issueNum: number,
  action: 'close' | 'reopen',
  comment: string | undefined,
  cwd: string
): Promise<string> {
  const cfg = getGitLabConfig(cwd);
  if (!cfg.ok) return cfg.message;
  const verb = action === 'reopen' ? 'Reopened' : 'Closed';

  if (comment) {
    const posted = await gitlabApi(`projects/${projectId}/issues/${issueNum}/notes`, cfg.config, {
      method: 'POST',
      body: { body: comment },
    });
    if (!posted.ok) return `Error posting comment on #${issueNum}: ${posted.error} — state not changed`;
  }

  const result = await gitlabApi(`projects/${projectId}/issues/${issueNum}`, cfg.config, {
    method: 'PUT',
    body: { state_event: action },
  });
  if (!result.ok) {
    const suffix = comment ? ' — comment was posted; state update not confirmed' : '';
    return `Error ${action === 'reopen' ? 'reopening' : 'closing'} issue #${issueNum}: ${result.error}${suffix}`;
  }

  return `✓ ${verb} issue #${issueNum}${comment ? ' with comment' : ''}`;
}
