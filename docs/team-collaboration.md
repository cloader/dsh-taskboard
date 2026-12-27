# Team collaboration / 团队协作（Issue #135，实验分支）

本分支不改变个人模式或已发布版本号；请先在测试 DSH profile 试用。Leader Server 为团队任务的唯一权威，Client 执行记录仍由各自的 DSH TaskStore / ExecutionService 管理。团队面板每 3 秒刷新；成员宿主每 2.5 秒同步（浏览器关闭也继续回传），没有自动合并 Git 或 Jira 写回。

## 部署

1. 在每台 DSH 上安装本分支构建的同一插件，打开任务看板的「团队协作」。
2. Leader 选择 Server，保存端口（默认 18680，HTTP 仅绑定 127.0.0.1）。跨设备从 Leader 电脑配置自己的 HTTPS 反向代理，将独立域名或路径代理到 `127.0.0.1:18680`；也可通过可信安全隧道访问。不要对外暴露无认证的 DSH 管理界面。客户端只接受 HTTPS 或本机回环 HTTP，拒绝重定向。
3. Leader 创建成员，将一次性显示的独立随机邀请凭证通过私密渠道交给对应成员。凭证首次连接绑定该客户端持久化设备 ID，不能共用；重启使用原 DSH_HOME，原身份保持；丢失本地身份应创建新邀请并撤销旧凭证。
4. 成员选择 Client，配置 Server URL 和凭证。客户端不上传本地 Workspace ID、会话内容、文件、凭据或完整台账；本地选择已注册 Workspace 作为对应项目的执行目录。
5. Leader 创建卡片：成员专属工作区或公共池；公共卡可指定成员或空置以供原子认领。填写项目标识、描述、Prompt、验收清单，可以先进入 backlog 后发布。
6. 成员选择本地目录并点击认领执行；本地新卡使用已有看板的隔离配置，权限固定为 workspace-write。若明确保存某项目自动执行映射，只自动启动明确指派给自己的首次任务，不自动抢未分配公共卡、不静默重试失败或被退回的任务。仅用可信团队项目；远程 Prompt 和自动共享报告可能涉及敏感信息，请勿在报告中包含秘密。
7. Leader 看到已认领待启动、运行、受阻/等待人工、待验收等状态和结构化报告。人工验收才进入 done；退回保留原成员与反馈，成员使用原本地 Workspace 续跑，已有 Worktree 严格复用。不会自动合并分支。
8. 断网期间可继续已启动的本地运行，但不能新领任务。已结算报告先持久保存，再重试发送；Leader 以 grant/attempt 和执行 ID 幂等接受，旧 grant 被取消/退回后拒绝迟到报告。成员凭证撤销会阻断新访问，但已启动 Agent 不强制停止。
9. 需要切换身份且有未同步任务时先恢复网络；无法恢复且明确决定放弃同步，可在客户端点击「断开并退出团队模式」，运行任务须先停止。不会删除本地工作，也不会把任务自动标记完成。

## 实现边界

- Server 成员网络 API 与本地 DSH Web 管理 API 分离。Server 端仅保存邀请摘要、团队任务及显式共享的结构化执行报告、DoD 标志、团队评论。客户端凭证及设备 ID 保存于本机独立文件（POSIX 0600）；勿复制 DSH_HOME 给其他成员。Leader 不读取本地会话或工作区；服务器权限过滤覆盖全部团队 API，成员不能验收或撤销他人。
- 主台账之外的两个独立文件位于 DSH_HOME：`dsh-taskboard-team-server.json`（Server）与 `dsh-taskboard-team-client.json`（Client/设置）。备份原始文件，勿手动重置正在同步的数据。配置文件可能含成员凭证，不得上传或发送。
- 团队任务本地镜像是本地执行证据，不是权威任务。普通本地 run/Agent 自行认领不可启动 team mirror；本地验收和归档不能替 Leader 验收。服务端取消只撤销授权，不在远端强杀 Agent，防止误删工作；本机可手动停止。没有网络分布式 exactly-once 承诺，若启动处于不确定状态，拒绝重复启动并等待明确处理。
- MVP 采用轮询和有界 HTTP/JSON；尚未实现单独团队附件上传、全文索引、独立团队导出、WebSocket/SSE 增量推送、统一远程 Diff/文件浏览、跨成员正在运行任务强制转移或 Leader Agent 派单工具。仅支持同一成员原目录续跑。测试覆盖 Linux 实际 DSH，未验证跨物理设备、Windows/macOS、HTTPS 部署；部署后请检查 TLS、防火墙和独立工作目录。

## 测试

```sh
npm run typecheck
npm run build
npm test
# 指定已安装的 DSH bin.js、真实已安装插件的 web profile 和全新可写测试目录
node scripts/team-host-smoke.mjs /path/to/dsh/lib/bin.js /path/to/dsh/profiles/web /tmp/dsh-team-smoke
```

真实宿主 smoke 使用三个独立 DSH_HOME 与 disposable Git 仓库、独立本地模拟模型端点，不发起线上模型请求。覆盖私有隔离、两个成员实际 Bash 与 report 工具、Leader 验收/退回、多主机公共池竞争、无效映射与 Worktree 启动回滚、丢 ACK 后成员重启幂等重传、凭证撤销、本地任务隔离。测试目录含一次性测试邀请凭证，请勿公开整目录，提交时只分享脱敏结果 JSON。
