// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// forge branch API on GitHub (#124): exact gh calls, parsing, fork PRs ignored,
// and merged-head lookup by exact commit sha (#139).

import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const runGhMock = mock();
mock.module('../src/lib/gh-utils', () => ({
  ...require('../src/lib/gh-utils'),
  runGh: runGhMock,
}));

import { forgeBranchApi } from '../src/lib/forge-branches';
import { forgeBranchCleanupTool } from '../src/tools/forge-branch-cleanup';
import { gitBranchTool } from '../src/tools/git-branch';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.test',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.test',
};

const roots: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function sh(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(['git', ...args], { cwd, env: ENV, stdout: 'pipe', stderr: 'pipe' });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

function commit(cwd: string, file: string, msg: string): string {
  writeFileSync(join(cwd, file), `${msg}\n`);
  sh(cwd, 'add', file);
  sh(cwd, 'commit', '-q', '-m', msg);
  return sh(cwd, 'rev-parse', 'HEAD');
}

function answer(args: string[]): string {
  const joined = args.join(' ');
  if (joined === 'repo view --json nameWithOwner --jq .nameWithOwner') return 'acme/widgets\n';
  if (joined === 'api repos/acme/widgets --jq .default_branch') return 'main\n';
  if (joined.startsWith('api --paginate repos/acme/widgets/branches?per_page=100')) {
    return [`main\t${A}\ttrue`, `feat/x\t${B}\tfalse`, `feat/fork-name\t${C}\tfalse`].join('\n');
  }
  if (joined.startsWith('pr list --repo acme/widgets --state merged')) {
    return JSON.stringify([
      // headRefName rewritten after branch deletion: still matched by headRefOid.
      { number: 3, headRefName: 'refs/pull/3/head', headRefOid: B, isCrossRepository: false },
      { number: 4, headRefName: 'feat/fork-name', headRefOid: C, isCrossRepository: true },
      // Field missing or null: unknown counts as a fork.
      { number: 5, headRefName: 'feat/fork-name', headRefOid: C },
      { number: 6, headRefName: 'feat/fork-name', headRefOid: C, isCrossRepository: null },
    ]);
  }
  if (joined.startsWith('pr list --repo acme/widgets --state open')) {
    // Same-repo head kept; a fork head of the same name does not keep the branch.
    return JSON.stringify([{ headRefName: 'feat/fork-name', isCrossRepository: true }]);
  }
  if (args[0] === 'api' && args[1] === '--method' && args[2] === 'DELETE') return '';
  throw new Error(`unexpected gh ${joined}`);
}

beforeEach(() => {
  runGhMock.mockReset();
  runGhMock.mockImplementation(async (args: string[]) => answer(args));
});

describe('GitHub branch API', () => {
  it('reads default branch, branches with protection and same-repo merged heads by sha', async () => {
    const api = forgeBranchApi('github', 'acme/widgets', '/tmp');
    if (!api.ok) throw new Error(api.error);
    expect(await api.value.defaultBranch()).toEqual({ ok: true, value: 'main' });
    const list = await api.value.listBranches();
    expect(list.ok && list.value.branches).toEqual([
      { name: 'main', sha: A, protected: true },
      { name: 'feat/x', sha: B, protected: false },
      { name: 'feat/fork-name', sha: C, protected: false },
    ]);
    const merged = await api.value.mergedHeads();
    expect(merged.ok && [...merged.value.heads.keys()]).toEqual([B]);
    expect(api.value.prRef(3)).toBe('#3');
  });

  it('deletes refs/heads/<branch> with slashes kept and other characters encoded', async () => {
    const api = forgeBranchApi('github', 'acme/widgets', '/tmp');
    if (!api.ok) throw new Error(api.error);
    expect(await api.value.deleteBranch('feat/a b')).toEqual({ ok: true, value: true });
    expect(runGhMock.mock.calls.at(-1)![0]).toEqual(['api', '--method', 'DELETE', 'repos/acme/widgets/git/refs/heads/feat/a%20b', '--silent']);
  });

  it('forge_branch_cleanup with backend github lists only the same-repo merged branch', async () => {
    const dir = tempDir('gh-cleanup-');
    sh(dir, 'init', '-q');
    const out = await forgeBranchCleanupTool.execute({ backend: 'github', repo: 'acme/widgets' }, { directory: dir } as never);
    expect(out).toContain('FORGE BRANCH CLEANUP — github acme/widgets — DRY RUN: 1 merged of 3 branch(es)');
    expect(out).toContain(`  feat/x  ${B.slice(0, 7)}  merged #3`);
    expect(out).not.toContain('fork-name  ');
    expect(out).toContain('note: fetch failed');
    expect(runGhMock.mock.calls.some((c) => (c[0] as string[]).includes('DELETE'))).toBe(false);
  });

  it('git_branch delete finds a squash/rebase-merged branch by head sha even after headRefName changed; mismatch kept', async () => {
    const dir = tempDir('gh-delete-');
    sh(dir, 'init', '-q', '-b', 'main', '.');
    sh(dir, 'remote', 'add', 'origin', 'https://github.com/acme/widgets.git');
    commit(dir, 'a.txt', 'init');
    sh(dir, 'switch', '-q', '-c', 'feat/squash');
    const squashSha = commit(dir, 's.txt', 'squash');
    sh(dir, 'switch', '-q', '-c', 'feat/other', 'main');
    const otherSha = commit(dir, 'o.txt', 'other');
    sh(dir, 'switch', '-q', 'main');

    runGhMock.mockImplementation(async (args: string[]) => {
      const joined = args.join(' ');
      if (joined === 'repo view --json nameWithOwner --jq .nameWithOwner') return 'acme/widgets\n';
      if (joined === 'api repos/acme/widgets --jq .default_branch') return 'main\n';
      if (joined.startsWith('pr list --repo acme/widgets --state merged')) {
        return JSON.stringify([
          { number: 11, headRefName: 'refs/pull/11/head', headRefOid: squashSha, isCrossRepository: false },
          { number: 12, headRefName: 'feat/other', headRefOid: 'f'.repeat(40), isCrossRepository: false },
        ]);
      }
      throw new Error(`unexpected gh ${joined}`);
    });

    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/squash' }, { directory: dir } as never)).toBe(
      '✓ deleted feat/squash locally (merged as #11)'
    );
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/other' }, { directory: dir } as never)).toBe(
      `✗ git_branch delete: feat/other is not merged and no merged PR/MR has its head ${otherSha.slice(0, 7)} — nothing deleted`
    );
    expect(sh(dir, 'rev-parse', 'feat/other')).toBe(otherSha);
  });

  it('git_branch delete accepts merge-commit and fast-forward merged branches by ancestry', async () => {
    const dir = tempDir('gh-ancestry-');
    sh(dir, 'init', '-q', '-b', 'main', '.');
    commit(dir, 'a.txt', 'init');

    sh(dir, 'switch', '-q', '-c', 'feat/ff');
    commit(dir, 'ff.txt', 'ff');
    sh(dir, 'switch', '-q', 'main');
    sh(dir, 'merge', '-q', '--ff-only', 'feat/ff');

    sh(dir, 'switch', '-q', '-c', 'feat/merge');
    commit(dir, 'm.txt', 'merge');
    sh(dir, 'switch', '-q', 'main');
    sh(dir, 'merge', '-q', '--no-ff', '-m', 'merge feat/merge', 'feat/merge');

    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/ff' }, { directory: dir } as never)).toBe(
      '✓ deleted feat/ff locally (merged)'
    );
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/merge' }, { directory: dir } as never)).toBe(
      '✓ deleted feat/merge locally (merged)'
    );
  });
});
