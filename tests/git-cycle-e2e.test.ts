// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// #124 acceptance: Issue → branch → commit → push → PR → merge → cleanup with
// tools only, no shell git in the cycle, no prompt. Forge calls go to a small
// stateful fake Forgejo (fetch stub) at the `origin` URL; git network
// operations go to a local bare repository (`local`). The fake merge is a real
// squash merge in that bare repository, so the cleanup must rely on the forge's
// "merged PR with exactly this head" answer, not on ancestry.

import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forgeIssueCreateTool } from '../src/tools/forge-issue-create';
import { forgePrCreateTool } from '../src/tools/forge-pr-create';
import { forgePrMergeTool } from '../src/tools/forge-pr-merge';
import { gitBranchTool } from '../src/tools/git-branch';
import { gitCommitTool } from '../src/tools/git-commit';
import { gitFetchTool } from '../src/tools/git-fetch';
import { gitPostMergeCleanupTool } from '../src/tools/git-post-merge-cleanup';
import { gitPushTool } from '../src/tools/git-push';

/** Temp dirs of this file, removed after the suite. */
const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.test',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.test',
};

/** Test fixture setup and the fake forge's server side only — never part of the cycle. */
function sh(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(['git', ...args], { cwd, env: ENV, stdout: 'pipe', stderr: 'pipe' });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

const HOST = 'https://forgejo.example.test';
const API = `${HOST}/api/v1/repos/acme/widgets`;
const REPO = { full_name: 'acme/widgets' };

interface FakePr {
  number: number;
  title: string;
  body: string;
  state: string;
  merged: boolean;
  mergeable: boolean;
  head: { ref: string; sha: string; repo: typeof REPO };
  base: { ref: string; repo: typeof REPO };
  user: { login: string };
  merge_commit_sha: string | null;
  html_url: string;
}

/** A Forgejo that knows issues, PRs, reviews (none) and a squash merge into `bare`. */
function fakeForgejo(bare: string, root: string) {
  const issues: { number: number; title: string }[] = [];
  const prs: FakePr[] = [];
  const calls: string[] = [];
  let next = 1;
  const server = join(root, 'forge-server');
  sh(root, 'clone', '-q', bare, server);

  const handle = (method: string, url: string, body: any): { status?: number; json?: unknown } => {
    calls.push(`${method} ${url.replace(HOST, '')}`);
    const path = url.slice(API.length);
    if (method === 'GET' && path === '') return { json: { default_branch: 'main', full_name: 'acme/widgets' } };
    if (method === 'POST' && path === '/issues') {
      const issue = { number: next++, title: body.title, html_url: `${HOST}/acme/widgets/issues/${next - 1}` };
      issues.push(issue);
      return { status: 201, json: issue };
    }
    if (method === 'POST' && path === '/pulls') {
      const pr: FakePr = {
        number: next++,
        title: body.title,
        body: body.body ?? '',
        state: 'open',
        merged: false,
        mergeable: true,
        head: { ref: body.head, sha: sh(bare, 'rev-parse', `refs/heads/${body.head}`), repo: REPO },
        base: { ref: body.base, repo: REPO },
        user: { login: 'dev' },
        merge_commit_sha: null,
        html_url: '',
      };
      pr.html_url = `${HOST}/acme/widgets/pulls/${pr.number}`;
      prs.push(pr);
      return { status: 201, json: pr };
    }
    const one = path.match(/^\/pulls\/(\d+)(\/.*)?$/);
    if (one) {
      const pr = prs.find((p) => p.number === Number(one[1]));
      if (!pr) return { status: 404, json: { message: 'not found' } };
      const rest = one[2] ?? '';
      if (method === 'GET' && rest === '') return { json: pr };
      if (method === 'GET' && rest.startsWith('/reviews')) return { json: [] };
      if (method === 'POST' && rest === '/merge') {
        // Server side: a real squash merge of the head into main, branch deleted.
        sh(server, 'fetch', '-q', 'origin');
        sh(server, 'switch', '-q', 'main');
        sh(server, 'reset', '-q', '--hard', 'origin/main');
        sh(server, 'merge', '-q', '--squash', `origin/${pr.head.ref}`);
        sh(server, 'commit', '-q', '-m', `${body.MergeTitleField} (#${pr.number})`);
        sh(server, 'push', '-q', 'origin', 'main');
        if (body.delete_branch_after_merge) {
          sh(server, 'push', '-q', 'origin', `:${pr.head.ref}`);
          // Real Forgejo rewrites head.ref to refs/pull/<n>/head once the source branch is
          // deleted, while head.sha stays the merged head commit (#139). Cleanup must find
          // the merged PR by that sha, never by the old branch name.
          pr.head.ref = `refs/pull/${pr.number}/head`;
        }
        Object.assign(pr, { state: 'closed', merged: true, merge_commit_sha: sh(server, 'rev-parse', 'HEAD') });
        return { status: 200 };
      }
    }
    if (method === 'GET' && path.startsWith('/pulls?state=closed')) {
      return { json: path.includes('page=1') ? prs.filter((p) => p.state === 'closed') : [] };
    }
    return { status: 404, json: { message: `fake forge: no route for ${method} ${path}` } };
  };

  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const res = handle(init?.method ?? 'GET', String(url), body);
    return new Response(res.json === undefined ? null : JSON.stringify(res.json), { status: res.status ?? 200 });
  }) as unknown as typeof fetch;
  return { issues, prs, calls };
}

const realFetch = globalThis.fetch;
const realXdg = process.env.XDG_CONFIG_HOME;
afterEach(() => {
  globalThis.fetch = realFetch;
  if (realXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = realXdg;
});

const ctx = (directory: string): any => ({ directory, worktree: directory, sessionID: 't', messageID: 't', agent: 't' });

describe('full cycle with tools only (#124 acceptance)', () => {
  it('issue → branch → commit → push → PR → squash merge → cleanup', async () => {
    const root = tempDir('git-cycle-');
    const bare = join(root, 'remote.git');
    sh(root, 'init', '-q', '--bare', '-b', 'main', bare);
    const work = join(root, 'work');
    sh(root, 'init', '-q', '-b', 'main', work);
    writeFileSync(join(work, 'README.md'), 'widgets\n');
    sh(work, 'add', 'README.md');
    sh(work, 'commit', '-q', '-m', 'init');
    sh(work, 'remote', 'add', 'local', bare);
    sh(work, 'push', '-q', 'local', 'main');
    sh(work, 'branch', '-q', '--set-upstream-to=local/main', 'main');
    sh(work, 'remote', 'add', 'origin', `${HOST}/acme/widgets.git`);
    sh(work, 'config', 'user.name', 't');
    sh(work, 'config', 'user.email', 't@example.test');
    const xdg = tempDir('git-cycle-xdg-');
    mkdirSync(join(xdg, 'four-git'));
    writeFileSync(join(xdg, 'four-git', 'secrets.env'), `FORGEJO_HOST_T=${HOST}\nFORGEJO_TOKEN_T=fj-token\n`, { mode: 0o600 });
    process.env.XDG_CONFIG_HOME = xdg;
    const forge = fakeForgejo(bare, root);
    const c = ctx(work);

    // 1. Issue
    expect(await forgeIssueCreateTool.execute({ title: '[FEAT] widgets can spin' }, c)).toContain('✓ Created #1');
    // 2. Branch from the freshly fetched default branch
    expect(await gitFetchTool.execute({ remote: 'local' }, c)).toStartWith('✓ fetched local:');
    expect(await gitBranchTool.execute({ action: 'create', name: 'feat/1-spin', from: 'local/main', switch: true }, c)).toMatch(
      /^✓ created feat\/1-spin at [0-9a-f]{7} from local\/main, switched to it$/
    );
    // 3. Commit
    writeFileSync(join(work, 'spin.ts'), 'export const spin = () => 360;\n');
    expect(await gitCommitTool.execute({ message: 'feat: widgets can spin #1', paths: ['spin.ts'] }, c)).toMatch(
      /^✓ committed [0-9a-f]{7} on feat\/1-spin: feat: widgets can spin #1 \(1 file\(s\), \+1 -0\)$/
    );
    // 4. Push
    expect(await gitPushTool.execute({ remote: 'local' }, c)).toMatch(/^✓ pushed feat\/1-spin to local: new branch at [0-9a-f]{7}, upstream local\/feat\/1-spin/);
    // 5. PR
    expect(await forgePrCreateTool.execute({ title: 'feat: widgets can spin', body: 'Closes #1', base: 'main' }, c)).toContain(
      '✓ Created PR !2 feat/1-spin → main'
    );
    // 6. Merge (squash, branch deleted on the remote)
    const merged = await forgePrMergeTool.execute({ pr: 2 }, c);
    expect(merged).toContain('✓ PR !2 merged via squash');
    expect(merged).toContain('local cleanup: git_post_merge_cleanup branch=feat/1-spin');
    // 7. Cleanup: not merged by ancestry (squash) — deleted because the forge reports PR !2 with exactly this head.
    const out = await gitPostMergeCleanupTool.execute({ remote_name: 'local' }, c);
    expect(out).toMatch(
      /^✓ cleanup feat\/1-spin: on main [0-9a-f]{7} → [0-9a-f]{7} \(1 commit\(s\)\); deleted feat\/1-spin locally \(merged as #2\); fetched local: 1 updated, 1 pruned$/
    );

    // End state: on main, equal to the remote main, branch gone locally and remotely, clean tree.
    expect(sh(work, 'branch', '--show-current')).toBe('main');
    expect(sh(work, 'rev-parse', 'HEAD')).toBe(sh(bare, 'rev-parse', 'refs/heads/main'));
    expect(sh(work, 'branch', '--list', 'feat/1-spin')).toBe('');
    expect(sh(bare, 'branch', '--list', 'feat/1-spin')).toBe('');
    expect(sh(work, 'status', '--porcelain')).toBe('');
    expect(sh(work, 'log', '-1', '--format=%s')).toBe('feat: widgets can spin (#2)');
    // Every forge call went to the one configured repository on the configured host.
    expect(forge.calls.every((call) => call.includes(' /api/v1/repos/acme/widgets'))).toBe(true);
  });
});
