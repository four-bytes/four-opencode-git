// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * Milestones on GitHub and Forgejo (#136): one normalized shape, the list
 * format, title/id resolution and the due-date parser shared by
 * forge_milestone_* and the `milestone` argument of forge_issue_create/edit.
 *
 * The id is what each API addresses a milestone by: the GitHub `number`, the
 * Forgejo `id`.
 */

import { runGh } from './gh-utils';
import { forgejoApiAll, getForgejoConfig } from './forgejo-utils';

export type MilestoneBackend = 'github' | 'forgejo';
export type MilestoneState = 'open' | 'closed' | 'all';

export interface Milestone {
  id: number;
  title: string;
  state: string;
  /** `YYYY-MM-DD` or undefined. */
  due?: string;
  open: number;
  closed: number;
  description: string;
  url?: string;
}

/** Pure: GitHub REST milestone → Milestone. */
export function normalizeGhMilestone(raw: any): Milestone {
  return {
    id: Number(raw?.number),
    title: String(raw?.title ?? ''),
    state: String(raw?.state ?? ''),
    due: typeof raw?.due_on === 'string' && raw.due_on ? raw.due_on.slice(0, 10) : undefined,
    open: Number(raw?.open_issues ?? 0),
    closed: Number(raw?.closed_issues ?? 0),
    description: String(raw?.description ?? ''),
    url: raw?.html_url || undefined,
  };
}

/** Pure: Forgejo milestone → Milestone; `web` is `<host>/<owner>/<repo>` for the link. */
export function normalizeForgejoMilestone(raw: any, web?: string): Milestone {
  const id = Number(raw?.id);
  return {
    id,
    title: String(raw?.title ?? ''),
    state: String(raw?.state ?? ''),
    due: typeof raw?.due_on === 'string' && raw.due_on ? raw.due_on.slice(0, 10) : undefined,
    open: Number(raw?.open_issues ?? 0),
    closed: Number(raw?.closed_issues ?? 0),
    description: String(raw?.description ?? ''),
    url: web ? `${web}/milestone/${id}` : undefined,
  };
}

const HEAD_LEN = 80;

/** Pure: first non-empty description line, cut at 80 characters. */
export function descriptionHead(text: string): string {
  const first = text.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '';
  return first.length > HEAD_LEN ? `${first.slice(0, HEAD_LEN - 1)}…` : first;
}

/** Pure: one line per milestone. */
export function formatMilestoneLine(m: Milestone): string {
  const due = m.due ? `due ${m.due}` : 'no due date';
  const head = descriptionHead(m.description);
  return `#${m.id} ${m.title} [${m.state}] ${due}  open ${m.open} / closed ${m.closed}${head ? `  — ${head}` : ''}`;
}

/** Pure: the whole list output. */
export function formatMilestones(backend: string, repo: string, state: MilestoneState, list: Milestone[]): string {
  const header = `[${backend}] ${repo} — ${list.length} milestone(s) (${state})`;
  if (list.length === 0) return header;
  return [header, ...list.map((m) => `  ${formatMilestoneLine(m)}`)].join('\n');
}

export type MilestoneRef = { kind: 'clear' } | { kind: 'set'; id: number; title: string } | { kind: 'error'; message: string };

/**
 * Pure: resolve a `milestone` argument against the repo's milestones.
 * `none` clears; an exact title wins (case-sensitive, then case-insensitive);
 * a bare number that matches no title is taken as the id. No match or more
 * than one match is an error line naming the candidates.
 */
export function matchMilestone(ref: string, list: Milestone[], repo: string, allowClear = true): MilestoneRef {
  const wanted = ref.trim().replace(/^#(?=\d+$)/, '');
  if (wanted === '') return { kind: 'error', message: 'Error: milestone must not be empty.' };
  if (wanted.toLowerCase() === 'none') {
    return allowClear ? { kind: 'clear' } : { kind: 'error', message: 'Error: milestone "none" is not valid here.' };
  }

  let hits = list.filter((m) => m.title === wanted);
  if (hits.length === 0) hits = list.filter((m) => m.title.toLowerCase() === wanted.toLowerCase());
  if (hits.length === 0 && /^\d+$/.test(wanted)) hits = list.filter((m) => m.id === Number(wanted));

  if (hits.length === 1) return { kind: 'set', id: hits[0]!.id, title: hits[0]!.title };
  if (hits.length > 1) {
    const ids = hits.map((m) => `#${m.id} [${m.state}]`).join(', ');
    return { kind: 'error', message: `✗ Milestone "${wanted}" is ambiguous in ${repo}: ${ids} — pass the id.` };
  }
  const known = list.map((m) => `#${m.id} ${m.title}`).join(', ');
  return {
    kind: 'error',
    message: `✗ No milestone "${wanted}" in ${repo}${known ? ` (known: ${known})` : ' (the repo has no milestones)'}.`,
  };
}

/**
 * Pure: a due date argument → ISO timestamp for the API. Accepts `YYYY-MM-DD`
 * (midnight UTC) or a full ISO 8601 timestamp; `none` → null (clear).
 */
export function parseDue(raw: string): { ok: true; value: string | null } | { ok: false; message: string } {
  const v = raw.trim();
  if (v.toLowerCase() === 'none') return { ok: true, value: null };
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(v);
  const iso = dateOnly ? `${v}T00:00:00Z` : v;
  const t = Date.parse(iso);
  if (!/^\d{4}-\d{2}-\d{2}/.test(v) || Number.isNaN(t)) {
    return { ok: false, message: `Error: due must be YYYY-MM-DD or an ISO 8601 timestamp, got "${raw}".` };
  }
  if (dateOnly && new Date(t).toISOString().slice(0, 10) !== v) {
    return { ok: false, message: `Error: due is not a calendar date: "${raw}".` };
  }
  return { ok: true, value: new Date(t).toISOString().replace('.000Z', 'Z') };
}

/** Milestones of one repo in the given state (GitHub: one page of 100; Forgejo: all pages). */
export async function fetchMilestones(
  backend: MilestoneBackend,
  repo: string,
  state: MilestoneState,
  cwd: string
): Promise<{ list: Milestone[] } | { error: string }> {
  if (backend === 'forgejo') {
    const cfg = getForgejoConfig(cwd);
    if (!cfg.ok) return { error: cfg.message };
    const res = await forgejoApiAll(`/repos/${repo}/milestones?state=${state}`, cfg.config);
    if (!res.ok) return { error: `✗ Listing milestones failed (HTTP ${res.status}: ${res.error})` };
    const web = `${cfg.config.host}/${repo}`;
    return { list: (res.data as any[]).map((m) => normalizeForgejoMilestone(m, web)) };
  }
  const raw = await runGh(['api', `repos/${repo}/milestones?state=${state}&per_page=100`], cwd);
  const data = JSON.parse(raw || '[]');
  return { list: (Array.isArray(data) ? data : []).map(normalizeGhMilestone) };
}

/** Resolve a `milestone` argument over the network (all states). */
export async function resolveMilestone(
  backend: MilestoneBackend,
  repo: string,
  ref: string,
  cwd: string,
  allowClear = true
): Promise<MilestoneRef> {
  const wanted = ref.trim();
  if (wanted.toLowerCase() === 'none') return matchMilestone(wanted, [], repo, allowClear);
  const res = await fetchMilestones(backend, repo, 'all', cwd);
  if ('error' in res) return { kind: 'error', message: res.error };
  return matchMilestone(wanted, res.list, repo, allowClear);
}
