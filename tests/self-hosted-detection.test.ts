// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  detectSelfHostedForge,
  resolveBackendWithSelfHosted,
  resolveForgeContext,
} from '../src/lib/forge-resolver';

const realFetch = globalThis.fetch;
let calls: string[];
let inits: Array<RequestInit | undefined>;

beforeEach(() => {
  calls = [];
  inits = [];
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function stubFetch(handler: (url: string) => Response): void {
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : (input?.url ?? String(input));
    calls.push(url);
    inits.push(init);
    return handler(url);
  }) as typeof globalThis.fetch;
}

function versionResponse(version: string): Response {
  return new Response(JSON.stringify({ version }), { status: 200 });
}

function notFound(): Response {
  return new Response('', { status: 404 });
}

function repoWithOrigin(url: string, tokenName?: string): string {
  const repo = mkdtempSync(join(tmpdir(), 'probe-repo-'));
  Bun.spawnSync(['git', 'init', '-q'], { cwd: repo });
  Bun.spawnSync(['git', 'remote', 'add', 'origin', url], { cwd: repo });
  if (tokenName) {
    const dir = join(repo, '.local', 'opencode');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, tokenName);
    writeFileSync(file, 'glpat-repo-token\n');
    chmodSync(file, 0o600);
  }
  return repo;
}

describe('detectSelfHostedForge', () => {
  it('detects Forgejo/Gitea from /api/v1/version', async () => {
    stubFetch((url) =>
      url.endsWith('/api/v1/version') ? versionResponse('1.21.0') : notFound()
    );
    expect(await detectSelfHostedForge('gitea-h.example')).toBe('forgejo');
  });

  it('falls back to /api/v4/version and detects GitLab', async () => {
    stubFetch((url) =>
      url.endsWith('/api/v1/version')
        ? notFound()
        : url.endsWith('/api/v4/version')
          ? versionResponse('16.0.0')
          : notFound()
    );
    expect(await detectSelfHostedForge('gitlab-h.example')).toBe('gitlab');
  });

  it('accepts a 401 from /api/v4/version with a GitLab response header', async () => {
    stubFetch((url) =>
      url.endsWith('/api/v1/version')
        ? notFound()
        : url.endsWith('/api/v4/version')
          ? new Response('denied', {
              status: 401,
              headers: { 'x-gitlab-meta': '{"version":"1"}' },
            })
          : notFound()
    );
    expect(await detectSelfHostedForge('gitlab-401-header.example')).toBe('gitlab');
  });

  it('accepts a 401 from /api/v4/version with a GitLab response body', async () => {
    stubFetch((url) =>
      url.endsWith('/api/v1/version')
        ? notFound()
        : url.endsWith('/api/v4/version')
          ? new Response(JSON.stringify({ message: '401 Unauthorized' }), { status: 401 })
          : notFound()
    );
    expect(await detectSelfHostedForge('gitlab-401-body.example')).toBe('gitlab');
  });

  it('does not treat a generic 401 as GitLab', async () => {
    stubFetch((url) =>
      url.endsWith('/api/v1/version')
        ? notFound()
        : url.endsWith('/api/v4/version')
          ? new Response('nope', { status: 401 })
          : notFound()
    );
    expect(await detectSelfHostedForge('nothing-401.example')).toBeNull();
  });

  it('returns null when neither endpoint answers', async () => {
    stubFetch(() => notFound());
    expect(await detectSelfHostedForge('nothing-h.example')).toBeNull();
  });

  it('sends no credentials when probing', async () => {
    stubFetch((url) => (url.endsWith('/api/v1/version') ? versionResponse('1.21.0') : notFound()));
    expect(await detectSelfHostedForge('credential-free.example')).toBe('forgejo');
    expect(inits.length).toBeGreaterThan(0);
    for (const init of inits) {
      expect(init?.headers).toBeUndefined();
      expect(init?.body).toBeUndefined();
      expect(init?.redirect).toBe('manual');
    }
  });

  it('caches the result per host without re-fetching', async () => {
    stubFetch((url) => (url.endsWith('/api/v1/version') ? versionResponse('1.21.0') : notFound()));

    expect(await detectSelfHostedForge('cache-h.example')).toBe('forgejo');
    const afterFirst = calls.length;
    expect(afterFirst).toBe(1);

    expect(await detectSelfHostedForge('cache-h.example')).toBe('forgejo');
    expect(calls.length).toBe(afterFirst);
  });
});

describe('resolveBackendWithSelfHosted', () => {
  it('probes by default without the old opt-in env var', async () => {
    stubFetch((url) => (url.endsWith('/api/v1/version') ? versionResponse('1.21.0') : notFound()));
    const backend = await resolveBackendWithSelfHosted('https://unknown-default.example/x/y.git', {});
    expect(backend).toBe('forgejo');
    expect(calls).toEqual(['https://unknown-default.example/api/v1/version']);
  });

  it('a per-repo token file marks GitLab before the endpoint probe runs', async () => {
    stubFetch((url) => (url.endsWith('/api/v1/version') ? versionResponse('1.21.0') : notFound()));
    const repo = repoWithOrigin('git@probe-token.example:acme/widgets.git', 'gitlab.token');
    const backend = await resolveBackendWithSelfHosted(
      'git@probe-token.example:acme/widgets.git',
      {},
      undefined,
      undefined,
      repo
    );
    expect(backend).toBe('gitlab');
    expect(calls).toEqual([]);
  });

  it('a configured host entry wins over a repo token file and the probe', async () => {
    stubFetch((url) => (url.endsWith('/api/v1/version') ? versionResponse('1.21.0') : notFound()));
    const repo = repoWithOrigin('git@forgejo-order.example:acme/widgets.git', 'gitlab.token');
    const backend = await resolveBackendWithSelfHosted(
      'git@forgejo-order.example:acme/widgets.git',
      { FORGEJO_HOST_ORDER: 'forgejo-order.example', FORGEJO_TOKEN_ORDER: 'tok' },
      undefined,
      undefined,
      repo
    );
    expect(backend).toBe('forgejo');
    expect(calls).toEqual([]);
  });

  it('resolveForgeContext uses the repo token file before probing', async () => {
    stubFetch((url) => (url.endsWith('/api/v1/version') ? versionResponse('1.21.0') : notFound()));
    const repo = repoWithOrigin('git@probe-context.example:acme/widgets.git', 'gitlab.token');
    const resolved = await resolveForgeContext(repo);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.ctx.backend).toBe('gitlab');
    expect(calls).toEqual([]);
  });

  it('resolveForgeContext detects GitLab by probe when there is no host entry or token file', async () => {
    stubFetch((url) =>
      url.endsWith('/api/v4/version') ? versionResponse('16.0.0') : notFound()
    );
    const repo = repoWithOrigin('https://probe-gitlab-order.example/acme/widgets.git');
    const resolved = await resolveForgeContext(repo);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.ctx.backend).toBe('gitlab');
    expect(calls).toEqual([
      'https://probe-gitlab-order.example/api/v1/version',
      'https://probe-gitlab-order.example/api/v4/version',
    ]);
  });

  it('detects a host entry from secrets.env without probing', async () => {
    stubFetch(() => notFound());
    const xdg = mkdtempSync(join(tmpdir(), 'probe-xdg-'));
    mkdirSync(join(xdg, 'four-git'));
    writeFileSync(
      join(xdg, 'four-git', 'secrets.env'),
      'GITLAB_HOST_SECRET=gitlab-secret-host.example\nGITLAB_TOKEN_SECRET=tok\n',
      { mode: 0o600 }
    );
    const backend = await resolveBackendWithSelfHosted(
      'git@gitlab-secret-host.example:acme/widgets.git',
      { XDG_CONFIG_HOME: xdg }
    );
    expect(backend).toBe('gitlab');
    expect(calls).toEqual([]);
  });
});
