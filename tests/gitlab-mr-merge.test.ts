// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// GitLab merge request merge (#150) and protected-branch permissions (#154):
// method mapping, project-setting refusals, pre-merge checks, the optional
// rebase and role-vs-protection checks against a stubbed fetch. The token
// must only reach the configured host; no live calls.

import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forgePrMergeTool } from '../src/tools/forge-pr-merge';
import { forgePrStatusTool } from '../src/tools/forge-pr-status';
import {
  formatGitlabMergeAccessLine,
  gitlabMayMerge,
  gitlabRoleName,
  gitlabTokenAccessLevel,
} from '../src/lib/gitlab-permissions';
import {
  formatGitlabMergeError,
  gitlabFastForwardRefusal,
  gitlabNeedsRebase,
  gitlabPreMergeRefusal,
  gitlabSquashRefusal,
  mergeGitlabMr,
} from '../src/tools/gitlab-mr-merge';
import { INLINE_OPEN, BOT_THREAD } from './fixtures/gitlab-mr-discussions';

const REMOTE = 'git@gitlab.example.test:grp/proj.git';
const BASE = 'https://gitlab.example.test/api/v4/projects/grp%2Fproj';
const MR_URL = `${BASE}/merge_requests/5`;
const POLL_URL = `${MR_URL}?include_rebase_in_progress=true`;

let previousXdg: string | undefined;
let previousGitUtils: Record<string, unknown>;
beforeAll(() => {
  // Other test files mock `git-utils` process-wide; these tests read a real `origin`.
  previousGitUtils = require('../src/lib/git-utils');
  mock.module('../src/lib/git-utils', () => ({
    ...previousGitUtils,
    runGit: async (args: string[], cwd: string) => {
      const proc = Bun.spawn(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (exitCode !== 0) throw new Error(stderr.trim() || `git exited with ${exitCode}`);
      return stdout.trim();
    },
  }));
  previousXdg = process.env.XDG_CONFIG_HOME;
});
afterAll(() => {
  mock.module('../src/lib/git-utils', () => ({ ...previousGitUtils }));
  if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousXdg;
});

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

interface Call {
  url: string;
  method: string;
  token: string | undefined;
  body: unknown;
}

interface Answer {
  status?: number;
  json?: unknown;
}

/** Throwaway repo + secrets.env for the test host; returns the tool ctx. */
function setup(): { ctx: any } {
  const repo = mkdtempSync(join(tmpdir(), 'gl-merge-repo-'));
  Bun.spawnSync(['git', 'init', '-q'], { cwd: repo });
  Bun.spawnSync(['git', 'remote', 'add', 'origin', REMOTE], { cwd: repo });
  const xdg = mkdtempSync(join(tmpdir(), 'gl-merge-xdg-'));
  mkdirSync(join(xdg, 'four-git'));
  writeFileSync(
    join(xdg, 'four-git', 'secrets.env'),
    'GITLAB_HOST_TEST=gitlab.example.test\nGITLAB_TOKEN_TEST=test-token\n',
    { mode: 0o600 }
  );
  process.env.XDG_CONFIG_HOME = xdg;
  return { ctx: { directory: repo, worktree: repo, sessionID: 't', messageID: 't', agent: 't' } };
}

function stubFetch(respond: (url: string, method: string, body: unknown) => Answer | undefined): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({
      url: String(url),
      method,
      token: (init?.headers as Record<string, string>)['PRIVATE-TOKEN'],
      body: parsedBody,
    });
    const answer = respond(String(url), method, parsedBody) ?? { status: 404, json: { message: 'not found' } };
    return Response.json(answer.json ?? null, { status: answer.status ?? 200 });
  }) as unknown as typeof fetch;
  return calls;
}

const OPEN_MR = {
  iid: 5,
  title: 'feat: thing (#150)',
  state: 'opened',
  merge_status: 'can_be_merged',
  detailed_merge_status: 'mergeable',
  has_conflicts: false,
  source_branch: 'feat/150-thing',
  target_branch: 'main',
  sha: 'abcdef1234567890',
  blocking_discussions_resolved: true,
  head_pipeline: { status: 'success' },
};

const PROJECT = {
  merge_method: 'merge',
  squash_option: 'default_on',
  only_allow_merge_if_pipeline_succeeds: false,
  only_allow_merge_if_all_discussions_are_resolved: false,
};

/** Standard routes: one MR object (or sequence), one project, empty discussions, merged result. */
function routes(opts: {
  mr?: any | any[];
  project?: any;
  discussions?: any[] | any[][];
  merge?: Answer;
  rebase?: Answer;
  protectedBranches?: Record<string, Answer | undefined>;
  polls?: any[];
}) {
  let mrIndex = 0;
  let pollIndex = 0;
  let discussionIndex = 0;
  const mrs = Array.isArray(opts.mr) ? opts.mr : [opts.mr ?? OPEN_MR];
  const discussionSeq =
    Array.isArray(opts.discussions) && Array.isArray(opts.discussions[0])
      ? (opts.discussions as any[][])
      : null;
  const polls = opts.polls ?? [{ ...OPEN_MR, rebase_in_progress: false }];
  return (url: string, method: string): Answer | undefined => {
    if (method === 'GET' && url === MR_URL) {
      const mr = mrs[Math.min(mrIndex, mrs.length - 1)];
      mrIndex++;
      return { json: mr };
    }
    if (method === 'GET' && url === POLL_URL) {
      const poll = polls[Math.min(pollIndex, polls.length - 1)];
      pollIndex++;
      return { json: poll };
    }
    if (method === 'GET' && url === BASE) return { json: opts.project ?? PROJECT };
    if (method === 'GET' && url.startsWith(`${BASE}/protected_branches/`)) {
      const branch = decodeURIComponent(url.slice(`${BASE}/protected_branches/`.length));
      return opts.protectedBranches?.[branch];
    }
    if (method === 'GET' && url.startsWith(`${MR_URL}/discussions?`)) {
      if (discussionSeq) {
        const batch = discussionSeq[Math.min(discussionIndex, discussionSeq.length - 1)] ?? [];
        discussionIndex++;
        return { json: batch };
      }
      return { json: opts.discussions ?? [] };
    }
    if (method === 'PUT' && url === `${MR_URL}/rebase`) return opts.rebase ?? { status: 202, json: OPEN_MR };
    if (method === 'PUT' && url === `${MR_URL}/merge`) {
      return opts.merge ?? { json: { ...OPEN_MR, state: 'merged', merge_commit_sha: '1234567890abcdef' } };
    }
    return undefined;
  };
}

describe('pure GitLab merge helpers', () => {
  it('refuses merged, closed, conflicting and pipeline-blocked MRs', () => {
    expect(gitlabPreMergeRefusal({ ...OPEN_MR, state: 'merged' })).toContain('already merged');
    expect(gitlabPreMergeRefusal({ ...OPEN_MR, state: 'closed' })).toContain('not merged');
    expect(gitlabPreMergeRefusal({ ...OPEN_MR, has_conflicts: true })).toContain('merge conflicts');
    expect(gitlabPreMergeRefusal({ ...OPEN_MR, detailed_merge_status: 'conflict' })).toContain('merge conflicts');
    expect(gitlabPreMergeRefusal({ ...OPEN_MR, detailed_merge_status: 'ci_must_pass' })).toContain('successful pipeline');
    expect(
      gitlabPreMergeRefusal(
        { ...OPEN_MR, head_pipeline: { status: 'running' } },
        { ...PROJECT, only_allow_merge_if_pipeline_succeeds: true }
      )
    ).toContain('head pipeline: running');
    expect(gitlabPreMergeRefusal(OPEN_MR)).toBeNull();
  });

  it('refuses unresolved threads when the project requires them', () => {
    expect(
      gitlabPreMergeRefusal(
        { ...OPEN_MR, blocking_discussions_resolved: false },
        { ...PROJECT, only_allow_merge_if_all_discussions_are_resolved: true }
      )
    ).toContain('requires all threads resolved');
    expect(gitlabPreMergeRefusal({ ...OPEN_MR, detailed_merge_status: 'discussions_not_resolved' })).toContain(
      'unresolved discussions'
    );
  });

  it('maps squash "Do not allow" and fast-forward project settings', () => {
    expect(gitlabSquashRefusal(5, 'squash', { squash_option: 'never' })).toContain('does not allow squash');
    expect(gitlabSquashRefusal(5, 'squash', { squash_option: 'default_on' })).toBeNull();
    expect(gitlabSquashRefusal(5, 'merge', { squash_option: 'never' })).toBeNull();
    expect(gitlabFastForwardRefusal(5, 'fast-forward-only', { merge_method: 'ff' })).toBeNull();
    expect(gitlabFastForwardRefusal(5, 'fast-forward-only', { merge_method: 'merge' })).toContain(
      'fast-forward-only needs'
    );
  });

  it('detects a needed rebase from detailed_merge_status and merge method', () => {
    expect(gitlabNeedsRebase({ detailed_merge_status: 'need_rebase' }, PROJECT)).toBe(true);
    expect(
      gitlabNeedsRebase({ merge_status: 'cannot_be_merged', has_conflicts: false }, { merge_method: 'ff' })
    ).toBe(true);
    expect(gitlabNeedsRebase(OPEN_MR, PROJECT)).toBe(false);
  });

  it('maps API errors to clear lines', () => {
    expect(formatGitlabMergeError(5, 'squash', 405, 'Squash is not allowed')).toContain('squash is not allowed');
    expect(formatGitlabMergeError(5, 'fast-forward-only', 406, 'Branch cannot be merged in fast-forward')).toContain(
      'needs a rebase'
    );
    expect(formatGitlabMergeError(5, 'merge', 405, 'Pipeline must succeed')).toContain('successful pipeline');
    expect(formatGitlabMergeError(5, 'merge', 405, 'All discussions must be resolved')).toContain(
      'all threads resolved'
    );
    expect(formatGitlabMergeError(5, 'merge', 409, 'SHA mismatch')).toContain('head moved');
    expect(formatGitlabMergeError(5, 'merge', 500)).toContain('HTTP 500');
  });
});

describe('GitLab protected-branch permissions (#154)', () => {
  it('maps access levels to human role names and takes the highest project/group level', () => {
    expect(gitlabRoleName(10)).toBe('Guest');
    expect(gitlabRoleName(20)).toBe('Reporter');
    expect(gitlabRoleName(30)).toBe('Developer');
    expect(gitlabRoleName(40)).toBe('Maintainer');
    expect(gitlabRoleName(50)).toBe('Owner');
    expect(
      gitlabTokenAccessLevel({
        permissions: { project_access: { access_level: 30 }, group_access: { access_level: 40 } },
      })
    ).toBe(40);
    expect(gitlabTokenAccessLevel({})).toBeNull();
  });

  it('compares the token role with the minimum allowed merge access level', () => {
    const denied = { branch: 'develop', roleLevel: 30, protectedBranch: true, allowedLevels: [40] };
    expect(gitlabMayMerge(denied)).toBe(false);
    expect(formatGitlabMergeAccessLine(denied)).toBe(
      'can merge: no (Developer vs. allowed to merge: Maintainers)'
    );

    const allowed = { branch: 'develop', roleLevel: 30, protectedBranch: true, allowedLevels: [30, 40] };
    expect(gitlabMayMerge(allowed)).toBe(true);
    expect(formatGitlabMergeAccessLine(allowed)).toBe(
      'can merge: yes (Developer vs. allowed to merge: Developers, Maintainers)'
    );

    const unprotected = { branch: 'develop', roleLevel: 30, protectedBranch: false, allowedLevels: null };
    expect(gitlabMayMerge(unprotected)).toBe(true);
    expect(formatGitlabMergeAccessLine(unprotected)).toBe(
      'can merge: yes (Developer vs. allowed to merge: not protected)'
    );
  });

  it('maps 401/403 from the merge endpoint to the permission explanation', () => {
    const permission = { branch: 'develop', roleLevel: 30, protectedBranch: true, allowedLevels: [40] };
    expect(formatGitlabMergeError(5, 'merge', 401, '401 Unauthorized', permission)).toBe(
      '✗ MR !5 not merged: the token (role Developer) may not merge into protected branch "develop" (allowed to merge: Maintainers). Change Settings → Repository → Protected branches or use a Maintainer token.'
    );
    const unavailable = formatGitlabMergeError(5, 'merge', 403, '403 Forbidden', {
      branch: 'develop',
      roleLevel: 30,
      protectedBranch: null,
      allowedLevels: null,
    });
    expect(unavailable).toContain('may not merge into the protected target branch "develop"');
    expect(unavailable).toContain('role Developer');
    expect(unavailable).toContain('Settings → Repository → Protected branches');
    expect(formatGitlabMergeError(5, 'merge', 401)).toContain('may not merge');
  });
});

describe('forge_pr_merge on GitLab', () => {
  it('merges via the project merge method with the host token only', async () => {
    const { ctx } = setup();
    const calls = stubFetch(routes({}));

    const out = await forgePrMergeTool.execute({ pr: 5, method: 'merge' }, ctx);

    expect(out).toBe(
      '[gitlab] ✓ MR !5 merged via merge (12345678) into main · branch feat/150-thing deleted on the remote.\n  local cleanup: git_post_merge_cleanup branch=feat/150-thing'
    );
    const mergeCall = calls.find((c) => c.method === 'PUT' && c.url === `${MR_URL}/merge`);
    expect(mergeCall?.token).toBe('test-token');
    expect(mergeCall?.body).toEqual({ should_remove_source_branch: true, sha: 'abcdef1234567890' });
    expect(process.env.GITLAB_TOKEN_TEST).toBeUndefined();
  });

  it('squash sends squash:true when the project allows it', async () => {
    const { ctx } = setup();
    const calls = stubFetch(routes({}));

    const out = await forgePrMergeTool.execute(
      { pr: 5, method: 'squash', delete_branch: false, title: 'feat: x (#150)' },
      ctx
    );

    expect(out).toContain('merged via squash');
    expect(out).not.toContain('deleted on the remote');
    const mergeCall = calls.find((c) => c.method === 'PUT' && c.url === `${MR_URL}/merge`);
    expect(mergeCall?.body).toEqual({
      should_remove_source_branch: false,
      sha: 'abcdef1234567890',
      squash: true,
      squash_commit_message: 'feat: x (#150)',
    });
  });

  it('refuses squash when the project says "Do not allow"', async () => {
    const { ctx } = setup();
    const calls = stubFetch(routes({ project: { ...PROJECT, squash_option: 'never' } }));

    const out = await forgePrMergeTool.execute({ pr: 5, method: 'squash' }, ctx);

    expect(out).toContain('does not allow squash ("Do not allow")');
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('refuses unresolved human threads and never merges blind', async () => {
    const { ctx } = setup();
    const calls = stubFetch(routes({ discussions: [INLINE_OPEN, BOT_THREAD] }));

    const out = await forgePrMergeTool.execute({ pr: 5, method: 'merge' }, ctx);

    expect(out).toContain('open human thread(s)');
    expect(out).toContain('not merged');
    expect(calls.some((c) => c.method === 'PUT' && c.url === `${MR_URL}/merge`)).toBe(false);
  });

  it('does not let a bot thread block the merge', async () => {
    const { ctx } = setup();
    stubFetch(routes({ discussions: [BOT_THREAD] }));

    const out = await forgePrMergeTool.execute({ pr: 5, method: 'merge' }, ctx);

    expect(out).toContain('merged via merge');
  });

  it('refuses when discussions cannot be read', async () => {
    const { ctx } = setup();
    const calls = stubFetch((url, method) =>
      method === 'GET' && url.startsWith(`${MR_URL}/discussions?`) ? { status: 500, json: { message: 'boom' } } : routes({})(url, method)
    );

    const out = await forgePrMergeTool.execute({ pr: 5, method: 'merge' }, ctx);

    expect(out).toContain('Could not read discussions of MR !5');
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('refuses a fast-forward merge that needs a rebase unless rebase=true', async () => {
    const { ctx } = setup();
    const needRebase = {
      ...OPEN_MR,
      merge_status: 'cannot_be_merged',
      detailed_merge_status: 'need_rebase',
    };
    const calls = stubFetch(routes({ mr: needRebase, project: { ...PROJECT, merge_method: 'ff' } }));

    const out = await forgePrMergeTool.execute({ pr: 5, method: 'fast-forward-only' }, ctx);

    expect(out).toContain('needs a rebase');
    expect(out).toContain('rebase=true');
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('rebases explicitly with rebase=true, re-reads the MR and then merges fast-forward', async () => {
    const { ctx } = setup();
    const needRebase = {
      ...OPEN_MR,
      merge_status: 'cannot_be_merged',
      detailed_merge_status: 'need_rebase',
    };
    const calls = stubFetch(
      routes({
        mr: [needRebase, { ...OPEN_MR, detailed_merge_status: 'mergeable' }],
        project: { ...PROJECT, merge_method: 'ff' },
      })
    );

    const out = await forgePrMergeTool.execute({ pr: 5, method: 'fast-forward-only', rebase: true }, ctx);

    expect(out).toContain('merged via fast-forward-only');
    const putCalls = calls.filter((c) => c.method === 'PUT');
    expect(putCalls.map((c) => c.url)).toEqual([`${MR_URL}/rebase`, `${MR_URL}/merge`]);
    expect(putCalls[0]!.body).toBeUndefined();
    expect(putCalls[1]!.body).toEqual({ should_remove_source_branch: true, sha: 'abcdef1234567890' });
    expect(calls.some((c) => c.method === 'GET' && c.url === POLL_URL)).toBe(true);
  });

  it('polls rebase_in_progress until GitLab finishes the async rebase, then merges the new sha', async () => {
    const { ctx } = setup();
    const needRebase = {
      ...OPEN_MR,
      merge_status: 'cannot_be_merged',
      detailed_merge_status: 'need_rebase',
    };
    const updated = { ...OPEN_MR, detailed_merge_status: 'mergeable', sha: 'fedcba0987654321' };
    const calls = stubFetch(
      routes({
        mr: [needRebase, updated],
        project: { ...PROJECT, merge_method: 'ff' },
        polls: [
          { ...needRebase, rebase_in_progress: true },
          { ...updated, rebase_in_progress: false },
        ],
      })
    );

    const out = await forgePrMergeTool.execute({ pr: 5, method: 'fast-forward-only', rebase: true }, ctx);

    expect(out).toContain('merged via fast-forward-only');
    const pollCalls = calls.filter((c) => c.method === 'GET' && c.url === POLL_URL);
    expect(pollCalls.length).toBeGreaterThanOrEqual(2);
    const mergeCall = calls.find((c) => c.method === 'PUT' && c.url === `${MR_URL}/merge`);
    expect(mergeCall?.body).toEqual({ should_remove_source_branch: true, sha: 'fedcba0987654321' });
  });

  it('refuses with a timeout when the async rebase does not finish', async () => {
    const { ctx } = setup();
    const needRebase = {
      ...OPEN_MR,
      merge_status: 'cannot_be_merged',
      detailed_merge_status: 'need_rebase',
    };
    const calls = stubFetch(
      routes({
        mr: needRebase,
        project: { ...PROJECT, merge_method: 'ff' },
        polls: [{ ...needRebase, rebase_in_progress: true }],
      })
    );

    const out = await mergeGitlabMr(
      'grp/proj',
      5,
      'fast-forward-only',
      undefined,
      undefined,
      true,
      ctx.directory,
      true,
      { rebasePollMs: 5, rebaseTimeoutMs: 20 }
    );

    expect(out).toContain('rebase did not finish within');
    expect(out).toContain('forge_pr_status');
    expect(calls.some((c) => c.method === 'PUT' && c.url === `${MR_URL}/merge`)).toBe(false);
  });

  it('aborts an in-progress async rebase wait and never merges', async () => {
    const { ctx } = setup();
    const needRebase = {
      ...OPEN_MR,
      merge_status: 'cannot_be_merged',
      detailed_merge_status: 'need_rebase',
    };
    const calls = stubFetch(
      routes({
        mr: needRebase,
        project: { ...PROJECT, merge_method: 'ff' },
        polls: [{ ...needRebase, rebase_in_progress: true }],
      })
    );
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20);
    try {
      const out = await forgePrMergeTool.execute(
        { pr: 5, method: 'fast-forward-only', rebase: true },
        { ...ctx, abort: controller.signal, signal: controller.signal }
      );
      expect(out).toContain('merge aborted — not merged');
      expect(calls.some((c) => c.method === 'PUT' && c.url === `${MR_URL}/merge`)).toBe(false);
    } finally {
      clearTimeout(timer);
    }
  });

  it('refuses when an open human thread appears while waiting for the rebase', async () => {
    const { ctx } = setup();
    const needRebase = {
      ...OPEN_MR,
      merge_status: 'cannot_be_merged',
      detailed_merge_status: 'need_rebase',
    };
    const updated = { ...OPEN_MR, detailed_merge_status: 'mergeable', sha: 'fedcba0987654321' };
    const calls = stubFetch(
      routes({
        mr: [needRebase, updated],
        project: { ...PROJECT, merge_method: 'ff' },
        polls: [{ ...updated, rebase_in_progress: false }],
        discussions: [[], [INLINE_OPEN]],
      })
    );

    const out = await forgePrMergeTool.execute({ pr: 5, method: 'fast-forward-only', rebase: true }, ctx);

    expect(out).toContain('not merged');
    expect(out).toContain('open human thread');
    expect(calls.some((c) => c.method === 'PUT' && c.url === `${MR_URL}/merge`)).toBe(false);
  });

  it('retries transient rebase poll failures and merges when a later poll succeeds', async () => {
    const { ctx } = setup();
    const needRebase = {
      ...OPEN_MR,
      merge_status: 'cannot_be_merged',
      detailed_merge_status: 'need_rebase',
    };
    const updated = { ...OPEN_MR, detailed_merge_status: 'mergeable', sha: 'fedcba0987654321' };
    const base = routes({
      mr: [needRebase, updated],
      project: { ...PROJECT, merge_method: 'ff' },
    });
    let polls = 0;
    const calls = stubFetch((url, method) => {
      if (method === 'GET' && url === POLL_URL) {
        polls++;
        if (polls === 1) return { status: 500, json: { message: 'boom' } };
        return { json: { ...updated, rebase_in_progress: false } };
      }
      return base(url, method);
    });

    const out = await mergeGitlabMr(
      'grp/proj',
      5,
      'fast-forward-only',
      undefined,
      undefined,
      true,
      ctx.directory,
      true,
      { rebasePollMs: 1, rebaseTimeoutMs: 1000 }
    );

    expect(out).toContain('merged via fast-forward-only');
    expect(polls).toBe(2);
    const mergeCall = calls.find((c) => c.method === 'PUT' && c.url === `${MR_URL}/merge`);
    expect(mergeCall?.body).toEqual({ should_remove_source_branch: true, sha: 'fedcba0987654321' });
  });

  it('refuses after three consecutive failed rebase status polls', async () => {
    const { ctx } = setup();
    const needRebase = {
      ...OPEN_MR,
      merge_status: 'cannot_be_merged',
      detailed_merge_status: 'need_rebase',
    };
    const base = routes({
      mr: needRebase,
      project: { ...PROJECT, merge_method: 'ff' },
    });
    let polls = 0;
    const calls = stubFetch((url, method) => {
      if (method === 'GET' && url === POLL_URL) {
        polls++;
        return { status: 500, json: { message: 'boom' } };
      }
      return base(url, method);
    });

    const out = await mergeGitlabMr(
      'grp/proj',
      5,
      'fast-forward-only',
      undefined,
      undefined,
      true,
      ctx.directory,
      true,
      { rebasePollMs: 1, rebaseTimeoutMs: 1000 }
    );

    expect(polls).toBe(3);
    expect(out).toContain('Could not check rebase progress of MR !5');
    expect(calls.some((c) => c.method === 'PUT' && c.url === `${MR_URL}/merge`)).toBe(false);
  });

  it('treats a non-object rebase poll response as a transient failure and merges once valid', async () => {
    const { ctx } = setup();
    const needRebase = {
      ...OPEN_MR,
      merge_status: 'cannot_be_merged',
      detailed_merge_status: 'need_rebase',
    };
    const updated = { ...OPEN_MR, detailed_merge_status: 'mergeable', sha: 'fedcba0987654321' };
    const calls = stubFetch(
      routes({
        mr: [needRebase, updated],
        project: { ...PROJECT, merge_method: 'ff' },
        polls: [[], { ...updated, rebase_in_progress: false }],
      })
    );

    const out = await mergeGitlabMr(
      'grp/proj',
      5,
      'fast-forward-only',
      undefined,
      undefined,
      true,
      ctx.directory,
      true,
      { rebasePollMs: 1, rebaseTimeoutMs: 1000 }
    );

    expect(out).toContain('merged via fast-forward-only');
    expect(calls.filter((c) => c.method === 'GET' && c.url === POLL_URL)).toHaveLength(2);
    expect(calls.some((c) => c.method === 'PUT' && c.url === `${MR_URL}/merge`)).toBe(true);
  });

  it('refuses after three consecutive non-object rebase poll responses and never merges', async () => {
    const { ctx } = setup();
    const needRebase = {
      ...OPEN_MR,
      merge_status: 'cannot_be_merged',
      detailed_merge_status: 'need_rebase',
    };
    const calls = stubFetch(
      routes({
        mr: needRebase,
        project: { ...PROJECT, merge_method: 'ff' },
        polls: [[]],
      })
    );

    const out = await mergeGitlabMr(
      'grp/proj',
      5,
      'fast-forward-only',
      undefined,
      undefined,
      true,
      ctx.directory,
      true,
      { rebasePollMs: 1, rebaseTimeoutMs: 1000 }
    );

    expect(calls.filter((c) => c.method === 'GET' && c.url === POLL_URL)).toHaveLength(3);
    expect(out).toContain('Could not check rebase progress of MR !5');
    expect(out).toContain('GitLab returned no merge request object');
    expect(calls.some((c) => c.method === 'PUT' && c.url === `${MR_URL}/merge`)).toBe(false);
  });

  it('bounds the post-rebase discussions read and does not merge when it stalls', async () => {
    const { ctx } = setup();
    const needRebase = {
      ...OPEN_MR,
      merge_status: 'cannot_be_merged',
      detailed_merge_status: 'need_rebase',
    };
    const updated = { ...OPEN_MR, detailed_merge_status: 'mergeable', sha: 'fedcba0987654321' };
    const base = routes({
      mr: [needRebase, updated],
      project: { ...PROJECT, merge_method: 'ff' },
      polls: [{ ...updated, rebase_in_progress: false }],
    });
    let discussionGets = 0;
    let mergeCalls = 0;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const u = String(url);
      if (method === 'GET' && u.startsWith(`${MR_URL}/discussions?`)) {
        discussionGets++;
        if (discussionGets === 2) {
          return await new Promise<Response>((_resolve, reject) => {
            const onAbort = () => reject(new DOMException('The operation was aborted.', 'AbortError'));
            if (init?.signal?.aborted) {
              onAbort();
              return;
            }
            init?.signal?.addEventListener('abort', onAbort, { once: true });
          });
        }
      }
      if (method === 'PUT' && u === `${MR_URL}/merge`) mergeCalls++;
      const answer = base(u, method) ?? { status: 404, json: { message: 'not found' } };
      return Response.json(answer.json ?? null, { status: answer.status ?? 200 });
    }) as unknown as typeof fetch;

    const out = await mergeGitlabMr(
      'grp/proj',
      5,
      'fast-forward-only',
      undefined,
      undefined,
      true,
      ctx.directory,
      true,
      { rebasePollMs: 1, rebaseTimeoutMs: 40, discussionTimeoutMs: 40 }
    );

    expect(discussionGets).toBe(2);
    expect(out).toContain('not merged');
    expect(mergeCalls).toBe(0);
  });

  it('reports merge_error from the poll and does not merge', async () => {
    const { ctx } = setup();
    const needRebase = {
      ...OPEN_MR,
      merge_status: 'cannot_be_merged',
      detailed_merge_status: 'need_rebase',
    };
    const calls = stubFetch(
      routes({
        mr: needRebase,
        project: { ...PROJECT, merge_method: 'ff' },
        polls: [
          { ...needRebase, rebase_in_progress: false, merge_error: 'rebase failed: conflict' },
        ],
      })
    );

    const out = await forgePrMergeTool.execute({ pr: 5, method: 'fast-forward-only', rebase: true }, ctx);

    expect(out).toContain('rebase failed: conflict');
    expect(calls.some((c) => c.method === 'PUT' && c.url === `${MR_URL}/merge`)).toBe(false);
  });

  it('refuses fast-forward-only when the project merge method is not ff', async () => {
    const { ctx } = setup();
    const calls = stubFetch(routes({}));

    const out = await forgePrMergeTool.execute({ pr: 5, method: 'fast-forward-only' }, ctx);

    expect(out).toContain('fast-forward-only needs the project merge method');
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('maps a failed merge response to a clear line', async () => {
    const { ctx } = setup();
    stubFetch(
      routes({ merge: { status: 406, json: { message: 'Branch cannot be merged in fast-forward' } } })
    );

    const out = await forgePrMergeTool.execute({ pr: 5, method: 'merge' }, ctx);

    expect(out).toContain('needs a rebase');
  });

  it('refuses closed and conflicting MRs before any write', async () => {
    const { ctx } = setup();
    const closedCalls = stubFetch(routes({ mr: { ...OPEN_MR, state: 'closed' } }));
    expect(await forgePrMergeTool.execute({ pr: 5, method: 'merge' }, ctx)).toContain('is closed — not merged');
    expect(closedCalls.some((c) => c.method === 'PUT')).toBe(false);

    const conflictCalls = stubFetch(routes({ mr: { ...OPEN_MR, has_conflicts: true } }));
    expect(await forgePrMergeTool.execute({ pr: 5, method: 'merge' }, ctx)).toContain('merge conflicts');
    expect(conflictCalls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('rejects rebase-merge for GitLab with a clear message', async () => {
    const { ctx } = setup();
    const calls = stubFetch(routes({}));
    const out = await forgePrMergeTool.execute({ pr: 5, method: 'rebase-merge' }, ctx);
    expect(out).toContain('not supported by GitLab');
    expect(calls).toHaveLength(0);
  });

  it('refuses a Developer token on a Maintainers-only protected branch without calling merge', async () => {
    const { ctx } = setup();
    const calls = stubFetch(
      routes({
        mr: { ...OPEN_MR, target_branch: 'develop' },
        project: { ...PROJECT, permissions: { project_access: { access_level: 30 } } },
        protectedBranches: {
          develop: { json: { name: 'develop', merge_access_levels: [{ access_level: 40 }] } },
        },
      })
    );

    const out = await forgePrMergeTool.execute({ pr: 5, method: 'merge' }, ctx);

    expect(out).toBe(
      '[gitlab] ✗ MR !5 not merged: the token (role Developer) may not merge into protected branch "develop" (allowed to merge: Maintainers). Change Settings → Repository → Protected branches or use a Maintainer token.'
    );
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    expect(calls.some((c) => c.method === 'GET' && c.url === `${BASE}/protected_branches/develop`)).toBe(true);
  });

  it('proceeds with the merge when the token role meets the protected branch merge access', async () => {
    const { ctx } = setup();
    const calls = stubFetch(
      routes({
        mr: { ...OPEN_MR, target_branch: 'develop' },
        project: { ...PROJECT, permissions: { project_access: { access_level: 30 } } },
        protectedBranches: {
          develop: {
            json: {
              name: 'develop',
              merge_access_levels: [{ access_level: 30 }, { access_level: 40 }],
            },
          },
        },
      })
    );

    const out = await forgePrMergeTool.execute({ pr: 5, method: 'merge' }, ctx);

    expect(out).toContain('✓ MR !5 merged via merge');
    expect(calls.some((c) => c.method === 'PUT' && c.url === `${MR_URL}/merge`)).toBe(true);
  });

  it('maps a 401 from the merge endpoint to the role/protected-branch explanation', async () => {
    const { ctx } = setup();
    const calls = stubFetch(
      routes({
        mr: { ...OPEN_MR, target_branch: 'develop' },
        project: { ...PROJECT, permissions: { project_access: { access_level: 30 } } },
        protectedBranches: {
          develop: {
            json: {
              name: 'develop',
              merge_access_levels: [{ access_level: 30 }, { access_level: 40 }],
            },
          },
        },
        merge: { status: 401, json: { message: '401 Unauthorized' } },
      })
    );

    const out = await forgePrMergeTool.execute({ pr: 5, method: 'merge' }, ctx);

    expect(out).toContain('GitLab refused the merge (HTTP 401)');
    expect(out).toContain('role Developer');
    expect(out).toContain('protected target branch "develop"');
    expect(out).toContain('allowed to merge: Developers, Maintainers');
    expect(out).toContain('Settings → Repository → Protected branches');
    expect(calls.some((c) => c.method === 'PUT' && c.url === `${MR_URL}/merge`)).toBe(true);
  });

  it('maps a 403 from the merge endpoint gracefully when protection info is unavailable', async () => {
    const { ctx } = setup();
    stubFetch(
      routes({
        mr: { ...OPEN_MR, target_branch: 'develop' },
        project: { ...PROJECT },
        protectedBranches: { develop: { status: 500, json: { message: 'boom' } } },
        merge: { status: 403, json: { message: '403 Forbidden' } },
      })
    );

    const out = await forgePrMergeTool.execute({ pr: 5, method: 'merge' }, ctx);

    expect(out).toContain('GitLab refused the merge (HTTP 403)');
    expect(out).toContain('may not merge into the protected target branch "develop"');
    expect(out).toContain('Settings → Repository → Protected branches');
  });
});

describe('forge_pr_status on GitLab (#154)', () => {
  it('shows can merge: no for a Developer token vs. Maintainers-only protection', async () => {
    const { ctx } = setup();
    stubFetch(
      routes({
        mr: { ...OPEN_MR, target_branch: 'develop' },
        project: { ...PROJECT, permissions: { project_access: { access_level: 30 } } },
        protectedBranches: {
          develop: { json: { name: 'develop', merge_access_levels: [{ access_level: 40 }] } },
        },
      })
    );

    const out = await forgePrStatusTool.execute({ pr: 5 }, ctx);

    expect(out).toContain('can merge: no (Developer vs. allowed to merge: Maintainers)');
  });

  it('shows can merge: yes and does not fail when the protected-branch lookup returns 404', async () => {
    const { ctx } = setup();
    const calls = stubFetch(
      routes({
        mr: { ...OPEN_MR, target_branch: 'develop' },
        project: { ...PROJECT, permissions: { project_access: { access_level: 30 } } },
      })
    );

    const out = await forgePrStatusTool.execute({ pr: 5 }, ctx);

    expect(out).toContain('can merge: yes (Developer vs. allowed to merge: not protected)');
    expect(calls.some((c) => c.method === 'GET' && c.url === `${BASE}/protected_branches/develop`)).toBe(true);
  });
});
