// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// MCP adapter + server (#95): tools/list, two read tools against a throwaway
// git repo, and the read-only boundary (a mutating tool must be absent, not
// merely rejected). Runs offline through the SDK's in-memory transport.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { gitStatusTool } from '../src/tools/git-status';
import { gitDiffTool } from '../src/tools/git-diff';
import {
  McpConfigError,
  selectTools,
  toCallToolResult,
  toInputSchema,
  withDirectoryArg,
} from '../src/mcp/adapter';
import { tool } from '@opencode-ai/plugin';
import { main } from '../src/mcp';
import { parseArgs, USAGE } from '../src/mcp/args';
import type { RootFs } from '../src/mcp/args';
import { buildMcpServer } from '../src/mcp/server';

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'four-git-mcp-'));
  git(dir, 'init', '--quiet', '--initial-branch=main');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'config', 'user.name', 'MCP Test');
  writeFileSync(join(dir, 'tracked.txt'), 'first line\n');
  git(dir, 'add', 'tracked.txt');
  git(dir, 'commit', '--quiet', '-m', 'init');
  return dir;
}

async function connect(options: { root: string; readOnly: boolean }) {
  const built = buildMcpServer(options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await built.server.connect(serverTransport);

  const client = new Client({ name: 'four-git-mcp-test', version: '0.0.0' });
  await client.connect(clientTransport);

  return {
    client,
    built,
    async close() {
      await client.close();
      await built.server.close();
    },
  };
}

let repo: string;
const ORIGINAL_LEGACY = process.env.FOUR_GIT_LEGACY_TOOLS;

beforeAll(() => {
  // Always-on profile only; the legacy profile is asserted separately.
  delete process.env.FOUR_GIT_LEGACY_TOOLS;
  repo = makeRepo();
});

afterAll(() => {
  if (ORIGINAL_LEGACY === undefined) delete process.env.FOUR_GIT_LEGACY_TOOLS;
  else process.env.FOUR_GIT_LEGACY_TOOLS = ORIGINAL_LEGACY;
  rmSync(repo, { recursive: true, force: true });
});

describe('mcp adapter', () => {
  test('toInputSchema keeps arg descriptions and leaves optional fields out of required', () => {
    const schema = toInputSchema(gitStatusTool) as {
      type?: string;
      required?: string[];
      properties?: Record<string, { description?: string }>;
    };

    expect(schema.type).toBe('object');
    expect(schema.$schema).toBeUndefined();
    // Descriptions survive only because schema and converter share one zod instance.
    expect(schema.properties?.verbose?.description).toContain('changed paths');
    expect(schema.properties?.refs?.description).toBeTruthy();
    expect(schema.required ?? []).not.toContain('verbose');
    expect(schema.required ?? []).not.toContain('directory');
  });

  test('toCallToolResult maps a string result to one text block', () => {
    expect(toCallToolResult('plain output')).toEqual({
      content: [{ type: 'text', text: 'plain output' }],
    });
  });

  test('toCallToolResult keeps only output — title, metadata and attachments are dropped', () => {
    const mapped = toCallToolResult({
      title: 'a title',
      output: 'the output',
      metadata: { anything: true },
      attachments: [{ type: 'file', mime: 'text/plain', url: 'file:///tmp/x' }],
    });

    expect(mapped).toEqual({ content: [{ type: 'text', text: 'the output' }] });
  });

  test('selectTools throws on an unclassified tool instead of defaulting it to read-only', () => {
    const registry = { brand_new_tool: gitStatusTool } as unknown as Record<
      string,
      typeof gitStatusTool
    >;
    expect(() => selectTools(registry as never, { readOnly: true })).toThrow(McpConfigError);
  });
});

describe('mcp server over an in-memory transport', () => {
  test('read-only mode lists tools byte-identically and withholds every mutating tool', async () => {
    const conn = await connect({ root: repo, readOnly: true });
    try {
      const { tools } = await conn.client.listTools();
      const names = tools.map((tool) => tool.name);

      expect(names).toContain('git_status');
      expect(names).toContain('git_diff');
      expect(names).toContain('forge_pr_threads');
      expect(names).not.toContain('forge_ci_retry');
      expect(names.length).toBe(20);
      expect(conn.built.skipped.length).toBe(30);

      // Absent from tools/list, not merely rejected at call time.
      for (const mutating of [
        'forge_issue_create',
        'gh_pr_comment',
        'forge_pr_merge',
        'forge_pr_resolve_thread',
        'forge_pr_reply_thread',
        'forge_workflow_dispatch',
        'git_fetch',
        'git_pull',
        'git_branch',
        'git_worktree',
        'forge_branch_cleanup',
        'git_commit',
        'git_merge',
        'git_push',
        'git_post_merge_cleanup',
      ]) {
        expect(names).not.toContain(mutating);
      }

      const status = tools.find((tool) => tool.name === 'git_status');
      expect(status?.inputSchema.type).toBe('object');
      expect(status?.description).toContain('Repo orientation');
    } finally {
      await conn.close();
    }
  });

  test('git_status and git_diff answer from --root, not from the server cwd', async () => {
    const conn = await connect({ root: repo, readOnly: true });
    try {
      const status = await conn.client.callTool({ name: 'git_status', arguments: {} });
      const statusText = (status.content as { type: string; text: string }[])[0]!.text;
      // The repo name in the header comes from `ctx.directory`, i.e. from --root.
      expect(statusText).toContain(basename(repo));
      expect(statusText).toContain('branch');

      writeFileSync(join(repo, 'tracked.txt'), 'first line\nsecond line\n');

      // `git_diff` declares staged/file/from/to as *required* in its Zod shape
      // (src/tools/git-diff.ts:145-149) while treating them as optional; empty
      // values are falsy and fall back to `git diff HEAD`. Reported as a finding,
      // not fixed here (#95 is scoped to the MCP surface).
      const diff = await conn.client.callTool({
        name: 'git_diff',
        arguments: { staged: false, file: '', from: '', to: '' },
      });
      const diffText = (diff.content as { type: string; text: string }[])[0]!.text;
      expect(diffText.length).toBeGreaterThan(0);
    } finally {
      await conn.close();
    }
  });

  test(
    'the stdio entry returns real git output for both read tools',
    async () => {
      // A child process, because other test files install process-wide
      // `mock.module('../src/lib/git-utils')` mocks (why: tests/ownership.test.ts).
      const client = new Client({ name: 'four-git-mcp-stdio-test', version: '0.0.0' });
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [join(import.meta.dir, '..', 'src', 'mcp.ts'), '--root', repo],
          stderr: 'pipe',
        }),
      );

      try {
        const status = await client.callTool({ name: 'git_status', arguments: {} });
        const statusText = (status.content as { type: string; text: string }[])[0]!.text;
        expect(statusText).toContain(`REPO — ${basename(repo)}`);
        expect(statusText).toContain('main');

        // Dirty the file here: the previous test writes the same content, but
        // relying on that makes this test fail when run alone (order dependency).
        writeFileSync(join(repo, 'tracked.txt'), 'first line\nsecond line\n');

        const diff = await client.callTool({
          name: 'git_diff',
          arguments: { staged: false, file: '', from: '', to: '' },
        });
        const diffText = (diff.content as { type: string; text: string }[])[0]!.text;
        expect(diffText).toContain('tracked.txt');
        expect(diffText).toContain('(modified)');
      } finally {
        await client.close();
      }
    },
    30000,
  );

  test('--allow-write registers the mutating tools', async () => {
    const conn = await connect({ root: repo, readOnly: false });
    try {
      const { tools } = await conn.client.listTools();
      const names = tools.map((tool) => tool.name);

      expect(names.length).toBe(50);
      for (const name of ['git_fetch', 'git_pull', 'git_branch', 'git_worktree', 'forge_branch_cleanup', 'git_commit', 'git_push', 'git_post_merge_cleanup']) {
        expect(names).toContain(name);
      }
      expect(names).toContain('forge_issue_create');
      expect(names).toContain('gh_pr_comment');
      expect(names).toContain('forge_pr_resolve_thread');
      expect(names).toContain('forge_pr_reply_thread');
      expect(names).toContain('forge_ci_retry');
      expect(conn.built.skipped).toEqual([]);
    } finally {
      await conn.close();
    }
  });

  test('a mutating tool is not callable in read-only mode', async () => {
    const conn = await connect({ root: repo, readOnly: true });
    try {
      for (const name of [
        'forge_issue_create',
        'forge_pr_resolve_thread',
        'forge_pr_reply_thread',
      ]) {
        await expect(
          conn.client.callTool({ name, arguments: { title: 'x' } }),
        ).rejects.toThrow(/Unknown tool/);
      }
    } finally {
      await conn.close();
    }
  });

  test('invalid arguments come back as a tool error, not a crash', async () => {
    const conn = await connect({ root: repo, readOnly: true });
    try {
      await expect(
        conn.client.callTool({ name: 'git_diff', arguments: { staged: 'not-a-boolean' } }),
      ).rejects.toThrow(/Invalid arguments for git_diff/);
    } finally {
      await conn.close();
    }
  });
});

describe('per-call directory argument (#112)', () => {
  let other: string;
  const seen: string[] = [];

  // Stand-in for a forge_* tool: no `directory` arg of its own, echoes ctx.directory.
  const echoTool = tool({
    description: 'echo ctx.directory',
    args: { issue: tool.schema.number().optional() },
    async execute(_args, ctx) {
      seen.push(ctx.directory);
      return ctx.directory;
    },
  });

  async function connectEcho() {
    const built = buildMcpServer({
      root: repo,
      readOnly: true,
      registry: { forge_issue_get: echoTool, git_status: gitStatusTool },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await built.server.connect(serverTransport);
    const client = new Client({ name: 'four-git-mcp-test', version: '0.0.0' });
    await client.connect(clientTransport);
    return {
      client,
      async close() {
        await client.close();
        await built.server.close();
      },
    };
  }

  function text(result: unknown): string {
    return ((result as { content: { text: string }[] }).content[0]!).text;
  }

  beforeAll(() => {
    other = makeRepo();
  });

  afterAll(() => {
    rmSync(other, { recursive: true, force: true });
  });

  test('withDirectoryArg adds an optional directory and keeps an existing one', () => {
    const injected = withDirectoryArg({ type: 'object', properties: {}, required: [] }) as {
      properties: Record<string, { type?: string }>;
      required: string[];
    };
    expect(injected.properties.directory?.type).toBe('string');
    expect(injected.required).not.toContain('directory');

    const own = toInputSchema(gitStatusTool);
    expect(withDirectoryArg(own)).toBe(own);
  });

  test('every listed tool carries an optional directory argument', async () => {
    const conn = await connect({ root: repo, readOnly: false });
    try {
      const { tools } = await conn.client.listTools();
      for (const listed of tools) {
        expect(Object.keys(listed.inputSchema.properties ?? {})).toContain('directory');
        expect(listed.inputSchema.required ?? []).not.toContain('directory');
      }
    } finally {
      await conn.close();
    }
  });

  test('directory overrides --root for a tool without its own directory arg', async () => {
    const conn = await connectEcho();
    try {
      expect(text(await conn.client.callTool({ name: 'forge_issue_get', arguments: {} }))).toBe(repo);
      expect(
        text(
          await conn.client.callTool({ name: 'forge_issue_get', arguments: { directory: other } }),
        ),
      ).toBe(other);
    } finally {
      await conn.close();
    }
  });

  test('a relative directory resolves against --root', async () => {
    const conn = await connectEcho();
    try {
      const relative = join('..', basename(other));
      const result = await conn.client.callTool({
        name: 'forge_issue_get',
        arguments: { directory: relative },
      });
      expect(text(result)).toBe(other);
    } finally {
      await conn.close();
    }
  });

  test('a tool with its own directory arg receives the resolved absolute path', async () => {
    // Stand-in for git_*: declares `directory` itself. No real git call, so the
    // suite-wide git mocks of other test files cannot leak into this assertion.
    const ownDirTool = tool({
      description: 'echo args.directory and ctx.directory',
      args: { directory: tool.schema.string().optional() },
      async execute(args, ctx) {
        return `${String(args.directory)}|${ctx.directory}`;
      },
    });
    const built = buildMcpServer({
      root: repo,
      readOnly: true,
      registry: { git_status: ownDirTool },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await built.server.connect(serverTransport);
    const client = new Client({ name: 'four-git-mcp-test', version: '0.0.0' });
    await client.connect(clientTransport);
    try {
      const result = await client.callTool({
        name: 'git_status',
        arguments: { directory: join('..', basename(other)) },
      });
      expect(text(result)).toBe(`${other}|${other}`);

      // Resolves to --root itself: still rewritten, never passed through raw.
      const dot = await client.callTool({ name: 'git_status', arguments: { directory: '.' } });
      expect(text(dot)).toBe(`${repo}|${repo}`);
    } finally {
      await client.close();
      await built.server.close();
    }
  });

  test('a non-existent directory is rejected before the tool runs', async () => {
    const conn = await connectEcho();
    const before = seen.length;
    try {
      await expect(
        conn.client.callTool({
          name: 'forge_issue_get',
          arguments: { directory: join(repo, 'nope') },
        }),
      ).rejects.toThrow(/not an existing directory/);
      await expect(
        conn.client.callTool({
          name: 'forge_issue_get',
          arguments: { directory: join(repo, 'tracked.txt') },
        }),
      ).rejects.toThrow(/not an existing directory/);
      expect(seen.length).toBe(before);
    } finally {
      await conn.close();
    }
  });
});

describe('mcp cli', () => {
  function capture() {
    const out: string[] = [];
    const err: string[] = [];
    return {
      out,
      err,
      io: { stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text) },
    };
  }

  test('exits 2 with a stderr message when --root is missing', async () => {
    const { io, out, err } = capture();
    expect(await main([], io)).toBe(2);
    expect(out.join('')).toBe('');
    expect(err.join('')).toContain('--root is required');
  });

  test('exits 2 when --root does not exist or is not a directory', async () => {
    const missing = capture();
    expect(await main(['--root', join(repo, 'nope')], missing.io)).toBe(2);
    expect(missing.err.join('')).toContain('does not exist');

    const notADir = capture();
    expect(await main(['--root', join(repo, 'tracked.txt')], notADir.io)).toBe(2);
    expect(notADir.err.join('')).toContain('is not a directory');
  });

  // #114: exists-but-unreadable was only `stat`-checked, so the server started
  // and every call degraded into "config missing" / "not a git repository".
  //
  // #148: the permission case used `test.skipIf(getuid() === 0)` and vanished
  // without a word under root. It is now unconditional: `assertRoot` takes the
  // filesystem accessor, so the denied path is exercised with a fake and the
  // CLI-level exit-2 contract is always covered.
  test('exits 2 when --root exists but cannot be read or searched', async () => {
    const denied: RootFs = {
      statSync: () => ({ isDirectory: () => true }),
      accessSync: () => {
        const error = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
        error.code = 'EACCES';
        throw error;
      },
    };
    const { io, out, err } = capture();
    expect(await main(['--root', join(repo, 'locked')], io, { rootFs: denied })).toBe(2);
    expect(out.join('')).toBe('');
    expect(err.join('')).toContain('permission denied');
    expect(err.join('')).toContain('cannot be accessed');
  });

  // One real-filesystem check stays: the fake above pins the mapping, this one
  // pins that a real chmod-000 directory actually fails the same way. It cannot
  // run as root (root bypasses the mode bits), and it *says so* instead of
  // skipping silently (#148).
  test('exits 2 for a real unreadable directory (skipped with a message as root)', async () => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      console.warn(
        '[skip] running as root: chmod 000 does not deny access; ' +
          'the injected-accessor test above keeps this path covered',
      );
      return;
    }
    const locked = mkdtempSync(join(tmpdir(), 'four-git-mcp-locked-'));
    chmodSync(locked, 0o000);
    try {
      const { io, out, err } = capture();
      expect(await main(['--root', locked], io)).toBe(2);
      expect(out.join('')).toBe('');
      expect(err.join('')).toContain('permission denied');
    } finally {
      chmodSync(locked, 0o700);
      rmSync(locked, { recursive: true, force: true });
    }
  });

  test('rejects unknown flags with exit 2', async () => {
    const { io, err } = capture();
    expect(await main(['--root', repo, '--nope'], io)).toBe(2);
    expect(err.join('')).toContain('Unknown flag: --nope');
  });

  test('--list-tools reports the read-only set and the withheld tools', async () => {
    const { io, out } = capture();
    expect(await main(['--root', repo, '--list-tools'], io)).toBe(0);
    const listing = out.join('');
    expect(listing).toContain('read-only');
    expect(listing).toContain('git_status');
    expect(listing).toContain('Withheld in read-only mode');
    expect(listing).toContain('forge_issue_create');
  });

  test('parseArgs resolves the client profile: flag > FOUR_GIT_CLIENT > opencode', () => {
    expect(parseArgs(['--root', repo], {}).client).toBe('opencode');
    expect(parseArgs(['--root', repo, '--client', 'claude'], {}).client).toBe('claude');
    expect(parseArgs(['--root', repo, '--client=claude'], {}).client).toBe('claude');
    expect(parseArgs(['--root', repo, '--client', 'opencode'], {}).client).toBe('opencode');
    expect(parseArgs(['--root', repo], { FOUR_GIT_CLIENT: 'claude' }).client).toBe('claude');
    expect(parseArgs(['--root', repo], { FOUR_GIT_CLIENT: 'opencode' }).client).toBe('opencode');
    expect(
      parseArgs(['--root', repo, '--client', 'opencode'], { FOUR_GIT_CLIENT: 'claude' }).client
    ).toBe('opencode');
  });

  test('rejects an invalid --client value with exit 2', async () => {
    const separated = capture();
    expect(await main(['--root', repo, '--client', 'nope'], separated.io)).toBe(2);
    expect(separated.out.join('')).toBe('');
    expect(separated.err.join('')).toContain('--client must be claude or opencode');

    const inline = capture();
    expect(await main(['--root', repo, '--client=nope'], inline.io)).toBe(2);
    expect(inline.err.join('')).toContain('--client must be claude or opencode');
  });

  test('rejects an invalid FOUR_GIT_CLIENT with a configuration error, not a path', async () => {
    const original = process.env.FOUR_GIT_CLIENT;
    process.env.FOUR_GIT_CLIENT = 'not-a-client';
    try {
      const { io, out, err } = capture();
      expect(await main(['--root', repo], io)).toBe(2);
      expect(out.join('')).toBe('');
      expect(err.join('')).toContain('FOUR_GIT_CLIENT');
      expect(err.join('')).toContain('claude or opencode');
    } finally {
      if (original === undefined) delete process.env.FOUR_GIT_CLIENT;
      else process.env.FOUR_GIT_CLIENT = original;
    }
  });

  test('USAGE documents --client and FOUR_GIT_CLIENT', () => {
    expect(USAGE).toContain('--client <name>');
    expect(USAGE).toContain('FOUR_GIT_CLIENT');
    expect(USAGE).toContain('.local/<client>/');
  });

  test(
    '--client claude reads .local/claude in a real child process',
    async () => {
      const requests: Array<{ url: string; token: string | undefined }> = [];
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(request) {
          requests.push({
            url: request.url,
            token: request.headers.get('private-token') ?? undefined,
          });
          if (new URL(request.url).pathname.endsWith('/labels')) {
            return Response.json([]);
          }
          return Response.json({ message: 'unexpected request' }, { status: 500 });
        },
      });
      const childRepo = mkdtempSync(join(tmpdir(), 'four-git-mcp-client-'));
      const xdg = mkdtempSync(join(tmpdir(), 'four-git-mcp-client-xdg-'));
      try {
        const base = `http://127.0.0.1:${server.port}`;
        git(childRepo, 'init', '--quiet');
        git(childRepo, 'remote', 'add', 'origin', `${base}/group/proj.git`);

        const claudeDir = join(childRepo, '.local', 'claude');
        const opencodeDir = join(childRepo, '.local', 'opencode');
        mkdirSync(claudeDir, { recursive: true });
        mkdirSync(opencodeDir, { recursive: true });
        const claudeFile = join(claudeDir, 'gitlab-scale.token');
        const opencodeFile = join(opencodeDir, 'gitlab-scale.token');
        writeFileSync(claudeFile, 'glpat-child-claude\n');
        writeFileSync(opencodeFile, 'glpat-child-opencode\n');
        chmodSync(claudeFile, 0o600);
        chmodSync(opencodeFile, 0o600);

        mkdirSync(join(xdg, 'four-git'));
        const secrets = join(xdg, 'four-git', 'secrets.env');
        writeFileSync(secrets, '');
        chmodSync(secrets, 0o600);

        const env: Record<string, string> = {};
        for (const [key, value] of Object.entries(process.env)) {
          if (value === undefined) continue;
          if (
            key === 'FOUR_GIT_CLIENT' ||
            key.startsWith('GITLAB_') ||
            key.startsWith('FORGEJO_')
          ) {
            continue;
          }
          env[key] = value;
        }
        env.XDG_CONFIG_HOME = xdg;
        env.GITLAB_HOST_SCALE = base;

        const client = new Client({ name: 'four-git-mcp-client-test', version: '0.0.0' });
        await client.connect(
          new StdioClientTransport({
            command: process.execPath,
            args: [
              join(import.meta.dir, '..', 'src', 'mcp.ts'),
              '--client',
              'claude',
              '--root',
              childRepo,
            ],
            env,
            stderr: 'pipe',
          }),
        );
        try {
          const result = await client.callTool({ name: 'forge_label_list', arguments: {} });
          const text = (result.content as { type: string; text: string }[])[0]!.text;
          expect(result.isError).toBeUndefined();
          expect(text).toContain('LABELS');
          expect(text).toContain('group/proj [gitlab]');
        } finally {
          await client.close();
        }

        expect(requests.length).toBeGreaterThan(0);
        expect(requests.every((r) => r.token === 'glpat-child-claude')).toBe(true);
        expect(requests.every((r) => r.url.startsWith(`${base}/api/v4/`))).toBe(true);
      } finally {
        server.stop(true);
        rmSync(childRepo, { recursive: true, force: true });
        rmSync(xdg, { recursive: true, force: true });
      }
    },
    30000,
  );
});
