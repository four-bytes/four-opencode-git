// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// Remote branch deletion and forge_branch_cleanup (#124) on Forgejo and GitLab:
// recorded API answers (fetch stub), real local commits for the sha and
// "contained" checks. GitHub is covered in forge-branches-github.test.ts.

import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { needsAncestryCheck, selectCleanup } from '../src/tools/forge-branch-cleanup';
import { forgeBranchCleanupTool } from '../src/tools/forge-branch-cleanup';
import { gitBranchTool } from '../src/tools/git-branch';
import { gitPostMergeCleanupTool } from '../src/tools/git-post-merge-cleanup';

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.test',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.test',
};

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

interface Repo {
  work: string;
  main: string;
  /** Branch already merged by ancestry. */
  contained: string;
  /** Squash-merged branch: not in main, merged PR has its head. */
  squashed: string;
  /** Never merged. */
  open: string;
}

/**
 * origin → the forge URL (for backend detection), `local` → a bare repo with
 * main, feat/contained, feat/squashed, feat/open. Local branches mirror them.
 */
function repo(originUrl: string): Repo {
  const root = mkdtempSync(join(tmpdir(), 'forge-branches-'));
  const bare = join(root, 'remote.git');
  sh(root, 'init', '-q', '--bare', '-b', 'main', bare);
  const work = join(root, 'work');
  sh(root, 'init', '-q', '-b', 'main', work);
  commit(work, 'a.txt', 'init');
  sh(work, 'switch', '-q', '-c', 'feat/contained');
  const contained = commit(work, 'c.txt', 'contained');
  sh(work, 'switch', '-q', 'main');
  sh(work, 'merge', '-q', '--ff-only', 'feat/contained');
  sh(work, 'switch', '-q', '-c', 'feat/squashed');
  const squashed = commit(work, 's.txt', 'squashed');
  sh(work, 'switch', '-q', 'main');
  sh(work, 'switch', '-q', '-c', 'feat/open');
  const open = commit(work, 'o.txt', 'open');
  sh(work, 'switch', '-q', 'main');
  sh(work, 'remote', 'add', 'local', bare);
  sh(work, 'push', '-q', 'local', 'main', 'feat/contained', 'feat/squashed', 'feat/open');
  sh(work, 'fetch', '-q', 'local');
  sh(work, 'remote', 'add', 'origin', originUrl);
  // `local` must be the same repository as origin (the forge tools refuse another one), but
  // fetch from the bare repo: give it origin's URL with the host in capitals (same repo once
  // normalized) and rewrite exactly that spelling to the bare path. origin stays untouched.
  const alias = originUrl.replace(/^(https:\/\/|[^@]+@)([^/:]+)/, (_m, pre: string, host: string) => pre + host.toUpperCase());
  sh(work, 'remote', 'set-url', 'local', alias);
  sh(work, 'config', `url.${bare}.insteadOf`, alias);
  roots.push(root);
  return { work, main: sh(work, 'rev-parse', 'main'), contained, squashed, open };
}

interface Call {
  method: string;
  url: string;
  auth: string | undefined;
}

type Route = (method: string, url: string) => { status?: number; json?: unknown } | undefined;

function stubFetch(route: Route): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const method = init?.method ?? 'GET';
    calls.push({ method, url: String(url), auth: headers.Authorization ?? headers['PRIVATE-TOKEN'] });
    const res = route(method, String(url)) ?? { status: 404, json: { message: 'not found' } };
    return new Response(res.json === undefined ? null : JSON.stringify(res.json), { status: res.status ?? 200 });
  }) as unknown as typeof fetch;
  return calls;
}

const roots: string[] = [];
afterAll(() => {
  for (const d of roots) rmSync(d, { recursive: true, force: true });
});

const realFetch = globalThis.fetch;
const realXdg = process.env.XDG_CONFIG_HOME;
afterEach(() => {
  globalThis.fetch = realFetch;
  if (realXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = realXdg;
});

function secrets(lines: string): void {
  const xdg = mkdtempSync(join(tmpdir(), 'forge-branches-xdg-'));
  roots.push(xdg);
  mkdirSync(join(xdg, 'four-git'));
  writeFileSync(join(xdg, 'four-git', 'secrets.env'), lines, { mode: 0o600 });
  process.env.XDG_CONFIG_HOME = xdg;
}

const ctx = (directory: string): any => ({ directory, worktree: directory, sessionID: 't', messageID: 't', agent: 't' });

// ── Forgejo ──────────────────────────────────────────────────────

const FJ = 'https://forgejo.example.test';
const FJ_API = `${FJ}/api/v1/repos/acme/widgets`;

function forgejoRoutes(r: Repo, extra: Route = () => undefined): Route {
  return (method, url) =>
    extra(method, url) ??
    (method === 'GET' && url === FJ_API
      ? { json: { default_branch: 'main' } }
      : method === 'GET' && url.startsWith(`${FJ_API}/branches?`)
        ? {
            json: url.includes('page=1')
              ? [
                  { name: 'main', commit: { id: r.main }, protected: true },
                  { name: 'feat/contained', commit: { id: r.contained }, protected: false },
                  { name: 'feat/squashed', commit: { id: r.squashed }, protected: false },
                  { name: 'feat/open', commit: { id: r.open }, protected: false },
                  { name: 'feat/in-review', commit: { id: r.contained }, protected: false },
                  { name: 'release/1', commit: { id: r.contained }, protected: true },
                ]
              : [],
          }
        : method === 'GET' && url.startsWith(`${FJ_API}/pulls?state=closed`)
          ? {
              json: url.includes('page=1')
                ? [
                    // Forgejo rewrites head.ref to refs/pull/<n>/head when the head branch is deleted.
                    { number: 7, merged: true, head: { ref: 'refs/pull/7/head', label: 'feat/squashed', sha: r.squashed, repo: { full_name: 'acme/widgets' } }, base: { repo: { full_name: 'acme/widgets' } } },
                    // Merged with an older head: the branch moved on, so it must stay.
                    { number: 5, merged: true, head: { ref: 'feat/open', sha: 'f'.repeat(40), repo: { full_name: 'acme/widgets' } }, base: { repo: { full_name: 'acme/widgets' } } },
                    // Closed without merge.
                    { number: 6, merged: false, head: { ref: 'feat/open', sha: r.open, repo: { full_name: 'acme/widgets' } }, base: { repo: { full_name: 'acme/widgets' } } },
                    // Same branch name in a fork.
                    { number: 8, merged: true, head: { ref: 'feat/open', sha: r.open, repo: { full_name: 'someone/widgets' } }, base: { repo: { full_name: 'acme/widgets' } } },
                    // Deleted fork (head.repo null) and missing head repo: unknown counts as a fork.
                    { number: 9, merged: true, head: { ref: 'feat/open', sha: r.open, repo: null }, base: { repo: { full_name: 'acme/widgets' } } },
                    { number: 10, merged: true, head: { ref: 'feat/open', sha: r.open }, base: { repo: { full_name: 'acme/widgets' } } },
                  ]
                : [],
            }
          : method === 'GET' && url.startsWith(`${FJ_API}/pulls?state=open`)
            ? {
                json: url.includes('page=1')
                  ? [
                      // An open PR of the same repo: its head stays even though it is contained.
                      { number: 11, head: { ref: 'feat/in-review', repo: { full_name: 'acme/widgets' } }, base: { repo: { full_name: 'acme/widgets' } } },
                      // An open PR from a fork with a same-named branch does not keep feat/squashed.
                      { number: 12, head: { ref: 'feat/squashed', repo: { full_name: 'someone/widgets' } }, base: { repo: { full_name: 'acme/widgets' } } },
                    ]
                  : [],
              }
            : method === 'DELETE' && url.startsWith(`${FJ_API}/branches/`)
              ? { status: 204 }
              : undefined);
}

describe('forge_branch_cleanup on Forgejo', () => {
  it('dry run lists merged (squash) and contained branches, keeps open, protected and default', async () => {
    const r = repo(`${FJ}/acme/widgets.git`);
    secrets(`FORGEJO_HOST_T=${FJ}\nFORGEJO_TOKEN_T=fj-token\n`);
    const calls = stubFetch(forgejoRoutes(r));
    const out = await forgeBranchCleanupTool.execute({ remote_name: 'local' }, ctx(r.work));
    expect(out.split('\n')).toEqual([
      'FORGE BRANCH CLEANUP — forgejo acme/widgets — DRY RUN: 2 merged of 6 branch(es); 1 unmerged, 1 with an open PR and 1 protected kept, default main kept',
      `  feat/contained  ${r.contained.slice(0, 7)}  contained in main`,
      `  feat/squashed  ${r.squashed.slice(0, 7)}  merged #7`,
      '  (dry run — nothing deleted; dry_run=false deletes these)',
    ]);
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
    expect(calls.every((c) => c.url.startsWith(`${FJ}/`) && c.auth === 'token fj-token')).toBe(true);
  });

  it('dry_run=false deletes through the API and drops the remote-tracking refs', async () => {
    const r = repo(`${FJ}/acme/widgets.git`);
    secrets(`FORGEJO_HOST_T=${FJ}\nFORGEJO_TOKEN_T=fj-token\n`);
    const calls = stubFetch(forgejoRoutes(r));
    const out = await forgeBranchCleanupTool.execute({ remote_name: 'local', dry_run: false }, ctx(r.work));
    expect(out.split('\n')[0]).toEndWith('; 2 deleted');
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual([
      `${FJ_API}/branches/feat/contained`,
      `${FJ_API}/branches/feat/squashed`,
    ]);
    // The fetch stub deleted nothing on the bare remote, but the local tracking refs are gone.
    expect(Bun.spawnSync(['git', 'rev-parse', '--verify', '--quiet', 'refs/remotes/local/feat/squashed'], { cwd: r.work }).exitCode).not.toBe(0);
    expect(sh(r.work, 'rev-parse', 'refs/remotes/local/feat/open')).toBe(r.open);
  });

  it('never deletes the head branch of an open PR; a truncated open list refuses deletion', async () => {
    const r = repo(`${FJ}/acme/widgets.git`);
    secrets(`FORGEJO_HOST_T=${FJ}\nFORGEJO_TOKEN_T=fj-token\n`);
    const calls = stubFetch(forgejoRoutes(r));
    const out = await forgeBranchCleanupTool.execute({ remote_name: 'local', dry_run: false }, ctx(r.work));
    expect(out).not.toContain('feat/in-review');
    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/feat/in-review'))).toBe(false);

    // Every page full (10 × 50, the Forgejo cap): the open list may be incomplete.
    const full = Array.from({ length: 50 }, (_, i) => ({ number: 100 + i, head: { ref: `x/${i}`, repo: { full_name: 'acme/widgets' } }, base: { repo: { full_name: 'acme/widgets' } } }));
    const capped = stubFetch(forgejoRoutes(r, (m, u) => (m === 'GET' && u.startsWith(`${FJ_API}/pulls?state=open`) ? { json: full } : undefined)));
    expect(await forgeBranchCleanupTool.execute({ remote_name: 'local', dry_run: false }, ctx(r.work))).toBe(
      '✗ forge_branch_cleanup: open PRs list truncated (count cap) — nothing deleted'
    );
    expect(capped.some((c) => c.method === 'DELETE')).toBe(false);
    expect(await forgeBranchCleanupTool.execute({ remote_name: 'local' }, ctx(r.work))).toContain('  note: open PRs list truncated — dry run only');
  });

  it('refuses a remote_name that is not the same repository as origin', async () => {
    const r = repo(`${FJ}/acme/widgets.git`);
    secrets(`FORGEJO_HOST_T=${FJ}\nFORGEJO_TOKEN_T=fj-token\n`);
    sh(r.work, 'remote', 'add', 'other', `${FJ}/acme/other.git`);
    const calls = stubFetch(forgejoRoutes(r));
    expect(await forgeBranchCleanupTool.execute({ remote_name: 'other', dry_run: false }, ctx(r.work))).toBe(
      '✗ forge_branch_cleanup: remote other is not the same repository as origin (the forge is resolved from origin)'
    );
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/squashed', remote: true, remote_name: 'other' }, ctx(r.work))).toBe(
      '✗ git_branch delete: remote other is not the same repository as origin — nothing deleted'
    );
    expect(sh(r.work, 'rev-parse', 'feat/squashed')).toBe(r.squashed);
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('refuses an option-like remote_name before running git', async () => {
    const r = repo(`${FJ}/acme/widgets.git`);
    secrets(`FORGEJO_HOST_T=${FJ}\nFORGEJO_TOKEN_T=fj-token\n`);
    const calls = stubFetch(forgejoRoutes(r));
    expect(await forgeBranchCleanupTool.execute({ remote_name: '--upload-pack=touch /tmp/pwned' }, ctx(r.work))).toBe(
      '✗ forge_branch_cleanup: invalid remote "--upload-pack=touch /tmp/pwned"'
    );
    expect(calls).toHaveLength(0);
  });

  it('reports a refused deletion per branch and respects limit', async () => {
    const r = repo(`${FJ}/acme/widgets.git`);
    secrets(`FORGEJO_HOST_T=${FJ}\nFORGEJO_TOKEN_T=fj-token\n`);
    stubFetch(forgejoRoutes(r, (m, u) => (m === 'DELETE' && u.endsWith('/feat/contained') ? { status: 403, json: { message: 'forbidden' } } : undefined)));
    const out = await forgeBranchCleanupTool.execute({ remote_name: 'local', dry_run: false, limit: 1 }, ctx(r.work));
    expect(out).toContain('  ✗ feat/contained: forbidden');
    expect(out).toContain('  1 more not deleted (limit 1)');
    expect(out.split('\n')[0]).toEndWith('; 0 deleted');
  });
});

describe('git_branch delete on Forgejo', () => {
  it('deletes a squash-merged branch locally only with a matching merged PR head', async () => {
    const r = repo(`${FJ}/acme/widgets.git`);
    secrets(`FORGEJO_HOST_T=${FJ}\nFORGEJO_TOKEN_T=fj-token\n`);
    stubFetch(forgejoRoutes(r));
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/squashed' }, ctx(r.work))).toBe(
      '✓ deleted feat/squashed locally (merged as #7)'
    );
    // feat/open: a merged PR exists, but with an older head — kept.
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/open' }, ctx(r.work))).toBe(
      `✗ git_branch delete: feat/open is not merged and no merged PR/MR has its head ${r.open.slice(0, 7)} — nothing deleted`
    );
    expect(sh(r.work, 'rev-parse', 'feat/open')).toBe(r.open);
  });

  it('deletes squash and rebase merges by exact head sha after Forgejo rewrote head.ref; mismatch stays', async () => {
    const r = repo(`${FJ}/acme/widgets.git`);
    secrets(`FORGEJO_HOST_T=${FJ}\nFORGEJO_TOKEN_T=fj-token\n`);
    sh(r.work, 'switch', '-q', '-c', 'feat/rebase', 'main');
    const rebase = commit(r.work, 'rb.txt', 'rebase');
    sh(r.work, 'switch', '-q', 'main');
    stubFetch((method, url) => {
      if (method === 'GET' && url === FJ_API) return { json: { default_branch: 'main' } };
      if (method === 'GET' && url.startsWith(`${FJ_API}/pulls?state=closed`)) {
        return {
          json: url.includes('page=1')
            ? [
                // Squash merge: source branch deleted, Forgejo rewrote head.ref.
                { number: 71, merged: true, head: { ref: 'refs/pull/71/head', label: 'feat/squashed', sha: r.squashed, repo: { full_name: 'acme/widgets' } }, base: { repo: { full_name: 'acme/widgets' } } },
                // Rebase merge: source branch deleted and label gone, sha is the only key.
                { number: 72, merged: true, head: { ref: 'refs/pull/72/head', sha: rebase, repo: { full_name: 'acme/widgets' } }, base: { repo: { full_name: 'acme/widgets' } } },
                // Same repository and branch label, but a different head sha: never delete.
                { number: 73, merged: true, head: { ref: 'refs/pull/73/head', label: 'feat/open', sha: 'f'.repeat(40), repo: { full_name: 'acme/widgets' } }, base: { repo: { full_name: 'acme/widgets' } } },
              ]
            : [],
        };
      }
      return undefined;
    });
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/squashed' }, ctx(r.work))).toBe(
      '✓ deleted feat/squashed locally (merged as #71)'
    );
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/rebase' }, ctx(r.work))).toBe(
      '✓ deleted feat/rebase locally (merged as #72)'
    );
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/open' }, ctx(r.work))).toBe(
      `✗ git_branch delete: feat/open is not merged and no merged PR/MR has its head ${r.open.slice(0, 7)} — nothing deleted`
    );
    expect(sh(r.work, 'rev-parse', 'feat/open')).toBe(r.open);
  });

  it('deletes merge-commit and fast-forward merged branches by ancestry', async () => {
    const r = repo(`${FJ}/acme/widgets.git`);
    sh(r.work, 'switch', '-q', '-c', 'feat/merge-commit', 'main');
    commit(r.work, 'mc.txt', 'merge-commit');
    sh(r.work, 'switch', '-q', 'main');
    sh(r.work, 'merge', '-q', '--no-ff', '-m', 'merge feat/merge-commit', 'feat/merge-commit');
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/merge-commit' }, ctx(r.work))).toBe(
      '✓ deleted feat/merge-commit locally (merged)'
    );
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/contained' }, ctx(r.work))).toBe(
      '✓ deleted feat/contained locally (merged)'
    );
  });

  it('remote:true handles a deleted base branch, merge-commit containment and never a sha mismatch', async () => {
    const r = repo(`${FJ}/acme/widgets.git`);
    secrets(`FORGEJO_HOST_T=${FJ}\nFORGEJO_TOKEN_T=fj-token\n`);
    sh(r.work, 'switch', '-q', '-c', 'feat/merge-commit', 'main');
    const mergeCommit = commit(r.work, 'mc.txt', 'merge-commit');
    sh(r.work, 'switch', '-q', 'main');
    sh(r.work, 'merge', '-q', '--no-ff', '-m', 'merge feat/merge-commit', 'feat/merge-commit');
    const newMain = sh(r.work, 'rev-parse', 'main');
    sh(r.work, 'push', '-q', 'local', 'main', 'feat/merge-commit');
    sh(r.work, 'fetch', '-q', 'local');
    const calls = stubFetch((method, url) => {
      if (method === 'GET' && url === FJ_API) return { json: { default_branch: 'main' } };
      if (method === 'GET' && url.startsWith(`${FJ_API}/branches?`)) {
        return {
          json: url.includes('page=1')
            ? [
                { name: 'main', commit: { id: newMain }, protected: true },
                // feat/squashed is already deleted on the forge.
                { name: 'feat/merge-commit', commit: { id: mergeCommit }, protected: false },
                { name: 'feat/open', commit: { id: r.open }, protected: false },
              ]
            : [],
        };
      }
      if (method === 'GET' && url.startsWith(`${FJ_API}/pulls?state=closed`)) {
        return {
          json: url.includes('page=1')
            ? [
                { number: 81, merged: true, head: { ref: 'refs/pull/81/head', sha: r.squashed, repo: { full_name: 'acme/widgets' } }, base: { repo: { full_name: 'acme/widgets' } } },
                { number: 82, merged: true, head: { ref: 'refs/pull/82/head', sha: 'f'.repeat(40), repo: { full_name: 'acme/widgets' } }, base: { repo: { full_name: 'acme/widgets' } } },
              ]
            : [],
        };
      }
      if (method === 'GET' && url.startsWith(`${FJ_API}/pulls?state=open`)) return { json: [] };
      if (method === 'DELETE' && url.startsWith(`${FJ_API}/branches/`)) return { status: 204 };
      return undefined;
    });
    // Remote branch already deleted: local branch still deleted through the merged PR sha.
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/squashed', remote: true, remote_name: 'local' }, ctx(r.work))).toBe(
      '✓ deleted feat/squashed locally (merged as #81) and on forgejo (already gone)'
    );
    // Merge commit: contained in main on the forge after refreshing local/main.
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/merge-commit', remote: true, remote_name: 'local' }, ctx(r.work))).toBe(
      '✓ deleted feat/merge-commit locally (merged) and on forgejo (contained in main)'
    );
    // Mismatched head sha: remote branch refused, nothing deleted on the forge.
    sh(r.work, 'branch', '-D', 'feat/open');
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/open', remote: true, remote_name: 'local' }, ctx(r.work))).toBe(
      `✗ git_branch delete: feat/open on forgejo is not merged (no merged PR/MR with head ${r.open.slice(0, 7)}, not in main)`
    );
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual([
      `${FJ_API}/branches/feat/merge-commit`,
    ]);
  });

  it('remote:true deletes on the forge only when merged or contained; protected/default refused', async () => {
    const r = repo(`${FJ}/acme/widgets.git`);
    secrets(`FORGEJO_HOST_T=${FJ}\nFORGEJO_TOKEN_T=fj-token\n`);
    const calls = stubFetch(forgejoRoutes(r));
    const del = (name: string) => gitBranchTool.execute({ action: 'delete', name, remote: true, remote_name: 'local' }, ctx(r.work));

    expect(await del('feat/contained')).toBe('✓ deleted feat/contained locally (merged) and on forgejo (contained in main)');
    expect(await del('feat/squashed')).toBe('✓ deleted feat/squashed locally (merged as #7) and on forgejo (merged as #7)');
    sh(r.work, 'branch', '-D', 'feat/open');
    expect(await del('feat/open')).toBe(
      `✗ git_branch delete: feat/open on forgejo is not merged (no merged PR/MR with head ${r.open.slice(0, 7)}, not in main)`
    );
    expect(await del('release/1')).toBe('✗ git_branch delete: release/1 is protected on forgejo');
    expect(await del('feat/in-review')).toBe(
      '✗ git_branch delete: feat/in-review is the head of an open PR/MR on forgejo — deleting it would close it'
    );
    expect(await del('main')).toBe('✗ git_branch delete: main is a default branch — never deleted');
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual([
      `${FJ_API}/branches/feat/contained`,
      `${FJ_API}/branches/feat/squashed`,
    ]);
  });
});

// ── GitLab ───────────────────────────────────────────────────────

const GL = 'https://gitlab.example.test';
const GL_API = `${GL}/api/v4/projects/grp%2Fproj`;

function gitlabRoutes(r: Repo): Route {
  return (method, url) =>
    method === 'GET' && url === GL_API
      ? { json: { default_branch: 'main' } }
      : method === 'GET' && url.startsWith(`${GL_API}/repository/branches?`)
        ? {
            json: [
              { name: 'main', commit: { id: r.main }, protected: true, default: true },
              { name: 'feat/contained', commit: { id: r.contained }, protected: false },
              { name: 'feat/squashed', commit: { id: r.squashed }, protected: false },
              { name: 'feat/open', commit: { id: r.open }, protected: false },
            ],
          }
        : method === 'GET' && url.startsWith(`${GL_API}/merge_requests?state=merged`)
          ? {
              json: [
                { iid: 12, state: 'merged', source_branch: 'feat/squashed', sha: r.squashed, source_project_id: 1, target_project_id: 1 },
                { iid: 13, source_branch: 'feat/open', sha: r.open, source_project_id: 2, target_project_id: 1 },
                // Missing source project id: unknown counts as a fork.
                { iid: 14, source_branch: 'feat/open', sha: r.open, target_project_id: 1 },
                { iid: 15, source_branch: 'feat/open', sha: r.open, source_project_id: null, target_project_id: 1 },
              ],
            }
          : method === 'GET' && url.startsWith(`${GL_API}/merge_requests?state=opened`)
            ? { json: [{ iid: 20, source_branch: 'feat/open', source_project_id: 2, target_project_id: 1 }] }
            : method === 'DELETE' && url.startsWith(`${GL_API}/repository/branches/`)
              ? { status: 204 }
              : undefined;
}

describe('GitLab', () => {
  it('cleanup: MR numbers as !N, fork MRs ignored, branch names fully encoded on delete', async () => {
    const r = repo('git@gitlab.example.test:grp/proj.git');
    secrets(`GITLAB_HOST_T=${GL}\nGITLAB_TOKEN_T=gl-token\n`);
    const calls = stubFetch(gitlabRoutes(r));
    const dry = await forgeBranchCleanupTool.execute({ remote_name: 'local' }, ctx(r.work));
    expect(dry).toContain(`  feat/squashed  ${r.squashed.slice(0, 7)}  merged !12`);
    expect(dry).toContain('  feat/contained');
    expect(dry).not.toContain('feat/open  ');
    expect(dry.split('\n')[0]).toBe(
      'FORGE BRANCH CLEANUP — gitlab grp/proj — DRY RUN: 2 merged of 4 branch(es); 1 unmerged, 0 with an open MR and 0 protected kept, default main kept'
    );

    await forgeBranchCleanupTool.execute({ remote_name: 'local', dry_run: false }, ctx(r.work));
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual([
      `${GL_API}/repository/branches/feat%2Fcontained`,
      `${GL_API}/repository/branches/feat%2Fsquashed`,
    ]);
    expect(calls.every((c) => c.url.startsWith(`${GL}/`) && c.auth === 'gl-token')).toBe(true);
  });

  it('git_branch remote delete works on GitLab', async () => {
    const r = repo('git@gitlab.example.test:grp/proj.git');
    secrets(`GITLAB_HOST_T=${GL}\nGITLAB_TOKEN_T=gl-token\n`);
    stubFetch(gitlabRoutes(r));
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/squashed', remote: true, remote_name: 'local' }, ctx(r.work))).toBe(
      '✓ deleted feat/squashed locally (merged as !12) and on gitlab (merged as !12)'
    );
  });
});

describe('GitLab self-hosted merged heads (#139)', () => {
  const GL_SH = 'https://gitlab.scale.sc';
  const GL_SH_API = `${GL_SH}/api/v4/projects/session-v2%2Fteam%2Fsw6`;

  it('matches merged MRs by exact head sha with deleted/empty source branch and never on mismatch', async () => {
    const r = repo('git@gitlab.scale.sc:session-v2/team/sw6.git');
    secrets('GITLAB_HOST_SCALE=gitlab.scale.sc\nGITLAB_TOKEN_SCALE=glp-scale-token\n');
    sh(r.work, 'switch', '-q', '-c', 'feat/rebase', 'main');
    const rebase = commit(r.work, 'rb.txt', 'rebase');
    sh(r.work, 'switch', '-q', 'main');
    sh(r.work, 'switch', '-q', '-c', 'feat/merge', 'main');
    const mergeCommit = commit(r.work, 'mc.txt', 'merge');
    sh(r.work, 'switch', '-q', 'main');
    sh(r.work, 'merge', '-q', '--no-ff', '-m', 'merge feat/merge', 'feat/merge');
    sh(r.work, 'branch', 'feat/mismatch', r.open);
    const calls = stubFetch((method, url) => {
      if (method === 'GET' && url === GL_SH_API) return { json: { default_branch: 'main' } };
      if (method === 'GET' && url.startsWith(`${GL_SH_API}/repository/branches?`)) {
        return {
          json: [
            { name: 'main', commit: { id: sh(r.work, 'rev-parse', 'main') }, protected: true, default: true },
            { name: 'feat/rebase', commit: { id: rebase }, protected: false },
            { name: 'feat/merge', commit: { id: mergeCommit }, protected: false },
            { name: 'feat/mismatch', commit: { id: r.open }, protected: false },
          ],
        };
      }
      if (method === 'GET' && url.startsWith(`${GL_SH_API}/merge_requests?state=merged`)) {
        return {
          json: [
            // Source branch deleted on the forge; MR still exposes source_branch and its head sha.
            { iid: 61, state: 'merged', source_branch: 'feat/squashed', sha: r.squashed, source_project_id: 7, target_project_id: 7 },
            // Sha only: source branch metadata missing/empty.
            { iid: 62, state: 'merged', source_branch: '', sha: rebase, source_project_id: 7, target_project_id: 7 },
            // Matching source branch name but a different head sha: never delete.
            { iid: 63, state: 'merged', source_branch: 'feat/mismatch', sha: 'f'.repeat(40), source_project_id: 7, target_project_id: 7 },
            // Non-merged state returned by an unexpected instance: ignored.
            { iid: 64, state: 'opened', source_branch: 'feat/mismatch', sha: r.open, source_project_id: 7, target_project_id: 7 },
            // Fork MR ignored even with matching helper branch.
            { iid: 65, state: 'merged', source_branch: 'feat/mismatch', sha: r.open, source_project_id: 8, target_project_id: 7 },
          ],
        };
      }
      if (method === 'GET' && url.startsWith(`${GL_SH_API}/merge_requests?state=opened`)) return { json: [] };
      if (method === 'DELETE' && url.startsWith(`${GL_SH_API}/repository/branches/`)) return { status: 204 };
      return undefined;
    });
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/squashed' }, ctx(r.work))).toBe(
      '✓ deleted feat/squashed locally (merged as !61)'
    );
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/rebase' }, ctx(r.work))).toBe(
      '✓ deleted feat/rebase locally (merged as !62)'
    );
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/merge' }, ctx(r.work))).toBe(
      '✓ deleted feat/merge locally (merged)'
    );
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/mismatch' }, ctx(r.work))).toBe(
      `✗ git_branch delete: feat/mismatch is not merged and no merged PR/MR has its head ${r.open.slice(0, 7)} — nothing deleted`
    );
    expect(calls.every((c) => c.url.startsWith(`${GL_SH}/`) && c.auth === 'glp-scale-token')).toBe(true);
  });

  it('remote:true deletes a matched merged MR and refuses a mismatched head sha', async () => {
    const r = repo('git@gitlab.scale.sc:session-v2/team/sw6.git');
    secrets('GITLAB_HOST_SCALE=gitlab.scale.sc\nGITLAB_TOKEN_SCALE=glp-scale-token\n');
    const calls = stubFetch((method, url) => {
      if (method === 'GET' && url === GL_SH_API) return { json: { default_branch: 'main' } };
      if (method === 'GET' && url.startsWith(`${GL_SH_API}/repository/branches?`)) {
        return {
          json: [
            { name: 'main', commit: { id: r.main }, protected: true, default: true },
            { name: 'feat/squashed', commit: { id: r.squashed }, protected: false },
            { name: 'feat/open', commit: { id: r.open }, protected: false },
          ],
        };
      }
      if (method === 'GET' && url.startsWith(`${GL_SH_API}/merge_requests?state=merged`)) {
        return {
          json: [
            { iid: 71, state: 'merged', source_branch: 'feat/squashed', sha: r.squashed, source_project_id: 7, target_project_id: 7 },
            { iid: 72, state: 'merged', source_branch: 'feat/open', sha: 'f'.repeat(40), source_project_id: 7, target_project_id: 7 },
          ],
        };
      }
      if (method === 'GET' && url.startsWith(`${GL_SH_API}/merge_requests?state=opened`)) return { json: [] };
      if (method === 'DELETE' && url.startsWith(`${GL_SH_API}/repository/branches/`)) return { status: 204 };
      return undefined;
    });
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/squashed', remote: true, remote_name: 'local' }, ctx(r.work))).toBe(
      '✓ deleted feat/squashed locally (merged as !71) and on gitlab (merged as !71)'
    );
    sh(r.work, 'branch', '-D', 'feat/open');
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/open', remote: true, remote_name: 'local' }, ctx(r.work))).toBe(
      `✗ git_branch delete: feat/open on gitlab is not merged (no merged PR/MR with head ${r.open.slice(0, 7)}, not in main)`
    );
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual([
      `${GL_SH_API}/repository/branches/feat%2Fsquashed`,
    ]);
  });
});

describe('GitLab rebase-merge cleanup fallback (#164)', () => {
  it('deletes a rebase-merged branch locally when source branch and changed contents match', async () => {
    const r = repo('git@gitlab.example.test:grp/proj.git');
    secrets(`GITLAB_HOST_T=${GL}\nGITLAB_TOKEN_T=gl-token\n`);
    sh(r.work, 'switch', '-q', '-c', 'feat/rebase', 'main');
    writeFileSync(join(r.work, 'same.txt'), 'same content\n');
    sh(r.work, 'add', 'same.txt');
    sh(r.work, 'commit', '-q', '-m', 'feature');
    const tip = sh(r.work, 'rev-parse', 'feat/rebase');
    sh(r.work, 'switch', '-q', 'main');
    writeFileSync(join(r.work, 'same.txt'), 'same content\n');
    sh(r.work, 'add', 'same.txt');
    sh(r.work, 'commit', '-q', '-m', 'rebased on main');
    sh(r.work, 'push', '-q', 'local', 'main');
    sh(r.work, 'fetch', '-q', 'local');
    const mainTip = sh(r.work, 'rev-parse', 'main');
    expect(tip).not.toBe(mainTip);
    const calls = stubFetch((method, url) => {
      if (method === 'GET' && url === GL_API) return { json: { default_branch: 'main' } };
      if (method === 'GET' && url.startsWith(`${GL_API}/merge_requests?state=merged`)) {
        return {
          json: [
            { iid: 31, state: 'merged', source_branch: 'feat/rebase', sha: 'a'.repeat(40), source_project_id: 7, target_project_id: 7 },
          ],
        };
      }
      return undefined;
    });
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/rebase', remote_name: 'local' }, ctx(r.work))).toBe(
      '✓ deleted feat/rebase locally (merged as !31)'
    );
    expect(sh(r.work, 'branch', '--list', 'feat/rebase')).toBe('');
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);
  });

  it('keeps a same-named branch when content differs, files are unchanged or source_branch is missing', async () => {
    const r = repo('git@gitlab.example.test:grp/proj.git');
    secrets(`GITLAB_HOST_T=${GL}\nGITLAB_TOKEN_T=gl-token\n`);
    sh(r.work, 'switch', '-q', '-c', 'feat/mismatch', 'main');
    writeFileSync(join(r.work, 'm.txt'), 'branch version\n');
    sh(r.work, 'add', 'm.txt');
    sh(r.work, 'commit', '-q', '-m', 'branch change');
    const mismatch = sh(r.work, 'rev-parse', 'feat/mismatch');
    sh(r.work, 'switch', '-q', 'main');
    writeFileSync(join(r.work, 'm.txt'), 'main version\n');
    sh(r.work, 'add', 'm.txt');
    sh(r.work, 'commit', '-q', '-m', 'rebased change');
    sh(r.work, 'switch', '-q', '-c', 'feat/empty', 'main');
    sh(r.work, 'commit', '-q', '--allow-empty', '-m', 'empty');
    const emptyTip = sh(r.work, 'rev-parse', 'feat/empty');
    sh(r.work, 'switch', '-q', '-c', 'feat/nosource', 'main');
    writeFileSync(join(r.work, 'n.txt'), 'n\n');
    sh(r.work, 'add', 'n.txt');
    sh(r.work, 'commit', '-q', '-m', 'n');
    const nosource = sh(r.work, 'rev-parse', 'feat/nosource');
    sh(r.work, 'switch', '-q', 'main');
    writeFileSync(join(r.work, 'n.txt'), 'n\n');
    sh(r.work, 'add', 'n.txt');
    sh(r.work, 'commit', '-q', '-m', 'same n on main');
    sh(r.work, 'push', '-q', 'local', 'main');
    sh(r.work, 'fetch', '-q', 'local');
    const calls = stubFetch((method, url) => {
      if (method === 'GET' && url === GL_API) return { json: { default_branch: 'main' } };
      if (method === 'GET' && url.startsWith(`${GL_API}/merge_requests?state=merged`)) {
        return {
          json: [
            { iid: 32, state: 'merged', source_branch: 'feat/mismatch', sha: 'b'.repeat(40), source_project_id: 7, target_project_id: 7 },
            { iid: 33, state: 'merged', source_branch: 'feat/empty', sha: 'c'.repeat(40), source_project_id: 7, target_project_id: 7 },
            { iid: 34, state: 'merged', sha: 'd'.repeat(40), source_project_id: 7, target_project_id: 7 },
          ],
        };
      }
      return undefined;
    });
    const refused = async (name: string, tip: string) => {
      expect(await gitBranchTool.execute({ action: 'delete', name, remote_name: 'local' }, ctx(r.work))).toBe(
        `✗ git_branch delete: ${name} is not merged and no merged PR/MR has its head ${tip.slice(0, 7)} — nothing deleted`
      );
      expect(sh(r.work, 'rev-parse', `refs/heads/${name}`)).toBe(tip);
    };
    await refused('feat/mismatch', mismatch);
    await refused('feat/empty', emptyTip);
    await refused('feat/nosource', nosource);
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);
  });

  it('remote:true verifies content before deleting on the forge and refuses mismatch without DELETE', async () => {
    const r = repo('git@gitlab.example.test:grp/proj.git');
    secrets(`GITLAB_HOST_T=${GL}\nGITLAB_TOKEN_T=gl-token\n`);
    sh(r.work, 'switch', '-q', '-c', 'feat/remote-rebase', 'main');
    writeFileSync(join(r.work, 'same.txt'), 'same content\n');
    sh(r.work, 'add', 'same.txt');
    sh(r.work, 'commit', '-q', '-m', 'feature');
    const tip = sh(r.work, 'rev-parse', 'feat/remote-rebase');
    sh(r.work, 'switch', '-q', 'main');
    writeFileSync(join(r.work, 'same.txt'), 'same content\n');
    sh(r.work, 'add', 'same.txt');
    sh(r.work, 'commit', '-q', '-m', 'rebased');
    sh(r.work, 'switch', '-q', '-c', 'feat/remote-mismatch', 'main');
    writeFileSync(join(r.work, 'x.txt'), 'branch\n');
    sh(r.work, 'add', 'x.txt');
    sh(r.work, 'commit', '-q', '-m', 'mismatch branch');
    const mismatch = sh(r.work, 'rev-parse', 'feat/remote-mismatch');
    sh(r.work, 'switch', '-q', 'main');
    writeFileSync(join(r.work, 'x.txt'), 'main\n');
    sh(r.work, 'add', 'x.txt');
    sh(r.work, 'commit', '-q', '-m', 'mismatch main');
    const mainTip = sh(r.work, 'rev-parse', 'main');
    sh(r.work, 'push', '-q', 'local', 'main', 'feat/remote-rebase');
    sh(r.work, 'fetch', '-q', 'local');
    sh(r.work, 'branch', '-D', 'feat/remote-mismatch');
    const calls = stubFetch((method, url) => {
      if (method === 'GET' && url === GL_API) return { json: { default_branch: 'main' } };
      if (method === 'GET' && url.startsWith(`${GL_API}/repository/branches?`)) {
        return {
          json: [
            { name: 'main', commit: { id: mainTip }, protected: true, default: true },
            { name: 'feat/remote-rebase', commit: { id: tip }, protected: false },
            { name: 'feat/remote-mismatch', commit: { id: mismatch }, protected: false },
          ],
        };
      }
      if (method === 'GET' && url.startsWith(`${GL_API}/merge_requests?state=merged`)) {
        return {
          json: [
            { iid: 41, state: 'merged', source_branch: 'feat/remote-rebase', sha: '3'.repeat(40), source_project_id: 7, target_project_id: 7 },
            { iid: 42, state: 'merged', source_branch: 'feat/remote-mismatch', sha: '4'.repeat(40), source_project_id: 7, target_project_id: 7 },
          ],
        };
      }
      if (method === 'GET' && url.startsWith(`${GL_API}/merge_requests?state=opened`)) return { json: [] };
      if (method === 'DELETE' && url.startsWith(`${GL_API}/repository/branches/`)) return { status: 204 };
      return undefined;
    });
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/remote-rebase', remote: true, remote_name: 'local' }, ctx(r.work))).toBe(
      '✓ deleted feat/remote-rebase locally (merged as !41) and on gitlab (merged as !41)'
    );
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/remote-mismatch', remote: true, remote_name: 'local' }, ctx(r.work))).toBe(
      `✗ git_branch delete: feat/remote-mismatch on gitlab is not merged (no merged PR/MR with head ${mismatch.slice(0, 7)}, not in main)`
    );
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual([
      `${GL_API}/repository/branches/feat%2Fremote-rebase`,
    ]);
  });

  it('remote:true refuses a stale listed sha when the remote branch tip has advanced', async () => {
    const r = repo('git@gitlab.example.test:grp/proj.git');
    secrets(`GITLAB_HOST_T=${GL}\nGITLAB_TOKEN_T=gl-token\n`);
    sh(r.work, 'switch', '-q', '-c', 'feat/stale', 'main');
    writeFileSync(join(r.work, 'same.txt'), 'same content\n');
    sh(r.work, 'add', 'same.txt');
    sh(r.work, 'commit', '-q', '-m', 'merged content');
    const old = sh(r.work, 'rev-parse', 'feat/stale');
    sh(r.work, 'push', '-q', 'local', 'feat/stale');
    writeFileSync(join(r.work, 'extra.txt'), 'unmerged advance\n');
    sh(r.work, 'add', 'extra.txt');
    sh(r.work, 'commit', '-q', '-m', 'unmerged advance');
    const advanced = sh(r.work, 'rev-parse', 'feat/stale');
    sh(r.work, 'push', '-q', 'local', 'feat/stale');
    sh(r.work, 'switch', '-q', 'main');
    writeFileSync(join(r.work, 'same.txt'), 'same content\n');
    sh(r.work, 'add', 'same.txt');
    sh(r.work, 'commit', '-q', '-m', 'rebased on main');
    const mainTip = sh(r.work, 'rev-parse', 'main');
    sh(r.work, 'push', '-q', 'local', 'main');
    sh(r.work, 'fetch', '-q', 'local');
    sh(r.work, 'branch', '-D', 'feat/stale');
    const calls = stubFetch((method, url) => {
      if (method === 'GET' && url === GL_API) return { json: { default_branch: 'main' } };
      if (method === 'GET' && url.startsWith(`${GL_API}/repository/branches?`)) {
        // Stale listing: reports the old sha while the remote branch has moved to `advanced`.
        return {
          json: [
            { name: 'main', commit: { id: mainTip }, protected: true, default: true },
            { name: 'feat/stale', commit: { id: old }, protected: false },
          ],
        };
      }
      if (method === 'GET' && url.startsWith(`${GL_API}/merge_requests?state=merged`)) {
        return {
          json: [
            { iid: 43, state: 'merged', source_branch: 'feat/stale', sha: '6'.repeat(40), source_project_id: 7, target_project_id: 7 },
          ],
        };
      }
      if (method === 'GET' && url.startsWith(`${GL_API}/merge_requests?state=opened`)) return { json: [] };
      if (method === 'DELETE' && url.startsWith(`${GL_API}/repository/branches/`)) return { status: 204 };
      return undefined;
    });
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/stale', remote: true, remote_name: 'local' }, ctx(r.work))).toBe(
      `✗ git_branch delete: feat/stale on gitlab is not merged (no merged PR/MR with head ${old.slice(0, 7)}, not in main)`
    );
    expect(sh(r.work, 'rev-parse', 'refs/remotes/local/feat/stale')).toBe(advanced);
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);
  });

  it('local fallback refuses a remote that is another repository than origin', async () => {
    const r = repo('git@gitlab.example.test:grp/proj.git');
    secrets(`GITLAB_HOST_T=${GL}\nGITLAB_TOKEN_T=gl-token\n`);
    const other = join(dirname(r.work), 'other.git');
    sh(r.work, 'init', '-q', '--bare', '-b', 'main', other);
    sh(r.work, 'switch', '-q', '-c', 'feat/rebase', 'main');
    writeFileSync(join(r.work, 'same.txt'), 'same content\n');
    sh(r.work, 'add', 'same.txt');
    sh(r.work, 'commit', '-q', '-m', 'feature');
    const tip = sh(r.work, 'rev-parse', 'feat/rebase');
    sh(r.work, 'switch', '-q', 'main');
    writeFileSync(join(r.work, 'same.txt'), 'same content\n');
    sh(r.work, 'add', 'same.txt');
    sh(r.work, 'commit', '-q', '-m', 'rebased on main');
    sh(r.work, 'remote', 'add', 'other', other);
    sh(r.work, 'push', '-q', 'other', 'main');
    sh(r.work, 'fetch', '-q', 'other');
    stubFetch((method, url) => {
      if (method === 'GET' && url === GL_API) return { json: { default_branch: 'main' } };
      if (method === 'GET' && url.startsWith(`${GL_API}/merge_requests?state=merged`)) {
        return {
          json: [
            { iid: 44, state: 'merged', source_branch: 'feat/rebase', sha: '7'.repeat(40), source_project_id: 7, target_project_id: 7 },
          ],
        };
      }
      return undefined;
    });
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/rebase', remote_name: 'other' }, ctx(r.work))).toBe(
      `✗ git_branch delete: feat/rebase is not merged and no merged PR/MR has its head ${tip.slice(0, 7)} — nothing deleted`
    );
    expect(sh(r.work, 'rev-parse', 'refs/heads/feat/rebase')).toBe(tip);
  });

  it('git_post_merge_cleanup fast-forwards main and removes the verified branch, keeping mismatch', async () => {
    const r = repo('git@gitlab.example.test:grp/proj.git');
    secrets(`GITLAB_HOST_T=${GL}\nGITLAB_TOKEN_T=gl-token\n`);
    const oldMain = sh(r.work, 'rev-parse', 'main');
    sh(r.work, 'switch', '-q', '-c', 'feat/rebase', 'main');
    writeFileSync(join(r.work, 'same.txt'), 'same content\n');
    sh(r.work, 'add', 'same.txt');
    sh(r.work, 'commit', '-q', '-m', 'branch change');
    const rebaseTip = sh(r.work, 'rev-parse', 'feat/rebase');
    sh(r.work, 'switch', '-q', '-c', 'feat/mismatch', 'main');
    writeFileSync(join(r.work, 'm.txt'), 'branch version\n');
    sh(r.work, 'add', 'm.txt');
    sh(r.work, 'commit', '-q', '-m', 'branch mismatch');
    const mismatchTip = sh(r.work, 'rev-parse', 'feat/mismatch');
    sh(r.work, 'switch', '-q', 'main');
    writeFileSync(join(r.work, 'same.txt'), 'same content\n');
    writeFileSync(join(r.work, 'm.txt'), 'main version\n');
    sh(r.work, 'add', 'same.txt', 'm.txt');
    sh(r.work, 'commit', '-q', '-m', 'rebased merge');
    const rebasedMain = sh(r.work, 'rev-parse', 'main');
    sh(r.work, 'push', '-q', 'local', 'main');
    sh(r.work, 'reset', '-q', '--hard', oldMain);
    expect(rebaseTip).not.toBe(rebasedMain);
    const calls = stubFetch((method, url) => {
      if (method === 'GET' && url === GL_API) return { json: { default_branch: 'main' } };
      if (method === 'GET' && url.startsWith(`${GL_API}/merge_requests?state=merged`)) {
        return {
          json: [
            { iid: 51, state: 'merged', source_branch: 'feat/rebase', sha: '1'.repeat(40), source_project_id: 7, target_project_id: 7 },
            { iid: 52, state: 'merged', source_branch: 'feat/mismatch', sha: '2'.repeat(40), source_project_id: 7, target_project_id: 7 },
          ],
        };
      }
      return undefined;
    });
    const mismatchOut = await gitPostMergeCleanupTool.execute({ branch: 'feat/mismatch', remote_name: 'local' }, ctx(r.work));
    expect(mismatchOut).toBe(
      `✗ git_post_merge_cleanup feat/mismatch: on main ${oldMain.slice(0, 7)} → ${rebasedMain.slice(0, 7)} (1 commit(s)); branch kept: feat/mismatch is not merged and no merged PR/MR has its head ${mismatchTip.slice(0, 7)} — nothing deleted`
    );
    expect(sh(r.work, 'rev-parse', 'feat/mismatch')).toBe(mismatchTip);
    const okOut = await gitPostMergeCleanupTool.execute({ branch: 'feat/rebase', remote_name: 'local' }, ctx(r.work));
    expect(okOut).toBe(
      `✓ cleanup feat/rebase: on main at ${rebasedMain.slice(0, 7)}; deleted feat/rebase locally (merged as !51); fetched local: no changes`
    );
    expect(sh(r.work, 'branch', '--list', 'feat/rebase')).toBe('');
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);
  });

  it('does not interpret a tracked path starting with ":" as a pathspec magic expression', async () => {
    const r = repo('git@gitlab.example.test:grp/proj.git');
    secrets(`GITLAB_HOST_T=${GL}\nGITLAB_TOKEN_T=gl-token\n`);
    const magic = ':(top)evil.txt';
    sh(r.work, 'switch', '-q', '-c', 'feat/magic', 'main');
    writeFileSync(join(r.work, magic), 'branch version\n');
    sh(r.work, '--literal-pathspecs', 'add', '--', magic);
    sh(r.work, 'commit', '-q', '-m', 'branch magic path');
    const tip = sh(r.work, 'rev-parse', 'feat/magic');
    sh(r.work, 'switch', '-q', 'main');
    writeFileSync(join(r.work, magic), 'main version\n');
    sh(r.work, '--literal-pathspecs', 'add', '--', magic);
    sh(r.work, 'commit', '-q', '-m', 'main magic path');
    sh(r.work, 'push', '-q', 'local', 'main');
    sh(r.work, 'fetch', '-q', 'local');
    stubFetch((method, url) => {
      if (method === 'GET' && url === GL_API) return { json: { default_branch: 'main' } };
      if (method === 'GET' && url.startsWith(`${GL_API}/merge_requests?state=merged`)) {
        return {
          json: [
            { iid: 35, state: 'merged', source_branch: 'feat/magic', sha: '5'.repeat(40), source_project_id: 7, target_project_id: 7 },
          ],
        };
      }
      return undefined;
    });
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/magic', remote_name: 'local' }, ctx(r.work))).toBe(
      `✗ git_branch delete: feat/magic is not merged and no merged PR/MR has its head ${tip.slice(0, 7)} — nothing deleted`
    );
    expect(sh(r.work, 'rev-parse', 'feat/magic')).toBe(tip);
  });

  it('prefers a Forgejo head label over the rewritten head.ref for the source-branch match', async () => {
    const r = repo(`${FJ}/acme/widgets.git`);
    secrets(`FORGEJO_HOST_T=${FJ}\nFORGEJO_TOKEN_T=fj-token\n`);
    sh(r.work, 'switch', '-q', '-c', 'feat/rebase', 'main');
    writeFileSync(join(r.work, 'same.txt'), 'same content\n');
    sh(r.work, 'add', 'same.txt');
    sh(r.work, 'commit', '-q', '-m', 'branch change');
    const tip = sh(r.work, 'rev-parse', 'feat/rebase');
    sh(r.work, 'switch', '-q', 'main');
    writeFileSync(join(r.work, 'same.txt'), 'same content\n');
    sh(r.work, 'add', 'same.txt');
    sh(r.work, 'commit', '-q', '-m', 'rebased on main');
    sh(r.work, 'push', '-q', 'local', 'main');
    sh(r.work, 'fetch', '-q', 'local');
    stubFetch((method, url) => {
      if (method === 'GET' && url === FJ_API) return { json: { default_branch: 'main' } };
      if (method === 'GET' && url.startsWith(`${FJ_API}/pulls?state=closed`)) {
        return {
          json: url.includes('page=1')
            ? [
                {
                  number: 91,
                  merged: true,
                  head: { ref: 'refs/pull/91/head', label: 'feat/rebase', sha: '9'.repeat(40), repo: { full_name: 'acme/widgets' } },
                  base: { repo: { full_name: 'acme/widgets' } },
                },
              ]
            : [],
        };
      }
      return undefined;
    });
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/rebase', remote_name: 'local' }, ctx(r.work))).toBe(
      '✓ deleted feat/rebase locally (merged as #91)'
    );
    expect(sh(r.work, 'rev-parse', tip)).toBe(tip);
    expect(sh(r.work, 'branch', '--list', 'feat/rebase')).toBe('');
  });
});

describe('git_branch remote delete fails closed', () => {
  it('refreshes the default branch before the containment check (a rewound default never vouches)', async () => {
    const r = repo(`${FJ}/acme/widgets.git`);
    secrets(`FORGEJO_HOST_T=${FJ}\nFORGEJO_TOKEN_T=fj-token\n`);
    const calls = stubFetch(forgejoRoutes(r));
    sh(r.work, 'branch', '-D', 'feat/open');
    // A stale local/main that contains feat/open; the remote's main does not.
    sh(r.work, 'update-ref', 'refs/remotes/local/main', r.open);
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/open', remote: true, remote_name: 'local' }, ctx(r.work))).toBe(
      `✗ git_branch delete: feat/open on forgejo is not merged (no merged PR/MR with head ${r.open.slice(0, 7)}, not in main)`
    );
    expect(sh(r.work, 'rev-parse', 'refs/remotes/local/main')).toBe(r.main);
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('a branch missing from a truncated listing is not reported as gone', async () => {
    const r = repo(`${FJ}/acme/widgets.git`);
    secrets(`FORGEJO_HOST_T=${FJ}\nFORGEJO_TOKEN_T=fj-token\n`);
    // Every page full (10 × 50, the Forgejo cap): the listing hit the cap.
    const page = Array.from({ length: 50 }, (_, i) => ({ name: `x/${i}`, commit: { id: r.main }, protected: false }));
    stubFetch(forgejoRoutes(r, (m, u) => (m === 'GET' && u.startsWith(`${FJ_API}/branches?`) ? { json: page } : undefined)));
    sh(r.work, 'branch', '-D', 'feat/open');
    expect(await gitBranchTool.execute({ action: 'delete', name: 'feat/open', remote: true, remote_name: 'local' }, ctx(r.work))).toBe(
      '✗ git_branch delete: feat/open not in the first 500 branches on forgejo (list truncated) — cannot tell whether it exists'
    );
    expect(sh(r.work, 'rev-parse', 'refs/remotes/local/feat/open')).toBe(r.open);
  });
});

describe('selectCleanup', () => {
  it('never selects the default or a protected branch; needs an exact head sha match or containment', () => {
    const sel = selectCleanup(
      [
        { name: 'main', sha: 'm', protected: false },
        { name: 'p', sha: 'a', protected: true },
        { name: 'merged', sha: 'b', protected: false },
        { name: 'moved-on', sha: 'c', protected: false },
        { name: 'in-main', sha: 'd', protected: false },
      ],
      'main',
      new Map([
        ['b', [{ number: 1, sha: 'b' }]],
        ['old', [{ number: 2, sha: 'old' }]],
        ['a', [{ number: 3, sha: 'a' }]],
      ]),
      (sha) => sha === 'd' || sha === 'm',
      (n) => `#${n}`
    );
    expect(sel).toEqual({
      candidates: [
        { name: 'in-main', sha: 'd', reason: 'contained in main' },
        { name: 'merged', sha: 'b', reason: 'merged #1' },
      ],
      kept: 1,
      protectedCount: 1,
      openCount: 0,
    });
  });

  it('keeps open PR/MR heads and asks the ancestry check only for undecided branches', () => {
    const branches = [
      { name: 'main', sha: 'm', protected: false },
      { name: 'p', sha: 'a', protected: true },
      { name: 'merged', sha: 'b', protected: false },
      { name: 'review', sha: 'd', protected: false },
      { name: 'other', sha: 'e', protected: false },
    ];
    const heads = new Map([['b', [{ number: 1, sha: 'b' }]]]);
    const open = new Set(['review']);
    expect(needsAncestryCheck(branches, 'main', heads, open).map((b) => b.name)).toEqual(['other']);
    const sel = selectCleanup(branches, 'main', heads, () => true, (n) => `#${n}`, open);
    expect(sel.candidates.map((c) => c.name)).toEqual(['merged', 'other']);
    expect(sel.openCount).toBe(1);
  });
});
