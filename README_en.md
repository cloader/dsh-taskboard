[![npm version](https://img.shields.io/npm/v/dsh-taskboard.svg)](https://www.npmjs.com/package/dsh-taskboard)
[![License](https://img.shields.io/npm/l/dsh-taskboard.svg)](https://github.com/cloader/dsh-taskboard/blob/main/LICENSE)

English | [简体中文](./README.md)

# dsh-taskboard

> **Contributing and pull requests**: branch from `dev` for features, fixes and documentation, and set your PR base to **`dev`**. `main` is the protected stable release branch; maintainers integrate releases through a `dev → main` PR. CI must pass before merging into `main`.

A **task board plugin for DeepSeek Harness**: humans create cards, agents claim and execute them, humans review and accept. Tasks live on projects (= workspaces), support per-task model & preset selection, and can run manually or on a cron schedule — full two-way collaboration from card to sign-off.

- **Closed loop**: human creates a card → agent claims & executes → structured hand-off report → human accepts (✓ done / ✗ send back with a reason)
- **Task dependencies**: enable the board-wide switch (off by default) to set same-project prerequisites and choose which start actions require them to reach review or done. Accepted tasks remain completed after archiving. Disabling it hides dependencies and skips their checks while retaining existing links. Re-enabling restores the checks; remove any references that became unavailable while disabled.
- **Archive sessions, archive tasks (0.10.6)**: archiving a session in the DSH session list (including bulk workspace archive) moves the task currently pointing at that session to archived when it is in review, done or canceled. An in-review task is treated as accepted (a system-comment marker shows "Accepted" on archived cards/details, satisfies dependents and counts toward completion statistics); linked Jira issues are written back first, and a failed write leaves the task in review with a warning. Backlog, todo and in-progress tasks stay put, and restoring a session does not restore its task.
- **10 `taskboard_*` agent tools** plus code-level protocol gates: agents can never move a task to *done*, held tasks cannot be snatched away, cross-project claims are rejected
- **Execution**: manual, one-shot scheduled, or host-side periodic cron runs (keep running when the browser closes); scheduled tasks can reuse an existing session in the selected project; periodic tasks can return to todo each round or keep a review record while creating the next todo card
- **Git worktree isolation**: each run works on its own worktree + dedicated task branch, one-click merge at acceptance; parallel multi-repo workspaces are mirrored whole (0.6.3); fresh runs in non-git projects fall back automatically
- **Efficient acceptance**: DoD acceptance checklists (agent checks items off with evidence), structured execution reports (summary / changed files / checks / artifacts / risks), in-board diff viewer
- **Lightweight large boards (0.10.8)**: load only the fields needed to display cards and fetch full task details on demand; live updates, dependencies, archived acceptance, and complete exports remain intact.
- **Live board**: SSE real-time refresh, five-column flow, persisted filters & sorting, JSON import/export and task templates; ledger changes written by other processes through `TaskStore` sync without restarting DSH (0.10.4)
- **External task sync**: ZenTao project/execution Bugs, Stories and Tasks, plus TAPD Bugs/Stories/Tasks, with assignee filtering, polling, project mapping and conflict protection. Jira also supports issue import and acceptance comments. Automatic issue creation and workflow transitions require additional backend mappings; see the [Jira integration guide](./docs/jira-integration.md).

**Zero configuration**: install and it works — no tokens, no API keys, no extra services or databases.

## Screenshots

<p align="center"><img src="https://raw.githubusercontent.com/cloader/dsh-taskboard/main/img/board.png" alt="Task board" width="880"></p>

<p align="center"><img src="https://raw.githubusercontent.com/cloader/dsh-taskboard/main/img/modal.png" alt="New task dialog" width="440"></p>

## Table of Contents

- [Prerequisites](#prerequisites)
- [Installation](#installation)
- [Quick Start](#quick-start)
- [Agent Tool Reference](#agent-tool-reference)
- [Features](#features)
- [Safety](#safety)
- [Configuration & Data](#configuration--data)
- [FAQ](#faq)
- [Development](#development)
- [Changelog](#changelog)

## Prerequisites

| Dependency | Requirement | Notes |
| --- | --- | --- |
| DeepSeek Harness | ≥ 0.2.2-rc.3 | Compatibility declared through `engines.dsh`; requires official panel support and the web profile |
| Node.js | ≥ 24.9.0 | Plugin runtime; ≥ 24.12.0 recommended for local development and source builds |
| git | optional | Required for worktree isolation; fresh runs fall back to running in place when missing |

> **Panel requirement from 0.9.8**: DSH manages the board entry and page through its official panels. Upgrade older DSH installations before updating the plugin.

## Installation

The plugin is published on [npm](https://www.npmjs.com/package/dsh-taskboard) with prebuilt artifacts, so no local compilation is needed.

```bash
dsh plugin --profile web add dsh-taskboard
```

After installing, **restart `dsh web` and refresh the page**: you should see a "Task Board" entry in the sidebar. No further configuration needed.

Uninstall: `dsh plugin --profile web remove dsh-taskboard` (ledger data stays in the active data directory — see [Configuration & Data](#configuration--data)).

> Official `@deepseek-ai/dsh-*` packages belong in the profile's `bundles` list only — do not `plugin add` them into dependencies (avoids shadowed dual SDK instances).

## Quick Start

**Step 1 · Create a card**: click "+ New Task" in the board toolbar — pick a project, urgency, execution mode (claim / one-shot / periodic cron), model and preset, Git isolation toggle, and an acceptance checklist. A one-shot task can start a new session or use an existing project session. A periodic task independently chooses a new session every run, create-first-then-reuse, or an existing project session, as well as whether completion returns to todo or creates a successor card; tick "⚡ Run now" to execute immediately.

**Step 2 · An agent executes it**, triggered any of three ways:

1. GUI "Run now" / "↻ Resume" buttons (detail panel or form)
2. Cron schedule (host-side — no browser required)
3. Ask any agent in any session to claim it with the `taskboard_*` tools: `pick up task t-xxxxx from the board and execute it`

**Step 3 · Human acceptance**: in the *In Review* column, "✓ Done" accepts in one click; "✗ Send back" returns it to *Todo* with an optional reason (agents read it before their next round).

A complete agent workflow (the protocol below is injected automatically by the plugin at execution start):

```text
You: execute board task t-ab12cd
agent:
  taskboard_list                # read the board: todo tasks in this project
  taskboard_get t-ab12cd        # requirements, comments, acceptance checklist
  taskboard_move → in_progress  # claim (code gate: rejects held / cross-project tasks)
  ……code & test……
  taskboard_checklist check     # tick checklist items one by one, with evidence notes
  taskboard_execution_report    # structured report: summary/files/checks/artifacts/risks
  taskboard_comment_add         # hand-off notes
  taskboard_move → in_review    # move to In Review
You: click ✓ Done in the In Review column   # done belongs to humans only — agent calls are rejected by the code gate
```

## Agent Tool Reference

Available in any session. Project boundary: only sessions belonging to the task's project can claim or execute it.

| Tool | Purpose |
| --- | --- |
| `taskboard_list` | Read the board (filter by project / status / urgency; compact summaries) |
| `taskboard_get` | Full single-card read: description, prompt, comment thread, checklist, executions |
| `taskboard_comments` | List a task's comments (treated as the latest requirements — read before acting) |
| `taskboard_create` | Create a card (workspaceId, urgency, checklist, preset, isolation, schedule) |
| `taskboard_update` | Edit title / description / prompt / urgency / checklist (model & execution are read-only) |
| `taskboard_move` | Move a card: todo→in_progress→in_review (**done is unreachable**) |
| `taskboard_comment_add` | Append a comment (hand-offs, risks, progress) |
| `taskboard_delete` | Soft delete (purge available; running executions cannot be deleted) |
| `taskboard_checklist` | Acceptance checklist add / check (with evidence) / uncheck |
| `taskboard_execution_report` | Submit the structured execution report, attached to the current execution |

**Project argument (0.9.5)**: `workspaceId` in `taskboard_list` and `taskboard_create` accepts a project ID or the absolute path of a registered project root (for example, `D:\work\my-project`). Relative paths and unregistered subdirectories do not identify the project root. Created tasks always store the project ID. Unknown projects fail with `not_found` and correction hints; registered projects without tasks still return zero rows, and omitting the list project filter still lists all projects.

## Features

**Board collaboration**
- Five-column board (Backlog / Todo / In Progress / In Review / Done) + blocked markers, SSE real-time refresh
- Tasks belong to projects: claiming validates session ownership — no snatching across projects
- Three-color urgency (urgent red / normal purple / relaxed blue) with filtering and color bars; search (title / ID) and in-column sorting; filters and sorting persist
- Status-colored dots on column headers: backlog gray / todo blue / in-progress orange / in-review purple / done green / deleted red
- **Collapsible project groups (0.8.10)**: click a project name row to fold its cards while keeping the name and count visible; each column/project pair folds independently and restores after refresh; supported on the main board and in canceled, archived, and trashed columns, with sticky headers and keyboard access preserved
- **Sticky project group headers while a column scrolls (0.8.9)**: on long columns the project group header (workspace name row) pins to the top instead of riding away with the cards; its fill is an opaque three-layer stack, so cards sliding underneath never bleed through
- **Done column folding and display limit (0.8.8)**: Board Settings can cap how many completed cards a column renders (default 50, 10–500; search exempts the cap); the done column collapses into a compact strip (state persisted, still a drop target) while the host omits done tasks from `/state` and reports the total; completed tasks sort newest-first, grouped per workspace, easing render lag on large histories
- Create/edit modal: project, model (with reasoning effort), urgency, execution mode, cron with live validation & next-run preview, periodic completion and independent session policies, isolation toggle, checklist editor
- Detail panel: status transitions (*done* is human-only; completing with unchecked items asks for confirmation and shows the count), agent/user comment thread, execution history (newest first, with clickable session IDs), stop execution, worktree isolation block (branch / commits / change stats / merge & cleanup), execution report block, acceptance checklist block; clicking any blank board area outside the panel dismisses it (0.8.8)
- Quick actions on In Review cards: "✓ Done" one-click accept, "✗ Send back" returns to Todo with an optional reason agents read before starting
- **Image attachments (0.7.0)**: task descriptions and comments accept PNG/JPEG/GIF/WebP through file picker, paste, or drag and drop and insert Markdown automatically; task details show thumbnails with click-to-zoom lightbox previews. Images stay in the local data directory, capped at 5 MiB each
- **Two-column wide task form + slash completion (0.6.0)**: the create/edit modal goes two-column (core fields and execution config on the left, description and prompt on the right); typing `/` in the description/prompt pops command and skill completion (↑↓/Enter/Tab/Esc keyboard navigation; host-discovered items merge over the built-in list); Markdown images in description/prompt render as thumbnails with a click-to-zoom lightbox
- **Execution permission (0.6.0)**: per-task three-way execution permission (📁 workspace write / 🔒 read-only / ⚡ full access) picked in the form plus a default-permission board setting; permission badges on cards, the detail panel and the template list
- **Interface language (0.9.7)**: supports Chinese, English and Russian. Choose a language in Board Settings → General → Interface language; Follow DSH is the default. Explicit choices apply immediately and are saved automatically in the current browser; returning to Follow DSH adopts its current language. This only changes the board UI, leaving DSH's language setting intact. Without the locale service, the board falls back to the page or browser language. Built-in template content currently uses English in the Russian UI.
- **External session auto-sync (0.5.5)**: with "🔄 auto-capture sessions" enabled in board settings, sessions created directly in a workspace spawn task cards automatically — the project is resolved from the session's cwd and the first user message becomes the title/description; running sessions enter In Progress with the session bound (one-click jump works), successful turns settle into In Review, failures fall back to Todo; subagent sessions are filtered too since 0.6.0; placeholder titles ("session xxxxxxxx") reconcile to the real title automatically (0.8.8); off by default
- **One-click session jump (0.5.4; double-click since 0.8.8)**: **double-click a task card** to open its execution session directly (the board collapses over it; single-click still selects the card — a 250ms debounce keeps the two apart); the detail panel's "🤖 Jump to session" button and the holder chip work the same — straight to the running (or most recent) execution's session. A card created in a conversation and worked on in that same conversation records no execution, and now still jumps back to that conversation. For archived sessions, choose **Restore and open** or **Cancel** in the confirmation dialog (0.10.2). The board shows a separate message if the session was deleted or the session service is unavailable.
- **Remember the last model (0.5.4)**: the new-task form brings back the last chosen model and reasoning effort (template prefill and editing are unaffected)
- **DoD acceptance checklists (0.4.0)**: define acceptance criteria at creation (≤30 items); agents add/tick items via `taskboard_checklist` (with evidence notes); users tick them directly in the detail panel; unchecked items glow red while In Review and the card shows a "☑ n/m" badge (red until all ticked); checklist editing manages the whole group in the form (tick states and evidence preserved)
- **Structured execution reports (0.4.0)**: agents finish with `taskboard_execution_report` (summary / changed files / checks / artifacts / remaining risks), auto-attached to the current execution; rendered side-by-side in the In Review detail panel; the opening protocol makes the order explicit (report → comment → move to In Review)
- **JSON import (0.4.0)**: "⬆ Import" in the toolbar picks a backup file → dry-run preview (added / overwritten / invalid breakdown) → merge (upsert by id) or full replace (auto-backup of the current ledger first + double confirmation); JSON exports restore directly in the same format
- **Task templates (0.4.0)**: "+ New Task ▼" dropdown (blank / templates grouped by category / manage templates) pre-fills the form (title / description / prompt / urgency / schedule / isolation / preset / checklist). The template list scrolls when space is limited, while **Blank task** and **Manage templates** stay at the top and bottom of the menu (0.10.2). "⌗ Save as template" in the task form and the task detail captures your own presets (0.8.8 form direct-save; the form stays open so you can still create the task); templates live beside the ledger in the active data directory, rename/categorize/delete in the manager dialog with inline category editing for custom templates and factory categories (Development / Operations) on built-ins (0.8.8)
- **Diff viewer (0.4.0)**: clicking a commit row or an uncommitted modified-file row in the isolation block expands a diff in-board (`git show` for commits, `git diff` for files, capped at 128 KB / 2000 lines with truncation noted); falls back to the main repo when the worktree is gone (commits and baseline-range diffs only)

**Agent tools (`taskboard_*`)**
- 10 tools: board / create / edit / move / comments / soft delete / checklist / execution report — usable from any session
- Code-level protocol gates: agents can never reach *done* (not even with every checklist item ticked); held tasks cannot be preempted; model/execution fields are read-only to agents

**Execution**
- Manual runs open a new session. By default, a scheduled task creates a session on its first run and continues that conversation on later runs. You can also choose an existing session in the selected project to keep its context. If that chosen session is unavailable, the task reports the problem instead of silently switching to a new one.
- **Periodic completion policies (0.8.2)**: choose the behavior under **After periodic completion** in the task form. The default **Create a new todo** preserves this round for review and has the host create a new todo card inheriting the cron, prompt, and configuration. **Return to todo** has the host re-arm the same card for the next cron window. The choice persists on the task and is inherited by templates and successors; settlement enforces it without relying on an agent status move. Existing cron tasks without an explicit setting use the same default.
- **Manual catch-up runs** go to review by default. To continue scheduling, enable **Apply the periodic completion policy to manual runs** under **Scheduled execution** in board settings. A successful manual run returns the card to todo or creates a successor. It covers queued runs and all windows due by completion. Scheduling resumes at the next cron time. If you cancel, accept or return the card to todo during a run, the host preserves your choice.
- **Per-task presets (0.3.3)**: an "execution mode (preset)" dropdown in the create/edit form — execution sessions are composed from that preset (tool sets and persona come from it, matching how the GUI composes new sessions); defaults to the deployment default preset, or pick "follow deployment default"; a broken preset fails the execution outright and records why in the execution history (no half-composed sessions); changeable anytime, effective next round
- **Git worktree isolated execution (0.3.0)**: per-task toggle (since 0.5.0 the default for newly created tasks comes from Board Settings; factory default runs in place). Every execution happens on a dedicated worktree at `<project>/.dsh-worktrees/<taskId>`, branch `task/<title>+<taskId>` (fixed after first creation; renaming doesn't rename branches). The executing session stays rooted at the project directory (grouping, tools, and the file sandbox fully available — DSH requires session cwd === workspace root, fixed in 0.3.2), and the worktree path plus boundary rules are spelled out in the opening instructions. Settlement collects commit lists / uncommitted-changes warnings / change stats automatically. Non-git projects or missing git degrade gracefully to in-place execution (the reason is recorded; the ledger and execution flow never fail because of git). At acceptance: one-click `--no-ff` merge into the main working tree (dirty tree / conflicts reported verbatim, never auto-resolved), worktree deletion (refused with uncommitted changes), optional branch deletion. "↻ Resume" continues on the existing worktree/branch (previous commits and edits kept)
- **Multi-repo mirror isolation (0.6.3)**: when a workspace holds several parallel git repositories (a root repo plus nested independent ones), worktree mode upgrades into a whole-workspace task mirror — a bounded scan discovers every repo (depth ≤3, capped at 8, 60s cache; submodule / linked-worktree shapes are skipped), each repo gets its own worktree on the same task branch mounted at its relative path under `<project>/.dsh-worktrees/<taskId>/`; the session framing lists every repo's mirror path and branch and marks un-mirrored repos do-not-touch; commit evidence, diff viewing (`?repo=`) and merging (per-repo `--no-ff`, one conflict never blocking the others, per-repo summaries) all work per repo; mirror cleanup aggregates dirty checks across all repo worktrees and removes children before the root; the new `branches` / `repos` record fields are purely additive — single-repo behavior and old data are untouched; container workspaces whose root repo tracks sub-repos as gitlinks (embedded repos) are fully supported too — the structural noise nested child mirrors produce in the root mirror's status (untracked directories / gitlink drift) is exempted automatically from evidence collection, merge clean-checks, and mirror removal; the create-task form shows an "mirrors N repos" note on multi-repo workspaces, and pure-container workspaces (root not a repo, parallel sub-repos only) can pick worktree isolation too
- **Board settings**: "🛠 Settings" in the toolbar configures the default model, reasoning effort, Agent preset, isolation, permission, and the completed-column display limit for new tasks. Effort is saved with its model and resets to the model default when switching models. Explicit task or template choices win; both the GUI and `taskboard_create` materialize board defaults onto new tasks, so later settings changes never rewrite existing tasks. Without a board model default, the GUI retains its remembered last model; the task form can also explicitly follow deployment defaults. Settings persist with the ledger and support JSON import/export.
  General settings also provide interface language and the default project for new tasks. Each uses a label on the left and a selector on the right, with help text below; horizontal separators distinguish settings sections. The language preference is stored separately in the current browser and is excluded from ledger JSON imports and exports. Language changes save automatically; other task defaults still require Save settings. Switching languages preserves unsaved drafts for the other settings.
  > Worktree isolation is a collaboration convention, not a sandbox: execution sessions hold full tool permissions, isolation rests on the branch convention, and it is not suitable for running untrusted code.
- Host-side scheduling: fires with the browser closed; missed windows are skipped, never replayed
- Optimistic concurrency (ifVersion) + full attribution (who changed what, which session executed)
- ⚙ Health diagnostics: ledger sanity checks + orphaned worktrees (present on disk but unowned in the ledger) with one-click cleanup

### Human action waiting and delivery review

- **Waiting for Me** filters human waits within the current project, search and urgency filters. Automatic recognition is labeled as a suggestion and avoids generic business terms such as login or verification codes.
- Task details support an editable reason, explicit marking, explicit clearing and restoring automatic recognition. Explicit clearing overrides inference. Human waiting and generic blocking are independent; terminal and trashed tasks are excluded.
- Agents can report or clear waits with `taskboard_update` using `waitingForHuman` and `waitingReason`. Describe the action needed without entering credentials. JSON backups preserve these fields; HTTP updates accept `waitingForHuman: null` to restore automatic recognition.
- Review/done cards summarize the latest execution. Details foreground its report and acceptance checklist, with earlier reports in history. Verification notes are reported evidence, not a guarantee of success; some tasks require no file changes.

### Team collaboration (optional)

1. Open Team → Service and connection → Server. Check the team name and selected LAN adapter, then click Create team. Taskboard generates a self-signed certificate and selects an available HTTPS port from 8443 through 8453. Choose an adapter that members can reach or enter a local IPv4 address manually. LAN discovery is opt-in.
2. Once online, copy the invitation from the setup page or Member management and share it through a trusted channel. Members select Client and paste the full invitation into the team invitation field. Check the team name and address, edit the suggested nickname and device name if needed, then click Apply to join. The client verifies the SHA-256 certificate fingerprint before sending the application. Both parties compare the pairing code before the Leader approves the request.
3. Publish tasks in a member's private space or the shared space. Members bind the task's project key to a local DSH workspace and claim or execute the task. Automatic execution requires a local opt-in per binding. Unassigned shared tasks are claimed manually.
4. The Client reports results, comments and checklist progress. The Leader accepts or returns the delivery. Reconnection preserves an authorized identity, and a local journal retries pending reports.

The client parses pasted invitations locally. If the fingerprint differs, check with the Leader and request a fresh invitation. Without an invitation, enter the HTTPS address or discover the service if enabled, then verify the fingerprint manually before connecting and applying.

Team tasks sync reports, comments, and checklists. Image attachments and session contents remain on their devices. The server uses IPv4, and discovery is limited to LANs that support mDNS.

Keep `dsh-taskboard-team.json.tls` in the DSH data directory private. It holds the generated certificate and private key. The service reuses the certificate across restarts, renames and adapter changes. It generates a new one when you restart or save settings after the one-year certificate expires. Resend the invitation if the address or fingerprint changes. A new fingerprint requires members to verify it and apply again.

Advanced settings let you specify a fixed port or supply a custom PEM certificate and key. Existing custom certificates remain in use. To generate your own PEM files on Unix, run the following command.

```sh
umask 077
openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj '/CN=dsh-taskboard-team' -keyout team-key.pem -out team-cert.pem
```

## Safety

- **Acceptance authority belongs to humans**: agent calls moving a task to *done* are rejected by the code-level protocol gate (a prompt suggestion, not); held tasks cannot be preempted; cross-project claims are rejected.
- **Worktree isolation is a convention, not a sandbox**: execution sessions have full tool permissions; isolation relies on the branch convention and is unsuitable for untrusted code.
- **Data scope**: the personal ledger, templates, and image attachments stay on the device. Team mode syncs team tasks and submitted execution information with the configured team server.

## Configuration & Data

Works out of the box. The complete configuration surface:

| Environment variable | Default | Description |
| --- | --- | --- |
| `DSH_TASKBOARD_MAX_CONCURRENT` | `3` | Global cap on concurrently executing sessions |
| `DSH_HOME` | `~/.dsh` | DSH home, the default data directory and the fixed location-pointer directory |
| `ATB_TRACE` | unset | With `ATB_TRACE=1` the host prints tool-call traces (debugging) |

The data directory defaults to `DSH_HOME` and can be validated and migrated under "🛠 Settings → Data storage location". All three data items always move together; uninstalling the plugin keeps them.

| File | Contents |
| --- | --- |
| `dsh-taskboard.json` | Task ledger (all tasks / executions / comments) |
| `dsh-taskboard-templates.json` | Task templates |
| `dsh-taskboard-assets/` | Image attachments (deduplicated by content hash) |
| `dsh-taskboard.json.backup-<timestamp>` | Automatic backup taken before a full-replace import |
| `DSH_HOME/dsh-taskboard-storage.json` | Location pointer for a custom data directory; always remains under DSH home |
| `<project>/.dsh-worktrees/<taskId>/` | Per-task execution worktree (multi-repo workspaces: a whole-workspace mirror with one sub-worktree per repo) |

Use "⬇ JSON" in the toolbar to back up the ledger, or export the task list as CSV ("⬇ Export", BOM included, opens straight in Excel). Images are not embedded in JSON; for a complete backup, copy `dsh-taskboard-assets/` from the data directory shown in Settings.

**If the ledger cannot be loaded**: the board reports the error and file path, retains the original file, and blocks writes, migration, and attachment cleanup. Stop DSH, back up the entire data directory, repair or restore `dsh-taskboard.json` from a trusted backup, then restart. A missing ledger with `.corrupt-*` files left by older versions also triggers protection; keep those files for recovery ([#84](https://github.com/cloader/dsh-taskboard/issues/84)).

## FAQ

**No "Task Board" entry in the sidebar?**
Refresh the page. Still nothing? Confirm the plugin is installed in the current profile and restart `dsh web` (the host half loads at process start). All three shell generations are supported: `data-pane` (dev), hashed class names (official layout, since 0.4.2), and the DSH Desktop non-compat extended frame (since 0.5.2).

**Why does double-clicking a card on DSH 0.4 show `session/not-found` when loading history?**

Earlier Taskboard versions could create sessions without a working directory (`cwd`). Upgrade to Taskboard 0.11.2 or later, restart `dsh web`, refresh the page and try a new read-only task. The upgrade leaves existing sessions unchanged. If only older sessions fail to open, back up your DSH data first and avoid editing session files directly. See [#140](https://github.com/cloader/dsh-taskboard/issues/140).

**How is permanent session deletion on DSH 0.4.1-alpha.2 different from archiving?**

Starting with Taskboard 0.11.3, after the host confirms permanent deletion, affected cards no longer navigate to the deleted session and scheduled reuse can establish a new session. Cards, execution reports, comments and worktrees are retained; tasks are not automatically accepted or archived. Taskboard cannot restore DSH's deleted history. Legacy archival behavior is unchanged. Pre-existing stale references are not migrated automatically.

**Where is task data stored? How do I back it up?**
See [Configuration & Data](#configuration--data). "⬇ JSON" exports and restores the ledger; image attachments also require a backup of the `dsh-taskboard-assets/` folder.

**Why are tasks queued when the In Progress column is below the concurrency limit?**

Click the queue count in the In Progress column. The panel refreshes every five seconds. Local usage includes executions awaiting settlement. The ledger counts running records across all projects, including sessions still starting. Either limit can pause dispatch. If both counts are low, check the current task, phase, elapsed time and last successful dispatch.

If settlement fails or the result cannot be confirmed, the host retries after successive delays of 1, 5, 15 and 60 seconds. Slow recovery then retries at intervals of about 1, 2, 4 and 5 minutes, capped at 5 minutes thereafter. Each interval is shortened by up to 10% at random to stagger retries. The panel shows the earliest scheduled slow retry.

Recovery keeps the execution ID and capacity reservation. It retries settlement without resending the task. If the ledger already records a terminal outcome, verification releases the slot. For persistent failures, check host logs, disk space and write permissions. Timers belong to the current plugin instance. The usual startup reconciliation applies after a restart.

`dispatchIntervalMs` sets the minimum interval between dispatches. Session startup and ledger I/O also affect throughput. With `queueMaxAgeMinutes: 0`, queued windows remain eligible indefinitely. A positive value skips expired windows and records a system comment.

**Do scheduled tasks still fire when the browser is closed?**
Yes. Scheduling lives in the host process and is browser-independent; missed windows are skipped, not replayed.

**Why does my periodic task stop in In Review, and how can it continue automatically?**
By default, the system retains this round for review and creates the next todo card. In the task form, choose **Return to todo** instead to reuse the card at the next cron window. Both policies are host-enforced; existing cron tasks without an explicit setting use the default create-successor behavior too.

**My project isn't a git repo — does it still work?**
Yes. Fresh worktree runs may fall back to in-place execution with the reason recorded in the execution history. Reuse-runs and isolated comment wakes fail closed if the original registered worktree, branch or whole mirror cannot be verified. They never reset a branch or fall back to the main checkout. Failed or cancelled startup cleans up only worktrees created in that startup; reused checkouts remain intact.

**How do multiple projects cooperate?**
Tasks attach to projects (= DSH workspaces). Claiming validates session ownership: only sessions inside the task's project can claim/execute it — no cross-project snatching.

**Can an agent mark a task "Done" itself?**
No. That is a code-level protocol gate (not a prompt convention): `taskboard_move` calls targeting *done* are rejected outright; acceptance is always performed by a human on the board.

**Board toolbar's right-side buttons covered when dsh-better-sidebar is installed?**
Fixed since 0.6.5 with automatic yielding: while better-sidebar's right panel is collapsed, its persistent corner cluster ("expand bottom panel" / "expand sidebar") occupies the top-right 10-70px of the viewport; the active board now reserves that strip on the toolbar's right side (mirroring better-sidebar's own yield contract for DSH's native session header), so they never overlap at any window width. No effect when better-sidebar is absent or its panel is open ([#19](https://github.com/cloader/dsh-taskboard/issues/19)).

**Windows DSH Desktop caption controls overlap the board toolbar?**
The 0.6.6 fix reserves space below the native caption controls based on the board's actual position in the viewport. Layouts with a separate titlebar keep their normal spacing; window resizing and layout changes trigger recalculation. Verified on Windows Desktop ([#20 comment](https://github.com/cloader/dsh-taskboard/issues/20#issuecomment-5597498727)).

**DoD checkboxes take up the edit row and push the text input out?**
0.6.6 excludes checkboxes from the modal's full-width input styles, restoring the checkbox's 15px width and the text input area ([#20](https://github.com/cloader/dsh-taskboard/issues/20)).

## Development

Source development uses Node.js 24.9+ and the pnpm version pinned in `package.json`, with `pnpm-lock.yaml` as the lockfile. Use mise or install the pinned pnpm version separately. Published plugins are still installed from npm via `dsh plugin`; end users do not need pnpm.

```bash
git clone https://github.com/cloader/dsh-taskboard.git
cd dsh-taskboard
pnpm install --frozen-lockfile && pnpm run build    # dual build: host ESM + client CJS
pnpm test                       # full vitest suite (including real-git mirror integration tests)
node tests/manual-git-e2e.mjs   # real-git end-to-end manual test (full worktree chain + resume + diff viewer)
```

`pnpm run build` cleans stale files from `lib/` before generating the host ESM modules and the client registration module, `lib/client.js`. `pnpm run build:host` and `pnpm run build:client` rebuild only their respective half and preserve the other half's output; run the full build before publishing.

In each Git worktree, run `pnpm install --frozen-lockfile --prefer-offline` to share the content store without sharing the whole `node_modules` directory. The global virtual store is optional and not enabled by default; each worktree retains its own dependency resolution and build outputs.

For local development, build first, then link the local repository with `dsh plugin --profile web add "link:/path/to/dsh-taskboard"`. Rebuild and refresh the page after client changes; host-side changes also require restarting `dsh web`.

## External task sync

ZenTao supports project or execution/iteration mapping for Bugs, Stories and Tasks. TAPD supports Bugs, Stories and Tasks. See the [Jira integration guide](./docs/jira-integration.md) for its connection, import and write-back workflow; the project mapping here only controls import. Both ZenTao modes have passed read-only real-deployment checks; TAPD and Jira are locally mock-validated.

1. Open **External sync** in settings. ZenTao uses its installation URL without `/api.php/v1`, username and password. Reuse the login username as assignee by default, or enter another assignee. TAPD uses API Basic Auth or Bearer Token and a separate member nickname. For Jira, enter the site and API token; Server/DC can also use a username and password.
2. Select the item types for the provider (Bugs, Stories or Tasks for ZenTao/TAPD; issues for Jira), import destination (Backlog or Todo) and polling interval (0 disables polling; otherwise 5–1440 minutes).
3. For ZenTao, choose **Link projects** (default) or **Link executions/iterations**, then **Sync project/execution list**. Discovery lists all readable entries for that mode, independent of selected item types.
4. Each row shows the name, ID and local project selector; execution names include their parent project. **Not linked** rows are excluded by default. Refresh preserves associations and flags previously linked entries that are no longer readable. Changing mode clears the mapping draft; saved configuration stays active until explicitly saved.
5. **Test connection** uses the current form without saving. Save configuration, then sync tasks. Empty mappings can be saved; they import nothing unless unlinked synchronization is enabled. Polling requires a running host and uses saved settings.

Project mode reads project Bugs/Stories and aggregates Tasks from all project executions, deduplicating within that project. Execution mode reads selected types directly from the execution. New imports filter by assignee and terminal state. The same Story can create separate cards under separate execution mappings. Mapping modes retain independent source identities; old cards are not merged or removed. Existing nonempty local destinations and execution states are preserved. Content uses three-way merge and existing running/terminal protections; deletion exclusions remain scoped to each mapping.

**Sync unlinked projects** / **Sync unlinked executions/iterations** is off by default. When enabled, every scan discovers all readable scopes, including newly created entries and rows without local associations. New cards from those scopes have no local project; linked scopes still use their configured destination. After a scope is associated and saved, the next sync fills empty card destinations without creating duplicates. Nonempty destinations, archived cards and trashed cards are preserved. Saving with no associations is supported in this mode. Turning it off stops future unlinked scans without deleting cards.

Old ZenTao connections without a mapping mode retain credentials and tasks but pause automatic sync and require reassociation. Product IDs are never reinterpreted as project IDs. Refresh, associate and save to resume.

ZenTao and TAPD credentials remain in the host-only plaintext `dsh-taskboard-external.json` under active DSH_HOME; protect this file. Passwords/tokens are excluded from public status and task exports. ZenTao obtains in-memory tokens; old token-only configurations are unsupported. Task and sync metadata persistence is atomic. External sync supports one active connection. ZenTao and TAPD do not support attachments or status write-back; see the Jira guide for its credentials and write-back workflow.

Real-deployment validation on 2026-10-16 read 4 Bugs, 4 linked Stories and 8 Tasks in project mode, with corresponding execution results. Each mode imported 2 Bugs and 2 Tasks for admin; repeat scans created or updated nothing. No Stories were assigned to that account, so assigned Story imports remain covered by mock tests. Only temporary local ledgers were written; tracker business data was not changed.

## Changelog

### 0.11.3

- **Support permanent session deletion on DSH 0.4.1-alpha.2** ([#144](https://github.com/cloader/dsh-taskboard/pull/144)). Release Taskboard-owned Agent handles on the DSH 0.4 batch stop event, including settled but resumable sessions. A stop does not imply deletion. Detach deleted-session navigation and scheduled reuse only after confirmed deletion. Keep cards, comments, execution reports and worktrees without automatically accepting or archiving tasks. Legacy session archival behavior is unchanged.
- **Use pnpm for development** ([#143](https://github.com/cloader/dsh-taskboard/pull/143)). Pin the package manager and lockfile; install each Git worktree independently while sharing the content store. npm distribution and DSH plugin installation are unchanged; end users do not need pnpm.
- **Stabilize scheduler regression tests** ([#145](https://github.com/cloader/dsh-taskboard/pull/145)). Await actual timer-triggered scheduling and durable ledger writes, with a delayed-finalization regression; production scheduling policy is unchanged.
- **After upgrading** to `0.11.3`, restart `dsh web` and refresh the browser. Permanent deletion removes DSH session history; confirm backups first. This update does not migrate pre-existing stale session references or reconcile deletion events missed during an abnormal host exit.

### 0.11.2

- **Restore history for new task sessions on DSH 0.4**. Taskboard starts sessions in the main directory of the workspace’s default environment and still supports the project path on older DSH versions. If no absolute path is available, the run stops before claiming the task or creating a session and reports a workspace error ([#140](https://github.com/cloader/dsh-taskboard/issues/140)).
- **See new workspaces without reloading the page**. Opening the board refreshes the project list. On hosts that support workspace notifications, an open form also picks up new projects. It selects the first project when it arrives and keeps your draft and selection as more projects appear. If the selected project is removed, choose another before submitting.
- **After upgrading** to `0.11.2`, restart `dsh web` and refresh the browser. The fix applies to new sessions only. It leaves existing sessions with a missing working directory (`cwd`) untouched.

### 0.11.1

- **Automatic recovery for scheduled tasks**. If a completed run fails to save its result or the host misses the write acknowledgment, Taskboard continues checking after four fast retries. Retries are staggered and spaced at most five minutes apart. Once the ledger confirms the final result, Taskboard releases the slot without rerunning the task ([#138](https://github.com/cloader/dsh-taskboard/issues/138)).
- **See where dispatch stopped**. Click the queue count in the In Progress column to compare slots occupied on this host with running executions in the ledger. The panel shows pending settlements, the next settlement retry, the current scheduler phase and its duration. Host logs flag capacity limits, skipped reservations, slow dispatch and long waits for the ledger write lock.
- **Less work for large ledgers**. Queue and settings queries read only the data they need. Scheduling makes fewer full ledger copies and avoids redundant writes during dispatch.
- **After upgrading**, restart `dsh web` and refresh the browser. Automatic retries run within the current plugin instance. If a host call never returns, check the scheduler phase and host logs.

### 0.11.0

- **Team boards**. Leaders can publish tasks to individual members or a shared space. Members map projects to local workspaces, claim tasks and run them. Reports, comments and checklist progress sync back to the Leader for acceptance or revision. Thanks to [@Fnckerpoi](https://github.com/Fnckerpoi) for contributing Server/Client collaboration in [PR #136](https://github.com/cloader/dsh-taskboard/pull/136).
- **One-click team creation**. Leaders can confirm the suggested LAN adapter, create a team and copy an invitation. Taskboard generates and reuses a self-signed certificate and selects an available port from 8443 through 8453. Advanced settings still support a fixed port and custom PEM files.
- **Join by invitation**. Paste the full invitation to preview the team name, HTTPS address and SHA-256 fingerprint. Click Apply to join. The client sends the application only if the certificate fingerprint matches. Both parties compare the pairing code before the Leader approves the request.
- **After upgrading**, restart `dsh web` and refresh the browser so the host loads the new team API.
- **Safe continuation**: refuse reuse if a worktree is missing, detached, on the wrong branch or repository, or cannot be verified across the mirror. Never reset the branch or fall back to the original workspace.
- **Startup rollback protection**: a failed or canceled startup cleans only newly created worktrees; reused commits and uncommitted changes survive. Failed review wakes retain review status and pending comments.
- **Testing**. All 936 tests, type checking and the build passed on Windows with Node.js 24.24.0. HTTPS loopback tests covered invitations and approvals. Earlier Worktree fixes passed end-to-end tests with Git. A DSH 0.3.0-rc.4 Linux host with a deterministic local model verified both data-loss fixes.

### 0.10.9

- **Workspace discovery** ([#133](https://github.com/cloader/dsh-taskboard/issues/133)) runs independently of ledger startup. Each workspace has a 3-second probe budget. If a check fails or times out, the form warns about incomplete results and keeps confirmed Git information. Refresh after one minute to retry. Host logs include timings and failure stages. Enumeration has an 8-second budget and returns HTTP 504 with `workspace_timeout` if exceeded.

### 0.10.8

- **Lightweight board state**: `/state?view=board` returns compact cards; descriptions, prompts, comments and full execution histories load on demand. The full-state API, JSON/CSV export and durable format are unchanged ([#131](https://github.com/cloader/dsh-taskboard/issues/131)).
- **Large-ledger performance**: on a real DSH 0.3.0-rc.3 host with 496 synthetic tasks, medium/heavy payloads fell from 5.17 MB / 42.20 MB to about 0.20 MB (96.1% / 99.5% smaller). Both loaded at an artificially throttled 3 Mbps with the existing 10-second timeout.
- **Detail refresh**: retry on failures, refresh on SSE changes and ignore late responses after switching cards; retain dependencies, archived acceptance counts and session navigation.

### 0.10.7

- Enable **Apply the periodic completion policy to manual runs** under **Scheduled execution** in board settings. After a successful manual run, the card returns to todo or stays in review with a new todo card for the next run. The option is off by default ([#128](https://github.com/cloader/dsh-taskboard/pull/128)). Thanks to [@qiyeren](https://github.com/qiyeren) for the contribution.
- With this option enabled, a successful catch-up covers queued runs and all windows due by completion. Scheduling resumes at the next cron time without an immediate duplicate run. Failed or stopped runs leave queued work intact.
- If a task is canceled, accepted, archived, returned to todo or reassigned during a run, the original session preserves the new state and owner when it finishes successfully. Agent handoff instructions reflect the trigger and board setting.

### 0.10.6

- Archiving a DSH session also archives linked tasks in review, done or canceled. Tasks in review count as accepted. Restoring the session leaves those tasks archived ([#125](https://github.com/cloader/dsh-taskboard/pull/125)). Thanks to [@cxymrzero](https://github.com/cxymrzero) for the contribution.
- Tasks linked to Jira stay in review if acceptance writeback fails or cannot be confirmed. External session sync leaves archived tasks unchanged.

### 0.10.5

Jira agent tools are disabled by default. Select Jira and enable **Enable Jira Agent tools (query and manage Jira)** to control their availability for subsequent agent steps; task synchronization is unaffected.

- **Jira integration**: connect Jira Cloud or Server/Data Center, import issues assigned to the current account, create issues for board cards with backend mappings, and report human acceptance to Jira. Agents can read, comment and transition issues through `jira_*` tools. Credentials use the DSH credential store ([#116](https://github.com/cloader/dsh-taskboard/pull/116)). Thanks to [@zhjdotxmsme](https://github.com/zhjdotxmsme) for the contribution.
- **Sync and acceptance protection**: fix issue descriptions, pagination and attachment uploads and avoid duplicate cards for the same Jira issue. Unconfirmed acceptance requires a Jira check; status pulls never bypass human acceptance ([#117](https://github.com/cloader/dsh-taskboard/pull/117)). Thanks to [@cloader](https://github.com/cloader) for the contribution.

- **Jira external sync**: configure the Jira site and authentication directly in external sync ([#118](https://github.com/cloader/dsh-taskboard/pull/118)). Thanks to [@zhjdotxmsme](https://github.com/zhjdotxmsme) for the contribution. Import, tools and acceptance share the connection, and resaving the sync account does not duplicate existing tasks.

### 0.10.4

- **External ledger hot reload**: changes written by another process through `TaskStore` are picked up by the live board, agent tools and scheduler without restarting DSH. The last valid snapshot remains available during read errors, with retries after lock contention or temporary read failures ([#114](https://github.com/cloader/dsh-taskboard/pull/114)). Thanks to [@monkey-sking](https://github.com/monkey-sking) for the contribution.

### 0.10.3

- **Fix an empty workspace list after board startup**. A failed startup fetch no longer leaves the workspace list empty forever: cards stop falling back to hex-id names and the create-task workspace dropdown stays populated. Every SSE connect/reconnect triggers a full reconciliation refetch, and an empty list self-heals with bounded retries (1.5s × 20). [#111](https://github.com/cloader/dsh-taskboard/issues/111)

### 0.10.2

- **Archived session recovery**. Choose **Restore and open** when opening an archived session from a task card or task details to return to the original conversation. [#108](https://github.com/cloader/dsh-taskboard/issues/108)
- **Scrollable template menu**. The **New Task** template list scrolls within the available space. **Blank task** and **Manage templates** stay at the top and bottom of the menu. [#108](https://github.com/cloader/dsh-taskboard/issues/108)

### 0.10.1

- **Task dependency switch**: add a board-wide switch, off by default. Disabling it hides prerequisites and dependency indicators and skips dependency checks for claims, execution and deletion. Existing links are retained; re-enabling restores checks, and unavailable links can be removed in the editor ([#100](https://github.com/cloader/dsh-taskboard/issues/100)).
- Update DSH compatibility.

### 0.10.0

- **Task dependencies and claim gates**: select prerequisites in the same project. They are satisfied when all reach review or done. Create and edit dependencies in the board, see their status on cards and in details, or manage them with the agent tools' `blockedBy` parameter ([#100](https://github.com/cloader/dsh-taskboard/issues/100)).
- **Configurable gate scope**: independently control agent claims, manual starts, scheduled starts and review follow-ups in board settings; all are enabled by default. A returned prerequisite blocks new gated starts without stopping work already in progress. External sessions cannot be blocked, but show dependency status.
- **Dependency protection and scheduling**: reject missing, duplicate, self, cross-project and cyclic dependencies, and protect referenced tasks from deletion. A scheduled run skipped because prerequisites are unmet records the reason; one-shot tasks must be rescheduled, while periodic tasks keep later runs. Existing tasks need no migration.
- **Runtime and development dependencies**: update DSH development dependencies to `0.2.2-rc.3` and Cordis to `4.1.0`. The plugin requires DSH ≥ `0.2.2-rc.3` and Node.js ≥ `24.9.0`; Node.js ≥ `24.12.0` is recommended for local development and source builds. CI uses Node 24 and 26.

### 0.9.10

- **Periodic task isolation**: fix periodic tasks configured to create a successor card falling back to the main checkout from cycle two because they inherited an occupied branch. Successors use independent branches; legacy cards fall back to an available branch and persist its actual name for evidence, continuation and merging, including multi-repo mirrors ([#94](https://github.com/cloader/dsh-taskboard/issues/94)).
- **One-shot task editing**: return consumed one-shot tasks to claim mode after settlement, a missed trigger window or queue removal, and allow editing legacy consumed cards. Preserve unconsumed due triggers and queued or dispatching windows during ordinary edits without cancelling or rearming them. Explicit rescheduling still requires a future time, and spent schedule badges are hidden ([#95](https://github.com/cloader/dsh-taskboard/issues/95)).

Thanks to [@timacek](https://github.com/timacek) for the reports and reproduction analysis.

### 0.9.9

- **Task details on narrow panels**: fix action buttons squeezing task titles into one character per line on phones and narrow desktop panels. Reserve readable title space, move actions below the title when needed, and wrap buttons within the panel. Handles intermediate widths and longer Russian labels while preserving the wide desktop layout ([#91](https://github.com/cloader/dsh-taskboard/issues/91), [#92](https://github.com/cloader/dsh-taskboard/pull/92)). Thanks to [@reysonk](https://github.com/reysonk) for the report and investigation; implemented by [@cloader](https://github.com/cloader).

### 0.9.8

- **Complete exports**: JSON backups and CSV exports always fetch the full ledger, including completed tasks when the Done column is collapsed. Fetch failures show an error instead of producing an incomplete file ([#89](https://github.com/cloader/dsh-taskboard/pull/89)).
- **Stop external sessions**: stopping an automatically captured external session now cancels its live Agent and waits for it to stop before marking the execution cancelled. Failed stop attempts are retried, avoiding cards that appear cancelled while their sessions keep running ([#89](https://github.com/cloader/dsh-taskboard/pull/89)).
- **Comment execution protection**: track comment-triggered execution immediately and retry failed delivery-metadata writes during settlement, keeping the execution tracked and preventing the same queued comments from being delivered again ([#89](https://github.com/cloader/dsh-taskboard/pull/89), contributed by [@cloader](https://github.com/cloader)).
- **Claim protection**: prevent other sessions from deleting a claimed task in progress, keeping ongoing work intact ([#85](https://github.com/cloader/dsh-taskboard/issues/85), [#86](https://github.com/cloader/dsh-taskboard/pull/86)).
- **Data protection**: report ledger load failures, retain the original file and images, and prevent an empty ledger from overwriting existing data ([#84](https://github.com/cloader/dsh-taskboard/issues/84), [#87](https://github.com/cloader/dsh-taskboard/pull/87)).
- **Board panel**: use DSH's official panel switching and remove the older mounting method. Requires DSH 0.1.7 or newer ([#82](https://github.com/cloader/dsh-taskboard/pull/82)).
- **Import preview**: keep the preview and imported content consistent when switching files quickly ([#72](https://github.com/cloader/dsh-taskboard/issues/72), [#75](https://github.com/cloader/dsh-taskboard/pull/75)). Thanks to [@timacek](https://github.com/timacek) for the contribution.
- **More reliable execution**: fix storage errors that could close DSH, and retry saving execution results after a write failure ([#74](https://github.com/cloader/dsh-taskboard/issues/74), [#80](https://github.com/cloader/dsh-taskboard/pull/80)).
- **Work directory protection**: stop deletion when changes cannot be checked, preserving uncommitted files ([#73](https://github.com/cloader/dsh-taskboard/issues/73), [#81](https://github.com/cloader/dsh-taskboard/pull/81)).
- **Installation guide**: use npm and remove the non-working GitHub installation instructions ([#76](https://github.com/cloader/dsh-taskboard/issues/76), [#79](https://github.com/cloader/dsh-taskboard/pull/79)).
- **Development**: fix test compatibility on Node 26 ([#71](https://github.com/cloader/dsh-taskboard/issues/71), [#78](https://github.com/cloader/dsh-taskboard/pull/78)).

### 0.9.7

- **Board language preference**: general settings offer Follow DSH (default), Chinese, English and Russian. Changes apply immediately and persist in the current browser; explicit choices remain independent of DSH, and returning to Follow DSH adopts its latest language.
- **Settings layout**: interface language and the default project each use a horizontal label-and-selector row with help text below. Horizontal separators distinguish settings sections, and changing language preserves unsaved drafts for the other settings.
- **Russian UI (ru) ([#67](https://github.com/cloader/dsh-taskboard/pull/67), thanks [@reysonk](https://github.com/reysonk))**: add `src/client/i18n/ru.ts` (664 keys, identical key set to zh/en); widen `LocaleId` to `'zh' | 'en' | 'ru'`, and accept `ru` in the dictionary plus the `<html lang>` / `navigator` fallback detection. Built-in template bodies keep using the English content (not translated by this PR).
- **Task ID in the detail header ([#68](https://github.com/cloader/dsh-taskboard/pull/68), thanks [@reysonk](https://github.com/reysonk))**: the detail panel now shows the task ID after the "Updated … · last change by …" line, in a monospace chip that copies on click and briefly acknowledges with "Copied" or "Copy failed". The UI never rendered the ID before, so a card could not be pointed at from a conversation, a log or a bug report.
- **Collapsible Backlog and To Do columns ([#65](https://github.com/cloader/dsh-taskboard/pull/65), thanks [@jw5555555555](https://github.com/jw5555555555); integration fixes [#69](https://github.com/cloader/dsh-taskboard/pull/69))**: collapse either column into a compact rail with task counts and drag-and-drop transitions. Column state persists independently of project-group collapse state, with Chinese, English and Russian labels.
- **Softer review notice ([#66](https://github.com/cloader/dsh-taskboard/issues/66), [3054eba](https://github.com/cloader/dsh-taskboard/commit/3054eba6741a635966a0f5d593da8138bffc19ac))**: change the missing verification/acceptance-record notice on cards awaiting review from red to light blue (`#78a9d6`), preserving the text while reducing visual distraction.
- **Regression coverage**: trilingual key parity, non-empty values, enum maps, locale detection and placeholder substitution, template fallback and client translation-key scanning; task ID rendering and clipboard feedback; persisted language preferences, switching between DSH and explicit choices, unavailable storage and retained settings drafts; combined column/project-group collapse and reload.

### 0.9.6

- **Claim from linked workspace roots ([#62](https://github.com/cloader/dsh-taskboard/pull/62), thanks [@reysonk](https://github.com/reysonk))**: add the board-wide `allowClaimFromLinkedRoots` setting, off by default. When enabled, sessions may claim tasks in attached workspace roots without changing task ownership. Requires the multi-root workspace plugin; missing or throwing services fall back to primary-root claiming.
- **Protocol and scope guidance**: align the agent protocol and bilingual settings hints. Cross-root work must use the task project directory and respect existing file permissions. Creation rules remain unchanged: registered project IDs and resolvable project directories are accepted.
- **Regression coverage**: cover linked-root claims, default rejection, unavailable services, error hints, cross-project creation and protocol constraints; all 583 tests across 44 files pass.

### 0.9.5

- **Project paths and correction hints (#58 / #59)**: `taskboard_list` and `taskboard_create` accept the absolute path of a registered project root as `workspaceId`, while created tasks still store the project ID. Unknown projects continue to fail with `not_found`; error details provide a reusable ID for the calling session project, or list up to 8 project IDs when the session cannot be associated. Thanks to [@Ausli](https://github.com/Ausli).

### 0.9.4

- **Comment wake (#51)**: in-review cards gain a "Send & let the agent handle" button — clicking merges the comment with every pending user comment into ONE user message and wakes the task's conversation (the card returns to in progress); a live session receives it immediately, otherwise the run continues the card's conversation or starts fresh with the reason recorded. Worktree-isolated tasks always resume the mirror so reviewed work survives. Delivered comments are marked with a session jump; agent/system comments never trigger delivery, and only in-review cards can be woken (enforced at both gates).
- **Comment attribution and readability**: system comments carry their session and are excluded from the delivery backlog, so legacy system comments are no longer mislabeled as pending user feedback; agent labels jump to their session, and the executions timeline is collapsed by default.

### 0.9.3

- **Ledger crash recovery (#53)**: locks orphaned by a host crash are recovered immediately via pid liveness checks; live or indeterminate owners are never reaped by age. Clean startup no longer takes the write lock, and reconciliation failures degrade to a warning instead of a fatal load failure — fixing the crash loop where a restart would fail again.
- **Human action waiting (based on #54, thanks [@monkey-sking](https://github.com/monkey-sking))**: explicit waits, explicit clears and automatic recognition are fully persisted through the shared protocol and independent of generic blocking. Amber badges and a "waiting for me" filter highlight cards waiting on humans; heuristic reasons are localized and never stored as credentials.
- **Delivery review (based on #54)**: the latest execution report and checklist are foregrounded on cards and in task details, with labeled report history, neutral verification markers and one-click path copying.
- **Default project (#56)**: board settings gain a default project; new tasks start from it when no board filter is set, and dangling references are skipped on read.
- **Quality**: CI adds independent typechecking and regression coverage for lock recovery, waiting state, filters, report history and the default project; builds run automatically before publish.

### 0.9.2

- **List filter validation (#52, thanks [@Ausli](https://github.com/Ausli))**: `taskboard_list` filter errors now surface as `not_found` / `invalid_input` instead of silently matching nothing.

### 0.9.1

- Map ZenTao projects or executions/iterations, independently select Bugs/Stories/Tasks, and associate local projects row by row.
- Optionally sync unlinked/new scopes into projectless cards. Legacy product configurations retain credentials/tasks and require reassociation.
- Test the current form, save empty mappings, and improve settings layout and copy.
- Fix card session navigation and reruns for unheld in-progress cards without a running execution (#50).

### 0.9.0

- Add ZenTao/TAPD external sync and a shared provider contract; ZenTao is verified against a real deployment. Add settings navigation, login-assignee reuse, conflict handling, durable sync status and request throttling.
- Fall back to a new conversation when a scheduled bound session cannot be reused (#49).

> 📜 For the complete history of earlier versions, see [changelog.md](changelog.md).
