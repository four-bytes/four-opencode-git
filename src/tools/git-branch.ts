// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { forgeBranchApi, type ForgeBranchApi, type MergedHead } from '../lib/forge-branches';
import { resolveForgeContext } from '../lib/forge-resolver';
import {
  currentBranch,
  dirtyReason,
  git,
  gitError,
  localBranchExists,
  protectedLocalNames,
  refExists,
  sameRepoAsOrigin,
  short,
  validBranchName,
} from '../lib/git-write';
import { logDebugEvent } from '../lib/debug-logger';
import { fetchRemote } from './git-fetch';

type Action = 'create' | 'switch' | 'delete';

async function forgeApi(cwd: string): Promise<{ ok: true; api: ForgeBranchApi } | { ok: false; error: string }> {
  const resolved = await resolveForgeContext(cwd);
  if (!resolved.ok) return { ok: false, error: resolved.message };
  const api = forgeBranchApi(resolved.ctx.backend, resolved.ctx.repo!, cwd);
  return api.ok ? { ok: true, api: api.value } : { ok: false, error: api.error };
}

/** A merged PR/MR whose head commit is exactly `sha`, or null. Keyed by sha, never branch name. */
async function mergedPrFor(api: ForgeBranchApi, sha: string): Promise<number | null> {
  if (!sha) return null;
  const merged = await api.mergedHeads();
  if (!merged.ok) return null;
  return merged.value.heads.get(sha)?.find((h) => h.sha === sha)?.number ?? null;
}

/**
 * Rebase-merge fallback (#164): the forge rewrote the head sha, so a same-repo merged
 * PR/MR with exactly the same `sourceBranch` counts only when `tip` is a real commit
 * and the branch's changed files are content-identical to the default branch. Any git
 * failure or difference returns null (branch stays).
 */
async function verifiedSourceFallback(
  api: ForgeBranchApi,
  cwd: string,
  branchName: string,
  tip: string,
  remote: string
): Promise<number | null> {
  if (!tip || tip.startsWith('-')) return null;
  if (!(await sameRepoAsOrigin(cwd, remote))) return null;
  const merged = await api.mergedHeads();
  if (!merged.ok) return null;
  const candidates: MergedHead[] = [];
  for (const list of merged.value.heads.values()) {
    for (const head of list) {
      if (head.sourceBranch === branchName) candidates.push(head);
    }
  }
  if (candidates.length === 0) return null;
  const def = await api.defaultBranch();
  if (!def.ok) return null;
  if (!(await refExists(cwd, tip))) {
    const br = await fetchRemote(cwd, remote, branchName);
    if (!br.ok) return null;
    const fetched = (await git(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${branchName}`], cwd)).stdout;
    if (fetched !== tip) return null;
  }
  const refreshed = await fetchRemote(cwd, remote, def.value);
  if (!refreshed.ok) return null;
  const remoteRef = `refs/remotes/${remote}/${def.value}`;
  const localRef = `refs/heads/${def.value}`;
  const target = (await refExists(cwd, remoteRef))
    ? remoteRef
    : (await refExists(cwd, localRef))
      ? localRef
      : null;
  if (!target) return null;
  const baseRes = await git(['merge-base', tip, target], cwd);
  if (!baseRes.ok) return null;
  const base = baseRes.stdout.trim();
  if (!base) return null;
  const filesRes = await git(['diff', '--name-only', '-z', base, tip], cwd);
  if (!filesRes.ok) return null;
  const files = filesRes.stdout.split('\0').filter((f) => f !== '');
  if (files.length === 0) return null;
  const same = await git(['--literal-pathspecs', 'diff', '--quiet', tip, target, '--', ...files], cwd);
  if (!same.ok) return null;
  return candidates[0]!.number;
}

async function create(cwd: string, name: string, from: string, doSwitch: boolean): Promise<string> {
  if (await localBranchExists(cwd, name)) return `✗ git_branch create: ${name} already exists`;
  if (!(await refExists(cwd, from))) return `✗ git_branch create: ${from} is not a commit`;
  if (doSwitch) {
    const dirty = await dirtyReason(cwd);
    if (dirty) return `✗ git_branch create ${name}: ${dirty} — not switching; commit or stash first`;
  }
  // --no-track: a branch made from origin/main must never push back to main.
  const r = await git(['branch', '--no-track', name, from], cwd);
  if (!r.ok) return `✗ git_branch create ${name}: ${gitError(r)}`;
  const sha = (await git(['rev-parse', name], cwd)).stdout;
  if (doSwitch) {
    const s = await git(['switch', '--quiet', name], cwd);
    if (!s.ok) return `✗ git_branch: created ${name} at ${short(sha)} but switch failed: ${gitError(s)}`;
  }
  return `✓ created ${name} at ${short(sha)} from ${from}${doSwitch ? ', switched to it' : ''}`;
}

async function switchTo(cwd: string, name: string, remote: string): Promise<string> {
  if ((await currentBranch(cwd)) === name) return `✓ already on ${name}`;
  const dirty = await dirtyReason(cwd);
  if (dirty) return `✗ git_branch switch ${name}: ${dirty} — commit or stash first`;
  if (await localBranchExists(cwd, name)) {
    const r = await git(['switch', '--quiet', name], cwd);
    return r.ok ? `✓ switched to ${name}` : `✗ git_branch switch ${name}: ${gitError(r)}`;
  }
  if (await refExists(cwd, `refs/remotes/${remote}/${name}`)) {
    const r = await git(['switch', '--quiet', '-c', name, '--track', `${remote}/${name}`], cwd);
    return r.ok ? `✓ switched to new ${name} tracking ${remote}/${name}` : `✗ git_branch switch ${name}: ${gitError(r)}`;
  }
  return `✗ git_branch switch: no branch ${name} (local or ${remote}/${name}) — fetch or create it first`;
}

async function deleteLocal(
  cwd: string,
  name: string,
  remote: string,
  getApi: () => ReturnType<typeof forgeApi>
): Promise<{ ok: boolean; text: string }> {
  const plain = await git(['branch', '--delete', '--quiet', name], cwd);
  if (plain.ok) return { ok: true, text: 'locally (merged)' };
  // Not merged by ancestry (squash/rebase merge): only when the forge confirms a merged
  // PR/MR whose head commit is exactly this branch's tip — nothing unmerged is ever lost.
  const tip = (await git(['rev-parse', `refs/heads/${name}`], cwd)).stdout;
  const api = await getApi();
  let pr = api.ok ? await mergedPrFor(api.api, tip) : null;
  if (pr === null && api.ok) pr = await verifiedSourceFallback(api.api, cwd, name, tip, remote);
  if (pr === null || !api.ok) {
    return { ok: false, text: `${name} is not merged and no merged PR/MR has its head ${short(tip)} — nothing deleted` };
  }
  const forced = await git(['branch', '--delete', '--force', '--quiet', name], cwd);
  if (!forced.ok) return { ok: false, text: gitError(forced) };
  return { ok: true, text: `locally (merged as ${api.api.prRef(pr)})` };
}

async function deleteRemote(cwd: string, name: string, remote: string, api: ForgeBranchApi): Promise<{ ok: boolean; text: string }> {
  // The forge is resolved from origin; the containment check reads <remote>: same repo only.
  if (!(await sameRepoAsOrigin(cwd, remote))) return { ok: false, text: `remote ${remote} is not the same repository as origin` };
  const def = await api.defaultBranch();
  if (!def.ok) return { ok: false, text: `cannot read the default branch: ${def.error}` };
  if (name === def.value) return { ok: false, text: `${name} is the default branch on ${api.backend}` };
  const list = await api.listBranches();
  if (!list.ok) return { ok: false, text: list.error };
  const branch = list.value.branches.find((b) => b.name === name);
  if (!branch && list.value.truncated) {
    // Absent from a capped listing proves nothing: keep the tracking ref, report nothing done.
    return { ok: false, text: `${name} not in the first ${list.value.branches.length} branches on ${api.backend} (list truncated) — cannot tell whether it exists` };
  }
  if (!branch) {
    await git(['update-ref', '-d', `refs/remotes/${remote}/${name}`], cwd);
    return { ok: true, text: `on ${api.backend} (already gone)` };
  }
  if (branch.protected) return { ok: false, text: `${name} is protected on ${api.backend}` };
  const open = await api.openHeads();
  if (!open.ok) return { ok: false, text: `cannot list open PRs/MRs: ${open.error}` };
  if (open.value.names.has(name)) return { ok: false, text: `${name} is the head of an open PR/MR on ${api.backend} — deleting it would close it` };
  if (open.value.truncated) return { ok: false, text: `open PR/MR list on ${api.backend} is truncated — cannot rule out an open PR/MR on ${name}` };

  const pr = await mergedPrFor(api, branch.sha);
  // The containment check needs the forge's current default tip, not a stale tracking ref
  // (a rewound default branch would otherwise vouch for an unmerged branch).
  const refreshed = pr === null ? await fetchRemote(cwd, remote, def.value) : { ok: true as const };
  if (!refreshed.ok) return { ok: false, text: `cannot refresh ${remote}/${def.value}: ${refreshed.error}` };
  const notMerged = `${name} on ${api.backend} is not merged (no merged PR/MR with head ${short(branch.sha)}, not in ${def.value})`;
  let merged: number | null = pr;
  if (pr === null) {
    // The reported sha must still be the remote tip: fetch the source branch and compare
    // the fetched ref before the fallback (or containment) trusts a stale listing entry.
    const src = await fetchRemote(cwd, remote, name);
    const srcSha = src.ok
      ? (await git(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${name}`], cwd)).stdout
      : '';
    if (!src.ok || srcSha !== branch.sha) return { ok: false, text: notMerged };
    merged = await verifiedSourceFallback(api, cwd, name, branch.sha, remote);
  }
  const contained =
    merged === null &&
    (await refExists(cwd, branch.sha)) &&
    (await git(['merge-base', '--is-ancestor', branch.sha, `refs/remotes/${remote}/${def.value}`], cwd)).ok;
  if (merged === null && !contained) {
    return { ok: false, text: notMerged };
  }
  const del = await api.deleteBranch(name);
  if (!del.ok) return { ok: false, text: `${api.backend} refused: ${del.error}` };
  await git(['update-ref', '-d', `refs/remotes/${remote}/${name}`], cwd);
  return { ok: true, text: `on ${api.backend} (${merged !== null ? `merged as ${api.prRef(merged)}` : `contained in ${def.value}`})` };
}

/** Delete a branch with all git_branch guards; also used by git_post_merge_cleanup. */
export async function removeBranch(cwd: string, name: string, remoteToo: boolean, remote: string): Promise<string> {
  const guarded = await protectedLocalNames(cwd, remote);
  if (guarded.has(name)) return `✗ git_branch delete: ${name} is a default branch — never deleted`;
  // Before anything is deleted: a remote delete against another repository is refused whole.
  if (remoteToo && !(await sameRepoAsOrigin(cwd, remote))) {
    return `✗ git_branch delete: remote ${remote} is not the same repository as origin — nothing deleted`;
  }
  if ((await currentBranch(cwd)) === name) return `✗ git_branch delete: ${name} is checked out — switch away first`;
  const wt = await git(['worktree', 'list', '--porcelain'], cwd);
  if (wt.ok && wt.stdout.split('\n').includes(`branch refs/heads/${name}`)) {
    return `✗ git_branch delete: ${name} is checked out in another worktree — remove it first`;
  }

  let apiPromise: ReturnType<typeof forgeApi> | null = null;
  const getApi = () => (apiPromise ??= forgeApi(cwd));
  const done: string[] = [];

  const hasLocal = await localBranchExists(cwd, name);
  if (!hasLocal && !remoteToo) return `✗ git_branch delete: no local branch ${name}`;
  if (hasLocal) {
    const local = await deleteLocal(cwd, name, remote, getApi);
    if (!local.ok) return `✗ git_branch delete: ${local.text}`;
    done.push(local.text);
  }
  if (remoteToo) {
    const api = await getApi();
    const partial = (why: string) =>
      done.length ? `✓ deleted ${name} ${done[0]}; ✗ remote not deleted: ${why}` : `✗ git_branch delete: ${why}`;
    if (!api.ok) return partial(api.error);
    const r = await deleteRemote(cwd, name, remote, api.api);
    if (!r.ok) return partial(r.text);
    done.push(r.text);
  }
  return `✓ deleted ${name} ${done.join(' and ')}`;
}

export const gitBranchTool = tool({
  description:
    'Create, switch or delete a branch; one line of output. create: new branch from a ref (default HEAD), never tracking it; switch:true also checks it out. switch: local branch, or a new one tracking <remote>/<name>; refuses on uncommitted changes to tracked files. delete: never the current, a checked-out or a default branch (main/master/origin HEAD), never -D blindly — a branch not merged by ancestry is deleted only when the forge reports a merged PR/MR with exactly its head commit (squash/rebase merges), or for a rebase merge whose head sha changed when a same-repository merged PR/MR names the same source branch and the branch\'s changed files are content-identical to the default branch. remote:true also deletes the branch on the forge (GitHub, GitLab, Forgejo via API with the configured host token) when a merged PR/MR has exactly its head commit, the verified source-branch/content fallback matches, or it is contained in the default branch; protected branches are refused.',
  args: {
    action: tool.schema.enum(['create', 'switch', 'delete']).describe('create | switch | delete'),
    name: tool.schema.string().describe('Branch name'),
    from: tool.schema.string().optional().describe('create: start point (default HEAD), e.g. origin/main'),
    switch: tool.schema.boolean().optional().describe('create: also switch to the new branch (default false)'),
    remote: tool.schema.boolean().optional().describe('delete: also delete it on the forge (default false)'),
    remote_name: tool.schema.string().optional().describe('Remote for switch/delete (default origin)'),
  },
  async execute(args, ctx) {
    const cwd = ctx.directory;
    const action = args.action as Action;
    const name = String(args.name ?? '').trim();
    const remote = (args.remote_name as string | undefined)?.trim() || 'origin';
    if (remote.startsWith('-')) return `✗ git_branch: invalid remote "${remote}"`;
    if (!(await validBranchName(cwd, name))) return `✗ git_branch: invalid branch name "${name}"`;
    logDebugEvent('git_branch.start', { action, name });
    try {
      if (action === 'create') {
        const from = (args.from as string | undefined)?.trim() || 'HEAD';
        if (from.startsWith('-')) return '✗ git_branch create: from must not start with "-"';
        return await create(cwd, name, from, args.switch === true);
      }
      if (action === 'switch') return await switchTo(cwd, name, remote);
      if (action === 'delete') return await removeBranch(cwd, name, args.remote === true, remote);
      return `✗ git_branch: unknown action ${String(action)}`;
    } catch (err) {
      return `✗ git_branch ${action}: ${err instanceof Error ? err.message : String(err)}`;
    }
  },
});
