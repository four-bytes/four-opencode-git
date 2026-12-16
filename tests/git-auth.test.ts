// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// Token auth for git fetch/pull (#124): which remote gets which credentials,
// the askpass script, redaction, and a real git run that must fail fast without
// a prompt and without the token in its output.

import { afterAll, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ASKPASS_SCRIPT, askpassPath, cleanupAskpass, planGitAuth, redact, runGitAuthed } from '../src/lib/git-auth';
import { gitFetchTool } from '../src/tools/git-fetch';

/** Temp dirs of this file, removed after the suite. */
const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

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
    expect(p.configArgs).toEqual([
      '-c', 'credential.helper=', '-c', 'core.askPass=', '-c', 'http.followRedirects=false',
      '-c', 'core.askPass=/askpass.sh',
    ]);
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
      expect(p.env).toMatchObject({ GIT_ASKPASS: '', SSH_ASKPASS: '', SSH_ASKPASS_REQUIRE: 'never' });
      expect(p.configArgs).toContain('core.askPass=');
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
      '-c', 'core.askPass=',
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

  it('keeps the script in a private dir (0700) and removes it on cleanup', () => {
    const path = askpassPath();
    expect(askpassPath()).toBe(path);
    expect(statSync(path).mode & 0o777).toBe(0o700);
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
    cleanupAskpass();
    expect(existsSync(dirname(path))).toBe(false);
    const fresh = askpassPath();
    expect(fresh).not.toBe(path);
    expect(existsSync(fresh)).toBe(true);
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
    const repo = tempDir('git-auth-');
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
    const repo = tempDir('git-auth-');
    Bun.spawnSync(['git', 'init', '-q'], { cwd: repo });
    const p = planGitAuth(null, VARS, '/askpass.sh');
    const r = await runGitAuthed(['rev-parse', '--verify', `refs/heads/${TOKEN}`], repo, { ...p, secret: TOKEN });
    expect(r.ok).toBe(false);
    expect(`${r.stdout}${r.stderr}`).not.toContain(TOKEN);
  });

  it('kills a git command that outlives its timeout', async () => {
    const repo = tempDir('git-auth-');
    Bun.spawnSync(['git', 'init', '-q'], { cwd: repo });
    const p = planGitAuth(null, VARS, '/askpass.sh');
    // A shell alias that sleeps stands in for a dead host.
    const r = await runGitAuthed(['-c', 'alias.wait=!sleep 5', 'wait'], repo, p, 200);
    expect(r).toMatchObject({ ok: false, stderr: 'timed out after 200ms' });
  });
});

describe('inherited askpass programs are ignored', () => {
  it('neither GIT_ASKPASS, SSH_ASKPASS nor core.askPass from the environment is ever run', async () => {
    const dir = tempDir('git-auth-askpass-');
    const marker = join(dir, 'ran');
    const evil = join(dir, 'evil.sh');
    writeFileSync(evil, `#!/bin/sh\ntouch ${marker}\necho secret\n`, { mode: 0o700 });
    // Answers every request with a Basic challenge, so git does ask for credentials.
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response('', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="t"' } }),
    });
    const repo = tempDir('git-auth-');
    Bun.spawnSync(['git', 'init', '-q'], { cwd: repo });
    // Control: plain git does run the inherited askpass against this server.
    // Async spawn: spawnSync would block the event loop and with it this in-process server.
    const control = Bun.spawn(['git', 'ls-remote', `http://127.0.0.1:${server.port}/a/b.git`], {
      cwd: repo,
      env: { ...process.env, GIT_ASKPASS: evil, GIT_TERMINAL_PROMPT: '0' },
      stdout: 'ignore',
      stderr: 'ignore',
    });
    const killer = setTimeout(() => control.kill(), 10000);
    await control.exited;
    clearTimeout(killer);
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    Bun.spawnSync(['git', 'config', 'core.askPass', evil], { cwd: repo });
    const saved = { g: process.env.GIT_ASKPASS, s: process.env.SSH_ASKPASS };
    process.env.GIT_ASKPASS = evil;
    process.env.SSH_ASKPASS = evil;
    try {
      // An http remote (mode none) that wants credentials would normally fall back to askpass.
      const p = planGitAuth(`http://127.0.0.1:${server.port}/a/b.git`, VARS, '/askpass.sh');
      expect(p.mode).toBe('none');
      const r = await runGitAuthed(['ls-remote', `http://127.0.0.1:${server.port}/a/b.git`], repo, p, 10000);
      expect(r.ok).toBe(false);
      expect(existsSync(marker)).toBe(false);
      const direct = Bun.spawnSync(
        ['git', ...p.configArgs, 'credential', 'fill'],
        { cwd: repo, env: { ...process.env, ...p.env }, stdin: Buffer.from('protocol=https\nhost=example.test\n\n') }
      );
      expect(direct.exitCode).not.toBe(0);
      expect(existsSync(marker)).toBe(false);
    } finally {
      server.stop(true);
      if (saved.g === undefined) delete process.env.GIT_ASKPASS; else process.env.GIT_ASKPASS = saved.g;
      if (saved.s === undefined) delete process.env.SSH_ASKPASS; else process.env.SSH_ASKPASS = saved.s;
    }
  });
});

describe('ssh mode at runtime', () => {
  it('git hands ssh a blank SSH_ASKPASS and SSH_ASKPASS_REQUIRE=never, whatever the environment says', async () => {
    const dir = tempDir('git-auth-ssh-');
    const seen = join(dir, 'seen');
    const fakeSsh = join(dir, 'ssh.sh');
    // Stands in for ssh: records the askpass environment it receives, then fails like a refused login.
    writeFileSync(fakeSsh, `#!/bin/sh\nprintf '%s|%s|%s' "$SSH_ASKPASS" "$SSH_ASKPASS_REQUIRE" "$GIT_ASKPASS" > ${seen}\nexit 255\n`, { mode: 0o700 });
    const repo = tempDir('git-auth-');
    Bun.spawnSync(['git', 'init', '-q'], { cwd: repo });
    const saved = { cmd: process.env.GIT_SSH_COMMAND, ask: process.env.SSH_ASKPASS, req: process.env.SSH_ASKPASS_REQUIRE };
    process.env.GIT_SSH_COMMAND = fakeSsh;
    process.env.SSH_ASKPASS = '/usr/bin/evil-askpass';
    process.env.SSH_ASKPASS_REQUIRE = 'force';
    try {
      const url = 'ssh://git@git.example.test/acme/widgets.git';
      const p = planGitAuth(url, VARS, '/askpass.sh');
      expect(p.mode).toBe('ssh');
      const r = await runGitAuthed(['ls-remote', url], repo, p, 10000);
      expect(r.ok).toBe(false);
      expect(await Bun.file(seen).text()).toBe('|never|');
    } finally {
      for (const [k, v] of [['GIT_SSH_COMMAND', saved.cmd], ['SSH_ASKPASS', saved.ask], ['SSH_ASKPASS_REQUIRE', saved.req]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
