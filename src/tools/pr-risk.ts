// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { runGit, parseGitLog } from '../lib/git-utils';
import { computeCurseScores } from './curse-score';
import { computeCoupling } from './implicit-coupling';
import { logDebugEvent } from '../lib/debug-logger';

interface FileRisk {
  file: string;
  curseScore: number;
  isTopDangerous: boolean;
  isNew: boolean;
  isTest: boolean;
}

interface CouplingRisk {
  fileA: string;
  fileB: string;
  coCommitRate: number;
}

/** Extra output block for committed-range analysis (`base`/`head` mode). */
export interface PrRiskRangeMeta {
  base: string;
  head: string;
  commitCount: number;
  commits: { hash: string; subject: string }[];
  fileCount: number;
  added: number;
  deleted: number;
}

interface RangeFile {
  path: string;
  added: number;
  deleted: number;
}

/** Default base refs, tried in order when the caller passes no `base`. */
const DEFAULT_BASE_REFS = ['origin/main', 'main'];
const DEFAULT_HEAD = 'HEAD';
const ALLOWED_ARGS = new Set(['base', 'head']);

export const prRiskTool = tool({
  description:
    'Scores the risk of a change set: uncommitted changes (staged and unstaged) by default, or a committed range when `base`/`head` are passed (diff uses the three-dot merge-base form). Analyzes curse scores, implicit coupling, and bus factor to surface hidden dangers in the diff.',

  args: {
    base: tool.schema
      .string()
      .optional()
      .describe(
        'Base ref for range mode (default: origin/main if it resolves, else main). Passing base or head switches from working-tree to committed-range analysis.'
      ),
    head: tool.schema
      .string()
      .optional()
      .describe('Head ref for range mode (default: HEAD)'),
  },

  async execute(args, ctx) {
    const cwd = ctx.directory;
    const rawArgs = args as Record<string, unknown>;

    logDebugEvent('pr_risk.start', {});

    try {
      const unknown = Object.keys(rawArgs).filter((key) => !ALLOWED_ARGS.has(key));
      if (unknown.length > 0) {
        return `PR RISK — unknown argument${unknown.length !== 1 ? 's' : ''}: ${unknown
          .map((k) => `\`${k}\``)
          .join(', ')}. pr_risk accepts \`base\` and \`head\`; use \`directory\` for the repository root.`;
      }

      const baseArg = readRefArg(rawArgs.base, 'base');
      if (baseArg.error !== undefined) return baseArg.error;
      const headArg = readRefArg(rawArgs.head, 'head');
      if (headArg.error !== undefined) return headArg.error;

      const rangeMode = baseArg.ref !== undefined || headArg.ref !== undefined;

      if (!rangeMode) {
        return await analyzeWorkingTree(cwd);
      }

      const base = baseArg.ref ?? (await resolveDefaultBase(cwd));
      if (base === undefined) {
        return `PR RISK — no base ref found (tried ${DEFAULT_BASE_REFS.join(', ')}); pass \`base\` explicitly.`;
      }
      const head = headArg.ref ?? DEFAULT_HEAD;

      return await analyzeRange(cwd, base, head);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logDebugEvent('pr_risk.error', { error: msg });
      return `Error computing PR risk: ${msg}`;
    }
  },
});

/**
 * Validate a ref argument. Returns the trimmed ref when present, or an error
 * string for an empty/non-string value.
 */
function readRefArg(
  value: unknown,
  name: string
): { ref?: string; error?: string } {
  if (value === undefined) return {};
  if (typeof value !== 'string' || value.trim() === '') {
    return { error: `PR RISK — \`${name}\` must be a non-empty git ref` };
  }
  return { ref: value.trim() };
}

async function refResolves(ref: string, cwd: string): Promise<boolean> {
  try {
    await runGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd);
    return true;
  } catch {
    return false;
  }
}

async function resolveDefaultBase(cwd: string): Promise<string | undefined> {
  for (const ref of DEFAULT_BASE_REFS) {
    if (await refResolves(ref, cwd)) return ref;
  }
  return undefined;
}

/** Working-tree mode: staged + unstaged changes in the repository. */
async function analyzeWorkingTree(cwd: string): Promise<string> {
  const unstagedRaw = await runGit(['diff', '--name-only'], cwd);
  const stagedRaw = await runGit(['diff', '--cached', '--name-only'], cwd);

  const unstagedFiles = splitPaths(unstagedRaw);
  const stagedFiles = splitPaths(stagedRaw);

  const allChanged = Array.from(new Set([...unstagedFiles, ...stagedFiles])).sort();

  if (allChanged.length === 0) {
    return 'PR RISK — no uncommitted changes (staged or unstaged); pass `base`/`head` to analyse a committed range';
  }

  return await buildReport(cwd, allChanged);
}

/** Range mode: committed changes between `base` and `head` (three-dot diff). */
async function analyzeRange(cwd: string, base: string, head: string): Promise<string> {
  if (!(await refResolves(base, cwd))) {
    return `PR RISK — base ref \`${base}\` does not resolve in ${cwd}`;
  }
  if (!(await refResolves(head, cwd))) {
    return `PR RISK — head ref \`${head}\` does not resolve in ${cwd}`;
  }

  const numstat = await runGit(['diff', '--numstat', '-M', `${base}...${head}`], cwd);
  const rangeFiles = parseNumstat(numstat);
  const commits = await readCommits(cwd, base, head);

  if (rangeFiles.length === 0 && commits.length === 0) {
    return `PR RISK — 0 commits, 0 files between ${base} and ${head}`;
  }

  const meta: PrRiskRangeMeta = {
    base,
    head,
    commitCount: commits.length,
    commits,
    fileCount: rangeFiles.length,
    added: rangeFiles.reduce((sum, f) => sum + f.added, 0),
    deleted: rangeFiles.reduce((sum, f) => sum + f.deleted, 0),
  };

  const allChanged = rangeFiles.map((f) => f.path).sort();

  if (allChanged.length === 0) {
    // Commits without file changes (empty commits, merges-only).
    return formatPrRiskOutput([], [], 'LOW', false, '', false, meta);
  }

  return await buildReport(cwd, allChanged, meta);
}

async function readCommits(
  cwd: string,
  base: string,
  head: string
): Promise<{ hash: string; subject: string }[]> {
  const raw = await runGit(['log', '--oneline', `${base}..${head}`], cwd);
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      const space = line.indexOf(' ');
      return space === -1
        ? { hash: line, subject: '' }
        : { hash: line.slice(0, space), subject: line.slice(space + 1) };
    });
}

function splitPaths(raw: string): string[] {
  return raw
    .split('\n')
    .map((f) => f.trim())
    .filter((f) => f !== '');
}

/**
 * Parse `git diff --numstat -M` output. Rename entries (`old => new`) are
 * mapped to their post-image path so curse scores can be looked up.
 */
export function parseNumstat(raw: string): RangeFile[] {
  const files: RangeFile[] = [];
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const addedRaw = parts[0]!.trim();
    const deletedRaw = parts[1]!.trim();
    const path = normalizeNumstatPath(parts.slice(2).join('\t'));
    if (path === '') continue;
    const binary = addedRaw === '-' || deletedRaw === '-';
    files.push({
      path,
      added: binary ? 0 : Number(addedRaw) || 0,
      deleted: binary ? 0 : Number(deletedRaw) || 0,
    });
  }
  return files;
}

function normalizeNumstatPath(path: string): string {
  const cleaned = path.trim();
  const braceMatch = cleaned.match(/^(.*)\{([^{}]*) => ([^{}]*)\}(.*)$/);
  if (braceMatch) {
    return `${braceMatch[1]}${braceMatch[3]}${braceMatch[4]}`.trim();
  }
  const arrow = cleaned.lastIndexOf(' => ');
  if (arrow !== -1) {
    return cleaned.slice(arrow + 4).trim();
  }
  return cleaned;
}

/** Shared analysis path for working-tree and range mode. */
async function buildReport(
  cwd: string,
  allChanged: string[],
  meta?: PrRiskRangeMeta
): Promise<string> {
  // 1. Curse scores for the repo (recent history for relevance)
  const commits = await parseGitLog(cwd, '90 days ago');
  const curseScores = computeCurseScores(commits, 100);

  const curseMap = new Map<string, { score: number; rank: number }>();
  curseScores.forEach((r, i) => {
    curseMap.set(r.file, { score: r.score, rank: i + 1 });
  });

  // 2. Implicit coupling between the changed files
  let couplingRisks: CouplingRisk[] = [];
  if (allChanged.length >= 2) {
    const allCoupling = computeCoupling(commits, 0);
    couplingRisks = findCouplingBetween(allChanged, allCoupling);
  }

  // 3. Per-file risk assessments
  const fileRisks: FileRisk[] = [];
  for (const file of allChanged) {
    const curseInfo = curseMap.get(file);
    fileRisks.push({
      file,
      curseScore: curseInfo?.score ?? 0,
      isTopDangerous: curseInfo ? curseInfo.rank <= 3 : false,
      isNew: !curseMap.has(file),
      isTest: isTestFile(file),
    });
  }

  // 4. Risk level
  const totalCurse = fileRisks.reduce((sum, f) => sum + f.curseScore, 0);
  const hasCouplingRisk = couplingRisks.some((c) => c.coCommitRate > 0.7);
  const hasHighCoupling = couplingRisks.some((c) => c.coCommitRate > 0.8);

  let riskLevel: string;
  if (totalCurse > 5000 && hasHighCoupling) {
    riskLevel = 'CRITICAL';
  } else if (totalCurse > 2000 && hasCouplingRisk) {
    riskLevel = 'HIGH';
  } else if (totalCurse > 500 || hasCouplingRisk) {
    riskLevel = 'MEDIUM';
  } else {
    riskLevel = 'LOW';
  }

  // 5. Bus factor concern (author ownership from git log)
  const authorChanges = new Map<string, number>();
  let totalChanges = 0;
  for (const commit of commits) {
    for (const f of commit.files) {
      if (allChanged.includes(f.path)) {
        authorChanges.set(commit.author, (authorChanges.get(commit.author) ?? 0) + 1);
        totalChanges++;
      }
    }
  }

  let busFactorWarning = false;
  let topAuthor = '';
  if (totalChanges > 0) {
    for (const [author, changes] of authorChanges) {
      const pct = changes / totalChanges;
      if (pct > 0.7) {
        busFactorWarning = true;
        topAuthor = author;
        break;
      }
    }
  }

  const testOnly = fileRisks.length > 0 && fileRisks.every((f) => f.isTest);

  logDebugEvent('pr_risk.done', {
    files: allChanged.length,
    riskLevel,
    totalCurse,
    couplingPairs: couplingRisks.length,
    range: meta ? `${meta.base}...${meta.head}` : undefined,
  });

  return formatPrRiskOutput(
    fileRisks,
    couplingRisks,
    riskLevel,
    busFactorWarning,
    topAuthor,
    testOnly,
    meta
  );
}

/**
 * Find coupling pairs between the changed files.
 */
function findCouplingBetween(
  changedFiles: string[],
  allCoupling: { files: [string, string]; couplingStrength: number }[]
): CouplingRisk[] {
  const changedSet = new Set(changedFiles);
  const result: CouplingRisk[] = [];

  for (const c of allCoupling) {
    if (changedSet.has(c.files[0]) && changedSet.has(c.files[1])) {
      result.push({
        fileA: c.files[0],
        fileB: c.files[1],
        coCommitRate: c.couplingStrength,
      });
    }
  }

  return result;
}

/**
 * Check if a file is a test file.
 */
function isTestFile(file: string): boolean {
  return /(^|\/)tests?\//.test(file) || /\.(test|spec)\.(ts|tsx|js|jsx)$/.test(file);
}

/**
 * Format PR risk output as plain text.
 *
 * Without `meta` the output starts with the working-tree header
 * (`PR RISK — N files changed`); with `meta` it names the analysed range and
 * its commit list instead.
 */
export function formatPrRiskOutput(
  fileRisks: FileRisk[],
  couplingRisks: CouplingRisk[],
  riskLevel: string,
  busFactorWarning: boolean,
  topAuthor: string,
  testOnly: boolean,
  meta?: PrRiskRangeMeta
): string {
  const lines: string[] = [];

  if (meta) {
    lines.push(
      `PR RISK — range ${meta.base}...${meta.head} (${meta.commitCount} commit${
        meta.commitCount !== 1 ? 's' : ''
      })`
    );
    lines.push(
      `  Diff: ${meta.fileCount} file${meta.fileCount !== 1 ? 's' : ''}, +${meta.added} −${meta.deleted}`
    );
  } else {
    lines.push(`PR RISK — ${fileRisks.length} file${fileRisks.length !== 1 ? 's' : ''} changed`);
  }
  lines.push(`  Risk level: ${riskLevel}`);

  if (testOnly) {
    lines.push('  ℹ test-only changes, lower risk');
  }

  // File breakdown
  if (fileRisks.length > 0) {
    lines.push('');
    lines.push('  Files:');
    for (const f of fileRisks) {
      const danger = f.isTopDangerous ? '  ⚠ top 3 most dangerous file' : '';
      const newFlag = f.isNew ? '  [new file, no history to score]' : '';
      lines.push(
        `  ${f.file.padEnd(30)} curse: ${String(f.curseScore).padStart(5)}${danger}${newFlag}`
      );
    }
  }

  // Coupling
  if (couplingRisks.length > 0) {
    lines.push('');
    lines.push('  Coupling:');
    for (const c of couplingRisks) {
      const pct = Math.round(c.coCommitRate * 100);
      lines.push(`  ⚠ ${c.fileA} ↔ ${c.fileB} co-commit rate: ${c.coCommitRate.toFixed(2)}`);
      lines.push(
        `  → These files change together ${pct}% of the time. Consider reviewing both carefully.`
      );
    }
  }

  // Bus factor
  if (busFactorWarning) {
    lines.push('');
    lines.push(`  ⚠ Low bus factor: ${topAuthor} owns >70% of these files`);
  }

  // Commit list (range mode only)
  if (meta) {
    lines.push('');
    lines.push(`  Commits (${meta.commitCount}):`);
    if (meta.commits.length === 0) {
      lines.push('  (none)');
    } else {
      for (const c of meta.commits) {
        lines.push(`  ${c.hash} ${c.subject}`);
      }
    }
  }

  return lines.join('\n');
}
