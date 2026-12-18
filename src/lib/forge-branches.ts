// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * Remote branches through the forge API (#124), the same on GitHub, GitLab and
 * Forgejo: default branch, branch list with protection, merged PR/MR heads and
 * branch deletion. GitHub goes through `gh`; Forgejo and GitLab through
 * `forgejoApi` / `gitlabApi` (host-bound token, redirects not followed, #15).
 */

import type { Backend } from './forge-resolver';
import { forgejoApi, forgejoApiAll, getForgejoConfig } from './forgejo-utils';
import { runGh } from './gh-utils';
import { getGitLabConfig, gitlabApi } from './gitlab-utils';

export interface RemoteBranch {
  name: string;
  sha: string;
  protected: boolean;
}

export interface MergedHead {
  /** PR/MR number (GitLab: iid). */
  number: number;
  /** Head commit the PR/MR was merged with (the source branch tip). */
  sha: string;
  /** Source branch name, where the forge exposes it (missing/rewritten on some backends). */
  sourceBranch?: string;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

export interface ForgeBranchApi {
  backend: Backend;
  repo: string;
  /** `!N` on GitLab, `#N` elsewhere. */
  prRef(n: number): string;
  /** `timeoutMs` bounds the call, `signal` aborts it (default: the API's own behaviour). */
  defaultBranch(timeoutMs?: number, signal?: AbortSignal): Promise<Result<string>>;
  listBranches(): Promise<Result<{ branches: RemoteBranch[]; truncated: boolean }>>;
  /**
   * Head commit sha → merged PRs/MRs from the same repository with exactly that
   * head. Keyed by the commit, never by the source branch name: Forgejo rewrites
   * `head.ref` to `refs/pull/<n>/head` once the branch was deleted, and GitLab
   * keeps MRs after the source branch is gone.
   */
  mergedHeads(): Promise<Result<{ heads: Map<string, MergedHead[]>; truncated: boolean }>>;
  /**
   * Branch names an open PR/MR still uses as its head. Fails closed: only a PR/MR known to
   * come from a fork is left out. Deleting such a branch would close its PR/MR.
   */
  openHeads(): Promise<Result<{ names: Set<string>; truncated: boolean }>>;
  deleteBranch(name: string): Promise<Result<true>>;
}

const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const fail = <T>(error: string): Result<T> => ({ ok: false, error });
const msg = (err: unknown) => (err instanceof Error ? err.message : String(err));

function addHead(map: Map<string, MergedHead[]>, sha: unknown, number: unknown, sourceBranch?: unknown): void {
  if (typeof sha !== 'string' || sha === '') return;
  const n = Number(number);
  if (!Number.isFinite(n) || n <= 0) return;
  const head: MergedHead = { number: n, sha };
  if (typeof sourceBranch === 'string' && sourceBranch !== '') head.sourceBranch = sourceBranch;
  const list = map.get(sha) ?? [];
  list.push(head);
  map.set(sha, list);
}

/** `feat/x y` → `feat/x%20y`: each path segment encoded, slashes kept (GitHub/Forgejo routes). */
const segments = (name: string) => name.split('/').map(encodeURIComponent).join('/');

const GH_PR_LIMIT = 1000;

function githubApi(repo: string, cwd: string): ForgeBranchApi {
  return {
    backend: 'github',
    repo,
    prRef: (n) => `#${n}`,
    async defaultBranch(timeoutMs, signal) {
      try {
        const name = (await runGh(['api', `repos/${repo}`, '--jq', '.default_branch'], cwd, timeoutMs, signal)).trim();
        return name ? ok(name) : fail('GitHub returned no default branch');
      } catch (err) {
        return fail(msg(err));
      }
    },
    async listBranches() {
      try {
        const out = await runGh(
          ['api', '--paginate', `repos/${repo}/branches?per_page=100`, '--jq', '.[] | "\\(.name)\\t\\(.commit.sha)\\t\\(.protected)"'],
          cwd
        );
        const branches = out
          .split('\n')
          .filter((l) => l.trim() !== '')
          .map((l) => {
            const [name = '', sha = '', prot = ''] = l.split('\t');
            return { name, sha, protected: prot === 'true' };
          });
        return ok({ branches, truncated: false });
      } catch (err) {
        return fail(msg(err));
      }
    },
    async mergedHeads() {
      try {
        const raw = await runGh(
          ['pr', 'list', '--repo', repo, '--state', 'merged', '--limit', String(GH_PR_LIMIT), '--json', 'number,headRefName,headRefOid,isCrossRepository'],
          cwd
        );
        const prs = JSON.parse(raw);
        if (!Array.isArray(prs)) return fail('gh pr list returned no list');
        const heads = new Map<string, MergedHead[]>();
        for (const pr of prs) {
          // Only PRs known to come from this repository; unknown counts as a fork.
          if (pr?.isCrossRepository !== false) continue;
          addHead(heads, pr?.headRefOid, pr?.number, pr?.headRefName);
        }
        return ok({ heads, truncated: prs.length >= GH_PR_LIMIT });
      } catch (err) {
        return fail(msg(err));
      }
    },
    async openHeads() {
      try {
        const raw = await runGh(
          ['pr', 'list', '--repo', repo, '--state', 'open', '--limit', String(GH_PR_LIMIT), '--json', 'headRefName,isCrossRepository'],
          cwd
        );
        const prs = JSON.parse(raw);
        if (!Array.isArray(prs)) return fail('gh pr list returned no list');
        const names = new Set<string>();
        for (const pr of prs) {
          if (pr?.isCrossRepository === true) continue;
          if (typeof pr?.headRefName === 'string') names.add(pr.headRefName);
        }
        return ok({ names, truncated: prs.length >= GH_PR_LIMIT });
      } catch (err) {
        return fail(msg(err));
      }
    },
    async deleteBranch(name) {
      try {
        await runGh(['api', '--method', 'DELETE', `repos/${repo}/git/refs/heads/${segments(name)}`, '--silent'], cwd);
        return ok(true as const);
      } catch (err) {
        return fail(msg(err));
      }
    },
  };
}

/** Same repository check for a Forgejo PR; unknown/missing counts as a fork. */
function sameForgejoRepo(pr: any): boolean {
  const headName = pr?.head?.repo?.full_name;
  const baseName = pr?.base?.repo?.full_name;
  if (typeof headName === 'string' && headName !== '' && typeof baseName === 'string' && baseName !== '' && headName === baseName) {
    return true;
  }
  const headId = pr?.head?.repo_id;
  const baseId = pr?.base?.repo_id;
  if (typeof headId === 'number' && headId > 0 && typeof baseId === 'number' && baseId > 0) return headId === baseId;
  return false;
}

const FORGEJO_PAGES = 10;
const FORGEJO_PAGE_SIZE = 50;

function forgejoBranchApi(repo: string, cwd: string): Result<ForgeBranchApi> {
  const cfg = getForgejoConfig(cwd);
  if (!cfg.ok) return fail(cfg.message);
  const config = cfg.config;
  return ok({
    backend: 'forgejo',
    repo,
    prRef: (n) => `#${n}`,
    async defaultBranch(timeoutMs, signal) {
      const r = await forgejoApi(`/repos/${repo}`, config, { timeoutMs, signal });
      if (!r.ok) return fail(r.error ?? `HTTP ${r.status}`);
      const name = (r.data as any)?.default_branch;
      return typeof name === 'string' && name ? ok(name) : fail('Forgejo returned no default branch');
    },
    async listBranches() {
      const r = await forgejoApiAll(`/repos/${repo}/branches`, config, FORGEJO_PAGES);
      if (!r.ok) return fail(r.error ?? `HTTP ${r.status}`);
      const list: any[] = Array.isArray(r.data) ? r.data : [];
      return ok({
        branches: list.map((b) => ({ name: String(b?.name ?? ''), sha: String(b?.commit?.id ?? ''), protected: b?.protected === true })),
        truncated: list.length >= FORGEJO_PAGES * FORGEJO_PAGE_SIZE,
      });
    },
    async mergedHeads() {
      const r = await forgejoApiAll(`/repos/${repo}/pulls?state=closed&sort=recentupdate`, config, FORGEJO_PAGES);
      if (!r.ok) return fail(r.error ?? `HTTP ${r.status}`);
      const list: any[] = Array.isArray(r.data) ? r.data : [];
      const heads = new Map<string, MergedHead[]>();
      for (const pr of list) {
        if (pr?.merged !== true) continue;
        if (!sameForgejoRepo(pr)) continue;
        const sourceBranch =
          typeof pr?.head?.label === 'string' && pr.head.label !== '' ? pr.head.label : pr?.head?.ref;
        addHead(heads, pr?.head?.sha, pr?.number, sourceBranch);
      }
      return ok({ heads, truncated: list.length >= FORGEJO_PAGES * FORGEJO_PAGE_SIZE });
    },
    async openHeads() {
      const r = await forgejoApiAll(`/repos/${repo}/pulls?state=open`, config, FORGEJO_PAGES);
      if (!r.ok) return fail(r.error ?? `HTTP ${r.status}`);
      const list: any[] = Array.isArray(r.data) ? r.data : [];
      const names = new Set<string>();
      for (const pr of list) {
        const headRepo = pr?.head?.repo?.full_name;
        const fork = typeof headRepo === 'string' && headRepo !== '' && headRepo !== pr?.base?.repo?.full_name;
        if (!fork && typeof pr?.head?.ref === 'string') names.add(pr.head.ref);
        if (!fork && typeof pr?.head?.label === 'string' && pr.head.label !== '') names.add(pr.head.label);
      }
      return ok({ names, truncated: list.length >= FORGEJO_PAGES * FORGEJO_PAGE_SIZE });
    },
    async deleteBranch(name) {
      const r = await forgejoApi(`/repos/${repo}/branches/${segments(name)}`, config, { method: 'DELETE' });
      return r.ok ? ok(true as const) : fail(r.error ?? `HTTP ${r.status}`);
    },
  });
}

const GITLAB_PAGES = 10;

function gitlabBranchApi(project: string, cwd: string): Result<ForgeBranchApi> {
  const cfg = getGitLabConfig(cwd);
  if (!cfg.ok) return fail(cfg.message);
  const config = cfg.config;
  // resolveForgeContext yields the url-encoded path; encode once more only if raw.
  const id = project.includes('/') ? encodeURIComponent(project) : project;

  async function pages(path: string): Promise<Result<{ items: any[]; truncated: boolean }>> {
    const items: any[] = [];
    for (let page = 1; page <= GITLAB_PAGES; page++) {
      const r = await gitlabApi(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`, config);
      if (!r.ok) return fail(r.error ?? `HTTP ${r.status}`);
      if (!Array.isArray(r.data)) return fail('GitLab returned no list — check GITLAB_HOST');
      items.push(...r.data);
      if (r.data.length < 100) return ok({ items, truncated: false });
    }
    return ok({ items, truncated: true });
  }

  return ok({
    backend: 'gitlab',
    repo: project,
    prRef: (n) => `!${n}`,
    async defaultBranch(timeoutMs, signal) {
      const r = await gitlabApi(`projects/${id}`, config, { timeoutMs, signal });
      if (!r.ok) return fail(r.error ?? `HTTP ${r.status}`);
      const name = r.data?.default_branch;
      return typeof name === 'string' && name ? ok(name) : fail('GitLab returned no default branch');
    },
    async listBranches() {
      const r = await pages(`projects/${id}/repository/branches`);
      if (!r.ok) return r;
      return ok({
        branches: r.value.items.map((b) => ({
          name: String(b?.name ?? ''),
          sha: String(b?.commit?.id ?? ''),
          protected: b?.protected === true || b?.default === true,
        })),
        truncated: r.value.truncated,
      });
    },
    async mergedHeads() {
      const r = await pages(`projects/${id}/merge_requests?state=merged`);
      if (!r.ok) return r;
      const heads = new Map<string, MergedHead[]>();
      for (const mr of r.value.items) {
        if (mr?.state !== undefined && mr.state !== 'merged') continue;
        // Same project only: both ids known and equal; a missing id counts as a fork.
        const source = mr?.source_project_id;
        if (typeof source !== 'number' || source !== mr?.target_project_id) continue;
        // `sha` is the MR diff head (source branch tip); fall back to diff_refs.head_sha.
        const sha =
          typeof mr?.sha === 'string' && mr.sha !== ''
            ? mr.sha
            : typeof mr?.diff_refs?.head_sha === 'string'
              ? mr.diff_refs.head_sha
              : '';
        addHead(heads, sha, mr?.iid, mr?.source_branch);
      }
      return ok({ heads, truncated: r.value.truncated });
    },
    async openHeads() {
      const r = await pages(`projects/${id}/merge_requests?state=opened`);
      if (!r.ok) return r;
      const names = new Set<string>();
      for (const mr of r.value.items) {
        const source = mr?.source_project_id;
        const fork = typeof source === 'number' && source !== mr?.target_project_id;
        if (!fork && typeof mr?.source_branch === 'string') names.add(mr.source_branch);
      }
      return ok({ names, truncated: r.value.truncated });
    },
    async deleteBranch(name) {
      const r = await gitlabApi(`projects/${id}/repository/branches/${encodeURIComponent(name)}`, config, { method: 'DELETE' });
      return r.ok ? ok(true as const) : fail(r.error ?? `HTTP ${r.status}`);
    },
  });
}

/** Branch API for the resolved forge of the repo at `cwd`. */
export function forgeBranchApi(backend: Backend, repo: string, cwd: string): Result<ForgeBranchApi> {
  if (backend === 'github') return ok(githubApi(repo, cwd));
  if (backend === 'forgejo') return forgejoBranchApi(repo, cwd);
  return gitlabBranchApi(repo, cwd);
}
