# HISTORY — four-opencode-git

## 0.28.0 — git_merge, and git_commit concludes a merge (#168)
- New `git_merge` (mutating, `--allow-write`): merges `ref` into the current branch with
  `--no-ff`, so a feature branch stays current with its base without a rebase and force push.
  Clean merge: `✓ merged <ref> (<sha>) into <branch>: <merge sha> (n file(s), +a -d)`; a ref
  already contained is reported, nothing committed. Conflict: one line with the conflicted paths,
  the tree stays in the merge state; `abort: true` runs `git merge --abort`. Optional `message`
  (signature check as in `git_commit`). Refuses a detached HEAD, a default/protected branch,
  tracked changes, an unfinished merge/rebase, an unknown or option-like ref.
- `git_commit` concludes a merge in progress: `paths`/`all` stage the resolved files, open
  conflicts are refused with their paths, the commit takes the whole merge, `message` is optional
  there (git's merge message). Outside a merge it still requires a message. A conflicted file
  that still carries `<<<<<<<`/`>>>>>>>` lines is refused before staging, since `git add` would
  mark it resolved markers and all (also with `all: true`).
- The second gap in #168 (a worktree branch tracking `origin/main`) was already closed:
  `git_worktree add` and `git_branch` create branches with `--no-track`.
- Tool count 50 (76 with the legacy profile); read-only profile unchanged (20/32).

## 0.27.2 — gh_bot_review reads cubic-dev-ai inline review threads (#161)
- `gh_bot_review` now reads cubic-dev-ai inline findings from GraphQL review threads
  (`fetchGhThreadData` + `mapGhThreads`) instead of only REST reviews/issue comments, so open
  inline cubic findings no longer collapse to `No bot findings`. Resolved threads are skipped
  and only threads rooted by a login containing `cubic-dev-ai` (`cubic-dev-ai[bot]`) are read.
- New `parseCubicInlineFinding` extracts P1-P3 severity, `<!-- metadata:{"confidence":N} -->`
  confidence, a whitespace-collapsed one-line description, and whether a ```suggestion block
  is attached (with its content). Findings carry `location` (`path:line`), `confidence`,
  `hasSuggestion` and `threadId`; `parseCubicDev` XML severity now accepts P3 too.
- coderabbitai/dependabot REST review/comment parsing is unchanged; cubic REST reviews and
  comments are skipped when inline threads are the source (no duplicate/resolved-summary
  noise). GraphQL failures surface as `Error: ...` through the existing catch.
- Tests cover a recorded cubic inline comment fixture, the open/resolved/non-cubic thread
  collector, and P3 XML severity.

## 0.27.1 — Cleanup keeps no local branch after a GitLab rebase-merge (#164)
- `MergedHead` now carries the optional `sourceBranch` where each backend exposes
  it (GitLab `mr.source_branch`, GitHub `headRefName`, Forgejo `head.label` with
  `head.ref` fallback; fork
  filtering and exact head-sha matching are unchanged).
- `git_branch delete` and `git_post_merge_cleanup` fall back when no merged PR/MR
  has exactly the branch tip: a same-repository merged PR/MR naming the same source
  branch counts only when the tip is a real commit, `git merge-base <tip> <target>`
  succeeds against the default branch (`refs/remotes/<remote>/<default>` if present,
  else `refs/heads/<default>`), the branch's changed files are non-empty, and
  `git diff --quiet <tip> <target> -- <changed files>` exits 0. Any mismatch or git
  failure keeps the branch. `remote:true` applies the same verified fallback before
  deleting on the forge and keeps the existing not-merged refusal otherwise; the local
  branch can already be deleted before a later remote verification or fetch refuses, so
  a `remote:true` refusal can leave a partial deletion (remote branch kept).
- Tests cover a fake GitLab rebase-merged MR with a changed head sha (local delete,
  remote delete, mismatch/empty/no-source-branch keeps) and a full
  `git_post_merge_cleanup` fast-forward-and-delete run.

## 0.27.0 — GitLab async rebase polling in forge_pr_merge (#163)
- `forge_pr_merge` with `rebase: true` on GitLab now waits for GitLab's asynchronous
  rebase after `PUT …/rebase`: it polls
  `GET projects/<enc>/merge_requests/<iid>?include_rebase_in_progress=true` (default
  ~2s interval, ~60s timeout) until `rebase_in_progress` is false, reports a non-empty
  `merge_error` and never merges in that case, and returns a clear timeout refusal.
  Older GitLab without `rebase_in_progress` counts as finished immediately.
- After the rebase finishes it re-reads the MR (latest sha/status), re-runs the pre-merge
  refusal and `gitlabNeedsRebase`, then merges as before.
- The tool context abort signal (`abort`/`signal`) is threaded through `gitlabApi` and
  the abortable poll sleep; abort returns a clear "merge aborted — not merged" line.
  `mergeGitlabMr` accepts optional `{ rebasePollMs, rebaseTimeoutMs, signal }` for tests.
- Tests cover async in-progress → finished polling (new sha merged), timeout, and
  `merge_error` refusal against a fake GitLab; `forge_pr_merge` description updated.

## 0.26.0 — GitLab issue close/reopen + CI pipelines, logs and retry (#156)
- `forge_issue_close` supports GitLab: `PUT projects/<enc>/issues/<iid>` with `state_event: close`
  or `reopen` (`reopen: true`, GitLab only; other forges return a not-supported line). The optional
  comment is posted first; a failed comment leaves the state unchanged; `not_planned` is a plain close.
- `forge_ci_runs` lists GitLab pipelines (`&ref=`, or an MR's via `pr`), maps final states to
  `completed`, sorts newest first and caps at 5 pages of 100. `forge_ci_log` reads pipeline detail,
  jobs (`stage: name`, 10 pages of 100) and traces via `gitlabApiText` (404 prints the no-log line).
- New `forge_ci_retry` (GitLab only, mutating/`--allow-write`) POSTs `projects/<enc>/jobs/<job>/retry`
  and prints the new job id/name/status/url.
- Counts: 48 default (19 read-only, 29 withheld), 74 legacy (31 read-only, 43 withheld).

## 0.25.1 — Per-repo GitLab token from a linked worktree (#157)
- `src/lib/gitlab-utils.ts` resolves the main worktree root via
  `git rev-parse --git-common-dir` (its parent, relative output resolved against `cwd`,
  failure/empty falls back to `cwd`). When `<worktree-root>/.local/<client>/gitlab*.token`
  is absent, `getGitLabConfig`, `hasGitlabProjectTokenFile` and `listGitlabProjectTokenFiles`
  fall back to the main checkout's `.local/<client>`; a worktree-local token still wins,
  the mode-600 check applies to the main file too and the error names the actual file.
- Tests in `tests/gitlab-project-token.test.ts` cover a linked worktree reading the main
  checkout token, mode-644 refusal naming the main file and worktree-local precedence.

## 0.25.0 — GitLab award emoji and pr-agent wait (#158)
- `forge_reaction_list` on GitLab lists award emoji from the MR endpoint
  (`GET projects/<enc>/merge_requests/<iid>/award_emoji`, 404 falls back to
  `issues/<iid>/award_emoji`), paged (`per_page=100`, bounded) via a reusable
  `gitlabApiPaged` helper in `src/lib/gitlab-utils.ts`. Output groups by emoji name
  in first-occurrence order with users (`name ×N — @user…`) and a total line.
  GitLab `forge_reaction_add` stays unsupported.
- New `forge_pr_wait_review` polls a GitLab MR every `interval_s` (default 60) until
  pr-agent finishes or `timeout_s` (default 1800): MR head sha, paged status award emoji
  (`eyes` running, `white_check_mark` clean, `warning` findings, `heavy_minus_sign`
  skipped, `x` failed; optional case-insensitive `bot_user`) and paged review notes
  (`last_run.head_sha` must match; skipped/failed return immediately). One compact line:
  status, short head sha, active/resolved findings, `security concerns=yes|no` — never the
  review body. Timeout/abort return the last seen state; abort wakes the sleep and is passed
  to `gitlabApi`. GitHub/Forgejo return `not supported yet`.
- Pure helpers in `src/lib/pr-agent-review.ts`; tests in
  `tests/gitlab-pr-wait-review.test.ts` and `tests/forge-reaction.test.ts` cover paging,
  MR→issue fallback, stale head, failed/skipped, timeout and abort against a fake GitLab.
  Tool counts: 48 default (20 read-only) / 74 legacy (32 read-only).

## 0.24.0 — GitLab merge permission on protected branches (#154)
- `forge_pr_merge` on GitLab now reads the target branch protection
  (`GET projects/<enc>/protected_branches/<branch>`) and the token role from
  `GET projects/<enc>` (`permissions.project_access` / `group_access`, highest level)
  before merging. A Developer token on a Maintainers-only protected branch is refused
  without a merge call, naming the role, branch, allowed merge roles and the fix
  (Settings → Repository → Protected branches).
- A 401/403 from the merge endpoint maps to the same role/protected-branch explanation
  (using the gathered info, graceful when unavailable).
- `forge_pr_status` on GitLab adds `can merge: yes|no (<role> vs. allowed to merge:
  <allowed or "not protected">)`; a 404 on the protected-branch lookup means not
  protected and never fails the status.
- README troubleshooting row for GitLab HTTP 401/403 on merge; tests cover the Developer
  refusal without a merge call, an allowed role proceeding, 401/403 mapping and the
  status line.

## 0.23.1 — forge_issue_comment_list limit returns the newest comments (#152)
- All three comment formatters (`formatGhIssueComments`, `formatGitlabIssueComments`,
  `formatForgejoIssueComments`) now sort comments chronologically ascending by `created_at`
  before slicing `slice(-limit)`, so `limit` always selects the newest N comments regardless
  of the API's raw order. A shared `sortCommentsAscending` helper in `src/lib/comment-text.ts`
  keeps the logic in one place; displayed order stays oldest-first within the shown window,
  headers (`last X of Y`) and the `none` wording are unchanged.
- GitLab `listGitlabIssueComments` requests newest-first pages with
  `sort=desc&order_by=created_at` on the notes URL, so the 10-page bound keeps the newest notes.
- New tests on all three fake forges: GitLab (URL assertions, newest-first three-comment
  `limit: 1`, system-note filtering), Forgejo (unsorted list and three-comment `limit: 1`),
  GitHub (formatter sort test plus tool execute through a mocked `runGh` returning three
  comments).

## 0.23.0 — forge_pr_merge for GitLab merge requests (#150)
- `forge_pr_merge` now supports GitLab: `PUT projects/<enc>/merge_requests/<iid>/merge`
  with `merge` (the project's merge method decides), `squash` (`squash: true`, refused with
  a clear error when the project squash option is "Do not allow") and `fast-forward-only`
  (needs the project merge method "Fast-forward merge").
- `delete_branch` maps to `should_remove_source_branch`; the head `sha` is sent with the
  merge call. The same refusals as GitHub/Forgejo: MR not open, conflicts, open human
  threads (bots never block). Project settings map to clear errors: squash not allowed,
  fast-forward needs a rebase, threads must be resolved, pipelines must succeed.
- Optional `rebase: true` calls `PUT …/rebase` first when fast-forward/semi-linear needs it
  (only when asked explicitly), then re-reads the MR and merges.
- Token and host come from the existing GitLab config (`.local/<client>/`, #148) via
  `gitlabApi`. Tests in `tests/gitlab-mr-merge.test.ts` cover merge, squash refused by the
  project, fast-forward with rebase needed, explicit rebase and unresolved threads.

## 0.22.0 — Per-client token directory (#148)
- The per-repo GitLab token directory is now chosen by client profile: `--client claude|opencode`
  on the MCP CLI and `FOUR_GIT_CLIENT` in the environment (precedence: explicit flag > env >
  default `opencode`). The opencode plugin path keeps the default `opencode`.
- Only two fixed directory names are accepted: `claude` → `.local/claude` and
  `opencode` → `.local/opencode`. No free path input and no fallback to the other client's
  directory. An invalid `--client` value is a usage error (exit 2); an invalid
  `FOUR_GIT_CLIENT` is a configuration error naming the allowed values.
- `getGitLabConfig`, `listGitlabProjectTokenFiles` and `hasGitlabProjectTokenFile` (backend
  detection in `forge-resolver.ts`) all use the selected profile. Missing-token errors name
  the expected file (`<repo-root>/.local/<client>/gitlab.token` or `gitlab-<label>.token`) in
  both the host-entry and no-host-entry paths; the mode 600 / group-world permission check
  stays enforced and token values are never printed.
- Tests: `tests/gitlab-project-token.test.ts` covers both profiles, `FOUR_GIT_CLIENT`, invalid
  profile, no cross-client fallback (host entry and no host entry), expected-file messages and
  mode-644 refusal; `tests/mcp.test.ts` covers flag parsing/precedence, invalid flag/env,
  USAGE and a real child process where `--client claude` reads `.local/claude` against a
  local fake GitLab. README documents `--client`, `FOUR_GIT_CLIENT`, fixed directories, no
  fallback and the expected-file troubleshooting rows.

## 0.21.0 — self-hosted GitLab detection (#145)
- Forge tools now share one backend resolver and detect self-hosted GitLab in order:
  configured host entries (env merged with `secrets.env`, env wins per key), then a
  per-repo token file `<repo-root>/.local/opencode/gitlab*.token`, then the bounded
  credential-free endpoint probe (`/api/v1/version`, `/api/v4/version`).
- The endpoint probe is on by default (cached per host, no credentials) in every forge
  tool; a 401 from `/api/v4/version` with a GitLab-specific header or body counts as a
  GitLab signal. `FOUR_GIT_AUTO_DETECT_SELF_HOSTED` is no longer needed.
- Self-hosted GitLab works without any `GITLAB_HOST_*`/`GITLAB_TOKEN_*` host entry:
  the API base is `https://<origin hostname>` from the origin remote, and the token
  comes from `gitlab.token` or a single `gitlab-<label>.token` (several labelled files
  are refused with a clear error). Host entries still keep their configured base and
  the #142 precedence (repo token file > exported env > `secrets.env`).
- Tests: `tests/mcp-gitlab-selfhosted-e2e.test.ts` exercises issue create, label list
  and MR create over MCP with an empty `secrets.env` and only `gitlab-scale.token`;
  focused detection-order, no-host-entry, ambiguity, probe-default/401 and precedence
  tests added.

## 0.20.1 — Post-merge cleanup finds squash-merged PRs on all forges (#139)
- `git_post_merge_cleanup`, `git_branch delete` and `forge_branch_cleanup` now look up
  merged PRs/MRs by the exact head commit sha instead of the source branch name, so
  squash/rebase-merged branches are still deleted. Forgejo rewrites `head.ref` to
  `refs/pull/<n>/head` after deleting the branch, GitLab keeps MRs after the source
  branch is gone, and GitHub can return a rewritten `headRefName`. A branch whose head
  sha does not match a merged PR/MR is never deleted.
- Forgejo same-repository detection accepts matching `head.repo.full_name` or
  `repo_id`; GitLab only considers `state=merged` MRs and falls back to
  `diff_refs.head_sha` when `sha` is missing. Open-PR head tracking also records
  `head.label`.
- Tests cover squash, merge-commit, fast-forward/rebase, a remote branch already deleted,
  self-hosted GitLab, sha mismatch, and the end-to-end cycle with a fake Forgejo that
  rewrites `head.ref` after a merge with `delete_branch_after_merge`.

## 0.20.0 — GitLab token per repo (#142)
- `getGitLabConfig` reads a per-repo project access token from
  `<repo-root>/.local/opencode/gitlab-<label>.token` (lowercase `<NAME>` of the matching
  `GITLAB_HOST_<NAME>` entry, e.g. `GITLAB_HOST_SCALE` → `gitlab-scale.token`; the unlabelled
  entry and bare gitlab.com token use `gitlab.token`). It takes precedence over the host
  entry's token from env or `~/.config/four-git/secrets.env`, so two repos on one host can
  use different tokens.
- The file only supplies the token: the API base always comes from the host entry (never
  the file), and the token is sent only to the origin remote's host.
- A token file with group or world permissions is refused with a message naming the file,
  never the token; empty or whitespace-containing files are refused too.
- README documents naming, precedence and troubleshooting. Tests in
  `tests/gitlab-project-token.test.ts` cover two repos on one host against a fake GitLab,
  mode-644 refusal and that no token appears in output.

## 0.19.0 — GitLab issue and label backend (#141)
- `forge_issue_create`, `forge_issue_get`, `forge_issue_comment_create`, `forge_issue_comment_list`,
  `issue_list` and the `forge_label_*` tools now work on GitLab, including self-hosted hosts
  (`gitlab.scale.sc`). Shared helpers in `src/lib/gitlab-issues.ts`; every call goes through the
  existing `gitlabApi` config/token lookup (#82), no second token path.
- Nested group paths (`group/subgroup/project`) are kept whole and URL-encoded
  (`group%2Fsubgroup%2Fproject`) in the API path, from the origin remote and from `repo` overrides.
- `forge_issue_create`: validates label names against the project before the POST (unknown label
  aborts, nothing created), sends `description`/`labels`; milestone is refused on GitLab.
- `forge_issue_get`: iid, title, state, labels, assignees, full description, comment count
  (`user_notes_count`, falling back to counting non-system notes), URL.
- `forge_issue_comment_create` / `_list`: issue notes endpoint; system notes filtered; full text
  never truncated; up to 10 pages of 100 notes marked when truncated.
- Labels: `forge_label_list` / `_create` (GitLab gets the leading `#` colour) / `_apply` / `_remove`
  validate labels first and apply/remove on issues (`add_labels` / `remove_labels`).
- Tests: `tests/gitlab-issues.test.ts` against a fake GitLab API (bounded, no network) with
  `GITLAB_HOST_SCALE`/`GITLAB_TOKEN_SCALE` from `secrets.env`, nested paths and all tools.
- Tool counts unchanged: 47 default (19 read-only), 73 legacy (31 read-only).

## 0.18.0 — forge milestone tools (#136)
- New `forge_milestone_list` (read-only): milestones one line each (id, title, state, due date,
  open/closed counts, description head), `state` filter; with `milestone` the issues of that
  milestone (GitHub: pull requests filtered out).
- New `forge_milestone_create` and `forge_milestone_edit` (mutating, only with `--allow-write`):
  title, description, due date (`YYYY-MM-DD` or ISO 8601; `none` clears on GitHub, the Forgejo API
  cannot), state. Duplicate titles and id-like titles are refused.
- `forge_issue_edit` and `forge_issue_create` take an optional `milestone` (title or id; `none`
  clears on edit). Resolved to the id before any write; no or ambiguous match → one error line.
  GitHub `-F milestone=<n|null>`, Forgejo `milestone: id|0`. GitLab: not supported.
- Shared helpers `src/lib/forge-milestones.ts`. GitHub and Forgejo only.
- Tests: `tests/forge-milestones.test.ts` (Forgejo via mocked fetch, GitHub via mocked runGh,
  mock restored after the file).
- Tool counts: 47 default (19 read-only), 73 legacy (31 read-only).

## 0.17.0 — git write tools, part B (#124)
- New, mutating (only with `--allow-write`): `git_commit` (paths / all / staged; refuses a detached
  HEAD, a protected branch, an unfinished merge/rebase, an empty commit and a message with a
  co-author or tool signature — never adds one), `git_push` (current branch to the same name,
  explicit refspec, upstream set; refuses protected branches and a branch tracking another branch;
  `force` only as `--force-with-lease` on the last fetched state), `git_post_merge_cleanup` (fetch
  --prune, switch to the default branch, fast-forward, delete the merged branch with the git_branch
  rules; refuses a dirty tree and a default branch checked out in another worktree).
- Protected branches: main, master, the remote default plus `FOUR_GIT_PROTECTED_BRANCHES`.
- `forge_pr_merge` (GitHub/Forgejo) now points to `git_post_merge_cleanup` instead of a shell
  `git branch -D` line.
- Acceptance test `tests/git-cycle-e2e.test.ts`: issue → branch → commit → push → PR → squash
  merge → cleanup with tools only, against a stateful fake Forgejo and a local bare remote.
- Re-review follow-ups: control test for an option-like `branch.<n>.merge` (resolvable through a
  wildcard fetch refspec), runtime test that ssh receives a blank `SSH_ASKPASS` and
  `SSH_ASKPASS_REQUIRE=never`.
- Tool counts: 44 default (18 read-only), 70 legacy (30 read-only).
- Review hardening (before merge): the remote default branch is resolved live for commit, push and
  cleanup (forge API for a forge-hosted origin, else `ls-remote --symref` through the auth path,
  20 s), the cached `<remote>/HEAD` only adds to it; unresolvable → refused (fail safe). Commit
  checks the branch's upstream remote; a URL/path remote is asked directly; `gitAuthFor` plans a
  URL remote for itself. `git_post_merge_cleanup` rejects remote `.`. Commit and push no longer
  read git's prose (locale): pre-checks by exit code, `--numstat`, `push --porcelain` flags. Tests:
  default `trunk` with missing/stale/foreign HEAD, upstream remote, URL remote, fail safe, no
  remote; deletion in `paths`; locale; push over real HTTPS (push URL decides the token, Basic auth
  via askpass only, inherited askpass never run, token redacted from a server message).
- Second review round: the live lookup is bounded — `forgejoApi`/`gitlabApi` take `timeoutMs`
  (AbortSignal), `runGh` now kills `gh` on its timeout (the parameter was ignored), the forge
  lookup is capped at 5 s and raced, then ls-remote (20 s), then the cache. A reachable empty
  remote has no default yet (allowed); an unreachable one without cache is refused. Push rejection
  reasons no longer read git's prose: one `ls-remote` of the push URL (never the fetch URL) tells
  lease failure and non-fast-forward apart, anything else passes the remote's reason on.
  An existing relative path remote (`remote.git`) is asked directly. `git_post_merge_cleanup`
  switches to and fast-forwards the live default, the same one it protects. Tests: hanging forge
  (aborted and signal-ignoring), hung `gh`, relative path, stale `origin/HEAD` in cleanup, hook
  rejection.
- Third review round: `ls-remote --symref` lists all refs; only a remote with no refs at all is
  empty (first push allowed). Refs without a readable HEAD (unborn or hidden) or a detached HEAD
  leave the default unknown → refused unless the forge or the cache answers. The forge lookup's
  deadline now aborts what is still running: an AbortSignal goes through `resolveForgeContext`,
  the self-hosted probes (an aborted probe is not cached), `resolveRepo`/`runGh` (kills `gh`) and
  the API request. Tests: empty, unborn, detached and normal remotes; no `gh` child survives the
  deadline; probes aborted at the deadline.
- Fourth review round: `runGitAuthed` caps the child's output (stdout 8 MiB by default, stderr
  64 KiB); over a cap the child is killed, reading stops and `truncated` is reported; a token cut
  at the cap is still redacted. The default lookup is cheap again: `ls-remote --symref <remote>
  HEAD` first; only without a HEAD line a second `ls-remote` capped at 4 KiB decides empty
  (no refs) vs. unknown (refs, no readable HEAD). Tests: 5000 refs with normal and unborn HEAD
  stay fast and bounded, endless stdout/stderr writers are killed at the cap, cut-token redaction.
- Fifth review round: stderr no longer stops a command by default — a fetch of many branches
  writes a line per ref there (2,500 branches ≈ 176 KB). Without a cap only the last 64 KiB of
  stderr are kept (`[…]` marks the dropped head, a token cut there is redacted); the kill on
  stderr is opt-in (`maxStderrBytes`, used by the ls-remote probes) and reported as
  `stderrTruncated` / "error output over N bytes — stopped". Tests: git_fetch of 2,500 new
  branches, 500 KB of stderr keeps the tail and succeeds, opt-in stderr kill.
- PR #134 review threads (cubic): `git_fetch` takes configured remotes only and fetches with an
  explicit refspec and an empty `--refmap`, so a custom `remote.<name>.fetch` cannot write outside
  `refs/remotes/<remote>/`; `git_pull` fetches exactly `merge → tracking ref` the same way and
  reports a branch that is only ahead instead of calling it diverged; fetch, pull and push never
  recurse into submodules (the askpass would answer another host). Branch deletion on the forge
  (`git_branch remote:true`, `forge_branch_cleanup`) keeps the head of an open PR/MR from this
  repository, refuses when the open list or the branch listing is truncated, refreshes the default
  branch before the containment check and requires `remote_name` to be the same repository as
  origin (checked before anything is deleted). `forge_branch_cleanup` runs the ancestry check only
  for undecided branches, once per head. `git_worktree remove` refuses an unfinished merge/rebase
  and ignored files (`discard_ignored: true` to accept). `currentBranch` reads the full ref (a tag
  of the same name no longer yields `heads/x`). Sub-second timeouts read `200ms`, not `0s`. Tests
  clean their temp dirs; the inherited-askpass test now meets a real 401 challenge (with a control
  that plain git does run the askpass there). Docs: `--allow-write` scope, credential-helper
  wording, `forge_branch_cleanup` placement, AGENTS always-on list.
- PR #134 review threads on part B: `git_commit` takes paths literally (`--literal-pathspecs`),
  refuses an empty path entry instead of dropping it, and treats "Generated with/by" as a
  signature only in the trailer block; `git_push` refuses a remote with several push URLs and
  reads "new branch" only from the porcelain flag; `git_post_merge_cleanup` stops when the
  default branch is missing after the fetch and reports a refused forge delete as ✗; `runGh`
  timeouts are opt-in again (only the bounded lookups pass one); partial tokens are redacted at
  any overlap, and only in cut output; one definition of the protected base names;
  `gh_pr_merge` names `git_post_merge_cleanup`; all git test suites remove their temp dirs.

## 0.16.0 — git write tools, part A (#124)
- New, mutating (only with `--allow-write`): `git_fetch` (prune, optional ref), `git_pull`
  (fast-forward only), `git_branch` (create / switch / delete, `remote: true` deletes on the forge),
  `git_worktree` (add / list / remove), `forge_branch_cleanup` (dry run by default). Actions print
  one line, list actions a header plus one line per entry; each action refuses only the states that
  are unsafe for it (e.g. pull a dirty tree or a diverged branch, delete the current, a checked-out
  or a default branch; fetch only touches remote-tracking refs). New branches never track their
  start point.
- Branch deletion never forces blindly: a branch not merged by ancestry (squash/rebase merge) is
  deleted only when the forge reports a merged PR/MR from the same repository with exactly its
  head. Remote deletion and `forge_branch_cleanup` work on GitHub (`gh`), GitLab and Forgejo (API
  with the configured host token); protected and default branches are never touched.
- Network auth for fetch/pull (`src/lib/git-auth.ts`): inherited credential helpers off (GitHub: host-scoped
  `gh auth git-credential` only) and no prompts (no
  browser/OAuth window), redirects not followed; an https remote on exactly a configured
  Forgejo/GitLab origin gets its token via a `GIT_ASKPASS` script reading the child's environment
  (never argv, URL or `.git/config`; redacted from output); `github.com` uses
  `gh auth git-credential`; ssh unchanged; other hosts get nothing. Network git is killed after 120 s.
- `gh_branch_cleanup` moves to the legacy profile (`FOUR_GIT_LEGACY_TOOLS=1`); `forge_branch_cleanup`
  replaces it on all forges. Tool counts: 41 default (18 read-only), 67 legacy (30 read-only).
- Tests: `tests/git-write-tools.test.ts` (real repos with a bare remote), `tests/git-auth.test.ts`
  (credential plan per host, askpass, redaction, a real git run against a hang-up port, timeout),
  `tests/forge-branches.test.ts` (Forgejo/GitLab recorded API answers), `tests/forge-branches-github.test.ts`.
- Review hardening: option-like `remote`/`ref` values are refused in `fetchRemote`/`remoteUrl`
  themselves (every caller), in `git_branch`/`forge_branch_cleanup` `remote_name` and in
  `branch.<name>.remote/.merge` read by `git_pull`; `git_fetch.ref` accepts no refspec (`+`, `:`;
  `refs/` only under heads/tags), so a fetch never moves a local branch. Inherited `GIT_ASKPASS`,
  `SSH_ASKPASS` and `core.askPass` are neutralised (empty `GIT_ASKPASS`, `-c core.askPass=`,
  `SSH_ASKPASS_REQUIRE=never`), set only in token mode. The askpass dir is reused per process and
  removed on exit. Fork detection fails closed: unknown head repo (Forgejo), missing source project
  id (GitLab) or `isCrossRepository` not `false` (GitHub) never count as this repository.
- Part B follows: `git_commit`, `git_push`, post-merge cleanup.

## 0.15.1 — Review follow-ups for #128/#129 (#132)
- `forge_pr_threads` `since` is strict ISO 8601 (`YYYY-MM-DD` or `YYYY-MM-DDThh:mm[:ss[.f]]` with
  optional `Z`/`±hh:mm`): calendar-checked (`2026-02-30` is rejected, not rolled over), `12/14/2026`
  and other `Date.parse` forms are rejected before any request; a date is UTC midnight and a
  timestamp without offset is UTC, so the result no longer depends on the server's time zone.
- `path` matches the exact file or a directory prefix at a `/` boundary (`src/foo` no longer
  matches `src/foobar.ts`).
- GitLab general comments (non-resolvable discussions) print `reply_to -`, as documented.
- GitLab `outdated`: a failed MR request or an empty `head_sha`/`sha` leaves it `unknown`
  (`sha` is used when `diff_refs.head_sha` is empty).
- Tests: strict `since` incl. time zone, path boundary, GitLab `reply_to`, failed/empty MR head,
  count caps (per-thread comments, GitHub comments/reviews, GitLab 10-page marker in structured
  mode, text-mode cap under a filter counting threads read).
- JSDoc of `formatGhIssueComments` describes the full text (#128).

## 0.15.0 — forge_pr_threads: structured format and filters (#129)
- `format: "structured"`: fixed key/value lines per thread (`thread`, `state`, `outdated`, `path`,
  `line`, `commit`, `severity`, `reply_to`, `comments`) with every comment in full, and a header
  with total/open/resolved/general counts, the applied filter and count-cap markers. Modelled on
  `git_log_structured`, no JSON.
- Filters for both formats, combinable: `state` (`open`/`resolved`/`all`, `include_resolved` stays
  as alias of `all`; `state` wins), `since` (ISO date, threads with a comment at or after it),
  `author` (case-insensitive, `@` ignored), `path` (exact or prefix). Invalid `state`/`since`
  fails before any request. A filtered text listing appends `· filter …` to its header.
- General comments (GitHub conversation comments and review bodies, GitLab individual notes)
  appear in `structured` with `state: all` as `state: comment`, `path: -`.
- `commit` / `outdated`: GitHub `originalCommit` and `isOutdated`; GitLab `position.head_sha`
  against the MR head (one extra `GET …/merge_requests/:iid`, structured only; `unknown` when it
  fails). `severity` from a label at the start of the first line.
- The default text output is byte-identical without the new arguments (regression test against
  the 0.14.0 output). Fix: the GitHub thread-list truncation marker counted shown threads instead
  of threads read once a filter applied.
- Tests: `tests/forge-pr-threads-structured.test.ts`, fixture `tests/fixtures/gh-review-threads.ts`.
- README: worked example "open review points since date X".

## 0.14.0 — Comment texts are never truncated (#128)
- Rule: comment-reading tools print every comment in full on every backend. Output is limited by
  entry count (`limit`) and marked pagination caps only, never by text length.
- `forge_pr_threads` (GitHub, GitLab): header line per thread as before (id, state, `path:line`,
  first author, count, reply target), followed by **every** comment of the thread with date,
  author, id and full text. The 300-char cap (`THREAD_BODY_CAP`) is removed; the GitHub query now
  also reads `createdAt`. Thread views carry `comments`/`notes` instead of `body`.
- `forge_pr_comments`, `gh_pr_comments`, `forgejo_pr_comments`, `forge_issue_comment_list`,
  `forgejo_issue_comments`: each comment as a header line plus its full body indented below; no
  first-line summary, no `(+N lines)`. New `src/lib/comment-text.ts` (`formatCommentBlock`);
  `summarizeBody` and the GitHub `firstLine` copy removed.
- GitHub count caps are marked: both thread queries read `totalCount` of the threads and of each
  thread's comments. `forge_pr_threads` prints `(thread list truncated: first N of M read)` and
  `[comments truncated: first 100 of M read]`; the review line of `forge_pr_comments`,
  `gh_pr_comments` and the status/merge output appends `review threads truncated …`.
- Tests: `tests/comment-full-text.test.ts` (2000-char, 20-line comment and full replies on
  GitHub, GitLab and Forgejo); tests that expected the cut updated.
- README/AGENTS: the rule documented.

## 0.13.0 — GitLab merge request discussions in the forge_pr tools (#126)
- `forge_pr_comments` on GitLab: all non-system notes of the MR discussions
  (`GET /projects/:id/merge_requests/:iid/discussions`, paged by 100, up to 10 pages), time-ordered,
  one line each, notes of an unresolved human thread marked `OPEN`; same `threads` summary line as
  GitHub/Forgejo.
- `forge_pr_threads` on GitLab: resolvable discussions with id, state, `path:line` (from
  `position`, `old_line` for removed lines), first author, first comment (300 chars), comment count
  and reply target; `include_resolved` as on GitHub.
- `forge_pr_resolve_thread` (`PUT …/discussions/:id?resolved=true`, new optional `pr`, required on
  GitLab; reports the returned state) and `forge_pr_reply_thread` (`POST …/discussions/:id/notes`).
- `forge_pr_status` / `gitlab_mr_status` on GitLab: `blocking_discussions_resolved`, reviewers and
  approvals (`GET …/approvals`, "unknown" when unavailable).
- Token and host from the existing GitLab config (#82, #84); every call goes through `gitlabApi`
  (host-bound token, redirects not followed, #15).
- Errors are never read as empty results: a 200 without a discussion list, a reply without a note id
  and a resolve response without the discussion fail; blank thread id or body is rejected before the
  request (parity with the GitHub path, #85/#114).
- Tests: `tests/gitlab-mr-discussions.test.ts` on recorded fixtures (inline thread, general note,
  system note, resolved thread, bot thread) plus stubbed-fetch tool paths; two tests that asserted
  "GitLab not supported" now cover the new routing.

## 0.12.0 — forge_issue_edit: edit the title and/or body of an issue (#108)
- New `forge_issue_edit` (`src/tools/forge-issue-edit.ts`): `issue`, `title?`, `body?`, `repo`,
  `backend`; at least one of `title`/`body`, an empty title is rejected. GitHub via
  `gh api --method PATCH repos/{repo}/issues/{n}` (`-f` raw fields, no `@file` expansion), Forgejo via
  `PATCH /repos/{repo}/issues/{n}`, GitLab via `PUT projects/{id}/issues/{iid}` (body → `description`).
  Labels and assignees are not touched. Use case: retitling a Forgejo issue (#123, duplicate).
- `gh_issue_edit` duplicates it and moves to the legacy profile (`FOUR_GIT_LEGACY_TOOLS=1`).
- Classified `mutating` (withheld in read-only MCP mode). Registry counts 37 default / 62 legacy
  (read-only 18 / 30).
- Tests: `tests/forge-issue-edit.test.ts` (title only, body only, both, 404; Forgejo via mocked fetch,
  GitHub via mocked `runGh`, restored after the file as in #118).

## 0.11.0 — forge_ci_runs / forge_ci_log: read CI runs and logs (#115)
- New `forge_ci_runs`: newest runs, one line each (number, id, workflow, event, ref, short sha,
  status/conclusion, start, duration, url); filters `workflow`, `ref`, `sha` prefix, `event`, `status`,
  `limit`. GitHub via `gh api …/actions/runs` (server-side filters where GitHub has them), Forgejo via
  `/actions/runs` with an `/actions/tasks` fallback, filtered client-side over the newest 50.
- New `forge_ci_log`: run line, jobs with state (GitHub: failed steps), then the tail of the failed
  jobs' logs (or `job`, else the last job): error lines first, `tail` lines (default 80, max 400),
  timestamps and ANSI stripped, 16 000 chars per job. Forgejo 17+: job ids from
  `/actions/runs/{id}/jobs`, failed steps from `/actions/jobs/{id}`, log from
  `/actions/jobs/{id}/logs` (`Accept: text/plain`, NDJSON turned into lines; the run ZIP is not used).
  Forgejo 15.x answers the jobs endpoint with 404: jobs then come from the `/actions/tasks` scan
  (task ids, not job ids) and the tool says logs need Forgejo 17+, with the run link (measured on
  15.0.13: no log endpoint, the web log route does not take API tokens).
- A Forgejo run cancelled before it started reports the zero time; shown as unknown, not 1970.
- `forgejoApiText` in `src/lib/forgejo-utils.ts` for plain-text endpoints (same host-only token and
  no-redirect rules as `forgejoApi`). Shared pure helpers in `src/lib/forge-ci.ts`.
- Both tools classified `read-only`. Registry counts 37 default / 61 legacy (read-only 18 / 30).
- `forge_ci_rerun` and `forge_registry_tag` (optional in the issue) are not part of this change.
- Tests: `tests/forge-ci.test.ts` (Forgejo via mocked fetch with Forgejo 15 field shapes, GitHub via
  mocked `runGh`, restored after the file as in #118).

## 0.10.0 — forge_workflow_dispatch: start a workflow_dispatch run (#120)
- New `forge_workflow_dispatch` (`src/tools/forge-workflow-dispatch.ts`): `workflow` (file name),
  `ref` (default: the repo's default branch), `inputs` (string key/values), `repo`, `backend`.
  Forgejo: `POST /repos/{repo}/actions/workflows/{file}/dispatches` with `{ref, inputs,
  return_run_info}`; GitHub: `gh api` with raw `-f` fields and `return_run_details`, retried
  without the field when the host rejects it. GitLab → not supported.
- Returns a compact confirmation with run id/number and link when the API returns them, else a
  link to the workflow's runs. 401/403/404/422 map to one `✗` line with the likely cause.
- Classified `mutating` in `src/mcp/adapter.ts`: read-only MCP mode does not register it.
  Registry counts 35 default / 59 legacy (read-only unchanged: 16 / 28).
- Tests: `tests/forge-workflow-dispatch.test.ts` (Forgejo via mocked fetch, GitHub via mocked
  `runGh`, restored after the file as in #118).

## 0.9.0 — MCP: per-call `directory` on every tool (#112)
- Over MCP every tool ran against the fixed `--root`; forge_* tools resolve backend and repo from
  the origin remote of `ctx.directory`, so a user-scope server always targeted one repo.
- `withDirectoryArg` (`src/mcp/adapter.ts`) adds an optional `directory` property to every listed
  tool's input schema; tools that already declare one (git_*) keep theirs.
- `resolveCallDirectory` resolves it against `--root`, rejects a non-directory with `-32602` before
  the tool runs, and falls back to `--root` when omitted. The resolved path becomes `ctx.directory`
  and replaces the raw value for git_* so both agree on relative paths.
- Tests in `tests/mcp.test.ts`: schema on every tool, override, relative path, git_status, rejection.

## 0.9.1 — shutdown bound caps the process; tests cannot run against a stale bundle (#148)
- **The shutdown bound now caps the process, not just the exit code.** On the drain-timeout path
  `src/mcp.ts` only set `process.exitCode`, so the live handle a wedged `tools/call` owns kept the
  process alive past `SHUTDOWN_GRACE_MS` (5 s). After the best-effort flush the timeout path now
  arms an unref'd `FORCED_EXIT_MS` (300 ms) timer that calls `process.exit(1)`. It is armed on the
  timeout path only: the success path still sets `process.exitCode`, because `process.exit()` there
  truncates stdout at 128 KiB (measured). `main()` takes an optional `MainOptions` (registry,
  `graceMs`, `forceExitMs`, `rootFs`) so the bundled code can be exercised with a wedged tool.
- **The EOF tests rebuild from a walk, not a hand-kept list.** `ensureBundle()` in
  `tests/mcp-stdin-eof.test.ts` omitted `src/tool-registry.ts` (imported by `src/mcp/server.ts`), so
  a change there ran against a stale `dist/mcp.js`. The input set is now every `src/**/*.ts` plus
  `package.json` and `scripts/build.ts`, derived by walking; tests pin the walk and the repo set.
- **The `--root` permission case no longer skips silently under root.** `assertRoot` takes an
  injectable filesystem accessor, so the denied path is tested unconditionally through the CLI; one
  real-chmod test stays and prints an explicit skip message when it cannot run as root.
- **The EOF harness clears its watchdog.** The 20 s `CHILD_TIMEOUT_MS` timer is cleared in a
  `finally`, so a successful batch no longer keeps the test process alive for the rest of its budget.
- **Comments corrected in `src/mcp/args.ts`:** `R_OK` is about reading `.git` metadata and config
  files *beneath* the root (the root is never listed), and the `accessSync` real-ID vs. config-read
  effective-ID divergence is now stated with the reason it is acceptable (no setuid binary; the
  probe is a startup courtesy, not an authorization boundary).
- New `tests/fixtures/mcp-never-settling.ts` (the real `main`, a tool that never settles and holds a
  live handle, no abort signal) and a test that proves the process ends within bound + force window,
  exit 1, with the stderr diagnostic. Deliberately removing the forced exit makes it hang — the old
  8 s test only passed because the tool's own 30 s `AbortSignal.timeout` was still ahead.

## 0.8.5 — MCP error semantics, readable --root, graceful stdin EOF (#114)
- **Failures no longer look like success.** `tools/call` never set `isError`, and every tool body
  catches its own exception and returns a string — so `Not a git repository.`, `Error: …` and
  `Failed to list issues: …` reached the model as ordinary answers. A throw from a tool now becomes
  a result with `isError: true` and the message as text (not a JSON-RPC error: clients expect a
  result). Swallowed failures are recognised by `FAILURE_PREFIXES` in `src/mcp/server.ts`, one
  explicit documented list measured from the real return statements in `src/tools/` and `src/lib/`
  (each prefix is tied to a test — the verbatim cases cite their `file:line`, while the catch-alls
  `Error:`/`Error ` cover many sites and cite none — so the list is measured against the tools
  instead of against itself). Empty answers (`No changes to show.`,
  `No git history found`, `⚠` warning lines appended to a success) deliberately stay successful
  results. The `pr_risk` early returns were the last gap: an empty `base`/`head` was returned as an
  ordinary result, and every early return in `src/tools/pr-risk.ts` is now classified by what it
  means (invalid input, unreadable range → failure; empty change set → result).
  `toCallToolResult` now returns the SDK's `CallToolResult` type instead of a hand-rolled literal.
- **`--root` must be readable and searchable.** `assertRoot` only `stat`-checked the path, so a
  directory that existed but was unreadable started the server and degraded into "config missing" /
  "not a git repository" on every call. `accessSync(root, R_OK | X_OK)` now runs in the same guard
  and exits 2 before the transport opens.
- **stdin EOF awaits in-flight calls.** The shutdown handler called `server.close()` and exited,
  dropping every `tools/call` that was still running: with a piped batch both call responses never
  arrived and the process exited 0. `InFlightTracker` counts running handlers; `drainInFlight`
  awaits them with a bounded 5 s wait (`SHUTDOWN_GRACE_MS`), then closes and exits — 0 when
  everything settled, 1 when the bound expired with work still pending. `flushResponses` no longer
  guesses with event-loop ticks: it awaits a zero-length write callback on `process.stdout` (ordered
  behind every queued response) and honours a `false` return with `'drain'`; because Bun resolves
  that callback while bytes are still buffered, the success path sets `process.exitCode` and lets
  the loop drain, with an unref'd 1 s watchdog (`STDOUT_FLUSH_MS`) that reports a blocked stdout as
  a truncated run instead of hanging.
- New `tests/mcp-error-semantics.test.ts` (throw → `isError`, every prefix → `isError`, verbatim
  source strings incl. two counter-examples that must stay clean, empty answers stay clean,
  drain/tracker behaviour) and `tests/mcp-stdin-eof.test.ts` (spawns `dist/mcp.js`, pipes
  `initialize` + `tools/list` + a call that is still running when stdin closes → all three responses
  and exit 0; a call beyond the bound → non-zero exit; a ~3.4 MB `git_log_structured` response read
  by a 100 ms-slow client → byte length ≥ 256 KB and the trailing marker intact). `tests/mcp.test.ts`
  grew the unreadable-root case (chmod 000, restored afterwards).
- `four-forge` vendors `dist/mcp.js` as `server/mcp.js`; its copy is now one version behind and gets
  resynced in its own wave — not touched here.

## 0.8.4 — MCP server version derived from package.json (#136)
- `SERVER_VERSION` (`src/mcp/server.ts`) was a hand-synced literal, correct when introduced at 0.8.1 —
  it then reported 0.8.1 for two releases (0.8.2 and 0.8.3). It is now `pkg.version` from a static
  `import pkg from '../../package.json' with { type: 'json' }`; Bun bundles the JSON inline, so
  `dist/mcp.js` needs no `package.json` next to it (four-forge vendors it as `server/mcp.js`).
- `tsconfig.json`: `resolveJsonModule` for that import. The comment telling maintainers to keep
  the constant in sync is gone with the constant.
- New `tests/mcp-server-version.test.ts`: asserts `SERVER_VERSION === package.json.version`,
  that `src/mcp/server.ts` holds no version literal, and that `dist/mcp.js` (rebuilt when stale)
  carries the current version inline.

## 0.8.3 — enum parameter descriptions (#135)
- `tool.schema.enum(VALUES, 'text')` published no description: Zod 4 reads the second positional
  argument as the zod *error message*, not as a description. 26 call sites (27 enum arguments, one
  already `.describe()`) moved to `tool.schema.enum(VALUES).describe('text')` — text unchanged, now
  visible in the JSON Schema.
- New `tests/tool-description-completeness.test.ts` walks both registry profiles through the MCP
  converter and names every argument property without a description (0 today).

## 0.8.2 — Apache-2.0 LICENSE file (#115)
- Added the missing stock Apache-2.0 `LICENSE` (identical text to the other `four-*` repos).
- README `## License` now links the file instead of only naming the license.
- No source change, no rebuild.

## 0.8.1 — shared JSONL logger (#86)
- `src/lib/debug-logger.ts` is now a thin alias to `createJsonlLogger` from `@four-bytes/opencode-plugin-lib`.
- Removed the orphaned duplicate `src/debug-logger.ts`.
- Debug log schema adopts the lib shape: `ts` is epoch milliseconds (was ISO string) and the event name key is `type` (was `event`). No source or test parses these logs.

## 0.8.0 — forge_issue_close + legacy profile (#72, part of #55)
- New `forge_issue_close` (GitHub/Forgejo; GitLab → "not supported").
- Provider-specific tools (`gh_*`/`forgejo_*`/`gitlab_*`) are now gated behind `FOUR_GIT_LEGACY_TOOLS=1` (default off); `git_*`, `issue_list`, and `forge_*` are always on.

## 0.7.6 — Gitea + opt-in self-hosted detection (#70, part of #55)
- Gitea is supported via the Forgejo-compatible API (documented).
- New opt-in `FOUR_GIT_AUTO_DETECT_SELF_HOSTED=1` enables bounded, read-only, credential-free detection of self-hosted Gitea/Forgejo/GitLab on unknown hosts (default off).

## 0.7.5 — forge_reaction_add + forge_reaction_list (#68, part of #55)
- New unified reaction tools across GitHub/Forgejo (identical content set `+1|-1|laugh|confused|heart|hooray|rocket|eyes`); GitLab → "not supported yet".

## 0.7.4 — forge_label_list/create/apply/remove (#66, part of #55)
- New unified label tools across GitHub/Forgejo/GitLab: list, create, apply (add to issue/PR), remove.
- Apply/remove resolve label names first and name the valid ones instead of guessing.

## 0.7.3 — forge_pr_comments + forge_pr_review + forge_pr_merge (#64, part of #55)
- New `forge_pr_comments` / `forge_pr_review` / `forge_pr_merge`: unified PR conversation/review/merge across GitHub/Forgejo; GitLab → clear "not supported".
- Merge method enum spans the Forgejo superset; GitHub rejects `rebase-merge`/`fast-forward-only` with a clear message.
- Extracted cores `getGhPrComments`/`getForgejoPrComments`/`getGhPrReview`/`mergeGhPr`/`mergeForgejoPr` (existing tools delegate, no behavior change).

## 0.7.2 — forge_pr_create + forge_pr_status (#62, part of #55)
- New `forge_pr_create` / `forge_pr_status`: unified PR/MR create + status across GitHub/Forgejo/GitLab; `head`↔`source_branch`, `base`↔`target_branch`, `pr`↔`iid` mapped internally.
- Extracted reusable cores `createGhPr`/`createForgejoPr`/`createGitlabMr` + `getGhPrStatus`/`getForgejoPrStatus`/`getGitlabMrStatus` (existing tools delegate, no behavior change).

## 0.7.1 — forge_issue_get + issue-comment list/create (#60, part of #55)
- New `forge_issue_get`: unified single-issue view (full body) across GitHub/Forgejo with auto-detection.
- New `forge_issue_comment_list` / `forge_issue_comment_create`: unified comment list/create; added the missing GitHub comment implementation (`gh api`, bounded `per_page=100`); Forgejo via existing cores.
- Extracted reusable cores `getGhIssue`/`getForgejoIssue`/`listForgejoIssueComments`/`createForgejoIssueComment` (existing tools delegate, no behavior change).

## 0.7.0 — shared forge resolver + forge_issue_create (#58, part of #55)
- New `src/lib/forge-resolver.ts`: provider detection (`detectBackend`/`resolveBackend`/`noBackendMessage`) moved out of `issue-list.ts` and shared across `forge_*` tools; `resolveForgeContext(cwd, { backend?, repo? })` resolves backend + repo once.
- New `forge_issue_create`: auto-detects GitHub/Forgejo and dispatches to `createGhIssue` / `createForgejoIssue`; GitLab → "not supported yet"; reports the resolved `[backend]` in the result.
- `forgejo-issue-create.ts`: extracted reusable `createForgejoIssue(repo, input, cwd)` core (no behavior change).

## 0.6.2 — issue_view full body (#56)
- `gh_issue_view` and `forgejo_issue_view` now return the full issue body instead of truncating
  at 40 / 20 lines; removed the `truncateBody` helper and updated the tool descriptions

## 0.6.0 — Forgejo repos: list, create, archive (#38)
- **`forgejo_repo_list`**: repositories one line each (`[private]`/`[public]`, `[archived]`,
  description); lists the authenticated user's repos or an org's (`org`), `limit` after
  pagination
- **`forgejo_repo_create`**: create a repo for the user or in an org namespace, private by
  default; undefined fields are omitted from the request; HTTP 409 names the existing repo
- **`forgejo_repo_archive`**: set/clear the `archived` flag via `PATCH /repos/{owner}/{repo}`,
  target defaults to the origin remote's repo; 404 → repo not found
- Forgejo 11 → 14 tools, 29 → 32 total

## 0.5.0 — git_log_structured history search + git_status refs (#25)
- `git_log_structured`: `pickaxe` (`-S`), `grep_diff` (`-G`, mutually exclusive with
  `pickaxe`), `all` (`--all` + ref decoration) and `range` (revision range, placed
  before `--`); existing args are now optional; `range`/`pickaxe` values starting with
  `-` are rejected
- `git_status`: `refs` lists local + remote branches (short hash) with per-local-branch
  ahead/behind against the default branch (`for-each-ref` + `rev-list --left-right
  --count`), capped at 20 refs; a missing default branch or remote is best-effort
- Answers the three previously-denied queries: history search (`-S`), ref listing, diverged-range diff

## 0.4.0 — Forgejo PR lifecycle (#17, PR #20)
- **`forgejo_pr_create`**: `head` defaults to the current branch, `base` to the repo default branch
- **`forgejo_pr_merge`**: merge through the API (`POST /pulls/{n}/merge`, default squash + delete
  the remote branch, `head_commit_id` pinned). The PR shows *merged* and `Closes #N` closes the
  issue, replacing the `git merge --squash` workaround
- The merge refuses a merged, closed or unmergeable PR, a missing head commit, unreadable reviews,
  an unresolved human review thread, or a human's requested changes. Bot findings never block.
  405/409 answers become one readable line
- **`forgejo_pr_close`**: close without merging, optional comment
- **`forgejo_pr_comments`**: conversation, review verdicts and inline comments in time order,
  open human threads marked
- **`forgejo_pr_status`** reports mergeability and a `threads` line for open PRs
- Threads are conversations (file + line), resolved only in the Forgejo UI — a reply alone does
  not clear one
- README: workflow walkthrough, token scopes per tool. 25 → 29 tools

## 0.3.0 — Forgejo issue write ops (#16, PR #21)
- **`forgejo_issue_create`**: label names are resolved to ids (repo + org labels) before the
  issue is created; an unknown label aborts and nothing is created
- **`forgejo_issue_comment`** / **`forgejo_issue_comments`**: comment text is a tool argument,
  never a shell string; comments read back one line each
- **`forgejo_issue_close`**: the comment is optional now, and the result says whether a merged
  PR references the issue (zombie check, 500 most recent PRs)
- **Fix:** `getForgejoRepo` read `https://` remotes as `host/owner/repo`, so every `forgejo_*`
  tool failed on HTTPS origins. Replaced by `repoFromRemoteUrl` (https, ssh, scp-style, subpath)
- `forgejoApiAll` pagination: a failed page fails the call instead of returning a partial list
- 22 → 25 tools

## 0.2.0 — Forgejo tokens per host (#15, PR #18)
- **Security fix:** the Forgejo token was sent to whatever host the `origin` remote named — in a
  GitHub repo, to `github.com`. Now a token goes only to the host it is configured for
- Tokens live in `~/.config/four-git/secrets.env` as `FORGEJO_HOST_<NAME>` + `FORGEJO_TOKEN_<NAME>`
  pairs; the origin hostname selects exactly one. Values never enter `process.env`; a project
  `.env` is never read
- Requests never follow redirects. `issue_list` no longer picks Forgejo just because a token exists
- Warnings go to the opencode log (`plugin-log.ts`); the test suite is isolated from `~/.config`
- README: full setup guide (token scopes, secrets file, checks, troubleshooting)
- **Breaking:** `FORGEJO_TOKEN` without `FORGEJO_HOST` no longer works

## 0.1.3 — `issue_list` dispatcher (#13, PR #14)
- One forge-agnostic issue list for GitHub, GitLab and Forgejo, detected from the origin remote,
  one identical line per issue

## 0.1.2 — `git_status` (#11)
- Repo orientation in one call: branch, upstream, ahead/behind, remote, tree counts
  (`status --porcelain=v2`)

## 0.1.1 — Forgejo state queries (#9, PR #10)
- `forgejo_issue_list`, `forgejo_issue_view`, `forgejo_issue_close`, `forgejo_pr_status` over the
  Forgejo REST API; `forgejo_pr_status` tells a PR squash-merged outside the forge from an
  abandoned one

## 0.1.0 — bootstrap (2026-06-18 … 2026-09-05)
- Plugin skeleton; 21 git/GitHub/GitLab tools migrated from supertools, `git_analyze` dispatcher (#1)
- `gh_pr_comment` gains `inReplyTo` for inline review replies (#4)
- Fix: `gh_issue_close` uses `closedByPullRequestsReferences` (#5)
- Fix: `computeTrend` is time-independent via an injectable `now` (#7)
- Console logging rule: `app.log` only, console for the startup line (#2)
