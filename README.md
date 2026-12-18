# @four-bytes/four-opencode-git

Git analysis + GitHub/GitLab ops tools for opencode agents.

## Installation

```jsonc
// opencode.json
"plugin": ["file:///path/to/four-opencode-git/dist/four-opencode-git.js"]
```

## MCP server (`./mcp`)

The same tools are also served over MCP (stdio), so an MCP client can use them
without opencode. The adapter lives in this repo on purpose: the tool schemas and
their Zod → JSON-Schema conversion must share one `zod` instance, otherwise every
`.describe()` silently disappears.

```jsonc
// claude mcp add four-git -s user -- bun /path/to/four-opencode-git/dist/mcp.js --client claude --root /path/to/repo
// or mcpServers in a client config:
"four-git": {
  "command": "bun",
  "args": ["/path/to/four-opencode-git/dist/mcp.js", "--client", "claude", "--root", "/path/to/repo"]
}
```

| Flag | Meaning |
|---|---|
| `--root <dir>` | **Mandatory for server mode.** Every tool's default working directory. Missing / not a directory → exit 2 on stderr. Not needed with `--help` or `--list-tools`. |
| `--client <name>` | Client token profile: `claude` or `opencode` (default `opencode`). Also read from `FOUR_GIT_CLIENT` when the flag is absent; the explicit flag wins. Selects the fixed per-repo token directory `.local/<client>/` (`claude` → `.local/claude`, `opencode` → `.local/opencode`); there is no free path input and no fallback to the other client's directory. An invalid flag value is a usage error (exit 2); an invalid `FOUR_GIT_CLIENT` is a configuration error. |
| `--read-only` | Default. Mutating tools are **not registered**, so they never appear in `tools/list`. |
| `--allow-write` | Registers the mutating tools (issue/PR/label/reaction/milestone writes, workflow dispatch, CI job retry, repo archive, branch delete, and the git write tools: fetch, pull, branch, worktree, commit, push, post-merge cleanup, forge branch cleanup). |
| `--list-tools` | Prints the tool list for the current mode and exits 0. |
| `--help` | Usage, exit 0. |

The client profile chooses between the two fixed token directories `.local/claude` and
`.local/opencode` (default `opencode`). Precedence is `--client` flag > `FOUR_GIT_CLIENT`
env > `opencode`. If the selected directory has no token, lookup never falls back to the
other client's directory; the missing-token error names the expected file
(`<repo-root>/.local/<client>/gitlab.token` or
`<repo-root>/.local/<client>/gitlab-<label>.token`).

`--root` is a **default, not a sandbox**: every tool accepts an optional per-call
`directory` argument that overrides it (#112) — absolute, or relative to `--root`.
Forge tools resolve backend and repo from that directory's origin remote, so one
user-scope server serves every repo the agent works in. A `directory` that is not an
existing directory is rejected with `-32602` before the tool runs. `git_diff`,
`git_status`, `git_log_structured` and `git_analyze` keep their own `directory`
argument; they receive the resolved absolute path.

stdout carries JSON-RPC only in server mode; `--help` and `--list-tools` print their
text to stdout and exit. Diagnostics go to stderr. `FOUR_GIT_LEGACY_TOOLS=1`
also applies to the MCP entry (legacy profile: 76 tools instead of 50). Both counts
are registry totals: read-only mode — the default — registers only the non-mutating
ones (20 of 50, 32 of 76 with the legacy profile).
`Tool.Result` is mapped to a single text block — `title`, `metadata` and
`attachments` are dropped (no MCP channel for them on a call result).

## Tools (50 default · 76 with legacy profile)

> **Legacy provider tools:** the provider-specific `gh_*`, `gitlab_*` and `forgejo_*` tools that
> **duplicate** `forge_*` / `issue_list` (issue + PR create/list/view/close/comments/review/merge,
> status) are **off by default**. Set `FOUR_GIT_LEGACY_TOOLS=1` to re-enable them (and restart
> opencode). Use the forge-agnostic `forge_*` tools instead — they detect GitHub/GitLab/Forgejo from
> the origin remote. `git_*`, `issue_list`, every `forge_*` tool and the provider-only tools with no
> `forge_*` equivalent (`gh_bot_review`, `gh_release_info`, `gh_pr_comment`,
> `forgejo_repo_list`, `forgejo_repo_create`, `forgejo_repo_archive`,
> `gitlab_mr_comment`) are always on.


### Git core (3)

- `git_diff` — structured diff output (staged, file, between refs)
- `git_status` — repo orientation in one call: branch, upstream, ahead/behind, remote
  and working-tree counts. Parses `git status --porcelain=v2 --branch`; optional
  `verbose` appends up to 10 changed paths, `refs` appends local+remote branches
  (short hash, ahead/behind vs the default branch)
- `git_log_structured` — parsed log with author/date/file filters, plus `pickaxe` (`-S`)
  / `grep_diff` (`-G`) history search, `all` (ref decoration) and `range` (e.g.
  `main..master`)

#### `git_status` output

```
REPO — widgets
  branch    feat/1303-updated-at-filters → origin/feat/1303-updated-at-filters (ahead 2, behind 0)
  remote    origin  https://forgejo.example.com/acme/widgets.git
  tree      3 staged, 1 unstaged, 2 untracked
```

Clean tree → `tree      clean`; no upstream → `branch    main (no upstream)`; no remote →
the `remote` line is omitted. Detached HEAD reports the 7-char short OID. Pass
`verbose: true` to append up to 10 changed paths. A missing repo returns
`Not a git repository.` rather than throwing.

### Git write tools (8) — #124, `--allow-write` only

All eight are classified mutating: in read-only mode (the MCP default) they are not registered.
`forge_branch_cleanup` is a forge tool, but it is listed here with the branch tools it belongs to
and is not counted among the 28 forge-agnostic tools below.
`add`/`remove`/`delete`-style actions print one line; list output (`git_worktree list`,
`forge_branch_cleanup`) is a header plus one line per entry. Each action refuses the states that
are unsafe for it (see below) instead of guessing; `git_fetch` only touches remote-tracking refs
and therefore runs on a dirty tree.

- `git_fetch` — fetch one configured remote with `--prune` (no tags, no submodules), optional
  single ref; an explicit refspec into `refs/remotes/<remote>/` (a custom `remote.<name>.fetch` is
  ignored); reports refs new/updated/pruned
- `git_pull` — fast-forward the current branch to its upstream (fetch + `merge --ff-only`);
  refuses a detached HEAD, a missing upstream, uncommitted changes to tracked files and a
  diverged branch; a branch only ahead of its upstream is reported, not refused
- `git_branch` — `create` (from a ref, default `HEAD`, never tracking it; `switch: true` checks it
  out), `switch` (local branch, or a new one tracking `<remote>/<name>`; refuses tracked changes),
  `delete` (never the current, a checked-out or a default branch; `-d` only — a branch not merged
  by ancestry is deleted only when the forge reports a merged PR/MR with exactly its head, which
  covers squash merges, or for a rebase merge whose head sha changed when a same-repository merged
  PR/MR names the same source branch and the branch's changed files are a non-empty set that is
  content-identical to the default branch after a `git merge-base` check; otherwise it stays.
  `remote: true` also deletes
  it on the forge when a merged PR/MR has its head, the verified source-branch/content fallback
  matches, or it is contained in the default branch after a fresh fetch of it; refuses a protected
  branch, the head of an open PR/MR, a branch missing from a truncated listing and a remote that is
  not the same repository as origin)
- `git_worktree` — `add` (new branch from a ref, or an existing branch), `list`, `remove` (refuses
  the main, a locked or a dirty worktree incl. untracked files, an unfinished merge/rebase, and
  ignored files such as `.env` unless `discard_ignored: true`; never `--force`; the branch stays)
- `forge_branch_cleanup` — GitHub, GitLab and Forgejo: lists (`dry_run`, the default) or deletes
  remote branches whose merged PR/MR from the same repository has exactly their head, or whose
  head is contained in the default branch (checked locally after a fetch). Never the default, a
  protected branch or the head of an open PR/MR (an incomplete open list refuses deletion);
  `remote_name` must be the same repository as origin; `limit` caps deletions per run. Replaces `gh_branch_cleanup` (now legacy).
- `git_commit` — `paths` (stages exactly those, new/changed/deleted, and commits only them), `all`
  (every tracked change) or what is staged; refuses a detached HEAD, a default/protected branch, an
  unfinished rebase/cherry-pick/revert and an empty commit; during a merge it concludes it (stages
  the resolutions, refuses open conflicts, git's merge message unless one is given); never adds a
  co-author or tool signature and refuses a message carrying one; hooks run
- `git_merge` — merges `ref` (e.g. `origin/main`) into the current feature branch with `--no-ff`,
  the way to stay current without a force push; clean: the merge commit and its change; conflict:
  the conflicted paths, the tree stays in the merge state, `git_commit` (paths or `all`) concludes
  it after the files are fixed, `abort: true` aborts. Refuses a detached HEAD, a default/protected
  branch, tracked changes and an unfinished merge/rebase; never a co-author or tool signature
- `git_push` — the current branch to the same name on the remote (explicit refspec), sets the
  upstream; refuses a default/protected branch and a branch whose upstream is another branch (e.g.
  created tracking `origin/main`); `force: true` is `--force-with-lease` against the last fetched
  state, never a plain `--force`
- `git_post_merge_cleanup` — after a merge: fetch `--prune`, switch to the default branch,
  fast-forward it, delete the merged branch with the `git_branch` rules (a squash-merged branch only
  with a merged PR/MR of exactly its head; a rebase-merged branch whose head sha changed only when
  the source-branch/content fallback verifies identical changed files); refuses a dirty tree and a
  default branch checked out in another worktree; never resets or forces. `forge_pr_merge` points
  to it after a merge.

Protected branches (never committed to, pushed to or deleted): `main`, `master`, the remote's
default branch, plus `FOUR_GIT_PROTECTED_BRANCHES` (comma-separated, e.g. `develop`). For commit,
push and cleanup the default is asked live — forge API for a forge-hosted `origin`, else
`git ls-remote --symref` — for the branch's upstream remote (commit) or the push target; the cached
`<remote>/HEAD` only adds to it. The forge lookup is capped at 5 s, ls-remote at 20 s; if no
source answers and nothing is cached, the tool refuses (an empty remote has no default yet).

**Credentials for fetch/pull/push** — the inherited credential-helper chain is switched off, so no
browser or OAuth prompt (the only helper is the host-scoped `gh auth git-credential` for
`github.com`, see below): `-c credential.helper=`, `-c core.askPass=`, `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`,
`http.followRedirects=false`; inherited `GIT_ASKPASS`/`SSH_ASKPASS` are blanked, so no askpass
program from the environment or config ever runs. Option-like remote/ref values are refused and
`git_fetch` takes no refspec. An `https://` remote whose scheme, host and port equal a configured
`FORGEJO_HOST_*`/`GITLAB_HOST_*` gets that token through a `GIT_ASKPASS` script that reads it from
the git child's environment — never in argv, a URL or `.git/config`, and redacted from any output.
`github.com` over https uses `gh auth git-credential`. ssh remotes stay with ssh; any other https
host gets no credentials. Network git commands are killed after 120 s.

### Analysis dispatcher (1)

- `git_analyze` — routes `metric` to curse_score, bus_factor, implicit_coupling,
  ownership, blast_radius, trend, pr_risk

### Issue list dispatcher (1)

- `issue_list` — lists issues for the current repository regardless of forge. Detects
  GitHub, GitLab or Forgejo from `git remote get-url origin` and routes internally
  (`runGh` / `gitlabApi` / `forgejoApi`), normalizing every backend to one identical
  line per issue:

  ```
  #1303 [spec-change] Add "updated today/yesterday" filters to invoice list
  #1298 [bug] Vendor stock import: headers already sent
  ```

  Args: `state` (default `open`), `label`, `assignee`, `limit` (default 20), `search`,
  and an optional `backend` (`github` / `gitlab` / `forgejo`) that overrides detection —
  use it when a repo's issues live somewhere other than its forge. An unrecognised host
  returns `No issue backend for <host>.` as a plain string, not an error.

### Forge-agnostic tools (28)

Every `forge_*` tool detects GitHub, GitLab or Forgejo from `git remote get-url origin`;
an optional `backend` overrides detection and `repo` overrides the detection target. Where a
backend is missing, the tool says so in one line instead of guessing.

**Comment texts are never truncated (#128).** Every comment-reading tool prints each comment in
full: a header line, then the body indented below. Output is limited only by the number of
entries (`limit`) and the pagination caps, which are marked when they cut; never by text length.

- `forge_issue_close` — close an issue with an optional comment; GitHub reports zombie issues
  (merged PR, issue still open), Forgejo reports whether a merged PR references the issue.
  GitLab: close (`PUT issues/<iid>` `state_event: close`) and reopen (`reopen: true`,
  `state_event: reopen`); the optional comment is posted first, and a failed comment leaves
  the issue unchanged (`not_planned` is a plain close there)
- `forge_issue_create` — create an issue on GitHub/Forgejo/GitLab; validates labels first (any
  unknown label aborts before anything is created); assignees are GitHub-only and `milestone`
  (title or id) is GitHub/Forgejo-only
- `forge_issue_edit` — replace the title, body and/or milestone of an issue (at least one is
  required; `milestone` is a title, an id or `none` to clear, GitHub/Forgejo only); labels and
  assignees stay. GitHub `gh api PATCH`, Forgejo `PATCH /issues/{n}`, GitLab `PUT /issues/{iid}`
  (`description`). Mutating: only registered with `--allow-write`
- `forge_issue_get` — read one issue: state, labels, full body, comment count
- `forge_issue_comment_list` — comments with their full text (date/author line, body indented below), newest N
- `forge_issue_comment_create` — post a comment; text is a tool argument sent as JSON, no shell
- `forge_pr_create` — create a PR (GitHub/Forgejo) or MR (GitLab)
- `forge_pr_status` — PR/MR state, mergeability and open human review threads; GitLab also
  reports `blocking_discussions_resolved`, reviewers and approvals
- `forge_pr_comments` — conversation, review verdicts and inline comments, each with its full
  text; marks open human threads. GitLab reads the MR discussions (system notes filtered)
- `forge_pr_threads` — inline review threads with the thread id needed to resolve them:
  state (open/resolved/outdated/collapsed), `path:line`, first author and the reply target
  (the first comment id), then every comment of the thread with author, date and full text; resolved threads
  hidden unless `include_resolved` is set. Capped at `first: 100` threads and 100
  comments per thread with no cursor following, so a very busy PR may omit threads.
  GitLab: resolvable MR discussions (up to 10 pages of 100); the discussion id is both the
  resolve handle and the reply target. Filters (#129), combinable, for both formats:
  `state` (`open` default / `resolved` / `all`; `include_resolved` stays as alias of `all`),
  `since` (strict ISO 8601 date or timestamp, UTC unless an offset is given: threads with a comment
  at or after it), `author`, `path` (exact file or directory prefix at a `/` boundary).
  `format: "structured"` prints a fixed key/value work list (see below)
- `forge_pr_resolve_thread` — resolve one thread by id (GraphQL `resolveReviewThread`)
  and report the `isResolved` GitHub returns instead of assuming success. GitLab:
  `PUT …/discussions/{id}?resolved=true`, needs `pr` (the MR `!N`)
- `forge_pr_reply_thread` — reply inside a thread (REST
  `POST /pulls/{pr}/comments/{commentId}/replies`) using the thread's **first**
  (top-level) comment id — replies to replies are rejected by the API; replying does
  not resolve the thread. GitLab: `POST …/discussions/{id}/notes` with the discussion id
- `forge_pr_review` — fetch reviews + review comments (Forgejo bundles them into
  `forge_pr_comments`); GitLab → not supported yet
- `forge_pr_merge` — merge (default: squash + delete branch); refuses closed/conflicted PRs,
  blocked merges and open human threads — bot findings never block. GitHub: squash/merge/rebase.
  GitLab: `merge` (project merge method decides), `squash` (refused when the project says
  "Do not allow"), `fast-forward-only` (needs the project's fast-forward merge method);
  `delete_branch` maps to `should_remove_source_branch`; project settings map to clear errors
  (squash not allowed, rebase needed for fast-forward, threads must be resolved, pipelines
  must succeed); `rebase: true` runs `PUT …/rebase` first when needed (only when asked) and
  waits for GitLab's async rebase (polls `include_rebase_in_progress=true`, up to ~60s),
  reporting `merge_error` on failure
- `forge_pr_close` — close a PR without merging, with an optional comment; GitLab → not
  supported yet
- `forge_pr_wait_review` — GitLab MR only: polls every `interval_s` (default 60) until
  pr-agent finishes or `timeout_s` (default 1800). Reads the current MR head sha, paged
  status award emoji (`eyes` running, `white_check_mark` clean, `warning` findings,
  `heavy_minus_sign` skipped, `x` failed; optional case-insensitive `bot_user`) and paged
  review notes (`last_run.head_sha` must match; skipped/failed finish immediately). One
  compact line: status, 7-char head sha, active/resolved findings, `security concerns=yes|no`
  — never the review body. Timeout/abort return the last seen state with
  `timeout after`/`aborted after`. GitHub/Forgejo → `not supported yet`
- `forge_label_list` — labels normalized to `name  #color  description`
- `forge_label_create` — create a label (`color` is six hex digits without `#`)
- `forge_label_apply` — add labels to an issue/PR (GitLab: issues only); label names are validated first
- `forge_label_remove` — remove labels from an issue/PR (GitLab: issues only); label names are validated first
- `forge_reaction_add` — add a reaction (`+1|-1|laugh|confused|heart|hooray|rocket|eyes`)
- `forge_reaction_list` — reactions as counts, in first-occurrence order. GitLab lists
  award emoji (MR endpoint, 404 falls back to issue endpoint), paged (`per_page=100`,
  bounded), grouped by emoji name with @user lists and a total line; `forge_reaction_add`
  stays GitHub/Forgejo only
- `forge_workflow_dispatch` — **starts** a `workflow_dispatch` run (outward-facing: the workflow may
  build or deploy). `workflow` is the file name (`demo-image.yml`), `ref` defaults to the default
  branch, `inputs` are string key/values. Returns the run id + link when the API returns one, else
  a link to the workflow's runs. Forgejo token needs `write:repository`; GitHub `actions: write`.
  GitLab → not supported. Mutating: only registered with `--allow-write`
- `forge_ci_runs` — newest CI runs (GitHub Actions / Forgejo Actions / GitLab pipelines), one
  line each: run number, id, workflow, event, ref, short sha, status/conclusion, start (UTC),
  duration, url. Filters: `workflow`, `ref`, `sha` (prefix), `event`, `status` (status or
  conclusion), `limit` (default 10, max 50). Forgejo filters client-side over the newest 50
  runs (`actions/runs`, `actions/tasks` fallback). GitLab lists pipelines (`&ref=` when `ref`
  is given) or an MR's pipelines with `pr` (MR iid); success/failed/canceled/skipped map to
  completed/success|failure|cancelled|skipped, bounded to 5 pages of 100
- `forge_ci_log` — one run by id: run line, jobs with state (GitHub: failed steps), then the log tail
  of the failed jobs (or `job`, else the last job): error lines first, last `tail` lines (default 80,
  max 400), timestamps/ANSI stripped, 16 000 chars per job. Forgejo 17+ reads jobs and logs via
  `actions/runs/{id}/jobs` + `actions/jobs/{id}/logs`; on 15.x the tool shows the job states (from
  `actions/tasks`) and the run link. GitLab `run` is a pipeline id: pipeline detail, jobs (10
  pages of 100) and job trace tails; a 404 trace means no trace is available or the job was not found
- `forge_ci_retry` — **starts** a new attempt of a GitLab job (`POST projects/<enc>/jobs/<job>/retry`)
  and prints the new job id, name, status and url; GitLab only (GitHub/Forgejo report not supported
  yet). `job` is a job id printed by `forge_ci_log`. Mutating: only registered with `--allow-write`
- `forge_milestone_list` — milestones one line each: id, title, state, due date, open/closed issue
  counts, description head; `state` open (default) / closed / all. With `milestone` (title or id)
  it lists that milestone's issues instead (`state` default all; GitHub filters out PRs). The id is
  the GitHub `number` / the Forgejo `id`. GitLab → not supported
- `forge_milestone_create` — create a milestone: `title`, `description`, `due` (`YYYY-MM-DD`, midnight
  UTC, or ISO 8601). Refuses a title that exists in any state (case-insensitive) and titles that look
  like an id or `none`, so title resolution stays unambiguous. Mutating: only with `--allow-write`
- `forge_milestone_edit` — edit `title`, `description`, `due` (`none` clears; GitHub only, the
  Forgejo API cannot clear it) and `state` (open/closed) of a milestone given by title or id.
  Mutating: only with `--allow-write`

  Milestone arguments resolve an exact title first (then case-insensitive), then a bare number as
  the id; no match or several matches is a one-line error naming the candidates, and nothing is
  written.

**Work through open review points since a date** (#129):

```
forge_pr_threads { pr: 1069, format: "structured", state: "open", since: "2026-12-14" }
```

```
REVIEW THREADS — GITLAB MR !1069
  total     4 (2 open, 1 resolved, 1 general)
  shown     1
  filter    state=open since=2026-12-14
  truncated no

thread    d-new
state     open
outdated  no
path      src/B.php
line      187
commit    head9
severity  Important
reply_to  d-new
comments  2
comment   2 @linus.jolmes 2026-12-14T10:00:00Z
  **Important**: guests can lose access to their order.
comment   3 @robby 2026-12-15T08:00:00Z
  Fix folgt.
```

Per thread: `state` (`open`/`resolved`/`comment` for a general comment that cannot be resolved),
`outdated` (GitHub: the line changed since the comment; GitLab: written on an older MR version
than the current head, `unknown` when the head cannot be read), `commit` (GitHub: the first
comment's original commit; GitLab: `position.head_sha`), `severity` (label at the start of the
first line: `**Important**`, `[Nit]`, `Blocker -`, `Severity: Major`; else `-`), `reply_to` (the id
`forge_pr_reply_thread` takes; `-` for general comments, answer those with a normal comment).
General comments (GitHub conversation comments and review bodies, GitLab individual notes) show
up as path-less threads with `state: "all"`. Comment bodies are complete and indented by two
spaces; caps are by count only and listed under `truncated`. Without the new arguments the text
output is unchanged.

### GitHub — legacy (15)

- `gh_pr_create`, `gh_pr_comment`, `gh_pr_review`, `gh_pr_status`
- `gh_issue_list`, `gh_issue_close` (zombie detection)
- `gh_issue_create` — create an issue; validates labels/assignees first, any unknown one aborts before the single POST
- `gh_pr_comments` — conversation, review verdicts and inline comments (GraphQL `reviewThreads`), each with its full text; marks open human threads
- `gh_branch_cleanup` (GitHub only, dry_run first — legacy, use `forge_branch_cleanup`), `gh_release_info`
- `gh_bot_review` — parse AI bot reviews; cubic-dev-ai reads open inline review threads via
  GraphQL (`path:line`, P1-P3, confidence, suggestion attached; resolved threads skipped)
- `gh_issue_view` — issue detail: state, labels, full body, comment count
- `gh_issue_edit` — edit an issue title/body (duplicate of `forge_issue_edit`)
- `gh_pr_close` — close a PR without merging, with an optional comment
- `gh_pr_merge` — merge through `gh` (default: squash + delete branch); refuses closed,
  conflicting or blocked PRs and open human review threads

### GitLab — legacy (4)

- `gitlab_mr_create`, `gitlab_mr_comment`, `gitlab_mr_status`
- `gitlab_issue_list` — list issues (state/label/assignee/search filters), one line per
  issue; `repo`/`project` optionally override the origin remote. GitLab's `opened` API
  state is mapped from the user-facing `open`

### Forgejo — legacy (14)

Forgejo's `fj` CLI has no `--json` and no `--format`, and reports an out-of-forge
squash-merge as `Closed`. These tools talk to the Forgejo REST API so state can be
read back reliably.

- `forgejo_issue_list` — list issues (state/label/assignee filters), one line per issue
- `forgejo_issue_view` — issue detail: state, labels, full body, comment count
- `forgejo_issue_create` — create an issue **with labels in one call**; label names are resolved
  to ids first (repo + org labels) and an unknown label aborts before anything is created
- `forgejo_issue_comment` — comment on an issue or PR; text is a tool argument, no shell
- `forgejo_issue_comments` — read comments with their full text, newest N
- `forgejo_issue_close` — close an issue with an optional comment; reports whether a merged PR
  references it (`Closes #N` in the body or `#N` in the title)
- `forgejo_pr_create` — open a PR; `head` defaults to the current branch, `base` to the repo
  default branch
- `forgejo_pr_status` — PR state, mergeability and open human review threads; resolves
  `closed + merged_via git-squash` for PRs merged outside the forge by checking git
- `forgejo_pr_comments` — conversation, review verdicts and inline comments, each with its
  full text; marks open human threads
- `forgejo_pr_merge` — merge through the API (default: squash + delete the remote branch).
  Refuses a closed / conflicted PR, an unresolved human review thread, or requested changes —
  bot findings never block. A thread counts as open until it is **resolved** in the Forgejo UI;
  a reply alone does not clear it. The PR then shows **merged** and `Closes #N` closes the issue
- `forgejo_pr_close` — close a PR without merging (abandoned), with an optional comment
- `forgejo_repo_list` — list repositories, one line per repo (`[private]`/`[public]`,
  `[archived]`, description); `org` lists that org instead of the authenticated user
- `forgejo_repo_create` — create a repository for the user or in an org namespace; private
  by default; an existing repo is reported by `owner/name` and nothing is changed
- `forgejo_repo_archive` — set or clear the `archived` flag on `owner/repo` (default: the
  origin remote's repo); `archived=false` unarchives

#### Workflow on a Forgejo repo

```text
forgejo_issue_create  title="[FEAT] short desc"  labels="enhancement"   → #12
git checkout -b feat/12-short-desc  …  git commit  …  git push -u origin HEAD
forgejo_pr_create     title="feat: short desc (#12)"  body="Closes #12" → !13
forgejo_pr_comments   pr=13        # read reviews; open human threads are marked OPEN
                                   # reply in the thread (Forgejo UI) until the reviewer resolves it;
                                   # forgejo_issue_comment issue=13 posts a general PR comment
forgejo_pr_status     pr=13        # "merge mergeable" + "threads no open human threads"
forgejo_pr_merge      pr=13        # squash, deletes the remote branch, closes #12
git checkout main && git pull --ff-only && git branch -D feat/12-short-desc && git fetch --prune
```

`forgejo_pr_merge` needs the repo to allow the chosen merge style (repo **Settings → Repository
→ Pull requests**) and a token with `repository` read-and-write. If Forgejo answers 405, the
tool says so in one line — check those two first.

## Configuration

### Forgejo

The `forgejo_*` tools (and `issue_list` on a Forgejo remote) talk to the Forgejo REST API
(`/api/v1`). They need one API token per Forgejo instance. No `fj` / `tea` CLI is required.

Gitea is supported through the same Forgejo-compatible API: point `FORGEJO_HOST_<NAME>` /
`FORGEJO_TOKEN_<NAME>` at the Gitea instance and it works unchanged. Self-hosted detection
is on by default: on an unknown host the plugin probes bounded, read-only, credential-free
endpoints (`/api/v1/version` then `/api/v4/version`, cached per host).

#### 1. Create a token in Forgejo

On your Forgejo instance: avatar → **Settings** → **Applications** → **Generate new token**.

| Scope | Needed for |
|---|---|
| `issue` — Read | `forgejo_issue_list`, `forgejo_issue_view`, `forgejo_issue_comments`, `forgejo_pr_comments`, `issue_list` |
| `issue` — Read and write | `forgejo_issue_create`, `forgejo_issue_comment`, `forgejo_issue_close`, `forgejo_pr_close` with a comment |
| `repository` — Read | `forgejo_pr_status`, `forgejo_pr_comments`, `forgejo_repo_list` |
| `repository` — Read and write | `forgejo_pr_create`, `forgejo_pr_merge`, `forgejo_pr_close`, `forgejo_repo_create`, `forgejo_repo_archive` |

PR conversation comments go through Forgejo's issue endpoints, so the PR tools need the
`issue` scope too. Simplest setup: **`issue` and `repository` both Read and write.**
Copy the token right away — Forgejo shows it only once.

#### 2. Store it in the secrets file

One **pair per host**. `<NAME>` is any label you choose (`A-Z`, `0-9`, `_`); it only links
the host to its token.

```bash
mkdir -p ~/.config/four-git
cat > ~/.config/four-git/secrets.env <<'ENV'
# work instance
FORGEJO_HOST_WORK=forgejo.example.com
FORGEJO_TOKEN_WORK=paste-token-here
# a second instance — add as many pairs as you need
FORGEJO_HOST_CODEBERG=codeberg.org
FORGEJO_TOKEN_CODEBERG=paste-token-here
ENV
chmod 600 ~/.config/four-git/secrets.env
```

`FORGEJO_HOST_<NAME>` accepts `forgejo.example.com`, `https://forgejo.example.com`, or a full
base with port / subpath such as `https://forgejo.example.com:3000/forgejo`. If
`$XDG_CONFIG_HOME` is set, the file lives at `$XDG_CONFIG_HOME/four-git/secrets.env`.
The file is read on every call — no opencode restart needed after editing it.

#### 3. Check it

```bash
# the token works (expects your user as JSON)
curl -s -H "Authorization: token <token>" https://forgejo.example.com/api/v1/user
# the repo's origin hostname matches FORGEJO_HOST_<NAME>
git remote get-url origin
```

Then, in opencode inside that repo, `forgejo_issue_list` should list issues.

#### How the token is protected

- The `origin` remote's **hostname** (https or ssh remote, ports ignored) selects exactly one
  entry. The token is sent **only** to that entry's configured base — never to a host taken
  from the remote, so a GitHub or unknown repo never receives a Forgejo token.
- Requests never follow a redirect; a moved instance returns a one-line error instead.
- Values read from the file never enter `process.env`, so other plugins and shell tools
  cannot see them.
- A project `.env` is **not** read — a cloned repository must not be able to redirect a token.
- An exported variable overrides the file for the same key (useful for a one-off test).
- The unlabelled pair `FORGEJO_HOST` + `FORGEJO_TOKEN` still works as one entry.

#### Troubleshooting

| Message | Fix |
|---|---|
| `No Forgejo token for <host> (set FORGEJO_HOST_<NAME>=<host> + FORGEJO_TOKEN_<NAME> …)` | Add a pair for that host. The hostname must equal the one in `git remote get-url origin`. |
| `No Forgejo token for <host> (set FORGEJO_TOKEN_<NAME>)` | The host is configured but its token line is missing or empty. |
| `Forgejo host <host> configured more than once (…)` | Two names point at the same host — delete one pair. |
| `Forgejo not configured (no origin remote with a host)` | The repo has no `origin`, or its URL has no host. |
| `HTTP 302 redirect to … not followed — fix FORGEJO_HOST` | Set `FORGEJO_HOST_<NAME>` to the final URL (e.g. `https://` instead of `http://`, or the new domain). |
| `HTTP 401` / `HTTP 403` | Token expired, revoked, or missing a scope from step 1. |

Warnings that do not fail a call — a group/world-readable secrets file, a `FORGEJO_TOKEN_<NAME>`
without its `FORGEJO_HOST_<NAME>` — appear once in the opencode log (service
`four-opencode-git`).

The repository (`owner/repo`) is derived from `git remote get-url origin`; `ctx.directory`
is used as the working directory, never `process.cwd()`.

### GitLab

GitLab uses the REST API (`/api/v4`) — no `glab` CLI. A **personal access token** with the
`api` scope is stored per host in the same machine-wide secrets file as Forgejo:
`$XDG_CONFIG_HOME/four-git/secrets.env` (fallback `~/.config/four-git/secrets.env`).

One **pair per host**. `<NAME>` is any label you choose (`A-Z`, `0-9`, `_`); it only links
the host to its token.

```bash
mkdir -p ~/.config/four-git
cat > ~/.config/four-git/secrets.env <<'ENV'
# self-hosted instance
GITLAB_HOST_NETFORMIC=gitlab.netformic.cloud
GITLAB_TOKEN_NETFORMIC=paste-token-here
# a second instance — add as many pairs as you need
GITLAB_HOST_WORK=gitlab.example.com
GITLAB_TOKEN_WORK=paste-token-here
ENV
chmod 600 ~/.config/four-git/secrets.env
```

`GITLAB_HOST_<NAME>` accepts `gitlab.example.com`, `https://gitlab.example.com`, or a full
base with port / subpath such as `https://gitlab.example.com:3000/gitlab`. The file is read
on every call — no opencode restart needed after editing it.

- The `origin` remote's **hostname** (https or ssh remote, ports ignored) selects exactly one
  entry. When a host entry exists the token is sent **only** to that entry's configured base;
  without a host entry the API base is `https://<origin hostname>`. The token is never sent
  to a host other than the origin remote's.
- Requests never follow a redirect; a moved instance returns a one-line error instead.
- Values read from the file never enter `process.env`.
- A project `.env` is **not** read; only the per-repo token file below can supply a token, and it never supplies a URL — a cloned repository cannot redirect a token to another host.
- An exported variable overrides the file for the same key (the per-repo token file still wins for the token).
- The unlabelled pair `GITLAB_HOST` + `GITLAB_TOKEN` still works as one entry.
- A bare `GITLAB_TOKEN` without any `GITLAB_HOST[_<NAME>]` is a **gitlab.com-only** default:
  it is never sent to a self-hosted host.

#### Detection order

Every forge tool resolves the backend through one shared resolver, in this order:

1. **Configured host entries** from the environment merged with `secrets.env` (an exported
   variable wins per key; `GITLAB_*`/`FORGEJO_*` pairs).
2. **Per-repo token file** `<repo-root>/.local/<client>/gitlab*.token`: its presence marks
   the repo as GitLab. `<client>` is the selected profile (`claude` or `opencode`, default
   `opencode`); only that directory is read. The host still comes only from the `origin`
   remote.
3. **Endpoint probe** on an unknown host, on by default and cached per host: bounded,
   read-only and credential-free (`/api/v1/version`, then `/api/v4/version`). A 401 from
   `/api/v4/version` with a GitLab-specific response header or body also counts as GitLab.

#### Per-repo token file

A project access token per repository is read from the repo's worktree root (`git rev-parse --show-toplevel`).
In a linked worktree (created with `git worktree add`) the main checkout's `.local/<client>` token is used when the worktree has none, with a worktree-local token winning.
The client profile selects one fixed directory: `claude` → `.local/claude`,
`opencode` → `.local/opencode` (default `opencode`). The MCP server takes `--client claude|opencode`;
without the flag it reads `FOUR_GIT_CLIENT`, and an explicit flag wins. Only those two names are
accepted; the value is never a free path, and the lookup never falls back to the other client's
directory.

```text
<repo-root>/.local/<client>/gitlab.token
<repo-root>/.local/<client>/gitlab-<label>.token
```

For a Claude Code MCP server the chosen directory is `.local/claude`, so Claude's token stays
separate from opencode's `.local/opencode` token and each can be revoked independently.

No `GITLAB_HOST_*`/`GITLAB_TOKEN_*` host entry is required when every repo supplies its own
file: the API base is `https://<origin hostname>` from the origin remote. Without a host
entry, `gitlab.token` is accepted directly, and a single `gitlab-<label>.token` is accepted
when it is the only candidate; several labelled token files are refused with a clear error
(never guess which token belongs to which host). If the selected client's directory has no
token, the error names the expected file, e.g.
`<repo-root>/.local/claude/gitlab.token` or
`<repo-root>/.local/claude/gitlab-<label>.token`.

When a matching host entry exists, `<label>` is the lowercase `<NAME>` of that entry — e.g.
`GITLAB_HOST_SCALE=gitlab.scale.sc` → `.local/opencode/gitlab-scale.token` (or
`.local/claude/gitlab-scale.token` for the `claude` profile); the unlabelled `GITLAB_HOST`
entry (and the bare `GITLAB_TOKEN` gitlab.com default) use `gitlab.token`. The API base still
comes from the host entry in that case. The file holds a single token (whitespace-trimmed);
its `GITLAB_TOKEN_<NAME>` line can be omitted when every repo on that host supplies its own
file.

Token precedence for the origin host, highest first:

1. `<repo-root>/.local/<client>/gitlab-<label>.token` (or the no-host-entry file above)
2. exported `GITLAB_TOKEN_<NAME>` (or `GITLAB_TOKEN`)
3. `~/.config/four-git/secrets.env`

The file only supplies the token: the API base always comes from the host entry, the
fixed `https://gitlab.com` default, or `https://<origin hostname>`, never from the file,
and the token is sent only to the origin remote's host. A file with group or world
permissions (`mode & 077` non-zero) is refused with a message naming the file, never the
token; `chmod 600` it. Two repos on the same host can therefore use different tokens.

#### Troubleshooting

| Message | Fix |
|---|---|
| `No GitLab token for <host> (set GITLAB_HOST_<NAME>=<host> + GITLAB_TOKEN_<NAME> …); expected token file: <repo-root>/.local/<client>/gitlab.token or <repo-root>/.local/<client>/gitlab-<label>.token` | Add a pair for that host, or create the expected token file for the selected client (`.local/claude` with `--client claude`, otherwise `.local/opencode`). The hostname must equal the one in `git remote get-url origin`. |
| `No GitLab token for <host> (set GITLAB_TOKEN_<NAME>); expected token file: <repo-root>/.local/<client>/gitlab-<label>.token` | The host is configured but its token line is missing or empty, and the selected client's per-repo token file does not exist. Create the expected file or set the variable. |
| `GitLab client profile "<value>" is invalid (FOUR_GIT_CLIENT must be claude or opencode)` | Set `FOUR_GIT_CLIENT` to `claude` or `opencode` (or pass `--client`); the value is a fixed profile name, never a path. |
| `--client must be claude or opencode` | The MCP CLI flag only accepts `claude` or `opencode`. |
| `GitLab host <host> configured more than once (…)` | Two names point at the same host — delete one pair. |
| `GitLab not configured (no origin remote with a host)` | The repo has no `origin`, or its URL has no host. |
| `Refusing GitLab token file <path>: group/world permissions — chmod 600 it` | The per-repo token file is group/world-accessible. Run `chmod 600 <path>`. |
| `GitLab token files: multiple candidates in <dir> (…)` | Several `gitlab-<label>.token` files exist without a host entry. Keep one or add `gitlab.token`. |
| `HTTP 302 redirect to … not followed — fix GITLAB_HOST` | Set `GITLAB_HOST_<NAME>` to the final URL (e.g. `https://` instead of `http://`, or the new domain). |
| `HTTP 401` / `HTTP 403` | Token expired, revoked, or missing the `api` scope. |
| `HTTP 401` / `HTTP 403` on merge (or `the token (role …) may not merge into protected branch "…"`) | The token's role is below the branch's minimum allowed merge access level (for example Developer vs. Maintainers-only). GitLab answers a merge without permission with 401/403. Change **Settings → Repository → Protected branches** → Allowed to merge (e.g. Developers + Maintainers) or use a Maintainer token. `forge_pr_status` shows `can merge: yes|no (role vs. allowed to merge)`. |

Warnings that do not fail a call — a group/world-readable secrets file, a
`GITLAB_TOKEN_<NAME>` without its `GITLAB_HOST_<NAME>`, an unparseable host value — appear
once in the opencode log (service `four-opencode-git`).
The project (`group/project` or a nested `group/subgroup/project`) is derived from
`git remote get-url origin`; nested paths are URL-encoded for the API
(`group%2Fsubgroup%2Fproject`). `ctx.directory` is used as the working directory, never
`process.cwd()`. The GitLab issue and label tools (`forge_issue_create`, `forge_issue_get`,
`forge_issue_comment_create`/`_list`, `issue_list`, `forge_label_*`) use the same host/token
lookup; labels are validated before create/apply/remove and apply to issues only.

## License

Apache-2.0 — see [LICENSE](LICENSE)
