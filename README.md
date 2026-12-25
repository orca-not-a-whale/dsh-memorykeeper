# dsh-memorykeeper · 记忆管家

给 DSH 用的**本地长期记忆 sidecar**。原文只留 DSH 会话日志；记忆管家负责分层归档、按需检索、快照回滚。

仓库：https://github.com/orca-not-a-whale/dsh-memorykeeper

> v0.4（2026-12-25）· 手动为主 + 消息驱动增量同步 + 只读浏览

## 原则

- **原文不动**：DSH 的 session log 是唯一真相源，只追加；本插件不复制原文归档、不改会话
- **摘要只当线索**：检索结果带会话与序号，要原文按引用翻回去
- **压缩不重复抓**：摘要直接接 DSH 的 compaction/summary 事件，不自己再跑一遍上下文
- **核心记忆可控**：pin 的语义是「新会话带入一次」，不是「永不被压缩」——压缩归 DSH 管
- **本地**：`memorykeeper.db` 在 `~/.dsh/memorykeeper/`，不联网、不读 key、不遍历全盘

## 记忆分层

| 层 | 来源 | 用途 | 何时进入上下文 |
|---|---|---|---|
| 原文索引 | 会话日志里的 user/assistant 文字 | 按关键词翻旧账 | 用户开口 search/bring 时 |
| 压缩摘要 | DSH 的 compaction/summary 事件 | 记住「那次聊了什么」 | 用户翻查时 |
| 核心记忆 | 人工 core-add 钉住 | 长期不变的事实与底线 | 新会话 / wake 恢复包，一次 |
| 回忆录 | 人工确认后 append 到 memoir.md | 自己觉得最重要的事 | 人主动读 |

## 工具 `memory_keeper`

| action | 做什么 |
|---|---|
| `status` | 索引条数、会话数、快照数、压缩摘要数、核心记忆数、今日新增/命中/同步次数、上下文水位、监听状态 |
| `sync` | 扫指定会话的 user/assistant 文字，增量灌进 FTS5（`dryRun:true` 预览） |
| `search` | 按关键词查（FTS5/BM25），返回 id、会话、序号、日期、摘要 |
| `bring` | 按 id 取原文（最多 1500 字） |
| `block` | 按 id 屏蔽，检索不再出现，原文不删 |
| `snapshot` | 给库打快照到 `~/.dsh/memorykeeper/snapshots/` |
| `rollback` | 用快照恢复；回滚前自动再打一份 pre-rollback 快照 |
| `log` | 最近操作（审计表 append-only） |
| `export` | 只读导出 JSONL |
| `check` | 自检：库结构版本、SQLite 完整性、WAL、会话目录、面板路由、摘要监听 |
| `guide` | 上手清单 |
| `core-add` | 钉一条核心记忆（`text` 正文、`tags` 标签） |
| `core-list` | 列出已钉的核心记忆 |
| `core-remove` | 取消 pin，正文仍留库中 |
| `summary-list` | 列出已归档的压缩摘要 |
| `summary-add` | 手动补录一条摘要（`text` 正文，`note` 作 compactionId） |
| `memoir-append` | 往 memoir.md 追加一条三段式（text=发生了什么；state/felt/later 可空；pinned 可选） |
| `memoir-draft` | 从核心记忆 + 最近压缩起草候选，**只填「发生了什么」**，后两段留空；写到 memoir.draft.md，不生效 |
| `memoir-read` | 读 memoir.md 最近几条 |
| `wake` | 组装恢复包：核心记忆 + 回忆录 + 最近压缩 + 最近会话 + 活跃待办 |

## v0.3 新增

- **压缩落档**：挂 `session/event` 的 `compaction/summary`，摘要正文取 `event.data.summary`（`[{type:'text',text}]`），落 `summaries` 表并进独立 FTS 索引；`compaction/prune` 等无正文事件不入库；按 `compactionId` 去重
- **自动增量 sync**：消息事件驱动，按 `last_seq` 只收新消息，30 秒节流（`config.autoSyncMs` 可调，`config.autoSync:false` 可关），失败静默不打断对话
- **核心记忆**：`core` 表 + `pinned` 标记 + 独立 FTS，`core-add` / `core-list` / `core-remove`
- **回忆录**：`memoir.md` append-only，AI 只出候选到 `memoir.draft.md`，人确认后才进正式稿
- **wake 恢复包**：一次组装核心记忆、回忆录、最近压缩、最近会话、活跃待办；默认不自动注入
- **面板**：新增记忆分层卡，显示压缩摘要数、核心记忆数、摘要监听状态
- **侧栏入口**：DSH 左侧「🐋 记忆管家」→ 只读仪表盘（上下文水位环 + 70/85 刻度、今日归档含体积/会话明细/最近 sync、近 7 日趋势、命中记录、页头健康灯）

## v0.4 新增（只读能看）

- 面板顶部 tab：**总览 / 核心记忆 / 压缩摘要 / 回忆录**；只读，不提供编辑/删除
- `/memory-panel/view?kind=core|summaries|memoir` 只读接口（同源、仍需登录）
- 回忆录是**聪的自述**：每条三段式「发生了什么 / 当时怎么想 / 后来怎么看」（state 记录当时状态）；草稿只填第一段，后两段留空，补完再标 `pinned`（和 core 分开存）
- 草稿按条确认；没确认不写正式 memoir.md

## 数据

- `memorykeeper.db`：SQLite（FTS5）
  - `meta`（schemaVersion=3）
  - `sessions`（last_seq）
  - `mem_fts`（原文索引，text 最多 1200 字，仅用于展示）
  - `summaries` + `summaries_fts`（压缩摘要，独立索引，不与原文混召回）
  - `core` + `core_fts`（核心记忆）
  - `audit`（append-only）、`blocked`、`snapshots`
- `memoir.md` / `memoir.draft.md`：回忆录正式稿与草稿
- 索引坏了重跑 `sync` 即可，原文在会话日志里

## 已知边界

- 多角色 / 多工作区隔离（`role_id` / `workspace_id`）只在 `mem_extra` 预留，逻辑未启用
- 没有自动注入到 system prompt，wake 包需要人主动取
- 没有向量检索、时间衰减、加密
- `wake` 里的活跃待办依赖宿主 todo 服务，宿主没有该服务时如实标为不可用

## 安装

本地目录当 bundle 安装。`engines.dsh`：`>=0.3.0-0 <0.4.0-0`（在 0.3.0-rc.5 上测）。
