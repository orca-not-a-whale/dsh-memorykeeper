// 偏好写入口凭证回归：除 list / add 外的八个动作都必须先取一次性凭证。
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { tmpDir, makeCtx, loadApply, quietServices } from "./helpers.mjs";

async function boot() {
  const apply = await loadApply();
  const dir = tmpDir();
  const services = quietServices();
  const { ctx, tools } = makeCtx(services);
  const routes = new Map();
  services.webServer = {
    register(r) { routes.set(r.path, r); return () => routes.delete(r.path); },
  };
  apply(ctx, { dataDir: dir });
  return { tools, routes, dir };
}

function fakeReq(method, body, headers) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = headers || { host: "127.0.0.1:51935", "sec-fetch-site": "same-origin" };
  setImmediate(() => {
    if (body !== undefined && body !== null) req.emit("data", Buffer.from(String(body), "utf8"));
    req.emit("end");
  });
  return req;
}

function fakeRes() {
  const res = { statusCode: 0, body: "" };
  res.writeHead = (code) => { res.statusCode = code; };
  res.end = (chunk) => { if (chunk !== undefined) res.body += String(chunk); };
  return res;
}

async function hit(routes, path, method, body, headers) {
  const res = fakeRes();
  await routes.get(path).handler(fakeReq(method, body, headers), res);
  let json = null;
  try { json = JSON.parse(res.body); } catch {}
  return { code: res.statusCode, json };
}

async function token(routes, payload) {
  const r = await hit(routes, "/memory-panel/confirm-token", "POST", JSON.stringify(payload));
  assert.equal(r.code, 200, JSON.stringify(r.json));
  return r.json.token;
}

async function addPref(routes, text) {
  const r = await hit(routes, "/memory-panel/pref", "POST", JSON.stringify({ action: "add", text, scope: "global" }));
  assert.equal(r.code, 200);
  return r.json.id;
}

test("list / add 免凭证", async () => {
  const { routes } = await boot();
  const l = await hit(routes, "/memory-panel/pref", "POST", JSON.stringify({ action: "list" }));
  assert.equal(l.code, 200);
  const id = await addPref(routes, "以后别加注释");
  assert.ok(id > 0);
});

test("八个动作缺凭证一律 400", async () => {
  const { routes } = await boot();
  const id = await addPref(routes, "被测条目");
  const cases = [
    { action: "confirm", id },
    { action: "reject", id },
    { action: "edit", id, text: "新正文" },
    { action: "scope", id, scope: "workspace" },
    { action: "pin", id, pin: true },
    { action: "delete", id },
    { action: "on", enabled: true },
    { action: "mute" },
  ];
  for (const p of cases) {
    const r = await hit(routes, "/memory-panel/pref", "POST", JSON.stringify(p));
    assert.equal(r.code, 400, JSON.stringify(p));
    assert.match(r.json.error, /凭证/);
  }
});

test("confirm 带正确凭证可生效", async () => {
  const { routes } = await boot();
  const id = await addPref(routes, "要确认的条目");
  const t = await token(routes, { kind: "pref", action: "confirm", id });
  const r = await hit(routes, "/memory-panel/pref", "POST", JSON.stringify({ action: "confirm", id, token: t }));
  assert.equal(r.code, 200);
  assert.equal(r.json.status, "active");
});

test("凭证一次性：重放回 409", async () => {
  const { routes } = await boot();
  const id = await addPref(routes, "重放测试");
  const t = await token(routes, { kind: "pref", action: "confirm", id });
  const first = await hit(routes, "/memory-panel/pref", "POST", JSON.stringify({ action: "confirm", id, token: t }));
  assert.equal(first.code, 200);
  const second = await hit(routes, "/memory-panel/pref", "POST", JSON.stringify({ action: "confirm", id, token: t }));
  assert.equal(second.code, 409);
});

test("pin 绑布尔值：拿置顶凭证做取消置顶被拒", async () => {
  const { routes } = await boot();
  const id = await addPref(routes, "置顶绑定测试");
  const t = await token(routes, { kind: "pref", action: "pin", id, pin: true });
  const wrong = await hit(routes, "/memory-panel/pref", "POST", JSON.stringify({ action: "pin", id, pin: false, token: t }));
  assert.equal(wrong.code, 409, "方向反了必须拒");
  const right = await hit(routes, "/memory-panel/pref", "POST", JSON.stringify({ action: "pin", id, pin: true, token: t }));
  assert.equal(right.code, 200, "凭证不该被误消费");
});

test("on 绑布尔值：开关方向不符被拒", async () => {
  const { routes } = await boot();
  const t = await token(routes, { kind: "pref", action: "on", enabled: true });
  const wrong = await hit(routes, "/memory-panel/pref", "POST", JSON.stringify({ action: "on", enabled: false, token: t }));
  assert.equal(wrong.code, 409);
  const right = await hit(routes, "/memory-panel/pref", "POST", JSON.stringify({ action: "on", enabled: true, token: t }));
  assert.equal(right.code, 200);
});

test("edit 绑正文：正文不一致被拒", async () => {
  const { routes } = await boot();
  const id = await addPref(routes, "原始正文");
  const t = await token(routes, { kind: "pref", action: "edit", id, text: "甲正文" });
  const wrong = await hit(routes, "/memory-panel/pref", "POST", JSON.stringify({ action: "edit", id, text: "乙正文", token: t }));
  assert.equal(wrong.code, 409);
  const right = await hit(routes, "/memory-panel/pref", "POST", JSON.stringify({ action: "edit", id, text: "甲正文", token: t }));
  assert.equal(right.code, 200);
});

test("scope 绑范围：范围不一致被拒", async () => {
  const { routes } = await boot();
  const id = await addPref(routes, "范围绑定");
  const t = await token(routes, { kind: "pref", action: "scope", id, scope: "workspace" });
  const wrong = await hit(routes, "/memory-panel/pref", "POST", JSON.stringify({ action: "scope", id, scope: "global", token: t }));
  assert.equal(wrong.code, 409);
  const right = await hit(routes, "/memory-panel/pref", "POST", JSON.stringify({ action: "scope", id, scope: "workspace", token: t }));
  assert.equal(right.code, 200);
});

test("kind 不匹配：摘要凭证不能用于偏好", async () => {
  const { routes } = await boot();
  const id = await addPref(routes, "跨 kind");
  const t = await token(routes, { kind: "summary", action: "edit", id, payload: "正文" });
  const r = await hit(routes, "/memory-panel/pref", "POST", JSON.stringify({ action: "confirm", id, token: t }));
  assert.equal(r.code, 409);
});

test("签发端参数校验：edit 缺正文、scope 非法、id 非法都 400", async () => {
  const { routes } = await boot();
  const id = await addPref(routes, "参数校验");
  const a = await hit(routes, "/memory-panel/confirm-token", "POST", JSON.stringify({ kind: "pref", action: "edit", id }));
  assert.equal(a.code, 400);
  const b = await hit(routes, "/memory-panel/confirm-token", "POST", JSON.stringify({ kind: "pref", action: "scope", id, scope: "bogus" }));
  assert.equal(b.code, 400);
  const c = await hit(routes, "/memory-panel/confirm-token", "POST", JSON.stringify({ kind: "pref", action: "delete", id: 0 }));
  assert.equal(c.code, 400);
  const d = await hit(routes, "/memory-panel/confirm-token", "POST", JSON.stringify({ kind: "pref", action: "drop", id }));
  assert.equal(d.code, 400);
});

test("on / mute 不需要 id，且能正常消费", async () => {
  const { routes } = await boot();
  const t1 = await token(routes, { kind: "pref", action: "on", enabled: false });
  const r1 = await hit(routes, "/memory-panel/pref", "POST", JSON.stringify({ action: "on", enabled: false, token: t1 }));
  assert.equal(r1.code, 200);
  assert.equal(r1.json.enabled, false);

  const t2 = await token(routes, { kind: "pref", action: "mute" });
  const r2 = await hit(routes, "/memory-panel/pref", "POST", JSON.stringify({ action: "mute", token: t2 }));
  assert.equal(r2.code, 200);
  assert.equal(r2.json.muted, true);
});

test("pin / on 必须显式布尔：缺字段、字符串、null 在签发端一律 400", async () => {
  const { routes } = await boot();
  const id = await addPref(routes, "布尔校验");
  const bad = [
    { kind: "pref", action: "pin", id },
    { kind: "pref", action: "pin", id, pin: "true" },
    { kind: "pref", action: "pin", id, pin: 1 },
    { kind: "pref", action: "pin", id, pin: null },
    { kind: "pref", action: "on" },
    { kind: "pref", action: "on", enabled: "false" },
    { kind: "pref", action: "on", enabled: 0 },
  ];
  for (const payload of bad) {
    const r = await hit(routes, "/memory-panel/confirm-token", "POST", JSON.stringify(payload));
    assert.equal(r.code, 400, JSON.stringify(payload) + " 应被拒");
  }
});

test("pin / on 必须显式布尔：执行端同样 400，且不消费凭证", async () => {
  const { routes } = await boot();
  const id = await addPref(routes, "执行端布尔校验");
  const t = await token(routes, { kind: "pref", action: "pin", id, pin: true });
  const str = await hit(routes, "/memory-panel/pref", "POST", JSON.stringify({ action: "pin", id, pin: "true", token: t }));
  assert.equal(str.code, 400);
  const missing = await hit(routes, "/memory-panel/pref", "POST", JSON.stringify({ action: "pin", id, token: t }));
  assert.equal(missing.code, 400);
  const right = await hit(routes, "/memory-panel/pref", "POST", JSON.stringify({ action: "pin", id, pin: true, token: t }));
  assert.equal(right.code, 200, "校验失败不该把凭证烧掉");

  const tOn = await token(routes, { kind: "pref", action: "on", enabled: true });
  const onBad = await hit(routes, "/memory-panel/pref", "POST", JSON.stringify({ action: "on", enabled: "true", token: tOn }));
  assert.equal(onBad.code, 400);
  const onRight = await hit(routes, "/memory-panel/pref", "POST", JSON.stringify({ action: "on", enabled: true, token: tOn }));
  assert.equal(onRight.code, 200);
});