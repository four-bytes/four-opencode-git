// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// forge branch API on GitHub (#124): exact gh calls, parsing, fork PRs ignored.

import { beforeEach, describe, expect, it, mock } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const runGhMock = mock();
mock.module('../src/lib/gh-utils', () => ({
  ...require('../src/lib/gh-utils'),
  runGh: runGhMock,
}));

import { forgeBranchApi } from '../src/lib/forge-branches';
import { forgeBranchCleanupTool } from '../src/tools/forge-branch-cleanup';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);

function answer(args: string[]): string {
  const joined = args.join(' ');
  if (joined === 'api repos/acme/widgets --jq .default_branch') return 'main\n';
  if (joined.startsWith('api --paginate repos/acme/widgets/branches?per_page=100')) {
    return [`main\t${A}\ttrue`, `feat/x\t${B}\tfalse`, `feat/fork-name\t${C}\tfalse`].join('\n');
  }
  if (joined.startsWith('pr list --repo acme/widgets --state merged')) {
    return JSON.stringify([
      { number: 3, headRefName: 'feat/x', headRefOid: B, isCrossRepository: false },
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
  it('reads default branch, branches with protection and same-repo merged heads', async () => {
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
    expect(merged.ok && [...merged.value.heads.keys()]).toEqual(['feat/x']);
    expect(api.value.prRef(3)).toBe('#3');
  });

  it('deletes refs/heads/<branch> with slashes kept and other characters encoded', async () => {
    const api = forgeBranchApi('github', 'acme/widgets', '/tmp');
    if (!api.ok) throw new Error(api.error);
    expect(await api.value.deleteBranch('feat/a b')).toEqual({ ok: true, value: true });
    expect(runGhMock.mock.calls.at(-1)![0]).toEqual(['api', '--method', 'DELETE', 'repos/acme/widgets/git/refs/heads/feat/a%20b', '--silent']);
  });

  it('forge_branch_cleanup with backend github lists only the same-repo merged branch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gh-cleanup-'));
    Bun.spawnSync(['git', 'init', '-q'], { cwd: dir });
    const out = await forgeBranchCleanupTool.execute({ backend: 'github', repo: 'acme/widgets' }, { directory: dir } as never);
    expect(out).toContain('FORGE BRANCH CLEANUP — github acme/widgets — DRY RUN: 1 merged of 3 branch(es)');
    expect(out).toContain(`  feat/x  ${B.slice(0, 7)}  merged #3`);
    expect(out).not.toContain('fork-name  ');
    expect(out).toContain('note: fetch failed');
    expect(runGhMock.mock.calls.some((c) => (c[0] as string[]).includes('DELETE'))).toBe(false);
  });
});
