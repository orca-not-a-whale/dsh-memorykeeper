# dsh-memorykeeper · 记忆管家

给 DSH 用的**本地长期记忆 sidecar**。原文只留 DSH 会话日志；记忆管家只做归档索引 + 按需检索 + 快照回滚。

仓库：https://github.com/orca-not-a-whale/dsh-memorykeeper

> v0.2（2026-12-24）· 手动版 · 开源前还在打磨

## 原则

- **原文不动**：DSH 的 session log 是唯一真相源，只追加；本插件不复制原文归档、不改会话
- **摘要只当线索**：检索结果带会话与序号，要原文按引用翻回去
- **默认保守**：不自动注入、不自动切会话、不自动归档；只在你开口时做事
- **本地**：`memorykeeper.db` 存在 `~/.dsh/memorykeeper/`，不联网、不读 API key、不读全盘

## 工具 `memory_keeper`

| action | 做什么 |
|---|---|
| `status` | 看库状态：索引条数、会话数、屏蔽条数、快照数、今日新增/命中 + 当前会话上下文水位 |
| `sync` | 扫当前/指定会话的 user/assistant 文字，增量灌进 FTS5 索引（`dryRun:true` 先看不写） |
| `search` | 按话题/关键词查（FTS5/BM25），返回 id、会话、序号、日期、摘要；自动跳过被屏蔽的 |
| `bring` | 按 id 取出那条记忆的原文（最多 1500 字） |
| `block` | 按 id 屏蔽：以后检索不再出现（不删原文） |
| `snapshot` | 给 `memorykeeper.db` 打快照（`~/.dsh/memorykeeper/snapshots/`） |
| `rollback` | 用快照 id / 名字恢复库；回滚前自动再打一份 pre-rollback 快照 |
| `log` | 最近操作（审计表 append-only） |
| `export` | 只读导出 JSONL，原库不动 |
| `check` | 配置与数据自检，给出人话结论和修法 |
| `guide` | 上手九步清单 |

## v0.2 新增

- `status.today`：今日新增、今日命中、今日同步次数（按审计表当天记录统计）
- `export`：导出 JSONL 只读副本到 `~/.dsh/memorykeeper/exports/`
- `check`：库结构版本、SQLite 完整性、WAL 模式、会话目录、库文件是否存在
- `guide`：九步上手引导
- `rollback` 加固：回滚前自动打 pre-rollback 快照，失败则中止且不动原库
- `memory-panel.html`：独立只读面板，展示上下文占比、Token 估算、今日归档、命中记录
- 侧栏入口：DSH 左侧「🐋 记忆管家」→ 只读仪表盘（水位环、Token 用量条、今日数据块）

## 数据

- `memorykeeper.db`：SQLite（FTS5）；`meta`（schemaVersion）、`sessions`（lastSeq）、`mem_fts`（索引）、`audit`、`blocked`、`snapshots`
- 索引坏了或丢了：重新 `sync` 即可（会话日志才是原文）
- `mem_fts.text` 只存最多 1200 字，用于检索结果展示，不是原文归档

## 已知边界

- 多角色 / 多工作区隔离字段（`roleId` / `workspaceId`）：只在 `mem_extra` 表里留了位，逻辑尚未启用
- 没有自动注入、自动 compact、自动新开会话
- 没有向量检索、时间衰减、加密、审计 UI

## 安装

本地目录当 bundle：`plugin_manager install_bundle` / `dsh_install_helper install`（spec=本目录）。
`engines.dsh`：`>=0.3.0-0 <0.4.0-0`（在 0.3.0-rc.5 上测）。
