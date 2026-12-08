/**
 * 单元测试：parsePlay 的 5+ 边界与 normalizeDecodeStatus 的 4+ 输入。
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { parsePlay, normalizeDecodeStatus } = require("../src/upstream/dduotv.js");

test("parsePlay - 边界 1：空值与 undefined 返回空数组", () => {
  assert.deepEqual(parsePlay("", "", []), []);
  assert.deepEqual(parsePlay(null, undefined, null), []);
  assert.deepEqual(parsePlay("$$$", "$$$", []), []);
});

test("parsePlay - 边界 2：空段错位时 filter(Boolean) + Math.min 正确对齐", () => {
  const from = "$$$BBA$$$PAN1$$$EXTRA$$$";
  const url = "$$$第1集$enc_bba_1$$$第1集$enc_pan_1$$$";
  const vodplayer = [
    { from: "PAN1", show: "PO蓝光", sort: "2.4", decode_status: "1" },
    { from: "BBA", show: "BB蓝光", sort: "0.1", decode_status: "1" },
    { from: "EXTRA", show: "多余线路", sort: "5.0", decode_status: "1" },
  ];
  const res = parsePlay(from, url, vodplayer);
  assert.equal(res.length, 2);
  assert.equal(res[0].source, "BBA");
  assert.equal(res[0].episodes[0].url, "enc_bba_1");
  assert.equal(res[1].source, "PAN1");
  assert.equal(res[1].episodes[0].url, "enc_pan_1");
});

test("parsePlay - 边界 3：包含多余 $ 的非法分集被过滤", () => {
  const from = "BBA";
  const url = "第1集$valid_url#第2集$bad$extra_dollar#第3集$another_valid";
  const res = parsePlay(from, url, []);
  assert.equal(res.length, 1);
  assert.equal(res[0].episodes.length, 2);
  assert.equal(res[0].episodes[0].title, "第1集");
  assert.equal(res[0].episodes[1].title, "第3集");
});

test("parsePlay - 边界 4：缺失集数标题或地址被过滤，全部无效时整条线路丢弃", () => {
  const from = "BBA$$$EMPTY";
  const url = "$missing_title#missing_url$#第1集$ok_url$$$only_title$#$only_url";
  const res = parsePlay(from, url, []);
  assert.equal(res.length, 1);
  assert.equal(res[0].source, "BBA");
  assert.equal(res[0].episodes.length, 1);
  assert.equal(res[0].episodes[0].url, "ok_url");
});

test("parsePlay - 边界 5：vodplayer 非空时严格过滤未注册线路并按 sort 升序", () => {
  const from = "UNKNOWN$$$qsvip$$$BBA";
  const url = "第1集$u0$$$第1集$u1$$$第1集$u2";
  const vodplayer = [
    { from: "qsvip", show: "青山蓝光", sort: "1.1", decode_status: "1" },
    { from: "BBA", show: "BB蓝光", sort: "0.1", decode_status: "2" },
  ];
  const res = parsePlay(from, url, vodplayer);
  assert.equal(res.length, 2);
  assert.equal(res[0].source, "BBA");
  assert.equal(res[0].decodeStatus, "2");
  assert.equal(res[1].source, "qsvip");
  assert.equal(res[1].decodeStatus, "1");
});

test("normalizeDecodeStatus - 覆盖数字、字符串、VIP 兜底与普通源兜底", () => {
  assert.equal(normalizeDecodeStatus(0, "any"), "0");
  assert.equal(normalizeDecodeStatus(1, "any"), "1");
  assert.equal(normalizeDecodeStatus(2, "any"), "2");
  assert.equal(normalizeDecodeStatus(" 2 ", "any"), "2");
  assert.equal(normalizeDecodeStatus(undefined, "mgtv"), "1");
  assert.equal(normalizeDecodeStatus("invalid", "site_123_bilibili"), "1");
  assert.equal(normalizeDecodeStatus(null, "jsm3u8"), "0");
  assert.equal(normalizeDecodeStatus("", "lzm3u8"), "0");
});
