// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { forgeBranchApi, type MergedHead, type RemoteBranch } from '../lib/forge-branches';
import { resolveForgeContext, type Backend } from '../lib/forge-resolver';
import { git, sameRepoAsOrigin, short } from '../lib/git-write';
import { logDebugEvent } from '../lib/debug-logger';
import { fetchRemote } from './git-fetch';

export interface CleanupCandidate {
  name: string;
  sha: string;
  /** `merged #12` / `merged !12` / `contained in main` */
  reason: string;
}

/**
 * Pure: which remote branches are safe to delete. Never the default branch, never
 * a protected one; a branch qualifies when a merged PR/MR has exactly its head
 * commit (squash/rebase merges included) or when `contained(sha)` says it is in
 * the default branch. Exported for tests.
 */
export function selectCleanup(
  branches: RemoteBranch[],
  defaultBranch: string,
  heads: Map<string, MergedHead[]>,
  contained: (sha: string) => boolean,
  prRef: (n: number) => string,
  openHeads: Set<string> = new Set()
): { candidates: CleanupCandidate[]; kept: number; protectedCount: number; openCount: number } {
  const candidates: CleanupCandidate[] = [];
  let kept = 0;
  let protectedCount = 0;
  let openCount = 0;
  for (const b of branches) {
    if (b.name === defaultBranch) continue;
    if (b.protected) {
      protectedCount++;
      continue;
    }
    // Deleting the head branch of an open PR/MR closes it, merged-looking or not.
    if (openHeads.has(b.name)) {
      openCount++;
      continue;
    }
    const pr = b.sha ? heads.get(b.sha)?.find((h) => h.sha === b.sha) : undefined;
    if (pr) candidates.push({ name: b.name, sha: b.sha, reason: `merged ${prRef(pr.number)}` });
    else if (b.sha && contained(b.sha)) candidates.push({ name: b.name, sha: b.sha, reason: `contained in ${defaultBranch}` });
    else kept++;
  }
  candidates.sort((a, b) => a.name.localeCompare(b.name));
  return { candidates, kept, protectedCount, openCount };
}

/** Branches whose qualification depends on the ancestry check (the only ones worth a git call). */
export function needsAncestryCheck(
  branches: RemoteBranch[],
  defaultBranch: string,
  heads: Map<string, MergedHead[]>,
  openHeads: Set<string>
): RemoteBranch[] {
  return branches.filter(
    (b) =>
      b.name !== defaultBranch &&
      !b.protected &&
      !openHeads.has(b.name) &&
      b.sha !== '' &&
      !heads.get(b.sha)?.some((h) => h.sha === b.sha)
  );
}

export const forgeBranchCleanupTool = tool({
  description:
    'Find (dry_run, the default) or delete merged remote branches on GitHub, GitLab or Forgejo. A branch qualifies when a merged PR/MR from the same repository has exactly its head commit (squash/rebase merges included) or when its head is contained in the default branch (checked locally after a fetch --prune). Never the default branch, a protected branch or the head branch of an open PR/MR (from this repository; an incomplete open list refuses deletion). remote_name must point to the same repository as origin. Deletion goes through the forge API with the configured host token (GitHub: gh); the matching remote-tracking refs are removed locally. One line per branch. Replaces gh_branch_cleanup.',
  args: {
    dry_run: tool.schema.boolean().optional().describe('List only, delete nothing (default: true)'),
    limit: tool.schema.number().optional().describe('Delete at most this many branches in one run (default: 100)'),
    remote_name: tool.schema.string().optional().describe('Remote that points to the forge (default origin)'),
    repo: tool.schema.string().optional().describe('Repo override (owner/repo; GitLab: group/project)'),
    backend: tool.schema.enum(['github', 'gitlab', 'forgejo']).optional().describe('Force a backend'),
  },
  async execute(args, ctx) {
    const cwd = ctx.directory;
    const dryRun = args.dry_run !== false;
    const limit = Math.max(1, Math.floor((args.limit as number | undefined) ?? 100));
    const remote = (args.remote_name as string | undefined)?.trim() || 'origin';
    if (remote.startsWith('-')) return `✗ forge_branch_cleanup: invalid remote "${remote}"`;
    // The forge is resolved from origin: another remote must be the same repository, or the
    // API would delete on one repo while fetch/prune act on another.
    if (!(await sameRepoAsOrigin(cwd, remote))) {
      return `✗ forge_branch_cleanup: remote ${remote} is not the same repository as origin (the forge is resolved from origin)`;
    }

    const resolved = await resolveForgeContext(cwd, {
      backend: args.backend as Backend | undefined,
      repo: args.repo as string | undefined,
    });
    if (!resolved.ok) return resolved.message;
    const { backend, repo } = resolved.ctx;
    const apiResult = forgeBranchApi(backend, repo!, cwd);
    if (!apiResult.ok) return `✗ forge_branch_cleanup: ${apiResult.error}`;
    const api = apiResult.value;
    logDebugEvent('forge_branch_cleanup.start', { backend, dryRun, limit });

    const notes: string[] = [];
    const fetched = await fetchRemote(cwd, remote);
    if (!fetched.ok) notes.push(`fetch failed (${fetched.error}) — "contained" check skipped`);

    const [def, list, merged, open] = await Promise.all([api.defaultBranch(), api.listBranches(), api.mergedHeads(), api.openHeads()]);
    const kind = backend === 'gitlab' ? 'MRs' : 'PRs';
    if (!def.ok) return `✗ forge_branch_cleanup: default branch: ${def.error}`;
    if (!list.ok) return `✗ forge_branch_cleanup: branches: ${list.error}`;
    if (!merged.ok) return `✗ forge_branch_cleanup: merged ${kind}: ${merged.error}`;
    if (!open.ok) return `✗ forge_branch_cleanup: open ${kind}: ${open.error}`;
    // Fail closed: with an incomplete open list, a branch an unseen open PR/MR uses could be deleted.
    if (open.value.truncated && !dryRun) return `✗ forge_branch_cleanup: open ${kind} list truncated (count cap) — nothing deleted`;
    if (open.value.truncated) notes.push(`open ${kind} list truncated — dry run only`);
    if (list.value.truncated) notes.push('branch list truncated (count cap) — run again after deleting');
    if (merged.value.truncated) notes.push('merged PR/MR list truncated — older merges only qualify via "contained"');

    const defaultSha = list.value.branches.find((b) => b.name === def.value)?.sha ?? '';
    const containedCache = new Map<string, boolean>();
    if (fetched.ok && defaultSha) {
      // Only branches the ancestry check can still qualify: not protected, not used by an
      // open PR/MR, not already matched by a merged head. One git call per distinct head.
      for (const b of needsAncestryCheck(list.value.branches, def.value, merged.value.heads, open.value.names)) {
        if (containedCache.has(b.sha)) continue;
        const r = await git(['merge-base', '--is-ancestor', b.sha, defaultSha], cwd);
        containedCache.set(b.sha, r.ok);
      }
    }
    const sel = selectCleanup(
      list.value.branches,
      def.value,
      merged.value.heads,
      (sha) => containedCache.get(sha) === true,
      (n) => api.prRef(n),
      open.value.names
    );

    const head = `FORGE BRANCH CLEANUP — ${backend} ${decodeURIComponent(repo!)} — ${dryRun ? 'DRY RUN' : 'DELETE'}: ${sel.candidates.length} merged of ${list.value.branches.length} branch(es); ${sel.kept} unmerged, ${sel.openCount} with an open ${kind.slice(0, -1)} and ${sel.protectedCount} protected kept, default ${def.value} kept`;
    const lines = [head, ...notes.map((n) => `  note: ${n}`)];

    if (dryRun) {
      lines.push(...sel.candidates.map((c) => `  ${c.name}  ${short(c.sha)}  ${c.reason}`));
      if (sel.candidates.length > 0) lines.push('  (dry run — nothing deleted; dry_run=false deletes these)');
      return lines.join('\n');
    }

    let deleted = 0;
    for (const c of sel.candidates.slice(0, limit)) {
      const r = await api.deleteBranch(c.name);
      if (r.ok) {
        deleted++;
        await git(['update-ref', '-d', `refs/remotes/${remote}/${c.name}`], cwd);
        lines.push(`  ✓ ${c.name}  ${short(c.sha)}  ${c.reason}`);
      } else {
        lines.push(`  ✗ ${c.name}: ${r.error}`);
      }
    }
    if (sel.candidates.length > limit) lines.push(`  ${sel.candidates.length - limit} more not deleted (limit ${limit})`);
    lines[0] = `${head}; ${deleted} deleted`;
    logDebugEvent('forge_branch_cleanup.done', { deleted });
    return lines.join('\n');
  },
});
