// dsh-memorykeeper v0.1 —— 「记忆管家」（2026-12-24）
// 原则：原文归 DSH（session log 只追加，不复制、不改写）；本插件只做一个本地 sidecar 库：
//   - FTS5/BM25 词面索引（引用 sessionId + seq，excerpt 用于显示）
//   - 手动命令：status / sync / search / bring / snapshot / rollback / block / log
//   - 不自动注入、不自动切会话、不自动归档；不联网；不读 key
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";

export const inject = ["tools", "tokenMeter"];

const SCHEMA_VERSION = 1;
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
  if (o.type === "assistant/message") {
    return textOfBlocks(o.data?.message?.content);
  }
  return "";
}
function shortTime(ts) {
  try { const d = new Date(Number(ts)); return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; } catch { return "?"; }
}
function shortSession(id) { return String(id || "").replace(/^session-/, "").slice(0, 8); }

export function apply(ctx, config) {
  const dataDir = (config && config.dataDir) || process.env.DSH_MEMORYKEEPER_DIR || path.join(os.homedir(), ".dsh", "memorykeeper");
  const DB_PATH = path.join(dataDir, "memorykeeper.db");
  const SNAP_DIR = path.join(dataDir, "snapshots");
  fs.mkdirSync(SNAP_DIR, { recursive: true });

  let db = null;
  function getDb() {
    if (db) return db;
    db = new DatabaseSync(DB_PATH);
    db.exec(`CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS sessions(session_id TEXT PRIMARY KEY, last_seq INTEGER DEFAULT -1, indexed INTEGER DEFAULT 0, updated_at INTEGER);
      CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, actor TEXT, op TEXT, detail TEXT);
      CREATE TABLE IF NOT EXISTS blocked(id INTEGER PRIMARY KEY, at INTEGER, note TEXT);
      CREATE TABLE IF NOT EXISTS snapshots(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, at INTEGER, note TEXT);
      CREATE VIRTUAL TABLE IF NOT EXISTS mem_fts USING fts5(tokens, session_id UNINDEXED, seq UNINDEXED, ts UNINDEXED, role UNINDEXED, text UNINDEXED, tokenize='unicode61');`);
    db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('schemaVersion',?)").run(String(SCHEMA_VERSION));
    return db;
  }
  function audit(op, detail) {
    try { getDb().prepare("INSERT INTO audit(at,actor,op,detail) VALUES(?,?,?,?)").run(Date.now(), "memorykeeper", op, JSON.stringify(detail ?? {}).slice(0, 800)); } catch {}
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
    const lines = buf.split("\n");
    const out = [];
    for (const ln of lines) {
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
      let level = "unknown";
      let notice = null;
      if (percent != null) {
        if (percent >= 85) {
          level = "critical";
          notice = `上下文已到 ${percent}%（≥85%）：先 memory_keeper snapshot 落盘，尽快手动收尾、开新会话；本插件不会自动切换或归档。`;
        } else if (percent >= 70) {
          level = "warn";
          notice = `上下文已到 ${percent}%（≥70%）：记得先 memory_keeper snapshot，可以准备开新会话了。`;
        } else {
          level = "ok";
        }
      }
      return { available: true, pressureTokens, contextWindow, percent, level, notice };
    } catch (e) {
      return { available: false, error: String(e?.message || e) };
    }
  }

  function doStatus(sessionId, session) {
    const c = getDb();
    const indexed = Number(c.prepare("SELECT count(*) AS n FROM mem_fts").get().n);
    const sessions = Number(c.prepare("SELECT count(*) AS n FROM sessions").get().n);
    const blocked = Number(c.prepare("SELECT count(*) AS n FROM blocked").get().n);
    const snaps = Number(c.prepare("SELECT count(*) AS n FROM snapshots").get().n);
    let lastSync = null;
    try { lastSync = c.prepare("SELECT at, detail FROM audit WHERE op='sync' ORDER BY id DESC LIMIT 1").get() || null; } catch {}
    let cur = null;
    if (sessionId) { try { cur = c.prepare("SELECT * FROM sessions WHERE session_id=?").get(sessionId) || null; } catch {} }
    return { ok: true, version: "0.1.0", schemaVersion: SCHEMA_VERSION, db: DB_PATH, indexed, sessions, blocked, snapshots: snaps,
      currentSession: sessionId || null, currentSessionState: cur, lastSync, pressure: doPressure(session) };
  }

  function doSync(sessionId, dryRun) {
    if (!sessionId) return { ok: false, error: "sync 需要 sessionId（一般用当前会话）" };
    const all = readEntries(sessionId);
    if (all === null) return { ok: false, error: "找不到会话文件: " + sessionId };
    const c = getDb();
    const row = c.prepare("SELECT * FROM sessions WHERE session_id=?").get(sessionId);
    const lastSeq = row ? Number(row.last_seq) : -1;
    const fresh = all.filter((m) => m.seq > lastSeq);
    if (dryRun) {
      const would = fresh.filter((m) => tokenize(m.text).length > 0);
      return { ok: true, dryRun: true, sessionId, lastSeq, newMessages: fresh.length, wouldIndex: would.length,
        preview: would.slice(0, 5).map((m) => ({ seq: m.seq, role: m.role, date: shortTime(m.ts), text: m.text.slice(0, 90) })) };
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
      c.prepare("INSERT INTO sessions(session_id,last_seq,indexed,updated_at) VALUES(?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET last_seq=excluded.last_seq, indexed=sessions.indexed+excluded.indexed, updated_at=excluded.updated_at").run(sessionId, maxSeq, added, Date.now());
      c.exec("COMMIT");
    } catch (e) { try { c.exec("ROLLBACK"); } catch {} throw e; }
    audit("sync", { sessionId, added, total: all.length });
    return { ok: true, sessionId, added, totalTextMessages: all.length, lastSeq: all.length ? Math.max(...all.map((m) => m.seq)) : lastSeq };
  }

  function doSearch(query, k) {
    const toks = [...new Set(tokenize(query))].filter((t) => t.length >= 2 && !STOP.has(t)).slice(0, 30);
    if (!toks.length) return { ok: true, hits: [], note: "没有可检索的词（都是虚词？）" };
    const match = toks.map((t) => '"' + t.replace(/"/g, "") + '"').join(" OR ");
    const c = getDb();
    let rows = [];
    try {
      rows = c.prepare("SELECT rowid AS id, session_id, seq, ts, role, text, bm25(mem_fts) AS rank FROM mem_fts WHERE mem_fts MATCH ? AND rowid NOT IN (SELECT id FROM blocked) ORDER BY rank LIMIT ?").all(match, Math.max(1, Math.min(20, Number(k) || 5)));
    } catch (e) { return { ok: false, error: String(e?.message || e) }; }
    const hits = rows.map((r) => ({ id: r.id, session: shortSession(r.session_id), seq: r.seq, date: shortTime(r.ts), role: r.role, score: Math.round(-Number(r.rank) * 1000) / 1000, text: String(r.text || "").slice(0, 220) }));
    audit("search", { query: String(query).slice(0, 80), hits: hits.length, ids: hits.map((h) => h.id) });
    return { ok: true, query, hits };
  }

  function doBring(id) {
    const c = getDb();
    const r = c.prepare("SELECT rowid AS id, session_id, seq, ts, role, text FROM mem_fts WHERE rowid=?").get(Number(id));
    if (!r) return { ok: false, error: "没有这条记忆: " + id };
    const b = c.prepare("SELECT 1 AS x FROM blocked WHERE id=?").get(Number(id));
    audit("bring", { id: Number(id) });
    return { ok: true, id: r.id, session: shortSession(r.session_id), seq: r.seq, date: shortTime(r.ts), role: r.role, blocked: !!b, text: String(r.text || "").slice(0, 1500) };
  }

  function doBlock(id, note) {
    getDb().prepare("INSERT OR REPLACE INTO blocked(id,at,note) VALUES(?,?,?)").run(Number(id), Date.now(), String(note || "").slice(0, 120));
    audit("block", { id: Number(id), note: String(note || "").slice(0, 120) });
    return { ok: true, blocked: Number(id) };
  }

  function doSnapshot(note) {
    const c = getDb();
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const name = `snap-${stamp}.db`;
    const file = path.join(SNAP_DIR, name);
    // 先记一行 snapshots 再 VACUUM，这样快照里包含它自己的记录（rollback 后还能再回滚到同一个快照）
    const info = c.prepare("INSERT INTO snapshots(name,at,note) VALUES(?,?,?)").run(name, Date.now(), String(note || "").slice(0, 120));
    try { c.prepare("VACUUM INTO ?").run(file); } catch (e) { try { c.prepare("DELETE FROM snapshots WHERE id=?").run(info.lastInsertRowid); } catch {} throw e; }
    audit("snapshot", { id: Number(info.lastInsertRowid), name });
    return { ok: true, id: Number(info.lastInsertRowid), name, file, bytes: fs.statSync(file).size };
  }

  function doRollback(id) {
    const c = getDb();
    const r = c.prepare("SELECT * FROM snapshots WHERE id=? OR name=?").get(Number(id) || 0, String(id || ""));
    if (!r) return { ok: false, error: "没有这个快照: " + id };
    const file = path.join(SNAP_DIR, r.name);
    if (!fs.existsSync(file)) return { ok: false, error: "快照文件不见了: " + file };
    try { c.close(); } catch {}
    db = null;
    for (const ext of ["", "-wal", "-shm"]) { try { fs.rmSync(DB_PATH + ext, { force: true }); } catch {} }
    fs.copyFileSync(file, DB_PATH);
    audit("rollback", { id: r.id, name: r.name });
    return { ok: true, restored: r.name, at: shortTime(r.at) };
  }

  function doLog(limit) {
    const rows = getDb().prepare("SELECT id, at, op, detail FROM audit ORDER BY id DESC LIMIT ?").all(Math.max(1, Math.min(50, Number(limit) || 10)));
    return { ok: true, entries: rows.map((r) => ({ id: r.id, at: new Date(r.at).toLocaleString("zh-CN", { hour12: false }), op: r.op, detail: String(r.detail || "").slice(0, 200) })) };
  }

  const tool = {
    name: "memory_keeper",
    description:
      "记忆管家（dsh-memorykeeper v0.1）。本地长期记忆 sidecar：把当前/指定 DSH 会话里的 user/assistant 文字按话题检索（SQLite FTS5/BM25），可手动带入、屏蔽、快照/回滚。原文留在 DSH 会话日志，本插件不复制原文归档、不改会话、不自动注入、不自动切会话。仅在用户提到「记忆管家 / 翻旧账 / 找回以前说过什么」时用。",
    parameters: {
      action: { type: "string", enum: ["status", "sync", "search", "bring", "snapshot", "rollback", "block", "log"], required: true, description: "要做的动作" },
      query: { type: "string", description: "search 用：要搜的话题/关键词" },
      limit: { type: "number", description: "search 默认 5 条；log 默认 10 条" },
      id: { type: "number", description: "bring / block / rollback 用：记忆 id 或快照 id" },
      note: { type: "string", description: "block 备注 / snapshot 备注" },
      dryRun: { type: "boolean", description: "sync 用：只看会收几条，不写库" },
      sessionId: { type: "string", description: "可选；不填用当前会话" },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
    },
    timeoutMs: 60000,
    execute: async (args, exec) => {
      const a = args || {};
      const sessionId = a.sessionId || exec?.agent?.id || null;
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
          default: res = { ok: false, error: "未知 action：" + String(a.action) };
        }
      } catch (e) { res = { ok: false, error: String(e?.message || e) }; }
      return JSON.parse(JSON.stringify(res));
    },
  };

  ctx.effect(() => ctx.tools.register(tool));
}
