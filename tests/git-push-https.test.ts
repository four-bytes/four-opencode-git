// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// git_push over real HTTPS (#124): a minimal smart-HTTP receive-pack server on
// 127.0.0.1 with a throwaway self-signed certificate. Checks that the push URL
// (not the fetch URL) decides the credentials, that the token arrives only as
// HTTP Basic auth via our askpass (no prompt, inherited askpass never run), and
// that a server message echoing the token is redacted.

import { afterAll, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitPushTool } from '../src/tools/git-push';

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

const TOKEN = 'tok-push-0123456789';
const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.test',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.test',
};

function sh(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(['git', ...args], { cwd, env: ENV, stdout: 'pipe', stderr: 'pipe' });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

/** git pkt-line: 4 hex digits of total length, then the payload. */
const pkt = (s: string) => (Buffer.byteLength(s) + 4).toString(16).padStart(4, '0') + s;

function selfSignedCert(dir: string): { cert: string; key: string } | null {
  const cert = join(dir, 'cert.pem');
  const key = join(dir, 'key.pem');
  const r = Bun.spawnSync([
    'openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', key, '-out', cert, '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ], { stdout: 'pipe', stderr: 'pipe' });
  return r.exitCode === 0 ? { cert, key } : null;
}

describe('git_push over HTTPS', () => {
  it.skipIf(!Bun.which('openssl'))('push URL decides the token; askpass only; token redacted from the server message', async () => {
    const dir = tempDir('git-push-https-');
    const tls = selfSignedCert(dir);
    expect(tls).not.toBeNull();
    const requests: { path: string; auth: string | null }[] = [];

    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      tls: { cert: Bun.file(tls!.cert), key: Bun.file(tls!.key) },
      async fetch(req) {
        const url = new URL(req.url);
        const auth = req.headers.get('authorization');
        requests.push({ path: `${url.hostname} ${url.pathname}${url.search}`, auth });
        await req.arrayBuffer();
        if (!auth) return new Response('auth required', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="fake"' } });
        if (req.method === 'GET' && url.searchParams.get('service') === 'git-receive-pack') {
          const body = pkt('# service=git-receive-pack\n') + '0000' + pkt(`${'0'.repeat(40)} capabilities^{}\0report-status\n`) + '0000';
          return new Response(body, { headers: { 'Content-Type': 'application/x-git-receive-pack-advertisement', 'Cache-Control': 'no-cache' } });
        }
        if (req.method === 'POST' && url.pathname.endsWith('/git-receive-pack')) {
          // The server echoes the token back in its rejection reason: it must never reach the tool output.
          const body = pkt('unpack ok\n') + pkt(`ng refs/heads/feat/x denied for ${TOKEN}\n`) + '0000';
          return new Response(body, { headers: { 'Content-Type': 'application/x-git-receive-pack-result' } });
        }
        return new Response('no', { status: 404 });
      },
    });

    const saved = { ...process.env };
    // Setup inside try: a failed step still stops the server and restores the environment.
    try {
      const work = join(dir, 'work');
      sh(dir, 'init', '-q', '-b', 'main', work);
      writeFileSync(join(work, 'a.txt'), 'a\n');
      sh(work, 'add', 'a.txt');
      sh(work, 'commit', '-q', '-m', 'init');
      sh(work, 'switch', '-q', '-c', 'feat/x');
      // Fetch URL: a host without a token (localhost). Push URL: the token host (127.0.0.1).
      sh(work, 'remote', 'add', 'origin', `https://localhost:${server.port}/acme/widgets.git`);
      sh(work, 'remote', 'set-url', '--push', 'origin', `https://127.0.0.1:${server.port}/acme/widgets.git`);
      sh(work, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
      sh(work, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');

      const marker = join(dir, 'evil-ran');
      const evil = join(dir, 'evil.sh');
      writeFileSync(evil, `#!/bin/sh\ntouch ${marker}\necho stolen\n`, { mode: 0o700 });
      Object.assign(process.env, {
        FORGEJO_HOST_PUSH: `https://127.0.0.1:${server.port}`,
        FORGEJO_TOKEN_PUSH: TOKEN,
        GIT_SSL_CAINFO: tls!.cert,
        GIT_ASKPASS: evil,
        SSH_ASKPASS: evil,
      });
      const started = Date.now();
      const out = await gitPushTool.execute({}, { directory: work } as never);
      expect(out).toBe(`✗ git_push feat/x: [remote rejected] (denied for ***) (forgejo token for 127.0.0.1)`);
      expect(out).not.toContain(TOKEN);
      expect(Date.now() - started).toBeLessThan(20000);
      expect(existsSync(marker)).toBe(false);

      const basic = `Basic ${Buffer.from(`oauth2:${TOKEN}`).toString('base64')}`;
      const pushReqs = requests.filter((r) => r.path.includes('receive-pack'));
      expect(pushReqs.length).toBeGreaterThanOrEqual(2);
      expect(pushReqs.every((r) => r.path.startsWith('127.0.0.1 '))).toBe(true);
      expect(pushReqs.filter((r) => r.auth !== null).every((r) => r.auth === basic)).toBe(true);
      expect(pushReqs.some((r) => r.path.includes('/git-receive-pack') && !r.path.includes('?') && r.auth === basic)).toBe(true);
      // The default-branch lookup went to the fetch URL (localhost): never with the token.
      const fetchSide = requests.filter((r) => r.path.startsWith('localhost '));
      expect(fetchSide.length).toBeGreaterThan(0);
      expect(fetchSide.every((r) => r.auth === null)).toBe(true);
    } finally {
      server.stop(true);
      for (const k of ['FORGEJO_HOST_PUSH', 'FORGEJO_TOKEN_PUSH', 'GIT_SSL_CAINFO', 'GIT_ASKPASS', 'SSH_ASKPASS']) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  }, 20000);
});
