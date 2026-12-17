// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// Per-repo GitLab token file (#142): two repos on one host with different
// tokens, precedence over secrets.env/env, mode-644 refusal, and no token in
// any output — against a bounded fake GitLab API, no network.

import { afterEach, describe, expect, it } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getGitLabConfig, gitlabProjectTokenFilename } from '../src/lib/gitlab-utils';
import { getGitlabIssue } from '../src/lib/gitlab-issues';

const HOST = 'https://gitlab.scale.sc';
const REMOTE_A = 'git@gitlab.scale.sc:session-v2/sw6.git';
const REMOTE_B = 'git@gitlab.scale.sc:session-v2/session-mfa-gate.git';
const TOKEN_A = 'glpat-repo-sw6-secret';
const TOKEN_B = 'glpat-repo-mfa-secret';
const realFetch = globalThis.fetch;
let savedXdg: string | undefined;

afterEach(() => {
  globalThis.fetch = realFetch;
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
});

function repoWithOrigin(url: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'gl-projtoken-repo-'));
  Bun.spawnSync(['git', 'init', '-q'], { cwd: dir });
  Bun.spawnSync(['git', 'remote', 'add', 'origin', url], { cwd: dir });
  return dir;
}

function writeTokenFile(
  repo: string,
  token: string,
  mode = 0o600,
  name = 'gitlab-scale.token'
): string {
  const dir = join(repo, '.local', 'opencode');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, `${token}\n`);
  chmodSync(file, mode);
  return file;
}

function secretsFile(content: string): string {
  const xdg = mkdtempSync(join(tmpdir(), 'gl-projtoken-xdg-'));
  mkdirSync(join(xdg, 'four-git'));
  const file = join(xdg, 'four-git', 'secrets.env');
  writeFileSync(file, content);
  chmodSync(file, 0o600);
  return xdg;
}

interface Call {
  url: string;
  token: string | undefined;
}

function stubFetch(): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({
      url: String(url),
      token: (init?.headers as Record<string, string>)['PRIVATE-TOKEN'],
    });
    return Response.json({
      iid: 56,
      title: 'Issue from fake GitLab',
      state: 'opened',
      labels: [],
      assignees: [],
      description: 'Body',
      user_notes_count: 0,
      web_url: `${HOST}/session-v2/sw6/-/issues/56`,
    });
  }) as unknown as typeof fetch;
  return calls;
}

describe('gitlabProjectTokenFilename', () => {
  it('lowercases the host label and uses gitlab.token for the unlabelled entry', () => {
    expect(gitlabProjectTokenFilename('SCALE')).toBe('gitlab-scale.token');
    expect(gitlabProjectTokenFilename('WORK_2')).toBe('gitlab-work_2.token');
    expect(gitlabProjectTokenFilename('')).toBe('gitlab.token');
  });
});

describe('per-repo GitLab token file', () => {
  it('gives two repos on the same host their own token and overrides secrets.env/env', async () => {
    savedXdg = process.env.XDG_CONFIG_HOME;
    const xdg = secretsFile(
      'GITLAB_HOST_SCALE=gitlab.scale.sc\nGITLAB_TOKEN_SCALE=shared-fallback\n'
    );
    process.env.XDG_CONFIG_HOME = xdg;

    const repoA = repoWithOrigin(REMOTE_A);
    const repoB = repoWithOrigin(REMOTE_B);
    writeTokenFile(repoA, TOKEN_A);
    writeTokenFile(repoB, TOKEN_B);

    expect(getGitLabConfig(repoA)).toEqual({
      ok: true,
      config: { token: TOKEN_A, host: HOST },
    });
    expect(getGitLabConfig(repoB)).toEqual({
      ok: true,
      config: { token: TOKEN_B, host: HOST },
    });
    // Exported env loses to the repo file too.
    const envWins = getGitLabConfig(repoA, {
      XDG_CONFIG_HOME: xdg,
      GITLAB_TOKEN_SCALE: 'from-env',
    });
    expect(envWins.ok && envWins.config.token).toBe(TOKEN_A);

    const calls = stubFetch();
    const outA = await getGitlabIssue('session-v2%2Fsw6', 56, repoA);
    const outB = await getGitlabIssue('session-v2%2Fsession-mfa-gate', 56, repoB);

    expect(calls.map((c) => c.token)).toEqual([TOKEN_A, TOKEN_B]);
    expect(calls.every((c) => c.url.startsWith(`${HOST}/api/v4/`))).toBe(true);
    expect(outA).toContain('GITLAB ISSUE #56');
    expect(outB).toContain('GITLAB ISSUE #56');
    for (const out of [outA, outB]) {
      expect(out).not.toContain(TOKEN_A);
      expect(out).not.toContain(TOKEN_B);
      expect(out).not.toContain('shared-fallback');
    }
  });

  it('works without a token line in the host entry and with the unlabelled gitlab.token name', () => {
    const xdg = secretsFile('GITLAB_HOST=gitlab.example.com\n');
    const repo = repoWithOrigin('https://gitlab.example.com/acme/widgets.git');
    writeTokenFile(repo, 'glpat-unlabelled', 0o600, 'gitlab.token');

    expect(getGitLabConfig(repo, { XDG_CONFIG_HOME: xdg })).toEqual({
      ok: true,
      config: { token: 'glpat-unlabelled', host: 'https://gitlab.example.com' },
    });
  });

  it('refuses a mode-644 token file, names the file and never echoes the token', async () => {
    savedXdg = process.env.XDG_CONFIG_HOME;
    const secret = 'glpat-mode-644-secret';
    const xdg = secretsFile(
      'GITLAB_HOST_SCALE=gitlab.scale.sc\nGITLAB_TOKEN_SCALE=shared-fallback\n'
    );
    process.env.XDG_CONFIG_HOME = xdg;

    const repo = repoWithOrigin(REMOTE_A);
    const file = writeTokenFile(repo, secret, 0o644);

    const direct = getGitLabConfig(repo);
    expect(direct.ok).toBe(false);
    if (!direct.ok) {
      expect(direct.message).toContain(file);
      expect(direct.message).not.toContain(secret);
    }

    const calls = stubFetch();
    const out = await getGitlabIssue('session-v2%2Fsw6', 56, repo);
    expect(out).toContain(file);
    expect(out).toContain('chmod 600');
    expect(out).not.toContain(secret);
    expect(calls).toHaveLength(0);
  });
});

describe('per-repo GitLab token file without a host entry (#145)', () => {
  it('uses gitlab.token with the origin host as API base', () => {
    const xdg = secretsFile('');
    const repo = repoWithOrigin(REMOTE_B);
    writeTokenFile(repo, 'glpat-no-host-unlabelled', 0o600, 'gitlab.token');

    expect(getGitLabConfig(repo, { XDG_CONFIG_HOME: xdg })).toEqual({
      ok: true,
      config: { token: 'glpat-no-host-unlabelled', host: HOST },
    });
  });

  it('accepts a single labelled gitlab-<label>.token without a host entry', () => {
    const xdg = secretsFile('');
    const repo = repoWithOrigin(REMOTE_B);
    writeTokenFile(repo, 'glpat-no-host-single', 0o600, 'gitlab-scale.token');

    expect(getGitLabConfig(repo, { XDG_CONFIG_HOME: xdg })).toEqual({
      ok: true,
      config: { token: 'glpat-no-host-single', host: HOST },
    });
  });

  it('refuses several labelled token files without a host entry and sends nothing', async () => {
    const xdg = secretsFile('');
    const repo = repoWithOrigin(REMOTE_B);
    const tokenA = 'glpat-ambiguous-a';
    const tokenB = 'glpat-ambiguous-b';
    writeTokenFile(repo, tokenA, 0o600, 'gitlab-scale.token');
    writeTokenFile(repo, tokenB, 0o600, 'gitlab-other.token');

    const result = getGitLabConfig(repo, { XDG_CONFIG_HOME: xdg });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain('multiple candidates');
    expect(result.message).toContain('gitlab-scale.token');
    expect(result.message).toContain('gitlab-other.token');
    expect(result.message).not.toContain(tokenA);
    expect(result.message).not.toContain(tokenB);

    const calls = stubFetch();
    const out = await getGitlabIssue('session-v2%2Fsession-mfa-gate', 56, repo);
    expect(out).toContain('multiple candidates');
    expect(calls).toHaveLength(0);
  });

  it('keeps the host entry base and #142 token precedence when a host entry exists', () => {
    const xdg = secretsFile(
      'GITLAB_HOST_SCALE=https://gitlab.scale.sc:8443/gitlab\nGITLAB_TOKEN_SCALE=from-secrets\n'
    );
    const repo = repoWithOrigin(REMOTE_B);

    expect(getGitLabConfig(repo, { XDG_CONFIG_HOME: xdg })).toEqual({
      ok: true,
      config: { token: 'from-secrets', host: 'https://gitlab.scale.sc:8443/gitlab' },
    });

    expect(
      getGitLabConfig(repo, {
        XDG_CONFIG_HOME: xdg,
        GITLAB_TOKEN_SCALE: 'from-env',
      })
    ).toEqual({
      ok: true,
      config: { token: 'from-env', host: 'https://gitlab.scale.sc:8443/gitlab' },
    });

    writeTokenFile(repo, 'glpat-from-file', 0o600, 'gitlab-scale.token');
    expect(
      getGitLabConfig(repo, {
        XDG_CONFIG_HOME: xdg,
        GITLAB_TOKEN_SCALE: 'from-env',
      })
    ).toEqual({
      ok: true,
      config: { token: 'glpat-from-file', host: 'https://gitlab.scale.sc:8443/gitlab' },
    });
  });
});
