// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// Token auth for git fetch/pull (#124): which remote gets which credentials,
// the askpass script, redaction, and a real git run that must fail fast without
// a prompt and without the token in its output.

import { describe, expect, it } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ASKPASS_SCRIPT, askpassPath, planGitAuth, redact, runGitAuthed } from '../src/lib/git-auth';
import { gitFetchTool } from '../src/tools/git-fetch';

const TOKEN = 'tok-0123456789abcdef';
const VARS = {
  forgejo: { FORGEJO_HOST_A: 'git.example.test', FORGEJO_TOKEN_A: TOKEN },
  gitlab: { GITLAB_HOST_B: 'https://gitlab.example.test:8443', GITLAB_TOKEN_B: 'gl-token-xyz' },
};
const plan = (url: string | null) => planGitAuth(url, VARS, '/askpass.sh');

describe('planGitAuth', () => {
  it('gives the Forgejo token to an https remote on exactly that host, via askpass env only', () => {
    const p = plan('https://git.example.test/acme/widgets.git');
    expect(p).toMatchObject({ mode: 'token', forge: 'forgejo', host: 'git.example.test', secret: TOKEN });
    expect(p.env).toMatchObject({
      GIT_ASKPASS: '/askpass.sh',
      FOUR_GIT_ASKPASS_USER: 'oauth2',
      FOUR_GIT_ASKPASS_PASS: TOKEN,
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
    });
    expect(p.configArgs).toEqual(['-c', 'credential.helper=', '-c', 'http.followRedirects=false']);
    expect(p.configArgs.join(' ')).not.toContain(TOKEN);
  });

  it('matches GitLab by scheme, host and port', () => {
    expect(plan('https://gitlab.example.test:8443/grp/proj.git')).toMatchObject({ mode: 'token', forge: 'gitlab', secret: 'gl-token-xyz' });
    // Same hostname, other port: not the configured origin, no token.
    expect(plan('https://gitlab.example.test/grp/proj.git')).toMatchObject({ mode: 'none', secret: '' });
  });

  it('never sends a token over http, to another host, or when the URL carries credentials', () => {
    expect(plan('http://git.example.test/acme/widgets.git')).toMatchObject({ mode: 'none', secret: '' });
    expect(plan('https://evil.example.test/acme/widgets.git')).toMatchObject({ mode: 'none', secret: '' });
    expect(plan('https://git.example.test.evil.test/a/b.git')).toMatchObject({ mode: 'none' });
    expect(plan('https://user:pw@git.example.test/acme/widgets.git')).toMatchObject({ mode: 'none', secret: '' });
    for (const p of [plan('http://git.example.test/a/b'), plan('https://evil.example.test/a/b')]) {
      expect(p.env.GIT_ASKPASS).toBeUndefined();
      expect(p.configArgs).toContain('credential.helper=');
    }
  });

  it('leaves ssh remotes to ssh and uses gh for github.com', () => {
    expect(plan('git@git.example.test:acme/widgets.git')).toMatchObject({ mode: 'ssh', secret: '' });
    expect(plan('ssh://git@git.example.test:2222/acme/widgets.git')).toMatchObject({ mode: 'ssh' });
    const gh = plan('https://github.com/four-bytes/four-opencode-git.git');
    expect(gh.mode).toBe('gh');
    expect(gh.configArgs).toEqual([
      '-c', 'credential.helper=',
      '-c', 'http.followRedirects=false',
      '-c', 'credential.https://github.com.helper=!gh auth git-credential',
    ]);
    expect(plan('/srv/repos/x.git')).toMatchObject({ mode: 'none' });
    expect(plan(null)).toMatchObject({ mode: 'none' });
  });
});

describe('askpass and redaction', () => {
  it('answers username and password from the environment only', () => {
    const path = askpassPath();
    expect(Bun.file(path).size).toBe(ASKPASS_SCRIPT.length);
    const env = { ...process.env, FOUR_GIT_ASKPASS_USER: 'oauth2', FOUR_GIT_ASKPASS_PASS: TOKEN };
    const user = Bun.spawnSync([path, "Username for 'https://git.example.test': "], { env });
    const pass = Bun.spawnSync([path, "Password for 'https://oauth2@git.example.test': "], { env });
    expect(user.stdout.toString()).toBe('oauth2\n');
    expect(pass.stdout.toString()).toBe(`${TOKEN}\n`);
    expect(ASKPASS_SCRIPT).not.toContain(TOKEN);
  });

  it('redacts the secret wherever it appears', () => {
    expect(redact(`fatal: https://oauth2:${TOKEN}@h/ ${TOKEN}`, TOKEN)).toBe('fatal: https://oauth2:***@h/ ***');
    expect(redact('nothing', '')).toBe('nothing');
  });
});

describe('real git run against a local https port that hangs up', () => {
  it('fails in one line, quickly, without prompting and without the token', async () => {
    // Accepts and closes at once: the TLS handshake fails immediately, no network needed.
    const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { open: (s) => s.end(), data() {} } });
    const port = server.port;
    const repo = mkdtempSync(join(tmpdir(), 'git-auth-'));
    Bun.spawnSync(['git', 'init', '-q'], { cwd: repo });
    Bun.spawnSync(['git', 'remote', 'add', 'origin', `https://127.0.0.1:${port}/acme/widgets.git`], { cwd: repo });
    process.env.FORGEJO_HOST_LOOP = `https://127.0.0.1:${port}`;
    process.env.FORGEJO_TOKEN_LOOP = TOKEN;
    try {
      const started = Date.now();
      const out = await gitFetchTool.execute({}, { directory: repo } as never);
      expect(out).toStartWith('✗ git_fetch origin:');
      expect(out).toContain('(forgejo token for 127.0.0.1)');
      expect(out).not.toContain(TOKEN);
      expect(out.split('\n')).toHaveLength(1);
      expect(Date.now() - started).toBeLessThan(10000);
    } finally {
      server.stop(true);
      delete process.env.FORGEJO_HOST_LOOP;
      delete process.env.FORGEJO_TOKEN_LOOP;
    }
  });

  it('runGitAuthed redacts the secret from git output', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'git-auth-'));
    Bun.spawnSync(['git', 'init', '-q'], { cwd: repo });
    const p = planGitAuth(null, VARS, '/askpass.sh');
    const r = await runGitAuthed(['rev-parse', '--verify', `refs/heads/${TOKEN}`], repo, { ...p, secret: TOKEN });
    expect(r.ok).toBe(false);
    expect(`${r.stdout}${r.stderr}`).not.toContain(TOKEN);
  });

  it('kills a git command that outlives its timeout', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'git-auth-'));
    Bun.spawnSync(['git', 'init', '-q'], { cwd: repo });
    const p = planGitAuth(null, VARS, '/askpass.sh');
    // A shell alias that sleeps stands in for a dead host.
    const r = await runGitAuthed(['-c', 'alias.wait=!sleep 5', 'wait'], repo, p, 200);
    expect(r).toMatchObject({ ok: false, stderr: 'timed out after 0s' });
  });
});
