// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { runGh } from './gh-utils';
import { formatCommentBlock } from './comment-text';
import { deriveSeverity, type ReviewThread } from './review-threads';

/**
 * Review state of a GitHub PR, shaped for the merge rule "an open human thread
 * blocks merge regardless of score". Bot findings are advisory and never block.
 *
 * GitHub splits review data across two sources:
 *   - REST `pulls/{pr}/reviews` carries the verdicts (APPROVED /
 *     CHANGES_REQUESTED / COMMENTED / DISMISSED / PENDING) but no resolution.
 *   - GraphQL `reviewThreads` is the only place `isResolved` exists (REST
 *     `/threads` does not exist). A thread counts as open human when it is
 *     unresolved and contains a comment by a human other than the PR author.
 *     A reply alone never resolves a thread — it is resolved in the GitHub UI.
 *
 * Changes requested: the latest non-dismissed APPROVED / CHANGES_REQUESTED
 * verdict per human reviewer decides. GitHub exposes neither `stale` nor a
 * dismissal flag on the review list, so every non-DISMISSED review is active.
 */

export interface GhReviewComment {
  author: string;
  path: string;
  line: number | null;
  body: string;
  createdAt: string;
  bot: boolean;
}

export interface GhReview {
  author: string;
  state: string;
  body: string;
  submittedAt: string;
  dismissed: boolean;
  active: boolean;
  bot: boolean;
}

export interface GhThread {
  key: string;
  path: string;
  line: number | null;
  resolved: boolean;
  outdated: boolean;
  comments: GhReviewComment[];
}

export interface GhReviewSummary {
  reviews: GhReview[];
  threads: GhThread[];
  /** Unresolved threads with a comment by a human other than the PR author. */
  openHumanThreads: GhThread[];
  /** Humans whose latest active review is CHANGES_REQUESTED. */
  changesRequestedBy: string[];
  /**
   * The GraphQL read hit a count cap: more than 100 threads, or a thread with more
   * than 100 comments (`totalCount` above the nodes returned). Printed, never silent (#128).
   */
  truncated: boolean;
}

/** `coderabbitai[bot]`, `renovate-bot`, `ci_bot`, `bot` — login-based heuristic (`abbot` is human). */
export function isBotLogin(login: string): boolean {
  // Deliberately mirrors src/lib/forgejo-reviews.ts — the heuristic is forge-agnostic.
  return /(?:\[bot\]|[-_]bot)$|^bot$/i.test(login);
}

/** Pure: raw REST reviews + GraphQL threads → summary. Exported for testing. */
export function summarizeGhReviews(
  rawReviews: unknown,
  rawThreads: unknown,
  prAuthor: string,
  totalThreads?: number
): GhReviewSummary {
  const reviews: GhReview[] = (Array.isArray(rawReviews) ? rawReviews : []).map((r: any) => {
    const author = r?.user?.login ?? 'unknown';
    const state = String(r?.state ?? '');
    return {
      author,
      state,
      body: typeof r?.body === 'string' ? r.body : '',
      submittedAt: typeof r?.submitted_at === 'string'
        ? r.submitted_at
        : typeof r?.submittedAt === 'string'
          ? r.submittedAt
          : '',
      dismissed: state === 'DISMISSED',
      active: state !== 'DISMISSED',
      bot: isBotLogin(author),
    };
  });

  const threads: GhThread[] = (Array.isArray(rawThreads) ? rawThreads : []).map((t: any) => {
    const rawComments = Array.isArray(t?.comments?.nodes) ? t.comments.nodes : [];
    const first = rawComments[0];
    const path = typeof t?.path === 'string' ? t.path : (first?.path ?? '');
    const line = typeof t?.line === 'number' ? t.line : (typeof first?.line === 'number' ? first.line : null);

    const comments: GhReviewComment[] = rawComments.map((c: any) => {
      const author = c?.author?.login ?? 'unknown';
      return {
        author,
        path: typeof c?.path === 'string' ? c.path : path,
        line: typeof c?.line === 'number' ? c.line : null,
        body: typeof c?.body === 'string' ? c.body : '',
        createdAt: typeof c?.createdAt === 'string' ? c.createdAt : '',
        bot: isBotLogin(author),
      };
    });

    return {
      key: `${path}:${line ?? ''}`,
      path,
      line,
      resolved: t?.isResolved === true,
      outdated: t?.isOutdated === true,
      comments,
    };
  });

  const openHumanThreads = threads.filter(
    (t) => !t.resolved && t.comments.some((c) => !c.bot && c.author !== prAuthor)
  );

  // Latest active verdict per human reviewer decides.
  const latest = new Map<string, GhReview>();
  for (const r of reviews) {
    if (r.bot || !r.active || r.author === prAuthor) continue;
    if (!['APPROVED', 'CHANGES_REQUESTED'].includes(r.state)) continue;
    const prev = latest.get(r.author);
    if (!prev || r.submittedAt >= prev.submittedAt) latest.set(r.author, r);
  }
  const changesRequestedBy = [...latest.values()]
    .filter((r) => r.state === 'CHANGES_REQUESTED')
    .map((r) => r.author);

  const nodes: any[] = Array.isArray(rawThreads) ? rawThreads : [];
  const truncated =
    (typeof totalThreads === 'number' && totalThreads > nodes.length) ||
    nodes.some((t: any) => commentTotal(t) > (Array.isArray(t?.comments?.nodes) ? t.comments.nodes.length : 0));

  return { reviews, threads, openHumanThreads, changesRequestedBy, truncated };
}

/** `comments.totalCount` of a raw thread, falling back to the nodes read. */
function commentTotal(t: any): number {
  const read = Array.isArray(t?.comments?.nodes) ? t.comments.nodes.length : 0;
  return typeof t?.comments?.totalCount === 'number' ? t.comments.totalCount : read;
}

/** One line for status/merge output, e.g. `2 open human thread(s) · changes requested by bob`. */
export function formatGhReviewLine(summary: GhReviewSummary): string {
  const line = formatGhReviewVerdict(summary);
  return summary.truncated
    ? `${line} · review threads truncated (first 100 threads / 100 comments per thread read)`
    : line;
}

function formatGhReviewVerdict(summary: GhReviewSummary): string {
  const parts: string[] = [];
  if (summary.openHumanThreads.length > 0) {
    const where = summary.openHumanThreads
      .map((t) => (t.line ? `${t.path}:${t.line}` : t.path))
      .join(', ');
    parts.push(
      `${summary.openHumanThreads.length} open human thread(s) (${where}) — resolve in the GitHub UI`
    );
  }
  if (summary.changesRequestedBy.length > 0) {
    parts.push(`changes requested by ${summary.changesRequestedBy.join(', ')}`);
  }
  if (parts.length === 0) {
    const approved = summary.reviews.filter((r) => r.active && r.state === 'APPROVED' && !r.bot);
    return approved.length > 0
      ? `no open human threads · approved by ${[...new Set(approved.map((r) => r.author))].join(', ')}`
      : 'no open human threads';
  }
  return parts.join(' · ');
}

/**
 * Internal: fetch a REST array, following pagination when gh supports `--slurp`
 * and falling back to the first page otherwise. `null` when the request fails.
 */
async function fetchRestArray(path: string, cwd: string): Promise<unknown | null> {
  try {
    const out = await runGh(['api', path, '--paginate', '--slurp'], cwd);
    const parsed = JSON.parse(out);
    if (Array.isArray(parsed) && parsed.length > 0 && Array.isArray(parsed[0])) {
      return (parsed as unknown[][]).flat();
    }
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    try {
      return JSON.parse(await runGh(['api', path], cwd));
    } catch {
      return null;
    }
  }
}

const REVIEW_THREADS_QUERY = `query($owner: String!, $name: String!, $pr: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) {
      reviewThreads(first: 100) {
        totalCount
        nodes { isResolved isOutdated path line
          comments(first: 100) { totalCount nodes { author { login } body path line createdAt } } }
      }
    }
  }
}`;

// ────────────────────────────────────────────────────────────────
// Thread inspection / resolution / reply (four-bytes/four-opencode-git#96)
// ────────────────────────────────────────────────────────────────


/** One comment of a review thread, full text. */
export interface GhThreadComment {
  /** REST `databaseId` as string, `''` when GitHub returned none. */
  id: string;
  author: string;
  createdAt: string;
  body: string;
}

/** One review thread as `forge_pr_threads` documents it. */
export interface GhReviewThreadView {
  /** GraphQL node id — the handle `forge_pr_resolve_thread` takes. */
  id: string;
  path: string;
  line: number | null;
  isResolved: boolean;
  isOutdated: boolean;
  isCollapsed: boolean;
  /** Author of the first comment. */
  author: string;
  /** Every comment of the thread, oldest first, with its full text (#128: never truncated). */
  comments: GhThreadComment[];
  /** `comments.totalCount`; above `comments.length` when the 100-comment cap cut the thread. */
  commentTotal: number;
  /**
   * The only id `forge_pr_reply_thread` accepts: the **first** comment of the
   * thread (REST `databaseId`). The GitHub replies API rejects a reply to a
   * reply, so later ids in `commentIds` are wrong targets. `null` when GitHub
   * returned no numeric id.
   */
  replyTargetId: string | null;
  /**
   * Every numeric REST comment id (`databaseId`) of the thread, oldest first.
   * GraphQL node ids are not usable for replies.
   */
  commentIds: string[];
}

/** Thread list query — includes the ids the older summary query omits. */
export const GH_THREADS_QUERY = `query($owner: String!, $name: String!, $pr: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) {
      reviewThreads(first: 100) {
        totalCount
        nodes {
          id isResolved isOutdated isCollapsed path line
          comments(first: 100) { totalCount nodes { id databaseId author { login } body createdAt originalCommit { oid } } }
        }
      }
      comments(first: 100) { totalCount nodes { databaseId author { login } body createdAt } }
      reviews(first: 100) { totalCount nodes { databaseId author { login } body submittedAt } }
    }
  }
}`;

/** `resolveReviewThread` mutation; the response repeats `isResolved` on purpose. */
export const GH_RESOLVE_THREAD_MUTATION = `mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}`;

/** Pure: raw GraphQL `reviewThreads.nodes` → the documented thread shape. */
export function mapGhThreads(rawThreads: unknown): GhReviewThreadView[] {
  return (Array.isArray(rawThreads) ? rawThreads : []).map((t: any) => {
    const comments: any[] = Array.isArray(t?.comments?.nodes) ? t.comments.nodes : [];
    const first = comments[0];
    const commentIds = comments
      .map((c: any) => c?.databaseId)
      .filter((id: unknown): id is number => typeof id === 'number')
      .map((id: number) => String(id));
    return {
      id: typeof t?.id === 'string' ? t.id : '',
      path: typeof t?.path === 'string' ? t.path : '',
      line: typeof t?.line === 'number' ? t.line : null,
      isResolved: t?.isResolved === true,
      isOutdated: t?.isOutdated === true,
      isCollapsed: t?.isCollapsed === true,
      author: typeof first?.author?.login === 'string' ? first.author.login : 'unknown',
      comments: comments.map((c: any) => ({
        id: typeof c?.databaseId === 'number' ? String(c.databaseId) : '',
        author: typeof c?.author?.login === 'string' ? c.author.login : 'unknown',
        createdAt: typeof c?.createdAt === 'string' ? c.createdAt : '',
        body: typeof c?.body === 'string' ? c.body : '',
      })),
      commentTotal: commentTotal(t),
      replyTargetId: commentIds[0] ?? null,
      commentIds,
    };
  });
}

/**
 * Parses a `gh api graphql` body. GraphQL reports application errors inside a
 * 200 response, so an `errors[]` payload is an error — never a silent success.
 */
export function parseGraphqlData(raw: string): any {
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('gh api graphql returned unparseable JSON');
  }

  const errors = parsed?.errors;
  if (Array.isArray(errors) && errors.length > 0) {
    const messages = errors.map((e: any) =>
      typeof e?.message === 'string' ? e.message : JSON.stringify(e)
    );
    throw new Error(`GraphQL error: ${messages.join('; ')}`);
  }
  if (parsed?.data == null) throw new Error('GraphQL response carried no data');
  return parsed.data;
}

async function runGraphql(args: string[], cwd: string): Promise<any> {
  try {
    return parseGraphqlData(await runGh(['api', 'graphql', ...args], cwd));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`gh api graphql failed: ${msg}`, { cause: err });
  }
}

function splitRepo(repo: string): [string, string] {
  const [owner, name] = repo.split('/');
  if (!owner || !name) {
    throw new Error(`Invalid repo format: "${repo}". Expected "owner/repo".`);
  }
  return [owner, name];
}

/** Runs `GH_THREADS_QUERY`; throws when the response carries no thread list. */
export async function fetchGhThreadData(repo: string, pr: number, cwd: string): Promise<{ pullRequest: any }> {
  const [owner, name] = splitRepo(repo);
  const data = await runGraphql(
    ['-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `pr=${pr}`, '-f', `query=${GH_THREADS_QUERY}`],
    cwd
  );
  const pullRequest = data?.repository?.pullRequest;
  if (!Array.isArray(pullRequest?.reviewThreads?.nodes)) throw new Error('GraphQL response carried no reviewThreads nodes');
  return { pullRequest };
}

const ghTotal = (conn: any, read: number): number => (typeof conn?.totalCount === 'number' ? conn.totalCount : read);

/**
 * Pure: `GH_THREADS_QUERY` pull request → structured threads (#129). Inline threads
 * keep their state; conversation comments and non-empty review bodies become general
 * threads (`state: comment`, `path: null`). `commit` is the first comment's original commit.
 */
export function ghReviewThreads(pullRequest: any): { threads: ReviewThread[]; truncation: string[] } {
  const nodes: any[] = Array.isArray(pullRequest?.reviewThreads?.nodes) ? pullRequest.reviewThreads.nodes : [];
  const login = (c: any) => (typeof c?.author?.login === 'string' ? c.author.login : 'unknown');
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const truncation: string[] = [];

  const inline: ReviewThread[] = mapGhThreads(nodes).map((t, i) => {
    const raw: any[] = Array.isArray(nodes[i]?.comments?.nodes) ? nodes[i].comments.nodes : [];
    const oid = raw[0]?.originalCommit?.oid;
    if (t.commentTotal > t.comments.length) truncation.push(`thread ${t.id}: first ${t.comments.length} of ${t.commentTotal} comments`);
    return {
      id: t.id,
      state: t.isResolved ? 'resolved' : 'open',
      outdated: t.isOutdated,
      path: t.path || null,
      line: t.line,
      commit: typeof oid === 'string' ? oid : null,
      severity: deriveSeverity(t.comments[0]?.body ?? ''),
      replyTarget: t.replyTargetId,
      comments: t.comments.map((c) => ({ id: c.id, author: c.author, date: c.createdAt, body: c.body })),
      commentTotal: t.commentTotal,
    };
  });
  const threadTotal = ghTotal(pullRequest?.reviewThreads, nodes.length);
  if (threadTotal > nodes.length) truncation.unshift(`threads: first ${nodes.length} of ${threadTotal}`);

  const general = (kind: string, conn: any, dateKey: string): ReviewThread[] => {
    const list: any[] = Array.isArray(conn?.nodes) ? conn.nodes : [];
    const total = ghTotal(conn, list.length);
    if (total > list.length) truncation.push(`${kind}s: first ${list.length} of ${total}`);
    return list
      .filter((c) => str(c?.body).trim() !== '')
      .map((c) => {
        const id = typeof c?.databaseId === 'number' ? String(c.databaseId) : '';
        return {
          id: `${kind}:${id}`,
          state: 'comment' as const,
          outdated: false,
          path: null,
          line: null,
          commit: null,
          severity: deriveSeverity(str(c.body)),
          replyTarget: null,
          comments: [{ id, author: login(c), date: str(c?.[dateKey]), body: str(c.body) }],
          commentTotal: 1,
        };
      });
  };

  const all = [
    ...inline,
    ...general('review', pullRequest?.reviews, 'submittedAt'),
    ...general('comment', pullRequest?.comments, 'createdAt'),
  ];
  return { threads: all, truncation };
}

/**
 * One header line per thread (id, state, path:line, first author, comment count,
 * reply target), followed by every comment of the thread in full (#128).
 */
export function formatGhThreads(
  pr: number,
  threads: GhReviewThreadView[],
  hiddenResolved: number,
  totalThreads?: number,
  /** Threads the query returned; differs from shown + hidden once a filter applies (#129). */
  readThreads: number = threads.length + hiddenResolved
): string {
  const read = readThreads;
  const cut =
    typeof totalThreads === 'number' && totalThreads > read
      ? ` (thread list truncated: first ${read} of ${totalThreads} read)`
      : '';
  const header =
    hiddenResolved > 0
      ? `GH PR #${pr} — ${threads.length} open review thread(s) (${hiddenResolved} resolved hidden; include_resolved=true to show)${cut}`
      : `GH PR #${pr} — ${threads.length} review thread(s)${cut}`;

  if (threads.length === 0) return `${header}\n${hiddenResolved > 0 ? '' : '  none'}`.trimEnd();

  const lines = threads.map((t) => {
    const where = t.line != null ? `${t.path}:${t.line}` : t.path || '(no path)';
    const flags = [
      t.isResolved ? 'resolved' : 'open',
      ...(t.isOutdated ? ['outdated'] : []),
      ...(t.isCollapsed ? ['collapsed'] : []),
    ].join(', ');
    const ids =
      t.replyTargetId != null
        ? `; reply target ${t.replyTargetId} (first)${t.commentIds.length > 1 ? `; all ids ${t.commentIds.join(', ')}` : ''}`
        : '';
    const comments = t.comments.map((c) =>
      formatCommentBlock(`    ${c.createdAt ? c.createdAt.slice(0, 10) : '????-??-??'} @${c.author}${c.id ? ` (${c.id})` : ''}`, c.body, '      ')
    );
    const more =
      t.commentTotal > t.comments.length
        ? [`    [comments truncated: first ${t.comments.length} of ${t.commentTotal} read]`]
        : [];
    return [`  ${t.id} [${flags}] ${where} @${t.author} (${t.commentIds.length} comment(s)${ids})`, ...comments, ...more].join('\n');
  });

  return [header, ...lines].join('\n');
}

export interface GhResolvedThread {
  threadId: string;
  isResolved: boolean;
}

/** Resolve one review thread and return the state GitHub reports afterwards. */
export async function resolveGhReviewThread(
  threadId: string,
  cwd: string
): Promise<GhResolvedThread> {
  if (!threadId.trim()) throw new Error('threadId is required');

  const data = await runGraphql(
    ['-F', `threadId=${threadId}`, '-f', `query=${GH_RESOLVE_THREAD_MUTATION}`],
    cwd
  );

  const thread = data?.resolveReviewThread?.thread;
  if (!thread || typeof thread.isResolved !== 'boolean') {
    throw new Error('GraphQL response did not report isResolved for the thread');
  }
  return {
    threadId: typeof thread.id === 'string' ? thread.id : threadId,
    isResolved: thread.isResolved,
  };
}

export interface GhThreadReply {
  commentId: string;
  url: string;
}

/** Reply inside a review thread via REST (`POST /pulls/{pr}/comments/{id}/replies`). */
export async function replyToGhReviewThread(
  repo: string,
  pr: number,
  commentId: string | number,
  body: string,
  cwd: string
): Promise<GhThreadReply> {
  if (!body.trim()) throw new Error('body is required');

  const out = await runGh(
    [
      'api',
      '--method',
      'POST',
      `repos/${repo}/pulls/${pr}/comments/${commentId}/replies`,
      '-f',
      `body=${body}`,
    ],
    cwd
  );

  let parsed: any;
  try {
    parsed = JSON.parse(out);
  } catch {
    throw new Error('gh api did not return the created reply as JSON');
  }
  if (parsed?.id == null) throw new Error('gh api did not return the created reply id');

  return {
    commentId: String(parsed.id),
    url: typeof parsed.html_url === 'string' ? parsed.html_url : '',
  };
}

/** Fetch reviews (REST) and review threads (GraphQL). `null` when either fetch fails. */
export async function fetchGhReviewSummary(
  repo: string,
  pr: number,
  prAuthor: string,
  cwd: string
): Promise<GhReviewSummary | null> {
  const [owner, name] = repo.split('/');
  if (!owner || !name) return null;

  const reviews = await fetchRestArray(`repos/${repo}/pulls/${pr}/reviews`, cwd);
  if (reviews === null) return null;

  let threads: unknown;
  let totalThreads: number | undefined;
  try {
    const out = await runGh(
      [
        'api',
        'graphql',
        '-F',
        `owner=${owner}`,
        '-F',
        `name=${name}`,
        '-F',
        `pr=${pr}`,
        '-f',
        `query=${REVIEW_THREADS_QUERY}`,
      ],
      cwd
    );
    const parsed = JSON.parse(out) as any;
    threads = parsed?.data?.repository?.pullRequest?.reviewThreads?.nodes;
    if (!Array.isArray(threads)) return null;
    const total = parsed?.data?.repository?.pullRequest?.reviewThreads?.totalCount;
    totalThreads = typeof total === 'number' ? total : undefined;
  } catch {
    return null;
  }

  return summarizeGhReviews(reviews, threads, prAuthor, totalThreads);
}
