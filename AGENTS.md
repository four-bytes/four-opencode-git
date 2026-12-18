# AGENTS.md — four-opencode-git

## Pointer
- Meta-repo: `~/four-opencode-plugins/`
- Repo: `four-bytes/four-opencode-git`
- Package: `@four-bytes/four-opencode-git` v0.28.0
- Build: `bun run build` → `dist/four-opencode-git.js`
- Test: `bun test`

## Tool Stack (50 default · 76 with the legacy profile)
**`forge_*` replaces the DUPLICATE provider-specific tools** — only `gh_*`/`gitlab_*`/`forgejo_*` tools that duplicate `forge_*`/`issue_list` are registered with `FOUR_GIT_LEGACY_TOOLS=1` (default off). Provider-only tools with no `forge_*` equivalent (`gh_bot_review`, `gh_release_info`, `gh_pr_comment`, `forgejo_repo_list`, `forgejo_repo_create`, `forgejo_repo_archive`, `gitlab_mr_comment`) stay always on.
### forge_workflow_dispatch — start a CI run
`POST /repos/{repo}/actions/workflows/{file}/dispatches` with `{ref, inputs}` (Forgejo API, GitHub via
`gh api`). Outward-facing: classified `mutating`, only registered with `--allow-write`. Forgejo token
needs `write:repository`. Run id + link when the API returns one (`return_run_info` /
`return_run_details`), else a link to the workflow's runs.

### forge_issue_edit — title/body/milestone of an issue
GitHub `gh api --method PATCH repos/{repo}/issues/{n}` (`-f` raw fields), Forgejo
`PATCH /repos/{repo}/issues/{n}`, GitLab `PUT projects/{id}/issues/{iid}` (body → `description`).
At least one of `title`/`body`/`milestone`; labels/assignees untouched. Replaces `gh_issue_edit` (now legacy).
`milestone` (title, id or `none`): GitHub `-F milestone=<n|null>`, Forgejo `{milestone: id|0}`;
GitLab refuses it. `forge_issue_create` takes the same argument (no `none`).

### forge_milestone_list / _create / _edit — milestones (#136)
Helpers in `src/lib/forge-milestones.ts` (normalize, line format, `matchMilestone`, `parseDue`).
GitHub `gh api repos/{repo}/milestones` (id = `number`), Forgejo `/repos/{repo}/milestones`
(id = `id`). Title resolution: exact, then case-insensitive, then a bare number as id; no/ambiguous
match → one error line, nothing written. Create/edit refuse duplicate titles. list is read-only,
create/edit mutating. GitLab not supported.

### forge_issue_close — GitLab close/reopen (#156)
GitLab `PUT projects/<enc>/issues/<iid>` with `{ state_event: 'close' }`; `reopen: true`
sends `'reopen'` (GitLab only — GitHub/Forgejo return a one-line not-supported message).
Optional comment is posted FIRST (`POST …/issues/<iid>/notes`); a failed comment leaves
the state unchanged. `not_planned` is a plain close on GitLab. `[gitlab] ✓ Closed issue #<n>`.

### forge_ci_runs / forge_ci_log / forge_ci_retry — read CI and retry (#156)
GitHub Actions (`gh api …/actions/runs`), Forgejo Actions (`/actions/runs`, fallback
`/actions/tasks`) and GitLab pipelines (`/projects/<enc>/pipelines` or an MR's
`merge_requests/<pr>/pipelines`, `ref` filter), normalized helpers in `src/lib/forge-ci.ts`
and `src/lib/gitlab-ci.ts`. `forge_ci_log` tails job logs (capped); GitLab reads pipeline
detail, jobs and `jobs/<id>/trace` (404 = no trace available or job not found). `forge_ci_retry`
(GitLab only, mutating/`--allow-write`) POSTs `projects/<enc>/jobs/<id>/retry`. Forgejo 17+ uses
`actions/runs/{id}/jobs` + `actions/jobs/{id}/logs`; 15.x (404) shows job states + run link.
runs/log are read-only.

### git_analyze — Unified Analysis Dispatcher
Collapses 7 metrics into 1 tool schema. Pass `metric` arg to route:
- `curse_score` — rank files by risk (changes × recency × churn)
- `bus_factor` — ownership concentration per directory
- `implicit_coupling` — co-commit pairs → hidden dependencies
- `ownership` — per-file/directory author breakdown
- `blast_radius` — impact analysis: what breaks when touching a file
- `trend` — curse score trajectory (growing risk detection)
- `pr_risk` — change-set risk: uncommitted changes (staged + unstaged) by default;
  pass `base`/`head` for a committed range (`git diff base...head` + commit list,
  base defaults to `origin/main` then `main`, head to `HEAD`)

### issue_list — Forge-Agnostic Issue Dispatcher
One tool, one schema, routed internally. Detects GitHub/GitLab/Forgejo from
`git remote get-url origin` and normalizes every backend to one identical line per
issue (`#N [label] title`). Optional `backend` arg overrides detection; unknown host
returns `No issue backend for <host>.` as a plain string.

### Git Core (3 tools)
- `git_diff` — structured diff output (staged, file, between refs). Saves ~90% tokens
- `git_status` — repo orientation: branch, upstream, ahead/behind, remote, tree counts. Parses `status --porcelain=v2`; `verbose` appends up to 10 changed paths; `refs` appends local+remote branch list (short hash + ahead/behind vs the default branch)
- `git_log_structured` — parsed log with author/date/file filters + `pickaxe`/`grep_diff` history search, `all` (ref decoration) and `range` (e.g. `main..master`). Saves ~50% tokens

### Git write tools (#124)
`git_fetch`, `git_pull`, `git_branch`, `git_worktree`, `forge_branch_cleanup`, `git_commit`, `git_merge` (#168), `git_push`,
`git_post_merge_cleanup` — mutating, only with
`--allow-write`. Rules: one line of output, refuse on a doubtful state (dirty tree, detached HEAD,
diverged branch, current/default/checked-out branch), never `-D`/`--force` blindly (an unmerged
branch goes only when the forge confirms a merged PR/MR with exactly its head; for `git_branch`
deletion including `remote: true` and `git_post_merge_cleanup`, a rebase-merged branch whose head
sha changed is also deleted when a same-repository merged PR/MR names the same source branch and
its non-empty changed-file set is content-identical to the default branch after a `git merge-base`
check, otherwise it stays; `forge_branch_cleanup` keeps exact head-SHA and ancestry-containment
rules), new branches never
track their start point. Network auth in `src/lib/git-auth.ts`: the inherited credential-helper chain is off, host-bound
token via `GIT_ASKPASS` env (never argv/URL/config, redacted), `gh auth git-credential` for
github.com, no redirects, 120 s kill. Remote branch API for all forges: `src/lib/forge-branches.ts`.
Commit/push never touch a protected branch (main, master, remote default, `FOUR_GIT_PROTECTED_BRANCHES`);
commit refuses co-author/tool signatures; push is same-name only, force only with lease.
`git_merge` (#168) merges a ref into a feature branch (`--no-ff`, conflicts reported, `abort`); `git_commit`
concludes a merge in progress: stages the resolutions, refuses open conflicts and conflicted files that
still carry `<<<<<<<`/`>>>>>>>` lines (paths from `diff -z` against the repo root, read errors fail closed;
a file that legitimately contains such a line needs the shell). Full cycle
without shell git: `tests/git-cycle-e2e.test.ts` (fake Forgejo + bare remote).

### GitHub (11 tools)
- `gh_pr_create` — create PR with title/body/base/head
- `gh_pr_comment` — add comment to PR
- `gh_pr_review` — fetch review comments + state
- `gh_pr_comments` — conversation + verdicts + inline comments via GraphQL, open human threads marked
- `gh_pr_status` — PR mergeability (reviews, CI, conflicts)
- `gh_issue_list` — list issues with label/assignee/state filters
- `gh_issue_close` — close issue with zombie detection
- `gh_issue_create` — create issue; validates labels/assignees first, unknown aborts before the POST
- `gh_branch_cleanup` — legacy (GitHub only); use `forge_branch_cleanup`
- `gh_release_info` — structured release metadata
- `gh_bot_review` — parse AI bot reviews (CodeRabbit, cubic-dev); cubic-dev-ai reads open inline review threads via GraphQL (path:line, P1-P3, confidence, suggestion flag, resolved skipped)

### forge_pr_threads: structured format and filters (#129)
`src/lib/review-threads.ts`: filter parsing (`state` / `include_resolved` alias / `since` /
`author` / `path`), `deriveSeverity`, the `structured` line format. Backend mapping:
`ghReviewThreads` (GitHub, `GH_THREADS_QUERY` also reads `originalCommit`, conversation comments
and review bodies) and `gitlabReviewThreads` (GitLab, plus one `GET …/merge_requests/:iid` for the
head sha in structured mode only). The default text output must stay byte-identical without the
new arguments: `tests/forge-pr-threads-structured.test.ts` pins it. Example for agents — open
review points since a date: `forge_pr_threads { pr, format: "structured", state: "open", since: "2026-12-14" }`.

### Comment texts are never truncated (#128)
Every tool that reads comments (issue comments, PR/MR comments, review threads, on all backends)
prints each comment in full through `src/lib/comment-text.ts` `formatCommentBlock`. Limits only by
entry count (`limit`) and marked pagination caps, never by text length. Do not add a char cap or a
first-line summary back.

### GitLab MR discussions (#126)
`forge_pr_comments`, `forge_pr_threads`, `forge_pr_reply_thread`, `forge_pr_resolve_thread` and the
review lines of `forge_pr_status` route GitLab to `src/lib/gitlab-discussions.ts`
(`GET …/merge_requests/:iid/discussions`, `PUT …/discussions/:id?resolved=true`,
`POST …/discussions/:id/notes`, `GET …/approvals`), all through `gitlabApi` (host-bound token, no
redirects). System notes are dropped; the discussion id is the thread handle.

### GitLab MR merge (#150)
`forge_pr_merge` on GitLab calls `PUT projects/<enc>/merge_requests/<iid>/merge` (`merge`,
`squash`, `fast-forward-only`), maps `delete_branch` to `should_remove_source_branch` and
project settings to clear errors (squash "Do not allow", rebase needed for fast-forward,
threads must be resolved, pipelines must succeed). Same refusals as GitHub/Forgejo: MR not
open, conflicts, open human threads. `rebase: true` runs `PUT …/rebase` only when asked,
then polls `GET …/merge_requests/<iid>?include_rebase_in_progress=true` (default 2s
interval, 60s timeout) until the async rebase finishes, names a non-empty `merge_error`
and refuses on timeout; the context abort signal aborts polling. Helpers in
`src/tools/gitlab-mr-merge.ts`.

### forge_pr_wait_review + GitLab award emoji (#158)
`forge_reaction_list` on GitLab reads MR award emoji (`merge_requests/<iid>/award_emoji`,
404 fallback `issues/<iid>/award_emoji`) through `gitlabApiPaged` in
`src/lib/gitlab-utils.ts` (per_page=100, bounded pages) and groups by emoji name with
users. `forge_pr_wait_review` (`src/tools/forge-pr-wait-review.ts`) polls a GitLab MR
every `interval_s` (default 60) until done or `timeout_s` (default 1800): head sha, paged
status award emoji, paged review notes (`pr-agent` state marker, `last_run.head_sha`
match); optional `bot_user`. Abortable; returns one compact line without the review body.
GitHub/Forgejo → `not supported yet`. Pure helpers in `src/lib/pr-agent-review.ts`.

### GitLab issue and label backend (#141)
`forge_issue_create`, `forge_issue_get`, `forge_issue_comment_create`/`_list`, `issue_list` and the
`forge_label_*` tools work on GitLab, including self-hosted hosts (`gitlab.scale.sc`), reusing the
existing GitLab host/token config (#82) and `gitlabApi`. Shared helpers in `src/lib/gitlab-issues.ts`.
Nested group paths are URL-encoded (`group%2Fsubgroup%2Fproject`). Labels are validated before
create/apply/remove; GitLab `forge_issue_create` refuses a milestone; labels apply to issues only.
Per-repo token lookup falls back from a linked worktree root to the main checkout root (#157).

### GitLab (4 tools)
- `gitlab_mr_create` — create merge request
- `gitlab_mr_comment` — add comment to MR
- `gitlab_mr_status` — check MR state/mergeability/pipelines
- `gitlab_issue_list` — list issues (state/label/assignee/search), one line per issue

### Forgejo (14 tools)
- `forgejo_issue_list` — list issues (state/label/assignee), one line per issue
- `forgejo_issue_view` — issue detail, full body, comment count
- `forgejo_issue_create` — create issue with labels in one call; unknown label → nothing created
- `forgejo_issue_comment` — comment on issue/PR (API body argument, no shell)
- `forgejo_issue_comments` — comments with full text, newest N
- `forgejo_issue_close` — close issue with optional API-posted comment + linked-PR (zombie) check
- `forgejo_pr_create` — open PR (head = current branch, base = default branch)
- `forgejo_pr_status` — PR state + mergeability + open human threads; resolves `closed` + not-merged into `merged_via git-squash` via git
- `forgejo_pr_comments` — conversation + verdicts + inline comments, open human threads marked
- `forgejo_pr_merge` — API merge (squash + delete branch default); refuses closed/conflicted PRs and open human threads (bots never block)
- `forgejo_pr_close` — close without merging, optional comment
- `forgejo_repo_list` — repositories one line each (visibility, archived, description); `org` lists an org
- `forgejo_repo_create` — create repo (user or org namespace), private by default; existing repo reported by `owner/name`
- `forgejo_repo_archive` — set/clear `archived` on `owner/repo` (default: origin repo)

## Architecture
- Entry: `src/four-opencode-git.ts` — registers all 50 tools (76 with `FOUR_GIT_LEGACY_TOOLS=1`)
- Tools: `src/tools/` — one file per tool; analysis tools export execute fns used by git_analyze dispatcher
- Lib: `src/lib/` — git-utils.ts, gh-utils.ts, gh-reviews.ts, gitlab-utils.ts, forgejo-utils.ts, forge-hosts.ts, forgejo-reviews.ts, secrets.ts, plugin-log.ts, debug-logger.ts, diff-parse.ts, pr-agent-review.ts
- Tests: `tests/` — bun-native

## Dependencies
- `@opencode-ai/plugin` 1.15.13 (exact pin)
- Bun runtime, ESM modules
- `gh` CLI for GitHub tools
- Forgejo and GitLab REST APIs — no `fj` / `glab` CLI dependency. Tokens per host in
  `~/.config/four-git/secrets.env` (`FORGEJO_HOST_<NAME>` + `FORGEJO_TOKEN_<NAME>`,
  `GITLAB_HOST_<NAME>` + `GITLAB_TOKEN_<NAME>`), matched against the origin hostname; never
  written into `process.env`, never sent to another host (`src/lib/secrets.ts`,
  `src/lib/forge-hosts.ts`, `src/lib/forgejo-utils.ts`, `src/lib/gitlab-utils.ts`)
- Gitea = Forgejo-compatible API (same `FORGEJO_*` host/token vars); self-hosted detection
  is on by default: configured host entries (env + `secrets.env`) → per-repo GitLab token
  file `.local/opencode/gitlab*.token` → bounded, read-only, credential-free endpoint probe
  (`/api/v1/version`, `/api/v4/version`, cached per host; 401 with a GitLab header/body counts).
  GitLab works without a host entry using the origin host as API base (#145).

## Loading
```jsonc
// opencode.json
"plugin": ["file:///path/to/four-opencode-git/dist/four-opencode-git.js"]
```
Optional — omit for projects that don't use git.

- **Console logging:** Plugins MUST use `_client?.app?.log()` for all logging in plugin mode — `console.log` / `console.warn` / `console.error` is ONLY permitted for the initial startup `"init"` message. Console output in plugin mode breaks the terminal UI.
