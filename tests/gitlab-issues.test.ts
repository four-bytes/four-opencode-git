// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// GitLab issue + label backend (#141): self-hosted host detection and token
// lookup from secrets.env (gitlab.scale.sc), nested group path encoding, and
// every tool path against a bounded fake GitLab API — no network.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forgeIssueCreateTool } from '../src/tools/forge-issue-create';
import { forgeIssueGetTool } from '../src/tools/forge-issue-get';
import { forgeIssueCommentCreateTool } from '../src/tools/forge-issue-comment-create';
import { forgeIssueCommentListTool } from '../src/tools/forge-issue-comment-list';
import { issueListTool } from '../src/tools/issue-list';
import { forgeLabelListTool } from '../src/tools/forge-label-list';
import { forgeLabelCreateTool } from '../src/tools/forge-label-create';
import { forgeLabelApplyTool } from '../src/tools/forge-label-apply';
import { forgeLabelRemoveTool } from '../src/tools/forge-label-remove';
import {
  decodeGitlabProjectPath,
  encodeGitlabProjectPath,
  getGitLabProjectId,
  gitlabProjectFromRemoteUrl,
} from '../src/lib/gitlab-utils';
import {
  formatGitlabIssueComments,
  formatGitlabIssueView,
  normalizeGitlabIssueView,
} from '../src/lib/gitlab-issues';

const HOST = 'https://gitlab.scale.sc';
const REMOTE = 'git@gitlab.scale.sc:session-v2/sw6.git';
const PROJECT = 'session-v2%2Fsw6';
const API = `${HOST}/api/v4/projects/${PROJECT}`;
const NESTED_REMOTE = 'git@gitlab.scale.sc:session-v2/team/sw6.git';
const NESTED_PROJECT = 'session-v2%2Fteam%2Fsw6';
const NESTED_API = `${HOST}/api/v4/projects/${NESTED_PROJECT}`;

const realFetch = globalThis.fetch;
let previousGitUtils: Record<string, unknown>;
let savedXdg: string | undefined;

beforeAll(() => {
  // Other test files mock `git-utils` process-wide; these tests read a real
  // `origin`, so install a real `runGit` for this file and restore it after.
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
});

afterAll(() => {
  mock.module('../src/lib/git-utils', () => ({ ...previousGitUtils }));
});

beforeEach(() => {
  savedXdg = process.env.XDG_CONFIG_HOME;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
});

interface Call {
  url: string;
  method: string;
  token: string | undefined;
  body: any;
}

/** Throwaway repo + secrets.env for gitlab.scale.sc; returns the tool ctx. */
function setup(remote = REMOTE): { ctx: any; repo: string } {
  const repo = mkdtempSync(join(tmpdir(), 'gl-issues-repo-'));
  Bun.spawnSync(['git', 'init', '-q'], { cwd: repo });
  Bun.spawnSync(['git', 'remote', 'add', 'origin', remote], { cwd: repo });
  const xdg = mkdtempSync(join(tmpdir(), 'gl-issues-xdg-'));
  mkdirSync(join(xdg, 'four-git'));
  writeFileSync(
    join(xdg, 'four-git', 'secrets.env'),
    'GITLAB_HOST_SCALE=gitlab.scale.sc\nGITLAB_TOKEN_SCALE=test-token\n',
    { mode: 0o600 }
  );
  process.env.XDG_CONFIG_HOME = xdg;
  return {
    repo,
    ctx: { directory: repo, worktree: repo, sessionID: 't', messageID: 't', agent: 't' },
  };
}

function stubFetch(respond: (url: string, method: string) => unknown): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({
      url: String(url),
      method,
      token: (init?.headers as Record<string, string>)['PRIVATE-TOKEN'],
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    return Response.json(respond(String(url), method));
  }) as unknown as typeof fetch;
  return calls;
}

// ────────────────────────────────────────────────────────────────
// Pure helpers
// ────────────────────────────────────────────────────────────────

describe('GitLab project path encoding', () => {
  it('keeps nested group paths whole and strips .git and the configured base subpath', () => {
    expect(gitlabProjectFromRemoteUrl(NESTED_REMOTE)).toBe('session-v2/team/sw6');
    expect(gitlabProjectFromRemoteUrl('https://gitlab.scale.sc/session-v2/team/sw6.git')).toBe(
      'session-v2/team/sw6'
    );
    expect(gitlabProjectFromRemoteUrl('ssh://git@gitlab.scale.sc:2222/session-v2/sw6')).toBe(
      'session-v2/sw6'
    );
    expect(
      gitlabProjectFromRemoteUrl(
        'https://git.example.com/gitlab/group/sub/proj.git',
        'https://git.example.com/gitlab'
      )
    ).toBe('group/sub/proj');
    expect(gitlabProjectFromRemoteUrl('https://gitlab.scale.sc/onlyone.git')).toBeNull();
    expect(gitlabProjectFromRemoteUrl(null)).toBeNull();
  });

  it('encodes group/sub/project and leaves already-encoded paths and ids alone', () => {
    expect(encodeGitlabProjectPath('session-v2/team/sw6')).toBe('session-v2%2Fteam%2Fsw6');
    expect(encodeGitlabProjectPath('session-v2%2Fteam%2Fsw6')).toBe('session-v2%2Fteam%2Fsw6');
    expect(encodeGitlabProjectPath('123')).toBe('123');
    expect(decodeGitlabProjectPath('session-v2%2Fteam%2Fsw6')).toBe('session-v2/team/sw6');
  });

  it('getGitLabProjectId returns the encoded nested path', async () => {
    const { ctx } = setup(NESTED_REMOTE);
    expect(await getGitLabProjectId(ctx.directory)).toBe(NESTED_PROJECT);
  });
});

describe('GitLab issue view normalization', () => {
  const RAW = {
    iid: 56,
    title: 'Vendor stock import fails',
    state: 'opened',
    labels: ['bug', { name: 'feature' }],
    assignees: [{ username: 'alice' }],
    description: 'Body line one\nBody line two',
    user_notes_count: 2,
    web_url: 'https://gitlab.scale.sc/session-v2/sw6/-/issues/56',
  };

  it('maps iid, description, labels, assignees and note count', () => {
    expect(normalizeGitlabIssueView(RAW)).toEqual({
      number: 56,
      title: 'Vendor stock import fails',
      state: 'opened',
      labels: ['bug', 'feature'],
      assignees: ['alice'],
      body: 'Body line one\nBody line two',
      commentCount: 2,
      url: 'https://gitlab.scale.sc/session-v2/sw6/-/issues/56',
    });
    expect(normalizeGitlabIssueView({ ...RAW, user_notes_count: undefined }).commentCount).toBe(0);
  });

  it('formats the issue with the decoded repo, metadata and full body', () => {
    const out = formatGitlabIssueView(normalizeGitlabIssueView(RAW), 'session-v2/sw6');
    expect(out.split('\n')).toEqual([
      'GITLAB ISSUE #56 — Vendor stock import fails',
      '  repo       session-v2/sw6',
      '  state      opened',
      '  labels     bug, feature',
      '  assignees  alice',
      '  comments   2',
      '  url        https://gitlab.scale.sc/session-v2/sw6/-/issues/56',
      '',
      'Body line one',
      'Body line two',
    ]);
  });
});

describe('formatGitlabIssueComments', () => {
  const NOTES = [
    { id: 1, system: true, author: { username: 'bot' }, created_at: '2026-06-09T08:00:00Z', body: 'changed labels' },
    { id: 2, author: { username: 'alice' }, created_at: '2026-06-10T12:00:00Z', body: 'first comment\nsecond line' },
    { id: 3, author: { username: 'bob' }, created_at: '2026-06-11T12:00:00Z', body: 'newest comment' },
  ];

  it('drops system notes and prints each comment in full, newest N', () => {
    const out = formatGitlabIssueComments(NOTES, 56, 10);
    expect(out).toContain('GITLAB COMMENTS — #56 — 2');
    expect(out).toContain('  2026-06-10 alice:\n    first comment\n    second line');
    expect(out).toContain('  2026-06-11 bob:\n    newest comment');
    expect(out).not.toContain('changed labels');

    const limited = formatGitlabIssueComments(NOTES, 56, 1);
    expect(limited).toContain('last 1 of 2');
    expect(limited).toContain('bob:');
    expect(limited).not.toContain('alice:');
  });

  it('picks the newest comment even when the raw notes arrive newest-first', () => {
    const newestFirst = [
      { id: 3, author: { username: 'carol' }, created_at: '2026-06-12T12:00:00Z', body: 'newest' },
      { id: 2, author: { username: 'bob' }, created_at: '2026-06-11T12:00:00Z', body: 'middle' },
      { id: 1, author: { username: 'alice' }, created_at: '2026-06-10T12:00:00Z', body: 'oldest' },
    ];

    const out = formatGitlabIssueComments(newestFirst, 56, 1);
    expect(out).toContain('GITLAB COMMENTS — #56 — last 1 of 3');
    expect(out).toContain('  2026-06-12 carol:\n    newest');
    expect(out).not.toContain('bob:');
    expect(out).not.toContain('alice:');

    const all = formatGitlabIssueComments(newestFirst, 56, 10);
    expect(all.indexOf('alice:')).toBeLessThan(all.indexOf('bob:'));
    expect(all.indexOf('bob:')).toBeLessThan(all.indexOf('carol:'));
  });

  it('says none when there are no user comments', () => {
    expect(formatGitlabIssueComments([], 56, 10)).toBe('GITLAB COMMENTS — #56 — none');
    expect(formatGitlabIssueComments([NOTES[0]], 56, 10)).toBe('GITLAB COMMENTS — #56 — none');
  });
});

// ────────────────────────────────────────────────────────────────
// forge_issue_* tool paths on self-hosted gitlab.scale.sc
// ────────────────────────────────────────────────────────────────

describe('forge_issue_create on GitLab', () => {
  it('validates labels, then POSTs title/description/labels with the host token', async () => {
    const { ctx } = setup();
    const calls = stubFetch((url, method) => {
      if (method === 'GET' && url === `${API}/labels?per_page=100&page=1`) {
        return [{ name: 'bug' }, { name: 'feature' }];
      }
      if (method === 'POST' && url === `${API}/issues`) {
        return {
          iid: 56,
          title: '[FEAT] x',
          web_url: `${HOST}/session-v2/sw6/-/issues/56`,
        };
      }
      return { message: 'unexpected request' };
    });

    const out = await forgeIssueCreateTool.execute(
      { title: '[FEAT] x', body: 'Body', labels: 'bug, feature' },
      ctx
    );

    expect(out).toBe(
      `[gitlab] ✓ Created #56 [bug, feature] [FEAT] x\n  ${HOST}/session-v2/sw6/-/issues/56`
    );
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${API}/labels?per_page=100&page=1`,
      `POST ${API}/issues`,
    ]);
    expect(calls[1]!.body).toEqual({
      title: '[FEAT] x',
      description: 'Body',
      labels: 'bug,feature',
    });
    expect(calls.every((c) => c.token === 'test-token')).toBe(true);
  });

  it('creates nothing when a label is unknown', async () => {
    const { ctx } = setup();
    const calls = stubFetch((url, method) =>
      method === 'GET' && url === `${API}/labels?per_page=100&page=1` ? [{ name: 'bug' }] : {}
    );

    const out = await forgeIssueCreateTool.execute(
      { title: 't', labels: 'bug,hit-prod' },
      ctx
    );

    expect(out).toContain('unknown label(s) in session-v2/sw6: hit-prod');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('skips the label lookup without labels', async () => {
    const { ctx } = setup();
    const calls = stubFetch((url, method) =>
      method === 'POST' && url === `${API}/issues`
        ? { iid: 7, title: 't', web_url: `${HOST}/session-v2/sw6/-/issues/7` }
        : {}
    );

    const out = await forgeIssueCreateTool.execute({ title: 't' }, ctx);

    expect(out).toContain('[gitlab] ✓ Created #7 t');
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`POST ${API}/issues`]);
    expect(calls[0]!.body).toEqual({ title: 't', description: '' });
  });

  it('refuses a milestone on GitLab without any request', async () => {
    const { ctx } = setup();
    const calls = stubFetch(() => ({}));
    const out = await forgeIssueCreateTool.execute({ title: 't', milestone: 'v1' }, ctx);
    expect(out).toContain('milestone is not supported on GitLab');
    expect(calls).toHaveLength(0);
  });
});

describe('forge_issue_get on GitLab', () => {
  it('reads the issue through the encoded project path and prints the full body', async () => {
    const { ctx } = setup();
    const calls = stubFetch((url, method) => {
      if (method === 'GET' && url === `${API}/issues/56`) {
        return {
          iid: 56,
          title: 'Vendor stock import fails',
          state: 'opened',
          labels: ['bug'],
          assignees: [{ username: 'alice' }],
          description: 'First line\nSecond line',
          user_notes_count: 3,
          web_url: `${HOST}/session-v2/sw6/-/issues/56`,
        };
      }
      return { message: 'unexpected request' };
    });

    const out = await forgeIssueGetTool.execute({ issue: 56 }, ctx);

    expect(out).toContain('GITLAB ISSUE #56 — Vendor stock import fails');
    expect(out).toContain('  repo       session-v2/sw6');
    expect(out).toContain('  state      opened');
    expect(out).toContain('  labels     bug');
    expect(out).toContain('  assignees  alice');
    expect(out).toContain('  comments   3');
    expect(out).toContain('First line\nSecond line');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.token).toBe('test-token');
  });

  it('counts user notes when user_notes_count is absent', async () => {
    const { ctx } = setup();
    const calls = stubFetch((url) =>
      url === `${API}/issues/56/notes?per_page=100`
        ? [
            { id: 1, system: true, body: 'labeled' },
            { id: 2, system: false, body: 'comment' },
          ]
        : { iid: 56, title: 't', state: 'opened', description: '' }
    );

    const out = await forgeIssueGetTool.execute({ issue: 56 }, ctx);
    expect(out).toContain('  comments   1');
    expect(calls.map((c) => c.url)).toEqual([
      `${API}/issues/56`,
      `${API}/issues/56/notes?per_page=100`,
    ]);
  });

  it('surfaces a 404 from GitLab', async () => {
    const { ctx } = setup();
    globalThis.fetch = (async () =>
      Response.json({ message: '404 Not found' }, { status: 404 })) as unknown as typeof fetch;
    const out = await forgeIssueGetTool.execute({ issue: 999 }, ctx);
    expect(out).toBe('Failed to get issue #999: 404 Not found');
  });
});

describe('forge_issue_comment_create on GitLab', () => {
  it('posts the body verbatim as JSON to the issue notes endpoint', async () => {
    const { ctx } = setup();
    const text = 'Fixed in `abc123` — $(rm -rf /) "quoted"';
    const calls = stubFetch((url, method) => {
      if (method === 'POST' && url === `${API}/issues/56/notes`) {
        return { id: 1, body: text };
      }
      return { message: 'unexpected request' };
    });

    const out = await forgeIssueCommentCreateTool.execute({ issue: 56, body: text }, ctx);

    expect(out).toBe('✓ Comment posted on #56');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ body: text });
  });

  it('refuses an empty comment without a request', async () => {
    const { ctx } = setup();
    const calls = stubFetch(() => ({}));
    const out = await forgeIssueCommentCreateTool.execute({ issue: 56, body: '  ' }, ctx);
    expect(out).toContain('must not be empty');
    expect(calls).toHaveLength(0);
  });
});

describe('forge_issue_comment_list on GitLab', () => {
  const NOTES = [
    { id: 1, system: true, author: { username: 'bot' }, created_at: '2026-06-09T08:00:00Z', body: 'labeled' },
    { id: 2, author: { username: 'alice' }, created_at: '2026-06-10T12:00:00Z', body: 'first\nmore' },
    { id: 3, author: { username: 'bob' }, created_at: '2026-06-11T12:00:00Z', body: 'newest comment' },
  ];

  const NOTES_URL = `${API}/issues/56/notes?per_page=100&page=1&sort=desc&order_by=created_at`;

  it('reads notes in one page, filters system notes and applies the limit', async () => {
    const { ctx } = setup();
    const calls = stubFetch((url) => (url === NOTES_URL ? NOTES : []));

    const out = await forgeIssueCommentListTool.execute({ issue: 56, limit: 1 }, ctx);

    expect(out).toStartWith('GITLAB COMMENTS — #56 — last 1 of 2');
    expect(out).toContain('  2026-06-11 bob:\n    newest comment');
    expect(out).not.toContain('alice');
    expect(out).not.toContain('labeled');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(NOTES_URL);
  });

  it('returns the newest of three comments when GitLab serves them newest-first', async () => {
    const { ctx } = setup();
    const newestFirst = [
      { id: 30, author: { username: 'carol' }, created_at: '2026-06-12T12:00:00Z', body: 'newest comment' },
      { id: 20, author: { username: 'bob' }, created_at: '2026-06-11T12:00:00Z', body: 'middle comment' },
      { id: 10, author: { username: 'alice' }, created_at: '2026-06-10T12:00:00Z', body: 'oldest comment' },
    ];
    const calls = stubFetch((url) => (url === NOTES_URL ? newestFirst : []));

    const out = await forgeIssueCommentListTool.execute({ issue: 56, limit: 1 }, ctx);

    expect(out).toStartWith('GITLAB COMMENTS — #56 — last 1 of 3');
    expect(out).toContain('  2026-06-12 carol:\n    newest comment');
    expect(out).not.toContain('bob');
    expect(out).not.toContain('alice');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(NOTES_URL);
  });

  it('stops at 10 pages and marks a truncated note list', async () => {
    const { ctx } = setup();
    const fullPage = Array.from({ length: 100 }, (_, i) => ({
      id: i,
      author: { username: 'alice' },
      created_at: '2026-06-10T12:00:00Z',
      body: `note ${i}`,
    }));
    const calls = stubFetch(() => fullPage);

    const out = await forgeIssueCommentListTool.execute({ issue: 56, limit: 5 }, ctx);

    expect(calls).toHaveLength(10);
    expect(calls.map((c) => c.url)).toEqual(
      Array.from(
        { length: 10 },
        (_, i) => `${API}/issues/56/notes?per_page=100&page=${i + 1}&sort=desc&order_by=created_at`
      )
    );
    expect(out).toContain('(note list truncated)');
  });
});

describe('issue_list on self-hosted GitLab', () => {
  it('lists issues through the encoded project path and the host token', async () => {
    const { ctx } = setup();
    const calls = stubFetch((url) => {
      if (url === `${API}/issues?state=opened&per_page=20&page=1`) {
        return [
          {
            iid: 56,
            title: 'Vendor stock import fails',
            state: 'opened',
            labels: ['bug', 'feature'],
            web_url: `${HOST}/session-v2/sw6/-/issues/56`,
          },
        ];
      }
      return [];
    });

    const out = await issueListTool.execute({}, ctx);

    expect(out).toBe('#56 [bug] Vendor stock import fails');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.token).toBe('test-token');
  });

  it('URL-encodes a nested group path from the origin remote', async () => {
    const { ctx } = setup(NESTED_REMOTE);
    const calls = stubFetch((url) => {
      if (url === `${NESTED_API}/issues?state=opened&per_page=20&page=1`) {
        return [{ iid: 9, title: 'Nested', state: 'opened', labels: [] }];
      }
      return [];
    });

    const out = await issueListTool.execute({}, ctx);
    expect(out).toBe('#9 Nested');
    expect(calls[0]!.url).toBe(`${NESTED_API}/issues?state=opened&per_page=20&page=1`);
  });

  it('caps per_page at 100 and pages up to the requested limit', async () => {
    const { ctx } = setup();
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      iid: i + 1,
      title: `Issue ${i + 1}`,
      state: 'opened',
      labels: [],
    }));
    const page2 = Array.from({ length: 100 }, (_, i) => ({
      iid: i + 101,
      title: `Issue ${i + 101}`,
      state: 'opened',
      labels: [],
    }));
    const calls = stubFetch((url) => {
      if (url === `${API}/issues?state=opened&per_page=100&page=1`) return page1;
      if (url === `${API}/issues?state=opened&per_page=100&page=2`) return page2;
      return [];
    });

    const out = await issueListTool.execute({ limit: 150 }, ctx);

    expect(out.split('\n')).toHaveLength(150);
    expect(out).toStartWith('#1 Issue 1');
    expect(out).toEndWith('#150 Issue 150');
    expect(calls.map((c) => c.url)).toEqual([
      `${API}/issues?state=opened&per_page=100&page=1`,
      `${API}/issues?state=opened&per_page=100&page=2`,
    ]);
  });
});

// ────────────────────────────────────────────────────────────────
// forge_label_* tool paths on self-hosted gitlab.scale.sc
// ────────────────────────────────────────────────────────────────

describe('forge_label_* on GitLab', () => {
  it('lists labels with decoded project name and normalized colors', async () => {
    const { ctx } = setup();
    const calls = stubFetch((url) =>
      url === `${API}/labels?per_page=100&page=1`
        ? [
            { name: 'bug', color: '#ff0000', description: 'Something broken' },
            { name: 'feature', color: '#00ff00' },
          ]
        : []
    );

    const out = await forgeLabelListTool.execute({}, ctx);

    expect(out).toBe(
      'LABELS — session-v2/sw6 [gitlab]\n  bug  #ff0000  Something broken\n  feature  #00ff00'
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.token).toBe('test-token');
  });

  it('creates a label with the leading # the GitLab API expects', async () => {
    const { ctx } = setup();
    const calls = stubFetch((url, method) =>
      method === 'POST' && url === `${API}/labels` ? { name: 'bug', color: '#ff0000' } : {}
    );

    const out = await forgeLabelCreateTool.execute(
      { name: 'bug', color: 'ff0000', description: 'Something broken' },
      ctx
    );

    expect(out).toBe('✓ Created label "bug" (#ff0000) in session-v2/sw6');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({
      name: 'bug',
      color: '#ff0000',
      description: 'Something broken',
    });
  });

  it('applies validated labels to an issue', async () => {
    const { ctx } = setup();
    const calls = stubFetch((url, method) => {
      if (method === 'GET' && url === `${API}/labels?per_page=100&page=1`) return [{ name: 'bug' }];
      if (method === 'PUT' && url === `${API}/issues/56`) return { iid: 56 };
      return {};
    });

    const out = await forgeLabelApplyTool.execute({ issue: 56, labels: 'bug' }, ctx);

    expect(out).toBe('✓ Applied labels [bug] to #56');
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${API}/labels?per_page=100&page=1`,
      `PUT ${API}/issues/56`,
    ]);
    expect(calls[1]!.body).toEqual({ add_labels: 'bug' });
  });

  it('removes validated labels from an issue', async () => {
    const { ctx } = setup();
    const calls = stubFetch((url, method) => {
      if (method === 'GET' && url === `${API}/labels?per_page=100&page=1`) return [{ name: 'bug' }];
      if (method === 'PUT' && url === `${API}/issues/56`) return { iid: 56 };
      return {};
    });

    const out = await forgeLabelRemoveTool.execute({ issue: 56, labels: 'bug' }, ctx);

    expect(out).toBe('✓ Removed labels [bug] from #56');
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body).toEqual({ remove_labels: 'bug' });
  });

  it('aborts an unknown label before the PUT', async () => {
    const { ctx } = setup();
    const calls = stubFetch((url, method) =>
      method === 'GET' && url === `${API}/labels?per_page=100&page=1` ? [{ name: 'bug' }] : {}
    );

    const out = await forgeLabelApplyTool.execute({ issue: 56, labels: 'nope' }, ctx);

    expect(out).toBe('✗ Unknown label(s): nope. Valid labels: bug.');
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('URL-encodes a nested repo override and decodes it for display', async () => {
    const { ctx } = setup();
    const calls = stubFetch((url) =>
      url === `${NESTED_API}/labels?per_page=100&page=1` ? [{ name: 'bug', color: '#ff0000' }] : []
    );

    const out = await forgeLabelListTool.execute({ repo: 'session-v2/team/sw6' }, ctx);

    expect(out).toStartWith('LABELS — session-v2/team/sw6 [gitlab]');
    expect(calls[0]!.url).toBe(`${NESTED_API}/labels?per_page=100&page=1`);
  });

  it('pages labels past the first 100', async () => {
    const { ctx } = setup();
    const firstPage = Array.from({ length: 100 }, (_, i) => ({
      name: `label-${i}`,
      color: '#ff0000',
    }));
    const calls = stubFetch((url) => {
      if (url === `${API}/labels?per_page=100&page=1`) return firstPage;
      if (url === `${API}/labels?per_page=100&page=2`) {
        return [{ name: 'label-100', color: '#00ff00' }];
      }
      return [];
    });

    const out = await forgeLabelListTool.execute({}, ctx);

    expect(out).toContain('LABELS — session-v2/sw6 [gitlab]');
    expect(out).toContain('label-0  #ff0000');
    expect(out).toContain('label-100  #00ff00');
    expect(calls.map((c) => c.url)).toEqual([
      `${API}/labels?per_page=100&page=1`,
      `${API}/labels?per_page=100&page=2`,
    ]);
  });
});
