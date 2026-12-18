// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
// pr-agent wait parsing/evaluation helpers (#158). Pure; never exposes the review body.
export const PR_AGENT_REVIEW_MARKER = '<!-- pr-agent:review:full -->';
export type PrAgentStatus = 'running' | 'clean' | 'findings' | 'skipped' | 'failed' | 'unknown';
export type SecurityConcerns = 'yes' | 'no' | 'unknown';
const STATUS_BY_EMOJI: Record<string, PrAgentStatus> = {
  eyes: 'running',
  white_check_mark: 'clean',
  warning: 'findings',
  heavy_minus_sign: 'skipped',
  x: 'failed',
};
export function prAgentStatusFromEmoji(name: unknown): PrAgentStatus {
  if (typeof name !== 'string') return 'unknown';
  return Object.prototype.hasOwnProperty.call(STATUS_BY_EMOJI, name)
    ? STATUS_BY_EMOJI[name]!
    : 'unknown';
}
export interface StatusReaction {
  name: string;
  status: PrAgentStatus;
  user: string;
  userBot: boolean;
  createdAt: string;
}
// Newest status emoji for bot_user (case-insensitive) when given, else any user.
export function selectPrAgentStatusReaction(reactions: unknown, botUser?: string): StatusReaction | null {
  const list = Array.isArray(reactions) ? reactions : [];
  const wanted = botUser?.trim().toLowerCase();
  let best: StatusReaction | null = null;
  for (const raw of list) {
    const name = typeof (raw as any)?.name === 'string' ? (raw as any).name : '';
    const status = prAgentStatusFromEmoji(name);
    if (status === 'unknown') continue;
    const user = typeof (raw as any)?.user?.username === 'string' ? (raw as any).user.username : '';
    if (wanted && user.toLowerCase() !== wanted) continue;
    const userBot = (raw as any)?.user?.bot === true;
    const createdAt = typeof (raw as any)?.created_at === 'string' ? (raw as any).created_at : '';
    if (!best || createdAt >= best.createdAt) best = { name, status, user, userBot, createdAt };
  }
  return best;
}
// Parse <!-- pr-agent-review-state:v1 {...} --> (last parseable block wins).
export function parsePrAgentReviewState(body: unknown): any | null {
  if (typeof body !== 'string') return null;
  const marker = /<!--\s*pr-agent-review-state:v1\s+([\s\S]*?)-->/g;
  let state: any = null;
  for (const match of body.matchAll(marker)) {
    try {
      const parsed = JSON.parse(match[1]!.trim());
      if (parsed && typeof parsed === 'object') state = parsed;
    } catch {
      // Skip an unparseable block and try the next one.
    }
  }
  return state;
}
export function isPrAgentReviewNote(body: unknown): boolean {
  return typeof body === 'string' && body.includes(PR_AGENT_REVIEW_MARKER);
}
export interface PrAgentReviewNote {
  body: string;
  state: any;
  createdAt: string;
  author: string;
}
export function selectPrAgentReviewNote(notes: unknown, botUser?: string): PrAgentReviewNote | null {
  const list = Array.isArray(notes) ? notes : [];
  const wanted = botUser?.trim().toLowerCase();
  let best: PrAgentReviewNote | null = null;
  for (const raw of list) {
    const body = (raw as any)?.body;
    if (!isPrAgentReviewNote(body)) continue;
    const state = parsePrAgentReviewState(body);
    if (!state) continue;
    const author = typeof (raw as any)?.author?.username === 'string' ? (raw as any).author.username : '';
    if (wanted && author.toLowerCase() !== wanted) continue;
    const createdAt = typeof (raw as any)?.created_at === 'string' ? (raw as any).created_at : '';
    if (!best || createdAt >= best.createdAt) best = { body, state, createdAt, author };
  }
  return best;
}
export function reviewStateHeadSha(state: unknown): string | null {
  const sha = (state as any)?.last_run?.head_sha;
  return typeof sha === 'string' && sha ? sha : null;
}
export function countReviewFindings(state: unknown): { active: number; resolved: number } {
  const findings = Array.isArray((state as any)?.findings) ? (state as any).findings : [];
  let active = 0;
  let resolved = 0;
  for (const finding of findings) {
    const value = typeof finding?.state === 'string' ? finding.state.toUpperCase() : '';
    if (value === 'ACTIVE') active++;
    else if (value === 'RESOLVED') resolved++;
  }
  return { active, resolved };
}
export function securityConcernsFromBody(body: unknown): SecurityConcerns {
  if (typeof body !== 'string' || body.trim() === '') return 'unknown';
  if (/no security concerns identified/i.test(body)) return 'no';
  if (/security concerns/i.test(body)) return 'yes';
  return 'no';
}
export interface PrAgentWaitState {
  status: PrAgentStatus;
  headSha: string | null;
  active: number;
  resolved: number;
  securityConcerns: SecurityConcerns;
  done: boolean;
}
// Done when the status emoji is not eyes and either skipped/failed or the review
// state's last_run.head_sha equals the current head. A stale sha keeps polling.
export function evaluatePrAgentWait(
  currentHeadSha: string | null,
  reactions: unknown,
  notes: unknown,
  botUser?: string
): PrAgentWaitState {
  const note = selectPrAgentReviewNote(notes, botUser);
  const effectiveBot = botUser ?? (note?.author || undefined);
  let reaction = selectPrAgentStatusReaction(reactions, effectiveBot);
  if (!effectiveBot && !reaction) {
    reaction = selectPrAgentStatusReaction(reactions);
  }
  const status = reaction?.status ?? 'unknown';
  const stateSha = note ? reviewStateHeadSha(note.state) : null;
  const matching = stateSha !== null && currentHeadSha !== null && stateSha === currentHeadSha;
  const done = status !== 'running' && (status === 'skipped' || status === 'failed' || matching);
  const counts = countReviewFindings(note?.state);
  return {
    status,
    headSha: currentHeadSha,
    active: counts.active,
    resolved: counts.resolved,
    securityConcerns: securityConcernsFromBody(note?.body),
    done,
  };
}
export type PrAgentWaitOutcome = 'done' | 'timeout' | 'aborted';
export interface PrAgentWaitReport extends PrAgentWaitState {
  mr: number;
  outcome: PrAgentWaitOutcome;
  elapsedMs: number;
}
export function formatPrWaitReview(report: PrAgentWaitReport): string {
  const seconds = `${(Math.max(0, report.elapsedMs) / 1000).toFixed(1)}s`;
  const head = report.headSha ? report.headSha.slice(0, 7) : '-';
  return (
    `forge_pr_wait_review !${report.mr} — ${report.outcome} after ${seconds} · ` +
    `status=${report.status} · head=${head} · active=${report.active} · resolved=${report.resolved} · ` +
    `security concerns=${report.securityConcerns}`
  );
}
