# 更新日志 / Changelog

### 0.11.3 — 2027-01-02

- **兼容 DSH 0.4.1-alpha.2 永久删除会话**（[#144](https://github.com/cloader/dsh-taskboard/pull/144)）。DSH 0.4 的批量停止事件会释放看板拥有的 Agent（包括已结算、仍可续聊的会话）；停止不等于删除，仅在收到永久删除确认后解除已删除会话的卡片导航与定时复用关联。保留任务、评论、执行报告及 Worktree，不自动验收或归档；旧版会话归档行为不变。
- **开发工具链改用 pnpm**（[#143](https://github.com/cloader/dsh-taskboard/pull/143)）。固定版本与锁文件，Git Worktree 独立安装并共享内容仓库。npm 插件发布和 DSH 安装方式不变，用户无需安装 pnpm。
- **提高调度回归测试稳定性**（[#145](https://github.com/cloader/dsh-taskboard/pull/145)）。等待计时器触发的实际调度和台账写入完成，增加延迟结算回归；不改变生产调度策略。
- **升级提示**。更新至 `0.11.3` 后重启 `dsh web` 并刷新浏览器。永久删除会清除 DSH 的会话历史，请先确认备份；本次不迁移旧的失效会话引用，也不补偿宿主异常退出时未收到的删除事件。
- **验证范围**。Linux GitHub CI（Node.js 24/26）各通过 975 项测试、类型检查、构建及真实 Git E2E；使用本地确定性模型实测真实 DSH Web 宿主：0.4.1-alpha.2 普通/Worktree、冷启动历史、空闲及运行中的永久删除、重启后永久删除、定时复用；0.4.0-rc.2 普通/Worktree、冷启动历史及已结算会话归档。rc.2 的永久删除及运行中归档、0.3.x/更早版本和 Windows Desktop 尚未用本次补丁实测。

**English**

- **Support permanent session deletion on DSH 0.4.1-alpha.2** ([#144](https://github.com/cloader/dsh-taskboard/pull/144)). Release Taskboard-owned Agent handles on the DSH 0.4 batch stop event, including settled but resumable sessions. A stop does not imply deletion. Detach deleted-session navigation and scheduled reuse only after confirmed deletion. Keep cards, comments, execution reports and worktrees without automatically accepting or archiving tasks. Legacy session archival behavior is unchanged.
- **Use pnpm for development** ([#143](https://github.com/cloader/dsh-taskboard/pull/143)). Pin the package manager and lockfile; install each Git worktree independently while sharing the content store. npm distribution and DSH plugin installation are unchanged; end users do not need pnpm.
- **Stabilize scheduler regression tests** ([#145](https://github.com/cloader/dsh-taskboard/pull/145)). Await actual timer-triggered scheduling and durable ledger writes, with a delayed-finalization regression; production scheduling policy is unchanged.
- **After upgrading** to `0.11.3`, restart `dsh web` and refresh the browser. Permanent deletion removes DSH session history; confirm backups first. This update does not migrate pre-existing stale session references or reconcile deletion events missed during an abnormal host exit.
- **Verification**. Linux GitHub CI on Node.js 24 and 26 passed all 975 tests, type checking, builds and real Git E2E. Real DSH Web hosts with a deterministic local model covered: 0.4.1-alpha.2 ordinary/worktree tasks, cold-start history, idle and active permanent deletion, deletion after restart and scheduled reuse; 0.4.0-rc.2 ordinary/worktree tasks, cold-start history and archival of settled sessions. Permanent deletion and active-session archival on rc.2, 0.3.x/older releases and Windows Desktop were not re-tested with this patch.

### 0.11.2 — 2026-12-30

- **修复 DSH 0.4 新建执行会话的历史加载失败**。看板使用工作区默认环境的主目录创建会话，兼容旧版 DSH 的项目路径。无法取得绝对路径时，任务会在认领和创建会话前停止，并提示检查工作区（[#140](https://github.com/cloader/dsh-taskboard/issues/140)）。
- **新增工作区后无需刷新页面**。打开看板时会重新读取项目列表。在支持工作区通知的 DSH 上，已打开的表单也会同步新增项目。首个项目到达时自动选中，后续新增项目保留草稿和原选择。已选项目被移除时，需要重新选择才能提交。
- **升级提示**。更新至 `0.11.2` 后重启 `dsh web` 并刷新浏览器。本次修复只影响新建会话，不会迁移或改写缺少工作目录（`cwd`）的历史会话。
- **验证范围**。Windows 11、Node.js 24.24.0 下通过类型检查、构建和 964 项测试。在本机 DSH Web 0.4.0-rc.2 上使用模拟模型回复，验证了双击卡片查看历史、重启后重新打开同一会话，以及两个页面间的项目同步。旧版 DSH 接口通过模拟测试覆盖。

**English**

- **Restore history for new task sessions on DSH 0.4**. Taskboard starts sessions in the main directory of the workspace’s default environment and still supports the project path on older DSH versions. If no absolute path is available, the run stops before claiming the task or creating a session and reports a workspace error ([#140](https://github.com/cloader/dsh-taskboard/issues/140)).
- **See new workspaces without reloading the page**. Opening the board refreshes the project list. On hosts that support workspace notifications, an open form also picks up new projects. It selects the first project when it arrives and keeps your draft and selection as more projects appear. If the selected project is removed, choose another before submitting.
- **After upgrading** to `0.11.2`, restart `dsh web` and refresh the browser. The fix applies to new sessions only. It leaves existing sessions with a missing working directory (`cwd`) untouched.
- **Verification**. Type checking, the build and 964 tests passed on Windows 11 with Node.js 24.24.0. With simulated model responses on a local DSH Web 0.4.0-rc.2 host, we verified opening history by double-clicking a card, reopening the same session after a restart, and syncing projects across two tabs. Tests used simulated interfaces for older DSH versions.

### 0.11.1 — 2026-12-29

- **定时队列自动恢复**。任务结束后，如果执行结果写入失败或宿主未收到写入确认，四次快速重试后会继续错峰复核，间隔最长 5 分钟。确认台账已记录最终结果后释放并发名额，不重复执行任务（[#138](https://github.com/cloader/dsh-taskboard/issues/138)）。
- **查看派发停在哪一步**。点击「进行中」列的排队数量，可对照本实例占用和台账运行数，查看等待结算数、下次结算重试时间、当前调度阶段和耗时。宿主会记录并发已满、跳过派发预留、调度缓慢及长时间等待台账写锁等情况。
- **减少大台账的调度开销**。查询队列和读取调度配置时只取所需数据，减少完整台账复制和派发时的重复写入。
- **升级提示**。更新插件后请重启 `dsh web` 并刷新浏览器。自动重试仅在当前插件实例内生效。如果宿主调用一直没有返回，请结合调度阶段和宿主日志排查。
- **验证范围**。Windows、Node.js 24.24.0 下通过类型检查、构建和 953 项测试。使用模拟 Agent、真实文件台账和加速计时器，在并发上限 40 的故障注入实验中，29 个被占用的名额自动释放，35 个排队任务全部派发，75 个任务各执行一次。原报告环境仍待复测。

**English**

- **Automatic recovery for scheduled tasks**. If a completed run fails to save its result or the host misses the write acknowledgment, Taskboard continues checking after four fast retries. Retries are staggered and spaced at most five minutes apart. Once the ledger confirms the final result, Taskboard releases the slot without rerunning the task ([#138](https://github.com/cloader/dsh-taskboard/issues/138)).
- **See where dispatch stopped**. Click the queue count in the In Progress column to compare slots occupied on this host with running executions in the ledger. The panel shows pending settlements, the next settlement retry, the current scheduler phase and its duration. Host logs flag capacity limits, skipped reservations, slow dispatch and long waits for the ledger write lock.
- **Less work for large ledgers**. Queue and settings queries read only the data they need. Scheduling makes fewer full ledger copies and avoids redundant writes during dispatch.
- **After upgrading**, restart `dsh web` and refresh the browser. Automatic retries run within the current plugin instance. If a host call never returns, check the scheduler phase and host logs.
- **Verification**. Type checking, the build and 953 tests passed on Windows with Node.js 24.24.0. A fault injection test with simulated agents, a file-backed ledger, accelerated timers and a concurrency limit of 40 recovered 29 slots and dispatched all 35 queued tasks. Each of the 75 tasks ran once. Verification in the reported environment is still pending.

### 0.11.0 — 2026-12-27

- **团队协作看板**。Leader 可向成员专属区或全局共享区发布任务。成员绑定本地项目后认领并执行，执行报告、评论和清单进度会同步给 Leader，由 Leader 验收或退回。感谢 [@Fnckerpoi](https://github.com/Fnckerpoi) 在 [PR #136](https://github.com/cloader/dsh-taskboard/pull/136) 中贡献 Server/Client 团队协作功能。
- **一键创建团队**。Leader 确认预选的局域网网卡后即可建队并复制邀请。插件自动生成并复用自签名证书，从 8443 到 8453 选择可用端口。高级设置保留固定端口和自定义 PEM 证书选项。
- **粘贴邀请加入**。成员粘贴完整邀请后即可预览团队名称、服务地址和 SHA-256 指纹。点击「一键申请加入」后，客户端核对证书指纹，匹配后才发送申请。双方核对配对码后，由 Leader 批准加入。
- **升级提示**。更新插件后请重启 `dsh web` 并刷新浏览器，让后台加载新的团队接口。

- **Worktree 续跑安全**：任一原工作区缺失、游离 HEAD、分支或仓库不匹配时拒绝续跑，不重建、不重置、不降级；多仓库镜像必须完整验证。启动失败或取消仅回收本轮新建的工作区，保留复用的提交和未提交修改；待验收留言唤醒失败仍保留待验收状态及未投递留言。

- **回归验证**。Windows 上使用 Node.js 24.24.0 通过 936 项测试、类型检查和构建。本机 HTTPS 回环测试覆盖指纹不匹配拦截、重复申请去重、配对码核对和审批。此前的 Worktree 修复已通过真实 Git 端到端测试，并在 DSH 0.3.0-rc.4 Linux 宿主上使用本地确定性模型验证了两条数据丢失路径的修复、带未提交修改的工作区续跑和留言重试。

**English**

- **Team boards**. Leaders can publish tasks to individual members or a shared space. Members map projects to local workspaces, claim tasks and run them. Reports, comments and checklist progress sync back to the Leader for acceptance or revision. Thanks to [@Fnckerpoi](https://github.com/Fnckerpoi) for contributing Server/Client collaboration in [PR #136](https://github.com/cloader/dsh-taskboard/pull/136).
- **One-click team creation**. Leaders can confirm the suggested LAN adapter, create a team and copy an invitation. Taskboard generates and reuses a self-signed certificate and selects an available port from 8443 through 8453. Advanced settings still support a fixed port and custom PEM files.
- **Join by invitation**. Paste the full invitation to preview the team name, HTTPS address and SHA-256 fingerprint. Click Apply to join. The client sends the application only if the certificate fingerprint matches. Both parties compare the pairing code before the Leader approves the request.
- **After upgrading**, restart `dsh web` and refresh the browser so the host loads the new team API.

- **Safe Worktree reuse**: refuse continuation when an original checkout is missing, detached, on another branch/repository or cannot be verified across the mirror. Never recreate, reset, or fall back to the original workspace. Failed/cancelled startup cleans only newly created checkouts; reused commits and local changes survive. Failed review comment wakes keep review status and pending comments.

- **Regression coverage**. All 936 tests, type checking and the build passed on Windows with Node.js 24.24.0. HTTPS loopback tests covered fingerprint mismatches, duplicate applications, pairing codes and approval. Earlier Worktree fixes passed end-to-end tests with Git. A DSH 0.3.0-rc.4 Linux host with a deterministic local model verified both data-loss fixes, continuation with uncommitted changes and comment retries.

### 0.10.9

- **工作区枚举**（[#133](https://github.com/cloader/dsh-taskboard/issues/133)）：按工作区限制探测时间，共享并发请求，保留已确认的 Git 信息。超时或失败会显示提示，迟到的扫描结果不会覆盖新缓存。

**English**

- **Workspace discovery** ([#133](https://github.com/cloader/dsh-taskboard/issues/133)) limits probe time per workspace, shares concurrent checks and preserves confirmed Git information. The form flags partial results. Late scans cannot overwrite newer cache entries.

### 0.10.8 — 2026-12-23

- **看板状态轻量化**：看板通过 `/state?view=board` 加载轻量卡片，打开详情时才获取正文、提示词、留言、完整执行记录及验收证据。保留卡片统计、依赖、会话跳转、归档验收标记与完整 JSON/CSV 导出。原有 `/state` 全量接口和持久化格式不变（[#131](https://github.com/cloader/dsh-taskboard/issues/131)）。
- **大台账加载与详情刷新**：采用 496 条合成任务，在 DSH 0.3.0-rc.3 真实宿主上，中等与重载响应体从 5.17 MB / 42.20 MB 降至约 0.20 MB（分别减少 96.1% / 99.5%）。3 Mbps 限速下均能加载看板；详情支持失败重试和 SSE 刷新，避免切换卡片后迟到的请求覆盖当前详情。10 秒超时与完整导出不变。

**English**

- **Lightweight board state**: the board loads compact cards using `/state?view=board` and fetches full task details on demand. Counts, dependencies, session navigation, archived acceptance, and complete JSON/CSV export remain intact. The original full-state API and durable format are unchanged ([#131](https://github.com/cloader/dsh-taskboard/issues/131)).
- **Large-ledger loading and detail refresh**: in real-host tests with DSH 0.3.0-rc.3 and 496 synthetic tasks, medium/heavy responses fell from 5.17 MB / 42.20 MB to about 0.20 MB (96.1% / 99.5% smaller). Both loaded at a throttled 3 Mbps. Details support retry and SSE refresh, with late responses ignored on card switches. The 10-second timeout and complete exports are unchanged.

### 0.10.7 — 2026-12-22

- **手动补跑周期任务**。在「看板设置 → 定时调度」中开启「手动执行周期任务后沿用完成策略」，手动执行成功后，原卡会按设置移回待办，或留在待验收并新建一张待办卡承接后续调度。该选项默认关闭，保留原有的手动验收流程（[#128](https://github.com/cloader/dsh-taskboard/pull/128)）。感谢 [@qiyeren](https://github.com/qiyeren) 的贡献。
- **避免重复执行**。开启上述设置后，成功的手动补跑会覆盖已排队和截至本轮结束时已到期的轮次，从下一个定时时间继续。补跑失败或被停止时，保留排队中的轮次。
- **保留人工操作**。执行期间取消、验收、归档、退回待办或由其他会话重新认领的任务，原会话成功结束时会保留最新状态和归属。Agent 的交接提示也会根据触发方式和看板设置说明下一步操作。

**English**

- **Manual catch-up runs for periodic tasks**. Enable **Apply the periodic completion policy to manual runs** under **Scheduled execution** in board settings. After a successful manual run, the host either returns the card to todo or keeps it in review and schedules a new todo card. The option is off by default, preserving the existing review workflow ([#128](https://github.com/cloader/dsh-taskboard/pull/128)). Thanks to [@qiyeren](https://github.com/qiyeren) for the contribution.
- **Prevent duplicate runs**. With the option enabled, a successful manual run covers queued runs and all windows due by the time it finishes. Scheduling resumes at the next cron time. Failed or stopped runs leave queued work intact.
- **Respect task changes**. If a task is canceled, accepted, archived, returned to todo or claimed by another session during a run, the original session preserves its new state and owner when it finishes successfully. Agent handoff instructions now reflect the trigger and board setting.

### 0.10.6 — 2026-12-18

- **归档会话时同步归档任务**：在 DSH 中归档会话或批量归档工作区会话时，当前关联该会话且处于待验收、已完成或已取消的任务自动归档。待验收任务视为验收通过，已取消任务不计为验收；已验收的归档任务满足依赖并计入完成统计。待规划、待办和进行中任务保持原状态，恢复会话不会恢复任务（[#125](https://github.com/cloader/dsh-taskboard/pull/125)）。感谢 [@cxymrzero](https://github.com/cxymrzero) 的贡献。
- **Jira 验收保护**：归档待验收的 Jira 关联任务时先写回 Jira；写回失败或结果未确认时保留待验收并提示人工核对。Agent 和直接 HTTP 调用仍不能通过归档绕过人工验收。
- **归档任务同步保护**：外部会话状态同步不再改动已归档任务。

**English**

- **Archive tasks with their sessions**: archiving a DSH session, including workspace bulk archiving, automatically archives tasks currently linked to that session when they are in review, done or canceled. In-review tasks are treated as accepted; canceled tasks are not. Accepted archived tasks satisfy dependencies and count toward completion statistics. Backlog, todo and in-progress tasks stay in place, and restoring a session does not restore its tasks ([#125](https://github.com/cloader/dsh-taskboard/pull/125)). Thanks to [@cxymrzero](https://github.com/cxymrzero) for the contribution.
- **Jira acceptance protection**: Jira writeback happens before an in-review linked task is archived; if writeback fails or its result is uncertain, the task stays in review for manual reconciliation. Agents and direct HTTP calls cannot bypass human acceptance by archiving.
- **Archived task sync protection**: external session status synchronization no longer changes archived tasks.

### 0.10.5 — 2026-12-10

- **Jira 集成**：连接 Jira Cloud 或 Server/Data Center，将分配给当前账号的 issue 导入看板，按后端项目映射为新卡片创建 issue 和上传附件，并在人工验收时写回；Agent 可通过 `jira_*` 工具查询、评论和转换状态。凭据复用 DSH 凭据仓库；验收结果未确认时保留卡片并提示先核对 Jira（[#116](https://github.com/cloader/dsh-taskboard/pull/116)）。感谢 [@zhjdotxmsme](https://github.com/zhjdotxmsme) 的贡献。
- **Jira 同步与验收保护**：修复工单正文、分页和附件上传；已有看板工单再次同步时复用原卡片。验收写回期间保护卡片并发修改，结果未确认时可核对 Jira 后恢复；Jira 状态拉取不会绕过人工验收（[#117](https://github.com/cloader/dsh-taskboard/pull/117)）。感谢 [@cloader](https://github.com/cloader) 的贡献。

- **Jira 外部同步**：可在外部任务同步中直接配置 Jira 站点和认证（[#118](https://github.com/cloader/dsh-taskboard/pull/118)）。感谢 [@zhjdotxmsme](https://github.com/zhjdotxmsme) 的贡献。导入、工具和验收共用连接；重新保存账号不会重复导入已有任务。

- **Jira 工具集开关**：默认不向 agent 注入 Jira 工具；在 Jira 外部同步配置中勾选后立即启用，关闭不影响任务同步。

**English**

- **Jira integration**: connect Jira Cloud or Server/Data Center, import issues assigned to the current account, create issues and upload attachments for workspaces with backend mappings, and report human acceptance to Jira. Agents can use `jira_*` tools to read, comment and transition issues. Credentials use the DSH credential store; unconfirmed acceptance is retained for manual reconciliation ([#116](https://github.com/cloader/dsh-taskboard/pull/116)). Thanks to [@zhjdotxmsme](https://github.com/zhjdotxmsme) for the contribution.
- **Jira sync and acceptance protection**: fix issue descriptions, pagination and attachment uploads, and reuse the existing card when a board-created issue is synced back. Protect the card against concurrent edits during acceptance; unconfirmed results can be reconciled after checking Jira, and status pulls never bypass human acceptance ([#117](https://github.com/cloader/dsh-taskboard/pull/117)). Thanks to [@cloader](https://github.com/cloader) for the contribution.

- **Jira external sync**: configure the Jira site and authentication directly in external sync ([#118](https://github.com/cloader/dsh-taskboard/pull/118)). Thanks to [@zhjdotxmsme](https://github.com/zhjdotxmsme) for the contribution. Import, tools and acceptance share the connection, and resaving the account does not duplicate existing tasks.

- **Jira tool switch**: Jira tools are not injected by default. Enable them in Jira external sync settings; disabling them does not affect task synchronization.

### 0.10.4 — 2026-12-08

- **外部台账热更新**：其他进程通过 `TaskStore` 写入任务后，运行中的看板、Agent 工具和调度器可自动读取变更，无需重启 DSH；看板通过 SSE 更新，定时任务可由调度器发现。处理启动读取与文件替换并发、写入前重载通知、锁竞争和临时读取错误，保留最近一次有效快照，并在异常后重试（[#114](https://github.com/cloader/dsh-taskboard/pull/114)）。感谢 [@monkey-sking](https://github.com/monkey-sking) 的贡献。

**English**

- **External ledger hot reload**: tasks written by another process through `TaskStore` are picked up by the live board, agent tools and scheduler without restarting DSH. The board refreshes over SSE, and the scheduler discovers scheduled tasks. Startup read races, notifications during write-side reloads, lock contention and temporary read errors are handled while retaining the last valid snapshot and retrying after failures ([#114](https://github.com/cloader/dsh-taskboard/pull/114)). Thanks to [@monkey-sking](https://github.com/monkey-sking) for the contribution.

### 0.10.3 — 2026-12-07

- **修复看板启动后工作区列表为空**。客户端启动首拉 `/workspaces` 失败（宿主路由未就绪、瞬时中断等）时，工作区列表可能永久为空：卡片上的工作区名显示为十六进制短 ID，新建任务的「工作区」下拉为空，只能整页刷新碰运气。修复后每次 SSE 连接/重连的 hello 事件都触发一次全量补拉，列表仍为空时按 1.5s × 20 次有界自愈重拉，拿到即停。 [#111](https://github.com/cloader/dsh-taskboard/issues/111)

**English**

- **Fix an empty workspace list after board startup**. When the client's startup fetch of `/workspaces` failed (host route not ready yet, transient abort), the workspace list could stay empty forever: cards fell back to hex-id names and the create-task workspace dropdown was empty until a lucky full page reload. Every SSE connect/reconnect hello now triggers a full reconciliation refetch, and an empty list self-heals with bounded retries (1.5s × 20) that stop on the first success. [#111](https://github.com/cloader/dsh-taskboard/issues/111)

### 0.10.2 — 2026-12-02

- **恢复归档会话**。从任务卡片或任务详情打开已归档的会话时，确认框提供「恢复并打开」和「取消」。确认后打开原聊天记录。 [#108](https://github.com/cloader/dsh-taskboard/issues/108)
- **模板下拉滚动**。「新建任务」的模板列表超出可用空间时可以滚动，「空白任务」和「管理模板」固定在菜单首尾。 [#108](https://github.com/cloader/dsh-taskboard/issues/108)

**English**

- **Archived session recovery**. When opening an archived session from a task card or task details, choose **Restore and open** or **Cancel**. Confirming opens the original conversation. [#108](https://github.com/cloader/dsh-taskboard/issues/108)
- **Scrollable template menu**. The **New Task** template list scrolls when it exceeds the available space. **Blank task** and **Manage templates** stay at the top and bottom of the menu. [#108](https://github.com/cloader/dsh-taskboard/issues/108)

### 0.10.1 — 2026-11-24

- **任务依赖总开关**：设置新增「启用任务依赖」，默认关闭；关闭时隐藏前置任务及依赖提示，认领、执行和删除等操作不再检查依赖。已有关系保留，重新启用后恢复检查，失效引用可在编辑界面移除（[#100](https://github.com/cloader/dsh-taskboard/issues/100)）。
- 更新 DSH 兼容版本。

**English:**

- **Task dependency switch**: add a board-wide switch, off by default. Disabling it hides prerequisites and dependency indicators and skips dependency checks for claims, execution and deletion. Existing links are retained; re-enabling restores checks, and unavailable links can be removed in the editor ([#100](https://github.com/cloader/dsh-taskboard/issues/100)).
- Update DSH compatibility.

### 0.10.0 — 2026-11-17

- **任务依赖与认领门禁**：任务可指定同项目的前置任务；前置任务全部进入待验收或已完成后，下游任务才满足启动条件。创建、编辑、卡片和任务详情支持依赖，Agent 工具可通过 `blockedBy` 管理依赖并查看等待状态（[#100](https://github.com/cloader/dsh-taskboard/issues/100)）。
- **可配置拦截范围**：看板设置分别控制 Agent 认领、界面手动启动、定时和周期启动、验收反馈后续跑，默认开启。依赖退回后阻止新的受限启动，不中断已运行的任务；外部会话不受拦截，但会显示依赖状态。
- **依赖保护与定时行为**：拒绝无效、重复、自引用、跨项目和循环依赖；删除被引用任务前需先处理引用。定时执行因依赖未满足而跳过时记录原因：一次性任务需重新安排，周期任务保留后续调度。旧任务无需迁移。
- **运行环境与开发依赖**：DSH 开发依赖更新至 `0.2.2-rc.3`，Cordis 更新至 `4.1.0`；插件要求 DSH ≥ `0.2.2-rc.3`、Node.js ≥ `24.9.0`。本地开发和源码构建建议使用 Node.js ≥ `24.12.0`，CI 使用 Node 24 和 26。

**English:**

- **Task dependencies and claim gates**: select same-project prerequisites, satisfied when all reach review or done. Manage them in the board or through the agent tools' `blockedBy` parameter, and see prerequisite status on cards and in task details ([#100](https://github.com/cloader/dsh-taskboard/issues/100)).
- **Configurable gate scope**: independently gate agent claims, manual starts, scheduled starts and review follow-ups, all enabled by default. A returned prerequisite blocks new gated starts without interrupting ongoing work. External sessions cannot be blocked, but display dependency status.
- **Dependency protection and scheduling**: reject missing, duplicate, self, cross-project and cyclic dependencies, and protect referenced tasks from deletion. Scheduled runs skipped for unmet dependencies record the reason; one-shot tasks must be rescheduled, while periodic tasks retain later runs. Existing tasks need no migration.
- **Runtime and development dependencies**: update DSH development dependencies to `0.2.2-rc.3` and Cordis to `4.1.0`. The plugin requires DSH ≥ `0.2.2-rc.3` and Node.js ≥ `24.9.0`; Node.js ≥ `24.12.0` is recommended for local development and source builds. CI uses Node 24 and 26.

### 0.9.11 — 2026-11-05

- **看板级分支命名预设**：看板设置新增「分支命名」——四预设（`task/标题+ID` 默认 / `task/ID` / `前缀/ID` / `前缀/标题+ID`）+ 条件前缀输入与实时示例预览，中文标题也能生成纯英文分支（[#98](https://github.com/cloader/dsh-taskboard/issues/98)）。
- **任务级分支名覆盖**：任务表单（Worktree 隔离时）新增可选「分支名」字段，默认显示并跟随看板规则派生的分支名（改标题联动重算）；手动修改即停止跟随，清空恢复跟随；两个态的占位符都是规则的实时预览（创建态以 `ID` 占位）。首次执行后与隔离方式一样锁定（分支已 pin）。`taskboard_create` 工具同步支持 `branch` 参数。
- **历史数据零迁移**：默认预设逐字节复刻原 `task/<标题>+<任务ID>`；首次执行 pin、分支冲突回退、多仓库镜像逐仓 pin、后继卡不继承分支等既有语义不变；agent 工具与任务模板同步支持。

**English:**

- **Board-level branch naming presets**: new "Branch naming" section in board settings — four presets (`task/标题+ID` default / `task/ID` / `prefix/ID` / `prefix/标题+ID`) with a conditional prefix input and a live example preview, so Chinese titles can yield pure-ASCII branch names ([#98](https://github.com/cloader/dsh-taskboard/issues/98)).
- **Task-level branch override**: the task form (for worktree isolation) gains an optional branch-name field that defaults to (and follows) the board-rule derivation while the title edits; typing stops the auto-follow, clearing restores it; the placeholder previews the rule in both modes (create mode renders the not-yet-minted id as the literal `ID`). Like isolation, the field locks once execution history exists (the branch is pinned). The `taskboard_create` tool accepts the same `branch` argument.
- **Zero-migration compatibility**: the default preset reproduces the legacy `task/<标题>+<任务ID>` byte for byte; first-run pinning, collision fallback, multi-repo per-repo pins and successor-card semantics are all unchanged; agent tools and task templates support the field too.

### 0.9.10 — 2026-11-03

- **周期任务隔离**：修复「完成后新建待办」的周期任务从第二轮起因继承分支而降级为原目录执行的问题。后继卡使用独立分支；旧卡遇到分支占用时改用备用分支，并正确保存分支、采集执行证据、续跑和合并，支持多仓库镜像（[#94](https://github.com/cloader/dsh-taskboard/issues/94)）。
- **一次性定时任务编辑**：任务执行结算、错过触发窗口或被清出队列后恢复为认领模式，旧数据也可正常保存编辑；未消费的到期任务及排队、派发中的任务保留原调度状态，普通编辑不会取消或重新定时。明确修改触发时间时仍要求未来时间，并隐藏已失效的定时标识（[#95](https://github.com/cloader/dsh-taskboard/issues/95)）。
- **回归覆盖**：真实 Git 测试覆盖单仓库、根仓库加子仓库、纯容器多仓库中的执行、证据采集、续跑与合并；表单和 HTTP 测试覆盖到期、排队、派发中及明确重新定时，结算测试覆盖执行期间重新定时的保留。

感谢 [@timacek](https://github.com/timacek) 的报告与复现分析。

**English:**

- **Periodic task isolation**: fix periodic tasks configured to create a successor card falling back to the main checkout from cycle two because they inherited an occupied branch. Successors use independent branches; legacy cards fall back to an available branch and persist its actual name for evidence, continuation and merging, including multi-repo mirrors ([#94](https://github.com/cloader/dsh-taskboard/issues/94)).
- **One-shot task editing**: return consumed one-shot tasks to claim mode after settlement, a missed trigger window or queue removal, and allow editing legacy consumed cards. Preserve unconsumed due triggers and queued or dispatching windows during ordinary edits without cancelling or rearming them. Explicit rescheduling still requires a future time, and spent schedule badges are hidden ([#95](https://github.com/cloader/dsh-taskboard/issues/95)).
- **Regression coverage**: real Git tests cover execution, evidence collection, continuation and merging in single repos, root-plus-nested repos and multi-repo containers. Form and HTTP tests cover due, queued and dispatching tasks plus explicit rescheduling; settlement tests preserve triggers rearmed during a run.

Thanks to [@timacek](https://github.com/timacek) for the reports and reproduction analysis.

### 0.9.9 — 2026-11-02

- **窄屏任务详情**：修复手机和桌面窄面板中，操作按钮挤压任务标题、导致逐字换行的问题。标题区保留合理宽度，空间不足时操作区移到下方，按钮在面板内换行；覆盖中间宽度和较长的俄语文案，宽屏布局保持不变（[#91](https://github.com/cloader/dsh-taskboard/issues/91)、[#92](https://github.com/cloader/dsh-taskboard/pull/92)，感谢 [@reysonk](https://github.com/reysonk) 的报告与排查；修复由 [@cloader](https://github.com/cloader) 完成）。

**English:**

- **Task details on narrow panels**: fix action buttons squeezing task titles into one character per line on phones and narrow desktop panels. Reserve readable title space, move actions below the title when needed, and wrap buttons within the panel. Handles intermediate widths and longer Russian labels while preserving the wide desktop layout ([#91](https://github.com/cloader/dsh-taskboard/issues/91), [#92](https://github.com/cloader/dsh-taskboard/pull/92)). Thanks to [@reysonk](https://github.com/reysonk) for the report and investigation; implemented by [@cloader](https://github.com/cloader).

### 0.9.8 — 2026-11-01

- **完整导出**：JSON 备份和 CSV 导出始终获取完整台账，折叠「已完成」列后也不会遗漏任务；读取失败时提示错误，不生成残缺文件（[#89](https://github.com/cloader/dsh-taskboard/pull/89)）。
- **停止外部会话**：自动纳入看板的外部会话支持真正停止 Agent，等待停止后再标记取消；停止失败会重试，避免卡片显示已取消但会话仍在执行（[#89](https://github.com/cloader/dsh-taskboard/pull/89)）。
- **留言执行保护**：留言唤醒后立即跟踪执行，投递标记保存失败时随结算重试，避免执行无人结算，并防止同一批已入队留言重复投递（[#89](https://github.com/cloader/dsh-taskboard/pull/89)，贡献者 [@cloader](https://github.com/cloader)）。
- **认领保护**：阻止其他会话删除已认领的进行中任务，避免工作被打断（[#85](https://github.com/cloader/dsh-taskboard/issues/85)、[#86](https://github.com/cloader/dsh-taskboard/pull/86)）。
- **数据保护**：台账读取失败时明确提示，保留原文件与图片，阻止空台账覆盖原数据（[#84](https://github.com/cloader/dsh-taskboard/issues/84)、[#87](https://github.com/cloader/dsh-taskboard/pull/87)）。
- **看板面板**：统一使用 DSH 官方面板切换，移除旧版挂载方式；需要 DSH 0.1.7 或更新版本（[#82](https://github.com/cloader/dsh-taskboard/pull/82)）。
- **导入预览**：快速切换文件时，预览与实际导入内容保持一致（[#72](https://github.com/cloader/dsh-taskboard/issues/72)、[#75](https://github.com/cloader/dsh-taskboard/pull/75)）。感谢 [@timacek](https://github.com/timacek) 的贡献。
- **执行更稳定**：修复存储异常导致 DSH 退出的问题，执行结果保存失败时会自动重试（[#74](https://github.com/cloader/dsh-taskboard/issues/74)、[#80](https://github.com/cloader/dsh-taskboard/pull/80)）。
- **工作目录保护**：无法确认修改状态时停止删除，保留未提交的文件（[#73](https://github.com/cloader/dsh-taskboard/issues/73)、[#81](https://github.com/cloader/dsh-taskboard/pull/81)）。
- **安装说明**：统一使用 npm 安装，移除无法直接使用的 GitHub 安装说明（[#76](https://github.com/cloader/dsh-taskboard/issues/76)、[#79](https://github.com/cloader/dsh-taskboard/pull/79)）。
- **开发环境**：修复 Node 26 下的测试兼容问题（[#71](https://github.com/cloader/dsh-taskboard/issues/71)、[#78](https://github.com/cloader/dsh-taskboard/pull/78)）。

**English:**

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

### 0.9.7 — 2026-10-31

- **看板语言设置**：通用设置新增「跟随 DSH（默认）／简体中文／English／Русский」选项，立即生效并在当前浏览器中保存；手动选择不受 DSH 语言切换影响，恢复跟随后使用 DSH 的最新语言。
- **设置页布局**：界面语言、默认新建项目各自采用「左侧标签＋右侧下拉框」的横向布局，说明文字保留在下方；各设置分区底部增加横线，方便区分。切换语言保留其他未保存的设置草稿。
- **俄语界面（ru）（[#67](https://github.com/cloader/dsh-taskboard/pull/67)，感谢 [@reysonk](https://github.com/reysonk)）**：新增 `src/client/i18n/ru.ts`（664 个键，与 zh/en 完全对齐），`LocaleId` 扩展为 `'zh' | 'en' | 'ru'`，字典与 `<html lang>`/`navigator` 回退检测支持 `ru`。内置模板正文仍复用英文内容（本 PR 不翻译模板）。
- **任务详情显示 ID（[#68](https://github.com/cloader/dsh-taskboard/pull/68)，感谢 [@reysonk](https://github.com/reysonk)）**：详情头部在「更新 … · 最近操作 …」之后显示任务 ID，等宽字体、点击即复制并短暂提示「已复制」/「复制失败」。此前 ID 只用于搜索匹配和会话内部，界面从未展示，无法在对话、日志或问题报告里指认具体卡片。
- **待规划与待办列折叠（[#65](https://github.com/cloader/dsh-taskboard/pull/65)，感谢 [@jw5555555555](https://github.com/jw5555555555)；集成修复 [#69](https://github.com/cloader/dsh-taskboard/pull/69)）**：支持将两列收起为紧凑侧栏，保留任务计数和拖放流转；折叠状态在刷新后恢复，并与项目分组折叠独立保存，支持中英俄提示。
- **弱化待验收提示（[#66](https://github.com/cloader/dsh-taskboard/issues/66)，[3054eba](https://github.com/cloader/dsh-taskboard/commit/3054eba6741a635966a0f5d593da8138bffc19ac)）**：将待验收卡片中的「缺少自验/验收记录」提示由红色调整为浅蓝色 `#78a9d6`，保留提示文字，减少视觉干扰。
- **回归覆盖**：三语键集一致性、值非空、枚举映射、语言探测与占位符替换、模板回退及客户端翻译键扫描；任务 ID 渲染与复制反馈；语言偏好持久化、跟随 DSH 与手动选择切换、存储异常降级及设置草稿保留；整列与项目分组折叠组合使用及刷新恢复。

**English:**

- **Board language preference**: general settings offer Follow DSH (default), Chinese, English and Russian. Changes apply immediately and persist in the current browser; explicit choices remain independent of DSH, and returning to Follow DSH adopts its latest language.
- **Settings layout**: interface language and the default project each use a horizontal label-and-selector row with help text below. Horizontal separators distinguish settings sections, and changing language preserves unsaved drafts for the other settings.
- **Russian UI (ru) ([#67](https://github.com/cloader/dsh-taskboard/pull/67), thanks [@reysonk](https://github.com/reysonk))**: add `src/client/i18n/ru.ts` (664 keys, identical key set to zh/en); widen `LocaleId` to `'zh' | 'en' | 'ru'`, and accept `ru` in the dictionary plus the `<html lang>` / `navigator` fallback detection. Built-in template bodies keep using the English content (not translated by this PR).
- **Task ID in the detail header ([#68](https://github.com/cloader/dsh-taskboard/pull/68), thanks [@reysonk](https://github.com/reysonk))**: the detail panel now shows the task ID after the "Updated … · last change by …" line, in a monospace chip that copies on click and briefly acknowledges with "Copied" or "Copy failed". The UI never rendered the ID before, so a card could not be pointed at from a conversation, a log or a bug report.
- **Collapsible Backlog and To Do columns ([#65](https://github.com/cloader/dsh-taskboard/pull/65), thanks [@jw5555555555](https://github.com/jw5555555555); integration fixes [#69](https://github.com/cloader/dsh-taskboard/pull/69))**: collapse either column into a compact rail with task counts and drag-and-drop transitions. Column state persists independently of project-group collapse state, with Chinese, English and Russian labels.
- **Softer review notice ([#66](https://github.com/cloader/dsh-taskboard/issues/66), [3054eba](https://github.com/cloader/dsh-taskboard/commit/3054eba6741a635966a0f5d593da8138bffc19ac))**: change the missing verification/acceptance-record notice on cards awaiting review from red to light blue (`#78a9d6`), preserving the text while reducing visual distraction.
- **Regression coverage**: trilingual key parity, non-empty values, enum maps, locale detection and placeholder substitution, template fallback and client translation-key scanning; task ID rendering and clipboard feedback; persisted language preferences, switching between DSH and explicit choices, unavailable storage and retained settings drafts; combined column/project-group collapse and reload.

### 0.9.6 — 2026-10-25

- **关联工作区认领（[#62](https://github.com/cloader/dsh-taskboard/pull/62)，感谢 [@reysonk](https://github.com/reysonk)）**：新增看板全局设置 `allowClaimFromLinkedRoots`，默认关闭；开启后，会话可以认领其已挂载关联工作区中的任务，任务归属保持不变。需要多根工作区插件，服务缺失或调用抛错时退回主根认领规则。
- **协议与边界说明**：同步 Agent 协议和中英文设置提示；跨主根认领后须使用任务所属项目目录，并遵守原有文件权限。创建规则不变，仍支持通过已注册项目 ID 或可解析的项目目录创建任务。
- **回归覆盖**：覆盖关联根认领、默认拒绝、服务不可用、错误提示、跨项目创建和协议约束；44 个测试文件、583 个测试通过。

**English:**

- **Claim from linked workspace roots ([#62](https://github.com/cloader/dsh-taskboard/pull/62), thanks [@reysonk](https://github.com/reysonk))**: add the board-wide `allowClaimFromLinkedRoots` setting, off by default. When enabled, sessions may claim tasks in attached workspace roots without changing task ownership. Requires the multi-root workspace plugin; missing or throwing services fall back to primary-root claiming.
- **Protocol and scope guidance**: align the agent protocol and bilingual settings hints. Cross-root work must use the task project directory and respect existing file permissions. Creation rules remain unchanged: registered project IDs and resolvable project directories are accepted.
- **Regression coverage**: cover linked-root claims, default rejection, unavailable services, error hints, cross-project creation and protocol constraints; all 583 tests across 44 files pass.

### 0.9.5 — 2026-10-25

- **项目路径与纠错提示（#58 / #59）**：`taskboard_list` 和 `taskboard_create` 的 `workspaceId` 支持已注册项目根目录的绝对路径，创建任务时仍保存项目 ID。未知项目继续返回 `not_found`；错误详情提供本会话所属项目的可重试 ID，无法识别所属项目时最多列出 8 个项目 ID。感谢 [@Ausli](https://github.com/Ausli) 的贡献。
- **兼容性与回归覆盖**：保留 ID 优先、合法跨项目过滤、空参全量查询及失败只读行为；增加路径别名、解析失败、标题截断和纠错 ID 回填验证。

**English:**

- **Project paths and correction hints (#58 / #59)**: `taskboard_list` and `taskboard_create` accept the absolute path of a registered project root as `workspaceId`, while created tasks still store the project ID. Unknown projects continue to fail with `not_found`; error details provide a reusable ID for the calling session project, or list up to 8 project IDs when the session cannot be associated. Thanks to [@Ausli](https://github.com/Ausli).
- **Compatibility and regression coverage**: preserve ID precedence, valid cross-project filtering, unfiltered listing and read-only failures. Add coverage for path aliases, resolver failures, title clipping and reusing the correction ID.

### 0.9.4 — 2026-10-23

- **留言唤醒会话（#51）**：待验收卡的评论框新增「留言并让 agent 处理」——点击后把留言与所有未投递留言合并成一条用户消息投递给任务会话（单条保持原文，多条以分隔线相隔），卡片回到进行中，执行时间线记录「留言」触发。执行中的会话直接追加，否则优先续聊卡片关联会话（配置不匹配或不可恢复时新建会话并记录原因）；带 worktree 隔离的任务唤醒时强制续跑，不会重置上次工作。投递成功的留言标记「已投递」并可跳转会话；agent 评论与系统评论永不触发投递，仅待验收卡可唤醒（路由与执行闸门双层校验）。
- **评论归属与可读性**：系统评论标注产生它的会话，投递判定排除系统评论，历史系统评论不再被误标为「用户 · 待投递」（界面按 agent / 用户两类作者展示）；评论气泡的 agent 标签可点击跳转对应会话；执行记录区默认折叠，点击表头展开。

**English:**

- **Comment wake (#51)**: in-review cards gain an explicit "Send & let the agent handle" button. Clicking merges the composer comment with every pending user comment into ONE user message (a lone comment stays verbatim; several join separated by a rule) and wakes the task's conversation — a live session receives it immediately, otherwise a comment-triggered run continues the card's conversation or starts a fresh one with the reason recorded. Worktree-isolated tasks always resume the existing mirror so the reviewed work survives. Delivered comments are marked with a session jump; agent and system comments never trigger delivery, and only in-review cards can be woken (enforced at both the route and the execution gate).
- **Comment attribution and readability**: host system comments carry the session that produced them, and the delivery selection excludes system comments, so legacy system comments are no longer mislabeled as pending user feedback (the GUI shows agent / user authors). Agent labels on comment bubbles jump to their session, and the executions timeline is collapsed by default behind a toggle.

### 0.9.3 — 2026-10-23

- **崩溃后台账锁恢复（#53）**：确认锁持有进程已退出时立即回收；使用唯一持有记录的锁目录，避免并发回收误删接替者的新锁，兼容旧锁文件。存活或无法确认的进程不会因锁龄被抢锁，旧格式锁保留五分钟恢复窗口且等待上限覆盖该窗口。干净启动不申请写锁，启动执行恢复失败记录告警并保留台账。
- **人工等待（承接 #54）**：补齐共享协议、HTTP 更新、Agent 工具、台账重载和 JSON 导入导出；明确标记、明确解除、恢复自动识别三种选择独立于普通阻塞。支持编辑等待原因，自动推断显示为疑似提示，排除终态、常见业务词和已解决表述。请勿在等待原因中填写凭据。
- **交付验收（承接 #54）**：卡片和详情前置最新执行的交付信息，历史报告单独折叠并标注执行编号；区分 Agent 自报文件和 Git 统计，验证记录采用中性标识，无文件改动不视为异常；复制失败可手动选取路径。
- **质量检查**：CI 增加独立类型检查，补充锁恢复、人工等待持久化与覆盖规则、筛选、历史报告和复制失败回归测试。感谢 [@monkey-sking](https://github.com/monkey-sking) 的 #54 原始实现。
- **默认项目（#56）**：看板设置新增「默认项目」；新建任务在没有看板筛选时默认选中它，不再固定回落到工作区列表第一项。保存时校验项目仍已注册，读取时悬空引用自动跳过。

**English:**

- **Ledger recovery (#53)**: immediately recover locks owned by exited processes while preserving live or indeterminate owners; keep a bounded recovery window for legacy locks. Clean startup avoids the write lock, and reconciliation failures are handled without discarding the ledger.
- **Human action waiting (based on #54)**: persist explicit waits, explicit clears and automatic recognition through GUI, agent tools and JSON backups, independently of generic blocking. Localize conservative suggestions and support editable reasons without credentials.
- **Delivery review (based on #54)**: foreground only the latest execution report, keep earlier reports in labeled history, distinguish agent-reported files from Git evidence, and use neutral verification markers. Handle clipboard failures and tasks without file changes.
- **Validation**: add CI typechecking and regression coverage for crash recovery, waiting state, filters, report history and clipboard failures. Thanks to [@monkey-sking](https://github.com/monkey-sking) for the original #54 implementation.
- **Default project (#56)**: board settings gain a configurable default project; the new-task form starts from it when no board project filter is set, instead of always falling back to the first registered workspace. Saving validates the workspace is still registered, and dangling references are skipped on read.

### 0.9.2 — 2026-10-18

- **列表过滤校验（#52）**：`taskboard_list` 的 `workspaceId` / `status` / `urgency` 过滤参数不再按纯字符串静默过滤为空：未注册的 workspaceId（含把项目路径误当 id 传入）返回 `not_found`，拼错的 status/urgency 返回 `invalid_input` 并列出合法值，调用方拿到纠错信号，「任务 0 条」不再与「参数写错」同形。已注册但无任务的项目与省略过滤参数的行为保持不变。感谢 [@Ausli](https://github.com/Ausli) 的贡献。

**English:**

- **List filter validation (#52)**: `taskboard_list` no longer treats `workspaceId` / `status` / `urgency` filters as plain string comparisons that silently match nothing. An unknown workspaceId (including a filesystem path passed by mistake) fails with `not_found`, and a misspelled status or urgency fails with `invalid_input` listing the legal values, so callers get a correction signal instead of a false "no tasks" answer. Registered-but-empty projects and omitted filters behave exactly as before. Thanks to [@Ausli](https://github.com/Ausli).

### 0.9.1 — 2026-10-16

- **同步未关联范围**：禅道新增随映射方式变化的勾选项，默认关闭；开启后动态发现未关联和新增项目/执行，导入空工作项目卡片。补齐空项目禅道卡片的账本重载和备份导入支持，后续关联后自动补齐已有空项目卡片的归属，非空归属、已归档和回收站卡片保持不变。

- **禅道项目与执行/迭代映射**：在「导入到」后新增互斥映射方式，清单获取后逐行关联本地项目；未开启“同步未关联”时跳过未关联行，刷新保留选择、标记不可用项。「同步范围」独立选择缺陷、需求、任务。项目模式汇总所有执行任务；执行模式直接同步三类工作项。不同映射可分别建卡，相同映射内去重；旧产品配置保留凭据和任务，暂停自动同步并提示重新关联。
- **设置交互**：「测试连接」使用当前表单配置且不保存；「保存配置」单独保存。按钮依次为测试连接、同步项目/执行迭代清单。TAPD 保留现有映射方式。
- **真实环境验证**：两种模式均完成只读联调，分别按 admin 导入 2 个缺陷和 2 个开发任务，重复同步无新增/更新；4 条关联需求的列表和详情读取通过，因未指派给该账号而不导入。

- **会话跳转与重跑（#50）**：统一卡片与详情页的会话解析；没有执行记录的 Agent 创建卡片也能跳回原会话。无人认领、没有运行中执行的进行中卡片可重新执行。

**English:**

- **Unlinked scopes**: optionally discover unmapped/new ZenTao projects or executions each scan and import cards without a local project. Fill empty card destinations after association while preserving nonempty destinations, archived and trashed cards; support durable reload and backup import of projectless ZenTao cards.

- **ZenTao project/execution mapping**: add mutually exclusive mapping modes and a complete row-by-row association list. Preserve selections on refresh, flag unavailable entries and skip unlinked rows unless unlinked synchronization is enabled. Sync scope independently selects Bugs, Stories and Tasks; project Tasks aggregate all executions. Separate mappings can create separate cards, deduplicated within each mapping. Legacy product mappings preserve credentials/tasks but pause polling until reassociated.
- **Settings**: test the current form without saving, save configuration separately, and place Test connection before Sync project/execution list. TAPD mapping behavior is retained.
- **Live validation**: both modes imported 2 Bugs and 2 Tasks for admin with no changes on repeat. Four linked Stories were readable, but none was assigned to that account.

- **Session navigation and reruns (#50)**: unify card/detail session resolution, restore navigation for agent-created cards without executions, and allow reruns for unheld in-progress cards with no running execution.

### 0.9.0 — 2026-10-16

- **导入目标**：外部同步可选择将新任务导入「待规划」或「待办」，默认待规划，已有任务状态不变。

- **外部任务同步（#48）**：新增通用 Provider 接口，支持禅道产品 Bug 及 TAPD 缺陷、需求、任务；提供处理人筛选、项目映射、手动与定时同步、来源链接和三方合并冲突处理。禅道已由用户在真实环境实测；TAPD 已通过本地模拟验证，真实环境仍待验证。
- **设置与登录**：新增「通用设置 / 外部同步」左侧菜单，切换保留草稿。禅道保存用户名和密码、自动获取 Token，默认复用登录账号作为任务处理人；可指定其他处理人。不支持旧 Token 配置。
- **同步可靠性与界面**：任务和同步元数据原子保存，持久化错误及尝试时间，严格校验冲突字段；终态卡片减少更新噪音。禅道增加请求节流和详情请求过滤，修正映射删除按钮的尺寸与对齐。配置说明整合至 README，移除 docs 目录。
- **固定会话降级（#49）**：定时任务绑定的会话归档、占用、配置不匹配、缺失或无法恢复时，创建新会话继续执行并记录原因，保留原绑定。

**English:**

- **Import destination**: choose Backlog (default) or Todo for new external tasks without changing existing task statuses.

- **External task sync (#48)**: add a common provider contract, ZenTao product Bugs and TAPD Bugs/Stories/Tasks, assignee filtering, project mapping, manual/polling imports, source links and three-way conflict handling. ZenTao is user-verified against a real deployment; TAPD real deployment validation remains pending.
- **Settings and login**: add General/External sync navigation with retained drafts. ZenTao saves username/password and obtains tokens automatically; reuse the login username as assignee by default or select another account. Old token-only configurations are unsupported.
- **Reliability and UI**: atomically persist tasks and sync metadata, retain failures and attempt timestamps, validate conflicts, reduce terminal-card churn, throttle ZenTao requests and avoid unnecessary detail reads. Align compact mapping-delete buttons. Consolidate setup instructions into README and remove docs.
- **Bound session fallback (#49)**: create a fresh conversation when a scheduled bound session is unavailable, record the reason and preserve the original binding.

### 0.8.10

- **项目分组折叠**：点击项目名称行即可收起或展开该项目在当前状态列中的任务卡片；左侧箭头显示展开状态，项目名称和任务数量始终保留。同一项目在不同状态列中独立折叠，折叠状态保存在当前浏览器中，刷新页面后恢复。主看板与取消／归档／回收站均支持，保留项目分组头的滚动吸顶效果；支持 Tab 聚焦及 Enter／空格切换，操作提示跟随中英文界面。仅影响卡片显示，不改变任务状态或数据。

**English:**

- **Collapsible project groups**: click a project name row to collapse or expand its task cards in the current status column. A chevron indicates the expanded state while the project name and task count stay visible. Each column/project pair folds independently, with the state saved in the current browser and restored after a page refresh. Available on the main board and in canceled, archived, and trashed columns; sticky group headers remain in place. Supports Tab focus and Enter/Space activation, with localized Chinese and English action labels. Folding only changes card visibility, leaving task records and statuses unchanged.

### 0.8.9

- **列内滚动钉住项目分组头（[PR #47](https://github.com/cloader/dsh-taskboard/pull/47)）**：看板列内容较多出现滚动时，项目分组头（工作区名称行）以 sticky 方式钉在列顶不再随卡片滚走，长列阅读时分组始终有标签；分组头底色改为三层叠加的完全不透明填充（看板底色 + 列底色 + 行底色），卡片从下方滑过不会透过标签渗出文字。感谢 [@MoruTeaven](https://github.com/MoruTeaven) 的贡献。

**English:**

- **Sticky project group headers while a column scrolls ([PR #47](https://github.com/cloader/dsh-taskboard/pull/47))**: when a column's card list scrolls, the project group header (the workspace name row) now pins to the top of the column instead of riding away with the cards, keeping long columns labelled while you read. The header fill becomes an opaque three-layer stack (board base + column inset + row tint) so cards sliding underneath never bleed through the label. Thanks to [@MoruTeaven](https://github.com/MoruTeaven) for the contribution.

### 0.8.8

- **任务模板分类**：模板获得自定义类别（1..30 字符），「+ 新建任务 ▼」菜单与「管理模板」弹窗按类别分组展示，未分类模板归入「其他」组并固定排在最后。管理弹窗中自建模板可行内编辑类别——建议下拉始终列出全部分类、不随输入过滤，输入框靠近弹窗底部时自动向上弹出；回车或「改名」按钮一并保存改名与类别。内置模板自带类别（开发 / 运维）并跟随界面语言显示。类别随模板保存在模板文件中，既有数据无需迁移。
- **任务表单「存为模板」**：新建/编辑任务表单底栏新增「⌗ 存为模板」——把当前表单内容（标题/描述/Prompt/紧急度/执行配置/模型与思考强度/隔离/preset/执行权限/验收清单）一键存为模板；表单保持打开，可继续建卡；标题为空时按钮置灰。
- **SVN 工作区扫描短路（[PR #46](https://github.com/cloader/dsh-taskboard/pull/46)）**：项目探测发现根目录存在 `.svn` 时直接判定为非 Git 工作区并跳过嵌套扫描，修复大型 SVN 代码库把工作区探测拖到 60 秒以上、`/workspaces` 频繁 10 秒超时的问题（实测无缓存全量探测降至毫秒级）。感谢 [@jw5555555555](https://github.com/jw5555555555) 的贡献。
- **双击卡片直达会话 + 点击空白收起详情（[PR #46](https://github.com/cloader/dsh-taskboard/pull/46)）**：双击任务卡片直接打开对应执行会话并自动收起看板（单击选中卡片，250ms 防抖，单/双击互不误触）；详情面板打开时，点击面板外任意看板空白区域自动收起。卡片底部原「🤖 会话ID ↗」按钮移除（详情页内跳转按钮保留）。
- **已完成列折叠与显示上限（[PR #46](https://github.com/cloader/dsh-taskboard/pull/46)）**：看板设置可配置已完成列的显示上限（默认 50，10–500，搜索自动豁免截断）；列头可整体折叠（状态持久化、仍可拖放投放），收起时后端按需省略已完成任务并回传总数；已完成列改为最新在前、按工作区分组排序，缓解历史卡片过多时的渲染卡顿。
- **外部会话占位标题自动回填（[PR #46](https://github.com/cloader/dsh-taskboard/pull/46)）**：自动纳入的会话卡先以「会话 xxxxxxxx」占位，拿到真实标题后自动更名（仅限 agent 自建的卡片）；另声明兼容 DSH 0.2.0-rc.2。

**English:**

- **Template categories**: templates gain a user-defined category (1..30 characters); the "+ New Task ▼" menu and the manager dialog group templates by category, with uncategorized templates collected in the "Others" bucket that always sorts last. Custom templates edit their category inline in the manager — the suggestion dropdown always lists every category without filtering as you type, and flips above the input near the modal bottom; Enter or the rename button saves name and category together. Built-ins ship factory categories (Development / Operations) resolved per GUI language. Categories persist in the template file — no migration needed.
- **Save as template from the task form**: the create/edit task form footer gains a "⌗ Save as template" button that persists the current form contents (title / description / prompt / urgency / execution / model & reasoning effort / isolation / preset / permission / checklist) as a template. The form stays open so the same contents can still be submitted as a task; the button is disabled until a title is entered.
- **SVN workspace scan short-circuit ([PR #46](https://github.com/cloader/dsh-taskboard/pull/46))**: project detection now treats a root `.svn` directory as a non-Git workspace and skips nested scanning entirely, fixing multi-second `/workspaces` timeouts caused by deep-scanning large SVN trees (uncached detection drops from 60s+ to milliseconds). Thanks to [@jw5555555555](https://github.com/jw5555555555) for the contribution.
- **Double-click a card to open its session + click outside to dismiss details ([PR #46](https://github.com/cloader/dsh-taskboard/pull/46))**: double-clicking a task card opens the associated execution session directly and collapses the board (single-click still selects the card; a 250ms debounce keeps the two apart). Clicking any blank board area outside the detail panel dismisses it. The card-level "🤖 session ↗" button is removed (the detail-pane jump button remains).
- **Completed column folding and display limit ([PR #46](https://github.com/cloader/dsh-taskboard/pull/46))**: Board Settings can cap how many completed cards a column renders (default 50, 10–500; search exempts the cap). The done column collapses into a compact strip (state persisted, still a drop target); while collapsed the host omits done tasks from `/state` and reports the total. Completed tasks sort newest-first, grouped per workspace, easing render lag on large histories.
- **External session placeholder titles reconcile ([PR #46](https://github.com/cloader/dsh-taskboard/pull/46))**: auto-synced session cards start as "session xxxxxxxx" placeholders and rename automatically once the real title is known (agent-created cards only); also declares compatibility with DSH 0.2.0-rc.2.

### 0.8.7

- **看板默认模型、推理强度与 Agent preset（[PR #43](https://github.com/cloader/dsh-taskboard/pull/43)）**：设置页新增三个选择器。GUI 和 `taskboard_create` 为新任务应用看板默认值；任务或模板的显式选择优先，GUI 可明确选择跟随部署默认。默认值在创建时物化，修改设置不会改写已有任务；未配置默认模型时保留 GUI 记住上次模型的行为。配置支持重启持久化和 JSON 导入导出，切换默认模型时重置推理强度。感谢 [@Fnckerpoi](https://github.com/Fnckerpoi) 的贡献。
- **修复任务表单的推理强度显示**：模型目录不可用或不包含已保存的强度时，补充保留选项，使显示值与提交值一致；新增两例回归测试。

**English:**

- **Board defaults for model, reasoning effort, and Agent preset ([PR #43](https://github.com/cloader/dsh-taskboard/pull/43))**: Settings adds three selectors. The GUI and `taskboard_create` apply board defaults to new tasks; explicit task or template choices take priority, and the GUI can explicitly follow deployment defaults. Defaults are materialized at creation, leaving existing tasks unchanged when settings change. The GUI retains its remembered last model when no board model default is configured. Settings persist across restarts and JSON import/export; switching the default model resets reasoning effort. Thanks to [@Fnckerpoi](https://github.com/Fnckerpoi) for the contribution.
- **Fixed reasoning effort display in the task form**: preserve a saved effort as an option when the model catalog is unavailable or does not include it, keeping the displayed and submitted values consistent. Adds two regression tests.

### 0.8.6

- **完善定期会话关于复用会话的逻辑**：新建或编辑“定期执行（cron）”任务时可选择“每次新建会话”或“首次新建会话，后续复用”，也可继续明确选择项目中的既有会话。无论任务完成后是复位当前卡还是新建下一轮卡，这个选择都保持不变；“首次新建、后续复用”会把首轮会话安全传给下一张周期卡。一次性定时任务维持原有的一次执行语义。既有定期任务保持此前的自动续用行为，避免升级后静默改变行为。

**English:**

- **Improved periodic session reuse logic**: periodic cron tasks can now choose “new session every time” or “create first, then reuse,” in addition to explicitly selecting an existing project session. The choice is preserved whether a periodic run rearms its card or spawns a successor; the create-then-reuse policy safely passes its initial conversation to that successor. One-shot scheduled tasks retain their original single-run semantics, and existing periodic tasks retain their previous automatic-reuse behavior.

### 0.8.5

- **修复设置页的默认执行权限样式**：三个权限选项恢复清晰的排列和选中状态。

**English:**

- **Fixed default execution permission styling in Settings**: the three choices are laid out clearly again, including the selected state.

### 0.8.4

- **定时任务复用会话（[#41](https://github.com/cloader/dsh-taskboard/issues/41)）**：可选择当前项目的已有会话继续对话；默认仍是新建会话。指定的会话不可用时会明确提示。
- **看板读取更稳妥（[#42](https://github.com/cloader/dsh-taskboard/issues/42)）**：部分内容读取失败时保留已显示的任务和项目，并提供更清楚的错误提示。
- **新建与编辑表单优化**：窗口更宽，执行权限与紧急度改为并排下拉框；点击窗口外不再关闭表单，Esc 和关闭、取消按钮仍可退出。

**English:**

- **Reuse a session for scheduled tasks ([#41](https://github.com/cloader/dsh-taskboard/issues/41))**: continue an existing conversation from the selected project, or keep the default new session. An unavailable selected session now produces a clear error.
- **More reliable board loading ([#42](https://github.com/cloader/dsh-taskboard/issues/42))**: a partial refresh failure keeps tasks and projects already on screen and shows a clearer error.
- **Create and edit form improvements**: a wider dialog, side-by-side permission and urgency dropdowns, and no dismissal by clicking outside. Esc, Close, and Cancel still dismiss the form.

### 0.8.3

**修复：**

- **更新时不再误报任务失败（[#39](https://github.com/cloader/dsh-taskboard/issues/39)）**：正在进行的任务在看板刷新或更新后，会继续等到它真正结束；不会因为看板更新而被提前写成失败。
- **“认领超时”提示更准确（[#40](https://github.com/cloader/dsh-taskboard/issues/40)）**：只有仍在进行、并且很久没有新进展的任务才会显示这个提示。已经结束的任务不会再因为认领时间较早而被误标。
- **进入正在进行的任务更顺手（[PR #37](https://github.com/cloader/dsh-taskboard/pull/37)）**：点击任务后会直接打开对应的工作位置。感谢 [@Fishsb](https://github.com/Fishsb) 的贡献。
- **多人同时使用时保存更稳妥（[PR #38](https://github.com/cloader/dsh-taskboard/pull/38)）**：看板会按顺序保存最新内容，减少更新或刷新前后互相覆盖任务记录的风险。感谢 [@Fishsb](https://github.com/Fishsb) 的贡献。

**English:**

- **Tasks are no longer wrongly marked as failed during an update ([#39](https://github.com/cloader/dsh-taskboard/issues/39))**: work that is still in progress keeps waiting for its real result when the board is refreshed or updated.
- **The “claim stale” hint is more accurate ([#40](https://github.com/cloader/dsh-taskboard/issues/40))**: it now appears only for work that is still running and has had no progress for a long time. Finished work is not flagged just because it was claimed earlier.
- **Opening work that is in progress is smoother ([PR #37](https://github.com/cloader/dsh-taskboard/pull/37))**: selecting a task now takes you straight to its working place. Thanks to [@Fishsb](https://github.com/Fishsb) for the contribution.
- **Safer saving when several updates happen together ([PR #38](https://github.com/cloader/dsh-taskboard/pull/38))**: the board saves the latest information in order, reducing the chance that one update overwrites another task record. Thanks to [@Fishsb](https://github.com/Fishsb) for the contribution.

### 0.8.2

**修复 / 调度：**

- **兼容 DSH 0.1.7-rc.2 的执行开场注入（[PR #33](https://github.com/cloader/dsh-taskboard/pull/33)）**：DSH v4 会话格式不再接受通用的 `source.kind: 'plugin'`。看板现以自身的 `dsh-taskboard` 消息来源写入每次执行的上下文行，避免手动或定时任务在启动首轮因消息格式校验失败；后续用户 follow-up 消息不变。感谢 @weibaohui 提交并合入此修复。
- **开发依赖升级**：`@deepseek-ai/dsh-agent`、`dsh-home-paths`、`dsh-host-webserver`、`dsh-system-prompt`、`dsh-tools` 和 `dsh-workspace` 统一升级至 `0.1.7-rc.2`；锁定的同族 peer 依赖随之收敛到同一 DSH 版本。
- **定期任务完成策略（[#35](https://github.com/cloader/dsh-taskboard/issues/35)）**：定期任务默认「完成后新建待办」：本轮保留在待验收，宿主创建带 cron 的下一轮 todo 卡；可选「完成后移回待办」复用本卡继续等待 cron。宿主结算强制落实策略，不再受 agent 已移动至 `in_review` 的影响，模板和后继卡会保留选择；未设置的既有 cron 任务也采用新默认值。

**English:**

- **DSH 0.1.7-rc.2 execution-start compatibility ([PR #33](https://github.com/cloader/dsh-taskboard/pull/33))**: the DSH v4 session format no longer accepts the generic `source.kind: 'plugin'`. The board now writes each execution's framing row under its own `dsh-taskboard` message source, preventing manual or scheduled tasks from failing validation on the opening turn; later user follow-up messages are unchanged. Thanks to @weibaohui for contributing and merging this fix.
- **Development dependency upgrade**: `@deepseek-ai/dsh-agent`, `dsh-home-paths`, `dsh-host-webserver`, `dsh-system-prompt`, `dsh-tools`, and `dsh-workspace` now use `0.1.7-rc.2`; their locked peer-dependency family resolves to the same DSH version.
- **Periodic completion policies ([#35](https://github.com/cloader/dsh-taskboard/issues/35))**: periodic tasks now default to creating a new todo successor: the finished round stays in review while the host creates the next cron-bearing card. **Return to todo** remains available to reuse the same card for the next cron window. Settlement enforces the selected policy even when an agent already moved the card to `in_review`; templates and successors preserve it, and existing cron tasks without an explicit setting use the new default.

### 0.8.1

**修复 / 调度：**

- **同点批量定时任务补跑节流（[#32](https://github.com/cloader/dsh-taskboard/issues/32)）**：持久 FIFO 队列现提供排队深度、最久等待时间和最大并发数；进行中卡片显示排队数，可打开队列查看正在等待派发的任务，并可二次确认清空任务队列。清空只移除尚未派发的队列项，已运行会话不受影响。
- 新增可选的队列保质期（`queueMaxAgeMinutes`，默认 `0`，继续保留跨重启补跑）与定时会话启动间隔（`dispatchIntervalMs`，默认 `1000 ms`；可显式设为 `0` 关闭节流）。
- 调度器以单飞 tick 和全局派发闸门避免 interval/catchup 重叠时并行放行队列。
- 移除 DSH STORE 的客户端产物大小预算与专用测试；仍保留客户端压缩作为常规构建优化，而非发布门槛。

**English:**

**Fixes / Scheduling:**
- **Replay throttling for concurrent scheduled tasks ([#32](https://github.com/cloader/dsh-taskboard/issues/32))**: the durable FIFO queue now exposes its depth, oldest wait, and concurrency cap; the in-progress card shows the queued count, and users can open the queue to inspect waiting tasks or double-confirm clearing it. Clearing only removes entries that have not been dispatched; running sessions are unaffected.
- Adds optional queue shelf life (`queueMaxAgeMinutes`, default `0`, retaining restart replay) and scheduled-session start spacing (`dispatchIntervalMs`, default `1000 ms`; set it explicitly to `0` to disable throttling).
- The scheduler uses a single-flight tick and global dispatch gate to prevent interval/catchup overlap from releasing queued work in parallel.
- Removes the DSH STORE client-artifact size budget and its dedicated test. Client minification remains a normal build optimization, not a release gate.

### 0.8.0

1. **新版本增强兼容性（[#31](https://github.com/cloader/dsh-taskboard/issues/31)）**：侧边栏的注入在 dsh ≥ v0.1.7 使用官方 API（`sidebar.panellist` + `main` 注册一等侧边栏面板），同时兼容 dsh < v0.1.7 版本使用 DOM 注入。

**English:**

1. **Enhanced compatibility on newer versions ([#31](https://github.com/cloader/dsh-taskboard/issues/31))**: the sidebar entry uses the official API on dsh ≥ v0.1.7 (registered as a first-class sidebar panel via `sidebar.panellist` + `main`), while staying compatible with dsh < v0.1.7 through DOM injection.

### 0.7.6

**修复：**

- 修复定时任务在并发满载后排队超过旧 5 分钟阈值会被误判为离线错过、静默跳过且永不补跑的问题（[#30](https://github.com/cloader/dsh-taskboard/issues/30)）。到期窗口现持久化进入 FIFO 队列，槽位释放后继续执行；真正离线错过的周期任务会留下系统评论。
- 在「设置」中增加最大并发执行数（1–100）和「离线错过超时后不补任务」（1–1440 分钟）。保存后立即作用于后续调度与执行门禁；已排队任务不受该超时影响。

**English:**

**Fixes:**

- Fix scheduled tasks being silently skipped forever when they waited for a saturated concurrency cap beyond the former five-minute threshold ([#30](https://github.com/cloader/dsh-taskboard/issues/30)). Due windows now enter a durable FIFO queue and run after capacity frees; genuinely offline-missed periodic windows leave a system comment.
- Add Settings controls for maximum concurrent executions (1–100) and the offline missed-window timeout (1–1440 minutes). Changes apply to subsequent scheduler and execution gates immediately; queued work is unaffected by this timeout.

### 0.7.5

**新特性：**

- 增加已归档和已删除卡片的批量删除或清理功能（[#29](https://github.com/cloader/dsh-taskboard/issues/29)）。

**English:**

**New features:**

- Add batch delete / purge for archived and deleted cards ([#29](https://github.com/cloader/dsh-taskboard/issues/29)).

### 0.7.4

**新特性：**

- 执行方式拆分为三档：**认领制**、**定时执行**（新增，指定 runAt 时间点只执行一次，触发即消费；错过超过 5 分钟窗口不补跑，留系统评论提示）与**定期执行**（原 cron 定时执行）。
- **定期任务接棒机制**：每轮执行成功后，原卡正常进入「待验收」并摘除 cron，同时系统自动新建一张全新 todo 接棒卡承接 cron 继续周期（nextRunAt 从结算时刻重算，不补偿连跑），新卡 spawnedFrom 指回原卡并以系统评论互相链接；验收走原卡，周期不断。
- 调度器与执行原子门禁一律只认 todo：in_review 卡片不再被定时触发（原「循环任务在 in_review 继续运行」语义由接棒卡取代）；存量停在 in_review 的 cron 卡需手动移回待办。失败结算仍回 todo 且周期由接棒卡承接，不受影响。

**English:**

**New features:**

- Execution modes now come in three flavors: **claim**, **one-shot scheduled** (new — a runAt instant that fires exactly once and is consumed; windows missed by more than 5 minutes are skipped with a system comment) and **periodic scheduled** (the former cron mode).
- **Periodic hand-off**: after each successful round the finished card settles in review with its cron stripped, while a fresh todo successor card is minted to carry the cron onward (nextRunAt recomputed from settlement — no compensating catch-up burst). The successor links back via spawnedFrom and system comments on both cards; acceptance happens on the finished card and the cycle never stalls.
- The scheduler and the atomic execution gate now only fire todo cards: in_review cards are never triggered again (the previous "recurring runs from in_review" behavior is replaced by the successor card). Legacy periodic cards parked in in_review must be moved back to todo manually. Failure settlement still returns to todo and the cycle continues on the successor, so it is unaffected.

### 0.7.3

**修复：**

- 修复 agent 通过 `taskboard_create` 创建任务时没有物化看板默认权限的问题（[#28](https://github.com/cloader/dsh-taskboard/issues/28)）：创建工具新增可选 `permission`，省略时读取并写入当前 `settings.defaultPermission`；`taskboard_update` 同步支持修改权限。定时执行不再意外回退到工厂默认的 `workspace-write`。
- 修复 `done`、`canceled`、`archived` 等终态任务仍会被 cron 重新拉起的问题：调度扫描和执行原子门禁共同限制可触发状态，保留循环任务在 `in_review` 下继续运行的既有语义；终态任务保留 cron 配置但不消耗调度窗口，显式重开后可恢复。新增用户侧 `done → todo` 重开路径，评审“拒绝”操作仍只接受 `in_review`。
- 同步插件版本常量与 lockfile，避免 0.7.2 包元数据和界面版本显示不一致。

**English:**

**Fixes:**

- Fix agent-created tasks failing to materialize the board's default permission ([#28](https://github.com/cloader/dsh-taskboard/issues/28)): `taskboard_create` now accepts an optional `permission` and persists `settings.defaultPermission` when omitted; `taskboard_update` can also change it. Scheduled runs no longer fall back unexpectedly to the factory `workspace-write` default.
- Prevent cron from reviving terminal `done`, `canceled`, or `archived` tasks. Both scheduler selection and the atomic execution gate enforce eligible states while preserving recurring execution from `in_review`. Terminal tasks retain their cron without consuming windows and resume after an explicit reopen. Users can reopen `done → todo`; review rejection remains restricted to `in_review`.
- Synchronize the plugin version constant and lockfile so package metadata and the displayed version agree.

### 0.7.2

**新特性：**

- 定时执行会话复用（[#26](https://github.com/cloader/dsh-taskboard/issues/26)）：cron 定时首次执行才创建会话，后续触发沿用该任务上一次定时执行的会话与上下文，重启 DSH 后从持久化历史恢复；手动执行仍新建会话。项目、模型（含 reasoning effort）、preset、权限或隔离配置变化时自动新建兼容会话；旧会话忙碌、锁定、损坏或恢复失败时回退新建会话，本次执行照常进行。每次执行仍独立记录结果与报告，并发送当前任务内容与交接协议。

**修复：**

- 失败结算按执行 ID 精确定位，避免复用会话下误伤同一会话的其他执行；系统交接评论判定增加时间过滤，复用会话不再把本执行之前的历史评论误认为本次交接；取消请求可以胜过尚未提交的空闲结算，不再出现"已成功却报取消"的相反竞态。

**English:**

**New features:**

- Scheduled session reuse ([#26](https://github.com/cloader/dsh-taskboard/issues/26)): the first cron run creates a conversation; subsequent triggers resume that task's previous scheduled session and context, restoring persisted history after a DSH restart. Manual runs still open fresh sessions. Changed project, model (including reasoning effort), preset, permission or isolation configuration starts a compatible new conversation; busy, locked, corrupt or unrestorable sessions fall back to a new one so the scheduled run still proceeds. Each run keeps a separate result/report and receives the current task content and hand-off protocol.

**Fixes:**

- Failure settlement now locates the exact execution by ID, so reused sessions can no longer misattribute failures across runs sharing a session; hand-off comment detection filters by time, so historical comments no longer count as the current hand-off; a cancel request wins over an uncommitted idle settlement, inverting the previous cancel-vs-success race.

### 0.7.1

**修复：**

- 修复数据目录迁移成功后没有明确反馈的问题：迁移完成后在看板设置的存储区显示绿色成功提示（含新路径）；旧数据清理失败改为以警示样式显示在成功提示下方，不再占用全局错误横幅；关闭设置或修改路径后提示消失。

**English:**

**Fixes:**

- Fix the missing feedback after a successful data-directory migration: the storage section now shows a green success notice with the new path; old-data cleanup warnings render beneath it as warnings instead of occupying the global error banner. The notice clears on closing settings or editing the path.

### 0.7.0

**新特性：**

- 看板设置新增数据存储路径：`dsh-taskboard.json`、`dsh-taskboard-templates.json` 和 `dsh-taskboard-assets/` 统一存放在所选目录；可检查目录并在运行中迁移。三类存储共享串行队列，迁移先在目标目录写入并校验完整副本，再原子切换固定保留在 `DSH_HOME` 的位置引导文件，最后清理旧数据；目标冲突或迁移失败时继续使用原位置。
- 任务描述与评论支持插入图片（[#25](https://github.com/cloader/dsh-taskboard/issues/25)）：可通过文件选择、粘贴或拖放上传 PNG/JPEG/GIF/WebP，保存为 Markdown 图片并在详情中显示缩略图与灯箱预览。图片按 SHA-256 去重，单文件上限 5 MiB、总容量上限 200 MiB；校验文件魔数并拒绝 SVG，未被台账引用的草稿图片在 24 小时宽限期后清理。台账和 SSE 只携带短链接。
- DSH 开发依赖升级到当前 0.1.5-rc.2 系列，并将 `@deepseek-ai/cordis` 升至 4.0.2、`@deepseek-ai/schemastery` 升至 3.18.2；在一次性 Profile 上实测 DSH 0.1.5-rc.1 的启动及看板路由，并加入兼容矩阵。

**修复：**

- 修复任务看板工具在会话开始后才出现、破坏模型请求稳定前缀的问题（[#24](https://github.com/cloader/dsh-taskboard/issues/24)）：协议与 10 个 `taskboard_*` 工具在插件挂载时同步注册，使工具集从首个请求起保持稳定，**提高缓存命中率**；依赖未就绪时保留工具定义并返回 `taskboard_not_ready`。工具执行等待共享的台账首次加载，工具清理与运行服务生命周期分离。

**English:**

**New features:**

- Add a configurable data directory to Board Settings. `dsh-taskboard.json`, `dsh-taskboard-templates.json`, and `dsh-taskboard-assets/` move together. All stores share one serial queue; migration writes and verifies a complete target copy, atomically switches a location pointer kept in `DSH_HOME`, then cleans the old files. Conflicts or failed migrations leave the original location active.
- Add image insertion to task descriptions and comments ([#25](https://github.com/cloader/dsh-taskboard/issues/25)): upload PNG/JPEG/GIF/WebP via file picker, paste, or drag and drop; task details render thumbnails with lightbox previews. Images use SHA-256 deduplication, a 5 MiB per-file limit and 200 MiB total quota, magic-byte validation with SVG rejected, and cleanup of abandoned drafts after 24 hours. The ledger and SSE carry short URLs only.
- Upgrade DSH development dependencies to the current 0.1.5-rc.2 line, plus `@deepseek-ai/cordis` 4.0.2 and `@deepseek-ai/schemastery` 3.18.2. A disposable profile verifies DSH 0.1.5-rc.1 startup and taskboard routes, so that release is added to the compatibility matrix.

**Fixes:**

- Fix taskboard tools appearing after a session starts and changing the model request prefix ([#24](https://github.com/cloader/dsh-taskboard/issues/24)): the protocol and all ten `taskboard_*` tools register synchronously at plugin mount, keeping the tool set stable from the first request and **improving cache hit rates**. Definitions remain present while dependencies are unavailable and calls return `taskboard_not_ready`. Tool execution waits for the initial ledger load, and tool cleanup is separated from runtime-service lifecycles.

### 0.6.7

- 内置任务模板及系统评论跟随界面语言显示；JSON 备份导入保留系统评论的本地化信息（[#22](https://github.com/cloader/dsh-taskboard/pull/22)）。
- 归档卡片时可选择同时归档执行会话，确认前显示会话 ID；默认仅归档卡片，不包含创建会话或认领会话。归档失败会显示逐会话结果，已归档卡片可独立重试；宿主不支持时禁用会话归档选项（[#23](https://github.com/cloader/dsh-taskboard/pull/23)）。
- 修正调度器生命周期测试的异步等待条件，避免台账尚未加载时提前断言。

- 修复模板 Prompt 从第二行开始多出缩进：客户端包装脚本原样保留打包代码，避免给多行字符串插入 Tab。

**English:**

- Built-in task templates and system comments follow the GUI language; JSON backup imports preserve localized comment metadata ([#22](https://github.com/cloader/dsh-taskboard/pull/22)).
- Optionally archive execution sessions when archiving a card, with session IDs shown before confirmation. Card-only remains the default; creator and claim sessions are excluded. Per-session failures are reported and archived cards support independent retries. Unsupported hosts disable the session archive option ([#23](https://github.com/cloader/dsh-taskboard/pull/23)).
- Fix the scheduler lifecycle test's completion predicate so an unloaded ledger cannot satisfy the wait prematurely.
- Fix extra indentation after the first line of template prompts: preserve the bundled client code verbatim instead of injecting tabs into multiline strings.

### 0.6.6

- **修复：编辑任务时 DoD checkbox 占满一行、文本输入框被挤出（[#20](https://github.com/cloader/dsh-taskboard/issues/20)）**：弹窗的通用输入框样式及焦点样式排除 checkbox，避免优先级更高的 `width: 100%` 和文本输入框装饰覆盖勾选框的 15px 布局。
- **修复：Windows DSH Desktop 的窗口控制按钮与看板顶栏重叠（[#20 评论](https://github.com/cloader/dsh-taskboard/issues/20#issuecomment-5597498727)）**：识别 Windows Desktop 后，按看板的实际视口位置和标题栏区域高度预留顶部空间；已有独立标题栏时不重复留白，窗口缩放、布局变化及看板重新打开时重新计算，卸载时清理监听。普通 Web 与 macOS 不启用此避让。已通过 Windows 实机验收；浏览器隔离验证覆盖旧布局、独立标题栏及 520px 窄窗口工具条换行。
- 本版本同时包含已合并的 [PR #21](https://github.com/cloader/dsh-taskboard/pull/21)，具体如下。

- **修复：`taskboard_get`（以及 `taskDetail`）渲染的验收清单缺失每个 DoD 条目 id，导致 agent 无法把 checklist 项地址化给 `taskboard_checklist check/uncheck`**：数据层 `ChecklistItem` 本就带 `id`（`k-<base36>-<base36>`，见 `newChecklistItemId`），但 `taskboard_get` 的文本渲染只打印「☐ 文本 + 勾选人 + 证据」，丢弃了 `item.id`（也无序号）；`taskboard_list` 的 `TaskSummary` 更是只折叠出 `checklist:{done,total}` 进度计数。因此 agent 从两个只读接口的输出都拿不到每个 DOD 项的标识，而 `taskboard_checklist` 的 `check/uncheck` 又强制要求 `itemId`——无只读来源可推导，agent 只能猜测并撞 `not_found`。修复：`taskDetail()` 的验收清单行现在随文本一并输出序号与 `id=${item.id}`，与 `taskboard_checklist` 工具自身的回显格式对齐；agent 读 `taskboard_get` 即可直接拿到每个 DoD 项的 `itemId` 去勾选。新增回归守护测试：断言 `taskboard_get` 渲染逐项携带 checklist 条目 id 与序号。纯渲染修复，不改数据模型/账本/前端

**English:**

- **Fix: DoD checkboxes filled the edit row and pushed out the text input ([#20](https://github.com/cloader/dsh-taskboard/issues/20))**: exclude checkboxes from the modal's generic input and focus styles, preventing the more specific `width: 100%` rule and text-field decorations from overriding the checkbox's 15px layout.
- **Fix: Windows DSH Desktop caption controls overlapped the board toolbar ([#20 comment](https://github.com/cloader/dsh-taskboard/issues/20#issuecomment-5597498727))**: detect Windows Desktop and reserve top space using the board's viewport position and titlebar area height. Layouts with a separate titlebar keep their normal spacing. Recalculate on window resizing, layout changes, and board reopening; remove listeners on disposal. Ordinary Web and macOS views do not enable this adjustment. Verified on Windows Desktop; isolated browser checks cover the legacy layout, a separate titlebar, and toolbar wrapping at 520px.
- This version also includes merged [PR #21](https://github.com/cloader/dsh-taskboard/pull/21), detailed below.

- **Fix: `taskboard_get` (via `taskDetail`) rendered the DoD checklist without each item's id, so an agent could never address a checklist item to `taskboard_checklist check/uncheck`**: the data layer `ChecklistItem` already carries an `id` (e.g. `k-<base36>-<base36>` from `newChecklistItemId`), but `taskboard_get`'s text render only printed "☐ text + checker + note", dropping `item.id` (and any position index); `taskboard_list`'s `TaskSummary` collapses to just `checklist:{done,total}`. Reading either read-only interface yielded no identifier for a DOD item, while `taskboard_checklist` `check/uncheck` hard-require an `itemId` — nothing to derive it from, the agent could only guess and hit `not_found`. Fix: each `taskDetail` checklist line now carries its position and `id=${item.id}` (mirroring the `taskboard_checklist` tool's own echo format), so reading `taskboard_get` is enough to reconstruct every DoD item's id and check it off. New regression test asserts the render carries each item id and position. Pure render fix — no model/ledger/frontend change

### 0.6.5

- **修复：与 dsh-better-sidebar 并存时看板顶栏右侧按钮被其右上角常驻按钮簇遮挡（[#19](https://github.com/cloader/dsh-taskboard/issues/19)，@heptaspirit 报告）**：better-sidebar 在视口右上角钉有「展开底部面板 / 展开侧边栏」常驻按钮簇（z-index 45 浮层，占视口右边 10~70px、纵向与中栏顶带重合），它对 DSH 原生会话头的避让契约（右栏收起时 header `padding-right:78px`）在看板激活时失效——看板隐藏了该会话头并把自己的工具条放进同一条顶带，右端控件（筛选 chip、设置/诊断/导入导出、版本号）沉到按钮簇下面，窗口越窄挤进角落的控件越多。修复：镜像 better-sidebar 自己的避让契约——看板激活且其右栏收起（`body[data-dsh-sidebar-collapsed]`）时，工具条右侧预留 62px（70px 簇足迹 + 8px 间隙 − 16px 看板自身 padding），作用于全部换行行，任何窗口宽度下工具条内容都不再进入簇区；未安装 better-sidebar 或其右栏展开时规则零生效，纯 CSS 无 JS 开销

**English:**

- **Fix: the board toolbar's right-side controls overlapped by dsh-better-sidebar's persistent corner toggle cluster ([#19](https://github.com/cloader/dsh-taskboard/issues/19), reported by @heptaspirit)**: better-sidebar pins its "expand bottom panel / expand sidebar" cluster at the viewport's top-right corner (a z-index 45 overlay spanning 10-70px from the right edge, vertically coinciding with the center column's top band); its yield contract for DSH's own session header (`padding-right: 78px` while the right panel is collapsed) goes moot when the board is active — the board hides that header and puts its toolbar into the same top band, whose right end (filter chips, settings/diagnostics/import-export, the version pill) sinks beneath the cluster, worsening as the window narrows. Fix: mirror better-sidebar's own yield contract — while the board is active AND its right panel is collapsed (`body[data-dsh-sidebar-collapsed]`), the toolbar reserves 62px on its right (70px cluster footprint + 8px gap − 16px board padding), applied to every wrapped row so no toolbar content enters the cluster zone at any window width; with better-sidebar absent or its panel open the selector never matches — pure CSS, zero JS cost

### 0.6.4

- **修复：client 激活早于 locale 服务时界面语言被永久定型为英文（[#16](https://github.com/cloader/dsh-taskboard/issues/16)，@imroc 报告并验证方案）**：taskboard client 零依赖、先于 `dsh-client-locale` 激活，`initI18n` 拿不到服务时的一次性回退检测撞上服务端渲染的静态 `<html lang="en">`，此后无重试。修复：无服务分支增加「迟挂载」——MutationObserver 监听 `<html lang>` 变化即时重新检测发布（locale 运行时激活同步 lang 后立即跟随），并以 250ms×8 轮询重试 `ctx.get('locale')`、服务出现即正常订阅接管；dispose 全量拆除

**English:**

- **Fix: the board language froze to English when the client activated before the locale service ([#16](https://github.com/cloader/dsh-taskboard/issues/16), reported and fix verified by @imroc)**: the taskboard client has zero service deps and activates BEFORE `dsh-client-locale` provides; the one-shot fallback detection in `initI18n` then hit the server-rendered static `<html lang="en">` and never retried. Fix: a LATE ATTACH on the no-service path — a MutationObserver on `<html lang>` re-detects and publishes the moment the locale runtime syncs it, and a 250ms×8 poll retries `ctx.get('locale')`, attaching (and subscribing to) the real service as soon as it exists; dispose tears everything down

### 0.6.3

- **并列多仓库工作空间的 Worktree 镜像模式**
  - Worktree 隔离升级为「任务镜像」：自动发现工作区内的并列 git 仓库（根仓库 + 有界扫描嵌套仓库，深度 ≤3、上限 8 个、60s 缓存），每个仓库各自建立同名任务分支的 worktree，按其在工作区中的相对路径挂进 `<项目>/.dsh-worktrees/<任务ID>/`，形成结构同构的任务镜像
  - 每仓库独立的提交证据（commits / 未提交修改 / diff 统计）与合并：详情页「合并」按仓库顺序逐个 `--no-ff` 合并，一个仓库冲突不阻断其他仓库，系统评论与弹窗按仓库汇总结果（✓ 已合并 / ⟲ 无新提交 / ✗ 失败原因）
  - 部分失败不破界：某仓库镜像准备失败仅将其从镜像中剔除并在执行引导中标注「禁改」，首个（根）仓库失败仍整体降级原目录执行；仓库数超上限整体降级并注明原因
  - Diff 查看器支持 `?repo=` 按仓库查看：镜像 worktree 优先，回落该仓库主检出；任务镜像清理（删 worktree / 物理清除 / 孤儿清理）聚合所有仓库的未提交检查后「先子后根」删除，任一仓库有未提交修改则整体拒绝
  - 任务记录新增 `branches`（各仓库分支 pin）与执行记录 `repos`（各仓库证据），纯附加字段——单仓库工作区行为、账本格式、旧数据完全不变
  - 不支持 git submodule / linked worktree 形态的嵌套目录（发现阶段跳过）
  - 镜像清理与证据的评审修复：根镜像的 dirty 检查/证据采集/合并 clean 检查现在豁免镜像结构性噪声（嵌套子镜像的 untracked 目录与 gitlink 漂移 `M 子仓`）——此前真实 git 下已全部提交的镜像仍被判 dirty，三条清理路由永远拒绝、settle 证据永远显示有未提交修改、容器工作区（根仓库以 gitlink 跟踪子仓）根分支无法合并；镜像删除修正为真正的「先子后根」并在聚合预检查通过后对根镜像以豁免+force 移除；新增真实 git 端到端集成测试（`tests/mirror-real-git.spec.ts`）覆盖整条闭环
  - DSH STORE 复检修复：`dsh.compatibility.dshReleases` 兼容矩阵扩展至 0.1.2-alpha 线（0.1.2-alpha.2 / alpha.3 / alpha.4 逐项声明 `compatible`），解除「最新 3 个官方版本无兼容结论」的暂时下架（[DSH-Store#321](https://github.com/AI-Scarlett/DSH-Store/issues/321)）；三个版本均以一次性 Profile 实测通过——独立 DSH_HOME 安装对应 dsh 版本 + link 挂载本插件 → 无头启动 `dsh web` → `/dsh-taskboard/state`、`/dsh-taskboard/workspaces` 探活 HTTP 200 → 卸载
  - 表单镜像徽章与纯容器工作区修复：新建任务表单的 Worktree 隔离选项在多仓库工作区显示「将自动整区镜像 N 个仓库」提示（workspaces 路由新增 `repoCount`）；工作区可用性判定从「根目录是 git 仓库」扩展为「根仓库或扫描到并列嵌套仓库」——纯容器工作区（根非仓库、只有并列子仓）不再被误标「非 git 仓库」而禁用 worktree 选项（host 端 prepareMirror 本就支持该形态）；看板设置默认隔离的 worktree 说明补充多仓库自动镜像

**English:**

- **Worktree mirror mode for parallel multi-repo workspaces**
  - Worktree isolation becomes a whole-workspace task mirror: the plugin discovers every parallel git repository in the workspace (root repo plus a bounded nested scan — depth ≤3, capped at 8 repos, 60s cache) and prepares one worktree per repo on the same task branch, mounted at its relative path under `<project>/.dsh-worktrees/<taskId>/`
  - Per-repo commit evidence (commits / dirty files / diff stats) and merging: the detail-page merge runs `--no-ff` per repo sequentially — one repo's conflict never blocks the others; the system comment and the alert summarize per-repo outcomes (✓ merged / ⟲ nothing to merge / ✗ failed)
  - Partial failure never blurs the boundary: a repo whose mirror preparation fails is dropped from the mirror and marked do-not-touch in the session framing; a failing first (root) repo still degrades the whole run; exceeding the repo cap degrades with a readable note
  - The diff viewer accepts `?repo=` per repo (mirror worktree first, falling back to that repo's main checkout); mirror cleanup (worktree-remove / purge / orphan cleanup) aggregates dirty checks across ALL repo worktrees and removes children before the root — any dirty repo refuses everything
  - Additive records only: `TaskRecord.branches` and `ExecutionRecord.repos` are new optional fields — single-repo workspaces keep byte-identical behavior, ledger format, and old data
  - Nested directories in submodule / linked-worktree form (.git as a file) are skipped by discovery
  - Review fixes for mirror cleanup and evidence: the root mirror's dirty checks, evidence collection, and merge clean-check now EXEMPT mirror-structural noise (untracked nested child worktrees and gitlink drift `M sub-repo`) — on real git a fully committed mirror still read as dirty, every cleanup route refused forever, settlement evidence always showed phantom uncommitted changes, and container workspaces (root repo tracking sub-repos as gitlinks) could never merge the root branch; mirror removal is now genuinely children-first and force-removes the root through that exempted noise once the aggregated real-dirty check has passed; a new real-git end-to-end integration test (`tests/mirror-real-git.spec.ts`) covers the whole loop
  - DSH STORE recheck fix: the `dsh.compatibility.dshReleases` matrix now covers the 0.1.2-alpha line (0.1.2-alpha.2 / alpha.3 / alpha.4 each declared `compatible`), clearing the "no compatible verdict for the latest 3 official releases" temporary unlisting ([DSH-Store#321](https://github.com/AI-Scarlett/DSH-Store/issues/321)); all three verified on disposable profiles — per-version install with an isolated DSH_HOME + link-mounted plugin → headless `dsh web` → `/dsh-taskboard/state` and `/dsh-taskboard/workspaces` probed at HTTP 200 → uninstalled
  - Form mirror badge + pure-container fix: the create-task form's worktree option now shows an "automatically mirrors N repos" note on multi-repo workspaces (the workspaces route gains `repoCount`); workspace availability widens from "the root is a git repo" to "a root repo OR any parallel nested repo" — pure-container workspaces (root not a repo, parallel sub-repos only) are no longer mislabeled non-git with the worktree option locked away (prepareMirror has supported that shape all along); the board-settings worktree hint mentions the auto-mirror

### 0.6.2

- **修复：DSH STORE 收录的两个确定性阻断（[DSH-Store#321](https://github.com/AI-Scarlett/DSH-Store/issues/321)）**
  - client 打包开启压缩（rolldown minify）：wrap 后 `lib/client.js` 从 320,851 字节降至 203,793 字节，重新低于 DSH STORE 单文件 262,144 字节（256 KiB）审核上限，解除「更新暂缓」
  - `package.json` 新增 `dsh.compatibility.dshReleases` 逐版本兼容声明（`0.1.1-rc.2: compatible`；`0.1.0-rc.8` / `0.1.1-rc.1: unknown`），并声明 `engines.node >=22`，解除「兼容性暂时下架」
  - 新增 `tests/client-size-budget.spec.ts` 体积预算测试：client 产物超出 256 KiB 上限减 16 KiB 预算线即测试失败，防止未来增长无声撞线
  - 无功能变化，纯构建配置与清单整改

**English:**

- **Fix: the two deterministic blockers to the DSH STORE listing ([DSH-Store#321](https://github.com/AI-Scarlett/DSH-Store/issues/321))**
  - The client bundle is now minified (rolldown minify): the wrapped `lib/client.js` shrinks from 320,851 to 203,793 bytes, back under DSH STORE's 262,144-byte (256 KiB) per-file review bound — clearing "update deferred"
  - `package.json` now declares per-release `dsh.compatibility.dshReleases` (`0.1.1-rc.2: compatible`; `0.1.0-rc.8` / `0.1.1-rc.1: unknown`) plus `engines.node >=22`, clearing "compatibility unlisted"
  - New `tests/client-size-budget.spec.ts` size-budget test fails the suite whenever the client artifact exceeds the 256 KiB bound minus a 16 KiB headroom, so future growth cannot silently re-trip the gate
  - No functional changes; build configuration and manifest remediation only

### 0.6.1

- **修复：`/` 快捷补全弹层被任务弹窗滚动容器裁剪**
  - 弹层改为 portal 到 document.body 并以 fixed 定位锚定输入框的视口矩形，滚动容器再也不会裁掉命令列表
  - 优先向上展开，上方空间不足自动下翻；贴边时收拢最大高度，由列表内部滚动兜底
  - 弹层打开期间跟随滚动与窗口缩放实时重定位（捕获阶段监听，覆盖表体内部滚动）
- **修复：键盘 ↑/↓ 选择补全项时列表不滚动**
  - 高亮项越出可视区时自动滚动列表使其完整可见（含首尾 wrap-around 跳变）
  - 直接调整列表自身 scrollTop，不用 scrollIntoView，避免连带滚动弹层后面的模态表体

**English:**

- **Fix: the `/` completion popup was clipped by the task-modal scroll container**
  - The popup now portals to document.body, fixed-positioned from the textarea's viewport rect — the scrollable form body can no longer clip the command list
  - Opens above by preference and flips below when the top is tight; clamps its max height at the edges with the list scrolling internally
  - Repositions live while open on scrolling and viewport resizes (a capture-phase listener covers the modal body's own scrolling)
- **Fix: arrow-key selection did not scroll the completion list**
  - The keyboard-highlighted item is scrolled fully into view automatically, including wrap-around jumps
  - Adjusts the list's own scrollTop directly instead of scrollIntoView, which would also scroll the modal body behind the popup
### 0.6.0

- **任务弹窗左右双栏宽屏布局、输入框 / 快捷补全与执行权限选择： [@jw5555555555](https://github.com/jw5555555555)（[#14](https://github.com/cloader/dsh-taskboard/pull/14)）**
  - 新建/编辑弹窗升级为左右双栏宽屏布局（左栏核心字段与执行配置、右栏描述与执行 Prompt）
  - 描述与 Prompt 输入框支持输入 `/` 快捷补全 Slash 命令与 Agent 技能（↑↓ 选择、Enter/Tab 确认、Esc 关闭，宿主动态发现的命令技能与内置清单合并）
  - 新增任务级「执行权限」三档选择（📁 可写入工作区 / 🔒 仅可查看 / ⚡ 完全权限），看板设置同步新增默认执行权限，卡片与详情页显示权限徽章
  - 描述与 Prompt 中的 Markdown 图片渲染为可点击缩略图并支持灯箱放大
  - 修复模型列表发现（运行时缺失时回落宿主 API）
  - 会话自动同步过滤子代理会话，避免子会话误建卡
- **界面中英双语，跟随 DSH 语言设置**
  - 看板全部界面文案（列头 / 卡片 / 详情 / 表单 / 模板 / 导入导出 / 设置 / 诊断 / 侧边栏入口）接入 DSH locale 服务，「设置 → 通用设置 → 语言」切换 zh/en 即时生效（无需刷新）
  - 语言偏好由 DSH 统一存储（settings.yaml 的 locale.preference），插件自身不新增任何配置
  - 无 locale 服务的部署按浏览器语言自动降级（中文环境 zh，其余 en）
  - 新增 src/client/i18n/（zh/en 双语字典 + 轻量适配器 + useT hook），labels 枚举文案改为键映射
  - 字典键集中英强制一致（编译期类型 + 单测 + 源码扫描三重校验）
  - 顺带修正 PLUGIN_VERSION 与 package.json 的版本漂移（0.5.4 → 0.5.5）

**English:**

- **Two-column wide task form, `/` slash completion and execution-permission picker: [@jw5555555555](https://github.com/jw5555555555) ([#14](https://github.com/cloader/dsh-taskboard/pull/14))**
  - The create/edit modal becomes a two-column wide layout (core fields and execution config on the left, description and execution prompt on the right)
  - The description and prompt inputs gain `/` slash autocomplete for slash commands and agent skills (↑↓ navigate, Enter/Tab pick, Esc close; host-discovered commands/skills merge over the built-in list)
  - New per-task three-way "execution permission" picker (📁 workspace write / 🔒 read-only / ⚡ full access) plus a default-permission board setting, with permission badges on cards and the detail panel
  - Markdown images in description/prompt render as clickable thumbnails with a lightbox
  - Fixes model-catalog discovery (falls back to the host API when the runtime face is missing)
  - Session auto-sync now filters out subagent sessions to avoid spurious cards
- **Bilingual UI following the DSH language setting**
  - All board copy (columns / cards / detail / form / templates / import-export / settings / diagnostics / sidebar entry) now consumes the DSH locale service — switching zh/en under "Settings → General → Language" applies live without a reload
  - The preference stays stored by DSH itself (locale.preference in settings.yaml); the plugin adds no settings of its own
  - Deployments without the locale service fall back to the browser language (zh on Chinese browsers, en otherwise)
  - Adds src/client/i18n/ (zh/en dictionaries + a thin adapter + a useT hook); labels.ts becomes enum key maps
  - zh/en key parity enforced three ways (compile-time types, unit tests, a source scan)
  - Also fixes the PLUGIN_VERSION drift against package.json (0.5.4 → 0.5.5)

### 0.5.5

- **外部工作区会话自动同步看板： [@jw5555555555](https://github.com/jw5555555555)（[#13](https://github.com/cloader/dsh-taskboard/pull/13)）**：看板「设置」新增「自动同步工作区会话」开关（出厂默认关闭）——开启后，工作区直接新建的会话自动在看板生成任务卡片：按会话工作目录（cwd）映射到对应项目，取首条用户消息与会话标题作为任务的描述与标题；运行中自动进入「进行中」并绑定会话 ID（卡片可一键跳转），执行成功自动流转「待验收」并生成系统评论，异常退回「待办」；自动过滤看板自身创建的内部执行会话防止重复建卡；多轮续跑延续同一张卡片

**English:**

- **Sync external workspace sessions onto the board: [@jw5555555555](https://github.com/jw5555555555) ([#13](https://github.com/cloader/dsh-taskboard/pull/13))**: board settings gain an "auto-sync external sessions" toggle (off by default) — once enabled, sessions created directly in a workspace spawn task cards automatically: the project is resolved from the session's cwd, and the first user message plus the session title become the task's description and title; running sessions enter In Progress with the session ID bound (cards gain one-click jump), successful turns settle into In Review with a system comment, failures return to Todo; the board's own internal execution sessions are filtered out to avoid duplicate cards; multi-turn continuations keep the same card

### 0.5.4

- **看板卡片与任务详情一键跳转执行会话： [@jw5555555555](https://github.com/jw5555555555)（[#11](https://github.com/cloader/dsh-taskboard/pull/11)）**：卡片元数据行新增「🤖 会话ID ↗」按钮、详情页顶部新增「🤖 跳转会话 ↗」按钮、持有者 Chip 可点击——进行中优先、其次最近一次执行对应的会话一键直达（看板自动收起）；已归档 / 已删除 / 会话服务不可用分别给出明确提示
- **新建任务记住上次选用的模型，支持设置思考强度： [@jw5555555555](https://github.com/jw5555555555)（[#11](https://github.com/cloader/dsh-taskboard/pull/11)）**：create 模式自动带出上次的模型与思考强度（模板预填与编辑不受影响）；模型可固定思考强度（reasoningEffort，如 low/medium/high），随执行会话下发；支持思考强度的模型从 DSH 模型目录读取可用档位
- **列内排序新增「按标题」： [@Amoss-1](https://github.com/Amoss-1)（[#4](https://github.com/cloader/dsh-taskboard/pull/4)）**：数字感知比较，数字前缀按真实数值排序（`01 < 02 < 10 < 90`，字符串比较会把 `10` 排到 `02` 前）；排序选择随视图状态持久化
- 界面细节：下拉 / 输入框适配明暗主题（DSH 主题变量 + color-scheme）；模板管理弹窗布局优化

**English:**


- **One-click session jump from the card & task detail: [@jw5555555555](https://github.com/jw5555555555) ([#11](https://github.com/cloader/dsh-taskboard/pull/11))**: a "🤖 sessionId ↗" button on cards, a "🤖 Jump to session" button on top of the detail panel, and a clickable holder chip — straight to the running (or most recent) execution's session (the board collapses over it); archived / deleted / unavailable sessions each get distinct notices
- **New-task form remembers the last model, with reasoning-effort support: [@jw5555555555](https://github.com/jw5555555555) ([#11](https://github.com/cloader/dsh-taskboard/pull/11))**: create mode brings back the last chosen model and effort (template prefill and editing are unaffected); a model can pin a reasoning effort (e.g. low/medium/high) passed down to the execution session; reasoning-capable models read their available efforts from the DSH model catalog
- **Column sort gains "by title": [@Amoss-1](https://github.com/Amoss-1) ([#4](https://github.com/cloader/dsh-taskboard/pull/4))**: numeric-aware comparison keeps numeric prefixes in true numeric order (`01 < 02 < 10 < 90` — plain string comparison would put `10` before `02`); the choice persists with the rest of the view state
- Interface polish: selects and inputs adapt to light/dark themes (DSH theme variables + color-scheme); template manager dialog layout improvements

### 0.5.3

- **执行 Prompt 改为追加式**：自定义 Prompt 不再整体替换开场指令——实际发给执行会话的是「标题+任务描述+Prompt」，写在描述里的背景不再被漏掉；新建/编辑表单文案与 `taskboard_create` 工具描述同步更新
- **新增内置「新增功能」模板**：排在「Bug 修复」之前——标题前缀「新增：」，按「明确需求要点 → 实现 → 补测试 → 跑套件」四步走，自带三项验收清单
- **「Bug 修复」模板首行改为「修复以上问题并按序交接」**：描述现在先于 Prompt 送达，「以上」才指得住

**English:**


- **The execution prompt is now append-style**: a custom prompt no longer replaces the opening instructions wholesale — the session receives "title + description + prompt", so context written in the description is no longer dropped; the create/edit form copy and the `taskboard_create` tool description were updated to match
- **New built-in "New feature" template**: placed before "Bug fix" — title prefix "New:", four steps (clarify requirements → implement → add tests → run suites), with a three-item acceptance checklist
- **"Bug fix" template first line now reads "fix the issues above"**: the description now reaches the session before the prompt, so "above" is the right pointer

> 📜 For the complete history of earlier versions, see [changelog.md](changelog.md) (in Chinese).

### 0.5.2

- **支持 DSH Desktop 非兼容模式下侧栏没有「任务看板」入口、看板也打不开的问题（[#6](https://github.com/cloader/dsh-taskboard/issues/6)）**：
- 支持 DSH Desktop V2.0.3 非兼容模式下侧栏没有「任务看板」入口、看板也打不开的问题
- 侧栏入口换上新图标：更直观的三列看板样式
- 新增非兼容模式的回归测试（共 199 项）

**English:**


- **Fixed the missing "Task Board" sidebar entry — and the board that wouldn't open — in DSH Desktop's non-compat mode**: the plugin only recognized the previous two interface generations, and the Desktop's new shell rebuilt the whole layout skeleton, so the entry never found its footing and kept retrying in the background forever. All three shell generations (browser, compatibility mode, non-compat mode) now show the entry and the board properly
- New sidebar icon: a more intuitive three-lane kanban style
- Added regression coverage for non-compat mode (199 cases in total)

### 0.5.1

这一版主要来自一次全面的代码体检：看板更防手滑、更稳，行为上有几处小变化。

- **详情页不再「串卡」**：以前在任务 A 点开「确认清除」后再点开任务 B，B 会直接停在待确认状态，手快就误删了。现在每次打开详情页都是干净状态
- **按钮防连点**：「创建任务」「立即执行」「复制」这些按钮在提交过程中会变灰。以前手快双击会建出两张一样的卡，甚至同时启动两个执行会话白烧 token
- **DSH 重启后马上能正常查板**：以前刚重启的几秒里 AI 查到的是一块空板，可能照流程重复建卡；现在不会了
- **归档的任务真正封存**：以前归档后还能从部分入口继续编辑、评论；现在彻底只读
- **新建任务只能落在 待规划 / 待办**：想开工请正常认领，不会再出现一张没有归属人的「进行中」
- **取消已结束的任务会给明确提示**：以前对已经跑完的任务点「停止」显示取消成功，其实什么都没发生；现在会如实告诉你没取消成
- **执行报告可以补交**：会话结束了才发现忘交报告？现在还能补上（限自己名下最近一次成功执行的任务）
- **复制长标题任务不再报错**：标题太长会自动截断再加（副本）后缀
- **编辑任务不再被偷偷改设置**：以前打开编辑器再保存，会把「跟随部署默认预设」悄悄固化成具体值；现在保持原样
- 内部质量：定时调度出错只记日志不再惊动整个进程、一批测试与构建卫生改进

**English:**


This release comes mostly from a comprehensive code health pass: the board is harder to misuse and steadier, with a few small behavior changes.

- **Detail panel no longer leaks state across cards**: previously, opening "confirm clear" on task A and then opening task B left B sitting in the pending-confirmation state — one fast click deleted things. Every detail-panel open now starts clean
- **Double-click protection**: "Create task", "Run now", "Copy" and friends gray out while submitting. Previously a quick double-click created duplicate cards or launched two concurrent execution sessions burning tokens
- **Board queries correct immediately after a DSH restart**: during the first seconds after restart, AI agents could see an empty board and dutifully re-create cards; fixed
- **Archived tasks are truly sealed**: archived tasks could still be edited/commented through some entry points; now fully read-only
- **New tasks can only land in Backlog or Todo**: start work by claiming properly — no more owner-less "In Progress" cards appearing out of nowhere
- **Stopping an already-finished execution reports honestly**: clicking "Stop" on a finished run used to claim success while doing nothing; now it tells you the truth
- **Execution reports can be submitted late**: realized the report was forgotten after the session ended? You can still submit (limited to your own most recent successful execution on that task)
- **Duplicating long-titled tasks no longer errors**: over-long titles are truncated with a "(copy)" suffix before creation
- **Editing no longer silently pins settings**: saving the editor used to freeze "follow deployment default preset" into a concrete value; it now stays as-is
- Internal quality: scheduler errors log instead of crashing the process, plus a batch of test and build-hygiene improvements

### 0.5.0

- **新增「看板设置」**：看板顶栏多了个「🛠 设置」按钮，可以选择新建任务默认怎么执行——在独立分支里隔离着干，或者直接在项目文件夹里干。保存后，新建的任务都按这个来；已经建好的任务不受影响
- **新建任务默认改为「直接在项目文件夹执行」**：以前新任务默认会在独立分支里执行，现在默认不开分支、直接在项目文件夹干活。习惯分支隔离的团队，到「🛠 设置」里改回来就行
- **导出按钮合并成一个**：原来的「⬇ JSON」「⬇ CSV」两个按钮合并成一个「⬇ 导出」，点开再选要哪种格式
- 新建任务时不再记住上一次的隔离选择，统一跟着「看板设置」走

**English:**


- **Board Settings added**: a "🛠 Settings" button appears in the board toolbar letting you choose the default execution mode for new tasks — isolated in a dedicated branch, or directly in the project folder. Saving applies to all newly created tasks; existing tasks are untouched
- **Default for new tasks changed to "run directly in the project folder"**: new tasks used to default to branch isolation; they now skip branching and work in the project folder. Teams preferring branch isolation can flip it back in "🛠 Settings"
- **Export buttons merged**: "⬇ JSON" and "⬇ CSV" merged into one "⬇ Export" — click and choose the format
- The create form no longer remembers the previous isolation choice; it follows Board Settings uniformly

### 0.4.5

- **移除 0.4.4 引入的「每 2 秒自动检查样式」机制**：上一版给样式表打的归属标记已经从根上解决了误删问题——其他插件更新时不会再删看板的样式，周期性检查只是多余的保险。现在去掉这个常驻的后台定时器，页面少一份轮询；防掉样式的效果不变（归属标记仍在，本插件自己热更新后也会重新挂回样式）
- 对使用者无任何可见变化，纯粹是内部做减法

**English:**


- **Removed the "style check every 2 seconds" mechanism introduced in 0.4.4**: the style ownership marker from the previous release fixed the accidental-deletion problem at its root — other plugins updating no longer remove board styles, making the periodic watchdog redundant insurance. The resident background timer is gone (one less poller on the page); anti-style-loss behavior unchanged (ownership marker remains, and the plugin re-attaches styles after its own hot reload)
- No visible change for users — pure internal subtraction

### 0.4.4

- **修复看板偶尔突然掉样式的问题（[ #3](https://github.com/cloader/dsh-taskboard/issues/3)）**。排查结论：浏览器里其他插件在后台热更新时，会按"样式归属"做清理，而看板自己的样式表没有归属标记，被误当成别的插件的样式连带删掉了。本次修复后：
  - 看板的样式表明确打上了自己的归属标记，其他插件更新时不会再误删它
  - 看板每 2 秒自动检查一次样式是否完好，即便被误删也会立刻自动恢复——以后遇到掉样式，最多闪一下就自动修好，不用再刷新页面
- 新增回归测试：样式归属标记生效、误删后 2 秒内自动恢复、样式不会重复注入

**English:**


- **Fixed styles occasionally vanishing from the board ([#3](https://github.com/cloader/dsh-taskboard/issues/3))**. Root cause: other plugins hot-reloading in the background perform cleanup by "style ownership," and the board's stylesheet carried no ownership marker, so it was mistaken for someone else's and removed. After this fix:
  - The board stylesheet carries an explicit ownership marker and survives other plugins' updates
  - The board checked its stylesheet every 2 seconds and self-healed instantly even if removed — at worst a flicker, no page refresh needed
- Added regression tests: ownership marker present, auto-recovery within 2s after deletion, no duplicate injection

### 0.4.3

- **修复折叠侧边栏时入口不收成纯图标（用户反馈）**：收起侧边栏后，shell 把侧栏收成 36×36 图标轨道（layout frame 出现 `data-sidebar-collapsed` 属性、侧栏根节点切换 CSS-Module `*_collapsed` 哈希类），而看板入口仍保持全宽——图标、「任务看板」文字、右侧计数角标挤在窄轨里。修复：折叠信号下入口镜像原生轨道几何（36×36、居中、与原生 newSession 折叠态同款间距），隐藏文字与角标，图标 14→16px 保证可读；双信号选择器（`[data-sidebar-collapsed]` 与 `[class*="_collapsed"]`）沿用 0.4.2 双选择器原则，新旧 shell 通吃；展开态完全不受影响，`aria-label` 保留无障碍提示
- 回归测试：断言两组折叠选择器与 36px 轨道几何都注入样式表、shell 真实产生的 `hHd-Xa_collapsed` 类名命中选择器模式（150 项）
- README 按 dsh.market 五维评分体系重构：新增目录 / 环境要求 / 快速开始（含完整 agent 工作流示例）/ Agent 工具参考表 / 安全 / 配置与数据 / 常见问题；仓库元数据补 homepage 与 topics

**English:**


- **Fixed the sidebar entry not collapsing to a bare icon when the sidebar collapses (user report)**: collapsed shells reduce the sidebar to a 36×36 icon rail (`data-sidebar-collapsed` on the layout frame, root node switching to CSS-module `*_collapsed` hashed classes) while the board entry stayed full width — icon, label, and counter crammed into the narrow rail. Fix: under collapse signals the entry mirrors native rail geometry (36×36, centered, same spacing as the native collapsed newSession tile), hiding text and badge and bumping the icon 14→16px for legibility; dual-signal selectors (`[data-sidebar-collapsed]` and `[class*="_collapsed"]`) continue the 0.4.2 dual-selector principle, covering old and new shells; expanded state untouched; `aria-label` retained for accessibility
- Regression tests: both collapse selector groups and the 36px rail geometry verified injected; the shell's actual `hHd-Xa_collapsed` class name matches the selectors (150 cases)
- README restructured around the dsh.market five-dimension rubric: added table of contents / prerequisites / quick start (with a full agent workflow example) / agent tool reference table / safety / configuration & data / FAQ; repository metadata gained homepage and topics

### 0.4.2

- **修复 DSH Desktop 上看板不出现（用户反馈：入口能点、后端正常，但中间看板无变化）**：当前 DSH Desktop 的 Web shell（`dsh-client-ui-layout`）已完全移除 `data-pane` 属性，中间列改用 CSS Module 哈希类名（`pI_x6G_centerCol`）——而看板挂载选择器写死 `[data-pane="conversation"]`，`querySelector` 永远落空，看板容器从未创建（侧栏入口正常，是因为它一直有 `[class*="sidebarCol"]` 兜底）。修复：挂载选择器与隐藏规则双兼容 `'[data-pane="conversation"], [class*="centerCol"]'`（新旧 shell 通吃，与侧栏入口同款兜底策略）；`.dsh-atb-view` 以 `height:100%` 撑满列容器，不依赖列内部结构
- 回归测试：构造无 `data-pane`、哈希类名 `centerCol` 的 Desktop shell DOM——看板容器正确创建于列内、隐藏规则双选择器齐备

**English:**


- **Fixed the board never appearing on DSH Desktop (user report: entry clickable, backend healthy, center column unchanged)**: the current DSH Desktop web shell (`dsh-client-ui-layout`) dropped `data-pane` attributes entirely, using CSS-module hashed classes instead (`pI_x6G_centerCol`) — while the board's mount selector hardcoded `[data-pane="conversation"]`, so `querySelector` always missed and the container was never created (the sidebar entry worked because it always had a `[class*="sidebarCol"]` fallback). Fix: mount selector and hide rule now accept both `'[data-pane="conversation"], [class*="centerCol"]'` (old and new shells, same fallback strategy as the sidebar entry); `.dsh-atb-view` fills the column with `height:100%`, independent of inner structure
- Regression tests: a Desktop-shell DOM without `data-pane` but with the hashed `centerCol` class — container created inside the column, both hide-rule selectors present

### 0.4.1

- **修复侧栏入口点击竞态（用户反馈）**：部分 shell 的 DOM 里，任务看板侧栏入口被插在 class 含 `newSession` 的容器内部——点击入口时，看板的全局捕获监听器（「点侧栏会话/新会话让位」语义）先 `closeBoard`，入口自身的 `toggleBoard` 再翻回来，表现为**看板一开就闪关、或入口按钮关不掉**。修复：捕获监听器先按 `closest('[data-dsh-atb-entry]')` 整体豁免入口子树（比给选择器加 `:not()` 更稳——`:not()` 只排除元素自身匹配，挡不住入口嵌在带类祖先容器内的形态）；真会话行/新会话按钮的让位语义不变。顺带加固 `newSessionButton()` 锚点扫描排除自身入口，杜绝自愈重插时锚点自引用
- 回归测试：构造「入口位于 newSession 容器内」的竞态形态 DOM——点击入口开/关 toggle 正常；点真新会话按钮仍让位

**English:**


- **Fixed a click race on the sidebar entry (user report)**: in some shells the board entry ends up nested inside the container whose class contains `newSession` — clicking it, the board's global capture listener ("yield the view when a session/new-session is clicked") ran `closeBoard` first, then the entry's own `toggleBoard` flipped it back, manifesting as **the board flashing shut on open, or the entry refusing to close it**. Fix: the capture listener exempts the entry subtree wholesale via `closest('[data-dsh-atb-entry]')` (steadier than a `:not()` clause, which only excludes self-matches and can't guard against ancestor nesting); genuine session rows and the new-session button keep their yield semantics. Also hardened `newSessionButton()` anchor scanning to exclude the entry itself, eliminating self-referencing anchors during self-heal re-insertion
- Regression tests: DOM reproducing the "entry nested in a newSession container" shape — open/close toggling normal; genuine new-session clicks still yield

### 0.4.0

**验收效率包——把「人验收」环节在看板内闭环：**

- **验收清单 DoD**：任务模型新增 `checklist`（≤30 项 × 200 字，勾选人/时间/证据 note 全程留痕）。建卡表单整组编辑（编辑保留勾选状态与证据）；agent 侧新工具 `taskboard_checklist`（add 增补 / check 勾选附证据 / uncheck 重开，代码闸：勾选永远不等于完成）；执行开场框架行注入清单并下达「完成一项勾一项」纪律；待验收卡片与详情未完成项红色高亮，「✓ 完成」在有未勾项时二次确认并显示数量
- **结构化执行报告**：执行记录新增 `report { summary, changedFiles, checks, artifacts, risk }`；agent 收尾用新工具 `taskboard_execution_report` 提交——按「调用会话 + 运行中执行」定位挂载（agent 无需知道执行 id，重复提交覆盖）；待验收详情页分栏渲染（摘要 / 改动文件 / 自验 / 产物 / 风险）；开场交接协议更新为「报告 → 评论 → 移待验收」三步
- **JSON 导入**：`validateLedgerImport` 纯函数逐卡校验分类（新增 / 覆盖 / 无效+原因，文件内重复 id 拒绝；schemaVersion 不符明确报错；导入时残留 `running` 执行标记为失败——其结算守望已随源主机消亡）；`POST /import/preview` 干跑 + `POST /import` 提交（merge 按 id upsert；replace 整册替换前自动写 `ledger.backup-<ts>.json`）；GUI「⬆ 导入」弹窗全流程可视化，整册替换双重确认
- **任务模板**：host 侧 `templates.json` side file（首启播种内置 Bug 修复 / 发布检查 / 例行巡检）；「+ 新建任务 ▼」下拉选模板预填全部配置（含清单与 preset）；任务详情「⌗ 存为模板」；管理弹窗改名 / 删除 / 直接使用
- **Diff 查看器**：git face 新增 `showCommit` / `showPathDiff`（fail-soft，128KB / 2000 行封顶标注截断）；详情页隔离块的提交行与未提交修改文件行点击即懒加载展开 diff；worktree 已删时自动回落主仓
- 测试 116 → 145；`taskboard_get` 详情渲染清单与报告标记；复制任务携带清单

**English:**


**The acceptance-efficiency pack — closing the human-acceptance loop inside the board:**

- **DoD acceptance checklists**: the task model gained `checklist` (≤30 items × 200 chars, with checker / time / evidence note recorded throughout). Whole-group editing in the create/edit form (editing preserves tick states and evidence); new agent tool `taskboard_checklist` (add / check with evidence / uncheck — code gate: checking never completes); the opening frame injects the checklist with the "tick each item as you finish it" discipline; unchecked items highlight red on In Review cards and details, and "✓ Done" double-confirms showing the outstanding count
- **Structured execution reports**: executions gained `report { summary, changedFiles, checks, artifacts, risk }`; agents submit via new tool `taskboard_execution_report` — located by calling session + running execution (no execution id needed; resubmission overwrites); side-by-side rendering in the In Review detail panel; the opening hand-off protocol became three steps: report → comment → move to In Review
- **JSON import**: `validateLedgerImport` pure function classifies every card (added / overwritten / invalid + reason, duplicate ids within one file rejected; schemaVersion mismatch errors clearly; residual `running` executions marked failed on import — their settlement watchers died with the previous host); `POST /import/preview` dry-run + `POST /import` commit (merge upserts by id; full replace auto-writes `ledger.backup-<ts>.json` first); GUI "⬆ Import" dialog visualizes the whole flow with double confirmation for full replacement
- **Task templates**: host-side `templates.json` side file (seeded on first start with Bug fix / Release check / Routine inspection); the "+ New Task ▼" dropdown applies a template to pre-fill the entire form (checklist and preset included); "⌗ Save as template" in task detail; rename/delete/use-now in the management dialog
- **Diff viewer**: the git face gained `showCommit` / `showPathDiff` (fail-soft, capped at 128 KB / 2000 lines with truncation noted); clicking commit rows or uncommitted modified-file rows in the isolation block lazily expands diffs in-board; automatic fallback to the main repo once the worktree is gone
- Tests 116 → 145; `taskboard_get` detail renders checklist and report markers; duplicating a task carries the checklist

### 0.3.3

- **修复执行会话拿不到工具（非标准模式）**：0.3.0 起部署引入 preset 体系后，工具不再是全局注册，而是各 preset 组合在会话创建时挂载（GUI 建会话走 apiproxy 的 composeAgent → presets.mount）。我们的执行服务此前直接 agents.create，不挂任何组合 → 会话无工具。现对齐该链路：执行会话按 preset 组合创建，`agentPreset` 记入会话头
- **任务级 preset 字段**：创建任务时可选「执行模式（preset）」，默认预选部署默认 preset（本部署即标准模式）——即按你的决定「默认标准模式」；可切任意 preset（如梁神模式）或选「跟随部署默认」（不落字段，随部署默认变）；编辑随时可改（每轮执行现组合，无锁定）；复制任务携带；`taskboard_create` 增 `presetId` 参数；详情页显示 preset chip
- **坏 preset 防护**：preset 解析失败（不存在/损坏）→ 执行直接失败、原因写入执行记录、任务退回待办——不产出半组合会话（与 apiproxy 回滚语义一致）
- preset 目录用来自 `agentPreset.list` 连接 RPC（无 roster 或离线时下拉隐藏，行为回落到裸组合）；测试 111 → 116 项

**English:**


- **Fixed execution sessions getting no tools (non-standard modes)**: since 0.3.0 deployments gained the preset system, and tools stopped being globally registered — each preset composition mounts tools at session creation (GUI-created sessions go through apiproxy's composeAgent → presets.mount). Our executor called agents.create directly, mounting nothing → tool-less sessions. Now aligned with that path: execution sessions compose from the task's preset, and `agentPreset` is recorded in the session header
- **Per-task preset field**: task creation offers "execution mode (preset)", defaulting to the deployment default preset (standard mode on this deployment); switch to any preset or "follow deployment default" (field omitted, tracks deployment default); editable anytime (each round recomposes, no lock-in); duplicated tasks carry it; `taskboard_create` gains `presetId`; detail panel shows a preset chip
- **Broken-preset guard**: preset resolution failure (missing/corrupt) fails the execution outright, writes the reason to the execution history, and returns the task to Todo — no half-composed sessions (matching apiproxy rollback semantics)
- Preset options come from the `agentPreset.list` connection RPC (dropdown hidden when no roster or offline, falling back to bare composition); tests 111 → 116

### 0.3.2

- **修复 worktree 执行会话脱离项目组、工具不可用**：0.3.0–0.3.1 把执行会话 cwd 指向 worktree 子目录，而 DSH 的会话模型要求 cwd === 工作区根目录（全等）——子目录导致会话无法挂入项目组（显示「未分组」），且文件沙箱边界与相对路径解析全部失效（agent 无法创建文件）。现改回：会话 cwd = 项目根（分组、工具、沙箱完整可用），worktree 绝对路径与边界纪律（命令 workdir 指向 worktree、文件读写用绝对路径、禁改主工作区其它文件、提交到任务分支）在开场框架行中明确下达。git 隔离与证据采集不受影响

**English:**


- **Fixed worktree execution sessions leaving the project group with no tools**: 0.3.0–0.3.1 pointed the executing session's cwd at the worktree subdirectory, but DSH's session model requires cwd === workspace root (strict equality) — subdirectories left the session ungrouped with the file sandbox boundary and relative-path resolution broken (agents couldn't create files). Reverted: session cwd = project root (grouping, tools, sandbox fully functional), while the worktree absolute path and boundary discipline (commands use the worktree as workdir, file I/O via absolute paths, don't touch other files in the main working tree, commit to the task branch) are stated explicitly in the opening frame. Git isolation and evidence collection unaffected

### 0.3.1

- **↻ 续跑**：详情页新增「续跑」——保留现有 worktree 与分支原状（上次的提交和未提交修改都在），在其上继续执行；基线取 worktree 当前 HEAD，证据只统计本轮新增提交。默认「立即执行」仍为全新基线（重置分支到主区 HEAD）
- **同仓库 git 操作互斥**：同一仓库的建/删 worktree、合并、删分支在进程内串行执行，消除并发隔离执行之间的 index.lock 竞争
- **失败/取消也留证据**：turn 出错或用户停止时，已产生的提交与未提交修改照样采集进执行记录（原先只在成功结算时采集）——中断的半成品可凭记录判断是否续跑
- **执行记录证据封顶**：提交最多保留 50 条、未提交修改最多 100 行（均记录总数），超大改动不再撑爆每次全量重写的台账
- **合并空跑检测**：分支没有领先主工作区的新提交时直接提示「无需合并」，不再产生假的「已合并」系统评论
- **物理清除连带清理**：purge 任务前先检查 worktree——有未提交修改拒绝并列出文件；通过后连带删除 worktree 与任务分支
- **降级语义细化**：降级原因区分「git 不可用（未安装/不在 PATH）」与「当前项目不是 git 仓库」；降级运行的开场提示明确警告会话正在主项目目录工作（先 git status、改动集中、结束说明改动文件）
- **全新检出提示**：全新 worktree 的开场提示告知不含 node_modules/构建产物，构建测试前可能需重装依赖
- **诊断面板增强**：新增 gitignore 建议列表（git 项目未忽略 `.dsh-worktrees/` 一目了然，仍不自动修改）；「悬挂执行中」更名为「执行中」
- README 注明 Worktree 隔离是协作约定而非沙箱；测试 97 → 111 项

**English:**


- **↻ Resume**: "Resume" in the detail panel keeps the existing worktree and branch intact (last round's commits and uncommitted edits remain) and executes on top of them; the baseline becomes the worktree's current HEAD, and evidence counts only this round's new commits. Plain "Run now" still uses a fresh baseline (branch reset to the main tree's HEAD)
- **Same-repo git mutual exclusion**: worktree creation/removal, merges, and branch deletion on one repository serialize in-process, eliminating index.lock races between concurrent isolated executions
- **Evidence survives failure/cancellation**: on turn errors or user stops, commits already made and uncommitted edits are still collected into the execution history (previously collected only on successful settlement) — interrupted half-done work can be judged from the record for a possible resume
- **Evidence caps in execution history**: at most 50 commits and 100 lines of uncommitted changes per execution (totals recorded), so huge diffs no longer bloat the fully-rewritten-on-every-write ledger
- **Empty-merge detection**: merging a branch with no new commits ahead of the main working tree now says "nothing to merge" instead of producing a fake "merged" system comment
- **Physical purge cascades**: purging a task checks the worktree first — refuses with uncommitted changes and lists the files; on pass, deletes the worktree and task branch too
- **Finer degradation semantics**: reasons distinguish "git unavailable (not installed / not on PATH)" from "current project is not a git repository"; degraded runs warn in the opening prompt that the session works in the main project directory (run git status first, keep changes focused, list changed files when done)
- **Fresh-checkout hint**: openings on a brand-new worktree mention node_modules/build artifacts aren't there and dependencies may need reinstalling before building/testing
- **Diagnostics panel enhanced**: gitignore suggestions list (projects that haven't ignored `.dsh-worktrees/` at a glance; never auto-edited); "dangling in progress" renamed to "executing"
- README notes worktree isolation is a collaboration convention, not a sandbox; tests 97 → 111

### 0.3.0

- **Git Worktree 隔离执行（旗舰）**：并发执行互不污染代码，验收即审分支
  - 任务级隔离开关：新建表单「执行隔离」（默认 Worktree、记住上次选择；非 git 项目自动禁用并提示）；`taskboard_create` 增 `isolation` 参数；复制任务携带；首次执行前可改、开始后锁定
  - 执行链路：每次全新 worktree（`git worktree add --force` 到固定路径 `.dsh-worktrees/<任务ID>`，固定分支 `task/<标题>+<任务ID>`，标题清洗+截断、空标题回退纯 ID、改名不改分支）；执行会话 cwd 指向 worktree；开场框架行引导 agent 把改动提交到该分支
  - 结算采集：提交列表（hash+主题）、未提交修改警告、改动统计与文件数——「执行记录 ↔ commits 关联」并入本轮
  - 验收操作（详情页）：⇥ 合并（`--no-ff`，主区脏/冲突原样报告且自动 `merge --abort` 复原）、🗑 删除 worktree（有未提交修改拒绝，可选连分支删除）、保留分支退回继续修改
  - 安全规则：显式关闭 = 全程零 git 调用；非 git 项目 / git 不可用 / 超时全部自动降级原目录（isolationNote 注明原因，fail-soft：台账与执行永不因 git 失败而失败）；合并的干净检查豁免插件自有的 `.dsh-worktrees/` 目录；所有 git 操作带超时（查询 2s / 结构操作 15s）
  - host 新模块 `src/host/git.ts`：窄接口 GitFace（detect/prepare/collect/merge/remove/deleteBranch），exec 层可注入（测试零真 git）；workspaces 路由下发 git 检测结果（60s 缓存）；启动时对未忽略 `.dsh-worktrees/` 的项目提示 gitignore 建议（不自动改）
- **⚙ 健康诊断**：台账基本项（修订号/任务数/悬挂执行中）+ 遗留 worktree 列表（台账无主但目录存在）一键清理（未注册目录 fs 兜底，有未提交修改仍拒绝）
- `taskboard_get` 详情输出隔离与分支信息；测试 67 → 97 项

**English:**


- **Git worktree isolated execution (flagship)**: concurrent executions never pollute each other's code; acceptance reviews the branch
  - Per-task isolation toggle: "execution isolation" in the create form (default Worktree, remembers last choice; auto-disabled with a notice on non-git projects); `taskboard_create` gains `isolation`; duplicated tasks carry it; changeable until first execution, locked thereafter
  - Execution chain: every run gets a fresh worktree (`git worktree add --force` at the fixed path `.dsh-worktrees/<taskId>`, fixed branch `task/<title>+<taskId>` — sanitized/truncated titles, pure-ID fallback, renames never rename branches); the executing session's cwd pointed at the worktree; the opening frame steers the agent to commit onto that branch
  - Settlement collection: commit list (hash + subject), uncommitted-changes warning, change stats and file counts — "execution ↔ commits association" shipped in this round
  - Acceptance actions (detail panel): ⇥ Merge (`--no-ff`; dirty/conflicted main tree reported verbatim with automatic `merge --abort` restoration), 🗑 Delete worktree (refused with uncommitted changes, optional branch deletion), or keep the branch and send back for more edits
  - Safety rules: explicitly disabled = zero git calls throughout; non-git project / unavailable git / timeouts all degrade to in-place execution (reason in isolationNote, fail-soft: ledger and execution never fail because of git); clean-check exemption for the plugin's own `.dsh-worktrees/`; all git ops carry timeouts (queries 2s / structural ops 15s)
  - New host module `src/host/git.ts`: narrow GitFace interface (detect/prepare/collect/merge/remove/deleteBranch), injectable exec layer (tests use zero real git); workspace routes deliver git detection results (60s cache); startup hints suggest gitignore entries for projects not ignoring `.dsh-worktrees/` (never auto-applied)
- **⚙ Health diagnostics**: ledger basics (revision / task count / dangling executions) + orphaned-worktree list (on disk, unowned in the ledger) with one-click cleanup (unregistered directories cleaned via fs fallback; still refused with uncommitted changes)
- `taskboard_get` detail output includes isolation and branch info; tests 67 → 97

### 0.2.2

- **待验收快捷操作**：待验收列卡片上直接「✓ 完成 / ✗ 退回」，退回可附原因（可留空），退回与评语一次原子提交（移卡失败不会产生孤儿评论）
- 非法状态流转的 HTTP 状态码由 500 修正为 400

**English:**


- **In Review quick actions**: "✓ Done / ✗ Send back" directly on In Review cards; sending back may attach a reason (optional); return + comment commit atomically (no orphaned comments when the move fails)
- Invalid state transitions now return HTTP 400 instead of 500

### 0.2.1

- 调整任务发起时的提示词

**English:**


- Tuned the task-kickoff prompt

### 0.2.0

- **看板效率**：顶栏新增搜索（标题/ID，大小写不敏感）、列内排序（默认/最近更新/紧急度/创建时间）；筛选与排序按 localStorage 持久化（搜索不持久）
- **侧边栏状态条**：「任务看板」入口同行右侧显示 `待办|进行中|待验收` 计数（如 `0|1|2`），三个数字分别着蓝/橙/紫状态色，悬停提示含义与实时数字，数字变化时上下滚动动画（增长上滚、减少下滚，尊重 prefers-reduced-motion）
- **执行结算闭环**：执行会话结束但未按协议交接（没评论/没移待验收）时，系统自动补评论并移入待验收——任务不再静默挂在进行中；执行失败也留系统评论
- **认领租约**：认领超 30 分钟未动的任务，卡片与详情显示「⏱ 认领超时」；详情页新增「🔓 释放认领」一键退回待办
- **执行记录保留上限**：每任务保留最近 20 条执行记录（详情页显示「+N 已清理」），定时任务的台账不再无限膨胀
- **全局并发上限**：同时执行的会话数默认上限 3（`DSH_TASKBOARD_MAX_CONCURRENT` 可调）；调度器满载时保留到期窗口不烧掉，下个 tick 重试
- **执行 Prompt 模板变量**：`{{lastExecution}}`（上次执行结果）、`{{lastComments}}`（最近 3 条评论）——巡检类定时任务能看到上次跑出了什么
- **复制任务**：详情页「⧉ 复制」一键克隆全部配置为新卡
- **导出**：顶栏「⬇ JSON」全量台账备份、「⬇ CSV」任务清单（带 BOM，Excel 直接打开）
- **状态色点**：五列列头与「其它任务」三列的分类文字前显示状态色圆点（待规划灰/待办蓝/进行中橙/待验收紫/已完成绿/已删除红），与详情页状态 pill 同色系
- **执行会话跳转**：详情页执行记录（倒序，最新在最上）点击会话短 ID 直接打开该执行会话，看板自动收起；已删除与已归档分开提示并带短 ID；运行时服务惰性解析、会话列表镜像滞后时自动刷新重查一次；短 ID 剥离 `taskboard-` 中缀，各记录可区分

**English:**


- **Board efficiency**: toolbar search (title / ID, case-insensitive) and in-column sorting (default / recently updated / urgency / created time); filters and sorting persist via localStorage (search doesn't)
- **Sidebar status strip**: the "Task Board" entry shows `todo|in_progress|in_review` counts on the right (e.g. `0|1|2`), colored blue/orange/purple, with hover tooltips explaining meaning and live values; numbers roll vertically on change (up on increase, down on decrease, respecting prefers-reduced-motion)
- **Settlement closure**: when an execution session ends without protocol hand-off (no comment / not moved to In Review), the system auto-comments and moves it to In Review — tasks no longer hang silently In Progress; failed executions also leave a system comment
- **Claim lease**: tasks claimed over 30 minutes ago show "⏱ Claim timed out" on card and detail; the detail panel adds "🔓 Release claim" returning it to Todo
- **Execution history cap**: the 20 most recent executions per task are kept (detail shows "+N cleared"), so scheduled tasks no longer bloat the ledger forever
- **Global concurrency cap**: 3 concurrent execution sessions by default (`DSH_TASKBOARD_MAX_CONCURRENT` adjustable); a loaded scheduler preserves due windows instead of burning them, retrying next tick
- **Execution prompt template variables**: `{{lastExecution}}` (previous execution result), `{{lastComments}}` (three most recent comments) — inspection-type scheduled tasks can see what last round found
- **Duplicate task**: "⧉ Duplicate" in the detail panel clones the full configuration into a new card
- **Export**: "⬇ JSON" full-ledger backup and "⬇ CSV" task list (BOM included, opens straight in Excel)
- **Status dots**: colored dots before category labels on the five columns and the three "other tasks" columns (backlog gray / todo blue / in-progress orange / in-review purple / done green / deleted red), matching the detail-panel status pill palette
- **Session jump**: clicking a session short-ID in the execution history (newest first) opens that execution session and collapses the board; deleted vs archived targets get distinct notices with short IDs; lazy service resolution with one automatic refresh-and-retry when the session-list mirror lags; short IDs strip the `taskboard-` infix so records stay distinguishable

### 0.1.3

- **执行竞态与持锁修复**：
  - 「立即执行」原子闸：in-progress 检查移入串行写队列，重复点击 / 调度重叠最多开一个执行会话
  - 认领改为显式 `claimedBy/claimedAt` 字段（原先从 updatedBy 推断，用户编辑会误清持锁）；执行期间任务由执行会话持有，其他会话不可移动；旧台账加载时自动迁移
  - 执行失败自动回退 todo（原先永久卡在 in_progress）；host 重启后残留的 running 执行标记为 failed 并归还任务；成功结算后释放持锁
- **执行可取消**：详情页「■ 停止执行」——停止执行会话、执行记录标记 cancelled、任务回到待办
- **模型校验**：建卡/改卡的固定模型做结构校验 + provider 路由存在性校验（host llm 运行时不可达时只做前者）
- **台账安全**：`store.snapshot()/get()` 返回冻结副本，外部修改直接抛错，杜绝绕过版本号的原地改数据
- **调度器**：tick 前先加载台账（修复 host 重启后首个 tick 读到空表导致定时任务不触发）；启动补偿定时器随 dispose 清理
- **其它**：执行记录会话 ID 点击复制；详情页显示持锁会话；删除死代码（`store.flush` / routes `taskPath`）

**English:**


- **Execution race and lock fixes**:
  - "Run now" atomic gate: the in-progress check moved into the serialized write queue — repeated clicks / overlapping schedules open at most one execution session
  - Claims became explicit `claimedBy/claimedAt` fields (previously inferred from updatedBy; user edits accidentally cleared locks); during execution the task is held by the executing session and immovable by others; legacy ledgers migrate automatically on load
  - Failed executions fall back to Todo (previously stuck in in_progress forever); leftover running executions are marked failed and their tasks returned after a host restart; locks release on successful settlement
- **Cancellable executions**: "■ Stop" in the detail panel — stops the execution session, marks the execution cancelled, returns the task to Todo
- **Model validation**: fixed models on create/edit get structural validation + provider-route existence validation (structural only when the host LLM runtime is unreachable)
- **Ledger safety**: `store.snapshot()/get()` return frozen copies; in-place mutation throws, killing version-bypassing data edits
- **Scheduler**: the ledger loads before each tick (fixing post-restart first ticks reading an empty ledger and skipping scheduled tasks); startup compensation timers clean up on dispose
- **Other**: execution-history session IDs copy on click; the detail panel shows the holding session; dead code removed (`store.flush`, routes `taskPath`)

### 0.1.2

- **看板拖拽**：所有列的卡片可互相拖动（按状态机校验合法流转，非法拖放弹窗提示）；正在执行的任务拖动会被拦截，提示「该任务正在由【任务名】会话执行，不能拖动」
- **执行会话体验**：执行会话标题固定为任务名（经 `sessionTitle.rename` 写入，不会被自动重命名覆盖）；首条消息以正常用户消息呈现（不再是插件上下文行）
- **交互优化**：
  - 新建/编辑弹框新增「⚡ 立即执行」按钮（保存后直接发起执行）
  - 详情页「立即执行」移至「编辑」按钮旁
  - 「+ 新建任务」移至看板标题统计旁
  - 状态流转按钮文案统一为「移至→{状态}」
- **弹窗**：原生 `alert()` 全部替换为主题化模态弹窗（Esc/遮罩可关）

**English:**


- **Board drag & drop**: cards drag between all columns (legal transitions validated by the state machine; illegal drops explain themselves in a dialog); dragging an executing task is intercepted with "this task is being executed by the 【task】 session"
- **Execution session polish**: execution sessions take the task's title (written via `sessionTitle.rename`, immune to auto-renaming); the first message renders as a normal user message (no longer a plugin context line)
- **UX improvements**:
  - Create/edit modal gained a "⚡ Run now" button (executes right after saving)
  - Detail-panel "Run now" moved beside "Edit"
  - "+ New Task" moved next to the board-title stats
  - Transition buttons unified to "Move → {status}"
- **Dialogs**: native `alert()` fully replaced by themed modals (Esc/backdrop closable)

### 0.1.1

- 初始 npm 发布：看板协作、8 个 agent 工具、手动/cron 执行、SSE 实时视图

**English:**


- Initial npm release: board collaboration, 8 agent tools, manual/cron execution, SSE live view
