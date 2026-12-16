// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// Milestones (#136): forge_milestone_list/create/edit and the `milestone`
// argument of forge_issue_create/forge_issue_edit. Forgejo through a mocked
// fetch, GitHub through a mocked runGh, plus the pure helpers and the
// read-only boundary.

import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test';

const runGhMock = mock();

// The mock below is process-wide in Bun: keep a copy of the real module and put
// it back after this file, or later test files get the fixture output (#118).
const realGhUtils = { ...require('../src/lib/gh-utils') };
afterAll(() => {
  mock.module('../src/lib/gh-utils', () => realGhUtils);
});

mock.module('../src/lib/gh-utils', () => ({
  ...require('../src/lib/gh-utils'),
  runGh: runGhMock,
}));

import {
  descriptionHead,
  formatMilestoneLine,
  matchMilestone,
  normalizeForgejoMilestone,
  normalizeGhMilestone,
  parseDue,
  type Milestone,
} from '../src/lib/forge-milestones';
import { forgeMilestoneListTool } from '../src/tools/forge-milestone-list';
import { forgeMilestoneCreateTool, ghMilestoneCreateArgs } from '../src/tools/forge-milestone-create';
import { forgeMilestoneEditTool, ghMilestoneEditArgs, milestoneEditFields } from '../src/tools/forge-milestone-edit';
import { forgeIssueEditTool, ghIssueEditArgs } from '../src/tools/forge-issue-edit';
import { forgeIssueCreateTool } from '../src/tools/forge-issue-create';
import { toolAccess } from '../src/mcp/adapter';
import { API, HOST, ctx, exampleRepo, withForgejo } from './forgejo-helpers';

const ms = (id: number, title: string, state = 'open'): Milestone => ({
  id,
  title,
  state,
  open: 0,
  closed: 0,
  description: '',
});

const FJ_MILESTONES = [
  { id: 3, title: 'v1.0', state: 'open', due_on: '2027-01-31T00:00:00Z', open_issues: 2, closed_issues: 5, description: 'First release\nmore' },
  { id: 4, title: 'v0.9', state: 'closed', due_on: null, open_issues: 0, closed_issues: 7, description: '' },
];

const GH_MILESTONES = [
  { number: 1, title: 'v1.0', state: 'open', due_on: '2027-01-31T08:00:00Z', open_issues: 1, closed_issues: 2, description: 'Ship it', html_url: 'https://github.com/a/b/milestone/1' },
  { number: 2, title: 'Backlog', state: 'open', due_on: null, open_issues: 9, closed_issues: 0, description: null },
];

describe('milestones — pure helpers', () => {
  it('normalizes both APIs to one shape', () => {
    const fj = normalizeForgejoMilestone(FJ_MILESTONES[0], `${HOST}/acme/widgets`);
    expect(fj).toEqual({
      id: 3,
      title: 'v1.0',
      state: 'open',
      due: '2027-01-31',
      open: 2,
      closed: 5,
      description: 'First release\nmore',
      url: `${HOST}/acme/widgets/milestone/3`,
    });
    const gh = normalizeGhMilestone(GH_MILESTONES[1]);
    expect(gh.id).toBe(2);
    expect(gh.due).toBeUndefined();
    expect(gh.description).toBe('');
  });

  it('formats one line with the description head', () => {
    expect(formatMilestoneLine(normalizeForgejoMilestone(FJ_MILESTONES[0]))).toBe(
      '#3 v1.0 [open] due 2027-01-31  open 2 / closed 5  — First release'
    );
    expect(formatMilestoneLine(ms(9, 'x'))).toBe('#9 x [open] no due date  open 0 / closed 0');
    expect(descriptionHead('\n  ' + 'a'.repeat(100))).toHaveLength(80);
  });

  it('resolves title, case-insensitive title, id, #id and none', () => {
    const list = [ms(3, 'v1.0'), ms(4, 'Backlog')];
    expect(matchMilestone('v1.0', list, 'a/b')).toEqual({ kind: 'set', id: 3, title: 'v1.0' });
    expect(matchMilestone('backlog', list, 'a/b')).toEqual({ kind: 'set', id: 4, title: 'Backlog' });
    expect(matchMilestone('4', list, 'a/b')).toEqual({ kind: 'set', id: 4, title: 'Backlog' });
    expect(matchMilestone('#3', list, 'a/b')).toEqual({ kind: 'set', id: 3, title: 'v1.0' });
    expect(matchMilestone('None', list, 'a/b')).toEqual({ kind: 'clear' });
    expect(matchMilestone('none', list, 'a/b', false).kind).toBe('error');
  });

  it('prefers an exact title over an id', () => {
    const list = [ms(1, '2'), ms(2, 'other')];
    expect(matchMilestone('2', list, 'a/b')).toEqual({ kind: 'set', id: 1, title: '2' });
  });

  it('reports no match and ambiguous matches clearly', () => {
    const none = matchMilestone('v2', [ms(3, 'v1.0')], 'a/b');
    expect(none).toEqual({ kind: 'error', message: '✗ No milestone "v2" in a/b (known: #3 v1.0).' });
    expect(matchMilestone('v2', [], 'a/b')).toEqual({
      kind: 'error',
      message: '✗ No milestone "v2" in a/b (the repo has no milestones).',
    });
    const amb = matchMilestone('Sprint', [ms(5, 'sprint', 'closed'), ms(6, 'SPRINT')], 'a/b');
    expect(amb).toEqual({
      kind: 'error',
      message: '✗ Milestone "Sprint" is ambiguous in a/b: #5 [closed], #6 [open] — pass the id.',
    });
  });

  it('parses due dates', () => {
    expect(parseDue('2027-01-31')).toEqual({ ok: true, value: '2027-01-31T00:00:00Z' });
    expect(parseDue('2027-01-31T12:30:00+02:00')).toEqual({ ok: true, value: '2027-01-31T10:30:00Z' });
    expect(parseDue('none')).toEqual({ ok: true, value: null });
    expect(parseDue('tomorrow').ok).toBe(false);
    expect(parseDue('2027-02-30').ok).toBe(false);
  });

  it('validates edit fields', () => {
    expect(milestoneEditFields({})).toContain('nothing to update');
    expect(milestoneEditFields({ title: ' ' })).toContain('must not be empty');
    expect(milestoneEditFields({ title: '42' })).toContain('clash');
    expect(milestoneEditFields({ due: 'soon' })).toContain('due must be');
    expect(milestoneEditFields({ title: ' v2 ', state: 'closed', due: 'none' })).toEqual({
      title: 'v2',
      state: 'closed',
      due_on: null,
    });
  });

  it('classifies list as read-only and create/edit as mutating', () => {
    expect(toolAccess('forge_milestone_list')).toBe('read-only');
    expect(toolAccess('forge_milestone_create')).toBe('mutating');
    expect(toolAccess('forge_milestone_edit')).toBe('mutating');
  });
});

describe('milestones — Forgejo', () => {
  const MS_URL = `${API}/milestones?state=all&limit=50&page=1`;
  const route = (req: { method: string; url: string }) => {
    if (req.method === 'GET' && req.url === MS_URL) return { json: FJ_MILESTONES };
    if (req.method === 'GET' && req.url === `${API}/milestones?state=open&limit=50&page=1`) {
      return { json: [FJ_MILESTONES[0]] };
    }
    if (req.method === 'GET' && req.url === `${API}/issues?state=all&type=issues&milestones=3&limit=50&page=1`) {
      return { json: [{ number: 11, state: 'open', title: 'Do it', labels: [{ name: 'feature' }] }] };
    }
    if (req.method === 'POST' && req.url === `${API}/milestones`) {
      return { status: 201, json: { id: 8, title: 'v2.0', state: 'open', due_on: '2027-06-30T00:00:00Z' } };
    }
    if (req.method === 'PATCH' && req.url === `${API}/milestones/3`) return { json: { id: 3 } };
    if (req.method === 'PATCH' && req.url === `${API}/issues/7`) {
      return { json: { number: 7, html_url: `${HOST}/acme/widgets/issues/7` } };
    }
    if (req.method === 'GET' && req.url.startsWith(`${API}/labels`)) return { json: [] };
    if (req.method === 'POST' && req.url === `${API}/issues`) {
      return { status: 201, json: { number: 12, title: 'New', html_url: `${HOST}/acme/widgets/issues/12` } };
    }
    return undefined;
  };

  it('lists open milestones by default', async () => {
    const dir = exampleRepo();
    await withForgejo(route, async () => {
      const out = await forgeMilestoneListTool.execute({}, ctx(dir));
      expect(out).toBe(
        '[forgejo] acme/widgets — 1 milestone(s) (open)\n  #3 v1.0 [open] due 2027-01-31  open 2 / closed 5  — First release'
      );
    });
  });

  it('lists the issues of one milestone', async () => {
    const dir = exampleRepo();
    await withForgejo(route, async () => {
      const out = String(await forgeMilestoneListTool.execute({ milestone: 'v1.0' }, ctx(dir)));
      expect(out).toContain('#3 v1.0 [open]');
      expect(out).toContain('1 issue(s) (all)');
      expect(out).toContain('#11 [open] Do it [feature]');
    });
  });

  it('creates a milestone with a due date', async () => {
    const dir = exampleRepo();
    await withForgejo(route, async (calls) => {
      const out = await forgeMilestoneCreateTool.execute(
        { title: 'v2.0', description: 'Next', due: '2027-06-30' },
        ctx(dir)
      );
      const post = calls.find((c) => c.method === 'POST')!;
      expect(post.body).toEqual({ title: 'v2.0', description: 'Next', due_on: '2027-06-30T00:00:00Z' });
      expect(out).toBe(`[forgejo] ✓ Created milestone #8 v2.0 (due 2027-06-30)  ${HOST}/acme/widgets/milestone/8`);
    });
  });

  it('refuses a duplicate title', async () => {
    const dir = exampleRepo();
    await withForgejo(route, async (calls) => {
      const out = String(await forgeMilestoneCreateTool.execute({ title: 'V0.9' }, ctx(dir)));
      expect(out).toContain('already exists in acme/widgets as #4 [closed]');
      expect(calls.some((c) => c.method === 'POST')).toBe(false);
    });
  });

  it('edits state and due date by title', async () => {
    const dir = exampleRepo();
    await withForgejo(route, async (calls) => {
      const out = await forgeMilestoneEditTool.execute(
        { milestone: 'v1.0', state: 'closed', due: '2027-02-01' },
        ctx(dir)
      );
      const patch = calls.find((c) => c.method === 'PATCH')!;
      expect(patch.url).toBe(`${API}/milestones/3`);
      expect(patch.body).toEqual({ due_on: '2027-02-01T00:00:00Z', state: 'closed' });
      expect(out).toBe('[forgejo] ✓ Milestone #3 v1.0 updated (due, state)');
    });
  });

  it('refuses to clear a due date and to rename onto another title', async () => {
    const dir = exampleRepo();
    await withForgejo(route, async (calls) => {
      expect(String(await forgeMilestoneEditTool.execute({ milestone: '3', due: 'none' }, ctx(dir)))).toContain(
        'cannot clear a due date'
      );
      expect(String(await forgeMilestoneEditTool.execute({ milestone: '3', title: 'v0.9' }, ctx(dir)))).toContain(
        'already exists in acme/widgets as #4'
      );
      expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
    });
  });

  it('reports an unknown milestone on edit', async () => {
    const dir = exampleRepo();
    await withForgejo(route, async () => {
      const out = await forgeMilestoneEditTool.execute({ milestone: 'v9', state: 'closed' }, ctx(dir));
      expect(out).toBe('[forgejo] ✗ No milestone "v9" in acme/widgets (known: #3 v1.0, #4 v0.9).');
    });
  });

  it('sets and clears the milestone of an issue', async () => {
    const dir = exampleRepo();
    await withForgejo(route, async (calls) => {
      const set = await forgeIssueEditTool.execute({ issue: 7, milestone: 'v1.0' }, ctx(dir));
      expect(calls.filter((c) => c.method === 'PATCH')[0]!.body).toEqual({ milestone: 3 });
      expect(set).toBe(`[forgejo] ✓ Issue #7 updated (milestone: v1.0)  ${HOST}/acme/widgets/issues/7`);

      const clear = await forgeIssueEditTool.execute({ issue: 7, milestone: 'none' }, ctx(dir));
      expect(calls.filter((c) => c.method === 'PATCH')[1]!.body).toEqual({ milestone: 0 });
      expect(clear).toContain('updated (milestone: none)');
    });
  });

  it('does not edit the issue when the milestone is unknown', async () => {
    const dir = exampleRepo();
    await withForgejo(route, async (calls) => {
      const out = String(await forgeIssueEditTool.execute({ issue: 7, title: 'T', milestone: 'nope' }, ctx(dir)));
      expect(out).toContain('No milestone "nope"');
      expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
    });
  });

  it('creates an issue in a milestone', async () => {
    const dir = exampleRepo();
    await withForgejo(route, async (calls) => {
      const out = String(await forgeIssueCreateTool.execute({ title: 'New', milestone: '3' }, ctx(dir)));
      const post = calls.find((c) => c.method === 'POST')!;
      expect(post.body).toEqual({ title: 'New', body: '', milestone: 3 });
      expect(out).toContain('✓ Created #12 [milestone: v1.0] New');
    });
  });

  it('creates no issue when the milestone is unknown', async () => {
    const dir = exampleRepo();
    await withForgejo(route, async (calls) => {
      const out = String(await forgeIssueCreateTool.execute({ title: 'New', milestone: 'v7' }, ctx(dir)));
      expect(out).toBe('[forgejo] ✗ Issue not created — No milestone "v7" in acme/widgets (known: #3 v1.0, #4 v0.9).');
      expect(calls.some((c) => c.method === 'POST')).toBe(false);
    });
  });
});

describe('milestones — GitHub', () => {
  const gh = { backend: 'github', repo: 'a/b' } as const;
  beforeEach(() => runGhMock.mockReset());

  it('lists milestones with the state filter', async () => {
    runGhMock.mockResolvedValueOnce(JSON.stringify(GH_MILESTONES));
    const out = await forgeMilestoneListTool.execute({ ...gh, state: 'all' }, ctx('/tmp'));
    expect(runGhMock.mock.calls[0]![0]).toEqual(['api', 'repos/a/b/milestones?state=all&per_page=100']);
    expect(out).toBe(
      '[github] a/b — 2 milestone(s) (all)\n' +
        '  #1 v1.0 [open] due 2027-01-31  open 1 / closed 2  — Ship it\n' +
        '  #2 Backlog [open] no due date  open 9 / closed 0'
    );
  });

  it('lists the issues of one milestone without pull requests', async () => {
    runGhMock
      .mockResolvedValueOnce(JSON.stringify(GH_MILESTONES))
      .mockResolvedValueOnce(
        JSON.stringify([
          { number: 4, state: 'closed', title: 'Fix', labels: [{ name: 'bug' }] },
          { number: 5, state: 'open', title: 'A PR', labels: [], pull_request: {} },
        ])
      );
    const out = String(await forgeMilestoneListTool.execute({ ...gh, milestone: 'backlog' }, ctx('/tmp')));
    expect(runGhMock.mock.calls[1]![0]).toEqual(['api', 'repos/a/b/issues?milestone=2&state=all&per_page=100']);
    expect(out).toContain('1 issue(s) (all)');
    expect(out).toContain('#4 [closed] Fix [bug]');
    expect(out).not.toContain('A PR');
  });

  it('builds create and edit arguments', () => {
    expect(ghMilestoneCreateArgs('a/b', { title: 'v2', description: '@file', due_on: '2027-01-01T00:00:00Z' })).toEqual([
      'api', '--method', 'POST', 'repos/a/b/milestones',
      '-f', 'title=v2', '-f', 'description=@file', '-f', 'due_on=2027-01-01T00:00:00Z',
    ]);
    expect(ghMilestoneEditArgs('a/b', 1, { due_on: null, state: 'closed' })).toEqual([
      'api', '--method', 'PATCH', 'repos/a/b/milestones/1', '-F', 'due_on=null', '-f', 'state=closed',
    ]);
    expect(ghIssueEditArgs('a/b', 5, { milestone: 2 })).toEqual([
      'api', '--method', 'PATCH', 'repos/a/b/issues/5', '-F', 'milestone=2',
    ]);
    expect(ghIssueEditArgs('a/b', 5, { milestone: null })).toEqual([
      'api', '--method', 'PATCH', 'repos/a/b/issues/5', '-F', 'milestone=null',
    ]);
  });

  it('creates a milestone', async () => {
    runGhMock
      .mockResolvedValueOnce(JSON.stringify(GH_MILESTONES))
      .mockResolvedValueOnce(JSON.stringify({ number: 3, title: 'v2', state: 'open', html_url: 'https://github.com/a/b/milestone/3' }));
    const out = await forgeMilestoneCreateTool.execute({ ...gh, title: 'v2' }, ctx('/tmp'));
    expect(runGhMock.mock.calls[1]![0]).toEqual(['api', '--method', 'POST', 'repos/a/b/milestones', '-f', 'title=v2']);
    expect(out).toBe('[github] ✓ Created milestone #3 v2  https://github.com/a/b/milestone/3');
  });

  it('edits a milestone and clears its due date', async () => {
    runGhMock.mockResolvedValueOnce(JSON.stringify(GH_MILESTONES)).mockResolvedValueOnce('{}');
    const out = await forgeMilestoneEditTool.execute({ ...gh, milestone: 'v1.0', due: 'none' }, ctx('/tmp'));
    expect(runGhMock.mock.calls[1]![0]).toEqual(['api', '--method', 'PATCH', 'repos/a/b/milestones/1', '-F', 'due_on=null']);
    expect(out).toBe('[github] ✓ Milestone #1 v1.0 updated (due)');
  });

  it('sets the milestone of an issue by title', async () => {
    runGhMock
      .mockResolvedValueOnce(JSON.stringify(GH_MILESTONES))
      .mockResolvedValueOnce(JSON.stringify({ html_url: 'https://github.com/a/b/issues/5' }));
    const out = await forgeIssueEditTool.execute({ ...gh, issue: 5, milestone: 'Backlog' }, ctx('/tmp'));
    expect(runGhMock.mock.calls[1]![0]).toEqual(['api', '--method', 'PATCH', 'repos/a/b/issues/5', '-F', 'milestone=2']);
    expect(out).toBe('[github] ✓ Issue #5 updated (milestone: Backlog)  https://github.com/a/b/issues/5');
  });

  it('clears the milestone without listing milestones', async () => {
    runGhMock.mockResolvedValueOnce('{}');
    const out = await forgeIssueEditTool.execute({ ...gh, issue: 5, milestone: 'none' }, ctx('/tmp'));
    expect(runGhMock.mock.calls).toHaveLength(1);
    expect(runGhMock.mock.calls[0]![0]).toEqual(['api', '--method', 'PATCH', 'repos/a/b/issues/5', '-F', 'milestone=null']);
    expect(out).toBe('[github] ✓ Issue #5 updated (milestone: none)');
  });

  it('creates an issue in a milestone', async () => {
    runGhMock
      .mockResolvedValueOnce(JSON.stringify(GH_MILESTONES))
      .mockResolvedValueOnce(JSON.stringify({ number: 9, title: 'New', html_url: 'https://github.com/a/b/issues/9' }));
    const out = String(await forgeIssueCreateTool.execute({ ...gh, title: 'New', milestone: 'v1.0' }, ctx('/tmp')));
    expect(runGhMock.mock.calls[1]![0]).toEqual([
      'api', 'repos/a/b/issues', '-f', 'title=New', '-f', 'body=', '-F', 'milestone=1',
    ]);
    expect(out).toContain('[milestone: v1.0]');
  });

  it('refuses milestones on GitLab', async () => {
    const out = await forgeMilestoneListTool.execute({ backend: 'gitlab', repo: 'g/p' }, ctx('/tmp'));
    expect(out).toContain('not supported on GitLab');
    const edit = await forgeIssueEditTool.execute({ backend: 'gitlab', repo: 'g/p', issue: 1, milestone: 'x' }, ctx('/tmp'));
    expect(edit).toContain('not supported on GitLab');
  });
});
