// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * GitLab merge request discussions (#126): read comments and resolvable
 * threads, reply to and resolve a thread, plus the review facts for
 * `forge_pr_status`. Every call goes through `gitlabApi`, so the token comes
 * from the configured host entry and is never sent anywhere else.
 */

import { formatCommentBlock } from './comment-text';
import { isBotLogin } from './gh-reviews';
import {
  countThreads,
  deriveSeverity,
  filterReviewThreads,
  formatStructuredThreads,
  splitForText,
  withFilterNote,
  type ReviewThread,
  type ThreadFilter,
} from './review-threads';
import { getGitLabConfig, gitlabApi, type GitLabApiInit, type GitLabConfig } from './gitlab-utils';

/** Pages of 100 discussions; a MR with more than this is reported as truncated. */
export const GITLAB_DISCUSSION_PAGES = 10;

/** One GitLab MR thread in the same shape `forge_pr_threads` prints for GitHub. */
export interface GitlabThreadView {
  /** Discussion id: the handle for forge_pr_resolve_thread and forge_pr_reply_thread. */
  id: string;
  path: string;
  line: number | null;
  isResolved: boolean;
  /** Author username of the first note. */
  author: string;
  bot: boolean;
  /** Every non-system note of the discussion, oldest first, full text (#128: never truncated). */
  notes: { id: string; author: string; createdAt: string; body: string }[];
  /** Ids of the non-system notes, oldest first. */
  noteIds: string[];
}

interface Note {
  id: string;
  author: string;
  bot: boolean;
  body: string;
  createdAt: string;
  path: string;
  line: number | null;
  resolvable: boolean;
  resolved: boolean;
  /** `position.head_sha`: the MR version the diff note was written on. */
  headSha: string | null;
}

/** `group/project` or an already encoded id → the form the API path needs. */
export function gitlabProjectPath(project: string): string {
  return project.includes('/') ? encodeURIComponent(project) : project;
}

function toNote(raw: any): Note | null {
  if (!raw || raw.system === true) return null;
  const username = typeof raw.author?.username === 'string' ? raw.author.username : 'unknown';
  const position = raw.position ?? null;
  const path = typeof position?.new_path === 'string' ? position.new_path : typeof position?.old_path === 'string' ? position.old_path : '';
  const lineValue = position?.new_line ?? position?.old_line;
  return {
    id: raw.id != null ? String(raw.id) : '',
    author: username,
    bot: raw.author?.bot === true || isBotLogin(username),
    body: typeof raw.body === 'string' ? raw.body : '',
    createdAt: typeof raw.created_at === 'string' ? raw.created_at : '',
    path,
    line: typeof lineValue === 'number' ? lineValue : null,
    resolvable: raw.resolvable === true,
    resolved: raw.resolved === true,
    headSha: typeof position?.head_sha === 'string' ? position.head_sha : null,
  };
}

/** Pure: raw discussions → notes per discussion, system notes dropped. */
function discussionNotes(discussions: unknown): { id: string; notes: Note[] }[] {
  return (Array.isArray(discussions) ? discussions : [])
    .map((d: any) => ({
      id: typeof d?.id === 'string' ? d.id : '',
      notes: (Array.isArray(d?.notes) ? d.notes : []).map(toNote).filter((n: Note | null): n is Note => n !== null),
    }))
    .filter((d) => d.notes.length > 0);
}

/**
 * Pure: raw discussions → resolvable threads. A discussion counts as a thread
 * when its first note is resolvable (inline diff notes and threads started on
 * the MR); it is resolved when every resolvable note is resolved.
 */
export function mapGitlabThreads(discussions: unknown): GitlabThreadView[] {
  return discussionNotes(discussions)
    .filter((d) => d.notes[0]!.resolvable)
    .map((d) => {
      const first = d.notes[0]!;
      const resolvable = d.notes.filter((n) => n.resolvable);
      return {
        id: d.id,
        path: first.path,
        line: first.line,
        isResolved: resolvable.length > 0 && resolvable.every((n) => n.resolved),
        author: first.author,
        bot: first.bot,
        notes: d.notes.map((n) => ({ id: n.id, author: n.author, createdAt: n.createdAt, body: n.body })),
        noteIds: d.notes.map((n) => n.id),
      };
    });
}

/**
 * Pure: raw discussions → structured threads (#129). Resolvable discussions keep
 * their state; every other discussion (individual notes, non-resolvable comments)
 * is a general thread (`state: comment`). `commit` is the first note's
 * `position.head_sha`; a diff note is `outdated` when that differs from the MR's
 * current head (`mrHeadSha`), i.e. it was written on an older version of the MR —
 * `null` (unknown) when the head could not be read.
 */
export function gitlabReviewThreads(discussions: unknown, mrHeadSha: string | null): ReviewThread[] {
  return discussionNotes(discussions).map((d) => {
    const first = d.notes[0]!;
    const resolvable = d.notes.filter((n) => n.resolvable);
    const thread = first.resolvable;
    const state: ReviewThread['state'] = !thread
      ? 'comment'
      : resolvable.every((n) => n.resolved)
        ? 'resolved'
        : 'open';
    return {
      id: d.id,
      state,
      outdated: first.headSha === null ? false : mrHeadSha === null ? null : first.headSha !== mrHeadSha,
      path: first.path || null,
      line: first.line,
      commit: first.headSha,
      severity: deriveSeverity(first.body),
      // Only a resolvable discussion is a thread to reply to; general notes get `reply_to -` (#132).
      replyTarget: thread ? d.id : null,
      comments: d.notes.map((n) => ({ id: n.id, author: n.author, date: n.createdAt, body: n.body })),
      commentTotal: d.notes.length,
    };
  });
}

/** Unresolved threads started by a human: what blocks a merge that requires resolved threads. */
export function openHumanThreads(threads: GitlabThreadView[]): GitlabThreadView[] {
  return threads.filter((t) => !t.isResolved && !t.bot);
}

function where(t: { path: string; line: number | null }): string {
  if (!t.path) return '(general)';
  return t.line != null ? `${t.path}:${t.line}` : t.path;
}

/** Summary line, same wording as the GitHub/Forgejo `threads` line. */
export function formatGitlabThreadLine(threads: GitlabThreadView[]): string {
  const open = openHumanThreads(threads);
  if (open.length === 0) return 'no open human threads';
  return `${open.length} open human thread(s) (${open.map(where).join(', ')}) — resolve with forge_pr_resolve_thread or in the GitLab UI`;
}

const day = (iso: string) => (iso ? iso.slice(0, 10) : '????-??-??');

/**
 * Pure: all non-system notes in time order, each with its full text (#128), newest `limit`.
 * Notes inside an unresolved human thread are marked `OPEN`, inside a resolved one `resolved`.
 */
export function formatGitlabMrComments(iid: number, discussions: unknown, limit: number, truncated = false): string {
  const threads = mapGitlabThreads(discussions);
  const state = new Map(threads.map((t) => [t.id, t.isResolved ? 'resolved ' : t.bot ? '' : 'OPEN ']));

  const entries: { at: string; line: string }[] = [];
  for (const d of discussionNotes(discussions)) {
    const inThread = state.has(d.id);
    const mark = state.get(d.id) ?? '';
    for (const n of d.notes) {
      // Plain MR comments read like the GitHub/Forgejo conversation; thread notes carry state + location.
      const loc = n.path || inThread ? ` ${mark}${where(n)}` : '';
      entries.push({
        at: n.createdAt,
        line: formatCommentBlock(`  ${day(n.createdAt)} ${n.author}${n.bot ? ' (bot)' : ''}${loc}`, n.body),
      });
    }
  }

  entries.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const shown = entries.slice(-limit);
  const count = shown.length < entries.length ? `last ${shown.length} of ${entries.length}` : `${entries.length}`;

  return [
    `GITLAB MR !${iid} — ${count} comment(s)${truncated ? ' (discussion list truncated)' : ''}`,
    `  threads   ${formatGitlabThreadLine(threads)}`,
    ...(shown.length > 0 ? ['', ...shown.map((e) => e.line)] : []),
  ].join('\n');
}

/** Pure: one header line per thread, same fields as `formatGhThreads`, then every note in full. */
export function formatGitlabThreads(
  iid: number,
  threads: GitlabThreadView[],
  hiddenResolved: number,
  truncated = false
): string {
  const suffix = truncated ? ' (discussion list truncated)' : '';
  const header =
    hiddenResolved > 0
      ? `GITLAB MR !${iid} — ${threads.length} open review thread(s) (${hiddenResolved} resolved hidden; include_resolved=true to show)${suffix}`
      : `GITLAB MR !${iid} — ${threads.length} review thread(s)${suffix}`;

  if (threads.length === 0) return `${header}\n${hiddenResolved > 0 ? '' : '  none'}`.trimEnd();

  const lines = threads.map((t) => {
    const bot = t.bot ? ' (bot)' : '';
    const notes = t.notes.map((n) => formatCommentBlock(`    ${day(n.createdAt)} @${n.author} (${n.id})`, n.body, '      '));
    return [
      `  ${t.id} [${t.isResolved ? 'resolved' : 'open'}] ${where(t)} @${t.author}${bot} (${t.noteIds.length} comment(s); reply target ${t.id})`,
      ...notes,
    ].join('\n');
  });

  return [header, ...lines].join('\n');
}

/** All discussions of a MR, following pages up to `GITLAB_DISCUSSION_PAGES`. */
export async function fetchGitlabDiscussions(
  project: string,
  iid: number,
  config: GitLabConfig,
  init?: Pick<GitLabApiInit, 'signal' | 'timeoutMs'>
): Promise<{ ok: true; discussions: any[]; truncated: boolean } | { ok: false; error: string }> {
  const discussions: any[] = [];
  for (let page = 1; page <= GITLAB_DISCUSSION_PAGES; page++) {
    const result = await gitlabApi(
      `projects/${gitlabProjectPath(project)}/merge_requests/${iid}/discussions?per_page=100&page=${page}`,
      config,
      init
    );
    if (!result.ok) return { ok: false, error: result.error ?? `HTTP ${result.status}` };
    // A 200 with a non-array body (login page, wrong API subpath, unparseable JSON) is an error,
    // never "no discussions".
    if (!Array.isArray(result.data)) {
      return { ok: false, error: `GitLab returned no discussion list (page ${page}) — check GITLAB_HOST` };
    }
    const batch: any[] = result.data;
    discussions.push(...batch);
    if (batch.length < 100) return { ok: true, discussions, truncated: false };
  }
  return { ok: true, discussions, truncated: true };
}

/** Resolve one discussion; reports the `resolved` state GitLab returns. */
export async function resolveGitlabThread(
  project: string,
  iid: number,
  discussionId: string,
  config: GitLabConfig
): Promise<{ ok: true; isResolved: boolean } | { ok: false; error: string }> {
  if (!discussionId.trim()) return { ok: false, error: 'threadId is required' };
  const result = await gitlabApi(
    `projects/${gitlabProjectPath(project)}/merge_requests/${iid}/discussions/${encodeURIComponent(discussionId)}?resolved=true`,
    config,
    { method: 'PUT' }
  );
  if (!result.ok) return { ok: false, error: result.error ?? `HTTP ${result.status}` };
  if (!Array.isArray(result.data?.notes)) {
    return { ok: false, error: 'GitLab did not return the discussion, so its resolved state is unknown' };
  }
  const threads = mapGitlabThreads([result.data]);
  return { ok: true, isResolved: threads[0]?.isResolved === true };
}

/** Add a note to an existing discussion; does not resolve it. */
export async function replyGitlabThread(
  project: string,
  iid: number,
  discussionId: string,
  body: string,
  config: GitLabConfig
): Promise<{ ok: true; noteId: string } | { ok: false; error: string }> {
  if (!discussionId.trim()) return { ok: false, error: 'commentId (the discussion id) is required' };
  if (!body.trim()) return { ok: false, error: 'body is required' };
  const result = await gitlabApi(
    `projects/${gitlabProjectPath(project)}/merge_requests/${iid}/discussions/${encodeURIComponent(discussionId)}/notes`,
    config,
    { method: 'POST', body: { body } }
  );
  if (!result.ok) return { ok: false, error: result.error ?? `HTTP ${result.status}` };
  if (result.data?.id == null) return { ok: false, error: 'GitLab did not return the created note id' };
  return { ok: true, noteId: String(result.data.id) };
}

/** Pure: review lines for `forge_pr_status` from the MR and its approvals. */
export function formatGitlabReviewLines(mr: any, approvals: any | null): string[] {
  const lines: string[] = [];
  if (typeof mr?.blocking_discussions_resolved === 'boolean') {
    lines.push(`  Threads:   ${mr.blocking_discussions_resolved ? 'all blocking threads resolved' : 'unresolved blocking threads'}`);
  }

  const reviewers = (Array.isArray(mr?.reviewers) ? mr.reviewers : [])
    .map((r: any) => r?.username)
    .filter((u: unknown): u is string => typeof u === 'string');
  lines.push(`  Reviewers: ${reviewers.length > 0 ? reviewers.join(', ') : 'none'}`);

  if (approvals) {
    const by = (Array.isArray(approvals.approved_by) ? approvals.approved_by : [])
      .map((a: any) => a?.user?.username)
      .filter((u: unknown): u is string => typeof u === 'string');
    const left = typeof approvals.approvals_left === 'number' ? approvals.approvals_left : null;
    const parts = [by.length > 0 ? `approved by ${by.join(', ')}` : 'no approvals'];
    if (left != null && left > 0) parts.push(`${left} more required`);
    lines.push(`  Approvals: ${parts.join(' · ')}`);
  } else {
    lines.push('  Approvals: unknown (approvals endpoint unavailable)');
  }
  return lines;
}

/** `forge_pr_comments` for GitLab. */
export async function getGitlabMrComments(project: string, iid: number, limit: number, cwd: string): Promise<string> {
  const cfg = getGitLabConfig(cwd);
  if (!cfg.ok) return cfg.message;
  const result = await fetchGitlabDiscussions(project, iid, cfg.config);
  if (!result.ok) return `Failed to read discussions of MR !${iid}: ${result.error}`;
  return formatGitlabMrComments(iid, result.discussions, limit, result.truncated);
}

/** `forge_pr_threads` for GitLab: text (default, unchanged without filters) or structured (#129). */
export async function getGitlabMrThreads(
  project: string,
  iid: number,
  filter: ThreadFilter,
  format: 'text' | 'structured',
  cwd: string
): Promise<string> {
  const cfg = getGitLabConfig(cwd);
  if (!cfg.ok) return cfg.message;
  const result = await fetchGitlabDiscussions(project, iid, cfg.config);
  if (!result.ok) return `Failed to read discussions of MR !${iid}: ${result.error}`;

  if (format === 'structured') {
    const mr = await gitlabApi(`projects/${gitlabProjectPath(project)}/merge_requests/${iid}`, cfg.config);
    // A failed request or an empty sha leaves the head unknown, so `outdated` prints `unknown` (#132).
    const head = mr.ok
      ? [mr.data?.diff_refs?.head_sha, mr.data?.sha].find((v): v is string => typeof v === 'string' && v.trim() !== '') ?? null
      : null;
    const all = gitlabReviewThreads(result.discussions, head);
    return formatStructuredThreads(
      {
        target: `GITLAB MR !${iid}`,
        ...countThreads(all),
        filter,
        truncation: result.truncated ? [`discussions: first ${GITLAB_DISCUSSION_PAGES} pages of 100`] : [],
      },
      filterReviewThreads(all, filter)
    );
  }

  const all = mapGitlabThreads(result.discussions);
  const { threads, hidden } = splitForText(all, filter, (t) => ({
    resolved: t.isResolved,
    path: t.path || null,
    comments: t.notes,
  }));
  return withFilterNote(formatGitlabThreads(iid, threads, hidden, result.truncated), filter);
}
