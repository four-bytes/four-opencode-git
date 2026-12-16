// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { resolveForgeContext, type Backend } from '../lib/forge-resolver';
import { runGh } from '../lib/gh-utils';
import { forgejoApi, getForgejoConfig } from '../lib/forgejo-utils';
import { getGitLabConfig, gitlabApi } from '../lib/gitlab-utils';
import { logDebugEvent } from '../lib/debug-logger';

export interface IssueEdit {
  title?: string;
  body?: string;
}

/** Pure: the fields to send, or an error line. Exported for testing. */
export function issueEditFields(title: string | undefined, body: string | undefined): IssueEdit | string {
  if (title !== undefined && title.trim() === '') return 'Error: title must not be empty.';
  if (title === undefined && body === undefined) return 'Error: nothing to update — pass title and/or body.';
  const fields: IssueEdit = {};
  if (title !== undefined) fields.title = title.trim();
  if (body !== undefined) fields.body = body;
  return fields;
}

/** Pure: success line naming the changed fields. Exported for testing. */
export function formatIssueEdited(issue: number, fields: IssueEdit, url?: string): string {
  const names = Object.keys(fields).join(', ');
  return `✓ Issue #${issue} updated (${names})${url ? `  ${url}` : ''}`;
}

/** `gh api` arguments for one PATCH; `-f` sends raw strings (no `@file` expansion). Exported for testing. */
export function ghIssueEditArgs(repo: string, issue: number, fields: IssueEdit): string[] {
  const args = ['api', '--method', 'PATCH', `repos/${repo}/issues/${issue}`];
  if (fields.title !== undefined) args.push('-f', `title=${fields.title}`);
  if (fields.body !== undefined) args.push('-f', `body=${fields.body}`);
  return args;
}

async function editGithub(repo: string, issue: number, fields: IssueEdit, cwd: string): Promise<string> {
  const raw = await runGh(ghIssueEditArgs(repo, issue, fields), cwd);
  let url: string | undefined;
  try {
    url = raw ? JSON.parse(raw)?.html_url : undefined;
  } catch {
    url = undefined;
  }
  return formatIssueEdited(issue, fields, url);
}

async function editForgejo(repo: string, issue: number, fields: IssueEdit, cwd: string): Promise<string> {
  const cfg = getForgejoConfig(cwd);
  if (!cfg.ok) return cfg.message;
  const result = await forgejoApi(`/repos/${repo}/issues/${issue}`, cfg.config, { method: 'PATCH', body: fields });
  if (!result.ok) return `✗ Editing issue #${issue} failed (HTTP ${result.status}: ${result.error})`;
  return formatIssueEdited(issue, fields, result.data?.html_url);
}

async function editGitlab(project: string, issue: number, fields: IssueEdit, cwd: string): Promise<string> {
  const cfg = getGitLabConfig(cwd);
  if (!cfg.ok) return cfg.message;
  // GitLab names the body `description`.
  const body: Record<string, string> = {};
  if (fields.title !== undefined) body.title = fields.title;
  if (fields.body !== undefined) body.description = fields.body;
  const result = await gitlabApi(`projects/${project}/issues/${issue}`, cfg.config, { method: 'PUT', body });
  if (!result.ok) return `✗ Editing issue #${issue} failed (HTTP ${result.status}: ${result.error})`;
  return formatIssueEdited(issue, fields, result.data?.web_url);
}

export const forgeIssueEditTool = tool({
  description:
    'Edit the title and/or body of an issue on the current repo regardless of forge. Detects GitHub/Forgejo/GitLab from the origin remote (override with `backend`). At least one of `title`/`body` is required; the given fields replace the old ones, the others stay. Labels and assignees are not changed (use forge_label_apply / forge_label_remove).',
  args: {
    issue: tool.schema.number().describe('Issue number to edit'),
    title: tool.schema.string().optional().describe('New issue title'),
    body: tool.schema.string().optional().describe('New issue body (markdown), replaces the old body'),
    repo: tool.schema.string().optional().describe('Repo in owner/repo format (overrides detection target)'),
    backend: tool.schema.enum(['github', 'gitlab', 'forgejo']).describe('Force a backend').optional(),
  },
  async execute(args, ctx) {
    const issue = args.issue as number;
    const repoArg = args.repo as string | undefined;
    const backendOverride = args.backend as Backend | undefined;
    const cwd = ctx.directory;

    logDebugEvent('forge_issue_edit.start', {
      issue,
      hasTitle: args.title !== undefined,
      hasBody: args.body !== undefined,
      repo: repoArg,
      backendOverride,
    });

    try {
      const fields = issueEditFields(args.title as string | undefined, args.body as string | undefined);
      if (typeof fields === 'string') return fields;

      const resolved = await resolveForgeContext(cwd, { backend: backendOverride, repo: repoArg });
      if (!resolved.ok) return resolved.message;
      const { backend, repo } = resolved.ctx;

      logDebugEvent('forge_issue_edit.target', { backend, repo });

      let output: string;
      if (backend === 'forgejo') output = await editForgejo(repo!, issue, fields, cwd);
      else if (backend === 'gitlab') output = await editGitlab(repo!, issue, fields, cwd);
      else output = await editGithub(repo!, issue, fields, cwd);

      logDebugEvent('forge_issue_edit.done', { backend, issue, fields: Object.keys(fields) });
      return `[${backend}] ${output}`;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logDebugEvent('forge_issue_edit.error', { error: msg });
      return `Error editing issue: ${msg}`;
    }
  },
});
