// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { runGh, resolveRepo } from '../lib/gh-utils';
import { logDebugEvent } from '../lib/debug-logger';

// ────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────

export interface ClosedByPrRef {
  number: number;
  url: string;
}

export interface IssueViewInterpretation {
  /** False when `gh issue view` produced something that is not a JSON object. */
  ok: boolean;
  number: number;
  title: string;
  /** Normalized to upper case — `gh` reports "OPEN" / "CLOSED". */
  state: string;
  alreadyClosed: boolean;
  refs: ClosedByPrRef[];
  error?: string;
}

// The only fields requested from `gh issue view`. `closedByPullRequestsReferences`
// is NOT requested: it exists in `gh issue view --json` only since gh 2.73.0
// (cli/cli #10941) and older CLIs reject the whole field list. The references are
// fetched over GraphQL instead (see CLOSED_BY_PRS_QUERY).
const VIEW_FIELDS = 'number,title,state';

const CLOSED_BY_PRS_QUERY = `query($owner: String!, $name: String!, $issue: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $issue) {
      closedByPullRequestsReferences(first: 20) {
        nodes { number url }
      }
    }
  }
}`;

// ────────────────────────────────────────────────────────────────
// Pure helpers — exported for fixture tests
// ────────────────────────────────────────────────────────────────

/**
 * Map `gh issue view --json number,title,state` output to a close decision.
 * Pure: unparseable input (e.g. an error message on stdout) yields `ok: false`
 * instead of throwing.
 *
 * @param raw  stdout of `gh issue view`
 * @param refs PRs that closed the issue, when known (GraphQL lookup)
 */
export function interpretIssueView(
  raw: string,
  refs: ClosedByPrRef[] = []
): IssueViewInterpretation {
  const failed = (error: string): IssueViewInterpretation => ({
    ok: false,
    number: 0,
    title: '',
    state: '',
    alreadyClosed: false,
    refs: [],
    error,
  });

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return failed(`unparseable gh issue view output: ${raw.trim().slice(0, 200)}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return failed(`unexpected gh issue view output: ${raw.trim().slice(0, 200)}`);
  }

  const view = parsed as { number?: unknown; title?: unknown; state?: unknown };
  const state = String(view.state ?? '').toUpperCase();

  return {
    ok: true,
    number: Number(view.number) || 0,
    title: typeof view.title === 'string' ? view.title : '',
    state,
    alreadyClosed: state === 'CLOSED',
    refs,
  };
}

interface ClosedByPrRefsResponse {
  data?: {
    repository?: {
      issue?: { closedByPullRequestsReferences?: { nodes?: unknown } } | null;
    } | null;
  } | null;
}

/**
 * Extract the PR references from a `closedByPullRequestsReferences` GraphQL
 * response. Returns `null` when the answer is unusable, so a caller can report
 * "zombie detection unavailable" instead of "no linked PR".
 */
export function parseClosedByPrRefs(raw: string): ClosedByPrRef[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  const data = parsed as ClosedByPrRefsResponse | null;
  const nodes = data?.data?.repository?.issue?.closedByPullRequestsReferences?.nodes;
  if (!Array.isArray(nodes)) return null;

  return nodes
    .filter(
      (node): node is { number: number | string; url: string } =>
        !!node && typeof node === 'object' && typeof node.url === 'string'
    )
    .map((node) => ({ number: Number(node.number) || 0, url: node.url }));
}

/** Best-effort closed-by-PR lookup. Never throws; `null` when unavailable. */
async function fetchClosedByPrRefs(
  repo: string,
  issueNum: number,
  cwd: string
): Promise<ClosedByPrRef[] | null> {
  const [owner, name] = repo.split('/');
  if (!owner || !name) return null;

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
        `issue=${issueNum}`,
        '-f',
        `query=${CLOSED_BY_PRS_QUERY}`,
      ],
      cwd
    );
    return parseClosedByPrRefs(out);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logDebugEvent('gh_issue_close.refs_unavailable', { issue: issueNum, error: msg });
    return null;
  }
}

// ────────────────────────────────────────────────────────────────
// Core — reusable, takes an already-resolved repo
// ────────────────────────────────────────────────────────────────

/**
 * Close a GitHub issue with optional comment and zombie detection.
 * `reason` is `completed` / `not planned` (default: `completed`).
 *
 * The close is verified by re-reading the state: `gh issue close` exits 0 even
 * when the issue is already closed, so a zero exit code alone is not success.
 * The optional comment is posted only after the close is confirmed.
 */
export async function closeGhIssue(
  repo: string,
  issueNum: number,
  reason: string | undefined,
  comment: string | undefined,
  cwd: string
): Promise<string> {
  const normalizedReason = (reason ?? 'completed').toLowerCase();

  logDebugEvent('gh_issue_close.start', {
    issue: issueNum,
    reason: normalizedReason,
    hasComment: !!comment,
  });

  try {
    // Validate reason
    if (!['completed', 'not planned'].includes(normalizedReason)) {
      return `Error: Invalid reason "${normalizedReason}". Must be "completed" or "not planned".`;
    }

    // ── Step 1: Read the current state ──
    let viewJson: string;
    try {
      viewJson = await runGh(
        ['issue', 'view', String(issueNum), '--repo', repo, '--json', VIEW_FIELDS],
        cwd
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return `Error viewing issue #${issueNum}: ${msg}`;
    }

    const view = interpretIssueView(viewJson);

    if (!view.ok) {
      return `Error viewing issue #${issueNum}: ${view.error ?? 'invalid gh issue view output'}`;
    }

    // ── Step 2: Zombie detection via GraphQL (degrades, never aborts) ──
    const refsResult = await fetchClosedByPrRefs(repo, issueNum, cwd);
    const issueView: IssueViewInterpretation = { ...view, refs: refsResult ?? [] };

    const outputLines: string[] = [];

    // ── Step 3: Already closed? Report, do not claim a close and do not comment ──
    if (issueView.alreadyClosed) {
      outputLines.push(`Issue #${issueNum} "${issueView.title}" is already closed. Nothing to do.`);
      if (issueView.refs.length > 0) {
        outputLines.push('   Closed by PR(s):');
        for (const ref of issueView.refs) {
          outputLines.push(`   • ${ref.url} (PR #${ref.number})`);
        }
      }
      if (comment) {
        outputLines.push('   Comment skipped — this call did not close the issue.');
      }
      logDebugEvent('gh_issue_close.already_closed', {
        issue: issueNum,
        refs: issueView.refs.length,
      });
      return outputLines.join('\n');
    }

    const isZombie = issueView.refs.length > 0;

    if (isZombie) {
      outputLines.push('⚠️  ZOMBIE ISSUE DETECTED');
      outputLines.push(`   Issue #${issueNum} "${issueView.title}" was closed by merged PR(s):`);
      for (const ref of issueView.refs) {
        outputLines.push(`   • ${ref.url} (PR #${ref.number})`);
      }
      outputLines.push('   The associated PR is merged but the issue remained open.');
      outputLines.push('');
    } else if (refsResult === null) {
      outputLines.push(
        'ℹ Zombie detection unavailable (GraphQL lookup failed); continuing with the close.'
      );
    }

    // ── Step 4: Close ──
    try {
      await runGh(
        ['issue', 'close', String(issueNum), '--repo', repo, '--reason', normalizedReason],
        cwd
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      outputLines.push(`✗ Failed to close issue: ${msg}`);
      return outputLines.join('\n');
    }

    // ── Step 5: Verify — exit 0 does not prove the issue is closed ──
    let after: IssueViewInterpretation | null = null;
    try {
      const afterJson = await runGh(
        ['issue', 'view', String(issueNum), '--repo', repo, '--json', VIEW_FIELDS],
        cwd
      );
      after = interpretIssueView(afterJson);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logDebugEvent('gh_issue_close.verify_failed', { issue: issueNum, error: msg });
      after = null;
    }

    if (!after?.ok) {
      outputLines.push(
        `⚠ Could not verify #${issueNum} after \`gh issue close\` — treat the close as unconfirmed.`
      );
      if (comment) outputLines.push('   Comment skipped — the close was not confirmed.');
      return outputLines.join('\n');
    }

    if (!after.alreadyClosed) {
      outputLines.push(
        `✗ Issue #${issueNum} is still ${after.state || 'OPEN'} — \`gh issue close\` reported success but the issue is not closed.`
      );
      if (comment) outputLines.push('   Comment skipped — the issue was not closed.');
      logDebugEvent('gh_issue_close.not_closed', { issue: issueNum, state: after.state });
      return outputLines.join('\n');
    }

    outputLines.push(`✓ Issue #${issueNum} "${issueView.title}" closed as "${normalizedReason}"`);

    // ── Step 6: Comment only after a confirmed close ──
    if (comment) {
      try {
        await runGh(
          ['issue', 'comment', String(issueNum), '--repo', repo, '--body', comment],
          cwd
        );
        outputLines.push(`✓ Comment posted on #${issueNum}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        outputLines.push(`⚠ Issue closed, but the comment failed: ${msg}`);
      }
    }

    logDebugEvent('gh_issue_close.done', { issue: issueNum, zombie: isZombie });
    return outputLines.join('\n');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logDebugEvent('gh_issue_close.error', { error: msg });
    return `Error closing issue: ${msg}`;
  }
}

// ────────────────────────────────────────────────────────────────
// Tool definition
// ────────────────────────────────────────────────────────────────

export const ghIssueCloseTool = tool({
  description:
    'Close a GitHub issue with optional comment. Auto-detects zombie issues (merged PR but issue still open). Saves ~90% tokens vs. bash→read→parse. Use for issue lifecycle management.',

  args: {
    issue: tool.schema.number().describe('Issue number to close'),
    reason: tool.schema
      .string()
      .describe("Close reason: 'completed' or 'not planned' (default: 'completed')"),
    comment: tool.schema.string().describe('Optional comment to post after closing'),
    repo: tool.schema
      .string()
      .describe('GitHub repo in owner/repo format (defaults to current repo)'),
  },

  async execute(args, ctx) {
    const repo = args.repo as string | undefined;
    const cwd = ctx.directory;

    try {
      const resolvedRepo = await resolveRepo(repo, cwd);
      return await closeGhIssue(
        resolvedRepo,
        args.issue as number,
        args.reason as string | undefined,
        args.comment as string | undefined,
        cwd
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logDebugEvent('gh_issue_close.error', { error: msg });
      return `Error closing issue: ${msg}`;
    }
  },
});
