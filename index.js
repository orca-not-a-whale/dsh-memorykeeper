// dsh-memorykeeper v0.2 —— 「记忆管家」（2026-12-24）
// 原则：原文归 DSH（session log 只追加，不复制、不改写）；本插件只做一个本地 sidecar 库：
//   - FTS5/BM25 词面索引（引用 sessionId + seq，excerpt 用于显示）
//   - 手动命令：status / sync / search / bring / block / snapshot / rollback / log / export / check
//   - v0.2 新增：status 数据口径（todayAdded / todayHits / token 估算）、export（JSONL 只读导出）、
//     人话面板（独立只读 memory-panel.html）、配置校验、安装引导、人话报错
//   - 不自动注入、不自动切会话、不自动归档；不联网；不读 key
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

export const inject = ["tools", "tokenMeter"];

const SCHEMA_VERSION = 3;
const VERSION = "0.4.0";
const STOP = new Set((
  "什么 怎么 一个 我们 你们 他们 不是 就是 这个 那个 没有 你还 记得 知道 可以 还是 现在 今天 " +
  "时候 已经 自己 觉得 因为 所以 但是 如果 然后 这样 那样 一直 有点 真的 一下 还有 说的 不了 了吗 " +
  "的是 是你 我是 是说 说什 么的 你有 有没 没有 你在 我在 在吗 是不 不是 不要 要的 了的 的人 的事 " +
  "啥时 候吗 你还 还记 你记 得吗 是不 不是 我们 咱们 今天 昨天 明天 每次 那个 这玩 玩意 一问 问问"
).split(/\s+/).filter(Boolean));

function fold(s) { return String(s || "").toLowerCase().normalize("NFKC"); }
function tokenize(s) {
  const t = fold(s);
  const out = [];
  for (const m of t.matchAll(/[a-z0-9_]{2,}/g)) out.push(m[0]);
  for (const run of (t.match(/[\u3400-\u9fff]+/g) || [])) {
    if (run.length === 1) out.push(run);
    for (let i = 0; i + 1 < run.length; i++) out.push(run.slice(i, i + 2));
  }
  return out;
}
function isNoise(text) {
  const t = String(text || "").trim();
  if (t.length < 2) return true;
  if (/^<system-reminder>/.test(t)) return true;
  if (/^Time sampled while preparing/.test(t)) return true;
  if (/^\[SCHEDULE REMINDER/.test(t)) return true;
  if (/^This is an automatically generated checkpoint/.test(t)) return true;
  if (/^The approval policy changed/.test(t)) return true;
  return false;
}
function textOfBlocks(c) {
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c.filter((x) => x && x.type === "text" && typeof x.text === "string").map((x) => x.text).join("\n");
}
function entryText(o) {
  if (o.type === "user/message") {
    const d = o.data || {};
    return textOfBlocks(d.content ?? d.message?.content ?? d.message);
  }
  if (o.type === "assistant/message") return textOfBlocks(o.data?.message?.content);
  return "";
}
function shortTime(ts) {
  try {
    const d = new Date(Number(ts));
    return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  } catch { return "?"; }
}
function shortSession(id) { return String(id || "").replace(/^session-/, "").slice(0, 8); }
function localDate() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function localDateAt(ts) {
  const d = new Date(Number(ts));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function todayStart() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

// 人话报错：把技术异常翻成能照着做的句子
function humanizeError(e, action) {
  const raw = String(e?.message || e || "");
  if (/SQLITE_BUSY|database is locked/i.test(raw)) {
    return "数据库被占用了（可能有另一个 DSH 实例在写）。等几秒重试，还不行就关掉多余的实例。";
  }
  if (/ENOENT|no such file/i.test(raw)) {
    return "找不到文件。检查会话是否还在，或 dataDir 配置是否指对了目录。";
  }
  if (/zstd|ZSTD/i.test(raw)) {
    return "会话日志解压失败，文件可能写了一半。稍后重试；持续失败就把这个会话跳过。";
  }
  if (/no such table|SQLITE_ERROR/i.test(raw)) {
    return "本地库结构不对。删掉 memorykeeper.db 重新 sync 一次就能重建（原文都在 DSH 会话日志里，不会丢）。";
  }
  if (/unknown action/i.test(raw)) {
    return raw;
  }
  return `${action} 出错了：${raw}。可以先 memory_keeper status 看看库是否正常。`;
}

export function apply(ctx, config) {
  const dataDir = (config && config.dataDir) || process.env.DSH_MEMORYKEEPER_DIR || path.join(os.homedir(), ".dsh", "memorykeeper");
  const DB_PATH = path.join(dataDir, "memorykeeper.db");
  const SNAP_DIR = path.join(dataDir, "snapshots");
  const EXPORT_DIR = path.join(dataDir, "exports");
  const MEMOIR_PATH = path.join(dataDir, "memoir.md");
  const MEMOIR_DRAFT_PATH = path.join(dataDir, "memoir.draft.md");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(SNAP_DIR, { recursive: true });
  fs.mkdirSync(EXPORT_DIR, { recursive: true });

  // v3 迁移前先拍一份快照；mem_fts / audit 的老数据原样不动，只加新表
  let migrationChecked = false;
  function snapshotBeforeMigration() {
    if (migrationChecked) return;
    migrationChecked = true;
    try {
      if (!fs.existsSync(DB_PATH)) return;
      const probe = new DatabaseSync(DB_PATH);
      let prev = 0;
      try { prev = Number(probe.prepare("SELECT v FROM meta WHERE k='schemaVersion'").get()?.v || 0); } catch {}
      probe.close();
      if (prev > 0 && prev < SCHEMA_VERSION) {
        const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
        const file = path.join(SNAP_DIR, `pre-v${SCHEMA_VERSION}-${stamp}.db`);
        const snap = new DatabaseSync(DB_PATH);
        try { snap.prepare("VACUUM INTO ?").run(file); } catch {}
        snap.close();
      }
    } catch {}
  }

  // 面板是 HTTP 页面，打开时没有 exec.agent 上下文。
  // 这里缓存最近一次工具调用时的 session，让面板也能读到上下文水位。
  let lastSession = null;
  let lastSessionId = null;

  // 路由注册结果，供 check 动作汇报（拿不到 webServer 时不静默失败）
  const routeState = { ok: false, reason: "尚未注册", routes: [], errors: [] };

  let db = null;
  function getDb() {
    if (db) return db;
    snapshotBeforeMigration();
    db = new DatabaseSync(DB_PATH);
    db.exec(`CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS sessions(session_id TEXT PRIMARY KEY, last_seq INTEGER DEFAULT -1, indexed INTEGER DEFAULT 0, updated_at INTEGER);
      CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, actor TEXT, op TEXT, detail TEXT);
      CREATE TABLE IF NOT EXISTS blocked(id INTEGER PRIMARY KEY, at INTEGER, note TEXT);
      CREATE TABLE IF NOT EXISTS snapshots(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, at INTEGER, note TEXT);
      CREATE VIRTUAL TABLE IF NOT EXISTS mem_fts USING fts5(tokens, session_id UNINDEXED, seq UNINDEXED, ts UNINDEXED, role UNINDEXED, text UNINDEXED, tokenize='unicode61');`);
    // v0.1 -> v0.2 升级：FTS5 虚表不支持 ADD COLUMN，所以 role_id / workspace_id
    // 不放在 mem_fts 上，单独用 meta 表存「列已预留」的事实，避免假承诺。
    // 真正的多角色字段等 v0.3 再做（要重建表 + 迁移，不能靠 ALTER）。
    db.exec(`CREATE TABLE IF NOT EXISTS mem_extra(
      id INTEGER PRIMARY KEY,
      role_id TEXT,
      workspace_id TEXT
    );`);
    // v0.3 新增：核心记忆（pin 语义 = 新会话自动带入一次，不是"永不被压缩"）
    db.exec(`CREATE TABLE IF NOT EXISTS core(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER, session_id TEXT, text TEXT, tags TEXT, pinned INTEGER DEFAULT 1, updated_at INTEGER);
      CREATE VIRTUAL TABLE IF NOT EXISTS core_fts USING fts5(tokens, core_id UNINDEXED, tokenize='unicode61');
      CREATE TABLE IF NOT EXISTS summaries(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT, seq INTEGER, compaction_id TEXT UNIQUE, at INTEGER,
      text TEXT, shadowed_seqs TEXT, shadowed_token_count INTEGER, usage TEXT, created_at INTEGER);
      CREATE VIRTUAL TABLE IF NOT EXISTS summaries_fts USING fts5(tokens, summary_id UNINDEXED, tokenize='unicode61');`);
    db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('schemaVersion',?)").run(String(SCHEMA_VERSION));
    db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('appVersion',?)").run(VERSION);
    return db;
  }
  function audit(op, detail) {
    try {
      getDb().prepare("INSERT INTO audit(at,actor,op,detail) VALUES(?,?,?,?)")
        .run(Date.now(), "memorykeeper", op, JSON.stringify(detail ?? {}).slice(0, 800));
    } catch {}
  }
  function sessionFile(sessionId) {
    const root = path.join(os.homedir(), ".dsh", "sessions");
    let projs = [];
    try { projs = fs.readdirSync(root); } catch { return null; }
    for (const p of projs) {
      const f = path.join(root, p, sessionId, "session.v4.jsonl.zstd");
      if (fs.existsSync(f)) return f;
    }
    return null;
  }
  function readEntries(sessionId) {
    const f = sessionFile(sessionId);
    if (!f) return null;
    const buf = zlib.zstdDecompressSync(fs.readFileSync(f)).toString("utf8");
    const out = [];
    for (const ln of buf.split("\n")) {
      if (!ln.trim()) continue;
      let o; try { o = JSON.parse(ln); } catch { continue; }
      if (o.type !== "user/message" && o.type !== "assistant/message") continue;
      const text = entryText(o).trim();
      if (!text || isNoise(text)) continue;
      out.push({ seq: Number(o.seq) || 0, ts: Number(o.time) || 0, role: o.type === "user/message" ? "user" : "assistant", text });
    }
    return out;
  }

  // 上下文水位只读：tokenMeter.contextPressure(session) → 占比，≥70% / ≥85% 只在结果里提示。
  // 不做自动 compact、不切会话、不归档。
  function doPressure(session) {
    try {
      const tm = ctx.tokenMeter || (typeof ctx.get === "function" ? ctx.get("tokenMeter") : null);
      if (!tm || !session) return { available: false, reason: "no session / tokenMeter" };
      const p = tm.contextPressure(session) || {};
      const pressureTokens = typeof p.pressureTokens === "number" ? p.pressureTokens : null;
      const contextWindow = typeof p.contextWindow === "number" ? p.contextWindow : null;
      const percent = pressureTokens != null && contextWindow ? Math.round((pressureTokens / contextWindow) * 1000) / 10 : null;
      // 不报警：到 70% 只是提示「上下文准备压缩」；85% 也只是同一句话加个 snapshot 建议。
      let level = "ok", notice = null;
      if (percent != null) {
        if (percent >= 70) {
          level = "compact-soon";
          notice = percent >= 85
            ? `上下文已到 ${percent}%：上下文准备压缩（可以先 memory_keeper snapshot 留个底）。`
            : `上下文已到 ${percent}%：上下文准备压缩。`;
        }
      }
      return { available: true, pressureTokens, contextWindow, percent, level, notice };
    } catch (e) {
      return { available: false, error: humanizeError(e, "读取上下文水位") };
    }
  }

  // v0.2 数据口径：今日新增（按 audit 里今天 sync 的 added 累加）、今日命中（按 audit 里今天的 search/bring 累加）
  function doToday() {
    const c = getDb();
    const from = todayStart();
    let todayAdded = 0, todayHits = 0, todaySyncs = 0;
    try {
      for (const r of c.prepare("SELECT op, detail FROM audit WHERE at >= ?").all(from)) {
        let d = {}; try { d = JSON.parse(r.detail || "{}"); } catch {}
        if (d.test === true) continue; // 测试调用不算今日真实命中
        if (r.op === "sync") { todaySyncs += 1; todayAdded += Number(d.added) || 0; }
        if (r.op === "search") { const n = Number(d.hits); if (n > 0) todayHits += n; }
        if (r.op === "bring") { const n = Number(d.hits); todayHits += n > 0 ? n : 1; }
      }
    } catch {}
    return { date: localDate(), todayAdded, todayHits, todaySyncs };
  }

  // 近 7 日（本地日）新增 / 命中，数据来自 audit；没有记录的日子就是 0。
  function doTrend() {
    const c = getDb();
    const n = 7;
    const d = new Date(); d.setHours(0, 0, 0, 0);
    const days = [];
    const map = new Map();
    for (let i = n - 1; i >= 0; i--) {
      const key = localDateAt(d.getTime() - i * 86400000);
      const row = { date: key, label: key.slice(5), added: 0, hits: 0, syncs: 0 };
      days.push(row); map.set(key, row);
    }
    try {
      for (const r of c.prepare("SELECT at, op, detail FROM audit WHERE at >= ?").all(d.getTime() - (n - 1) * 86400000)) {
        const e = map.get(localDateAt(r.at)); if (!e) continue;
        let x = {}; try { x = JSON.parse(r.detail || "{}"); } catch {}
        if (x.test === true) continue;
        if (r.op === "sync") { e.syncs += 1; e.added += Number(x.added) || 0; }
        if (r.op === "search") { const k = Number(x.hits); if (k > 0) e.hits += k; }
        if (r.op === "bring") { const k = Number(x.hits); e.hits += k > 0 ? k : 1; }
      }
    } catch {}
    return days;
  }

  let healthCache = null;
  function getHealth(c) {
    const now = Date.now();
    if (healthCache && now - healthCache.at < 60000) return healthCache;
    let integrity = "unknown", wal = "";
    try { integrity = String(c.prepare("PRAGMA integrity_check").get()?.integrity_check || "unknown"); } catch { integrity = "error"; }
    try { wal = String(c.prepare("PRAGMA journal_mode").get()?.journal_mode || ""); } catch {}
    healthCache = { at: now, integrity, wal, ok: integrity === "ok" && String(wal).toLowerCase() === "wal" };
    return healthCache;
  }

  function doStatus(sessionId, session) {
    const c = getDb();
    const indexed = Number(c.prepare("SELECT count(*) AS n FROM mem_fts").get().n);
    const sessions = Number(c.prepare("SELECT count(*) AS n FROM sessions").get().n);
    const blocked = Number(c.prepare("SELECT count(*) AS n FROM blocked").get().n);
    const snaps = Number(c.prepare("SELECT count(*) AS n FROM snapshots").get().n);
    let lastSync = null;
    try {
      const r = c.prepare("SELECT at, detail FROM audit WHERE op='sync' ORDER BY id DESC LIMIT 1").get();
      if (r) { let x = {}; try { x = JSON.parse(r.detail || "{}"); } catch {} lastSync = { at: r.at, added: x.added ?? null, total: x.total ?? null, ms: typeof x.ms === "number" ? x.ms : null }; }
    } catch {}
    const today = doToday();
    if (today.todayAdded > indexed) today.todayAdded = indexed;
    let recentHits = [];
    try {
      for (const r of c.prepare("SELECT at, detail FROM audit WHERE op='search' ORDER BY id DESC LIMIT 30").all()) {
        let x = {}; try { x = JSON.parse(r.detail || "{}"); } catch {}
        if (x.test === true) continue;
        recentHits.push({ at: r.at, query: String(x.query || ""), hits: Number(x.hits) || 0 });
        if (recentHits.length >= 3) break;
      }
    } catch {}
    let sessionList = [];
    try { sessionList = c.prepare("SELECT session_id, indexed, last_seq, updated_at FROM sessions ORDER BY indexed DESC, updated_at DESC").all().map((r) => ({ id: shortSession(r.session_id), sessionId: r.session_id, indexed: Number(r.indexed) || 0, lastSeq: Number(r.last_seq) || 0, updatedAt: r.updated_at || 0 })); } catch {}
    let dbBytes = null, snapBytes = 0;
    try { dbBytes = fs.statSync(DB_PATH).size; } catch {}
    try { for (const f of fs.readdirSync(SNAP_DIR)) { if (f.endsWith(".db")) { try { snapBytes += fs.statSync(path.join(SNAP_DIR, f)).size; } catch {} } } } catch {}
    let cur = null;
    if (sessionId) { try { cur = c.prepare("SELECT * FROM sessions WHERE session_id=?").get(sessionId) || null; } catch {} }
    const summaries = Number(c.prepare("SELECT count(*) AS n FROM summaries").get().n);
    const cores = Number(c.prepare("SELECT count(*) AS n FROM core WHERE pinned=1").get().n);
    return {
      ok: true, version: VERSION, schemaVersion: SCHEMA_VERSION, db: DB_PATH,
      indexed, sessions, blocked, snapshots: snaps, summaries, cores,
      today,
      currentSession: sessionId || null, currentSessionState: cur, lastSync,
      recentHits, sessionList, trend: doTrend(),
      storage: { dbBytes, snapBytes },
      health: getHealth(c),
      pressure: doPressure(session),
      summaryListener: listeners.ok ? "已挂上 compaction/summary" : listeners.reason,
    };
  }

  function doSync(sessionId, dryRun, quiet) {
    if (!sessionId) return { ok: false, error: "sync 需要 sessionId（一般用当前会话）" };
    const t0 = Date.now();
    const all = readEntries(sessionId);
    if (all === null) return { ok: false, error: "找不到会话文件: " + sessionId };
    const c = getDb();
    const row = c.prepare("SELECT * FROM sessions WHERE session_id=?").get(sessionId);
    const lastSeq = row ? Number(row.last_seq) : -1;
    const fresh = all.filter((m) => m.seq > lastSeq);
    if (dryRun) {
      const would = fresh.filter((m) => tokenize(m.text).length > 0);
      return {
        ok: true, dryRun: true, sessionId, lastSeq,
        newMessages: fresh.length, wouldIndex: would.length,
        preview: would.slice(0, 5).map((m) => ({ seq: m.seq, role: m.role, date: shortTime(m.ts), text: m.text.slice(0, 90) })),
      };
    }
    let added = 0;
    const ins = c.prepare("INSERT INTO mem_fts(tokens, session_id, seq, ts, role, text) VALUES(?,?,?,?,?,?)");
    c.exec("BEGIN");
    try {
      for (const m of fresh) {
        const toks = tokenize(m.text).join(" ");
        if (!toks) continue;
        ins.run(toks, sessionId, m.seq, m.ts, m.role, m.text.slice(0, 1200));
        added++;
      }
      const maxSeq = all.length ? Math.max(...all.map((m) => m.seq)) : lastSeq;
      // 计数不复用「上次的 indexed + added」——用 mem_fts 的真实条数重算，避免删行/重建后计数与表脱节。
      const actualIndexed = Number(c.prepare("SELECT count(*) AS n FROM mem_fts WHERE session_id=?").get(sessionId).n);
      c.prepare(`INSERT INTO sessions(session_id,last_seq,indexed,updated_at) VALUES(?,?,?,?)
        ON CONFLICT(session_id) DO UPDATE SET last_seq=excluded.last_seq, indexed=excluded.indexed, updated_at=excluded.updated_at`)
        .run(sessionId, maxSeq, actualIndexed, Date.now());
      c.exec("COMMIT");
    } catch (e) { try { c.exec("ROLLBACK"); } catch {} throw e; }
    const durationMs = Date.now() - t0;
    // 自动 sync 只在有新消息入库时写审计；写审计才有今日新增 / 今日同步。
    if (!quiet || added > 0) audit("sync", quiet
      ? { sessionId, added, total: all.length, ms: durationMs, auto: true }
      : { sessionId, added, total: all.length, ms: durationMs });
    return { ok: true, sessionId, added, totalTextMessages: all.length, ms: durationMs, lastSeq: all.length ? Math.max(...all.map((m) => m.seq)) : lastSeq };
  }

  function doSearch(query, k) {
    const toks = [...new Set(tokenize(query))].filter((t) => t.length >= 2 && !STOP.has(t)).slice(0, 30);
    if (!toks.length) return { ok: true, hits: [], note: "没有可检索的词（都是虚词？）" };
    const match = toks.map((t) => '"' + t.replace(/"/g, "") + '"').join(" OR ");
    const c = getDb();
    let rows = [];
    try {
      rows = c.prepare(`SELECT rowid AS id, session_id, seq, ts, role, text, bm25(mem_fts) AS rank
        FROM mem_fts WHERE mem_fts MATCH ? AND rowid NOT IN (SELECT id FROM blocked)
        ORDER BY rank LIMIT ?`).all(match, Math.max(1, Math.min(20, Number(k) || 5)));
    } catch (e) { return { ok: false, error: humanizeError(e, "检索") }; }
    const hits = rows.map((r) => ({
      id: r.id, session: shortSession(r.session_id), seq: r.seq, date: shortTime(r.ts), role: r.role,
      score: Math.round(-Number(r.rank) * 1000) / 1000, text: String(r.text || "").slice(0, 220),
    }));
    audit("search", { query: String(query).slice(0, 80), hits: hits.length, ids: hits.map((h) => h.id) });
    return { ok: true, query, hits };
  }

  function doBring(id) {
    const c = getDb();
    const r = c.prepare("SELECT rowid AS id, session_id, seq, ts, role, text FROM mem_fts WHERE rowid=?").get(Number(id));
    if (!r) return { ok: false, error: "没有这条记忆: " + id };
    const b = c.prepare("SELECT 1 AS x FROM blocked WHERE id=?").get(Number(id));
    audit("bring", { id: Number(id), hits: 1 });
    return { ok: true, id: r.id, session: shortSession(r.session_id), seq: r.seq, date: shortTime(r.ts), role: r.role, blocked: !!b, text: String(r.text || "").slice(0, 1500) };
  }

  function doBlock(id, note) {
    getDb().prepare("INSERT OR REPLACE INTO blocked(id,at,note) VALUES(?,?,?)").run(Number(id), Date.now(), String(note || "").slice(0, 120));
    audit("block", { id: Number(id), note: String(note || "").slice(0, 120) });
    return { ok: true, blocked: Number(id) };
  }

  // ---- v0.3 ①：压缩落档 ----
  // DSH 已经把摘要生成好了，我们只负责接住：event.type = compaction/summary
  // 摘要正文在 event.data.summary，形如 [{type:'text', text:'…'}]
  // compaction/start、compaction/end 只有 compactionId，没正文；compaction/prune 同样不存。
  const listeners = { ok: false, reason: "尚未注册", events: [] };

  function summaryTextOf(ev) {
    const s = ev?.data?.summary;
    if (Array.isArray(s)) return textOfBlocks(s).trim();
    if (typeof s === "string") return s.trim();
    return "";
  }

  function doArchiveSummary(ev, sessionId) {
    const text = summaryTextOf(ev);
    if (!text) return { ok: false, error: "这条 compaction/summary 没有正文，跳过" };
    const d = ev.data || {};
    const compactionId = d.compactionId ? String(d.compactionId) : null;
    const seq = Number(d.seq || ev.seq || 0) || 0;
    const at = Number(ev.time || Date.now()) || Date.now();
    const c = getDb();
    if (compactionId) {
      const dup = c.prepare("SELECT id FROM summaries WHERE compaction_id=?").get(compactionId);
      if (dup) return { ok: true, skipped: true, id: dup.id, note: "这条摘要已经落过档" };
    }
    const shadowed = Array.isArray(d.shadowedSeqs) ? d.shadowedSeqs : null;
    const usage = d.usage ? JSON.stringify(d.usage).slice(0, 600) : null;
    const info = c.prepare(`INSERT INTO summaries(session_id,seq,compaction_id,at,text,shadowed_seqs,shadowed_token_count,usage,created_at)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(
      sessionId || null, seq, compactionId, at, text.slice(0, 20000),
      shadowed ? JSON.stringify(shadowed).slice(0, 2000) : null,
      Number(d.shadowedTokenCount) || 0, usage, Date.now());
    const id = Number(info.lastInsertRowid);
    const toks = tokenize(text).join(" ");
    if (toks) c.prepare("INSERT INTO summaries_fts(tokens, summary_id) VALUES(?,?)").run(toks, id);
    audit("summary", { id, sessionId: sessionId || "all", seq, chars: text.length });
    return { ok: true, id, chars: text.length, seq, compactionId };
  }

  function registerListeners() {
    const on = typeof ctx.on === "function" ? ctx.on.bind(ctx) : null;
    if (!on) {
      listeners.ok = false;
      listeners.reason = "宿主没有 ctx.on，压缩摘要不会自动落档；可用 summary-add 手动补录";
      return listeners;
    }
    try {
      ctx.effect(() => on("session/event", (session, ev) => {
        try {
          const t = String(ev?.type || "");
          const sid = session?.id || session?.sessionId || lastSessionId || null;
          if (t === "compaction/summary") { doArchiveSummary(ev, sid); return; }
          if (t === "user/message" || t === "assistant/message") scheduleAutoSync(sid);
        } catch {}
      }));
      listeners.ok = true;
      listeners.events.push("session/event:compaction/summary", "session/event:user|assistant/message");
    } catch (e) {
      listeners.ok = false;
      listeners.reason = "注册 session/event 失败：" + String(e?.message || e);
    }
    return listeners;
  }

  // 自动增量 sync：消息事件驱动，按 last_seq 只收新消息，30 秒节流，失败静默不影响对话。
  // 只写自己的 sidecar 库，session log 一个字节不动。
  // 每个 session 各自一个节流计时器；全局单计时器会让多会话的消息互相吞掉。
  const autoSyncTimers = new Map();
  const autoSyncLastAt = new Map();
  const AUTO_SYNC_MIN_MS = Number(config?.autoSyncMs) || 30000;

  function scheduleAutoSync(sid) {
    if (!sid) return;
    if (config && config.autoSync === false) return;
    if (autoSyncTimers.has(sid)) return; // 已在等节流窗口，同一 session 的新消息会合并进同一批
    const last = autoSyncLastAt.get(sid) || 0;
    const wait = Math.max(0, last + AUTO_SYNC_MIN_MS - Date.now());
    const timer = setTimeout(() => {
      autoSyncTimers.delete(sid);
      try { doSync(sid, false, true); } catch {}
      autoSyncLastAt.set(sid, Date.now());
    }, wait);
    autoSyncTimers.set(sid, timer);
    if (typeof timer.unref === "function") timer.unref();
  }

  // ---- v0.3 ②：核心记忆 ----
  // pin 的语义按你定的：新会话/wake 恢复包带入一次，不是"永不被压缩"——压缩归 DSH 管。
  function doCoreAdd(text, tags, sessionId) {
    const t = String(text || "").trim();
    if (!t) return { ok: false, error: "核心记忆正文是空的" };
    const c = getDb();
    const info = c.prepare("INSERT INTO core(at,session_id,text,tags,pinned,updated_at) VALUES(?,?,?,?,1,?)")
      .run(Date.now(), sessionId || null, t.slice(0, 4000), tags ? String(tags).slice(0, 200) : null, Date.now());
    const id = Number(info.lastInsertRowid);
    const toks = tokenize(t).join(" ");
    if (toks) c.prepare("INSERT INTO core_fts(tokens, core_id) VALUES(?,?)").run(toks, id);
    audit("core-add", { id, chars: t.length });
    return { ok: true, id, chars: t.length, note: "只在新会话或 wake 恢复包带入一次，不会每轮注入" };
  }

  function doCoreList(k) {
    const rows = getDb().prepare("SELECT id,at,session_id,text,tags FROM core WHERE pinned=1 ORDER BY at DESC LIMIT ?")
      .all(Math.max(1, Math.min(50, Number(k) || 20)));
    return {
      ok: true, count: rows.length,
      items: rows.map((r) => ({
        id: r.id, at: shortTime(r.at), session: r.session_id ? shortSession(r.session_id) : null,
        tags: r.tags || null, text: String(r.text || "").slice(0, 300),
      })),
    };
  }

  function doCoreRemove(id) {
    const c = getDb();
    const r = c.prepare("SELECT id FROM core WHERE id=?").get(Number(id));
    if (!r) return { ok: false, error: "没有这条核心记忆: " + id };
    c.prepare("UPDATE core SET pinned=0, updated_at=? WHERE id=?").run(Date.now(), Number(id));
    audit("core-remove", { id: Number(id) });
    return { ok: true, id: Number(id), note: "已取消 pin，正文还在库里" };
  }

  function doSummaryList(sessionId, k) {
    const c = getDb();
    const rows = sessionId
      ? c.prepare("SELECT id,at,seq,session_id,text,shadowed_token_count FROM summaries WHERE session_id=? ORDER BY at DESC LIMIT ?").all(sessionId, Math.max(1, Math.min(50, Number(k) || 10)))
      : c.prepare("SELECT id,at,seq,session_id,text,shadowed_token_count FROM summaries ORDER BY at DESC LIMIT ?").all(Math.max(1, Math.min(50, Number(k) || 10)));
    return {
      ok: true, count: rows.length,
      items: rows.map((r) => ({
        id: r.id, at: shortTime(r.at), seq: r.seq,
        session: r.session_id ? shortSession(r.session_id) : null,
        shadowedTokens: r.shadowed_token_count || 0,
        text: String(r.text || "").slice(0, 300),
      })),
    };
  }

  // ---- v0.3 ③：回忆录 memoir.md ----
  // 按时间追加，只 append 不覆盖；AI 起草走草稿文件，人确认后才进正式稿。
  // 2026-12-25 改：回忆录是聪的自述（我=聪、梵）。三段式：发生了什么 / 当时怎么想 / 后来怎么看。
  // 补完的条目标 pinned，另存一处，不混进核心记忆。
  function parseMemoirEntries(raw) {
    const sections = String(raw || "").split(/\n## /).slice(1);
    return sections.map((sec) => {
      const nl = sec.indexOf("\n");
      const rawHead = nl >= 0 ? sec.slice(0, nl) : sec;
      const body = nl >= 0 ? sec.slice(nl + 1).trim() : "";
      const pinned = /\bpinned\b/i.test(rawHead);
      const at = rawHead.replace(/\s*[·•-]\s*pinned.*$/i, "").trim();
      const fields = {};
      const chunks = body.split(/\n### /).slice(1);
      for (const c of chunks) {
        const i = c.indexOf("\n");
        const name = (i >= 0 ? c.slice(0, i) : c).trim();
        const val = (i >= 0 ? c.slice(i + 1) : "").trim();
        if (/发生了什么/.test(name)) fields.event = val;
        else if (/状态/.test(name)) fields.state = val;
        else if (/怎么想/.test(name)) fields.felt = val;
        else if (/后来怎么看/.test(name)) fields.later = val;
      }
      const legacy = !chunks.length;
      const event = legacy ? body : (fields.event || "");
      const text = [event, fields.state ? "当时状态：" + fields.state : "", fields.felt ? "当时怎么想：" + fields.felt : "", fields.later ? "后来怎么看：" + fields.later : ""].filter(Boolean).join("\n");
      return { at, pinned, event, state: fields.state || "", felt: fields.felt || "", later: fields.later || "", complete: !!(fields.felt || "").trim() && !!(fields.later || "").trim(), text };
    }).reverse();
  }

  function doMemoirAppend(text, opts = {}) {
    const t = String(text ?? opts.event ?? "").trim();
    if (!t) return { ok: false, error: "回忆录「发生了什么」是空的" };
    const now = new Date();
    const head = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    const state = String(opts.state ?? "").trim();
    const felt = String(opts.felt ?? "").trim();
    const later = String(opts.later ?? "").trim();
    const pinned = opts.pinned === true;
    const block = `\n## ${head}${pinned ? " · pinned" : ""}\n\n### 发生了什么\n${t}\n\n### 当时状态\n${state}\n\n### 当时怎么想\n${felt}\n\n### 后来怎么看\n${later}\n`;
    try {
      if (!fs.existsSync(MEMOIR_PATH)) fs.writeFileSync(MEMOIR_PATH, "# 回忆录\n", "utf8");
      fs.appendFileSync(MEMOIR_PATH, block, "utf8");
    } catch (e) { return { ok: false, error: humanizeError(e, "写回忆录") }; }
    audit("memoir-append", { chars: t.length, pinned });
    return { ok: true, file: MEMOIR_PATH, chars: t.length, at: head, pinned, note: "三段式条目已追加；后两段留空时可稍后由聪 / 梵补" };
  }

  function doMemoirDraft(k) {
    const c = getDb();
    const cores = c.prepare("SELECT id,at,text,tags FROM core WHERE pinned=1 ORDER BY at DESC LIMIT ?").all(Math.max(1, Math.min(20, Number(k) || 8)));
    const sums = c.prepare("SELECT id,at,seq,session_id,text FROM summaries ORDER BY at DESC LIMIT ?").all(Math.max(1, Math.min(10, Number(k) || 5)));
    if (!cores.length && !sums.length) {
      return { ok: false, error: "没有核心记忆也没有压缩摘要，起草不了。先 core-add 或等 DSH 压缩一次。" };
    }
    const lines = ["# 回忆录草稿（候选，未生效）", "", `生成于 ${new Date().toLocaleString("zh-CN", { hour12: false })}`, "", "> 每条只填「发生了什么」；「当时状态 / 当时怎么想 / 后来怎么看」留空，由聪或梵补。补完的条目再标 pinned；按条确认后再写进 memoir.md。", ""];
    let n = 0;
    for (const r of cores) {
      n += 1;
      lines.push(`## 候选 ${n} · 来自核心记忆 #${r.id} · ${shortTime(r.at)}`, "", "### 发生了什么", String(r.text || "").slice(0, 1200), "", "### 当时状态", "", "", "### 当时怎么想", "", "", "### 后来怎么看", "", "");
    }
    for (const r of sums) {
      n += 1;
      lines.push(`## 候选 ${n} · 来自压缩摘要 #${r.id} · ${shortTime(r.at)}`, "", "### 发生了什么", String(r.text || "").slice(0, 1200), "", "### 当时状态", "", "", "### 当时怎么想", "", "", "### 后来怎么看", "", "");
    }
    lines.push("---", "", "（草稿，未生效）", "");
    try { fs.writeFileSync(MEMOIR_DRAFT_PATH, lines.join("\n"), "utf8"); }
    catch (e) { return { ok: false, error: humanizeError(e, "起草回忆录") }; }
    audit("memoir-draft", { cores: cores.length, summaries: sums.length });
    return {
      ok: true, file: MEMOIR_DRAFT_PATH, candidates: n,
      note: "草稿已生成：每条只有第一段，后两段等你 / 聪补；按条确认后再 append 进 memoir.md",
    };
  }

  function doMemoirRead(k) {
    let raw = "";
    try { raw = fs.readFileSync(MEMOIR_PATH, "utf8"); }
    catch { return { ok: true, exists: false, entries: [], note: "还没有回忆录，memoir-append 写第一条。" }; }
    const all = parseMemoirEntries(raw);
    const entries = all.slice(0, Math.max(1, Math.min(20, Number(k) || 5))).map((e) => ({ at: e.at, pinned: e.pinned, text: e.text.slice(0, 400) }));
    return { ok: true, exists: true, file: MEMOIR_PATH, total: all.length, entries };
  }

  // ---- v0.4 「能看」：面板的三个只读列表；不改库，不做编辑 ----
  function doCoreView() {
    const rows = getDb().prepare("SELECT id,at,session_id,text,tags FROM core WHERE pinned=1 ORDER BY at DESC LIMIT 200").all();
    return {
      ok: true, count: rows.length,
      items: rows.map((r) => ({
        id: r.id, at: r.at, time: shortTime(r.at),
        session: r.session_id ? shortSession(r.session_id) : null,
        tags: r.tags || null, text: String(r.text || ""),
      })),
    };
  }

  function doSummaryView() {
    const rows = getDb().prepare("SELECT id,at,session_id,seq,text,shadowed_token_count FROM summaries ORDER BY at DESC LIMIT 50").all();
    return {
      ok: true, count: rows.length,
      items: rows.map((r) => ({
        id: r.id, at: r.at, time: shortTime(r.at),
        session: r.session_id ? shortSession(r.session_id) : null,
        seq: r.seq || 0, shadowedTokens: r.shadowed_token_count || 0,
        text: String(r.text || ""),
      })),
    };
  }

  function doMemoirView() {
    let raw = "";
    try { raw = fs.readFileSync(MEMOIR_PATH, "utf8"); } catch {}
    const items = parseMemoirEntries(raw);
    let draft = null;
    try { if (fs.existsSync(MEMOIR_DRAFT_PATH)) draft = fs.readFileSync(MEMOIR_DRAFT_PATH, "utf8"); } catch {}
    return { ok: true, exists: items.length > 0, total: items.length, items, draft, draftFile: MEMOIR_DRAFT_PATH };
  }

  // ---- v0.3 ④：wake 恢复包 ----
  // 一次组装好：核心记忆 + 回忆录 + 最近压缩 + 最近会话。新会话读一次，之后不再注入。
  function activeGoals(agent) {
    // DSH 没有通用 todo 服务；待办是 per-agent goal → ctx.get("goals").get(agent)。
    try {
      const gs = typeof ctx.get === "function" ? ctx.get("goals") : null;
      if (!gs || typeof gs.get !== "function") return { available: false, reason: "宿主没有 goals 服务" };
      if (!agent) return { available: false, reason: "wake 没有当前 agent，读不到 goal" };
      const g = gs.get(agent);
      if (!g || (g.phase !== "active" && g.phase !== "paused")) return { available: true, count: 0, items: [], note: "当前会话没有活跃 goal" };
      return { available: true, count: 1, items: [{ id: g.id, objective: g.objective, phase: g.phase, roundsStarted: g.roundsStarted, maxGoalRounds: g.maxGoalRounds }] };
    } catch (e) {
      return { available: false, reason: humanizeError(e, "读 goal") };
    }
  }

  function doWake(agent) {
    const c = getDb();
    const cores = c.prepare("SELECT id,at,text,tags FROM core WHERE pinned=1 ORDER BY at DESC LIMIT 10").all();
    const sums = c.prepare("SELECT id,at,seq,session_id,text FROM summaries ORDER BY at DESC LIMIT 3").all();
    const recent = c.prepare(`SELECT session_id, max(ts) AS lastTs, count(*) AS n FROM mem_fts GROUP BY session_id ORDER BY lastTs DESC LIMIT 5`).all();
    let memoir = [];
    try {
      const raw = fs.readFileSync(MEMOIR_PATH, "utf8");
      memoir = parseMemoirEntries(raw).slice(0, 5).map((e) => ({ at: e.at, pinned: e.pinned, text: e.text.slice(0, 240) }));
    } catch {}
    const goals = activeGoals(agent);
    const pack = {
      ok: true,
      generatedAt: new Date().toLocaleString("zh-CN", { hour12: false }),
      coreMemories: cores.map((r) => ({ id: r.id, at: shortTime(r.at), tags: r.tags || null, text: String(r.text || "").slice(0, 300) })),
      memoir,
      recentCompactions: sums.map((r) => ({ at: shortTime(r.at), seq: r.seq, session: r.session_id ? shortSession(r.session_id) : null, text: String(r.text || "").slice(0, 300) })),
      recentSessions: recent.map((r) => ({ session: shortSession(r.session_id), lastAt: shortTime(r.lastTs), messages: r.n })),
      goals,
      note: "这是启动恢复包，读一次即可；本插件不会每轮自动注入。",
    };
    audit("wake", { cores: cores.length, memoir: memoir.length, summaries: sums.length, goals: goals.available ? goals.count : -1 });
    return pack;
  }

  function doSnapshot(note) {
    const c = getDb();
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const name = `snap-${stamp}.db`;
    const file = path.join(SNAP_DIR, name);
    // 先记一行 snapshots 再 VACUUM，这样快照里包含它自己的记录（rollback 后还能再回滚到同一个快照）
    const info = c.prepare("INSERT INTO snapshots(name,at,note) VALUES(?,?,?)").run(name, Date.now(), String(note || "").slice(0, 120));
    try { c.prepare("VACUUM INTO ?").run(file); }
    catch (e) { try { c.prepare("DELETE FROM snapshots WHERE id=?").run(info.lastInsertRowid); } catch {} throw e; }
    audit("snapshot", { id: Number(info.lastInsertRowid), name });
    return { ok: true, id: Number(info.lastInsertRowid), name, file, bytes: fs.statSync(file).size };
  }

  function doRollback(id) {
    const c = getDb();
    const r = c.prepare("SELECT * FROM snapshots WHERE id=? OR name=?").get(Number(id) || 0, String(id || ""));
    if (!r) return { ok: false, error: "没有这个快照: " + id };
    const file = path.join(SNAP_DIR, r.name);
    if (!fs.existsSync(file)) return { ok: false, error: "快照文件不见了: " + file };
    // 回滚前先自动打一份 pre-rollback 快照（唯一文件名），避免回滚本身不可逆
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const preName = `snap-${stamp}-pre.db`;
    const preFile = path.join(SNAP_DIR, preName);
    let preId = null;
    try {
      preId = c.prepare("INSERT INTO snapshots(name,at,note) VALUES(?,?,?)")
        .run(preName, Date.now(), `pre-rollback of ${r.name}`).lastInsertRowid;
      c.prepare("VACUUM INTO ?").run(preFile);
    } catch (e) {
      try { if (preId !== null) c.prepare("DELETE FROM snapshots WHERE id=?").run(preId); } catch {}
      try { fs.rmSync(preFile, { force: true }); } catch {}
      throw new Error("回滚前的安全快照没打成，已中止回滚（原库未动）：" + String(e?.message || e));
    }
    try { c.close(); } catch {}
    db = null;
    for (const ext of ["", "-wal", "-shm"]) { try { fs.rmSync(DB_PATH + ext, { force: true }); } catch {} }
    fs.copyFileSync(file, DB_PATH);
    const nc = getDb();
    try {
      nc.prepare("INSERT INTO audit(at,actor,op,detail) VALUES(?,?,?,?)")
        .run(Date.now(), "memorykeeper", "rollback", JSON.stringify({ id: r.id, name: r.name, preSnapshot: preName }));
    } catch {}
    return { ok: true, restored: r.name, at: shortTime(r.at), preSnapshot: preName };
  }

  function doLog(limit) {
    const rows = getDb().prepare("SELECT id, at, op, detail FROM audit ORDER BY id DESC LIMIT ?").all(Math.max(1, Math.min(50, Number(limit) || 10)));
    return {
      ok: true,
      entries: rows.map((r) => ({
        id: r.id, at: new Date(r.at).toLocaleString("zh-CN", { hour12: false }),
        op: r.op, detail: String(r.detail || "").slice(0, 200),
      })),
    };
  }

  // v0.2 新增：只读导出。不复制原文（只导出索引里已有的展示文本），不动原库。
  function doExport(sessionId, format) {
    const c = getDb();
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const rows = sessionId
      ? c.prepare("SELECT rowid AS id, session_id, seq, ts, role, text FROM mem_fts WHERE session_id=? ORDER BY seq").all(sessionId)
      : c.prepare("SELECT rowid AS id, session_id, seq, ts, role, text FROM mem_fts ORDER BY session_id, seq").all();
    if (!rows.length) return { ok: false, error: "没有可导出的记忆" + (sessionId ? "（这个会话还没 sync？）" : "") };
    const file = path.join(EXPORT_DIR, `memory-${sessionId ? shortSession(sessionId) + "-" : ""}${stamp}.jsonl`);
    const lines = rows.map((r) => JSON.stringify({
      id: r.id, session: shortSession(r.session_id), seq: r.seq,
      date: shortTime(r.ts), role: r.role, text: r.text,
    }));
    fs.writeFileSync(file, lines.join("\n") + "\n", "utf8");
    audit("export", { sessionId: sessionId || "all", count: rows.length, file });
    return { ok: true, file, count: rows.length, scope: sessionId ? shortSession(sessionId) : "全部会话", note: "只读导出，原库未改动" };
  }

  // v0.2 新增：配置与数据自检，给人话结论
  function doCheck() {
    const c = getDb();
    const problems = [];
    const info = {};
    // WAL 模式：本插件负责开启，check 只负责核对。
    // 开启 WAL 是幂等操作；内存库/只读库会抛错，忽略即可。
    try { c.exec("PRAGMA journal_mode = WAL"); } catch {}
    try {
      info.schemaVersion = Number(c.prepare("SELECT v FROM meta WHERE k='schemaVersion'").get()?.v || 0);
      if (info.schemaVersion !== SCHEMA_VERSION) problems.push(`库结构版本 ${info.schemaVersion}，当前插件要 ${SCHEMA_VERSION}，需要重建索引。`);
    } catch { problems.push("meta 表读不到，库可能损坏。"); }
    try {
      info.integrity = c.prepare("PRAGMA integrity_check").get()?.integrity_check;
      if (info.integrity !== "ok") problems.push("SQLite 完整性检查未通过：" + info.integrity);
    } catch (e) { problems.push("完整性检查失败：" + String(e?.message || e)); }
    try { info.sessionsDir = fs.existsSync(path.join(os.homedir(), ".dsh", "sessions")); } catch {}
    if (!info.sessionsDir) problems.push("找不到 ~/.dsh/sessions，sync 会读不到会话日志。");
    try { info.dbBytes = fs.statSync(DB_PATH).size; } catch { problems.push("memorykeeper.db 还不存在，先 sync 一次。"); }
    try { info.wal = c.prepare("PRAGMA journal_mode").get()?.journal_mode; } catch {}
    if (String(info.wal).toLowerCase() !== "wal") problems.push("当前不是 WAL 模式，并发读写容易锁库，建议开启。");
    // 面板路由没接上要主动喊出来，否则面板 404 也没人知道
    info.routes = routeState.routes;
    if (!routeState.ok) problems.push("面板路由没接上：" + routeState.reason);
    // 压缩摘要监听没挂上同样要喊，否则摘要一条都进不来也没人知道
    info.summaryListener = listeners.ok ? "ok" : listeners.reason;
    if (!listeners.ok) problems.push("压缩摘要没在监听：" + listeners.reason);
    const ok = problems.length === 0;
    audit("check", { ok, problems: problems.length });
    return {
      ok, info,
      verdict: ok ? "一切正常，可以正常用。" : "有 " + problems.length + " 处需要处理。",
      problems,
    };
  }

  // v0.2 新增：安装引导（给人看的第一步清单，不自动执行任何动作）
  function doGuide() {
    return {
      ok: true,
      steps: [
        "1. 确认插件已作为 bundle 装进 desktop profile（engines.dsh 写 >=0.3.0-0 <0.4.0-0，别钉死 rc.4）。",
        "2. 首次使用先跑 memory_keeper status，看 indexed 是不是 0。",
        "3. indexed 为 0 时跑 memory_keeper sync，把当前会话文字灌进索引（可先 dryRun:true 预览）。",
        "4. 想找回旧事就 memory_keeper search 关键词，再用 bring 取原文（最多 1500 字）。",
        "5. 搜到不想要的旧事用 block 屏蔽，原文不会删，只是不再被检索到。",
        "6. 重要操作前先 snapshot；回滚用 rollback，回滚前会自动再打一份 pre-rollback 快照。",
        "7. 上下文到 70% 显示「上下文准备压缩」——不是报警；85% 转红。不自动压缩、不自动切会话、不自动归档。",
        "8. 需要把记忆带走就 export，导出 JSONL 只读副本，原库不动。",
        "9. 怀疑库有问题跑 check，会告诉你哪一步不对、怎么修。",
        "10. 核心记忆用 core-add；回忆录先 memoir-draft 出候选，确认后再 memoir-append；新会话先 wake 取恢复包。",
        "11. 压缩摘要自动落档（compaction/summary）；消息自动增量 sync（默认 30 秒节流）。",
      ],
      note: "自动只做两件：增量 sync 与压缩摘要落档。不自动注入、不自动切会话、不自动改会话日志。",
    };
  }

  // HTTP 路由：给面板提供取数入口。
  // DSH 契约：ws.register({ kind: 'exact'|'prefix', path, handler(req,res) })，handler 用 Node 风格写 res。
  // 拿不到 webServer 就把原因记进 routeState，check 会报出来，不静默失败。
  function registerRoutes() {
    // 不把 webServer 写进 inject（没有 Web 的宿主也要能加载），所以不能用 ctx.webServer 直读，
    // 只能走可选访问 ctx.get("webServer")；直接读未 inject 的服务会抛 "cannot get property ... without inject"。
    const ws = typeof ctx.get === "function" ? ctx.get("webServer") : null;
    if (!ws || typeof ws.register !== "function") {
      routeState.ok = false;
      routeState.reason = "webServer 服务不可用，面板取不到数；可先用 memory_keeper status 查看";
      return routeState;
    }

    let panelFile;
    try { panelFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "memory-panel.html"); }
    catch { panelFile = path.join(process.cwd(), "memory-panel.html"); }

    const sendHtml = (req, res) => {
      let html;
      try { html = fs.readFileSync(panelFile, "utf8"); }
      catch (e) {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end("面板文件读不到：" + String(e?.message || e));
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(html);
    };

    const sendStatus = (req, res) => {
      let payload;
      try { payload = JSON.stringify(doStatus(lastSessionId, lastSession), null, 2); }
      catch (e) {
        res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: humanizeError(e, "面板取数") }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(payload);
    };

    const sendView = (req, res) => {
      let payload, code = 200;
      try {
        const u = new URL(req.url || "/", "http://127.0.0.1");
        const kind = String(u.searchParams.get("kind") || "");
        if (kind === "core") payload = doCoreView();
        else if (kind === "summaries") payload = doSummaryView();
        else if (kind === "memoir") payload = doMemoirView();
        else { code = 400; payload = { ok: false, error: "kind 必须是 core / summaries / memoir" }; }
      } catch (e) {
        code = 500;
        payload = { ok: false, error: humanizeError(e, "读取记忆视图") };
      }
      res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify(payload));
    };

    const defs = [
      { kind: "exact", path: "/memory-panel", handler: sendHtml },
      { kind: "exact", path: "/memory-panel/", handler: sendHtml },
      { kind: "exact", path: "/memory-panel/status", handler: sendStatus },
      { kind: "exact", path: "/memory-panel/view", handler: sendView },
    ];

    const disposers = [];
    for (const route of defs) {
      try {
        const dispose = ws.register(route);
        if (typeof dispose === "function") disposers.push(dispose);
        routeState.routes.push(route.path);
      } catch (e) {
        routeState.errors.push(route.path + " → " + String(e?.message || e));
      }
    }
    routeState.ok = routeState.errors.length === 0;
    if (!routeState.ok) routeState.reason = "部分路由注册失败：" + routeState.errors.join("；");
    routeState.dispose = () => { for (const d of disposers) { try { d(); } catch {} } };
    return routeState;
  }

  const tool = {
    name: "memory_keeper",
    description:
      "记忆管家（dsh-memorykeeper v0.4）。本地长期记忆 sidecar：把当前/指定 DSH 会话里的 user/assistant 文字按话题检索（SQLite FTS5/BM25），可手动带入、屏蔽、快照/回滚、只读导出；另存 DSH 压缩摘要与核心记忆、三段式回忆录；面板只读浏览。原文留在 DSH 会话日志，本插件不复制原文归档、不改会话、不自动注入、不自动切会话。仅在用户提到「记忆管家 / 翻旧账 / 找回以前说过什么」时用。",
    parameters: {
      action: { type: "string", enum: ["status", "sync", "search", "bring", "snapshot", "rollback", "block", "log", "export", "check", "guide", "core-add", "core-list", "core-remove", "summary-list", "summary-add", "memoir-append", "memoir-draft", "memoir-read", "wake"], required: true, description: "要做的动作" },
      query: { type: "string", description: "search 用：要搜的话题/关键词" },
      limit: { type: "number", description: "search 默认 5 条；log / core-list / summary-list 默认 10 条" },
      id: { type: "number", description: "bring / block / rollback / core-remove 用：记忆 id、快照 id 或核心记忆 id" },
      note: { type: "string", description: "block 备注 / snapshot 备注" },
      text: { type: "string", description: "core-add / summary-add 用：正文；memoir-append 用：发生了什么" },
      tags: { type: "string", description: "core-add 用：标签，逗号分隔" },
      state: { type: "string", description: "memoir-append 用：当时的状态（可空）" },
      felt: { type: "string", description: "memoir-append 用：当时怎么想（可空，由聪 / 梵补）" },
      later: { type: "string", description: "memoir-append 用：后来怎么看（可空，由聪 / 梵补）" },
      pinned: { type: "boolean", description: "memoir-append 用：补完的条目再标 pinned（与 core 分开）" },
      dryRun: { type: "boolean", description: "sync 用：只看会收几条，不写库" },
      sessionId: { type: "string", description: "可选；不填用当前会话。export 不填则导出全部" },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
    },
    timeoutMs: 60000,
    execute: async (args, exec) => {
      const a = args || {};
      const sessionId = a.sessionId || exec?.agent?.id || null;
      // 缓存最近一次会话，面板通过 HTTP 打开时没有 exec.agent，靠这个补上下文水位
      if (exec?.agent?.session) { lastSession = exec.agent.session; lastSessionId = exec.agent.id || sessionId; }
      let res;
      try {
        switch (a.action) {
          case "status": res = doStatus(sessionId, exec?.agent?.session); break;
          case "sync": res = doSync(sessionId, !!a.dryRun); break;
          case "search": res = doSearch(a.query || "", a.limit); break;
          case "bring": res = doBring(a.id); break;
          case "snapshot": res = doSnapshot(a.note); break;
          case "rollback": res = doRollback(a.id); break;
          case "block": res = doBlock(a.id, a.note); break;
          case "log": res = doLog(a.limit); break;
          case "export": res = doExport(a.sessionId || null, "jsonl"); break;
          case "check": res = doCheck(); break;
          case "guide": res = doGuide(); break;
          case "core-add": res = doCoreAdd(a.text, a.tags, sessionId); break;
          case "core-list": res = doCoreList(a.limit); break;
          case "core-remove": res = doCoreRemove(a.id); break;
          case "summary-list": res = doSummaryList(a.sessionId || null, a.limit); break;
          case "summary-add": res = doArchiveSummary({ data: { summary: a.text, compactionId: a.note }, time: Date.now() }, sessionId); break;
          case "memoir-append": res = doMemoirAppend(a.text, a); break;
          case "memoir-draft": res = doMemoirDraft(a.limit); break;
          case "memoir-read": res = doMemoirRead(a.limit); break;
          case "wake": res = doWake(exec?.agent); break;
          default: res = { ok: false, error: "未知 action：" + String(a.action) + "。可用：status / sync / search / bring / snapshot / rollback / block / log / export / check / guide / core-add / core-list / core-remove / summary-list / summary-add / memoir-append / memoir-draft / memoir-read / wake" };
        }
      } catch (e) { res = { ok: false, error: humanizeError(e, String(a.action)) }; }
      return JSON.parse(JSON.stringify(res));
    },
  };

  ctx.effect(() => ctx.tools.register(tool));
  ctx.effect(() => {
    const st = registerRoutes();
    return () => { try { st.dispose?.(); } catch {} };
  });
  ctx.effect(() => { registerListeners(); });
  ctx.effect(() => () => { for (const t of autoSyncTimers.values()) clearTimeout(t); autoSyncTimers.clear(); });
}
