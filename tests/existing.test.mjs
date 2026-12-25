import test from "node:test";
import assert from "node:assert/strict";
import { tmpDir, makeCtx, loadApply, call, quietServices } from "./helpers.mjs";

async function boot() {
  const apply = await loadApply();
  const { ctx, tools } = makeCtx(quietServices());
  apply(ctx, { dataDir: tmpDir() });
  return tools;
}

test("status：空库可跑，schemaVersion 与代码一致", async () => {
  const tools = await boot();
  const res = await call(tools, { action: "status" });
  assert.equal(res.ok, true);
  assert.equal(res.schemaVersion, 5);
  assert.equal(res.indexed, 0);
});

test("guide：返回步骤清单", async () => {
  const tools = await boot();
  const res = await call(tools, { action: "guide" });
  assert.equal(res.ok, true);
  assert.ok(Array.isArray(res.steps) && res.steps.length > 0);
});

test("search：空库返回空命中，不报错", async () => {
  const tools = await boot();
  const res = await call(tools, { action: "search", query: "随便搜点什么" });
  assert.equal(res.ok, true);
  assert.deepEqual(res.hits, []);
});

test("core-add / core-list / core-remove / core-delete 全链路", async () => {
  const tools = await boot();
  const add = await call(tools, { action: "core-add", text: "写代码别加注释", tags: "偏好" });
  assert.equal(add.ok, true);

  const listed = await call(tools, { action: "core-list" });
  assert.equal(listed.count, 1);
  assert.match(listed.items[0].text, /别加注释/);

  const removed = await call(tools, { action: "core-remove", id: add.id });
  assert.equal(removed.ok, true);
  const afterRemove = await call(tools, { action: "core-list" });
  assert.equal(afterRemove.count, 0, "取消 pin 后不再出现在列表");

  const readd = await call(tools, { action: "core-add", text: "临时条目" });
  const deleted = await call(tools, { action: "core-delete", id: readd.id });
  assert.equal(deleted.ok, true);
  const afterDelete = await call(tools, { action: "core-list" });
  assert.equal(afterDelete.count, 0, "取消 pin 的与已硬删的都不在列表");
});

test("summary-add / summary-list", async () => {
  const tools = await boot();
  const add = await call(tools, { action: "summary-add", text: "这一轮把迁移改成 fail-closed", note: "c-test-1" });
  assert.equal(add.ok, true);
  const listed = await call(tools, { action: "summary-list" });
  assert.equal(listed.count, 1);
  assert.match(listed.items[0].text, /fail-closed/);
});

test("check：缺宿主服务时会主动报问题，不静默返回 ok", async () => {
  const apply = await loadApply();
  const { ctx, tools } = makeCtx();   // 不给任何服务
  apply(ctx, { dataDir: tmpDir() });
  const res = await call(tools, { action: "check" });
  assert.equal(res.ok, false);
  assert.ok(res.problems.length > 0);
});
