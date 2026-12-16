// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { resolveForgeContext, type Backend } from '../lib/forge-resolver';
import { runGh } from '../lib/gh-utils';
import { forgejoApiAll, getForgejoConfig } from '../lib/forgejo-utils';
import {
  type MilestoneBackend,
  type MilestoneState,
  fetchMilestones,
  formatMilestoneLine,
  formatMilestones,
  matchMilestone,
} from '../lib/forge-milestones';
import { logDebugEvent } from '../lib/debug-logger';

interface MilestoneIssue {
  number: number;
  state: string;
  title: string;
  labels: string[];
}

/** Pure: one line per issue of a milestone. Exported for testing. */
export function formatMilestoneIssues(head: string, state: MilestoneState, issues: MilestoneIssue[]): string {
  const lines = [`${head}\n  ${issues.length} issue(s) (${state})`];
  for (const i of issues) {
    const labels = i.labels.length > 0 ? ` [${i.labels.join(', ')}]` : '';
    lines.push(`  #${i.number} [${i.state}] ${i.title}${labels}`);
  }
  return lines.join('\n');
}

const labelNames = (raw: any): string[] =>
  Array.isArray(raw?.labels) ? raw.labels.map((l: any) => String(l?.name ?? l)).filter(Boolean) : [];

async function milestoneIssues(
  backend: MilestoneBackend,
  repo: string,
  id: number,
  state: MilestoneState,
  cwd: string
): Promise<{ issues: MilestoneIssue[] } | { error: string }> {
  if (backend === 'forgejo') {
    const cfg = getForgejoConfig(cwd);
    if (!cfg.ok) return { error: cfg.message };
    const res = await forgejoApiAll(`/repos/${repo}/issues?state=${state}&type=issues&milestones=${id}`, cfg.config);
    if (!res.ok) return { error: `✗ Listing milestone issues failed (HTTP ${res.status}: ${res.error})` };
    return {
      issues: (res.data as any[]).map((i) => ({
        number: Number(i?.number),
        state: String(i?.state ?? ''),
        title: String(i?.title ?? ''),
        labels: labelNames(i),
      })),
    };
  }
  const raw = await runGh(['api', `repos/${repo}/issues?milestone=${id}&state=${state}&per_page=100`], cwd);
  const data = JSON.parse(raw || '[]');
  const list: any[] = Array.isArray(data) ? data : [];
  return {
    // The GitHub issues endpoint also returns pull requests.
    issues: list
      .filter((i) => !i?.pull_request)
      .map((i) => ({
        number: Number(i?.number),
        state: String(i?.state ?? ''),
        title: String(i?.title ?? ''),
        labels: labelNames(i),
      })),
  };
}

export const forgeMilestoneListTool = tool({
  description:
    'List the milestones of the current repo regardless of forge, one line each: id, title, state, due date, open/closed issue counts, description head. With `milestone` (title or id) it lists the issues of that milestone instead. The id is what forge_milestone_edit and the `milestone` argument of forge_issue_create/forge_issue_edit accept (GitHub: number, Forgejo: id). Detects GitHub/Forgejo from the origin remote (override with `backend`); GitLab is not supported.',
  args: {
    state: tool.schema
      .enum(['open', 'closed', 'all'])
      .optional()
      .describe('State filter: milestones (default open), or with `milestone` the issues (default all)'),
    milestone: tool.schema
      .string()
      .optional()
      .describe('Title or id of one milestone: list its issues instead of the milestones'),
    repo: tool.schema.string().optional().describe('Repo in owner/repo format (overrides detection target)'),
    backend: tool.schema.enum(['github', 'gitlab', 'forgejo']).describe('Force a backend').optional(),
  },
  async execute(args, ctx) {
    const ref = (args.milestone as string | undefined)?.trim() || undefined;
    const state = (args.state as MilestoneState | undefined) ?? (ref ? 'all' : 'open');
    const repoArg = args.repo as string | undefined;
    const backendOverride = args.backend as Backend | undefined;
    const cwd = ctx.directory;

    logDebugEvent('forge_milestone_list.start', { state, milestone: ref, repo: repoArg, backendOverride });

    try {
      const resolved = await resolveForgeContext(cwd, { backend: backendOverride, repo: repoArg });
      if (!resolved.ok) return resolved.message;
      const { backend, repo } = resolved.ctx;
      if (backend === 'gitlab') return '[gitlab] Milestones are not supported on GitLab yet.';

      if (!ref) {
        const res = await fetchMilestones(backend, repo!, state, cwd);
        if ('error' in res) return `[${backend}] ${res.error}`;
        return formatMilestones(backend, repo!, state, res.list);
      }

      const all = await fetchMilestones(backend, repo!, 'all', cwd);
      if ('error' in all) return `[${backend}] ${all.error}`;
      const hit = matchMilestone(ref, all.list, repo!, false);
      if (hit.kind !== 'set') return `[${backend}] ${hit.kind === 'error' ? hit.message : ''}`;
      const m = all.list.find((x) => x.id === hit.id)!;

      const res = await milestoneIssues(backend, repo!, m.id, state, cwd);
      if ('error' in res) return `[${backend}] ${res.error}`;
      return formatMilestoneIssues(`[${backend}] ${repo} — ${formatMilestoneLine(m)}`, state, res.issues);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logDebugEvent('forge_milestone_list.error', { error: msg });
      return `Error listing milestones: ${msg}`;
    }
  },
});
