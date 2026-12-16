// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { resolveForgeContext, type Backend } from '../lib/forge-resolver';
import { runGh } from '../lib/gh-utils';
import { forgejoApi, getForgejoConfig } from '../lib/forgejo-utils';
import { logDebugEvent } from '../lib/debug-logger';

/** A workflow file name: `demo-image.yml` — no path, no query. */
const WORKFLOW_RE = /^[A-Za-z0-9._-]+\.ya?ml$/;
/** Input names as GitHub and Forgejo accept them; also keeps `gh -f inputs[k]=v` unambiguous. */
const INPUT_KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** Pure: validate arguments, `null` when fine. Exported for testing. */
export function dispatchArgError(
  workflow: string,
  ref: string | undefined,
  inputs: Record<string, string>
): string | null {
  if (!WORKFLOW_RE.test(workflow)) {
    return `Error: workflow must be a workflow file name such as "demo-image.yml" (got "${workflow}").`;
  }
  if (ref !== undefined && (ref.trim() === '' || /\s/.test(ref))) {
    return `Error: ref must be a branch, tag or SHA without whitespace (got "${ref}").`;
  }
  const bad = Object.keys(inputs).filter((k) => !INPUT_KEY_RE.test(k));
  if (bad.length > 0) return `Error: invalid input name(s): ${bad.join(', ')}.`;
  return null;
}

/** Pure: one confirmation block. Exported for testing. */
export function formatDispatch(opts: {
  backend: 'github' | 'forgejo';
  repo: string;
  workflow: string;
  ref: string;
  inputs: Record<string, string>;
  runId?: number | string;
  runNumber?: number | string;
  runUrl?: string;
  listUrl: string;
}): string {
  const keys = Object.keys(opts.inputs);
  const inputs = keys.length > 0 ? keys.map((k) => `${k}=${opts.inputs[k]}`).join(', ') : '—';
  const lines = [
    `[${opts.backend}] ✓ Dispatched ${opts.workflow} on ${opts.ref} (${opts.repo})`,
    `  inputs  ${inputs}`,
  ];
  if (opts.runId !== undefined || opts.runNumber !== undefined) {
    const parts: string[] = [];
    if (opts.runId !== undefined) parts.push(`id ${opts.runId}`);
    if (opts.runNumber !== undefined) parts.push(`#${opts.runNumber}`);
    lines.push(`  run     ${parts.join(' · ')}${opts.runUrl ? `  ${opts.runUrl}` : ''}`);
  } else {
    lines.push(`  run     the API returned no run id — newest run of the workflow: ${opts.listUrl}`);
  }
  return lines.join('\n');
}

/** Map an HTTP failure to one line with a hint for the common causes. Exported for testing. */
export function formatDispatchError(workflow: string, ref: string, status: number, error?: string): string {
  const detail = error ? `: ${error}` : '';
  let hint = '';
  if (status === 401 || status === 403) {
    hint = ' — the token needs write access to the repository (Forgejo scope "write:repository", GitHub "actions: write" / "repo" + "workflow").';
  } else if (status === 404) {
    hint = ' — check the workflow file name and that the ref exists.';
  } else if (status === 422 || status === 400) {
    hint = ' — check that the workflow has a workflow_dispatch trigger and that the inputs match it.';
  }
  return `✗ Dispatch of ${workflow} on ${ref} failed (HTTP ${status}${detail})${hint}`;
}

// ────────────────────────────────────────────────────────────────
// Forgejo
// ────────────────────────────────────────────────────────────────

async function dispatchForgejo(
  repo: string,
  workflow: string,
  refArg: string | undefined,
  inputs: Record<string, string>,
  cwd: string
): Promise<string> {
  const cfg = getForgejoConfig(cwd);
  if (!cfg.ok) return cfg.message;
  const config = cfg.config;

  let ref = refArg;
  if (!ref) {
    const info = await forgejoApi(`/repos/${repo}`, config);
    if (!info.ok || !info.data?.default_branch) {
      return `Failed to read the default branch of ${repo}: ${info.error ?? 'no default_branch'}`;
    }
    ref = String(info.data.default_branch);
  }

  // `return_run_info` asks Forgejo for the created run; versions without it
  // ignore the field and answer 204.
  const result = await forgejoApi(
    `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
    config,
    { method: 'POST', body: { ref, inputs, return_run_info: true } }
  );
  if (!result.ok) return formatDispatchError(workflow, ref, result.status, result.error);

  const web = `${config.host}/${repo}`;
  const run = result.data && typeof result.data === 'object' ? result.data : null;
  const runNumber = run?.run_number ?? run?.index;
  logDebugEvent('forge_workflow_dispatch.done', { backend: 'forgejo', repo, workflow, ref });
  return formatDispatch({
    backend: 'forgejo',
    repo,
    workflow,
    ref,
    inputs,
    runId: run?.id,
    runNumber,
    runUrl: runNumber !== undefined ? `${web}/actions/runs/${runNumber}` : undefined,
    listUrl: `${web}/actions?workflow=${encodeURIComponent(workflow)}`,
  });
}

// ────────────────────────────────────────────────────────────────
// GitHub
// ────────────────────────────────────────────────────────────────

/** `gh api` field flags for one dispatch. Exported for testing. */
export function ghDispatchArgs(
  repo: string,
  workflow: string,
  ref: string,
  inputs: Record<string, string>,
  returnRunDetails: boolean
): string[] {
  const args = [
    'api',
    '--method',
    'POST',
    `repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
    '-f',
    `ref=${ref}`,
  ];
  // `-f` sends raw strings (no `@file` expansion); `inputs[k]=v` nests into an object.
  for (const [k, v] of Object.entries(inputs)) args.push('-f', `inputs[${k}]=${v}`);
  if (returnRunDetails) args.push('-F', 'return_run_details=true');
  return args;
}

async function dispatchGithub(
  repo: string,
  workflow: string,
  refArg: string | undefined,
  inputs: Record<string, string>,
  cwd: string
): Promise<string> {
  const ref = refArg || (await runGh(['api', `repos/${repo}`, '--jq', '.default_branch'], cwd)).trim();
  if (!ref) return `Failed to read the default branch of ${repo}.`;

  let raw: string;
  try {
    raw = await runGh(ghDispatchArgs(repo, workflow, ref, inputs, true), cwd);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // A host without run details rejects the field (422 → nothing dispatched): retry without it.
    if (!msg.includes('return_run_details')) throw err;
    raw = await runGh(ghDispatchArgs(repo, workflow, ref, inputs, false), cwd);
  }

  let run: any = null;
  if (raw) {
    try {
      run = JSON.parse(raw);
    } catch {
      run = null;
    }
  }
  logDebugEvent('forge_workflow_dispatch.done', { backend: 'github', repo, workflow, ref });
  return formatDispatch({
    backend: 'github',
    repo,
    workflow,
    ref,
    inputs,
    runId: run?.workflow_run_id,
    runUrl: run?.html_url,
    listUrl: `https://github.com/${repo}/actions/workflows/${encodeURIComponent(workflow)}`,
  });
}

// ────────────────────────────────────────────────────────────────
// Tool definition
// ────────────────────────────────────────────────────────────────

export const forgeWorkflowDispatchTool = tool({
  description:
    'START a CI workflow run (workflow_dispatch) on the current repo regardless of forge — outward-facing: the run executes the workflow, which may build, publish or deploy. Detects GitHub/Forgejo from the origin remote (override with `backend`); GitLab is not supported. `workflow` is the file name (e.g. `demo-image.yml`), `ref` defaults to the default branch, `inputs` are string key/values. Returns a compact confirmation with the run id and link when the API returns one, else a link to the workflow\'s runs.',
  args: {
    workflow: tool.schema.string().describe('Workflow file name, e.g. "demo-image.yml"'),
    ref: tool.schema.string().optional().describe('Branch, tag or SHA to run on (default: the default branch)'),
    inputs: tool.schema
      .record(tool.schema.string(), tool.schema.string())
      .optional()
      .describe('workflow_dispatch inputs as string key/values, e.g. {"deploy": "shop"}'),
    repo: tool.schema.string().optional().describe('Repo in owner/repo format (overrides detection target)'),
    backend: tool.schema.enum(['github', 'gitlab', 'forgejo']).describe('Force a backend').optional(),
  },
  async execute(args, ctx) {
    const workflow = ((args.workflow as string) ?? '').trim();
    const ref = (args.ref as string | undefined)?.trim() || undefined;
    const rawRef = args.ref as string | undefined;
    const inputs = (args.inputs as Record<string, string> | undefined) ?? {};
    const repoArg = args.repo as string | undefined;
    const backendOverride = args.backend as Backend | undefined;
    const cwd = ctx.directory;

    logDebugEvent('forge_workflow_dispatch.start', { workflow, ref, inputs: Object.keys(inputs) });

    try {
      const invalid = dispatchArgError(workflow, rawRef, inputs);
      if (invalid) return invalid;

      const resolved = await resolveForgeContext(cwd, { backend: backendOverride, repo: repoArg });
      if (!resolved.ok) return resolved.message;
      const { backend, repo } = resolved.ctx;

      logDebugEvent('forge_workflow_dispatch.target', { backend, repo });

      if (backend === 'gitlab') return 'GitLab workflow dispatch is not supported (pipelines are triggered differently).';
      return backend === 'forgejo'
        ? await dispatchForgejo(repo!, workflow, ref, inputs, cwd)
        : await dispatchGithub(repo!, workflow, ref, inputs, cwd);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logDebugEvent('forge_workflow_dispatch.error', { error: msg });
      return `Error dispatching workflow: ${msg}`;
    }
  },
});
