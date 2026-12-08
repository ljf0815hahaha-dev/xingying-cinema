/**
 * 单元测试：verifyDirect 对 m3u8 / TS / MP4 / 403 / 404 / HTML 的判断。
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { verifyDirect } = require("../src/core/playable.js");

function mockRequester(status, buf) {
  return async () => ({
    status,
    headers: {},
    body: buf.toString("utf8"),
    buf,
    ms: 10,
    url: "https://example.com/media",
  });
}

test("verifyDirect - 识别合法 m3u8 (#EXTM3U)", async () => {
  const res = await verifyDirect("https://example.com/index.m3u8", {
    requester: mockRequester(206, Buffer.from("#EXTM3U\n#EXT-X-VERSION:3\n")),
  });
  assert.equal(res.ok, true);
  assert.equal(res.type, "m3u8");
});

test("verifyDirect - 识别合法 MPEG-TS (0x47)", async () => {
  const tsBuf = Buffer.from([0x47, 0x40, 0x00, 0x10, 0x00, 0x00, 0x00, 0x00]);
  const res = await verifyDirect("https://example.com/seg.ts", {
    requester: mockRequester(206, tsBuf),
  });
  assert.equal(res.ok, true);
  assert.equal(res.type, "TS");
});

test("verifyDirect - 识别合法 MP4 (ftyp)", async () => {
  const mp4Buf = Buffer.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  const res = await verifyDirect("https://example.com/video.mp4", {
    requester: mockRequester(206, mp4Buf),
  });
  assert.equal(res.ok, true);
  assert.equal(res.type, "MP4");
});

test("verifyDirect - HTTP 403 标记为地域封锁", async () => {
  const res = await verifyDirect("https://example.com/geo.m3u8", {
    requester: mockRequester(403, Buffer.from("The region has been denied")),
  });
  assert.equal(res.ok, false);
  assert.equal(res.geoBlocked, true);
  assert.match(res.reason, /地域封锁/);
});

test("verifyDirect - HTTP 404 返回失败", async () => {
  const res = await verifyDirect("https://example.com/missing.m3u8", {
    requester: mockRequester(404, Buffer.from("Not Found")),
  });
  assert.equal(res.ok, false);
  assert.equal(res.geoBlocked, false);
  assert.match(res.reason, /404/);
});

test("verifyDirect - 200 HTML 页面判定为非媒体内容", async () => {
  const res = await verifyDirect("https://example.com/page.html", {
    requester: mockRequester(200, Buffer.from("<!DOCTYPE html><html></html>")),
  });
  assert.equal(res.ok, false);
  assert.match(res.reason, /非媒体内容/);
});
