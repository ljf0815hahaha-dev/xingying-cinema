/**
 * 单元测试：两级缓存 TTL 过期、LRU 淘汰、L2 回源与目录自动重建。
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { TwoLevelCache } = require("../src/infra/cache.js");

test("cache - TTL 过期后返回 undefined 并计为 miss", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dd-cache-ttl-"));
  try {
    const cache = new TwoLevelCache({ dir: tmpDir, maxEntries: 100 });
    cache.set("k1", { v: 42 }, 40);
    assert.deepEqual(cache.get("k1"), { v: 42 });

    await new Promise((r) => setTimeout(r, 70));
    assert.equal(cache.get("k1"), undefined);
    assert.equal(cache.stats().hit, 1);
    assert.equal(cache.stats().miss, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("cache - L1 LRU 淘汰并回退读取 L2", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dd-cache-lru-"));
  try {
    const cache = new TwoLevelCache({ dir: tmpDir, maxEntries: 2 });
    cache.set("a", 1, 5000);
    cache.set("b", 2, 5000);
    // 访问 a 使其成为最近使用，b 变为最久未使用
    assert.equal(cache.get("a"), 1);
    // 写入 c 应淘汰 L1 中的 b
    cache.set("c", 3, 5000);
    assert.equal(cache.stats().evict, 1);

    // b 从 L2 磁盘回源命中
    assert.equal(cache.get("b"), 2);
    assert.equal(cache.stats().l2Hit, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("cache - 缓存目录被手动删除后写入能自动重建", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dd-cache-rebuild-"));
  const subDir = path.join(tmpDir, "cache");
  try {
    const cache = new TwoLevelCache({ dir: subDir, maxEntries: 10 });
    cache.set("x", "before", 5000);

    // 模拟运维删掉整个缓存目录
    fs.rmSync(subDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(subDir), false);

    // 再次写入自动重建目录且不抛错
    cache.set("y", "after", 5000);
    assert.equal(fs.existsSync(subDir), true);
    assert.equal(cache.get("y"), "after");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
