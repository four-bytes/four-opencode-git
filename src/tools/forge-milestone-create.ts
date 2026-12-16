// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { resolveForgeContext, type Backend } from '../lib/forge-resolver';
import { runGh } from '../lib/gh-utils';
import { forgejoApi, getForgejoConfig } from '../lib/forgejo-utils';
import {
  type Milestone,
  fetchMilestones,
  normalizeForgejoMilestone,
  normalizeGhMilestone,
  parseDue,
} from '../lib/forge-milestones';
import { logDebugEvent } from '../lib/debug-logger';

export interface MilestoneCreate {
  title: string;
  description?: string;
  /** ISO timestamp. */
  due_on?: string;
}

/** `gh api` arguments; `-f` sends raw strings (no `@file` expansion). Exported for testing. */
export function ghMilestoneCreateArgs(repo: string, fields: MilestoneCreate): string[] {
  const args = ['api', '--method', 'POST', `repos/${repo}/milestones`, '-f', `title=${fields.title}`];
  if (fields.description !== undefined) args.push('-f', `description=${fields.description}`);
  if (fields.due_on !== undefined) args.push('-f', `due_on=${fields.due_on}`);
  return args;
}

/** Pure: success line. Exported for testing. */
export function formatMilestoneCreated(m: Milestone): string {
  return `✓ Created milestone #${m.id} ${m.title}${m.due ? ` (due ${m.due})` : ''}${m.url ? `  ${m.url}` : ''}`;
}

export const forgeMilestoneCreateTool = tool({
  description:
    'Create a milestone on the current repo regardless of forge: `title`, optional `description` and `due` (YYYY-MM-DD or ISO 8601). Refuses a title that already exists (any state, case-insensitive), so titles stay unique for the `milestone` argument of forge_issue_create/forge_issue_edit. Detects GitHub/Forgejo from the origin remote (override with `backend`); GitLab is not supported.',
  args: {
    title: tool.schema.string().describe('Milestone title, e.g. "v1.0"'),
    description: tool.schema.string().optional().describe('Milestone description (markdown)'),
    due: tool.schema.string().optional().describe('Due date: YYYY-MM-DD (midnight UTC) or an ISO 8601 timestamp'),
    repo: tool.schema.string().optional().describe('Repo in owner/repo format (overrides detection target)'),
    backend: tool.schema.enum(['github', 'gitlab', 'forgejo']).describe('Force a backend').optional(),
  },
  async execute(args, ctx) {
    const title = (args.title as string | undefined)?.trim() ?? '';
    const description = args.description as string | undefined;
    const dueArg = args.due as string | undefined;
    const repoArg = args.repo as string | undefined;
    const backendOverride = args.backend as Backend | undefined;
    const cwd = ctx.directory;

    logDebugEvent('forge_milestone_create.start', { hasDue: dueArg !== undefined, repo: repoArg, backendOverride });

    try {
      if (!title) return 'Error: title must not be empty.';
      if (title.toLowerCase() === 'none' || /^#?\d+$/.test(title)) {
        return `Error: title "${title}" would clash with a milestone id or "none" — pick another title.`;
      }
      const fields: MilestoneCreate = { title };
      if (description !== undefined) fields.description = description;
      if (dueArg !== undefined) {
        const due = parseDue(dueArg);
        if (!due.ok) return due.message;
        if (due.value === null) return 'Error: due "none" is only valid on forge_milestone_edit.';
        fields.due_on = due.value;
      }

      const resolved = await resolveForgeContext(cwd, { backend: backendOverride, repo: repoArg });
      if (!resolved.ok) return resolved.message;
      const { backend, repo } = resolved.ctx;
      if (backend === 'gitlab') return '[gitlab] Milestones are not supported on GitLab yet.';

      const existing = await fetchMilestones(backend, repo!, 'all', cwd);
      if ('error' in existing) return `[${backend}] ${existing.error}`;
      const clash = existing.list.find((m) => m.title.toLowerCase() === title.toLowerCase());
      if (clash) {
        return `[${backend}] ✗ Milestone not created — "${clash.title}" already exists in ${repo} as #${clash.id} [${clash.state}].`;
      }

      let created: Milestone;
      if (backend === 'forgejo') {
        const cfg = getForgejoConfig(cwd);
        if (!cfg.ok) return cfg.message;
        const res = await forgejoApi(`/repos/${repo}/milestones`, cfg.config, { method: 'POST', body: fields });
        if (!res.ok) return `[forgejo] ✗ Creating milestone failed (HTTP ${res.status}: ${res.error})`;
        created = normalizeForgejoMilestone(res.data, `${cfg.config.host}/${repo}`);
      } else {
        const raw = await runGh(ghMilestoneCreateArgs(repo!, fields), cwd);
        created = normalizeGhMilestone(JSON.parse(raw || '{}'));
      }

      logDebugEvent('forge_milestone_create.done', { backend, id: created.id });
      return `[${backend}] ${formatMilestoneCreated(created)}`;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logDebugEvent('forge_milestone_create.error', { error: msg });
      return `Error creating milestone: ${msg}`;
    }
  },
});
