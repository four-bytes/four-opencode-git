// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
// Shared fake GitLab fixture (#156): throwaway repo/remote/secrets, real runGit, fetch recorder.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock } from 'bun:test';
export const HOST = 'https://gitlab.scale.sc';
export const realFetch = globalThis.fetch;
export interface Call { url: string; method: string; token: string | undefined; body: any }
const createdDirs: string[] = [];
/** Remove every temp repo/XDG dir this fixture created (call from afterAll). */
export function cleanupGitlabFixtures(): void {
  for (const dir of createdDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}
export function installRealGit(): () => void {
  const previous = require('../src/lib/git-utils');
  mock.module('../src/lib/git-utils', () => ({
    ...previous,
    runGit: async (args: string[], cwd: string) => {
      const proc = Bun.spawn(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
      const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      if (exitCode !== 0) throw new Error(stderr.trim() || `git exited with ${exitCode}`);
      return stdout.trim();
    },
  }));
  return () => mock.module('../src/lib/git-utils', () => ({ ...previous }));
}
export function gitlabCtx(remote: string): any {
  const repo = mkdtempSync(join(tmpdir(), 'gl-156-'));
  createdDirs.push(repo);
  Bun.spawnSync(['git', 'init', '-q'], { cwd: repo });
  Bun.spawnSync(['git', 'remote', 'add', 'origin', remote], { cwd: repo });
  const xdg = mkdtempSync(join(tmpdir(), 'gl-xdg-'));
  createdDirs.push(xdg);
  mkdirSync(join(xdg, 'four-git'));
  writeFileSync(join(xdg, 'four-git', 'secrets.env'),
    'GITLAB_HOST_SCALE=gitlab.scale.sc\nGITLAB_TOKEN_SCALE=test-token\n', { mode: 0o600 });
  process.env.XDG_CONFIG_HOME = xdg;
  return { directory: repo, worktree: repo, sessionID: 't', messageID: 't', agent: 't' };
}
export function stubFetch(handler: (url: string, method: string) => unknown): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ url: String(url), method, token: (init?.headers as Record<string, string>)['PRIVATE-TOKEN'],
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
    const res = handler(String(url), method);
    if (res instanceof Response) return res;
    return typeof res === 'string' ? new Response(res, { status: 200 }) : Response.json(res);
  }) as unknown as typeof fetch;
  return calls;
}
