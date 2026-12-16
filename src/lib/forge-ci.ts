// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * Shared, pure helpers for forge_ci_runs / forge_ci_log (#115): one normalized
 * run shape for GitHub Actions and Forgejo Actions, the one-line formatter, the
 * client-side filter and the log tail.
 */

export interface CiRun {
  id: number | string;
  number?: number | string;
  workflow: string;
  event: string;
  ref: string;
  sha: string;
  /** queued | in_progress | completed | waiting | … (lower case) */
  status: string;
  /** success | failure | cancelled | skipped | … — empty while running. */
  conclusion: string;
  started?: string;
  /** Seconds, when both ends are known. */
  duration?: number;
  url: string;
  title?: string;
}

export interface CiRunFilter {
  workflow?: string;
  ref?: string;
  sha?: string;
  event?: string;
  status?: string;
}

/** Final Forgejo states; everything else is still going. */
const FORGEJO_FINAL = new Set(['success', 'failure', 'cancelled', 'skipped']);

const str = (v: unknown): string => (v === undefined || v === null ? '' : String(v));

/** `refs/heads/main` → `main`, `refs/tags/v1` → `v1`. */
export function shortRef(ref: string): string {
  return ref.replace(/^refs\/(heads|tags)\//, '');
}

/** Last path segment: `.github/workflows/ci.yml` / `ci.yml@refs/…` → `ci.yml`. */
export function workflowFile(path: string): string {
  const noAt = path.split('@')[0] ?? '';
  return noAt.split('/').pop() ?? noAt;
}

function seconds(from: unknown, to: unknown): number | undefined {
  const a = Date.parse(str(from));
  const b = Date.parse(str(to));
  if (Number.isNaN(a) || Number.isNaN(b) || b < a) return undefined;
  return Math.round((b - a) / 1000);
}

/** GitHub `workflow_runs[]` entry → CiRun. */
export function normalizeGhRun(r: any): CiRun {
  const status = str(r?.status).toLowerCase();
  return {
    id: r?.id,
    number: r?.run_number,
    workflow: workflowFile(str(r?.path)) || str(r?.name),
    event: str(r?.event),
    ref: str(r?.head_branch),
    sha: str(r?.head_sha),
    status,
    conclusion: str(r?.conclusion).toLowerCase(),
    started: str(r?.run_started_at || r?.created_at) || undefined,
    duration: status === 'completed' ? seconds(r?.run_started_at || r?.created_at, r?.updated_at) : undefined,
    url: str(r?.html_url),
    title: str(r?.display_title) || undefined,
  };
}

/**
 * Forgejo run → CiRun. Accepts both shapes Forgejo serves: `actions/runs`
 * (`index_in_repo`, `commit_sha`, `prettyref`, `started`/`stopped`) and the older
 * `actions/tasks` (`run_number`, `head_sha`, `head_branch`, `run_started_at`).
 * Forgejo has one `status` field; a final value becomes the conclusion.
 */
export function normalizeForgejoRun(r: any, webBase: string): CiRun {
  const raw = str(r?.status).toLowerCase();
  const final = FORGEJO_FINAL.has(raw);
  const number = r?.index_in_repo ?? r?.run_number;
  // A run cancelled before it started reports the zero time (1970-01-01).
  const rawStarted = r?.started ?? r?.run_started_at ?? r?.created ?? r?.created_at;
  const started = Date.parse(str(rawStarted)) > 0 ? rawStarted : undefined;
  const stopped = r?.stopped ?? (final ? r?.updated_at ?? r?.updated : undefined);
  let url = str(r?.html_url);
  if (!url && number !== undefined) url = `${webBase}/actions/runs/${number}`;
  return {
    id: r?.id,
    number,
    workflow: workflowFile(str(r?.workflow_id)) || str(r?.name),
    event: str(r?.trigger_event || r?.event),
    ref: shortRef(str(r?.prettyref || r?.ref || r?.head_branch)),
    sha: str(r?.commit_sha || r?.head_sha),
    status: final ? 'completed' : raw,
    conclusion: final ? raw : '',
    started: str(started) || undefined,
    duration: final ? seconds(started, stopped) : undefined,
    url,
    title: str(r?.title || r?.display_title) || undefined,
  };
}

/** Client-side filter — the same semantics on both forges. */
export function filterRuns(runs: CiRun[], f: CiRunFilter): CiRun[] {
  const ref = f.ref ? shortRef(f.ref) : undefined;
  const sha = f.sha?.toLowerCase();
  const status = f.status?.toLowerCase();
  const wf = f.workflow ? workflowFile(f.workflow) : undefined;
  return runs.filter(
    (r) =>
      (!ref || r.ref === ref) &&
      (!sha || r.sha.toLowerCase().startsWith(sha)) &&
      (!f.event || r.event === f.event) &&
      (!status || r.status === status || r.conclusion === status) &&
      (!wf || r.workflow === wf)
  );
}

export function formatDuration(s: number | undefined): string {
  if (s === undefined) return '—';
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}m${String(s % 60).padStart(2, '0')}s` : `${s}s`;
}

/** `2026-12-16T10:02:33Z` → `2026-12-16 10:02` (UTC, as the API gives it). */
function shortTime(t: string | undefined): string {
  if (!t) return '—';
  const m = t.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
  return m ? `${m[1]} ${m[2]}` : t;
}

/** One line per run. */
export function formatRun(r: CiRun): string {
  const state = r.conclusion ? `${r.status}/${r.conclusion}` : r.status || '?';
  const num = r.number !== undefined ? `#${r.number}` : '#?';
  return [
    `${num} id ${r.id}`,
    r.workflow || '?',
    r.event || '?',
    r.ref || '?',
    r.sha ? r.sha.slice(0, 7) : '?',
    state,
    shortTime(r.started),
    formatDuration(r.duration),
    r.url,
  ].join('  ');
}

export function formatRuns(backend: string, repo: string, runs: CiRun[], note = ''): string {
  if (runs.length === 0) return `[${backend}] No CI runs for ${repo} matching the filter.${note}`;
  return [`[${backend}] CI RUNS — ${repo} (${runs.length})`, ...runs.map((r) => `  ${formatRun(r)}`)].join('\n') + note;
}

// ────────────────────────────────────────────────────────────────
// Logs
// ────────────────────────────────────────────────────────────────

export const DEFAULT_TAIL = 80;
export const MAX_TAIL = 400;
/** Hard cap on the characters one job contributes, after the line tail. */
export const MAX_JOB_CHARS = 16_000;
const MAX_ERROR_LINES = 10;

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s?/;

/** Strip ANSI colour codes and the leading ISO timestamp of every line. */
export function cleanLogLines(text: string): string[] {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.replace(ANSI, '').replace(TIMESTAMP, ''));
}

/**
 * Forgejo 17 may answer a job log as NDJSON (`{time, content}` per line) even
 * when text was asked for: turn that into plain lines. Plain text passes through.
 */
export function ndjsonToText(text: string): string {
  const first = text.split('\n').find((l) => l.trim() !== '');
  if (!first || !first.trimStart().startsWith('{')) return text;
  const lines: string[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const o = JSON.parse(line);
      lines.push(typeof o?.content === 'string' ? o.content : line);
    } catch {
      return text; // not NDJSON after all
    }
  }
  return lines.join('\n');
}

/** Clamp a requested tail to 1..MAX_TAIL, default DEFAULT_TAIL. */
export function clampTail(tail: number | undefined): number {
  if (tail === undefined || !Number.isFinite(tail)) return DEFAULT_TAIL;
  return Math.min(MAX_TAIL, Math.max(1, Math.floor(tail)));
}

/**
 * The capped view of one job log: error lines first (`##[error]`, `::error`,
 * `Error:`), then the last `tail` lines, then a character cap. Pure.
 */
export function tailLog(text: string, tail: number): string {
  let lines = cleanLogLines(text);
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop();
  const errors = lines
    .filter((l) => /##\[error\]|::error|^\s*Error:|\bFAIL(ED)?\b/.test(l))
    .slice(0, MAX_ERROR_LINES);
  const total = lines.length;
  const cut = total > tail;
  lines = lines.slice(-tail);
  let body = lines.join('\n');
  if (body.length > MAX_JOB_CHARS) body = `…${body.slice(-MAX_JOB_CHARS)}`;
  const out: string[] = [];
  if (errors.length > 0) out.push('  errors:', ...errors.map((e) => `    ${e.trim()}`));
  out.push(cut ? `  last ${tail} of ${total} lines:` : `  log (${total} lines):`, body);
  return out.join('\n');
}
