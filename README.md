# dsh-memorykeeper · 记忆管家

给 DSH 用的**本地长期记忆 sidecar**。原文只留 DSH 会话日志；记忆管家负责分层归档、按需检索、快照回滚。

仓库：https://github.com/orca-not-a-whale/dsh-memorykeeper

> v0.8.0（2026-12-31）· 记忆范围两维（`workspace_id` / `role_id`）：`mem_fts` 重建、读写路口按范围过滤、`unscoped` 数据不进默认读范围；手动为主 + 消息驱动增量同步 + 长期偏好

## 原则

- **原文不动**：DSH 的 session log 是唯一真相源，只追加；本插件不复制原文归档、不改会话
- **摘要只当线索**：检索结果带会话与序号，要原文按引用翻回去
- **压缩不重复抓**：摘要直接接 DSH 的 compaction/summary 事件，不自己再跑一遍上下文
- **核心记忆可控**：pin 的语义是「新会话带入一次」，不是「永不被压缩」——压缩归 DSH 管
- **偏好要人点头**：规则采集只收用户原话，候选一律待确认，确认后才进提示词
- **本地**：`memorykeeper.db` 在 `~/.dsh/memorykeeper/`，不联网、不读 key、不遍历全盘

## 记忆分层

| 层 | 来源 | 用途 | 何时进入上下文 |
|---|---|---|---|
| 原文索引 | 会话日志里的 user/assistant 文字 | 按关键词翻旧账 | 用户开口 search/bring 时 |
| 压缩摘要 | DSH 的 compaction/summary 事件 | 记住「那次聊了什么」 | 用户翻查时 |
| 核心记忆 | 人工 core-add 钉住 | 长期不变的事实与底线 | 新会话 / wake 恢复包，一次 |
| 回忆录 | 人工确认后 append 到 memoir.md | 自己觉得最重要的事 | 人主动读 |
| 长期偏好 | 规则采集 + 人工确认 | 稳定习惯与底线 | 默认关闭；打开后按预算注入 |

## 工具 `memory_keeper`

| action | 做什么 |
|---|---|
| `status` | 索引条数、会话数、快照数、摘要数、核心记忆数、偏好状态、今日新增/命中/同步次数、上下文水位、监听状态 |
| `sync` | 扫指定会话的 user/assistant 文字，增量灌进 FTS5（`dryRun:true` 预览） |
| `search` | 按关键词查（FTS5/BM25），返回 id、会话、序号、日期、摘要 |
| `bring` | 按 id 取原文（最多 1500 字） |
| `block` | 按 id 屏蔽，检索不再出现，原文不删 |
| `snapshot` | 给库打快照到 `~/.dsh/memorykeeper/snapshots/` |
| `rollback` | 用快照恢复；回滚前自动再打一份 pre-rollback 快照 |
| `log` | 最近操作（审计表 append-only） |
| `export` | 只读导出 JSONL |
| `check` | 自检：库结构版本、SQLite 完整性、WAL、会话目录、面板路由、摘要监听、偏好注入分节 |
| `guide` | 上手清单 |
| `core-add` | 钉一条核心记忆（`text` 正文、`tags` 标签） |
| `core-list` | 列出已钉的核心记忆 |
| `core-remove` | 取消 pin，正文仍留库中 |
| `core-update` | 改核心记忆正文与标签，同步 core_fts；mem_fts 不动 |
| `core-delete` | 硬删核心记忆及其 core_fts 索引 |
| `summary-list` | 列出已归档的压缩摘要 |
| `summary-add` | 手动补录一条摘要（`text` 正文，`note` 作 compactionId） |
| `summary-edit` | 写 edited_text 覆盖层，同步 summaries_fts；原始 text 不动 |
| `summary-delete` | 硬删摘要及其 summaries_fts 索引 |
| `pref-list` | 列偏好；`dryRun:true` 只看待确认候选 |
| `pref-add` | 手动加一条偏好，先存为 pending_review |
| `pref-confirm` | 确认候选，转为 active 并生效 |
| `pref-reject` | 丢弃候选 |
| `pref-edit` | 改偏好正文 |
| `pref-scope` | 改范围：global / workspace / session |
| `pref-pin` | 置顶或取消置顶 |
| `pref-delete` | 硬删偏好 |
| `pref-on` | 开关自动召回（默认关闭） |
| `pref-mute` | 只静音下一轮，下一轮自动恢复 |
| `memoir-append` | 往 memoir.md 追加一条三段式（text=发生了什么；state/felt/later 可空；pinned 可选） |
| `memoir-draft` | 从核心记忆 + 最近压缩起草候选，**只填「发生了什么」**，后两段留空；写到 memoir.draft.md，不生效 |
| `memoir-read` | 读 memoir.md 最近几条 |
| `wake` | 组装恢复包：核心记忆 + 回忆录 + 最近压缩 + 最近会话 + 活跃待办 + 偏好状态 |
| `backfill` | 扫全部会话日志里的压缩摘要，按 compaction_id 幂等补入库；`dryRun:true` 只出报告不写库 |

## v0.3 新增

- **压缩落档**：挂 `session/event` 的 `compaction/summary`，摘要正文取 `event.data.summary`（`[{type:'text',text}]`），落 `summaries` 表并进独立 FTS 索引；`compaction/prune` 等无正文事件不入库；按 `compactionId` 去重
- **自动增量 sync**：消息事件驱动，按 `last_seq` 只收新消息，30 秒节流（`config.autoSyncMs` 可调，`config.autoSync:false` 可关），失败静默不打断对话
- **核心记忆**：`core` 表 + `pinned` 标记 + 独立 FTS
- **回忆录**：`memoir.md` append-only，AI 只出候选到 `memoir.draft.md`，人确认后才进正式稿
- **wake 恢复包**：一次组装核心记忆、回忆录、最近压缩、最近会话、活跃待办；默认不自动注入
- **面板**：记忆分层卡、上下文水位环、今日归档、近 7 日趋势

## v0.4 新增（只读能看）

- 面板顶部 tab：**总览 / 核心记忆 / 压缩摘要 / 回忆录**；只读
- `/memory-panel/view?kind=core|summaries|memoir` 只读接口（同源、仍需登录）
- 回忆录是**自述**：每条三段式「发生了什么 / 当时怎么想 / 后来怎么看」（state 记录当时状态）；草稿只填第一段

## v0.5 新增（可写可删）

- `core-update` / `core-delete`：核心记忆改正文、硬删，主表与 core_fts 同事务
- `summary-edit`：摘要走 `edited_text` 覆盖层，读取用 `COALESCE(edited_text, text)`，原始正文不动
- `summary-delete`：摘要主表与 summaries_fts 同事务删除
- `core-remove` 仍是「取消 pin」，和硬删分开

## v0.6 新增（长期偏好）

- **v0.6.1 修复**：`systemPrompt.section` 的 `text` 回调同版本不再返回空串（DSH 会把它当成撤回）；每次装配都返回渲染文本，`uses` 仍按版本只计一次。新增同版本连续装配的回归测试。
- **v0.6.2 新增**：`backfill` 回填旧压缩摘要。遍历 `~/.dsh/sessions` 下全部会话日志，只读解压、找 `compaction/summary`，按 `compaction_id` 幂等入库（无标识的老格式按「会话 + 序号」去重），同步写 `summaries_fts`，输出 JSON 报告：扫了几个会话、找到几条、新增几条、已存在几条、空正文几条、无标识几条、失败明细。
- 新表 `prefs`：`scope`（global/workspace/session）+ `session_id` + `workspace_id` + `status`（pending_review/active）+ `pinned` + `uses` + `last_used_at`，唯一索引防重复
- **规则采集**：只听用户消息，助手消息不算；代码块、成对标签连内容、引用行、行内代码先剥掉再判；只认「以后别 / 下次记得 / 我习惯 / 默认用 / 统一用」这类显式句式
- **不编置信度**：只有 pending_review 与 active 两档，人工 `pref-confirm` 才生效
- **敏感信息不落库**：命中密钥、口令、手机号、身份证、连续长数字的候选整条丢弃
- **注入**：挂 `ctx.systemPrompt.section`，`order 3300`，`interpolate:false`；开关默认关闭；单轮上限 12 条 / 约 900 字；不调 `bring`（bring 会写审计）
- 注入文案写明「仅在本轮指令没有覆盖时参考；冲突时以本轮为准」
- `pref-mute` 单轮静音，下一轮自动恢复

## v0.7.0 新增（面板写入口）

- 面板新增「长期偏好」tab：候选/已生效分列，带确认、驳回、编辑、改范围、置顶、删除按钮，以及总开关和单轮静音
- 写入口是 `POST /memory-panel/pref`，不是 GET；GET/PUT/DELETE 一律 405
- 请求体上限 64 KB，超限返回 413 而不是掐断连接；坏 JSON 返回 400
- `action` 走白名单（list/add/confirm/reject/edit/scope/pin/delete/on/mute），`id` 必须是正整数
- 路由不传 `auth`，沿用宿主默认的 `required` 策略，仍走 DSH 登录态
- 写操作全部复用内部 `doPref*` 函数，事务、`summaries_fts`、`audit` 行为与工具调用一致
- 删除与驳回在面板上二次确认，成功后自动重读列表
- 面板路由是精确路径，挂载前缀变化时 `fetch` 的绝对路径需要同步调整

## v0.7.1 新增（webServer 晚就绪等待 + BOM 修复）

- DSH 的 `webServer` 是可选服务，插件 `apply` 时可能还没有就绪。v0.7.0 在 apply 里只做一次 `ctx.get("webServer")`，拿不到就不挂载，5 条 `/memory-panel/*` 路由全部 404；`memory_keeper` 工具本身仍可用。
- 首选 `ctx.inject(["webServer"], ...)`：服务上线时才回调 `mountRoutes`；没有 Web 的宿主永远不会回调，工具照常可用。
- 没有 `inject` 或回调迟到时，退到有上限的退避探测：0.5s / 1s / 2s / 4s，最多 4 次，约 7.5s 后放弃；`check` 会报告「等待宿主 webServer 服务就绪 / 面板取不到数」，不静默失败。`dispose` 会清理 timer、inject fiber 和已注册路由。
- 挂载幂等：五条路由只注册一次；`~/.dsh/mk-boot.log` 出现 `routes-ok` 且 `check.routes` 有 5 条才算接上。
- 修复 `package.json` 的 UTF-8 BOM：BOM 会让 bundle 清单解析失败，整个 bundle 标为 missing；新增 `tests/package-manifest.test.mjs` 守住「无 BOM + 合法 JSON + 清单入口一致」。
- `memory-panel.html` 是 v0.1–v0.4 的旧版独立只读状态页，保留为 legacy；主要交互界面是 DSH 侧边栏里的 client.js 面板，支持长期偏好审核。

## v0.7.2 新增（面板二次确认凭证）

- 新增 `POST /memory-panel/confirm-token`：只签发凭证，不写业务数据；GET/PUT/DELETE 一律 405
- token 是 32 字节随机十六进制，只存进程内存，5 分钟 TTL，惰性清理，消费即删
- 绑定四项：`kind`（summary / core）、`action`（edit / update / delete / remove）、目标 `id`、`payloadHash`；四项全对才放行
- `payloadHash` 由服务端按收到的正文先 trim、再按上限截断（摘要 20000 字 / 核心 4000 字），取 SHA-256 小写十六进制；不接受客户端传的 hash
- 校验不通过回 409 且不消费 token；空凭证回 400；请求体超 64 KB 回 413；跨站回 403
- 新增 `POST /memory-panel/summary`：只开放 `edit`，正文以请求体为准重算 hash，通过后只写 `edited_text` 覆盖层，并在同一事务里删并重建 `summaries_fts`；原始 `summaries.text` 一字不动
- 新增 `POST /memory-panel/core`：只开放 `update`，同样重算 hash，只改 `core.text` 并重建 `core_fts`；`tags`、`pinned`、`session_id`、`at` 全部保留，传 `tags` 直接回 400
- 凭证在写入前消费：目标不存在（404）或写库失败（500）时，这张凭证也一并作废，需要重新确认一次
- 面板上核心记忆和压缩摘要条目都有「编辑」按钮：保存时先取凭证再提交，改过字再保存会重新取；409 提示「确认已失效，请重新确认」，400 / 404 / 500 分别给不同提示；凭证只存在组件闭包里，不写日志、不落 localStorage
- `memory_keeper` 工具动作不受该凭证约束，仍走旧的直通路径

## v0.7.3 新增（偏好凭证补齐 + 回填原子化）

- 偏好写入口八个动作全部要求一次性凭证：`confirm`、`reject`、`edit`、`scope`、`pin`、`on`、`mute`；`list`、`add` 免凭证（只读 / 只加候选）
- 凭证 hash 口径写死：`pin` 绑目标布尔值（`"1"` / `"0"`），`on` 绑 `enabled`，`edit` 绑 trim 后按 400 字截断的正文，`scope` 绑归一化 scope 加可选 `workspaceId`（缺省统一空串）；服务端重算，不信客户端
- `pin` / `on` 必须显式传布尔：缺字段、传字符串、传 `null`、传数字一律 400，不再用 `!== false` 兜底；执行端同样校验，且校验在消费凭证之前
- 修复 `on` / `mute` 没有目标 id 时凭证比对恒不相等、永远回 409 的问题（`Number(undefined)` 的 `NaN` 比对）
- 摘要回填逐条事务：`summaries`、`summaries_fts`、`audit` 三写同生共死；重复 `compactionId` 先 `COMMIT` 再返回；写入失败 `ROLLBACK` 并记进 `errors`，统计口径不变
- 面板会话缓存按 `session/event` 刷新，切换会话后不再拿旧缓存

## v0.8.0 新增（记忆范围隔离）

- schema 5 → 6：`mem_fts`、`summaries`、`core`、`sessions`、`audit` 全部补 `workspace_id` / `role_id`；`mem_fts` / `summaries` / `core` / `sessions` 另加 `scope_state`（`scoped` / `unscoped`）
- `mem_fts` 是 fts5 虚表，不能 `ALTER ADD COLUMN`：迁移时建 `mem_fts_v6`、按旧行回填空范围、`DROP` 旧表、`RENAME`；整个迁移包在一个事务里，失败 `ROLLBACK` 且不写版本号，旧表仍可读
- 历史行一律落默认范围：`workspace_id=''`、`role_id=''`、`scope_state='scoped'`，不改写历史审计内容
- 读路口按范围过滤：`search`、`bring`、`wake`、`status` 计数、`core-list`、`summary-list`、`memoir-read`、`export`；`bring` 跨范围一律按「不存在」回，不泄漏存在性
- `status` 里的 `recentHits`、`lastSync`、`today`、`trend` 同样按范围过滤（`audit` 表已补 `scope_state` 列，历史审计行落默认范围）
- 明确的库级例外，不按角色隔离：`snapshots` 数量、`health`、`storage` 字节数；`prefs` 仍是 `global` / `workspace` / `session` 三档
- 写入侧范围来源：工具参数 `workspaceId` / `roleId` 优先，其次会话对象上的同名字段；两者都没有且**确实有会话上下文**时标 `unscoped`，默认读范围读不到，避免不同角色混进同一个默认桶；完全没有会话上下文的手动调用仍落默认桶
- 显式传入非法范围（空串、非字符串、超过 128 字）直接报错，不静默兜底
- `prefs` 这轮不加 `role_id`：偏好仍是 `global` / `workspace` / `session` 三档，workspace 级偏好由该工作区里的角色共享，不是角色隔离；要角色级偏好，下一轮单独改唯一索引
- 回忆录按角色级隔离：只有 `workspace_id` 和 `role_id` 都相同才算同一范围，条目头同时写 `· ws=<workspace_id> · role=<role_id>`；旧条目缺这两段，都按空串归默认范围，`memoir-read`、`memoir-view`、`wake` 三处都按两维过滤
- 回忆录草稿也按范围分文件：`memoir.draft.<短哈希>.md`，短哈希取自 `workspace_id + role_id`；旧的全局 `memoir.draft.md` 不再读写，留作废档

## 数据

- `memorykeeper.db`：SQLite（FTS5，schema 6）
  - `meta`（schemaVersion=6）
  - `sessions`（last_seq、workspace_id、role_id、scope_state）
  - `mem_fts`（原文索引，text 最多 1200 字，仅用于展示；含 workspace_id / role_id / scope_state）
  - `summaries` + `summaries_fts`（压缩摘要，含 `edited_text` 覆盖层与范围列）
  - `core` + `core_fts`（核心记忆，含范围列）
  - `prefs`（长期偏好）
  - `audit`（append-only，含范围列）、`blocked`、`snapshots`
- `memoir.md` / `memoir.draft.<短哈希>.md`：回忆录正式稿与按范围分文件的草稿；旧的全局 `memoir.draft.md` 不再读写
- 索引坏了重跑 `sync` 即可，原文在会话日志里

## 测试

宿主 Node 24.22.3 下执行 `node --test`，共 18 个文件、111 条用例，覆盖：

| 文件 | 覆盖 |
|---|---|
| `tests/existing.test.mjs` | status、guide、search、core 增删改查、summary 增查、check |
| `tests/write.test.mjs` | core-update、core-delete、summary-edit 覆盖层、rollback |
| `tests/summary-delete.test.mjs` | 摘要主表与索引同事务删除、审计留痕、不存在 id 报错 |
| `tests/migration.test.mjs` | schema 3 旧库迁移、迁移前快照登记、原始正文不动、旧摘要可搜、回滚 |
| `tests/prefs.test.mjs` | 注入分节 order 3300、默认关闭、候选不生效、确认生效、驳回/编辑/改范围/置顶/删除/静音、规则采集、敏感过滤、条数预算 |
| `tests/backfill.test.mjs` | 旧摘要回填幂等、dryRun 不写库、指定不存在会话时报错 |
| `tests/panel-pref-route.test.mjs` | 面板写路由：非 POST 405、坏 JSON 400 不落库、action 白名单、id 校验、64 KB 上限、候选→确认→列表变化→静音→开关闭环、确认后注入不撤回 |
| `tests/route-bind.test.mjs` | 路由挂载：webServer 晚到也能挂上且五条各一次、宿主 inject 生命周期、永不就绪时有上限且工具仍可用、dispose 后停 |
| `tests/context-pressure-route.test.mjs` | 面板水位：热重载后未调工具时由 session/event 自动补最近会话，水位取数正确 |
| `tests/package-manifest.test.mjs` | package.json 无 UTF-8 BOM、合法 JSON、bundle/client 清单入口一致 |
| `tests/audit-transaction.test.mjs` | 写操作审计入事务：core 增改删、摘要编辑/删除失败时业务表与 FTS 均无脏数据；成功时三边同时存在 |
| `tests/archive-summary.test.mjs` | 压缩摘要三写同事务、重复 compactionId 跳过且不留未结束事务、监听器失败回滚并留日志 |
| `tests/confirm-token.test.mjs` | 凭证签发入口非 POST 405、跨站 403、坏 JSON 400、64 KB 413、参数校验；token 一次性、四项绑定、过期与空凭证 |
| `tests/summary-edit-route.test.mjs` | 摘要编辑入口：只写覆盖层、原始 text 不动、FTS 换成编辑版；hash 不符/过期/重放回 409，id 不存在回 404 且凭证作废，写库失败 500 并回滚 |
| `tests/core-edit-route.test.mjs` | 核心记忆编辑入口：正文与 core_fts 同步、tags/pinned/at/session_id 保留；hash 不符/跨 kind/重放/过期回 409，传 tags 与参数缺失回 400，id 不存在回 404 且凭证作废，写库失败 500 并回滚 |
| `tests/pref-token.test.mjs` | 偏好写入口八个动作都要求一次性凭证：缺凭证 400、重放 409、`pin`/`on` 绑目标布尔值、跨 kind 409、签发端参数校验、`on`/`mute` 无 id 也能正常消费 |
| `tests/backfill-atomic.test.mjs` | 回填逐条事务：每条留审计、审计失败与索引失败整条回滚、部分成功不影响已提交行、dryRun 不写库也不留审计 |
| `tests/scope.test.mjs` | schema 5→6 迁移补范围列与 `mem_fts` 重建、历史行落默认范围；`core` / `search` / `bring` / `memoir` / `status` 按范围隔离；`unscoped` 不进默认读范围；显式非法范围参数报错；回忆录按角色级隔离；回忆录草稿按范围分文件、不被别范围覆盖；`recentHits` 不跨范围 |

测试只用临时 dataDir，不碰真实 `~/.dsh/memorykeeper`。

## 已知边界

- 多角色 / 多工作区隔离已落到 `mem_fts` / `summaries` / `core` / `sessions` / `audit`：读写路口都按 `workspace_id` + `role_id` 过滤，`unscoped` 数据不进默认读范围；回忆录按角色级隔离，草稿按范围分文件
- 库级读数不按角色隔离，属明确例外：`snapshots` 数量、`health`、`storage` 字节数；`prefs` 仍按 `global` / `workspace` / `session` 分档，workspace 级偏好由工作区内角色共享
- 偏好注入默认关闭，需要 `pref-on` 打开；不开则完全不进 system prompt
- 面板写入口覆盖偏好审核、摘要编辑、核心记忆编辑三类；三者的写路径都要求先取一次性凭证
- 没有向量检索、时间衰减、加密
- `wake` 里的活跃待办依赖宿主 goals 服务，宿主没有该服务时如实标为不可用

## 排查

### `plugin_manager` 里 bundle 显示 missing，工具和面板路由全没加载

- 典型症状：`list_bundles` 里 `dsh-memorykeeper` 的 `availability` 是 `missing`，`error.diagnostic` 以 `Unexpected token '﻿'` 开头，随后 `memory_keeper` 是 unknown tool，`/memory-panel/*` 全部 404。
- 原因：`package.json` 开头有 UTF-8 BOM（EF BB BF）。bundle 清单按严格 JSON 解析，BOM 会让整份 JSON 失败，**不是**插件源码或路由逻辑的问题。
- 修复：把 `package.json` 存成 UTF-8 **无 BOM**（首字节应为 `{`，即 `0x7B`）。用 `Format-Hex package.json | Select-Object -First 1` 看前 3 字节；用 `node -e "JSON.parse(require('fs').readFileSync('package.json','utf8'))"` 验证 JSON。
- 改完用 `plugin_manager set_bundle` 把 `dsh-memorykeeper` 关/开一次，确认 `~/.dsh/mk-boot.log` 出现当前宿主 pid 的 `apply` / `routes-ok`，带上登录态访问 `/memory-panel/status` 应为 200。没有新日志时先确认请求打到的是 DSH Web 端口（`DSH_WEB_URL`），不要误用 ego-browser 登录扩展端口 53820 或其它本地服务端口。

## 安装

本地目录当 bundle 安装。`engines.dsh`：`>=0.3.0-0 <0.4.0-0`（在 0.3.0-rc.5 上测）。
