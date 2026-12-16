// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { describeAuth, gitAuthFor, looksLikeOption, runGitAuthed } from '../lib/git-auth';
import { describeRefChanges, gitError, remoteRefs } from '../lib/git-write';
import { logDebugEvent } from '../lib/debug-logger';

/**
 * Why `remote`/`ref` cannot be fetched, or null. Refuses option-like values (argument
 * injection such as `--upload-pack=…`) and refspecs: `+src:dst` could force-update a
 * local branch, so `ref` must be a plain branch or tag name (`x`, `refs/heads/x`, `refs/tags/x`).
 */
export function fetchArgsError(remote: string, ref?: string): string | null {
  if (remote === '' || looksLikeOption(remote)) return `invalid remote "${remote}"`;
  if (ref === undefined) return null;
  if (looksLikeOption(ref) || ref.startsWith('+') || ref.includes(':') || /\s/.test(ref)) {
    return `invalid ref "${ref}" — a branch or tag name, not a refspec`;
  }
  if (ref.startsWith('refs/') && !/^refs\/(heads|tags)\/./.test(ref)) {
    return `invalid ref "${ref}" — only refs/heads/* or refs/tags/*`;
  }
  return null;
}

/** Shared by git_fetch and forge_branch_cleanup: fetch one remote with prune. */
export async function fetchRemote(
  cwd: string,
  remote: string,
  ref?: string
): Promise<{ ok: true; line: string } | { ok: false; error: string }> {
  const invalid = fetchArgsError(remote, ref);
  if (invalid) return { ok: false, error: invalid };
  const plan = await gitAuthFor(cwd, remote);
  const before = await remoteRefs(cwd, remote);
  const r = await runGitAuthed(['fetch', '--prune', '--no-tags', remote, ...(ref ? [ref] : [])], cwd, plan);
  if (!r.ok) return { ok: false, error: `${gitError(r)} (${describeAuth(plan)})` };
  const after = await remoteRefs(cwd, remote);
  return { ok: true, line: `fetched ${remote}${ref ? ` ${ref}` : ''}: ${describeRefChanges(before, after)} (${describeAuth(plan)})` };
}

export const gitFetchTool = tool({
  description:
    'Fetch one remote with --prune (no tags), optionally a single ref. One line: refs new/updated/pruned. HTTPS remotes authenticate with the configured forge token for that exact host (Forgejo/GitLab) or `gh auth git-credential` (github.com), never through the credential helper — no browser prompt; ssh remotes use ssh. Changes only remote-tracking refs: `ref` is a branch or tag name, never a refspec.',
  args: {
    remote: tool.schema.string().optional().describe('Remote name (default: origin)'),
    ref: tool.schema.string().optional().describe('Only this ref, e.g. a branch name'),
  },
  async execute(args, ctx) {
    const remote = (args.remote as string | undefined)?.trim() || 'origin';
    const ref = (args.ref as string | undefined)?.trim() || undefined;
    const invalid = fetchArgsError(remote, ref);
    if (invalid) return `✗ git_fetch: ${invalid}`;
    logDebugEvent('git_fetch.start', { remote, ref });
    const r = await fetchRemote(ctx.directory, remote, ref);
    return r.ok ? `✓ ${r.line}` : `✗ git_fetch ${remote}: ${r.error}`;
  },
});
