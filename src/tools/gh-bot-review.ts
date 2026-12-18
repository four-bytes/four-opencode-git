// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { runGh, resolveRepo } from '../lib/gh-utils';
import { logDebugEvent } from '../lib/debug-logger';
import { fetchGhThreadData, mapGhThreads, type GhReviewThreadView } from '../lib/gh-reviews';

// ────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────

export interface BotFinding {
  bot: string;
  type: string;
  severity: string;
  file: string;
  line: number | null;
  description: string;
  suggestion: string;
  actionable: boolean;
  confidence?: number;
  hasSuggestion?: boolean;
  threadId?: string;
  location?: string;
}

interface BotRawComment {
  id?: number;
  user?: { login?: string };
  state?: string;
  body?: string;
  submitted_at?: string;
  created_at?: string;
}

// ────────────────────────────────────────────────────────────────
// Parsers — exported for testing
// ────────────────────────────────────────────────────────────────

export function parseCodeRabbit(body: string): BotFinding[] {
  const findings: BotFinding[] = [];

  // Match individual file-line findings
  // Pattern: "In `@<file>`:\n- Line <N>: <description>"
  const blockPattern = /In\s+`@?([^`]+)`:\s*([\s\S]*?)(?=\nIn\s+`@|\n\s*```|$)/g;
  let blockMatch: RegExpExecArray | null;

  while ((blockMatch = blockPattern.exec(body)) !== null) {
    const file = blockMatch[1]!.trim();
    const blockContent = blockMatch[2]!;

    // Find line-specific findings within this block
    // Use [^\n]+ to ensure we only capture content on the same line as "Line N:"
    const linePattern = /-\s*Line\s+(\d+):\s*([^\n]+)/g;
    let lineMatch: RegExpExecArray | null;

    while ((lineMatch = linePattern.exec(blockContent)) !== null) {
      const line = parseInt(lineMatch[1]!, 10);
      const description = lineMatch[2]!.trim();
      const finding = classifyCoderabbitFinding(description, body, file, line);
      findings.push(finding);
    }
  }

  // Fallback: if no inline findings, check for meta content
  if (findings.length === 0 && body.length > 0) {
    if (
      body.includes('Prompt for AI') ||
      body.includes('finishing touches') ||
      body.includes('review in progress')
    ) {
      findings.push({
        bot: 'coderabbitai',
        type: 'meta',
        severity: 'info',
        file: '',
        line: 0,
        description: 'Review contains AI agent prompt — no inline findings parsed',
        suggestion: 'Read full review body manually',
        actionable: false,
      });
    }
  }

  return findings;
}

function classifyCoderabbitFinding(
  description: string,
  fullBody: string,
  file: string,
  line: number
): BotFinding {
  let type = 'nitpick';
  let severity = 'nitpick';

  if (
    description.includes('peer dependency') ||
    description.includes('version mismatch') ||
    description.includes('dependency')
  ) {
    type = 'peer_dependency';
    severity = 'P1';
  } else if (description.includes('security') || description.includes('supply chain')) {
    type = 'security';
    severity = 'P2';
  } else if (description.includes('Quick win') || description.includes('Consider')) {
    type = 'nitpick';
    severity = 'nitpick';
  } else if (
    description.includes('pin') ||
    description.includes('action') ||
    description.includes('commit hash')
  ) {
    type = 'security';
    severity = 'P2';
  }

  // Try to extract a suggestion from the full body
  const suggestionMatch = fullBody.match(/Update the[^.]*\./);
  const suggestion = suggestionMatch ? suggestionMatch[0] : description;

  return {
    bot: 'coderabbitai',
    type,
    severity,
    file,
    line,
    description,
    suggestion,
    actionable: severity !== 'nitpick',
  };
}

export function parseCubicDev(body: string): BotFinding[] {
  const findings: BotFinding[] = [];

  // Match <file name="..."> blocks
  const filePattern = /<file\s+name="([^"]+)">([\s\S]*?)<\/file>/g;
  let fileMatch: RegExpExecArray | null;

  while ((fileMatch = filePattern.exec(body)) !== null) {
    const file = fileMatch[1]!;
    const fileContent = fileMatch[2]!;

    // Match <violation> children
    const violationPattern =
      /<violation\s+number="(\d+)"\s+location="[^:]*:(\d+)">\s*\n?([\s\S]*?)<\/violation>/g;
    let violationMatch: RegExpExecArray | null;

    while ((violationMatch = violationPattern.exec(fileContent)) !== null) {
      const _violationNum = violationMatch[1]!;
      const line = parseInt(violationMatch[2]!, 10);
      const violationText = violationMatch[3]!.trim();

      // Extract severity P1/P2/P3 and description
      const severityMatch = violationText.match(/^(P[123]):\s*(.*)/s);
      const severity = severityMatch ? severityMatch[1]! : 'P2';
      const description = severityMatch ? severityMatch[2]!.trim() : violationText;

      findings.push({
        bot: 'cubic-dev-ai',
        type: 'bug',
        severity,
        file,
        line,
        description,
        suggestion: '',
        actionable: true,
      });
    }
  }

  return findings;
}

/**
 * Pure: one cubic-dev-ai inline review comment → structured finding (#161).
 * Comment bodies carry HTML markers (`<!-- metadata:{"confidence":N} -->`), a
 * leading `P1:`/`P2:`/`P3:` line, optional `<details>` and a ```suggestion fence.
 */
export function parseCubicInlineFinding(
  body: string,
  file: string,
  line: number | null,
  threadId?: string
): BotFinding {
  const severityMatch = body.match(/^P([123]):[^\S\r\n]*(.*)$/m);
  let severity = 'P2';
  let text = '';
  if (severityMatch) {
    severity = `P${severityMatch[1]}`;
    const start = severityMatch.index! + severityMatch[0].length - severityMatch[2]!.length;
    text = body.slice(start);
  } else {
    text = body.replace(/<!--[\s\S]*?-->/g, '').replace(/^\s+/, '');
  }

  // Finding text ends at a blank line, <details>, suggestion fence or next marker.
  const stop = text.search(
    /\r?\n\s*\r?\n|\r?\n\s*<details\b|\r?\n\s*```suggestion\b|\r?\n\s*<!--/
  );
  if (stop >= 0) text = text.slice(0, stop);
  const description = text.replace(/\s+/g, ' ').trim();

  let confidence: number | undefined;
  const metadataMatch = body.match(/<!--\s*metadata:\s*([\s\S]*?)-->/);
  if (metadataMatch) {
    try {
      const metadata = JSON.parse(metadataMatch[1]!.trim()) as { confidence?: unknown };
      if (typeof metadata?.confidence === 'number') confidence = metadata.confidence;
    } catch {
      // Malformed metadata is ignored, never fatal.
    }
  }

  const hasSuggestion = /```suggestion\b/.test(body);
  let suggestion = '';
  if (hasSuggestion) {
    const suggestionMatch = body.match(/```suggestion[^\n]*\r?\n([\s\S]*?)```/);
    if (suggestionMatch) suggestion = suggestionMatch[1]!.replace(/\s+$/, '');
  }

  return {
    bot: 'cubic-dev-ai',
    type: 'bug',
    severity,
    file,
    line,
    description,
    suggestion,
    actionable: true,
    ...(confidence !== undefined ? { confidence } : {}),
    hasSuggestion,
    ...(threadId !== undefined ? { threadId } : {}),
    location: line == null ? file : `${file}:${line}`,
  };
}

/**
 * Pure: mapped GraphQL review threads → open cubic-dev-ai inline findings.
 * Resolved threads are skipped; only threads rooted by cubic-dev-ai are read.
 */
export function collectCubicInlineFindings(threads: readonly GhReviewThreadView[]): BotFinding[] {
  const findings: BotFinding[] = [];
  for (const thread of threads) {
    if (thread.isResolved) continue;
    if (!thread.author.includes('cubic-dev-ai')) continue;
    const first = thread.comments[0];
    if (!first) continue;
    findings.push(parseCubicInlineFinding(first.body, thread.path, thread.line, thread.id));
  }
  return findings;
}

/**
 * Pure: explicit truncation marker when GraphQL returned only the first 100
 * review threads, so the tool never silently reports a complete finding list.
 */
export function cubicThreadTruncationFinding(
  read: number,
  total: number
): BotFinding | null {
  if (!Number.isFinite(total) || total <= read) return null;
  return {
    bot: 'cubic-dev-ai',
    type: 'meta',
    severity: 'info',
    file: '',
    line: null,
    description: `cubic review threads truncated: first ${read} of ${total} read`,
    suggestion: '',
    actionable: false,
    location: '',
  };
}

export function parseDependabot(body: string): BotFinding[] {
  const bumpMatch = body.match(/Bumps?\s+(.+?)\s+from\s+(\S+)\s+to\s+(\S+)/i);
  if (bumpMatch) {
    return [
      {
        bot: 'dependabot',
        type: 'dependency',
        severity: 'info',
        file: 'package.json',
        line: 0,
        description: `Bump ${bumpMatch[1]!.trim()} from ${bumpMatch[2]!} to ${bumpMatch[3]!}`,
        suggestion: 'Review changelog for breaking changes, verify CI passes',
        actionable: true,
      },
    ];
  }
  return [];
}

export function parseBotContent(body: string, username: string): BotFinding[] {
  const findings: BotFinding[] = [];

  if (username.includes('coderabbitai')) {
    findings.push(...parseCodeRabbit(body));
  }
  if (username.includes('cubic-dev-ai')) {
    findings.push(...parseCubicDev(body));
  }
  if (username.includes('dependabot')) {
    findings.push(...parseDependabot(body));
  }

  return findings;
}

// ────────────────────────────────────────────────────────────────
// Tool definition
// ────────────────────────────────────────────────────────────────

export const ghBotReviewTool = tool({
  description:
    'Parse AI bot review comments on a PR and extract structured, actionable findings. Reads coderabbitai/dependabot reviews and comments plus cubic-dev-ai open inline review threads via GraphQL (path:line, P1-P3, confidence, whether a suggestion is attached; resolved threads skipped). Use BEFORE fixing PR issues to understand what the bots found.',

  args: {
    pr: tool.schema.number().describe('PR number to check'),
    repo: tool.schema
      .string()
      .optional()
      .describe('Repo in owner/repo format (default: current repo from git remote)'),
    bot: tool.schema
      .string()
      .optional()
      .describe('Filter by bot: "coderabbitai", "cubic-dev-ai", "dependabot", or "all" (default)'),
  },

  async execute(args, ctx) {
    const { pr, bot } = args;
    const cwd = ctx.directory;

    logDebugEvent('gh_bot_review.start', { pr, bot });

    try {
      const resolvedRepo = await resolveRepo((args.repo as string | undefined) || undefined, cwd);

      // Fetch reviews
      const reviewsRaw = await runGh(
        [
          'api',
          `repos/${resolvedRepo}/pulls/${pr}/reviews`,
          '--jq',
          'map({id, user: .user.login, state, body, submitted_at})',
        ],
        cwd
      );

      // Fetch issue-level comments (PR comments are stored as issue comments)
      const commentsRaw = await runGh(
        [
          'api',
          `repos/${resolvedRepo}/issues/${pr}/comments`,
          '--jq',
          'map({id, user: .user.login, body, created_at})',
        ],
        cwd
      );

      const findings: BotFinding[] = [];

      // Parse reviews
      let reviews: BotRawComment[] = [];
      try {
        reviews = JSON.parse(reviewsRaw) as BotRawComment[];
      } catch {
        reviews = [];
      }
      if (!Array.isArray(reviews)) reviews = [];

      // Parse comments
      let comments: BotRawComment[] = [];
      try {
        comments = JSON.parse(commentsRaw) as BotRawComment[];
      } catch {
        comments = [];
      }
      if (!Array.isArray(comments)) comments = [];

      const filterBot = (bot as string | undefined) || 'all';

      // cubic-dev-ai inline findings live in GraphQL review threads (isResolved + full bodies).
      if (filterBot === 'all' || 'cubic-dev-ai'.includes(filterBot)) {
        const { pullRequest } = await fetchGhThreadData(resolvedRepo, pr, cwd);
        const threads = mapGhThreads(pullRequest?.reviewThreads?.nodes);
        findings.push(...collectCubicInlineFindings(threads));
        const total = pullRequest?.reviewThreads?.totalCount;
        const truncation = cubicThreadTruncationFinding(
          threads.length,
          typeof total === 'number' ? total : threads.length
        );
        if (truncation) findings.push(truncation);
      }

      const allItems = [
        ...reviews.map((r) => ({ user: r.user, body: r.body ?? '' })),
        ...comments.map((c) => ({ user: c.user, body: c.body ?? '' })),
      ];

      for (const item of allItems) {
        const username = item.user?.login ?? '';
        // cubic-dev-ai inline threads are the cubic source; skip REST copies/summaries.
        if (username.includes('cubic-dev-ai')) continue;
        if (!username.includes('coderabbitai') && !username.includes('dependabot')) {
          continue;
        }
        if (filterBot !== 'all' && !username.includes(filterBot)) continue;

        const extracted = parseBotContent(item.body, username);
        findings.push(...extracted);
      }

      const output = findings.map((finding) => ({
        ...finding,
        location:
          finding.location ??
          (finding.line == null ? finding.file : `${finding.file}:${finding.line}`),
      }));

      logDebugEvent('gh_bot_review.done', { pr, findings: output.length });

      if (output.length === 0) {
        return `No bot findings on PR #${pr}`;
      }

      return JSON.stringify(output, null, 2);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      logDebugEvent('gh_bot_review.error', { error: msg });
      return `Error: ${msg}`;
    }
  },
});
