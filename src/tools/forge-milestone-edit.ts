// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { resolveForgeContext, type Backend } from '../lib/forge-resolver';
import { runGh } from '../lib/gh-utils';
import { forgejoApi, getForgejoConfig } from '../lib/forgejo-utils';
import { fetchMilestones, matchMilestone, parseDue } from '../lib/forge-milestones';
import { logDebugEvent } from '../lib/debug-logger';

export interface MilestoneEdit {
  title?: string;
  description?: string;
  /** ISO timestamp, or null to clear (GitHub only). */
  due_on?: string | null;
  state?: 'open' | 'closed';
}

/** Pure: the fields to send, or an error line. Exported for testing. */
export function milestoneEditFields(args: {
  title?: string;
  description?: string;
  due?: string;
  state?: string;
}): MilestoneEdit | string {
  const fields: MilestoneEdit = {};
  if (args.title !== undefined) {
    const t = args.title.trim();
    if (t === '') return 'Error: title must not be empty.';
    if (t.toLowerCase() === 'none' || /^#?\d+$/.test(t)) {
      return `Error: title "${t}" would clash with a milestone id or "none" — pick another title.`;
    }
    fields.title = t;
  }
  if (args.description !== undefined) fields.description = args.description;
  if (args.due !== undefined) {
    const due = parseDue(args.due);
    if (!due.ok) return due.message;
    fields.due_on = due.value;
  }
  if (args.state !== undefined) {
    if (args.state !== 'open' && args.state !== 'closed') return 'Error: state must be open or closed.';
    fields.state = args.state;
  }
  if (Object.keys(fields).length === 0) {
    return 'Error: nothing to update — pass title, description, due and/or state.';
  }
  return fields;
}

/** `gh api` arguments for one PATCH; `-f` raw strings, `-F due_on=null` clears. Exported for testing. */
export function ghMilestoneEditArgs(repo: string, id: number, fields: MilestoneEdit): string[] {
  const args = ['api', '--method', 'PATCH', `repos/${repo}/milestones/${id}`];
  if (fields.title !== undefined) args.push('-f', `title=${fields.title}`);
  if (fields.description !== undefined) args.push('-f', `description=${fields.description}`);
  if (fields.due_on === null) args.push('-F', 'due_on=null');
  else if (fields.due_on !== undefined) args.push('-f', `due_on=${fields.due_on}`);
  if (fields.state !== undefined) args.push('-f', `state=${fields.state}`);
  return args;
}

/** Pure: success line naming the changed fields. Exported for testing. */
export function formatMilestoneEdited(id: number, title: string, fields: MilestoneEdit): string {
  const names = Object.keys(fields)
    .map((k) => (k === 'due_on' ? 'due' : k))
    .join(', ');
  return `✓ Milestone #${id} ${fields.title ?? title} updated (${names})`;
}

export const forgeMilestoneEditTool = tool({
  description:
    'Edit a milestone of the current repo regardless of forge. `milestone` is its title or id (see forge_milestone_list); `title`, `description`, `due` (YYYY-MM-DD, ISO 8601, or "none" to clear — GitHub only) and `state` (open/closed) replace the old values, the others stay. Refuses a new title another milestone already has. Detects GitHub/Forgejo from the origin remote (override with `backend`); GitLab is not supported.',
  args: {
    milestone: tool.schema.string().describe('Title or id of the milestone to edit'),
    title: tool.schema.string().optional().describe('New title'),
    description: tool.schema.string().optional().describe('New description (markdown), replaces the old one'),
    due: tool.schema.string().optional().describe('New due date: YYYY-MM-DD, ISO 8601, or "none" to clear (GitHub only)'),
    state: tool.schema.enum(['open', 'closed']).optional().describe('open or closed'),
    repo: tool.schema.string().optional().describe('Repo in owner/repo format (overrides detection target)'),
    backend: tool.schema.enum(['github', 'gitlab', 'forgejo']).describe('Force a backend').optional(),
  },
  async execute(args, ctx) {
    const ref = (args.milestone as string | undefined) ?? '';
    const repoArg = args.repo as string | undefined;
    const backendOverride = args.backend as Backend | undefined;
    const cwd = ctx.directory;

    logDebugEvent('forge_milestone_edit.start', { milestone: ref, repo: repoArg, backendOverride });

    try {
      const fields = milestoneEditFields({
        title: args.title as string | undefined,
        description: args.description as string | undefined,
        due: args.due as string | undefined,
        state: args.state as string | undefined,
      });
      if (typeof fields === 'string') return fields;

      const resolved = await resolveForgeContext(cwd, { backend: backendOverride, repo: repoArg });
      if (!resolved.ok) return resolved.message;
      const { backend, repo } = resolved.ctx;
      if (backend === 'gitlab') return '[gitlab] Milestones are not supported on GitLab yet.';
      if (backend === 'forgejo' && fields.due_on === null) {
        return '[forgejo] ✗ The Forgejo API cannot clear a due date — set a new one instead.';
      }

      const all = await fetchMilestones(backend, repo!, 'all', cwd);
      if ('error' in all) return `[${backend}] ${all.error}`;
      const hit = matchMilestone(ref, all.list, repo!, false);
      if (hit.kind !== 'set') return `[${backend}] ${hit.kind === 'error' ? hit.message : ''}`;
      if (fields.title !== undefined) {
        const clash = all.list.find((m) => m.id !== hit.id && m.title.toLowerCase() === fields.title!.toLowerCase());
        if (clash) {
          return `[${backend}] ✗ Milestone not renamed — "${clash.title}" already exists in ${repo} as #${clash.id} [${clash.state}].`;
        }
      }

      if (backend === 'forgejo') {
        const cfg = getForgejoConfig(cwd);
        if (!cfg.ok) return cfg.message;
        const res = await forgejoApi(`/repos/${repo}/milestones/${hit.id}`, cfg.config, { method: 'PATCH', body: fields });
        if (!res.ok) return `[forgejo] ✗ Editing milestone #${hit.id} failed (HTTP ${res.status}: ${res.error})`;
      } else {
        await runGh(ghMilestoneEditArgs(repo!, hit.id, fields), cwd);
      }

      logDebugEvent('forge_milestone_edit.done', { backend, id: hit.id, fields: Object.keys(fields) });
      return `[${backend}] ${formatMilestoneEdited(hit.id, hit.title, fields)}`;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logDebugEvent('forge_milestone_edit.error', { error: msg });
      return `Error editing milestone: ${msg}`;
    }
  },
});
