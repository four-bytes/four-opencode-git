// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// #145 — end-to-end through the MCP server: a self-hosted GitLab repo with an
// EMPTY secrets.env and only `.local/opencode/gitlab-scale.token` must detect
// GitLab and run issue create, label list and MR create with that token, only
// against the origin host.

import { afterAll, afterEach, beforeAll, describe, expect, test, mock } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildMcpServer } from '../src/mcp/server';

const HOST = 'https://gitlab.scale.sc';
const REMOTE = 'git@gitlab.scale.sc:session-v2/session-mfa-gate.git';
const PROJECT = 'session-v2%2Fsession-mfa-gate';
const API = `${HOST}/api/v4/projects/${PROJECT}`;
const TOKEN = 'glpat-e2e-repo-token';
const realFetch = globalThis.fetch;

let previousGitUtils: Record<string, unknown>;
let savedXdg: string | undefined;
let savedLegacy: string | undefined;
let savedForgeEnv: Record<string, string | undefined> = {};

beforeAll(() => {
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

afterEach(() => {
  globalThis.fetch = realFetch;
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
  if (savedLegacy === undefined) delete process.env.FOUR_GIT_LEGACY_TOOLS;
  else process.env.FOUR_GIT_LEGACY_TOOLS = savedLegacy;
  for (const [key, value] of Object.entries(savedForgeEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

interface Call {
  url: string;
  method: string;
  token: string | undefined;
  body: any;
}

function repoWithRepoToken(): string {
  const repo = mkdtempSync(join(tmpdir(), 'gl-e2e-repo-'));
  Bun.spawnSync(['git', 'init', '-q'], { cwd: repo });
  Bun.spawnSync(['git', 'remote', 'add', 'origin', REMOTE], { cwd: repo });
  const dir = join(repo, '.local', 'opencode');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'gitlab-scale.token');
  writeFileSync(file, `${TOKEN}\n`);
  chmodSync(file, 0o600);
  return repo;
}

function emptySecretsXdg(): string {
  const xdg = mkdtempSync(join(tmpdir(), 'gl-e2e-xdg-'));
  mkdirSync(join(xdg, 'four-git'));
  writeFileSync(join(xdg, 'four-git', 'secrets.env'), '');
  chmodSync(join(xdg, 'four-git', 'secrets.env'), 0o600);
  return xdg;
}

function stubGitlabFetch(): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? 'GET';
    const token = (init?.headers as Record<string, string> | undefined)?.['PRIVATE-TOKEN'];
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url: u, method, token, body });

    // Credential-free endpoint probe (must not be needed when the token file exists).
    if (u.endsWith('/api/v1/version')) return new Response('', { status: 404 });
    if (u.endsWith('/api/v4/version')) {
      return new Response(JSON.stringify({ version: '17.0.0' }), { status: 200 });
    }

    if (method === 'GET' && u === `${API}/labels?per_page=100&page=1`) {
      return Response.json([{ name: 'bug', color: '#ff0000', description: 'Bug' }]);
    }
    if (method === 'POST' && u === `${API}/issues`) {
      return Response.json({
        iid: 56,
        title: 'MCP issue',
        web_url: `${HOST}/session-v2/session-mfa-gate/-/issues/56`,
      });
    }
    if (method === 'POST' && u === `${API}/merge_requests`) {
      return Response.json({
        iid: 7,
        title: 'MCP MR',
        web_url: `${HOST}/session-v2/session-mfa-gate/-/merge_requests/7`,
      });
    }
    return Response.json({ message: 'unexpected request' }, { status: 500 });
  }) as unknown as typeof fetch;
  return calls;
}

async function connect(root: string) {
  const built = buildMcpServer({ root, readOnly: false });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await built.server.connect(serverTransport);
  const client = new Client({ name: 'four-git-mcp-gitlab-e2e', version: '0.0.0' });
  await client.connect(clientTransport);
  return {
    client,
    built,
    async close() {
      await client.close();
      await built.server.close();
    },
    async text(result: Awaited<ReturnType<Client['callTool']>>): Promise<string> {
      return (result.content as { type: string; text: string }[])[0]!.text;
    },
  };
}

describe('MCP self-hosted GitLab with only a repo token file (#145)', () => {
  test('issue create, label list and MR create use the origin host and repo token', async () => {
    savedXdg = process.env.XDG_CONFIG_HOME;
    savedLegacy = process.env.FOUR_GIT_LEGACY_TOOLS;
    savedForgeEnv = {};
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('GITLAB_') || key.startsWith('FORGEJO_')) {
        savedForgeEnv[key] = process.env[key];
        delete process.env[key];
      }
    }
    process.env.XDG_CONFIG_HOME = emptySecretsXdg();
    delete process.env.FOUR_GIT_LEGACY_TOOLS;

    const repo = repoWithRepoToken();
    const calls = stubGitlabFetch();
    const conn = await connect(repo);
    try {
      expect(conn.built.registered).toContain('forge_issue_create');
      expect(conn.built.registered).toContain('forge_label_list');
      expect(conn.built.registered).toContain('forge_pr_create');

      const created = await conn.client.callTool({
        name: 'forge_issue_create',
        arguments: { title: '[FEAT] MCP issue', body: 'Body', labels: 'bug' },
      });
      expect(created.isError).toBeUndefined();
      expect(await conn.text(created)).toContain('[gitlab] ✓ Created #56');

      const labels = await conn.client.callTool({ name: 'forge_label_list', arguments: {} });
      expect(labels.isError).toBeUndefined();
      expect(await conn.text(labels)).toContain('LABELS — session-v2/session-mfa-gate [gitlab]');
      expect(await conn.text(labels)).toContain('bug  #ff0000');

      const mr = await conn.client.callTool({
        name: 'forge_pr_create',
        arguments: { title: 'MCP MR', head: 'feat/x', base: 'main' },
      });
      expect(mr.isError).toBeUndefined();
      expect(await conn.text(mr)).toContain('[gitlab] MR !7 created');
    } finally {
      await conn.close();
    }

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${API}/labels?per_page=100&page=1`,
      `POST ${API}/issues`,
      `GET ${API}/labels?per_page=100&page=1`,
      `POST ${API}/merge_requests`,
    ]);
    expect(calls.every((c) => c.token === TOKEN)).toBe(true);
    expect(calls.every((c) => c.url.startsWith(`${HOST}/api/v4/`))).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/version'))).toBe(false);
    expect(calls[1]!.body).toEqual({
      title: '[FEAT] MCP issue',
      description: 'Body',
      labels: 'bug',
    });
    expect(calls[3]!.body).toEqual({
      title: 'MCP MR',
      source_branch: 'feat/x',
      target_branch: 'main',
      description: '',
    });
  });
});
