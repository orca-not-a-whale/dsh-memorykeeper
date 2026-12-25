import test from "node:test";
import assert from "node:assert/strict";
import { tmpDir, makeCtx, loadApply, call, quietServices } from "./helpers.mjs";

async function boot() {
  const apply = await loadApply();
  const dir = tmpDir();
  const services = quietServices();
  const { ctx, tools, handlers } = makeCtx(services);
  apply(ctx, { dataDir: dir });
  return { tools, dir, handlers, services };
}

function prefSection(services) {
  return services.__sections.find((s) => s.name === "memorykeeper:prefs");
}

test("偏好注入分节：挂在 order 3300，默认关闭时返回空", async () => {
  const { services } = await boot();
  const sec = prefSection(services);
  assert.ok(sec, "应注册 systemPrompt.section");
  assert.equal(sec.order, 3300);
  assert.equal(sec.interpolate, false);
  assert.equal(sec.text({ agent: { id: "s1" } }), "");
});

test("pref-add 先存候选，确认前不注入；确认后才进提示词", async () => {
  const { tools, services } = await boot();
  const add = await call(tools, { action: "pref-add", text: "以后别加注释", scope: "global" });
  assert.equal(add.ok, true);
  assert.equal(add.status, "pending_review");

  await call(tools, { action: "pref-on", enabled: true });
  const sec = prefSection(services);
  assert.equal(sec.text({ agent: { id: "s1" } }), "", "候选不得注入");

  await call(tools, { action: "pref-confirm", id: add.id });
  const txt = sec.text({ agent: { id: "s1" } });
  assert.match(txt, /别加注释/);
  assert.match(txt, /以本轮为准/, "注入要写明冲突以本轮为准");
});

test("pref-on：同版本连续装配仍持续返回偏好，不能第二轮撤回", async () => {
  const { tools, services } = await boot();
  const p = await call(tools, { action: "pref-add", text: "以后别写长注释", scope: "global" });
  await call(tools, { action: "pref-confirm", id: p.id });
  await call(tools, { action: "pref-on", enabled: true });
  const sec = prefSection(services);
  const first = sec.text({ agent: { id: "s1" } });
  const second = sec.text({ agent: { id: "s1" } });
  assert.match(first, /别写长注释/);
  assert.equal(second, first, "同一版本第二轮也必须返回相同偏好文本（返回空串会被宿主撤回）");
  const listed = await call(tools, { action: "pref-list" });
  assert.equal(listed.items[0].uses, 1, "同版本重复装配只计一次 uses");
});

test("pref-reject 丢弃候选；pref-edit 改正文；pref-delete 硬删", async () => {
  const { tools } = await boot();
  const a = await call(tools, { action: "pref-add", text: "以后统一用中文回复", scope: "global" });
  await call(tools, { action: "pref-reject", id: a.id });
  assert.equal((await call(tools, { action: "pref-list" })).count, 0);

  const b = await call(tools, { action: "pref-add", text: "默认走 local-first", scope: "global" });
  await call(tools, { action: "pref-edit", id: b.id, text: "默认走 local-first，数据不出本机" });
  const listed = await call(tools, { action: "pref-list" });
  assert.match(listed.items[0].text, /数据不出本机/);

  await call(tools, { action: "pref-delete", id: b.id });
  assert.equal((await call(tools, { action: "pref-list" })).count, 0);
});

test("同 scope 同正文不重复入库", async () => {
  const { tools } = await boot();
  await call(tools, { action: "pref-add", text: "以后先给结论", scope: "global" });
  const dup = await call(tools, { action: "pref-add", text: "以后先给结论", scope: "global" });
  assert.equal(dup.ok, false);
  assert.match(String(dup.error), /已经存过/);
  assert.equal((await call(tools, { action: "pref-list" })).count, 1);
});

test("工作区级偏好只在对应工作区注入；置顶优先", async () => {
  const { tools, services } = await boot();
  const wsPref = await call(tools, { action: "pref-add", text: "A 项目别加注释", scope: "workspace", workspaceId: "ws-a" });
  const gPref = await call(tools, { action: "pref-add", text: "全局先给结论", scope: "global" });
  await call(tools, { action: "pref-confirm", id: wsPref.id });
  await call(tools, { action: "pref-confirm", id: gPref.id });
  await call(tools, { action: "pref-on", enabled: true });

  const sec = prefSection(services);
  const inA = sec.text({ agent: { id: "s1", workspaceId: "ws-a" } });
  assert.match(inA, /A 项目别加注释/);

  await call(tools, { action: "pref-pin", id: gPref.id, pin: true });
  const afterPin = sec.text({ agent: { id: "s2", workspaceId: "ws-b" } });
  assert.match(afterPin, /全局先给结论/);
  assert.doesNotMatch(afterPin, /A 项目别加注释/, "别的工作区不该看到");
  const firstLine = afterPin.split("\n").find((x) => x.startsWith("- "));
  assert.match(firstLine, /全局先给结论/, "置顶条目排第一");
});

test("pref-mute 只静音一轮，下一轮自动恢复", async () => {
  const { tools, services } = await boot();
  const p = await call(tools, { action: "pref-add", text: "以后别写长注释", scope: "global" });
  await call(tools, { action: "pref-confirm", id: p.id });
  await call(tools, { action: "pref-on", enabled: true });
  const sec = prefSection(services);

  await call(tools, { action: "pref-mute" });
  assert.equal(sec.text({ agent: { id: "s1" } }), "", "静音轮不注入");
  assert.match(sec.text({ agent: { id: "s1" } }), /别写长注释/, "下一轮恢复");
});

test("规则采集：只认用户原话里的显式句式，候选不生效", async () => {
  const { tools, handlers } = await boot();
  const onEvent = handlers.get("session/event");
  assert.ok(onEvent, "应注册 session/event");

  onEvent({ id: "s1" }, { type: "user/message", data: { content: [{ type: "text", text: "以后别加注释。" }] } });
  onEvent({ id: "s1" }, { type: "user/message", data: { content: [{ type: "text", text: "这个函数怎么写？" }] } });

  const pending = await call(tools, { action: "pref-list", dryRun: true });
  assert.equal(pending.count, 1, "只采到一条显式偏好");
  assert.equal(pending.items[0].status, "pending_review");
  assert.match(pending.items[0].text, /别加注释/);
});

test("规则采集：代码块、引用行、标签里的句子不采", async () => {
  const { tools, handlers } = await boot();
  const onEvent = handlers.get("session/event");
  const noisy = [
    "```",
    "以后别加注释",
    "```",
    "> 以后别加注释",
    "<system-reminder>以后别加注释</system-reminder>",
  ].join("\n");
  onEvent({ id: "s1" }, { type: "user/message", data: { content: [{ type: "text", text: noisy }] } });
  assert.equal((await call(tools, { action: "pref-list", dryRun: true })).count, 0);
});

test("含密钥或隐私的候选不落库", async () => {
  const { tools, handlers } = await boot();
  const onEvent = handlers.get("session/event");
  onEvent({ id: "s1" }, { type: "user/message", data: { content: [{ type: "text", text: "以后别把 sk-abcdefgh12345678 写进代码。" }] } });
  assert.equal((await call(tools, { action: "pref-list", dryRun: true })).count, 0);

  const manual = await call(tools, { action: "pref-add", text: "以后密码都用 12345678", scope: "global" });
  assert.equal(manual.ok, false);
});

test("注入按条数预算截断，不无限膨胀", async () => {
  const { tools, services } = await boot();
  for (let i = 0; i < 15; i += 1) {
    const r = await call(tools, { action: "pref-add", text: `以后第 ${i} 条习惯都照这个来`, scope: "global" });
    await call(tools, { action: "pref-confirm", id: r.id });
  }
  await call(tools, { action: "pref-on", enabled: true });
  const txt = prefSection(services).text({ agent: { id: "s1" } });
  const items = txt.split("\n").filter((x) => x.startsWith("- "));
  assert.ok(items.length <= 12, `注入条目应不超过 12，实际 ${items.length}`);
  assert.ok(txt.length <= 1200, "注入总量要受预算约束");
});
