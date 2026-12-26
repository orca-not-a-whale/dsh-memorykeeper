import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

test("package.json is valid JSON without a UTF-8 BOM (DSH bundle loader rejects BOM)", () => {
  const raw = fs.readFileSync(new URL("../package.json", import.meta.url));
  assert.notDeepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const pkg = JSON.parse(raw.toString("utf8"));
  assert.equal(pkg.name, "dsh-memorykeeper");
  assert.equal(pkg.dsh.bundle.patch, "./cordis.patch.yml");
});
