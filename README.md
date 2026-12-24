# dsh-syncheart · 记忆管家（包名 dsh-memorykeeper）

给 DSH 用的**本地长期记忆 sidecar**。原文只留 DSH 会话日志；记忆管家只做归档索引 + 按需检索 + 快照回滚。

仓库：https://github.com/orca-not-a-whale/dsh-syncheart

> v0.1（2026-12-24）· 手动版 · 开源前还在打磨

## 原则

- **原文不动**：DSH 的 session log 是唯一真相源，只追加；本插件不复制原文归档、不改会话
- **摘要只当线索**：检索结果带 `sessionId + seq`，要原文按引用翻回去
- **默认保守**：不自动注入、不自动切会话、不自动归档；只在你开口时做事
- **本地**：`memorykeeper.db` 存在 `~/.dsh/memorykeeper/`，不联网、不读 API key、不读全盘

## 工具 `memory_keeper`

| action | 做什么 |
|---|---|
| `status` | 看库状态：索引条数、会话数、屏蔽条数、快照数 + 当前会话上下文水位（`pressure` 字段） |
| `sync` | 扫当前/指定会话的 user/assistant 文字，增量灌进 FTS5 索引（`dryRun:true` 先看不写） |
| `search` | 按话题/关键词查（FTS5/BM25），返回 `id + session + seq + 日期 + 摘要`；自动跳过被 block 的 |
| `bring` | 按 `id` 取出那条记忆的原文（最多 1500 字） |
| `block` | `id` + note：以后检索不再出现这条（不删原文） |
| `snapshot` | 给 `memorykeeper.db` 打一份快照（`~/.dsh/memorykeeper/snapshots/`） |
| `rollback` | 用快照 id / 名字恢复库 |
| `log` | 最近的操作（audit 是 append-only） |

## 数据

- `memorykeeper.db`：SQLite（FTS5）；`meta`（schemaVersion）、`sessions`（lastSeq）、`mem_fts`（索引）、`audit`、`blocked`、`snapshots`
- 索引坏了 / 丢了：重新 `sync` 即可（会话日志才是原文）
- 不复制原文归档：`mem_fts.text` 只存最多 1200 字的显示用于检索的结果

## 边界（v0.1 没做的）

- 没有自动注入（`/memory bring` 手动带入）
- 没有自动 compact／自动新开会话（水位只读：`status.pressure` 有 `pressureTokens / contextWindow / percent / level / notice`；≥70% 提示，≥85% 提示尽快收尾。不自动做事）
- 没有向量检索、衰减、加密、面板
- 多角色/多工作区隔离字段（roleId / workspaceId）等 v0.2

## 安装

本地目录当 bundle：`plugin_manager install_bundle` / `dsh_install_helper install`（spec=本目录）。
`engines.dsh`: `>=0.3.0-0 <0.4.0-0`（在 0.3.0-rc.5 上测）。
