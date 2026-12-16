// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// forge_workflow_dispatch (#120): Forgejo through a mocked fetch, GitHub through
// a mocked runGh, plus argument validation and the read-only boundary.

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
  dispatchArgError,
  forgeWorkflowDispatchTool,
  ghDispatchArgs,
} from '../src/tools/forge-workflow-dispatch';
import { toolAccess } from '../src/mcp/adapter';
import { API, HOST, ctx, exampleRepo, withForgejo } from './forgejo-helpers';

describe('forge_workflow_dispatch — arguments', () => {
  it('accepts a workflow file name, a ref and simple input names', () => {
    expect(dispatchArgError('demo-image.yml', 'main', { deploy: 'shop' })).toBeNull();
    expect(dispatchArgError('ci.yaml', undefined, {})).toBeNull();
  });

  it('rejects a path, an empty ref and odd input names', () => {
    expect(dispatchArgError('../x.yml', 'main', {})).toContain('workflow file name');
    expect(dispatchArgError('demo-image', 'main', {})).toContain('workflow file name');
    expect(dispatchArgError('a.yml', ' ', {})).toContain('ref must be');
    expect(dispatchArgError('a.yml', 'main', { 'a]b': 'x' })).toContain('invalid input name');
  });

  it('is classified as mutating, so read-only MCP mode withholds it', () => {
    expect(toolAccess('forge_workflow_dispatch')).toBe('mutating');
  });

  it('reports GitLab as not supported', async () => {
    const out = await forgeWorkflowDispatchTool.execute(
      { workflow: 'a.yml', backend: 'gitlab', repo: 'g/p' },
      ctx('/tmp')
    );
    expect(out).toContain('not supported');
  });
});

describe('forge_workflow_dispatch — Forgejo', () => {
  it('POSTs ref + inputs and reports the returned run', async () => {
    const dir = exampleRepo();
    await withForgejo(
      (req) =>
        req.method === 'POST' && req.url === `${API}/actions/workflows/demo-image.yml/dispatches`
          ? { status: 201, json: { id: 4711, run_number: 42, jobs: ['build'] } }
          : undefined,
      async (calls) => {
        const out = await forgeWorkflowDispatchTool.execute(
          { workflow: 'demo-image.yml', ref: 'main', inputs: { deploy: 'shop' } },
          ctx(dir)
        );
        expect(calls).toHaveLength(1);
        expect(calls[0]!.body).toEqual({ ref: 'main', inputs: { deploy: 'shop' }, return_run_info: true });
        expect(out).toContain('✓ Dispatched demo-image.yml on main (acme/widgets)');
        expect(out).toContain('deploy=shop');
        expect(out).toContain('id 4711 · #42');
        expect(out).toContain(`${HOST}/acme/widgets/actions/runs/42`);
      }
    );
  });

  it('uses the default branch when no ref is given and says when no run came back', async () => {
    const dir = exampleRepo();
    await withForgejo(
      (req) => {
        if (req.method === 'GET' && req.url === API) return { json: { default_branch: 'trunk' } };
        if (req.method === 'POST') return { status: 204, json: null };
        return undefined;
      },
      async (calls) => {
        const out = await forgeWorkflowDispatchTool.execute({ workflow: 'ci.yml' }, ctx(dir));
        expect(calls.map((c) => c.method)).toEqual(['GET', 'POST']);
        expect(calls[1]!.body.ref).toBe('trunk');
        expect(calls[1]!.body.inputs).toEqual({});
        expect(out).toContain('on trunk');
        expect(out).toContain('returned no run id');
        expect(out).toContain(`${HOST}/acme/widgets/actions?workflow=ci.yml`);
      }
    );
  });

  it('maps a 403 to a failure line that names the token scope', async () => {
    const dir = exampleRepo();
    await withForgejo(
      (req) => (req.method === 'POST' ? { status: 403, json: { message: 'token scope' } } : undefined),
      async () => {
        const out = String(
          await forgeWorkflowDispatchTool.execute({ workflow: 'ci.yml', ref: 'main' }, ctx(dir))
        );
        expect(out.startsWith('✗ Dispatch of ci.yml on main failed (HTTP 403')).toBe(true);
        expect(out).toContain('write:repository');
      }
    );
  });
});

describe('forge_workflow_dispatch — GitHub', () => {
  beforeEach(() => runGhMock.mockReset());

  it('builds raw-string field flags with nested inputs', () => {
    expect(ghDispatchArgs('a/b', 'ci.yml', 'main', { deploy: 'shop', note: 'x=y' }, true)).toEqual([
      'api',
      '--method',
      'POST',
      'repos/a/b/actions/workflows/ci.yml/dispatches',
      '-f',
      'ref=main',
      '-f',
      'inputs[deploy]=shop',
      '-f',
      'inputs[note]=x=y',
      '-F',
      'return_run_details=true',
    ]);
  });

  it('reports the run id and link GitHub returns', async () => {
    runGhMock.mockResolvedValueOnce(
      JSON.stringify({
        workflow_run_id: 99,
        run_url: 'https://api.github.com/repos/a/b/actions/runs/99',
        html_url: 'https://github.com/a/b/actions/runs/99',
      })
    );
    const out = await forgeWorkflowDispatchTool.execute(
      { workflow: 'ci.yml', ref: 'main', inputs: { deploy: 'shop' }, backend: 'github', repo: 'a/b' },
      ctx('/tmp')
    );
    expect(runGhMock).toHaveBeenCalledTimes(1);
    expect(out).toContain('[github] ✓ Dispatched ci.yml on main (a/b)');
    expect(out).toContain('id 99  https://github.com/a/b/actions/runs/99');
  });

  it('reads the default branch, and retries without run details when the host rejects the field', async () => {
    runGhMock
      .mockResolvedValueOnce('develop')
      .mockRejectedValueOnce(new Error('gh exited with code 1: "return_run_details" is not a permitted key. (HTTP 422)'))
      .mockResolvedValueOnce('');
    const out = await forgeWorkflowDispatchTool.execute(
      { workflow: 'ci.yml', backend: 'github', repo: 'a/b' },
      ctx('/tmp')
    );
    expect(runGhMock).toHaveBeenCalledTimes(3);
    expect(runGhMock.mock.calls[0]![0]).toEqual(['api', 'repos/a/b', '--jq', '.default_branch']);
    expect(runGhMock.mock.calls[2]![0]).not.toContain('return_run_details=true');
    expect(out).toContain('on develop');
    expect(out).toContain('returned no run id');
    expect(out).toContain('https://github.com/a/b/actions/workflows/ci.yml');
  });

  it('surfaces any other gh failure as an error', async () => {
    runGhMock.mockRejectedValueOnce(new Error('Resource not found: HTTP 404'));
    const out = String(
      await forgeWorkflowDispatchTool.execute(
        { workflow: 'ci.yml', ref: 'main', backend: 'github', repo: 'a/b' },
        ctx('/tmp')
      )
    );
    expect(out.startsWith('Error dispatching workflow:')).toBe(true);
    expect(runGhMock).toHaveBeenCalledTimes(1);
  });
});
