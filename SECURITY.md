# 安全

- 不收集凭据、不联网、不发遥测。不读取 API key，不把对话内容外传
- 数据只在本地：`~/.dsh/memorykeeper/`（可用 `DSH_MEMORYKEEPER_DIR` 或 config.dataDir 改）
- 只读取 `~/.dsh/sessions/` 里指定会话的日志；不遍历用户文件
- 不入索引：system-reminder / 调度提示 / 工具回执 / 思考过程（只取 user、assistant 的 text）
- `sync` 默认不动原文，只写 sidecar 库；`dryRun:true` 可预览
- audit 表 append-only；`snapshot / rollback` 可回退库文件
- 报告问题请勿贴出对话内容、openid、路径里的用户名
