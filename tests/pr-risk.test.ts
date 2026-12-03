// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { formatPrRiskOutput, parseNumstat, prRiskTool } from '../src/tools/pr-risk';
import { gitAnalyze } from '../src/tools/git-analyze';

const GIT_AVAILABLE = Bun.which('git') !== null;

const ctx = (directory: string) =>
  ({ directory, worktree: directory, sessionID: 't', messageID: 't', agent: 't' }) as never;

function git(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(['git', ...args], { cwd });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${proc.stderr.toString()}`);
  }
  return proc.stdout.toString().trim();
}

/** Initialise a repo with one commit on `main`. */
function initRepo(dir: string): void {
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test User');
  git(dir, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(dir, 'README.md'), '# repo\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'chore: init');
}

/**
 * Two commits on a `feature` branch: add src/a.ts (10 lines), then extend it
 * by 2 lines and add src/b.ts (4 lines).
 */
function addFeatureBranch(dir: string): void {
  git(dir, 'checkout', '-b', 'feature');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'a.ts'), Array.from({ length: 10 }, (_, i) => `line ${i}`).join('\n'));
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'feat: add a');
  writeFileSync(
    join(dir, 'src', 'a.ts'),
    Array.from({ length: 12 }, (_, i) => `line ${i}`).join('\n')
  );
  writeFileSync(join(dir, 'src', 'b.ts'), Array.from({ length: 4 }, (_, i) => `b ${i}`).join('\n'));
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'feat: extend a and add b');
  git(dir, 'checkout', 'main');
}

describe('formatPrRiskOutput', () => {
  it('formats LOW risk output', () => {
    const fileRisks = [
      { file: 'README.md', curseScore: 10, isTopDangerous: false, isNew: false, isTest: false },
    ];

    const output = formatPrRiskOutput(fileRisks, [], 'LOW', false, '', false);
    expect(output).toContain('PR RISK — 1 file changed');
    expect(output).toContain('Risk level: LOW');
    expect(output).toContain('README.md');
  });

  it('formats MEDIUM risk with coupling', () => {
    const fileRisks = [
      {
        file: 'src/handler.ts',
        curseScore: 1842,
        isTopDangerous: true,
        isNew: false,
        isTest: false,
      },
      {
        file: 'src/middleware.ts',
        curseScore: 1201,
        isTopDangerous: false,
        isNew: false,
        isTest: false,
      },
    ];

    const coupling = [{ fileA: 'src/handler.ts', fileB: 'src/middleware.ts', coCommitRate: 0.88 }];

    const output = formatPrRiskOutput(fileRisks, coupling, 'MEDIUM', false, '', false);
    expect(output).toContain('MEDIUM');
    expect(output).toContain('top 3 most dangerous file');
    expect(output).toContain('co-commit rate: 0.88');
    expect(output).toContain('These files change together');
  });

  it('marks HIGH risk when curse sum > 2000 with coupling', () => {
    const fileRisks = [
      {
        file: 'src/a.ts',
        curseScore: 1500,
        isTopDangerous: true,
        isNew: false,
        isTest: false,
      },
      {
        file: 'src/b.ts',
        curseScore: 800,
        isTopDangerous: false,
        isNew: false,
        isTest: false,
      },
    ];

    const coupling = [{ fileA: 'src/a.ts', fileB: 'src/b.ts', coCommitRate: 0.75 }];
    const output = formatPrRiskOutput(fileRisks, coupling, 'HIGH', false, '', false);
    expect(output).toContain('HIGH');
  });

  it('marks CRITICAL risk when curse sum > 5000 with high coupling', () => {
    const fileRisks = [
      {
        file: 'src/a.ts',
        curseScore: 3000,
        isTopDangerous: true,
        isNew: false,
        isTest: false,
      },
      {
        file: 'src/b.ts',
        curseScore: 2500,
        isTopDangerous: true,
        isNew: false,
        isTest: false,
      },
    ];

    const coupling = [{ fileA: 'src/a.ts', fileB: 'src/b.ts', coCommitRate: 0.9 }];
    const output = formatPrRiskOutput(fileRisks, coupling, 'CRITICAL', false, '', false);
    expect(output).toContain('CRITICAL');
  });

  it('detects low bus factor warning', () => {
    const fileRisks = [
      {
        file: 'src/core.ts',
        curseScore: 500,
        isTopDangerous: false,
        isNew: false,
        isTest: false,
      },
    ];

    const output = formatPrRiskOutput(fileRisks, [], 'MEDIUM', true, 'Alice', false);
    expect(output).toContain('Low bus factor');
    expect(output).toContain('Alice');
  });

  it('notes test-only changes', () => {
    const fileRisks = [
      {
        file: 'tests/a.test.ts',
        curseScore: 45,
        isTopDangerous: false,
        isNew: false,
        isTest: true,
      },
      {
        file: 'tests/b.test.ts',
        curseScore: 25,
        isTopDangerous: false,
        isNew: false,
        isTest: true,
      },
    ];

    const output = formatPrRiskOutput(fileRisks, [], 'LOW', false, '', true);
    expect(output).toContain('test-only changes');
  });

  it('marks new files with no history', () => {
    const fileRisks = [
      { file: 'src/new_file.ts', curseScore: 0, isTopDangerous: false, isNew: true, isTest: false },
    ];

    const output = formatPrRiskOutput(fileRisks, [], 'LOW', false, '', false);
    expect(output).toContain('new file, no history to score');
  });

  it('formats plural correctly for single file', () => {
    const fileRisks = [
      { file: 'src/solo.ts', curseScore: 100, isTopDangerous: false, isNew: false, isTest: false },
    ];

    const output = formatPrRiskOutput(fileRisks, [], 'LOW', false, '', false);
    expect(output).toContain('1 file changed');
  });

  it('names the analysed range and lists commits when meta is passed', () => {
    const fileRisks = [
      { file: 'src/a.ts', curseScore: 0, isTopDangerous: false, isNew: true, isTest: false },
    ];
    const meta = {
      base: 'main',
      head: 'feature',
      commitCount: 2,
      commits: [
        { hash: 'abc1234', subject: 'feat: add a' },
        { hash: 'def5678', subject: 'feat: extend a and add b' },
      ],
      fileCount: 2,
      added: 16,
      deleted: 0,
    };

    const output = formatPrRiskOutput(fileRisks, [], 'LOW', false, '', false, meta);
    expect(output).toContain('PR RISK — range main...feature (2 commits)');
    expect(output).toContain('Diff: 2 files, +16 −0');
    expect(output).toContain('abc1234 feat: add a');
    expect(output).toContain('def5678 feat: extend a and add b');
  });
});

describe('parseNumstat', () => {
  it('parses added/deleted counts and paths', () => {
    const files = parseNumstat('10\t0\tsrc/a.ts\n2\t1\tsrc/b.ts\n');
    expect(files).toEqual([
      { path: 'src/a.ts', added: 10, deleted: 0 },
      { path: 'src/b.ts', added: 2, deleted: 1 },
    ]);
  });

  it('maps rename entries to the post-image path', () => {
    expect(parseNumstat('3\t2\tsrc/old.ts => src/new.ts')).toEqual([
      { path: 'src/new.ts', added: 3, deleted: 2 },
    ]);
    expect(parseNumstat('3\t2\tsrc/{old => new}/file.ts')).toEqual([
      { path: 'src/new/file.ts', added: 3, deleted: 2 },
    ]);
  });

  it('treats binary entries (-/-) as zero line counts', () => {
    expect(parseNumstat('-\t-\tassets/logo.png')).toEqual([
      { path: 'assets/logo.png', added: 0, deleted: 0 },
    ]);
  });
});

describe.if(GIT_AVAILABLE)('pr_risk against a real repo', () => {
  let repo: string;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'pr-risk-'));
    initRepo(repo);
  });

  afterEach(() => {
    try {
      rmSync(repo, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it('analyses a committed range with file/line counts and the commit list', async () => {
    addFeatureBranch(repo);

    const out = (await prRiskTool.execute(
      { base: 'main', head: 'feature' },
      ctx(repo)
    )) as string;

    expect(out).toContain('PR RISK — range main...feature (2 commits)');
    expect(out).toContain('Diff: 2 files, +16 −0');
    expect(out).toContain('feat: add a');
    expect(out).toContain('feat: extend a and add b');
    expect(out).toContain('src/a.ts');
    expect(out).toContain('src/b.ts');
    expect(out).not.toContain('no changes to analyze');
  });

  it('reports an explicit zero for a range without changes', async () => {
    git(repo, 'checkout', '-b', 'empty');
    git(repo, 'checkout', 'main');

    const out = (await prRiskTool.execute(
      { base: 'main', head: 'empty' },
      ctx(repo)
    )) as string;

    expect(out).toBe('PR RISK — 0 commits, 0 files between main and empty');
    expect(out).not.toContain('no changes to analyze');
  });

  it('defaults base to main when origin/main is absent', async () => {
    addFeatureBranch(repo);

    const out = (await prRiskTool.execute({ head: 'feature' }, ctx(repo)) as unknown) as string;

    expect(out).toContain('PR RISK — range main...feature');
  });

  it('says why a clean working tree has nothing to analyse', async () => {
    const out = (await prRiskTool.execute({}, ctx(repo))) as string;

    expect(out).toContain('no uncommitted changes');
    expect(out).toContain('pass `base`/`head`');
  });

  it('keeps the working-tree output format for uncommitted changes', async () => {
    writeFileSync(join(repo, 'README.md'), '# repo\nchanged\n');

    const out = (await prRiskTool.execute({}, ctx(repo))) as string;

    expect(out).toContain('PR RISK — 1 file changed');
    expect(out).toContain('README.md');
  });

  it('rejects an unknown argument such as `path` instead of ignoring it', async () => {
    const out = (await prRiskTool.execute({ path: repo } as never, ctx(repo))) as string;

    expect(out).toContain('unknown argument: `path`');
    expect(out).toContain('use `directory` for the repository root');
  });

  it('rejects an empty base ref', async () => {
    const out = (await prRiskTool.execute({ base: '  ' }, ctx(repo))) as string;
    expect(out).toContain('`base` must be a non-empty git ref');
  });

  it('reports a base ref that does not resolve', async () => {
    const out = (await prRiskTool.execute({ base: 'nope' }, ctx(repo))) as string;
    expect(out).toContain('base ref `nope` does not resolve');
  });

  it('analyses the repo named by `directory` (absolute), not ctx.directory', async () => {
    addFeatureBranch(repo);
    const elsewhere = mkdtempSync(join(tmpdir(), 'pr-risk-cwd-'));

    try {
      const out = (await gitAnalyze.execute(
        { metric: 'pr_risk', base: 'main', head: 'feature', directory: repo } as never,
        ctx(elsewhere)
      )) as string;

      expect(out).toContain('PR RISK — range main...feature (2 commits)');
      expect(out).toContain('src/a.ts');
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('resolves a relative `directory` against the cwd', async () => {
    addFeatureBranch(repo);
    const elsewhere = mkdtempSync(join(tmpdir(), 'pr-risk-cwd-'));
    const rel = relative(process.cwd(), repo);

    try {
      const out = (await gitAnalyze.execute(
        { metric: 'pr_risk', base: 'main', head: 'feature', directory: rel } as never,
        ctx(elsewhere)
      )) as string;

      expect(out).toContain('PR RISK — range main...feature (2 commits)');
      expect(out).toContain('src/b.ts');
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});
