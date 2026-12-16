// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * Backend-neutral review threads for `forge_pr_threads` (#129): filters
 * (state, since, author, path) for both output formats, the severity derived
 * from a thread's first line, and the `structured` line format. Comment texts
 * are printed in full (#128).
 */

import { normalizeCommentBody } from './comment-text';

export type ThreadState = 'open' | 'resolved' | 'all';

export interface ThreadFilter {
  state: ThreadState;
  /** Epoch ms; a thread matches with at least one comment at or after it. */
  since: number | null;
  /** As given, for the header. */
  sinceRaw: string | null;
  /** Lower-case login without a leading `@`. */
  author: string | null;
  /** Exact path or prefix. */
  path: string | null;
}

/** Minimal shape the filter reads; both backend thread views map onto it. */
export interface FilterableThread {
  resolved: boolean;
  path: string | null;
  comments: { author: string; createdAt: string }[];
}

export interface ReviewComment {
  id: string;
  author: string;
  date: string;
  body: string;
}

/** One thread in the `structured` schema. */
export interface ReviewThread {
  id: string;
  /** `comment`: a general comment that cannot be resolved (review body, conversation comment, individual note). */
  state: 'open' | 'resolved' | 'comment';
  /** `null` when the forge could not say (GitLab without the MR head). */
  outdated: boolean | null;
  /** `null` for a general comment. */
  path: string | null;
  line: number | null;
  /** Commit the thread refers to, when the forge reports one. */
  commit: string | null;
  severity: string;
  /** Id for forge_pr_reply_thread; `null` for general comments (reply with a normal comment). */
  replyTarget: string | null;
  comments: ReviewComment[];
  /** Above `comments.length` when a per-thread cap cut the comment list. */
  commentTotal: number;
}

export interface ThreadArgs {
  state?: unknown;
  include_resolved?: unknown;
  since?: unknown;
  author?: unknown;
  path?: unknown;
}

/** Args → filter. `state` wins over the `include_resolved` alias. */
export function parseThreadFilter(args: ThreadArgs): { ok: true; filter: ThreadFilter } | { ok: false; error: string } {
  let state: ThreadState = args.include_resolved === true ? 'all' : 'open';
  if (args.state !== undefined) {
    if (args.state !== 'open' && args.state !== 'resolved' && args.state !== 'all') {
      return { ok: false, error: `state must be open, resolved or all (got ${String(args.state)})` };
    }
    state = args.state;
  }

  let since: number | null = null;
  let sinceRaw: string | null = null;
  if (typeof args.since === 'string' && args.since.trim() !== '') {
    sinceRaw = args.since.trim();
    since = parseIsoInstant(sinceRaw);
    if (since === null) {
      return {
        ok: false,
        error: `since is not an ISO 8601 date (YYYY-MM-DD or YYYY-MM-DDThh:mm[:ss][Z|±hh:mm]): ${sinceRaw}`,
      };
    }
  }

  const author =
    typeof args.author === 'string' && args.author.trim() !== '' ? args.author.trim().replace(/^@/, '').toLowerCase() : null;
  const path = typeof args.path === 'string' && args.path.trim() !== '' ? args.path.trim().replace(/^\.\//, '') : null;

  return { ok: true, filter: { state, since, sinceRaw, author, path } };
}

const ISO_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})?)?$/i;

/**
 * Strict ISO 8601 date or timestamp → epoch ms, `null` when invalid (#132).
 * Calendar-checked (`2026-02-30` is rejected, not rolled over); a date alone
 * is UTC midnight, a timestamp without `Z`/offset is read as UTC — so the
 * result never depends on the server's time zone.
 */
export function parseIsoInstant(raw: string): number | null {
  const m = ISO_INSTANT.exec(raw.trim());
  if (!m) return null;
  const [, y, mo, d, h = '0', mi = '0', s = '0', frac = '', zone] = m;
  const year = Number(y), month = Number(mo), day = Number(d);
  const hour = Number(h), minute = Number(mi), second = Number(s);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;

  let offsetMinutes = 0;
  if (zone && zone.toUpperCase() !== 'Z') {
    const z = /^([+-])(\d{2}):?(\d{2})$/.exec(zone)!;
    const oh = Number(z[2]), om = Number(z[3]);
    if (oh > 23 || om > 59) return null;
    offsetMinutes = (z[1] === '-' ? -1 : 1) * (oh * 60 + om);
  }
  const ms = frac ? Math.floor(Number(`0.${frac}`) * 1000) : 0;
  return Date.UTC(year, month - 1, day, hour, minute, second, ms) - offsetMinutes * 60_000;
}

/** `path` matches the filter exactly or lies below it (prefix at a `/` boundary, #132). */
export function pathMatches(path: string, filter: string): boolean {
  const base = filter.replace(/\/+$/, '');
  if (base === '') return true;
  return path === base || path.startsWith(`${base}/`);
}

/** Filters other than the default (`state: open`) are "custom"; the default text output stays unchanged. */
export function hasCustomFilter(f: ThreadFilter): boolean {
  return f.since !== null || f.author !== null || f.path !== null || f.state === 'resolved';
}

/** since/author/path only; the state split is the caller's (text mode reports hidden resolved threads). */
export function matchesContent(t: FilterableThread, f: ThreadFilter): boolean {
  if (f.path !== null && (t.path === null || !pathMatches(t.path, f.path))) return false;
  if (f.author !== null && !t.comments.some((c) => c.author.toLowerCase() === f.author)) return false;
  if (f.since !== null) {
    const since = f.since;
    if (!t.comments.some((c) => { const at = Date.parse(c.createdAt); return !Number.isNaN(at) && at >= since; })) return false;
  }
  return true;
}

export function matchesState(resolved: boolean, state: ThreadState): boolean {
  return state === 'all' || (state === 'open' ? !resolved : resolved);
}

/** ` · filter state=open since=… author=… path=…`, empty for the default filter. */
export function describeFilter(f: ThreadFilter, forceState = false): string {
  const parts: string[] = [];
  if (forceState || f.state !== 'open' || hasCustomFilter(f)) parts.push(`state=${f.state}`);
  if (f.sinceRaw !== null) parts.push(`since=${f.sinceRaw}`);
  if (f.author !== null) parts.push(`author=${f.author}`);
  if (f.path !== null) parts.push(`path=${f.path}`);
  return parts.join(' ');
}

const SEVERITIES: [RegExp, string][] = [
  [/\bblock(?:er|ing)\b/i, 'Blocker'],
  [/\bcritical\b/i, 'Critical'],
  [/\bimportant\b/i, 'Important'],
  [/\bmajor\b/i, 'Major'],
  [/\bmedium\b/i, 'Medium'],
  [/\bminor\b/i, 'Minor'],
  [/\blow\b/i, 'Low'],
  [/\bnit(?:pick)?\b/i, 'Nit'],
  [/\bsuggestion\b/i, 'Suggestion'],
  [/\bquestion\b/i, 'Question'],
];

/**
 * Severity from the title (first non-empty line) of the first comment, only
 * where it is marked as a label: `**Important**`, `[Nit]`, `Nit:`, `🔴 Blocker -`,
 * `Severity: Major`. Prose mentioning "important" later in the line does not count.
 */
export function deriveSeverity(body: string): string {
  const title = normalizeCommentBody(body).split('\n').find((l) => l.trim() !== '') ?? '';
  // Drop leading markup and symbols (`#`, `>`, `**`, `[`, emoji), then an optional `Severity:`.
  const rest = title
    .replace(/^[^\p{L}]+/u, '')
    .replace(/^severity\s*[:=]\s*[^\p{L}]*/iu, '');
  // The first word counts only when a label terminator follows it: `:`, `]`, `)`, `*`, `_`, `|`,
  // a dash after a space, or the end of the title.
  const m = rest.match(/^(\p{L}+)(?:[:\])*_|]|\s+[-–—|:]|\s*$)/u);
  if (!m) return '';
  for (const [re, name] of SEVERITIES) if (re.test(m[1]!)) return name;
  return '';
}

export interface StructuredHeader {
  /** `GITHUB PR #7`, `GITLAB MR !1069` */
  target: string;
  /** Counts over every thread read, before filters. */
  total: number;
  open: number;
  resolved: number;
  general: number;
  filter: ThreadFilter;
  /** Count caps that cut the read, already phrased; empty when nothing was cut. */
  truncation: string[];
}

const yesNo = (v: boolean | null) => (v === null ? 'unknown' : v ? 'yes' : 'no');

/**
 * Fixed line format modelled on `git_log_structured`: a header block, then per
 * thread `key value` lines and one `comment` line per comment with its full
 * body indented by two spaces. `-` marks an empty value.
 */
export function formatStructuredThreads(h: StructuredHeader, threads: ReviewThread[]): string {
  const lines = [
    `REVIEW THREADS — ${h.target}`,
    `  total     ${h.total} (${h.open} open, ${h.resolved} resolved, ${h.general} general)`,
    `  shown     ${threads.length}`,
    `  filter    ${describeFilter(h.filter, true)}`,
    `  truncated ${h.truncation.length > 0 ? h.truncation.join('; ') : 'no'}`,
  ];
  for (const t of threads) {
    lines.push(
      '',
      `thread    ${t.id}`,
      `state     ${t.state}`,
      `outdated  ${yesNo(t.outdated)}`,
      `path      ${t.path ?? '-'}`,
      `line      ${t.line ?? '-'}`,
      `commit    ${t.commit ?? '-'}`,
      `severity  ${t.severity || '-'}`,
      `reply_to  ${t.replyTarget ?? '-'}`,
      `comments  ${t.comments.length}${t.commentTotal > t.comments.length ? ` of ${t.commentTotal} (truncated)` : ''}`
    );
    for (const c of t.comments) {
      lines.push(`comment   ${c.id || '-'} @${c.author} ${c.date || '-'}`);
      const body = normalizeCommentBody(c.body);
      if (body !== '') lines.push(...body.split('\n').map((l) => (l.trim() === '' ? '' : `  ${l}`)));
    }
  }
  return lines.join('\n');
}

/** Pure: filter structured threads by state and content. General comments match `all` only (or a non-state filter with `all`). */
export function filterReviewThreads(threads: ReviewThread[], f: ThreadFilter): ReviewThread[] {
  return threads.filter((t) => {
    if (t.state === 'comment' ? f.state !== 'all' : !matchesState(t.state === 'resolved', f.state)) return false;
    return matchesContent({ resolved: t.state === 'resolved', path: t.path, comments: t.comments.map((c) => ({ author: c.author, createdAt: c.date })) }, f);
  });
}

/**
 * Text mode: content filter, then the state split. `hidden` counts resolved threads
 * left out by `state: open` — the number the default header already reports.
 */
export function splitForText<T>(
  all: T[],
  f: ThreadFilter,
  view: (t: T) => FilterableThread
): { threads: T[]; hidden: number } {
  const matching = all.filter((t) => matchesContent(view(t), f));
  const threads = matching.filter((t) => matchesState(view(t).resolved, f.state));
  return { threads, hidden: f.state === 'open' ? matching.length - threads.length : 0 };
}

/** Appends ` · filter …` to the first line of a text listing when a custom filter is set. */
export function withFilterNote(text: string, f: ThreadFilter): string {
  if (!hasCustomFilter(f)) return text;
  const nl = text.indexOf('\n');
  const note = ` · filter ${describeFilter(f)}`;
  return nl === -1 ? text + note : text.slice(0, nl) + note + text.slice(nl);
}

export function countThreads(threads: ReviewThread[]): { total: number; open: number; resolved: number; general: number } {
  return {
    total: threads.length,
    open: threads.filter((t) => t.state === 'open').length,
    resolved: threads.filter((t) => t.state === 'resolved').length,
    general: threads.filter((t) => t.state === 'comment').length,
  };
}
