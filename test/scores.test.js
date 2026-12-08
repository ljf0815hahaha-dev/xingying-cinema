/**
 * 单元测试：scores 权重排序、10 分钟冷却与持久化。
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ScoreStore } = require("../src/core/scores.js");

test("scores - 权重排序：成功高优、冷却排最后、sortHint 参与微调", () => {
  const store = new ScoreStore({ persist: false, coolingMs: 10 * 60 * 1000 });
  store.record("BBA", true);
  store.record("BBA", true);
  store.record("CO4K", false, "PLATFORM_NOT_ALLOWED");
  store.setSortHint("BBA", 0.1);
  store.setSortHint("qsvip", 1.1);
  store.setSortHint("NBY", 5.0);
  store.setSortHint("CO4K", 2.0);

  const ranked = store.rank([
    { source: "CO4K", sort: 2.0 },
    { source: "NBY", sort: 5.0 },
    { source: "qsvip", sort: 1.1 },
    { source: "BBA", sort: 0.1 },
  ]);

  assert.deepEqual(
    ranked.map((x) => x.source),
    ["BBA", "qsvip", "NBY", "CO4K"]
  );
  assert.equal(store.isCooling("CO4K"), true);
  assert.equal(store.isCooling("BBA"), false);
});

test("scores - 冷却期过期后 isCooling 返回 false", () => {
  const coolingMs = 10 * 60 * 1000;
  const store = new ScoreStore({ persist: false, coolingMs });
  store.record("CO4K", false, "PLATFORM_NOT_ALLOWED");

  const failTime = store.get("CO4K").lastFailAt;
  assert.equal(store.isCooling("CO4K", failTime + 1000), true);
  assert.equal(store.isCooling("CO4K", failTime + coolingMs + 1), false);
});

test("scores - 磁盘持久化与重载", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dd-scores-"));
  const filePath = path.join(tmpDir, "scores.json");

  try {
    const s1 = new ScoreStore({ filePath, persist: true });
    s1.record("mgtv", true);
    s1.record("CO4K", false, "PLATFORM_NOT_ALLOWED");

    const s2 = new ScoreStore({ filePath, persist: true });
    assert.equal(s2.get("mgtv").ok, 1);
    assert.equal(s2.get("CO4K").fail, 1);
    assert.equal(s2.get("CO4K").lastMsg, "PLATFORM_NOT_ALLOWED");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
