// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// Remote branch deletion and forge_branch_cleanup (#124) on Forgejo and GitLab:
// recorded API answers (fetch stub), real local commits for the sha and
// "contained" checks. GitHub is covered in forge-branches-github.test.ts.

import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { needsAncestryCheck, selectCleanup } from '../src/tools/forge-branch-cleanup';
import { forgeBranchCleanupTool } from '../src/tools/forge-branch-cleanup';
import { gitBranchTool } from '../src/tools/git-branch';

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
                    { number: 7, merged: true, head: { ref: 'feat/squashed', sha: r.squashed, repo: { full_name: 'acme/widgets' } }, base: { repo: { full_name: 'acme/widgets' } } },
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
                { iid: 12, source_branch: 'feat/squashed', sha: r.squashed, source_project_id: 1, target_project_id: 1 },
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
  it('never selects the default or a protected branch; needs an exact head match or containment', () => {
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
        ['merged', [{ number: 1, sha: 'b' }]],
        ['moved-on', [{ number: 2, sha: 'old' }]],
        ['p', [{ number: 3, sha: 'a' }]],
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
    const heads = new Map([['merged', [{ number: 1, sha: 'b' }]]]);
    const open = new Set(['review']);
    expect(needsAncestryCheck(branches, 'main', heads, open).map((b) => b.name)).toEqual(['other']);
    const sel = selectCleanup(branches, 'main', heads, () => true, (n) => `#${n}`, open);
    expect(sel.candidates.map((c) => c.name)).toEqual(['merged', 'other']);
    expect(sel.openCount).toBe(1);
  });
});
