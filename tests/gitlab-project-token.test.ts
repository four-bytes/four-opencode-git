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
import {
  getGitLabConfig,
  gitlabProjectTokenFilename,
  hasGitlabProjectTokenFile,
  listGitlabProjectTokenFiles,
} from '../src/lib/gitlab-utils';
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

function repoWithOriginAndWorktree(url: string): { main: string; worktree: string } {
  const main = repoWithOrigin(url);
  Bun.spawnSync(
    [
      'git',
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-q',
      '-m',
      'init',
    ],
    { cwd: main }
  );
  const worktree = join(mkdtempSync(join(tmpdir(), 'gl-projtoken-wt-')), 'linked');
  Bun.spawnSync(['git', 'worktree', 'add', '-q', worktree], { cwd: main });
  return { main, worktree };
}

function repoWithSeparateGitDir(url: string): { main: string; worktree: string } {
  const main = mkdtempSync(join(tmpdir(), 'gl-projtoken-sep-'));
  const gitDir = join(mkdtempSync(join(tmpdir(), 'gl-projtoken-gitdir-')), 'repo.git');
  Bun.spawnSync(['git', 'init', '-q', `--separate-git-dir=${gitDir}`], { cwd: main });
  Bun.spawnSync(['git', 'remote', 'add', 'origin', url], { cwd: main });
  Bun.spawnSync(
    [
      'git',
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-q',
      '-m',
      'init',
    ],
    { cwd: main }
  );
  const worktree = join(mkdtempSync(join(tmpdir(), 'gl-projtoken-wt-')), 'linked');
  Bun.spawnSync(['git', 'worktree', 'add', '-q', worktree], { cwd: main });
  // Records the main checkout backlink git otherwise loses with a separate git dir.
  Bun.spawnSync(['git', 'worktree', 'repair'], { cwd: main });
  return { main, worktree };
}

function writeTokenFile(
  repo: string,
  token: string,
  mode = 0o600,
  name = 'gitlab-scale.token',
  client = 'opencode'
): string {
  const dir = join(repo, '.local', client);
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

describe('per-repo GitLab token file from a linked worktree (#157)', () => {
  it('falls back to the main checkout token when the worktree has none', () => {
    const xdg = secretsFile('GITLAB_HOST_SCALE=gitlab.scale.sc\n');
    const { main, worktree } = repoWithOriginAndWorktree(REMOTE_B);
    const token = 'glpat-main-worktree-secret';
    writeTokenFile(main, token);

    expect(getGitLabConfig(worktree, { XDG_CONFIG_HOME: xdg })).toEqual({
      ok: true,
      config: { token, host: HOST },
    });
    expect(listGitlabProjectTokenFiles(worktree)).toEqual(['gitlab-scale.token']);
    expect(hasGitlabProjectTokenFile(worktree)).toBe(true);
  });

  it('refuses a mode-644 token in the main checkout and names that file', () => {
    const xdg = secretsFile('GITLAB_HOST_SCALE=gitlab.scale.sc\n');
    const { main, worktree } = repoWithOriginAndWorktree(REMOTE_A);
    const secret = 'glpat-main-worktree-mode-644';
    const file = writeTokenFile(main, secret, 0o644);

    const result = getGitLabConfig(worktree, { XDG_CONFIG_HOME: xdg });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain(file);
      expect(result.message).toContain('chmod 600');
      expect(result.message).not.toContain(secret);
    }
  });

  it('prefers a worktree-local token over the main checkout token', () => {
    const xdg = secretsFile('GITLAB_HOST_SCALE=gitlab.scale.sc\n');
    const { main, worktree } = repoWithOriginAndWorktree(REMOTE_B);
    writeTokenFile(main, 'glpat-main-loses');
    writeTokenFile(worktree, 'glpat-worktree-wins');

    expect(getGitLabConfig(worktree, { XDG_CONFIG_HOME: xdg })).toEqual({
      ok: true,
      config: { token: 'glpat-worktree-wins', host: HOST },
    });
    expect(listGitlabProjectTokenFiles(worktree)).toEqual(['gitlab-scale.token']);
    expect(hasGitlabProjectTokenFile(worktree)).toBe(true);
  });

  it('finds the main checkout token with --separate-git-dir', () => {
    const xdg = secretsFile('GITLAB_HOST_SCALE=gitlab.scale.sc\n');
    const { main, worktree } = repoWithSeparateGitDir(REMOTE_B);
    const token = 'glpat-separate-git-dir-secret';
    writeTokenFile(main, token);

    expect(getGitLabConfig(worktree, { XDG_CONFIG_HOME: xdg })).toEqual({
      ok: true,
      config: { token, host: HOST },
    });
  });

  it('ignores an unrelated checkout pointed to by core.worktree and uses the main token', () => {
    const xdg = secretsFile('GITLAB_HOST_SCALE=gitlab.scale.sc\n');
    const { main, worktree } = repoWithOriginAndWorktree(REMOTE_B);
    const token = 'glpat-main-core-worktree-secret';
    const unrelatedToken = 'glpat-unrelated-core-worktree-secret';
    writeTokenFile(main, token);
    const unrelated = repoWithOrigin(REMOTE_B);
    writeTokenFile(unrelated, unrelatedToken);
    Bun.spawnSync(['git', 'config', 'core.worktree', unrelated], { cwd: main });

    expect(getGitLabConfig(worktree, { XDG_CONFIG_HOME: xdg })).toEqual({
      ok: true,
      config: { token, host: HOST },
    });
    expect(getGitLabConfig(main, { XDG_CONFIG_HOME: xdg })).toEqual({
      ok: true,
      config: { token, host: HOST },
    });
  });

  it('never reads the unrelated core.worktree checkout when the main checkout has no token', () => {
    const xdg = secretsFile('GITLAB_HOST_SCALE=gitlab.scale.sc\n');
    const { main, worktree } = repoWithOriginAndWorktree(REMOTE_B);
    const unrelatedToken = 'glpat-unrelated-no-main-token';
    const unrelated = repoWithOrigin(REMOTE_B);
    writeTokenFile(unrelated, unrelatedToken);
    Bun.spawnSync(['git', 'config', 'core.worktree', unrelated], { cwd: main });

    for (const cwd of [worktree, main]) {
      const result = getGitLabConfig(cwd, { XDG_CONFIG_HOME: xdg });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).not.toContain(unrelatedToken);
    }
  });
});

describe('per-client token directory (#148)', () => {
  it('reads .local/claude for FOUR_GIT_CLIENT=claude and .local/opencode by default', () => {
    const xdg = secretsFile('GITLAB_HOST_SCALE=gitlab.scale.sc\n');
    const repo = repoWithOrigin(REMOTE_A);
    writeTokenFile(repo, 'glpat-opencode-token', 0o600, 'gitlab-scale.token', 'opencode');
    writeTokenFile(repo, 'glpat-claude-token', 0o600, 'gitlab-scale.token', 'claude');

    expect(getGitLabConfig(repo, { XDG_CONFIG_HOME: xdg, FOUR_GIT_CLIENT: 'claude' })).toEqual({
      ok: true,
      config: { token: 'glpat-claude-token', host: HOST },
    });
    expect(getGitLabConfig(repo, { XDG_CONFIG_HOME: xdg, FOUR_GIT_CLIENT: 'opencode' })).toEqual({
      ok: true,
      config: { token: 'glpat-opencode-token', host: HOST },
    });
    expect(getGitLabConfig(repo, { XDG_CONFIG_HOME: xdg })).toEqual({
      ok: true,
      config: { token: 'glpat-opencode-token', host: HOST },
    });

    expect(listGitlabProjectTokenFiles(repo, { FOUR_GIT_CLIENT: 'claude' })).toEqual([
      'gitlab-scale.token',
    ]);
    expect(hasGitlabProjectTokenFile(repo, { FOUR_GIT_CLIENT: 'claude' })).toBe(true);
    expect(listGitlabProjectTokenFiles(repo, { FOUR_GIT_CLIENT: 'opencode' })).toEqual([
      'gitlab-scale.token',
    ]);
  });

  it('rejects an invalid FOUR_GIT_CLIENT instead of treating it as a path', () => {
    const xdg = secretsFile('GITLAB_HOST_SCALE=gitlab.scale.sc\n');
    const repo = repoWithOrigin(REMOTE_A);
    const secret = 'glpat-invalid-profile-secret';
    writeTokenFile(repo, secret, 0o600, 'gitlab-scale.token', 'bogus');

    const result = getGitLabConfig(repo, { XDG_CONFIG_HOME: xdg, FOUR_GIT_CLIENT: 'bogus' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain('FOUR_GIT_CLIENT');
      expect(result.message).toContain('claude or opencode');
      expect(result.message).not.toContain(secret);
    }
    expect(listGitlabProjectTokenFiles(repo, { FOUR_GIT_CLIENT: 'bogus' })).toEqual([]);
    expect(hasGitlabProjectTokenFile(repo, { FOUR_GIT_CLIENT: 'bogus' })).toBe(false);
  });

  it('does not fall back to the other client directory and names the expected host-entry file', async () => {
    savedXdg = process.env.XDG_CONFIG_HOME;
    const xdg = secretsFile('GITLAB_HOST_SCALE=gitlab.scale.sc\n');
    process.env.XDG_CONFIG_HOME = xdg;
    const repo = repoWithOrigin(REMOTE_A);
    const secret = 'glpat-only-claude';
    writeTokenFile(repo, secret, 0o600, 'gitlab-scale.token', 'claude');

    const result = getGitLabConfig(repo, { XDG_CONFIG_HOME: xdg });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain('No GitLab token for ');
      expect(result.message).toContain(join(repo, '.local', 'opencode', 'gitlab-scale.token'));
      expect(result.message).not.toContain(secret);
    }

    const calls = stubFetch();
    const out = await getGitlabIssue('session-v2%2Fsw6', 56, repo);
    expect(out).toContain(join(repo, '.local', 'opencode', 'gitlab-scale.token'));
    expect(out).not.toContain(secret);
    expect(calls).toHaveLength(0);

    const reverseRepo = repoWithOrigin(REMOTE_A);
    writeTokenFile(reverseRepo, 'glpat-only-opencode', 0o600, 'gitlab-scale.token', 'opencode');
    const reverse = getGitLabConfig(reverseRepo, {
      XDG_CONFIG_HOME: xdg,
      FOUR_GIT_CLIENT: 'claude',
    });
    expect(reverse.ok).toBe(false);
    if (!reverse.ok) {
      expect(reverse.message).toContain(
        join(reverseRepo, '.local', 'claude', 'gitlab-scale.token')
      );
    }
  });

  it('does not fall back without a host entry and names the expected files', () => {
    const xdg = secretsFile('');
    const repo = repoWithOrigin(REMOTE_B);
    const secret = 'glpat-claude-no-host';
    writeTokenFile(repo, secret, 0o600, 'gitlab.token', 'claude');

    const result = getGitLabConfig(repo, { XDG_CONFIG_HOME: xdg, FOUR_GIT_CLIENT: 'opencode' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain('No GitLab token for ');
      expect(result.message).toContain(join(repo, '.local', 'opencode', 'gitlab.token'));
      expect(result.message).toContain(join(repo, '.local', 'opencode', 'gitlab-<label>.token'));
      expect(result.message).not.toContain(secret);
    }
  });

  it('names the expected token file for the selected client in both lookup paths', () => {
    const repo = repoWithOrigin(REMOTE_B);

    const noHost = getGitLabConfig(repo, {
      XDG_CONFIG_HOME: secretsFile(''),
      FOUR_GIT_CLIENT: 'claude',
    });
    expect(noHost.ok).toBe(false);
    if (!noHost.ok) {
      expect(noHost.message).toContain('No GitLab token for ');
      expect(noHost.message).toContain(join(repo, '.local', 'claude', 'gitlab.token'));
      expect(noHost.message).toContain(join(repo, '.local', 'claude', 'gitlab-<label>.token'));
    }

    const hostEntry = getGitLabConfig(repo, {
      XDG_CONFIG_HOME: secretsFile('GITLAB_HOST_SCALE=gitlab.scale.sc\n'),
      FOUR_GIT_CLIENT: 'claude',
    });
    expect(hostEntry.ok).toBe(false);
    if (!hostEntry.ok) {
      expect(hostEntry.message).toContain('No GitLab token for ');
      expect(hostEntry.message).toContain(join(repo, '.local', 'claude', 'gitlab-scale.token'));
    }
  });

  it('still enforces mode 600 on the claude token file', () => {
    const xdg = secretsFile('GITLAB_HOST_SCALE=gitlab.scale.sc\n');
    const repo = repoWithOrigin(REMOTE_A);
    const secret = 'glpat-claude-mode-644';
    const file = writeTokenFile(repo, secret, 0o644, 'gitlab-scale.token', 'claude');

    const result = getGitLabConfig(repo, { XDG_CONFIG_HOME: xdg, FOUR_GIT_CLIENT: 'claude' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain(file);
      expect(result.message).toContain('chmod 600');
      expect(result.message).not.toContain(secret);
    }
  });
});
