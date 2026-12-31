// dsh-memorykeeper v0.7.2 —— 「记忆管家」（2026-12-26）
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
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

export const inject = ["tools", "tokenMeter", "systemPrompt"];

const SCHEMA_VERSION = 6;
const VERSION = "0.8.0";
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

const MK_BOOT_LOG = "C:/Users/Lenovo/.dsh/mk-boot.log";
function mkBoot(tag, extra) {
  try {
    fs.appendFileSync(MK_BOOT_LOG, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, tag, ...extra }) + "\n");
  } catch {}
}

// 面板二次确认凭证：进程内内存表，5 分钟有效，一次性消费。
// 只约束面板 HTTP 写入口；memory_keeper 工具动作仍走旧的直通路径，不受这里影响。
export function confirmPayloadHash(text, cap = 20000) {
  return crypto.createHash("sha256").update(String(text ?? "").trim().slice(0, cap), "utf8").digest("hex");
}

// 偏好写入口里免凭证的动作：list 只读，add 只是加候选、不生效。
export const PREF_FREE_ACTIONS = new Set(["list", "add"]);

// 偏好凭证的 hash 口径：签发端和消费端都走这一个函数，避免两边算出来不一样。
// 无参数的动作（confirm / reject / delete / mute）用空串；pin / on 必须显式传布尔，
// 由调用方先做 typeof 校验，这里只负责归一成 "1"/"0"，不再用 !== false 兜底。
export function prefPayloadHash(action, body) {
  const norm = (v) => (v === true ? "1" : v === false ? "0" : "");
  switch (action) {
    case "pin": return norm(body?.pin);
    case "on": return norm(body?.enabled);
    case "edit": return String(body?.text ?? "").trim().slice(0, 400);
    case "scope": return [String(body?.scope ?? ""), String(body?.workspaceId ?? "")].join("\u0000");
    default: return "";
  }
}

export function createConfirmTokenStore(ttlMs = 5 * 60 * 1000) {
  const tokens = new Map();
  const sweep = (now) => { for (const [k, v] of tokens) if (v.exp <= now) tokens.delete(k); };
  const idOf = (v) => Number(v) || 0; // on / mute 没有目标 id，统一记 0，避免 NaN 比对恒不相等
  return {
    issue({ kind, action, id, payloadHash }) {
      const now = Date.now();
      sweep(now);
      const token = crypto.randomBytes(32).toString("hex");
      tokens.set(token, { kind, action, id: idOf(id), payloadHash: String(payloadHash ?? ""), exp: now + ttlMs });
      return { token, expiresAt: now + ttlMs };
    },
    consume(token, expect) {
      const key = String(token ?? "");
      if (!key) return { ok: false, code: 400, error: "缺少二次确认凭证" };
      sweep(Date.now());
      const rec = tokens.get(key);
      if (!rec) return { ok: false, code: 409, error: "确认已失效，请重新获取" };
      if (
        rec.kind !== expect?.kind ||
        rec.action !== expect?.action ||
        rec.id !== idOf(expect?.id) ||
        rec.payloadHash !== String(expect?.payloadHash ?? "")
      ) {
        return { ok: false, code: 409, error: "确认信息与目标不符" };
      }
      tokens.delete(key);
      return { ok: true };
    },
    size() { return tokens.size; },
  };
}

export function apply(ctx, config) {
  let wsProbe = "unread";
  try {
    const w = typeof ctx.get === "function" ? ctx.get("webServer") : null;
    wsProbe = w ? (typeof w.register === "function" ? "ok" : "no-register") : "null";
  } catch (e) { wsProbe = "throw:" + String(e?.message || e); }
  mkBoot("apply", { wsProbe, configKeys: config ? Object.keys(config) : [] });
  const dataDir = (config && config.dataDir) || process.env.DSH_MEMORYKEEPER_DIR || path.join(os.homedir(), ".dsh", "memorykeeper");
  const DB_PATH = path.join(dataDir, "memorykeeper.db");
  // 面板写入口的一次性确认凭证表（仅进程内存，不落库）
  const confirmTokens = createConfirmTokenStore();

  // ---- 记忆范围（v0.8 / schema 6）----
  // 两个维度：workspace_id 是工作区/项目边界，role_id 是同一工作区里的人格边界。
  // 缺省统一空串；显式传入必须是合法非空字符串，传错就报错，不静默兜底。
  // 从会话对象上取不到范围时，新数据标 unscoped，默认读范围不会读到它。
  const SCOPE_SCOPED = "scoped";
  const SCOPE_UNSCOPED = "unscoped";

  function explicitScopeValue(v, label) {
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "string") throw new Error(label + " 必须是字符串");
    const t = v.trim();
    if (!t) throw new Error(label + " 不能是空串");
    if (t.length > 128) throw new Error(label + " 太长（上限 128 字）");
    return t;
  }

  // 会话对象上的值不保证干净，宽松处理：不是非空字符串就当作没拿到。
  function sessionScopeValue(v) {
    if (typeof v !== "string") return undefined;
    const t = v.trim();
    return t && t.length <= 128 ? t : undefined;
  }

  function resolveScope(explicitWorkspaceId, explicitRoleId, session, opts = {}) {
    const ews = explicitScopeValue(explicitWorkspaceId, "workspaceId");
    const erole = explicitScopeValue(explicitRoleId, "roleId");
    const sws = sessionScopeValue(session?.workspaceId ?? session?.workspace_id);
    const srole = sessionScopeValue(session?.roleId ?? session?.role_id);
    const hasScope = ews !== undefined || erole !== undefined || sws !== undefined || srole !== undefined;
    // 有会话对象却拿不到范围，说明这次是「偶发缺范围」，写入标 unscoped，不进默认读范围；
    // 完全没有会话上下文（手动工具调用）不算偶发，照旧落默认桶。
    const unscoped = opts.write === true && !!session && !hasScope;
    return {
      workspace_id: ews ?? sws ?? "",
      role_id: erole ?? srole ?? "",
      state: unscoped ? SCOPE_UNSCOPED : SCOPE_SCOPED,
    };
  }

  function scopeSql(alias) {
    return `COALESCE(${alias}.workspace_id,'')=? AND COALESCE(${alias}.role_id,'')=? AND COALESCE(${alias}.scope_state,'${SCOPE_SCOPED}')=?`;
  }
  const SNAP_DIR = path.join(dataDir, "snapshots");
  const EXPORT_DIR = path.join(dataDir, "exports");
  const MEMOIR_PATH = path.join(dataDir, "memoir.md");
  // 草稿按范围拆文件：workspace_id + role_id 的短哈希做后缀，A 起草不会覆盖 B。
  // 旧的全局 memoir.draft.md 从此不再读写，留作废档。
  function memoirDraftPath(scope) {
    const key = String(scope?.workspace_id || "") + "\u0000" + String(scope?.role_id || "");
    const h = crypto.createHash("sha1").update(key, "utf8").digest("hex").slice(0, 10);
    return path.join(dataDir, `memoir.draft.${h}.md`);
  }
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(SNAP_DIR, { recursive: true });
  fs.mkdirSync(EXPORT_DIR, { recursive: true });

  // 迁移前先拍快照，并把这份快照登记进 snapshots 表——否则 doRollback 查表时找不到它。
  // 快照失败一律抛出，不往下走：宁可这次打不开，也不要带着未备份的库升级。
  let migrationChecked = false;
  function snapshotBeforeMigration() {
    if (migrationChecked) return;
    if (!fs.existsSync(DB_PATH)) { migrationChecked = true; return; }

    let prev = 0;
    const probe = new DatabaseSync(DB_PATH);
    try {
      const hasMeta = probe.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'").get();
      if (hasMeta) {
        const row = probe.prepare("SELECT v FROM meta WHERE k='schemaVersion'").get();
        prev = row ? Number(row.v) || 0 : 0;
      }
    } finally {
      try { probe.close(); } catch {}
    }

    if (!(prev > 0 && prev < SCHEMA_VERSION)) { migrationChecked = true; return; }

    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const name = `pre-v${SCHEMA_VERSION}-${stamp}.db`;
    const file = path.join(SNAP_DIR, name);
    const snap = new DatabaseSync(DB_PATH);
    let rowId = null;
    try {
      snap.exec("CREATE TABLE IF NOT EXISTS snapshots(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, at INTEGER, note TEXT)");
      rowId = Number(snap.prepare("INSERT INTO snapshots(name,at,note) VALUES(?,?,?)")
        .run(name, Date.now(), `auto before schema v${SCHEMA_VERSION}`).lastInsertRowid);
      snap.prepare("VACUUM INTO ?").run(file);   // 失败就让它抛，不 catch
    } catch (e) {
      try { if (rowId !== null) snap.prepare("DELETE FROM snapshots WHERE id=?").run(rowId); } catch {}
      try { fs.rmSync(file, { force: true }); } catch {}
      throw new Error("迁移前的快照没打成，已中止升级（原库未动）：" + String(e?.message || e));
    } finally {
      try { snap.close(); } catch {}
    }
    migrationChecked = true;
  }

  // 面板是 HTTP 页面，打开时没有 exec.agent 上下文。
  // 这里缓存最近一次工具调用时的 session，让面板也能读到上下文水位。
  let lastSession = null;
  let lastSessionId = null;

  // 路由注册结果，供 check 动作汇报（拿不到 webServer 时不静默失败）
  // mounted 表示真的挂上了；attempts 是兜底探测次数，方便 check 说明"等过但没等到"
  const routeState = { ok: false, reason: "等待宿主 webServer 服务就绪", routes: [], errors: [], mounted: false, attempts: 0 };
  let routeDisposed = false;
  let routeTimer = null;
  let routeInjectFiber = null;

  let dbModule = null;
  function getDb() {
    if (dbModule) return dbModule;
    snapshotBeforeMigration();
    const conn = new DatabaseSync(DB_PATH);
    const db = conn;   // 迁移期间先用局部名，全部成功后才落到模块级 dbModule
    db.exec(`CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS sessions(session_id TEXT PRIMARY KEY, last_seq INTEGER DEFAULT -1, indexed INTEGER DEFAULT 0, updated_at INTEGER,
        workspace_id TEXT NOT NULL DEFAULT '', role_id TEXT NOT NULL DEFAULT '', scope_state TEXT NOT NULL DEFAULT 'scoped');
      CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, actor TEXT, op TEXT, detail TEXT,
        workspace_id TEXT NOT NULL DEFAULT '', role_id TEXT NOT NULL DEFAULT '', scope_state TEXT NOT NULL DEFAULT 'scoped');
      CREATE TABLE IF NOT EXISTS blocked(id INTEGER PRIMARY KEY, at INTEGER, note TEXT);
      CREATE TABLE IF NOT EXISTS snapshots(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, at INTEGER, note TEXT);
      CREATE VIRTUAL TABLE IF NOT EXISTS mem_fts USING fts5(tokens, session_id UNINDEXED, seq UNINDEXED, ts UNINDEXED, role UNINDEXED, text UNINDEXED,
        workspace_id UNINDEXED, role_id UNINDEXED, scope_state UNINDEXED, tokenize='unicode61');`);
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
      at INTEGER, session_id TEXT, text TEXT, tags TEXT, pinned INTEGER DEFAULT 1, updated_at INTEGER,
      workspace_id TEXT NOT NULL DEFAULT '', role_id TEXT NOT NULL DEFAULT '', scope_state TEXT NOT NULL DEFAULT 'scoped');
      CREATE VIRTUAL TABLE IF NOT EXISTS core_fts USING fts5(tokens, core_id UNINDEXED, tokenize='unicode61');
      CREATE TABLE IF NOT EXISTS summaries(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT, seq INTEGER, compaction_id TEXT UNIQUE, at INTEGER,
      text TEXT, shadowed_seqs TEXT, shadowed_token_count INTEGER, usage TEXT, created_at INTEGER,
      edited_text TEXT,
      workspace_id TEXT NOT NULL DEFAULT '', role_id TEXT NOT NULL DEFAULT '', scope_state TEXT NOT NULL DEFAULT 'scoped');
      CREATE TABLE IF NOT EXISTS prefs(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL, session_id TEXT, workspace_id TEXT,
      text TEXT NOT NULL, source TEXT, origin TEXT, at INTEGER,
      status TEXT NOT NULL DEFAULT 'pending_review',
      pinned INTEGER NOT NULL DEFAULT 0,
      uses INTEGER NOT NULL DEFAULT 0, last_used_at INTEGER);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_prefs_unique
      ON prefs(scope, IFNULL(session_id,''), IFNULL(workspace_id,''), text);
      CREATE VIRTUAL TABLE IF NOT EXISTS summaries_fts USING fts5(tokens, summary_id UNINDEXED, tokenize='unicode61');`);
    // schema 5 -> 6：记忆范围两维（workspace_id / role_id），外加 scope_state 区分「有范围」和「没拿到范围」。
    // fts5 虚表不能 ADD COLUMN，只能建新表回填再改名；普通表直接加列，历史行用 DEFAULT 落默认范围。
    db.exec("BEGIN");
    try {
      const addCol = (table, ddl) => {
        const names = db.prepare(`PRAGMA table_info(${table})`).all().map((x) => x.name);
        const col = ddl.split(/\s+/)[0];
        if (!names.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
      };
      addCol("summaries", "edited_text TEXT");
      addCol("summaries", "workspace_id TEXT NOT NULL DEFAULT ''");
      addCol("summaries", "role_id TEXT NOT NULL DEFAULT ''");
      addCol("summaries", "scope_state TEXT NOT NULL DEFAULT 'scoped'");
      addCol("core", "workspace_id TEXT NOT NULL DEFAULT ''");
      addCol("core", "role_id TEXT NOT NULL DEFAULT ''");
      addCol("core", "scope_state TEXT NOT NULL DEFAULT 'scoped'");
      addCol("sessions", "workspace_id TEXT NOT NULL DEFAULT ''");
      addCol("sessions", "role_id TEXT NOT NULL DEFAULT ''");
      addCol("sessions", "scope_state TEXT NOT NULL DEFAULT 'scoped'");
      addCol("audit", "workspace_id TEXT NOT NULL DEFAULT ''");
      addCol("audit", "role_id TEXT NOT NULL DEFAULT ''");
      addCol("audit", "scope_state TEXT NOT NULL DEFAULT 'scoped'");

      const memCols = db.prepare("PRAGMA table_info(mem_fts)").all().map((x) => x.name);
      if (!memCols.includes("workspace_id")) {
        db.exec(`CREATE VIRTUAL TABLE mem_fts_v6 USING fts5(tokens, session_id UNINDEXED, seq UNINDEXED, ts UNINDEXED, role UNINDEXED, text UNINDEXED,
            workspace_id UNINDEXED, role_id UNINDEXED, scope_state UNINDEXED, tokenize='unicode61');
          INSERT INTO mem_fts_v6(tokens, session_id, seq, ts, role, text, workspace_id, role_id, scope_state)
            SELECT tokens, session_id, seq, ts, role, text, '', '', 'scoped' FROM mem_fts;
          DROP TABLE mem_fts;
          ALTER TABLE mem_fts_v6 RENAME TO mem_fts;`);
      }
      db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('schemaVersion',?)").run(String(SCHEMA_VERSION));
      db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('appVersion',?)").run(VERSION);
      db.exec("COMMIT");
    } catch (e) {
      try { db.exec("ROLLBACK"); } catch {}
      throw e;
    }
    dbModule = conn;
    return dbModule;
  }
  // 审计行也带范围：今日计数 / 趋势要靠这三列按范围统计，不带就只能是全局读数。
  function audit(op, detail, scope) {
    try {
      getDb().prepare("INSERT INTO audit(at,actor,op,detail,workspace_id,role_id,scope_state) VALUES(?,?,?,?,?,?,?)")
        .run(Date.now(), "memorykeeper", op, JSON.stringify(detail ?? {}).slice(0, 800),
          scope?.workspace_id ?? "", scope?.role_id ?? "", scope?.state ?? SCOPE_SCOPED);
    } catch {}
  }
  // 写操作用的审计：插入失败必须抛出，让外层事务整体回滚。只读、探针、面板拉数继续用 audit 的 best-effort 语义。
  function auditOrThrow(op, detail, scope) {
    getDb().prepare("INSERT INTO audit(at,actor,op,detail,workspace_id,role_id,scope_state) VALUES(?,?,?,?,?,?,?)")
      .run(Date.now(), "memorykeeper", op, JSON.stringify(detail ?? {}).slice(0, 800),
        scope?.workspace_id ?? "", scope?.role_id ?? "", scope?.state ?? SCOPE_SCOPED);
  }

  // 枚举 ~/.dsh/sessions 下全部会话日志，供回填扫描
  function sessionFiles() {
    const root = path.join(os.homedir(), ".dsh", "sessions");
    const out = [];
    let projs = [];
    try { projs = fs.readdirSync(root); } catch { return out; }
    for (const p of projs) {
      const dir = path.join(root, p);
      let sessions = [];
      try { sessions = fs.readdirSync(dir); } catch { continue; }
      for (const sid of sessions) {
        const f = path.join(dir, sid, "session.v4.jsonl.zstd");
        if (fs.existsSync(f)) out.push({ sessionId: sid, file: f });
      }
    }
    return out;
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
  function doToday(scope) {
    const c = getDb();
    const from = todayStart();
    const sc = scope || resolveScope(undefined, undefined, lastSession);
    let todayAdded = 0, todayHits = 0, todaySyncs = 0;
    try {
      for (const r of c.prepare(`SELECT op, detail FROM audit WHERE at >= ?
          AND COALESCE(workspace_id,'')=? AND COALESCE(role_id,'')=? AND COALESCE(scope_state,'scoped')=?`)
        .all(from, sc.workspace_id, sc.role_id, sc.state)) {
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
  function doTrend(scope) {
    const c = getDb();
    const sc = scope || resolveScope(undefined, undefined, lastSession);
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
      for (const r of c.prepare(`SELECT at, op, detail FROM audit WHERE at >= ?
          AND COALESCE(workspace_id,'')=? AND COALESCE(role_id,'')=? AND COALESCE(scope_state,'scoped')=?`)
        .all(d.getTime() - (n - 1) * 86400000, sc.workspace_id, sc.role_id, sc.state)) {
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

  function doStatus(sessionId, session, scope) {
    const sc = scope || resolveScope(undefined, undefined, session || lastSession);
    const c = getDb();
    const scopeArgs = [sc.workspace_id, sc.role_id, sc.state];
    const indexed = Number(c.prepare(`SELECT count(*) AS n FROM mem_fts WHERE ${scopeSql("mem_fts", sc)}`).get(...scopeArgs).n);
    const sessions = Number(c.prepare(`SELECT count(*) AS n FROM sessions WHERE ${scopeSql("sessions", sc)}`).get(...scopeArgs).n);
    // blocked 表本身没有范围列，靠 id join 回 mem_fts 才能按范围数：屏蔽是挂在具体记忆行上的。
    const blocked = Number(c.prepare(`SELECT count(*) AS n FROM blocked b JOIN mem_fts m ON m.rowid=b.id
      WHERE ${scopeSql("m")}`).get(...scopeArgs).n);
    const snaps = Number(c.prepare("SELECT count(*) AS n FROM snapshots").get().n);
    let lastSync = null;
    try {
      const r = c.prepare(`SELECT at, detail FROM audit WHERE op='sync' AND ${scopeSql("audit", sc)} ORDER BY id DESC LIMIT 1`)
        .get(...scopeArgs);
      if (r) { let x = {}; try { x = JSON.parse(r.detail || "{}"); } catch {} lastSync = { at: r.at, added: x.added ?? null, total: x.total ?? null, ms: typeof x.ms === "number" ? x.ms : null }; }
    } catch {}
    const today = doToday(sc);
    if (today.todayAdded > indexed) today.todayAdded = indexed;
    let recentHits = [];
    try {
      for (const r of c.prepare(`SELECT at, detail FROM audit WHERE op='search' AND ${scopeSql("audit", sc)} ORDER BY id DESC LIMIT 30`).all(...scopeArgs)) {
        let x = {}; try { x = JSON.parse(r.detail || "{}"); } catch {}
        if (x.test === true) continue;
        recentHits.push({ at: r.at, query: String(x.query || ""), hits: Number(x.hits) || 0 });
        if (recentHits.length >= 3) break;
      }
    } catch {}
    let sessionList = [];
    try { sessionList = c.prepare(`SELECT session_id, indexed, last_seq, updated_at FROM sessions WHERE ${scopeSql("sessions", sc)} ORDER BY indexed DESC, updated_at DESC`).all(...scopeArgs).map((r) => ({ id: shortSession(r.session_id), sessionId: r.session_id, indexed: Number(r.indexed) || 0, lastSeq: Number(r.last_seq) || 0, updatedAt: r.updated_at || 0 })); } catch {}
    let dbBytes = null, snapBytes = 0;
    try { dbBytes = fs.statSync(DB_PATH).size; } catch {}
    try { for (const f of fs.readdirSync(SNAP_DIR)) { if (f.endsWith(".db")) { try { snapBytes += fs.statSync(path.join(SNAP_DIR, f)).size; } catch {} } } } catch {}
    let cur = null;
    if (sessionId) { try { cur = c.prepare("SELECT * FROM sessions WHERE session_id=?").get(sessionId) || null; } catch {} }
    const summaries = Number(c.prepare(`SELECT count(*) AS n FROM summaries WHERE ${scopeSql("summaries", sc)}`).get(...scopeArgs).n);
    const cores = Number(c.prepare(`SELECT count(*) AS n FROM core WHERE pinned=1 AND ${scopeSql("core", sc)}`).get(...scopeArgs).n);
    const prefInfo = { enabled: prefState.enabled, active: 0, pending: 0 };
    try {
      for (const r of c.prepare("SELECT status, count(*) AS n FROM prefs GROUP BY status").all()) {
        if (r.status === "active") prefInfo.active = Number(r.n);
        if (r.status === "pending_review") prefInfo.pending = Number(r.n);
      }
    } catch {}
    return {
      ok: true, version: VERSION, schemaVersion: SCHEMA_VERSION, db: DB_PATH, scope: sc,
      indexed, sessions, blocked, snapshots: snaps, summaries, cores,
      today,
      currentSession: sessionId || null, currentSessionState: cur, lastSync,
      recentHits, sessionList, trend: doTrend(sc),
      storage: { dbBytes, snapBytes },
      health: getHealth(c),
      pressure: doPressure(session),
      summaryListener: listeners.ok ? "已挂上 compaction/summary" : listeners.reason,
      prefs: prefInfo,
      promptSection: promptState.ok ? "已挂上 systemPrompt.section（order 3300）" : promptState.reason,
    };
  }

  function doSync(sessionId, dryRun, quiet, scope) {
    if (!sessionId) return { ok: false, error: "sync 需要 sessionId（一般用当前会话）" };
    const sc = scope || resolveScope(undefined, undefined, lastSession, { write: true });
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
    const ins = c.prepare("INSERT INTO mem_fts(tokens, session_id, seq, ts, role, text, workspace_id, role_id, scope_state) VALUES(?,?,?,?,?,?,?,?,?)");
    c.exec("BEGIN");
    try {
      for (const m of fresh) {
        const toks = tokenize(m.text).join(" ");
        if (!toks) continue;
        ins.run(toks, sessionId, m.seq, m.ts, m.role, m.text.slice(0, 1200), sc.workspace_id, sc.role_id, sc.state);
        added++;
      }
      const maxSeq = all.length ? Math.max(...all.map((m) => m.seq)) : lastSeq;
      // 计数不复用「上次的 indexed + added」——用 mem_fts 的真实条数重算，避免删行/重建后计数与表脱节。
      const actualIndexed = Number(c.prepare("SELECT count(*) AS n FROM mem_fts WHERE session_id=?").get(sessionId).n);
      c.prepare(`INSERT INTO sessions(session_id,last_seq,indexed,updated_at,workspace_id,role_id,scope_state) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(session_id) DO UPDATE SET
          last_seq=excluded.last_seq, indexed=excluded.indexed, updated_at=excluded.updated_at,
          workspace_id=CASE WHEN excluded.scope_state='scoped' THEN excluded.workspace_id ELSE sessions.workspace_id END,
          role_id=CASE WHEN excluded.scope_state='scoped' THEN excluded.role_id ELSE sessions.role_id END,
          scope_state=CASE WHEN excluded.scope_state='scoped' THEN excluded.scope_state ELSE sessions.scope_state END`)
        .run(sessionId, maxSeq, actualIndexed, Date.now(), sc.workspace_id, sc.role_id, sc.state);
      c.exec("COMMIT");
    } catch (e) { try { c.exec("ROLLBACK"); } catch {} throw e; }
    const durationMs = Date.now() - t0;
    // 自动 sync 只在有新消息入库时写审计；写审计才有今日新增 / 今日同步。
    if (!quiet || added > 0) audit("sync", quiet
      ? { sessionId, added, total: all.length, ms: durationMs, auto: true, workspaceId: sc.workspace_id || null, roleId: sc.role_id || null, scope: sc.state }
      : { sessionId, added, total: all.length, ms: durationMs, workspaceId: sc.workspace_id || null, roleId: sc.role_id || null, scope: sc.state }, sc);
    return { ok: true, sessionId, added, totalTextMessages: all.length, ms: durationMs, lastSeq: all.length ? Math.max(...all.map((m) => m.seq)) : lastSeq };
  }

  function doSearch(query, k, scope) {
    const sc = scope || resolveScope(undefined, undefined, lastSession);
    const toks = [...new Set(tokenize(query))].filter((t) => t.length >= 2 && !STOP.has(t)).slice(0, 30);
    if (!toks.length) return { ok: true, hits: [], note: "没有可检索的词（都是虚词？）" };
    const match = toks.map((t) => '"' + t.replace(/"/g, "") + '"').join(" OR ");
    const c = getDb();
    let rows = [];
    try {
      rows = c.prepare(`SELECT rowid AS id, session_id, seq, ts, role, text, bm25(mem_fts) AS rank
        FROM mem_fts WHERE mem_fts MATCH ? AND rowid NOT IN (SELECT id FROM blocked)
          AND COALESCE(workspace_id,'')=? AND COALESCE(role_id,'')=? AND COALESCE(scope_state,'scoped')=?
        ORDER BY rank LIMIT ?`).all(match, sc.workspace_id, sc.role_id, sc.state, Math.max(1, Math.min(20, Number(k) || 5)));
    } catch (e) { return { ok: false, error: humanizeError(e, "检索") }; }
    const hits = rows.map((r) => ({
      id: r.id, session: shortSession(r.session_id), seq: r.seq, date: shortTime(r.ts), role: r.role,
      score: Math.round(-Number(r.rank) * 1000) / 1000, text: String(r.text || "").slice(0, 220),
    }));
    audit("search", { query: String(query).slice(0, 80), hits: hits.length, ids: hits.map((h) => h.id), scope: sc.state, workspaceId: sc.workspace_id || null }, sc);
    return { ok: true, query, hits, scope: sc };
  }

  function doBring(id, scope) {
    const sc = scope || resolveScope(undefined, undefined, lastSession);
    const c = getDb();
    const r = c.prepare(`SELECT rowid AS id, session_id, seq, ts, role, text,
        COALESCE(workspace_id,'') AS ws, COALESCE(role_id,'') AS rid, COALESCE(scope_state,'scoped') AS st
      FROM mem_fts WHERE rowid=?`).get(Number(id));
    // 跨范围一律按「不存在」回，避免用错误码探出别处有没有这条记忆。
    if (!r || r.ws !== sc.workspace_id || r.rid !== sc.role_id || r.st !== sc.state) {
      return { ok: false, error: "没有这条记忆: " + id };
    }
    const b = c.prepare("SELECT 1 AS x FROM blocked WHERE id=?").get(Number(id));
    audit("bring", { id: Number(id), hits: 1 }, sc);
    return { ok: true, id: r.id, session: shortSession(r.session_id), seq: r.seq, date: shortTime(r.ts), role: r.role, blocked: !!b, text: String(r.text || "").slice(0, 1500) };
  }

  // 屏蔽按 id 生效，跨范围一律按「不存在」处理，避免用它探别处有没有这条记忆。
  function doBlock(id, note, scope) {
    const sc = scope || resolveScope(undefined, undefined, lastSession);
    const c = getDb();
    const r = c.prepare(`SELECT rowid AS id FROM mem_fts WHERE rowid=?
        AND COALESCE(workspace_id,'')=? AND COALESCE(role_id,'')=? AND COALESCE(scope_state,'scoped')=?`)
      .get(Number(id), sc.workspace_id, sc.role_id, sc.state);
    if (!r) return { ok: false, error: "没有这条记忆: " + id };
    c.prepare("INSERT OR REPLACE INTO blocked(id,at,note) VALUES(?,?,?)").run(Number(id), Date.now(), String(note || "").slice(0, 120));
    audit("block", { id: Number(id), note: String(note || "").slice(0, 120) }, sc);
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

  function doArchiveSummary(ev, sessionId, scope) {
    const text = summaryTextOf(ev);
    if (!text) return { ok: false, error: "这条 compaction/summary 没有正文，跳过" };
    const sc = scope || resolveScope(undefined, undefined, lastSession, { write: true });
    const d = ev.data || {};
    const compactionId = d.compactionId ? String(d.compactionId) : null;
    const seq = Number(d.seq || ev.seq || 0) || 0;
    const at = Number(ev.time || Date.now()) || Date.now();
    const c = getDb();
    c.exec("BEGIN");
    try {
      if (compactionId) {
        const dup = c.prepare("SELECT id FROM summaries WHERE compaction_id=?").get(compactionId);
        if (dup) { c.exec("COMMIT"); return { ok: true, skipped: true, id: dup.id, note: "这条摘要已经落过档" }; }
      }
      const shadowed = Array.isArray(d.shadowedSeqs) ? d.shadowedSeqs : null;
      const usage = d.usage ? JSON.stringify(d.usage).slice(0, 600) : null;
      const info = c.prepare(`INSERT INTO summaries(session_id,seq,compaction_id,at,text,shadowed_seqs,shadowed_token_count,usage,created_at,workspace_id,role_id,scope_state)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        sessionId || null, seq, compactionId, at, text.slice(0, 20000),
        shadowed ? JSON.stringify(shadowed).slice(0, 2000) : null,
        Number(d.shadowedTokenCount) || 0, usage, Date.now(), sc.workspace_id, sc.role_id, sc.state);
      const id = Number(info.lastInsertRowid);
      const toks = tokenize(text).join(" ");
      if (toks) c.prepare("INSERT INTO summaries_fts(tokens, summary_id) VALUES(?,?)").run(toks, id);
      auditOrThrow("summary", { id, sessionId: sessionId || "all", seq, chars: text.length });
      c.exec("COMMIT");
      return { ok: true, id, chars: text.length, seq, compactionId };
    } catch (e) {
      try { c.exec("ROLLBACK"); } catch {}
      throw e;
    }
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
          // 面板是 HTTP 取数，没有 exec.agent；热重载后如果用户还没调过
          // memory_keeper，lastSession 会是空的。每个会话事件都顺手刷新最近会话，
          // 这样打开面板就能直接读上下文水位，不必先手动调一次工具。
          if (session?.id) {
            lastSession = session;
            lastSessionId = String(session.id);
          }
          const t = String(ev?.type || "");
          const sid = session?.id || session?.sessionId || lastSessionId || null;
          if (t === "compaction/summary") {
            // 监听器外层还有 catch 全吞，这里必须自己记日志，否则压缩摘要写失败完全无感。
            try { doArchiveSummary(ev, sid); }
            catch (e) {
              const d = ev?.data || {};
              const detail = {
                sessionId: sid || null,
                seq: Number(d.seq || ev?.seq || 0) || 0,
                compactionId: d.compactionId ? String(d.compactionId) : null,
                error: String(e?.message || e),
              };
              try {
                if (ctx.logger && typeof ctx.logger.warn === "function") ctx.logger.warn("[memorykeeper] 压缩摘要落档失败，已回滚", detail);
                else console.warn("[memorykeeper] 压缩摘要落档失败，已回滚", detail);
              } catch {}
            }
            return;
          }
          if (t === "user/message") {
            try {
              const d = ev?.data || {};
              const txt = textOfBlocks(d.content ?? d.message?.content ?? d.message ?? ev?.text);
              capturePrefs(txt, sid, ev?.workspaceId || d.workspaceId || null);
            } catch {}
            scheduleAutoSync(sid, session);
            return;
          }
          if (t === "assistant/message") scheduleAutoSync(sid, session);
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

  // scope 必须在入口就用「这条事件所属的 session」钉死再传下去：
  // 定时器是异步回调，到点时的 lastSession 可能已经是别的会话，回落到它就会把 A 的消息写进 B 的范围。
  function scheduleAutoSync(sid, session) {
    if (!sid) return;
    if (config && config.autoSync === false) return;
    if (autoSyncTimers.has(sid)) return; // 已在等节流窗口，同一 session 的新消息会合并进同一批
    const sc = resolveScope(undefined, undefined, session, { write: true });
    const last = autoSyncLastAt.get(sid) || 0;
    const wait = Math.max(0, last + AUTO_SYNC_MIN_MS - Date.now());
    const timer = setTimeout(() => {
      autoSyncTimers.delete(sid);
      try { doSync(sid, false, true, sc); } catch {}
      autoSyncLastAt.set(sid, Date.now());
    }, wait);
    autoSyncTimers.set(sid, timer);
    if (typeof timer.unref === "function") timer.unref();
  }

  // ---- v0.3 ②：核心记忆 ----
  // pin 的语义按你定的：新会话/wake 恢复包带入一次，不是"永不被压缩"——压缩归 DSH 管。
  function doCoreAdd(text, tags, sessionId, scope) {
    const t = String(text || "").trim();
    if (!t) return { ok: false, error: "核心记忆正文是空的" };
    const sc = scope || resolveScope(undefined, undefined, lastSession, { write: true });
    const c = getDb();
    c.exec("BEGIN");
    let id;
    try {
      const info = c.prepare("INSERT INTO core(at,session_id,text,tags,pinned,updated_at,workspace_id,role_id,scope_state) VALUES(?,?,?,?,1,?,?,?,?)")
        .run(Date.now(), sessionId || null, t.slice(0, 4000), tags ? String(tags).slice(0, 200) : null, Date.now(), sc.workspace_id, sc.role_id, sc.state);
      id = Number(info.lastInsertRowid);
      const toks = tokenize(t).join(" ");
      if (toks) c.prepare("INSERT INTO core_fts(tokens, core_id) VALUES(?,?)").run(toks, id);
      auditOrThrow("core-add", { id, chars: t.length });
      c.exec("COMMIT");
    } catch (e) { try { c.exec("ROLLBACK"); } catch {} throw e; }
    return { ok: true, id, chars: t.length, note: "只在新会话或 wake 恢复包带入一次，不会每轮注入" };
  }

  function doCoreList(k, scope) {
    const sc = scope || resolveScope(undefined, undefined, lastSession);
    const rows = getDb().prepare(`SELECT id,at,session_id,text,tags FROM core WHERE pinned=1 AND ${scopeSql("core")} ORDER BY at DESC LIMIT ?`)
      .all(sc.workspace_id, sc.role_id, sc.state, Math.max(1, Math.min(50, Number(k) || 20)));
    return {
      ok: true, count: rows.length,
      items: rows.map((r) => ({
        id: r.id, at: shortTime(r.at), session: r.session_id ? shortSession(r.session_id) : null,
        tags: r.tags || null, text: String(r.text || "").slice(0, 300),
      })),
    };
  }

  function doCoreRemove(id, scope) {
    const sc = scope || resolveScope(undefined, undefined, lastSession);
    const c = getDb();
    // 跨范围 id 一律按「不存在」回，不能让人用错误码探出别处有没有这条记忆。
    const r = c.prepare(`SELECT id FROM core WHERE id=? AND ${scopeSql("core")}`)
      .get(Number(id), sc.workspace_id, sc.role_id, sc.state);
    if (!r) return { ok: false, error: "没有这条核心记忆: " + id };
    c.exec("BEGIN");
    try {
      c.prepare("UPDATE core SET pinned=0, updated_at=? WHERE id=?").run(Date.now(), Number(id));
      auditOrThrow("core-remove", { id: Number(id) });
      c.exec("COMMIT");
    } catch (e) { try { c.exec("ROLLBACK"); } catch {} throw e; }
    return { ok: true, id: Number(id), note: "已取消 pin，正文还在库里" };
  }

  function doCoreUpdate(id, text, tags, scope) {
    const t = String(text || "").trim();
    if (!t) return { ok: false, error: "核心记忆正文是空的" };
    const sc = scope || resolveScope(undefined, undefined, lastSession);
    const c = getDb();
    const r = c.prepare(`SELECT id FROM core WHERE id=? AND ${scopeSql("core")}`)
      .get(Number(id), sc.workspace_id, sc.role_id, sc.state);
    if (!r) return { ok: false, error: "没有这条核心记忆: " + id };
    c.exec("BEGIN");
    try {
      c.prepare("UPDATE core SET text=?, tags=COALESCE(?, tags), updated_at=? WHERE id=?")
        .run(t.slice(0, 4000), tags ? String(tags).slice(0, 200) : null, Date.now(), Number(id));
      c.prepare("DELETE FROM core_fts WHERE core_id=?").run(Number(id));
      const toks = tokenize(t).join(" ");
      if (toks) c.prepare("INSERT INTO core_fts(tokens, core_id) VALUES(?,?)").run(toks, Number(id));
      auditOrThrow("core-update", { id: Number(id), chars: t.length });
      c.exec("COMMIT");
    } catch (e) { try { c.exec("ROLLBACK"); } catch {} throw e; }
    return { ok: true, id: Number(id), chars: t.length };
  }

  function doCoreDelete(id, scope) {
    const sc = scope || resolveScope(undefined, undefined, lastSession);
    const c = getDb();
    const r = c.prepare(`SELECT id FROM core WHERE id=? AND ${scopeSql("core")}`)
      .get(Number(id), sc.workspace_id, sc.role_id, sc.state);
    if (!r) return { ok: false, error: "没有这条核心记忆: " + id };
    c.exec("BEGIN");
    try {
      c.prepare("DELETE FROM core_fts WHERE core_id=?").run(Number(id));
      c.prepare("DELETE FROM core WHERE id=?").run(Number(id));
      auditOrThrow("core-delete", { id: Number(id), hard: true });
      c.exec("COMMIT");
    } catch (e) { try { c.exec("ROLLBACK"); } catch {} throw e; }
    return { ok: true, id: Number(id), note: "已硬删核心记忆及其 core_fts 索引；mem_fts 原文不受影响" };
  }

  function doSummaryList(sessionId, k, scope) {
    const sc = scope || resolveScope(undefined, undefined, lastSession);
    const c = getDb();
    const rows = sessionId
      ? c.prepare(`SELECT id,at,seq,session_id,COALESCE(edited_text, text) AS text,shadowed_token_count FROM summaries
          WHERE session_id=? AND ${scopeSql("summaries")} ORDER BY at DESC LIMIT ?`).all(sessionId, sc.workspace_id, sc.role_id, sc.state, Math.max(1, Math.min(50, Number(k) || 10)))
      : c.prepare(`SELECT id,at,seq,session_id,COALESCE(edited_text, text) AS text,shadowed_token_count FROM summaries
          WHERE ${scopeSql("summaries")} ORDER BY at DESC LIMIT ?`).all(sc.workspace_id, sc.role_id, sc.state, Math.max(1, Math.min(50, Number(k) || 10)));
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

  function doSummaryEdit(id, text, scope) {
    const t = String(text || "").trim();
    if (!t) return { ok: false, error: "摘要正文是空的" };
    const sc = scope || resolveScope(undefined, undefined, lastSession);
    const c = getDb();
    const r = c.prepare(`SELECT id FROM summaries WHERE id=? AND ${scopeSql("summaries")}`)
      .get(Number(id), sc.workspace_id, sc.role_id, sc.state);
    if (!r) return { ok: false, error: "没有这条摘要: " + id };
    c.exec("BEGIN");
    try {
      c.prepare("UPDATE summaries SET edited_text=? WHERE id=?").run(t.slice(0, 20000), Number(id));
      c.prepare("DELETE FROM summaries_fts WHERE summary_id=?").run(Number(id));
      const toks = tokenize(t).join(" ");
      if (toks) c.prepare("INSERT INTO summaries_fts(tokens, summary_id) VALUES(?,?)").run(toks, Number(id));
      auditOrThrow("summary-edit", { id: Number(id), chars: t.length, overlay: true });
      c.exec("COMMIT");
    } catch (e) { try { c.exec("ROLLBACK"); } catch {} throw e; }
    return { ok: true, id: Number(id), chars: t.length, note: "编辑版走 edited_text 覆盖层，原始 summaries.text 未改动" };
  }

  function doSummaryDelete(id, scope) {
    const sc = scope || resolveScope(undefined, undefined, lastSession);
    const c = getDb();
    const r = c.prepare(`SELECT id FROM summaries WHERE id=? AND ${scopeSql("summaries")}`)
      .get(Number(id), sc.workspace_id, sc.role_id, sc.state);
    if (!r) return { ok: false, error: "没有这条摘要: " + id };
    c.exec("BEGIN");
    try {
      c.prepare("DELETE FROM summaries_fts WHERE summary_id=?").run(Number(id));
      c.prepare("DELETE FROM summaries WHERE id=?").run(Number(id));
      auditOrThrow("summary-delete", { id: Number(id), hard: true });
      c.exec("COMMIT");
    } catch (e) { try { c.exec("ROLLBACK"); } catch {} throw e; }
    return { ok: true, id: Number(id), note: "已硬删摘要及其 summaries_fts 索引" };
  }

  // 旧压缩摘要回填：扫全部会话日志里的 compaction/summary，按 compaction_id 幂等入库。
  // 只读会话日志，不改一个字节；输出结构化 JSON 报告。
  function doBackfill(sessionId, dryRun) {
    const targets = sessionId
      ? sessionFiles().filter((x) => x.sessionId === sessionId)
      : sessionFiles();
    const report = {
      ok: true, dryRun: !!dryRun,
      scannedSessions: targets.length,
      foundSummaries: 0, inserted: 0,
      skippedExisting: 0, skippedEmpty: 0, noCompactionId: 0,
      insertedIds: [], errors: [],
    };
    if (!targets.length) {
      report.ok = false;
      report.errors.push(sessionId ? "找不到会话文件: " + sessionId : "~/.dsh/sessions 下没有会话日志");
      return report;
    }
    const c = getDb();
    for (const t of targets) {
      let lines;
      try {
        lines = zlib.zstdDecompressSync(fs.readFileSync(t.file)).toString("utf8").split("\n");
      } catch (e) {
        report.errors.push(t.sessionId + " 解压失败: " + String(e?.message || e));
        continue;
      }
      for (const ln of lines) {
        if (!ln.trim()) continue;
        let o; try { o = JSON.parse(ln); } catch { continue; }
        if (o.type !== "compaction/summary") continue;
        report.foundSummaries += 1;
        const d = o.data || {};
        const text = summaryTextOf(o);
        if (!text) { report.skippedEmpty += 1; continue; }
        const compactionId = d.compactionId ? String(d.compactionId) : null;
        const seq = Number(d.seq || o.seq || 0) || 0;
        const isDup = () => (compactionId
          ? !!c.prepare("SELECT id FROM summaries WHERE compaction_id=?").get(compactionId)
          : !!c.prepare("SELECT id FROM summaries WHERE session_id=? AND seq=? AND IFNULL(compaction_id,'')=''").get(t.sessionId, seq));
        if (!compactionId) report.noCompactionId += 1;
        if (dryRun) {
          if (isDup()) { report.skippedExisting += 1; continue; }
          report.inserted += 1; continue;
        }
        // 一条记录一个事务：摘要主表、summaries_fts、审计三写同生共死。
        // 任一步失败整条回滚，不留半条摘要、孤索引，也不留对不上数据的审计行。
        c.exec("BEGIN");
        try {
          if (isDup()) { c.exec("COMMIT"); report.skippedExisting += 1; continue; }
          const at = Number(o.time || Date.now()) || Date.now();
          const shadowed = Array.isArray(d.shadowedSeqs) ? d.shadowedSeqs : null;
          const usage = d.usage ? JSON.stringify(d.usage).slice(0, 600) : null;
          const info = c.prepare(`INSERT INTO summaries(session_id,seq,compaction_id,at,text,shadowed_seqs,shadowed_token_count,usage,created_at)
            VALUES(?,?,?,?,?,?,?,?,?)`).run(
            t.sessionId, seq, compactionId, at, text.slice(0, 20000),
            shadowed ? JSON.stringify(shadowed).slice(0, 2000) : null,
            Number(d.shadowedTokenCount) || 0, usage, Date.now());
          const id = Number(info.lastInsertRowid);
          const toks = tokenize(text).join(" ");
          if (toks) c.prepare("INSERT INTO summaries_fts(tokens, summary_id) VALUES(?,?)").run(toks, id);
          auditOrThrow("backfill-item", { id, sessionId: t.sessionId, seq, chars: text.length });
          c.exec("COMMIT");
          report.inserted += 1;
          report.insertedIds.push(id);
        } catch (e) {
          try { c.exec("ROLLBACK"); } catch {}
          report.errors.push(t.sessionId + " 第 " + seq + " 条写入失败: " + String(e?.message || e));
        }
      }
    }
    if (!dryRun && report.inserted > 0) {
      audit("backfill", { inserted: report.inserted, scanned: report.scannedSessions, ids: report.insertedIds.slice(0, 50) });
    }
    return report;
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
      // 条目头形如「2026-12-25 10:30 · ws=abc · role=r1」，旧条目没有这两段，都按 '' 处理。
      const wsMatch = rawHead.match(/·\s*ws=([^\s·]*)/i);
      const workspaceId = wsMatch ? wsMatch[1] : "";
      const roleMatch = rawHead.match(/·\s*role=([^\s·]*)/i);
      const roleId = roleMatch ? roleMatch[1] : "";
      const at = rawHead
        .replace(/\s*[·•-]\s*pinned.*$/i, "")
        .replace(/\s*·\s*ws=[^\s·]*/i, "")
        .replace(/\s*·\s*role=[^\s·]*/i, "")
        .trim();
      const fields = {};
      const chunks = body.split(/\n?### /).slice(1);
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
      return { at, pinned, workspaceId, roleId, event, state: fields.state || "", felt: fields.felt || "", later: fields.later || "", complete: !!(fields.felt || "").trim() && !!(fields.later || "").trim(), text };
    }).reverse();
  }

  function doMemoirAppend(text, opts = {}, scope) {
    const t = String(text ?? opts.event ?? "").trim();
    if (!t) return { ok: false, error: "回忆录「发生了什么」是空的" };
    const sc = scope || resolveScope(undefined, undefined, lastSession, { write: true });
    const now = new Date();
    const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    // 条目头同时写 ws 和 role：回忆录按角色级隔离，两个维度都相同才算同一范围。
    const head = `${stamp}${sc.workspace_id ? " · ws=" + sc.workspace_id : ""}${sc.role_id ? " · role=" + sc.role_id : ""}`;
    const state = String(opts.state ?? "").trim();
    const felt = String(opts.felt ?? "").trim();
    const later = String(opts.later ?? "").trim();
    const pinned = opts.pinned === true;
    const block = `\n## ${head}${pinned ? " · pinned" : ""}\n\n### 发生了什么\n${t}\n\n### 当时状态\n${state}\n\n### 当时怎么想\n${felt}\n\n### 后来怎么看\n${later}\n`;
    try {
      if (!fs.existsSync(MEMOIR_PATH)) fs.writeFileSync(MEMOIR_PATH, "# 回忆录\n", "utf8");
      fs.appendFileSync(MEMOIR_PATH, block, "utf8");
    } catch (e) { return { ok: false, error: humanizeError(e, "写回忆录") }; }
    audit("memoir-append", { chars: t.length, pinned }, sc);
    return { ok: true, file: MEMOIR_PATH, chars: t.length, at: head, pinned, note: "三段式条目已追加；后两段留空时可稍后由聪 / 梵补" };
  }

  function doMemoirDraft(k, scope) {
    const sc = scope || resolveScope(undefined, undefined, lastSession);
    const c = getDb();
    // 起草也按范围取料，否则会把别的角色的核心记忆和摘要抄进这篇回忆录草稿。
    const cores = c.prepare(`SELECT id,at,text,tags FROM core WHERE pinned=1 AND ${scopeSql("core")} ORDER BY at DESC LIMIT ?`)
      .all(sc.workspace_id, sc.role_id, sc.state, Math.max(1, Math.min(20, Number(k) || 8)));
    const sums = c.prepare(`SELECT id,at,seq,session_id,COALESCE(edited_text, text) AS text FROM summaries WHERE ${scopeSql("summaries")} ORDER BY at DESC LIMIT ?`)
      .all(sc.workspace_id, sc.role_id, sc.state, Math.max(1, Math.min(10, Number(k) || 5)));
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
    const draftPath = memoirDraftPath(sc);
    try { fs.writeFileSync(draftPath, lines.join("\n"), "utf8"); }
    catch (e) { return { ok: false, error: humanizeError(e, "起草回忆录") }; }
    audit("memoir-draft", { cores: cores.length, summaries: sums.length }, sc);
    return {
      ok: true, file: draftPath, candidates: n,
      note: "草稿已生成：每条只有第一段，后两段等你 / 聪补；按条确认后再 append 进 memoir.md",
    };
  }

  function doMemoirRead(k, scope) {
    const sc = scope || resolveScope(undefined, undefined, lastSession);
    let raw = "";
    try { raw = fs.readFileSync(MEMOIR_PATH, "utf8"); }
    catch { return { ok: true, exists: false, entries: [], scope: sc, note: "还没有回忆录，memoir-append 写第一条。" }; }
    // 回忆录是单文件，但读的时候必须按范围过滤：workspace 和 role 两维都相同才算同一范围。
    // 旧条目没有 role 段，roleId 为 ''，只归默认范围。
    const scoped = parseMemoirEntries(raw).filter((e) => (e.workspaceId || "") === sc.workspace_id && (e.roleId || "") === sc.role_id);
    const entries = scoped.slice(0, Math.max(1, Math.min(20, Number(k) || 5))).map((e) => ({ at: e.at, pinned: e.pinned, text: e.text.slice(0, 400) }));
    return { ok: true, exists: true, file: MEMOIR_PATH, total: scoped.length, entries, scope: sc };
  }

  // ---- v0.4 「能看」：面板的三个只读列表；不改库，不做编辑 ----
  function doCoreView(scope) {
    const sc = scope || resolveScope(undefined, undefined, lastSession);
    const rows = getDb().prepare(`SELECT id,at,session_id,text,tags FROM core WHERE pinned=1 AND ${scopeSql("core")} ORDER BY at DESC LIMIT 200`)
      .all(sc.workspace_id, sc.role_id, sc.state);
    return {
      ok: true, count: rows.length,
      items: rows.map((r) => ({
        id: r.id, at: r.at, time: shortTime(r.at),
        session: r.session_id ? shortSession(r.session_id) : null,
        tags: r.tags || null, text: String(r.text || ""),
      })),
    };
  }

  function doSummaryView(scope) {
    const sc = scope || resolveScope(undefined, undefined, lastSession);
    const rows = getDb().prepare(`SELECT id,at,session_id,seq,COALESCE(edited_text, text) AS text,shadowed_token_count FROM summaries WHERE ${scopeSql("summaries")} ORDER BY at DESC LIMIT 50`)
      .all(sc.workspace_id, sc.role_id, sc.state);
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

  function doMemoirView(scope) {
    const sc = scope || resolveScope(undefined, undefined, lastSession);
    let raw = "";
    try { raw = fs.readFileSync(MEMOIR_PATH, "utf8"); } catch {}
    const items = parseMemoirEntries(raw).filter((e) => (e.workspaceId || "") === sc.workspace_id && (e.roleId || "") === sc.role_id);
    // 草稿按范围分文件，读自己范围的那份；旧全局 memoir.draft.md 不再读取。
    const draftFile = memoirDraftPath(sc);
    let draft = null;
    try { if (fs.existsSync(draftFile)) draft = fs.readFileSync(draftFile, "utf8"); } catch {}
    return { ok: true, exists: items.length > 0, total: items.length, items, draft, draftFile, scope: sc };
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

  // ---------------- 偏好记忆（v0.6） ----------------
  // 只从用户消息原话里采；代码块 / 行内代码 / 引用行 / 标签先剥掉再判；
  // 只认显式句式；一律 pending_review，人工确认才 active；不编置信度。
  const PREF_PATTERNS = [
    /(以后|今后|下次|往后|之后)(都|请|就)?(别|不要|不用|无需)/,
    /(以后|今后|下次|往后|之后)(都|请|就)?(要|记得|用|先)/,
    /我(习惯|喜欢|偏好|一般|通常)/,
    /默认(用|走|按|给)/,
    /(统一|一律)(用|按|走)/,
  ];
  const PREF_NOISE_LINE = /^\s*(>|\|\s*[-:]|```|#{1,6}\s)/;

  function stripForPref(raw) {
    let s = String(raw || "");
    s = s.replace(/```[\s\S]*?```/g, " ");
    // 成对标签连内容整块剥掉：<system-reminder>…</system-reminder> 里的句子不算用户原话
    s = s.replace(/<([A-Za-z][\w:-]{0,60})[^>]{0,80}>[\s\S]*?<\/\1\s*>/g, " ");
    s = s.replace(/<[^>]{1,80}>/g, " ");
    s = s.replace(/`[^`\n]*`/g, " ");
    s = s.split(/\r?\n/).filter((ln) => !PREF_NOISE_LINE.test(ln)).join("\n");
    return s.replace(/\s+/g, " ").trim();
  }

  function extractPrefs(rawText) {
    const s = stripForPref(rawText);
    if (!s || s.length < 6) return [];
    const parts = s.split(/(?<=[。！？!?；;])/).map((x) => x.trim()).filter(Boolean);
    const out = [];
    for (const p of parts) {
      if (p.length < 6 || p.length > 160) continue;
      if (!PREF_PATTERNS.some((re) => re.test(p))) continue;
      if (/^[\s\S]*?(吗|呢|\?)\s*$/.test(p) && !/(以后|下次|我习惯|默认)/.test(p)) continue;
      out.push(p);
      if (out.length >= 3) break;
    }
    return out;
  }

  function prefScopeOf(sessionId, workspaceId) {
    if (workspaceId) return { scope: "workspace", session_id: null, workspace_id: workspaceId };
    if (sessionId) return { scope: "session", session_id: sessionId, workspace_id: null };
    return { scope: "global", session_id: null, workspace_id: null };
  }

  // 命中密钥 / 口令 / 手机号 / 身份证的候选整条丢弃，不落库
  const PREF_SENSITIVE = [
    /sk-[A-Za-z0-9_-]{8,}/,
    /Bearer\s+[A-Za-z0-9._-]{10,}/,
    /(password|passwd|pwd|密码|口令|密钥|secret|token|api[_-]?key)/i,
    /\b1[3-9]\d{9}\b/,
    /\b\d{17}[\dXx]\b/,
    /\d{8,}/,
    /AKIA[0-9A-Z]{12,}/,
    /ghp_[A-Za-z0-9]{20,}/,
    /xox[bap]-[A-Za-z0-9-]{10,}/,
  ];

  function capturePrefs(rawText, sessionId, workspaceId) {
    const found = extractPrefs(rawText).filter((t) => !PREF_SENSITIVE.some((re) => re.test(t)));
    if (!found.length) return 0;
    const c = getDb();
    const sc = prefScopeOf(sessionId, workspaceId);
    let added = 0;
    for (const text of found) {
      const dup = c.prepare("SELECT id FROM prefs WHERE text=? AND scope=? AND IFNULL(session_id,'')=IFNULL(?,'') AND IFNULL(workspace_id,'')=IFNULL(?,'')")
        .get(text, sc.scope, sc.session_id, sc.workspace_id);
      if (dup) continue;
      c.prepare("INSERT INTO prefs(scope,session_id,workspace_id,text,source,origin,at,status) VALUES(?,?,?,?,?,?,?, 'pending_review')")
        .run(sc.scope, sc.session_id, sc.workspace_id, text, "rule", "user-message", Date.now());
      added++;
    }
    if (added) audit("pref-capture", { added, scope: sc.scope });
    return added;
  }

  const PREF_MAX_ITEMS = 12;
  const PREF_MAX_CHARS = 900;

  function activePrefs(sessionId, workspaceId) {
    const c = getDb();
    const rows = c.prepare(`SELECT id,scope,session_id,workspace_id,text,pinned,uses,last_used_at FROM prefs
      WHERE status='active' AND (
        scope='global'
        OR (scope='workspace' AND IFNULL(workspace_id,'')=IFNULL(?,''))
        OR (scope='session' AND IFNULL(session_id,'')=IFNULL(?,''))
      )
      ORDER BY pinned DESC,
        CASE scope WHEN 'session' THEN 0 WHEN 'workspace' THEN 1 ELSE 2 END,
        IFNULL(last_used_at,0) DESC, at DESC`).all(workspaceId || null, sessionId || null);
    const picked = [];
    let chars = 0;
    for (const r of rows) {
      const t = String(r.text || "").slice(0, 120);
      if (picked.length >= PREF_MAX_ITEMS) break;
      if (chars + t.length > PREF_MAX_CHARS) break;
      picked.push(r);
      chars += t.length;
    }
    return picked;
  }

  function renderPrefs(rows) {
    if (!rows.length) return "";
    const lines = rows.map((r) => "- " + String(r.text || "").slice(0, 120));
    return "【已确认的长期偏好】\n" + lines.join("\n") +
      "\n以上偏好仅在本轮指令没有覆盖时参考；与本轮用户指令冲突时，一律以本轮为准。";
  }

  // 注入闸门：默认关闭，pref-on 打开；pref-mute 只静音下一轮
  const prefState = { enabled: false, muteOnce: false, lastVersion: 0, version: 0 };
  const promptState = { ok: false, reason: "尚未注册" };

  function bumpPrefVersion() { prefState.version++; prefState.lastVersion = 0; }

  function doPrefList(onlyPending) {
    const rows = getDb().prepare(`SELECT id,scope,session_id,workspace_id,text,status,pinned,uses,last_used_at,at
      FROM prefs ${onlyPending ? "WHERE status='pending_review'" : ""} ORDER BY status, pinned DESC, at DESC LIMIT 50`).all();
    return {
      ok: true, count: rows.length, enabled: prefState.enabled,
      muteOnce: prefState.muteOnce, version: prefState.version,
      items: rows.map((r) => ({
        id: r.id, scope: r.scope, status: r.status, pinned: !!r.pinned,
        uses: r.uses || 0, lastUsedAt: r.last_used_at ? shortTime(r.last_used_at) : null,
        text: String(r.text || "").slice(0, 200),
      })),
      note: onlyPending ? "以下是待确认的候选偏好，确认后才生效" : "只有 active 的条目会被注入",
    };
  }

  function doPrefAdd(text, scope, sessionId, workspaceId) {
    const t = String(text || "").trim();
    if (!t) return { ok: false, error: "偏好正文是空的" };
    if (PREF_SENSITIVE.some((re) => re.test(t))) return { ok: false, error: "这条里有密钥或隐私信息，不落库" };
    const sc = ["global", "workspace", "session"].includes(scope) ? scope
      : (workspaceId ? "workspace" : (sessionId ? "session" : "global"));
    const c = getDb();
    try {
      const info = c.prepare("INSERT INTO prefs(scope,session_id,workspace_id,text,source,origin,at,status) VALUES(?,?,?,?,?,?,?, 'pending_review')")
        .run(sc, sc === "session" ? sessionId : null, sc === "workspace" ? workspaceId : null,
             t.slice(0, 400), "manual", "user-explicit", Date.now());
      audit("pref-add", { id: Number(info.lastInsertRowid), scope: sc });
      return { ok: true, id: Number(info.lastInsertRowid), scope: sc, status: "pending_review", note: "先存为候选，pref-confirm 后才生效" };
    } catch (e) {
      if (/UNIQUE/i.test(String(e?.message || e))) return { ok: false, error: "这条偏好已经存过了" };
      throw e;
    }
  }

  function doPrefConfirm(id) {
    const c = getDb();
    const r = c.prepare("SELECT id FROM prefs WHERE id=?").get(Number(id));
    if (!r) return { ok: false, error: "没有这条偏好: " + id };
    c.prepare("UPDATE prefs SET status='active' WHERE id=?").run(Number(id));
    bumpPrefVersion();
    audit("pref-confirm", { id: Number(id) });
    return { ok: true, id: Number(id), status: "active", note: "已生效；自动召回开着时本轮会再补一次注入" };
  }

  function doPrefReject(id) {
    const c = getDb();
    const r = c.prepare("SELECT id FROM prefs WHERE id=?").get(Number(id));
    if (!r) return { ok: false, error: "没有这条偏好: " + id };
    c.prepare("DELETE FROM prefs WHERE id=?").run(Number(id));
    bumpPrefVersion();
    audit("pref-reject", { id: Number(id) });
    return { ok: true, id: Number(id), note: "候选已丢弃" };
  }

  function doPrefEdit(id, text) {
    const t = String(text || "").trim();
    if (!t) return { ok: false, error: "偏好正文是空的" };
    if (PREF_SENSITIVE.some((re) => re.test(t))) return { ok: false, error: "这条里有密钥或隐私信息，不落库" };
    const c = getDb();
    const r = c.prepare("SELECT id FROM prefs WHERE id=?").get(Number(id));
    if (!r) return { ok: false, error: "没有这条偏好: " + id };
    c.prepare("UPDATE prefs SET text=? WHERE id=?").run(t.slice(0, 400), Number(id));
    bumpPrefVersion();
    audit("pref-edit", { id: Number(id), chars: t.length });
    return { ok: true, id: Number(id), chars: t.length };
  }

  function doPrefScope(id, scope) {
    if (!["global", "workspace", "session"].includes(scope)) {
      return { ok: false, error: "scope 只能是 global / workspace / session" };
    }
    const c = getDb();
    const r = c.prepare("SELECT id,session_id,workspace_id FROM prefs WHERE id=?").get(Number(id));
    if (!r) return { ok: false, error: "没有这条偏好: " + id };
    c.prepare("UPDATE prefs SET scope=?, session_id=?, workspace_id=? WHERE id=?")
      .run(scope,
           scope === "session" ? (r.session_id || lastSessionId || "current") : null,
           scope === "workspace" ? r.workspace_id : null,
           Number(id));
    bumpPrefVersion();
    audit("pref-scope", { id: Number(id), scope });
    return { ok: true, id: Number(id), scope };
  }

  function doPrefPin(id, pinned) {
    const c = getDb();
    const r = c.prepare("SELECT id FROM prefs WHERE id=?").get(Number(id));
    if (!r) return { ok: false, error: "没有这条偏好: " + id };
    c.prepare("UPDATE prefs SET pinned=? WHERE id=?").run(pinned ? 1 : 0, Number(id));
    bumpPrefVersion();
    audit("pref-pin", { id: Number(id), pinned: !!pinned });
    return { ok: true, id: Number(id), pinned: !!pinned };
  }

  function doPrefDelete(id) {
    const c = getDb();
    const r = c.prepare("SELECT id FROM prefs WHERE id=?").get(Number(id));
    if (!r) return { ok: false, error: "没有这条偏好: " + id };
    c.prepare("DELETE FROM prefs WHERE id=?").run(Number(id));
    bumpPrefVersion();
    audit("pref-delete", { id: Number(id), hard: true });
    return { ok: true, id: Number(id), note: "已硬删这条偏好" };
  }

  function doPrefOn(on) {
    prefState.enabled = !!on;
    prefState.muteOnce = false;
    bumpPrefVersion();
    audit("pref-on", { enabled: prefState.enabled });
    return {
      ok: true, enabled: prefState.enabled,
      note: prefState.enabled ? "自动召回已打开：只注入 active 的偏好" : "自动召回已关闭",
    };
  }

  function doPrefMute() {
    prefState.muteOnce = true;
    bumpPrefVersion();
    audit("pref-mute", {});
    return { ok: true, muted: true, note: "这一轮不注入偏好，下一轮自动恢复" };
  }

  // 受控自动召回：挂 systemPrompt.section，只在开关打开时补一节；不调 bring（bring 会写审计）
  function registerPromptSection() {
    try {
      const prompt = typeof ctx.get === "function" ? ctx.get("systemPrompt") : null;
      if (!prompt || typeof prompt.section !== "function") {
        promptState.ok = false;
        promptState.reason = "宿主没有 systemPrompt 服务，偏好不会自动带入；可用 pref-list 手动看";
        return promptState;
      }
      ctx.effect(() => prompt.section({
        name: "memorykeeper:prefs",
        order: 3300,
        interpolate: false,
        text: (context) => {
          if (!prefState.enabled) return "";
          if (prefState.muteOnce) { prefState.muteOnce = false; return ""; }
          try {
            const agent = context?.agent ?? context?.scope ?? null;
            const sid = agent?.id || lastSessionId || null;
            const wsId = agent?.workspaceId || context?.workspaceId || null;
            const rows = activePrefs(sid, wsId);
            if (!rows.length) return "";
            const stamp = prefState.version;
            // 同版本也要继续返回文本：DSH 收到空串会撤回这一节。
            // 版本只控制 uses 只计一次，不能控制是否返回内容。
            const text = renderPrefs(rows);
            if (!text) return "";
            if (stamp !== 0 && prefState.lastVersion !== stamp) {
              prefState.lastVersion = stamp;
              for (const r of rows) {
                try { getDb().prepare("UPDATE prefs SET uses=uses+1, last_used_at=? WHERE id=?").run(Date.now(), r.id); } catch {}
              }
            }
            return text;
          } catch { return ""; }
        },
      }), "dsh-memorykeeper: 偏好注入");
      promptState.ok = true;
      promptState.reason = "ok";
    } catch (e) {
      promptState.ok = false;
      promptState.reason = "注册提示词分节失败：" + String(e?.message || e);
    }
    return promptState;
  }

  function doWake(agent, scope) {
    const sc = scope || resolveScope(undefined, undefined, agent?.session || lastSession);
    const c = getDb();
    const cores = c.prepare(`SELECT id,at,text,tags FROM core WHERE pinned=1 AND ${scopeSql("core")} ORDER BY at DESC LIMIT 10`)
      .all(sc.workspace_id, sc.role_id, sc.state);
    const sums = c.prepare(`SELECT id,at,seq,session_id,COALESCE(edited_text, text) AS text FROM summaries WHERE ${scopeSql("summaries")} ORDER BY at DESC LIMIT 3`)
      .all(sc.workspace_id, sc.role_id, sc.state);
    const recent = c.prepare(`SELECT session_id, max(ts) AS lastTs, count(*) AS n FROM mem_fts
      WHERE COALESCE(workspace_id,'')=? AND COALESCE(role_id,'')=? AND COALESCE(scope_state,'scoped')=?
      GROUP BY session_id ORDER BY lastTs DESC LIMIT 5`).all(sc.workspace_id, sc.role_id, sc.state);
    let memoir = [];
    try {
      const raw = fs.readFileSync(MEMOIR_PATH, "utf8");
      memoir = parseMemoirEntries(raw)
        .filter((e) => (e.workspaceId || "") === sc.workspace_id && (e.roleId || "") === sc.role_id)
        .slice(0, 5)
        .map((e) => ({ at: e.at, pinned: e.pinned, text: e.text.slice(0, 240) }));
    } catch {}
    const goals = activeGoals(agent);
    const pack = {
      ok: true,
      scope: sc,
      generatedAt: new Date().toLocaleString("zh-CN", { hour12: false }),
      coreMemories: cores.map((r) => ({ id: r.id, at: shortTime(r.at), tags: r.tags || null, text: String(r.text || "").slice(0, 300) })),
      memoir,
      recentCompactions: sums.map((r) => ({ at: shortTime(r.at), seq: r.seq, session: r.session_id ? shortSession(r.session_id) : null, text: String(r.text || "").slice(0, 300) })),
      recentSessions: recent.map((r) => ({ session: shortSession(r.session_id), lastAt: shortTime(r.lastTs), messages: r.n })),
      goals,
      note: "这是启动恢复包，读一次即可；本插件不会每轮自动注入。",
    };
    audit("wake", { cores: cores.length, memoir: memoir.length, summaries: sums.length, goals: goals.available ? goals.count : -1 }, sc);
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
    dbModule = null;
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
  function doExport(sessionId, format, scope) {
    const sc = scope || resolveScope(undefined, undefined, lastSession);
    const c = getDb();
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const rows = sessionId
      ? c.prepare(`SELECT rowid AS id, session_id, seq, ts, role, text FROM mem_fts
          WHERE session_id=? AND ${scopeSql("mem_fts", sc)} ORDER BY seq`).all(sessionId, sc.workspace_id, sc.role_id, sc.state)
      : c.prepare(`SELECT rowid AS id, session_id, seq, ts, role, text FROM mem_fts
          WHERE ${scopeSql("mem_fts", sc)} ORDER BY session_id, seq`).all(sc.workspace_id, sc.role_id, sc.state);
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
    // 偏好注入分节没挂上同样要喊，否则偏好一条都带不进提示词
    info.promptSection = promptState.ok ? "ok" : promptState.reason;
    if (!promptState.ok) problems.push("偏好注入分节没挂上：" + promptState.reason);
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
        "12. 旧会话里已经压过、但没进库的摘要，用 backfill 一次性补：按 compaction_id 幂等，可先 dryRun 看报告。",
      ],
      note: "自动只做两件：增量 sync 与压缩摘要落档。不自动注入、不自动切会话、不自动改会话日志。",
    };
  }

  // HTTP 路由：给面板提供取数入口。
  // DSH 契约：ws.register({ kind: 'exact'|'prefix', path, handler(req,res) })，handler 用 Node 风格写 res。
  // 拿不到 webServer 就把原因记进 routeState，check 会报出来，不静默失败。
  // 真正挂路由。幂等：挂过一次就不再挂，避免重复注册五条。
  function mountRoutes(ws) {
    if (!ws || typeof ws.register !== "function") return routeState;
    if (routeState.mounted) return routeState;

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
      try {
        fs.appendFileSync(MK_BOOT_LOG, JSON.stringify({
          at: new Date().toISOString(),
          pid: process.pid,
          hit: "status",
          host: req.headers?.host || null,
          origin: req.headers?.origin || null,
          referer: req.headers?.referer || null,
          ua: req.headers?.["user-agent"] || null,
          cookie: (req.headers?.cookie || "").split(";").map((s) => s.trim().split("=")[0]).join(","),
        }) + "\n");
      } catch {}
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
        // 面板没有 exec.agent，范围取最近一次会话上下文；取不到就落默认桶，不能跨范围整篇返回。
        const sc = resolveScope(undefined, undefined, lastSession);
        if (kind === "core") payload = doCoreView(sc);
        else if (kind === "summaries") payload = doSummaryView(sc);
        else if (kind === "memoir") payload = doMemoirView(sc);
        else { code = 400; payload = { ok: false, error: "kind 必须是 core / summaries / memoir" }; }
      } catch (e) {
        code = 500;
        payload = { ok: false, error: humanizeError(e, "读取记忆视图") };
      }
      res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify(payload));
    };

    // POST /memory-panel/pref —— 偏好审核写入口。
    // 宿主 WebRoute.handler 是 (req,res,peer)，handler 自己拥有完整响应生命周期，
    // 所以 POST body 在这里自己读；auth 不传即默认 required，沿用宿主登录态。
    const PREF_ACTIONS = new Set(["list", "add", "confirm", "reject", "edit", "scope", "pin", "delete", "on", "mute"]);
    const PREF_BODY_LIMIT = 64 * 1024;

    // 超限时不掐 socket：继续把请求体排空，再回明确的 413，客户端才拿得到错误而不是连接重置。
    const readJsonBody = (req) => new Promise((resolve, reject) => {
      let size = 0;
      let tooLarge = false;
      const chunks = [];
      req.on("data", (c) => {
        size += c.length;
        if (size > PREF_BODY_LIMIT) { tooLarge = true; chunks.length = 0; return; }
        if (!tooLarge) chunks.push(c);
      });
      req.on("end", () => {
        if (tooLarge) return resolve({ __tooLarge: true });
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        if (!raw) return resolve({});
        try { resolve(JSON.parse(raw)); }
        catch { reject(new Error("请求体不是合法 JSON")); }
      });
      req.on("error", reject);
    });

    // 同源判定：有 Origin 就必须与 Host 同源；浏览器跨站表单/脚本一律拒。
    // Sec-Fetch-Site 由浏览器强制写入，跨站时是 cross-site，同源/直连是 same-origin/none。
    const sameOrigin = (req) => {
      const host = String(req.headers?.host || "");
      if (!host) return false;
      const site = String(req.headers?.["sec-fetch-site"] || "");
      if (site && site !== "same-origin" && site !== "none") return false;
      const origin = String(req.headers?.origin || "");
      if (!origin) return true; // 非浏览器直连（curl 等）没有 Origin，靠 cookie 兜底
      try {
        const o = new URL(origin);
        return o.host === host;
      } catch { return false; }
    };

    const sendPref = async (req, res) => {
      const reply = (code, payload) => {
        res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify(payload));
      };
      if (req.method !== "POST") return reply(405, { ok: false, error: "这个入口只接受 POST" });
      if (!sameOrigin(req)) return reply(403, { ok: false, error: "拒绝跨站写入" });

      let body;
      try { body = await readJsonBody(req); }
      catch (e) { return reply(400, { ok: false, error: String(e?.message || e) }); }
      if (body && body.__tooLarge) return reply(413, { ok: false, error: "请求体超过 64 KB" });

      const action = String(body?.action || "");
      if (!PREF_ACTIONS.has(action)) {
        return reply(400, { ok: false, error: "action 必须是 " + [...PREF_ACTIONS].join(" / ") });
      }
      const needId = ["confirm", "reject", "edit", "scope", "pin", "delete"].includes(action);
      const id = Number(body?.id);
      if (needId && (!Number.isInteger(id) || id <= 0)) {
        return reply(400, { ok: false, error: "这条动作需要正整数 id" });
      }

      // pin / on 必须显式给布尔：缺字段、传字符串、传 null 一律 400，不用 !== false 兜底。
      // 校验放在消费凭证之前，避免无效请求把凭证烧掉。
      if (action === "pin" && typeof body?.pin !== "boolean") {
        return reply(400, { ok: false, error: "pin 动作必须显式传布尔值 pin" });
      }
      if (action === "on" && typeof body?.enabled !== "boolean") {
        return reply(400, { ok: false, error: "on 动作必须显式传布尔值 enabled" });
      }

      // 除 list / add 外的八个动作都要一次性凭证；hash 口径与签发端完全一致。
      if (!PREF_FREE_ACTIONS.has(action)) {
        const token = String(body?.token ?? "");
        if (!token) return reply(400, { ok: false, error: "缺少二次确认凭证" });
        const gate = confirmTokens.consume(token, {
          kind: "pref", action, id, payloadHash: prefPayloadHash(action, body),
        });
        if (!gate.ok) return reply(gate.code || 409, { ok: false, error: gate.error });
      }

      let out;
      try {
        switch (action) {
          case "list": out = doPrefList(!!body?.pendingOnly); break;
          case "add": out = doPrefAdd(body?.text, body?.scope, body?.sessionId || lastSessionId || null, body?.workspaceId || null); break;
          case "confirm": out = doPrefConfirm(id); break;
          case "reject": out = doPrefReject(id); break;
          case "edit": out = doPrefEdit(id, body?.text); break;
          case "scope": out = doPrefScope(id, String(body?.scope || "")); break;
          case "pin": out = doPrefPin(id, body.pin); break;
          case "delete": out = doPrefDelete(id); break;
          case "on": out = doPrefOn(body.enabled); break;
          case "mute": out = doPrefMute(); break;
        }
      } catch (e) { out = { ok: false, error: humanizeError(e, "偏好操作") }; }
      return reply(out?.ok === false ? 400 : 200, out);
    };

    // POST /memory-panel/confirm-token —— 签发一次性二次确认凭证。
    // 不写库，只往进程内存表插一条；所以必须是 POST，避免预取/重试把内存表刷起来。
    // payloadHash 由服务端按收到的正文自己算，不接受客户端传 hash。
    const CONFIRM_KINDS = new Set(["summary", "core", "pref"]);
    const CONFIRM_ACTIONS = new Set(["edit", "delete", "update", "remove"]);
    const CONFIRM_PREF_ACTIONS = new Set(["confirm", "reject", "edit", "scope", "pin", "delete", "on", "mute"]);
    const sendConfirmToken = async (req, res) => {
      const reply = (code, payload) => {
        res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify(payload));
      };
      if (req.method !== "POST") return reply(405, { ok: false, error: "这个入口只接受 POST" });
      if (!sameOrigin(req)) return reply(403, { ok: false, error: "拒绝跨站请求" });

      let body;
      try { body = await readJsonBody(req); }
      catch (e) { return reply(400, { ok: false, error: String(e?.message || e) }); }
      if (body && body.__tooLarge) return reply(413, { ok: false, error: "请求体超过 64 KB" });

      const kind = String(body?.kind || "");
      const action = String(body?.action || "");
      const id = Number(body?.id);
      if (!CONFIRM_KINDS.has(kind)) return reply(400, { ok: false, error: "kind 必须是 " + [...CONFIRM_KINDS].join(" / ") });

      // 偏好凭证走 prefPayloadHash，动作白名单也换成偏好那八个；摘要/核心仍走正文 hash。
      if (kind === "pref") {
        if (!CONFIRM_PREF_ACTIONS.has(action)) {
          return reply(400, { ok: false, error: "pref 的 action 必须是 " + [...CONFIRM_PREF_ACTIONS].join(" / ") });
        }
        const needId = action !== "on" && action !== "mute";
        if (needId && (!Number.isInteger(id) || id <= 0)) return reply(400, { ok: false, error: "这条动作需要正整数 id" });
        if (action === "edit" && !String(body?.text ?? "").trim()) {
          return reply(400, { ok: false, error: "这个动作需要 payload 正文" });
        }
        if (action === "scope" && !["global", "workspace", "session"].includes(String(body?.scope ?? ""))) {
          return reply(400, { ok: false, error: "scope 只能是 global / workspace / session" });
        }
        // pin / on 必须显式给布尔：缺字段、传字符串、传 null 一律拒，避免用 !== false 兜底导致方向被猜出来。
        if (action === "pin" && typeof body?.pin !== "boolean") {
          return reply(400, { ok: false, error: "pin 动作必须显式传布尔值 pin" });
        }
        if (action === "on" && typeof body?.enabled !== "boolean") {
          return reply(400, { ok: false, error: "on 动作必须显式传布尔值 enabled" });
        }
        const issuedPref = confirmTokens.issue({ kind, action, id, payloadHash: prefPayloadHash(action, body) });
        return reply(200, { ok: true, token: issuedPref.token, expiresAt: issuedPref.expiresAt });
      }

      if (!CONFIRM_ACTIONS.has(action)) return reply(400, { ok: false, error: "action 必须是 " + [...CONFIRM_ACTIONS].join(" / ") });
      if (!Number.isInteger(id) || id <= 0) return reply(400, { ok: false, error: "这条动作需要正整数 id" });

      const cap = kind === "summary" ? 20000 : 4000;
      const payload = action === "delete" || action === "remove" ? "" : String(body?.payload ?? "");
      if ((action === "edit" || action === "update") && !payload.trim()) {
        return reply(400, { ok: false, error: "这个动作需要 payload 正文" });
      }
      const issued = confirmTokens.issue({ kind, action, id, payloadHash: confirmPayloadHash(payload, cap) });
      return reply(200, { ok: true, token: issued.token, expiresAt: issued.expiresAt });
    };

    // POST /memory-panel/summary —— 摘要写入口，当前只开放 edit。
    // 正文以请求体为准，按与签发凭证相同的规则 trim + 截断后重算 hash，四项全过才消费凭证。
    const SUMMARY_ACTIONS = new Set(["edit"]);
    const sendSummary = async (req, res) => {
      const reply = (code, payload) => {
        res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify(payload));
      };
      if (req.method !== "POST") return reply(405, { ok: false, error: "这个入口只接受 POST" });
      if (!sameOrigin(req)) return reply(403, { ok: false, error: "拒绝跨站写入" });

      let body;
      try { body = await readJsonBody(req); }
      catch (e) { return reply(400, { ok: false, error: String(e?.message || e) }); }
      if (body && body.__tooLarge) return reply(413, { ok: false, error: "请求体超过 64 KB" });

      const action = String(body?.action || "");
      if (!SUMMARY_ACTIONS.has(action)) return reply(400, { ok: false, error: "action 只能是 edit" });
      const id = Number(body?.id);
      if (!Number.isInteger(id) || id <= 0) return reply(400, { ok: false, error: "这条动作需要正整数 id" });
      const text = String(body?.text ?? "");
      if (!text.trim()) return reply(400, { ok: false, error: "摘要正文是空的" });
      const token = String(body?.token ?? "");
      if (!token) return reply(400, { ok: false, error: "缺少二次确认凭证" });

      const gate = confirmTokens.consume(token, {
        kind: "summary", action: "edit", id, payloadHash: confirmPayloadHash(text, 20000),
      });
      if (!gate.ok) return reply(gate.code || 409, { ok: false, error: gate.error });

      // 面板没有 exec.agent，范围按最近一次会话上下文显式解析后传入，不靠 doSummaryEdit 内部兜底。
      const sc = resolveScope(undefined, undefined, lastSession);
      let out;
      try { out = doSummaryEdit(id, text, sc); }
      catch (e) { return reply(500, { ok: false, error: humanizeError(e, "摘要编辑") }); }
      if (out?.ok === false) return reply(404, out);
      return reply(200, out);
    };

    // POST /memory-panel/core —— 核心记忆写入口，当前只开放 update（改正文）。
    // tags 本轮不接受修改；正文以请求体为准，按签发规则 trim + 截断后重算 hash。
    const CORE_ACTIONS = new Set(["update"]);
    const sendCore = async (req, res) => {
      const reply = (code, payload) => {
        res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify(payload));
      };
      if (req.method !== "POST") return reply(405, { ok: false, error: "这个入口只接受 POST" });
      if (!sameOrigin(req)) return reply(403, { ok: false, error: "拒绝跨站写入" });

      let body;
      try { body = await readJsonBody(req); }
      catch (e) { return reply(400, { ok: false, error: String(e?.message || e) }); }
      if (body && body.__tooLarge) return reply(413, { ok: false, error: "请求体超过 64 KB" });

      const action = String(body?.action || "");
      if (!CORE_ACTIONS.has(action)) return reply(400, { ok: false, error: "action 只能是 update" });
      if (body?.tags !== undefined) return reply(400, { ok: false, error: "本轮不支持修改 tags" });
      const id = Number(body?.id);
      if (!Number.isInteger(id) || id <= 0) return reply(400, { ok: false, error: "这条动作需要正整数 id" });
      const text = String(body?.text ?? "");
      if (!text.trim()) return reply(400, { ok: false, error: "核心记忆正文是空的" });
      const token = String(body?.token ?? "");
      if (!token) return reply(400, { ok: false, error: "缺少二次确认凭证" });

      const gate = confirmTokens.consume(token, {
        kind: "core", action: "update", id, payloadHash: confirmPayloadHash(text, 4000),
      });
      if (!gate.ok) return reply(gate.code || 409, { ok: false, error: gate.error });

      // 同 sendSummary：范围在这里算好显式传下去，避免落到「最近会话」的隐式位置。
      const sc = resolveScope(undefined, undefined, lastSession);
      let out;
      try { out = doCoreUpdate(id, text, undefined, sc); }
      catch (e) { return reply(500, { ok: false, error: humanizeError(e, "核心记忆编辑") }); }
      if (out?.ok === false) return reply(404, out);
      return reply(200, out);
    };

    const defs = [
      { kind: "exact", path: "/memory-panel", handler: sendHtml },
      { kind: "exact", path: "/memory-panel/", handler: sendHtml },
      { kind: "exact", path: "/memory-panel/status", handler: sendStatus },
      { kind: "exact", path: "/memory-panel/view", handler: sendView },
      { kind: "exact", path: "/memory-panel/pref", handler: sendPref },
      { kind: "exact", path: "/memory-panel/confirm-token", handler: sendConfirmToken },
      { kind: "exact", path: "/memory-panel/summary", handler: sendSummary },
      { kind: "exact", path: "/memory-panel/core", handler: sendCore },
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
    routeState.mounted = true;
    routeState.ok = routeState.errors.length === 0;
    routeState.reason = routeState.ok ? "ok" : "部分路由注册失败：" + routeState.errors.join("；");
    routeState.dispose = () => { routeState.mounted = false; for (const d of disposers) { try { d(); } catch {} } };
    try {
      mkBoot("routes-ok", {
        routes: routeState.routes,
        errors: routeState.errors,
        port: ws.port,
        protocol: ws.protocol,
        origin: typeof ws.getOrigin === "function" ? ws.getOrigin() : null,
      });
    } catch {}
    return routeState;
  }

  // 等 webServer 就绪再挂路由。
  // 首选 ctx.inject(["webServer"], ...)：宿主服务就绪才回调，没有 Web 的宿主永不回调，工具照常可用。
  // 宿主版本没有 inject 时，退到有上限的退避探测（0.5s / 1s / 2s / 4s，共 4 次，封顶约 7.5s）。
  function bindRoutes() {
    const ready = typeof ctx.get === "function" ? ctx.get("webServer") : null;
    if (ready && typeof ready.register === "function") {
      mountRoutes(ready);
      return () => { try { routeState.dispose?.(); } catch {} };
    }

    let fiber = null;
    if (typeof ctx.inject === "function") {
      try {
        fiber = ctx.inject(["webServer"], (childCtx) => {
          const ws = typeof childCtx?.get === "function" ? childCtx.get("webServer") : childCtx?.webServer;
          if (ws) mountRoutes(ws);
        });
      } catch (e) {
        routeState.errors.push("inject 等待失败：" + String(e?.message || e));
      }
    }

    const delays = [500, 1000, 2000, 4000];
    let i = 0;
    const probe = () => {
      if (routeDisposed || routeState.mounted) return;
      const ws = typeof ctx.get === "function" ? ctx.get("webServer") : null;
      if (ws && typeof ws.register === "function") {
        mountRoutes(ws);
        return;
      }
      if (i >= delays.length) {
        routeState.ok = false;
        routeState.reason = "等待 webServer 约 7.5 秒仍未就绪，面板取不到数；记忆工具本身可用";
        mkBoot("routes-skip", { reason: routeState.reason, attempts: routeState.attempts });
        return;
      }
      routeState.attempts += 1;
      routeTimer = setTimeout(probe, delays[i]);
      i += 1;
    };
    routeTimer = setTimeout(probe, delays[0]);
    i = 1;

    return () => {
      routeDisposed = true;
      if (routeTimer) { try { clearTimeout(routeTimer); } catch {} routeTimer = null; }
      try { fiber?.dispose?.(); } catch {}
      try { routeState.dispose?.(); } catch {}
    };
  }

  const tool = {
    name: "memory_keeper",
    description:
      "记忆管家（dsh-memorykeeper v0.7.1）。本地长期记忆 sidecar：把当前/指定 DSH 会话里的 user/assistant 文字按话题检索（SQLite FTS5/BM25），可手动带入、屏蔽、快照/回滚、只读导出；另存 DSH 压缩摘要与核心记忆、三段式回忆录、长期偏好（候选需人工确认，自动召回默认关闭）；面板可浏览并审核长期偏好。原文留在 DSH 会话日志，本插件不复制原文归档、不改会话、不自动切会话。仅在用户提到「记忆管家 / 翻旧账 / 找回以前说过什么 / 记住我的偏好」时用。",
    parameters: {
      action: { type: "string", enum: ["status", "sync", "search", "bring", "snapshot", "rollback", "block", "log", "export", "check", "guide", "core-add", "core-list", "core-remove", "core-update", "core-delete", "summary-list", "summary-add", "summary-edit", "summary-delete", "memoir-append", "memoir-draft", "memoir-read", "wake", "backfill", "pref-list", "pref-add", "pref-confirm", "pref-reject", "pref-edit", "pref-scope", "pref-pin", "pref-delete", "pref-on", "pref-mute"], required: true, description: "要做的动作" },
      query: { type: "string", description: "search 用：要搜的话题/关键词" },
      limit: { type: "number", description: "search 默认 5 条；log / core-list / summary-list 默认 10 条" },
      id: { type: "number", description: "bring / block / rollback / core-remove / core-update / core-delete / summary-edit / summary-delete 用：记忆 id、快照 id 或核心记忆 id" },
      note: { type: "string", description: "block 备注 / snapshot 备注" },
      text: { type: "string", description: "core-add / core-update / summary-add / summary-edit 用：正文；memoir-append 用：发生了什么" },
      tags: { type: "string", description: "core-add 用：标签，逗号分隔" },
      state: { type: "string", description: "memoir-append 用：当时的状态（可空）" },
      felt: { type: "string", description: "memoir-append 用：当时怎么想（可空，由聪 / 梵补）" },
      later: { type: "string", description: "memoir-append 用：后来怎么看（可空，由聪 / 梵补）" },
      pinned: { type: "boolean", description: "memoir-append 用：补完的条目再标 pinned（与 core 分开）" },
      dryRun: { type: "boolean", description: "sync 用：只看会收几条，不写库" },
      sessionId: { type: "string", description: "可选；不填用当前会话。export 不填则导出全部" },
      scope: { type: "string", description: "pref-add / pref-scope 用：global / workspace / session" },
      enabled: { type: "boolean", description: "pref-on 用：true 打开自动召回，false 关闭" },
      pin: { type: "boolean", description: "pref-pin 用：true 置顶，false 取消置顶" },
      workspaceId: { type: "string", description: "可选；偏好归属的工作区" },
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
        // 范围口径：显式传参优先，其次取当前会话对象；都拿不到时读查默认桶、写标 unscoped。
        const sessionObj = exec?.agent?.session || lastSession;
        const scope = resolveScope(a.workspaceId, a.roleId, sessionObj);
        const writeScope = resolveScope(a.workspaceId, a.roleId, sessionObj, { write: true });
        switch (a.action) {
          case "status": res = doStatus(sessionId, exec?.agent?.session, scope); break;
          case "sync": res = doSync(sessionId, !!a.dryRun, false, writeScope); break;
          case "search": res = doSearch(a.query || "", a.limit, scope); break;
          case "bring": res = doBring(a.id, scope); break;
          case "snapshot": res = doSnapshot(a.note); break;
          case "rollback": res = doRollback(a.id); break;
          case "block": res = doBlock(a.id, a.note, scope); break;
          case "log": res = doLog(a.limit); break;
          case "export": res = doExport(a.sessionId || null, "jsonl", scope); break;
          case "check": res = doCheck(); break;
          case "guide": res = doGuide(); break;
          case "core-add": res = doCoreAdd(a.text, a.tags, sessionId, writeScope); break;
          case "core-list": res = doCoreList(a.limit, scope); break;
          case "core-remove": res = doCoreRemove(a.id, writeScope); break;
          case "core-update": res = doCoreUpdate(a.id, a.text, a.tags, writeScope); break;
          case "core-delete": res = doCoreDelete(a.id, writeScope); break;
          case "summary-list": res = doSummaryList(a.sessionId || null, a.limit, scope); break;
          case "summary-add": res = doArchiveSummary({ data: { summary: a.text, compactionId: a.note }, time: Date.now() }, sessionId, writeScope); break;
          case "summary-edit": res = doSummaryEdit(a.id, a.text, writeScope); break;
          case "summary-delete": res = doSummaryDelete(a.id, writeScope); break;
          case "memoir-append": res = doMemoirAppend(a.text, a, writeScope); break;
          case "memoir-draft": res = doMemoirDraft(a.limit, scope); break;
          case "memoir-read": res = doMemoirRead(a.limit, scope); break;
          case "wake": res = doWake(exec?.agent, scope); break;
          case "backfill": res = doBackfill(a.sessionId || null, !!a.dryRun); break;
          case "pref-list": res = doPrefList(!!a.dryRun); break;
          case "pref-add": res = doPrefAdd(a.text, a.scope, sessionId, a.workspaceId || null); break;
          case "pref-confirm": res = doPrefConfirm(a.id); break;
          case "pref-reject": res = doPrefReject(a.id); break;
          case "pref-edit": res = doPrefEdit(a.id, a.text); break;
          case "pref-scope": res = doPrefScope(a.id, a.scope); break;
          case "pref-pin": res = doPrefPin(a.id, a.pin !== false); break;
          case "pref-delete": res = doPrefDelete(a.id); break;
          case "pref-on": res = doPrefOn(a.enabled !== false); break;
          case "pref-mute": res = doPrefMute(); break;
          default: res = { ok: false, error: "未知 action：" + String(a.action) + "。可用：status / sync / search / bring / snapshot / rollback / block / log / export / check / guide / core-add / core-list / core-remove / core-update / core-delete / summary-list / summary-add / summary-edit / summary-delete / memoir-append / memoir-draft / memoir-read / wake / backfill / pref-list / pref-add / pref-confirm / pref-reject / pref-edit / pref-scope / pref-pin / pref-delete / pref-on / pref-mute" };
        }
      } catch (e) { res = { ok: false, error: humanizeError(e, String(a.action)) }; }
      return JSON.parse(JSON.stringify(res));
    },
  };

  ctx.effect(() => ctx.tools.register(tool));
  ctx.effect(() => bindRoutes());
  ctx.effect(() => { registerListeners(); });
  ctx.effect(() => { registerPromptSection(); });
  ctx.effect(() => () => { for (const t of autoSyncTimers.values()) clearTimeout(t); autoSyncTimers.clear(); });
}
