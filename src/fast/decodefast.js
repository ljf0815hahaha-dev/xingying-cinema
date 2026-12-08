/**
 * 模块职责：走 HTTP/2 长连接的 protobuf 解码器（WASM 严格串行，网络层 H2 并行多路复用）。
 * 导出：DecodeFast
 * 依赖：../config.js, ../infra/wasm_decode.js, ../upstream/dduotv.js
 */
"use strict";

const { config } = require("../config.js");
const wasm = require("../infra/wasm_decode.js");
const dduotv = require("../upstream/dduotv.js");

const UA = config.HEADERS["User-Agent"];

let wasmQueue = Promise.resolve();
function runWasmSerial(fn) {
  const next = wasmQueue.then(fn, fn);
  wasmQueue = next.catch(() => {});
  return next;
}

class DecodeFast {
  constructor(fastClient) {
    this.c = fastClient;
    this.wasmReady = false;
    this.stats = { decodes: 0, ok: 0, fail: 0, cached: 0 };
    this.cache = new Map();   // url -> { m3u8, code, exp }
    this.cacheTTL = 90000;    // auth_key 短期有效，保守 90 秒用于预取命中与重复秒开
  }

  async init() {
    if (this.wasmReady) return;
    await runWasmSerial(() => wasm.init(config.WASM_PATH));
    this.wasmReady = true;
  }

  async decode(url, playFrom) {
    const cacheKey = `${playFrom}|${url}`;
    const hit = this.cache.get(cacheKey);
    if (hit && hit.exp > Date.now()) {
      this.stats.cached++;
      return { code: hit.code, msg: "cached", data: hit.m3u8, cached: true };
    }

    await this.init();
    this.stats.decodes++;

    // 串行调用 WASM 生成签名 protobuf 请求体，随后并发走 HTTP/2 传输
    const body = await runWasmSerial(async () => Buffer.from(await wasm.createDecodeRequest(String(url), String(playFrom))));
    const sign = await this.c.sign.get();

    let r = await this.c.pool.request("/api.php/web/decode/url", {
      method: "POST",
      headers: {
        accept: "application/x-protobuf",
        "content-type": "application/x-protobuf",
        "web-sign": sign,
        "x-client": config.FALLBACK_CREDENTIALS.xClient,
        referer: `https://${this.c.host}/`,
        origin: `https://${this.c.host}`,
        "user-agent": UA,
        "content-length": String(body.length),
      },
      body,
      timeout: 18000,
    });

    if (r && (r.status === 456 || r.status === 458)) {
      const freshSign = await this.c.sign.get(true);
      r = await this.c.pool.request("/api.php/web/decode/url", {
        method: "POST",
        headers: {
          accept: "application/x-protobuf",
          "content-type": "application/x-protobuf",
          "web-sign": freshSign,
          "x-client": config.FALLBACK_CREDENTIALS.xClient,
          referer: `https://${this.c.host}/`,
          origin: `https://${this.c.host}`,
          "user-agent": UA,
          "content-length": String(body.length),
        },
        body,
        timeout: 18000,
      });
    }

    if (!r || !r.buf || !r.buf.length) {
      this.stats.fail++;
      return { code: -1, msg: "空响应", data: "" };
    }

    let out;
    try {
      out = await runWasmSerial(async () => {
        const res = await wasm.parseDecodeResponse(new Uint8Array(r.buf));
        try {
          return {
            code: res.code,
            msg: String(res.msg || ""),
            errorCode: res.error_code,
            data: String(res.data || ""),
            ms: r.ms,
          };
        } finally {
          res.free();
        }
      });
    } catch (e) {
      this.stats.fail++;
      return { code: -1, msg: `protobuf 解析失败: ${e.message}`, data: "" };
    }

    if (out.code === 1 && out.data) {
      this.stats.ok++;
      if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value);
      this.cache.set(cacheKey, { m3u8: out.data, code: 1, exp: Date.now() + this.cacheTTL });
    } else {
      this.stats.fail++;
    }
    return out;
  }

  async resolvePlay(source, episode) {
    if (!dduotv.needDecode(source.decodeStatus)) {
      return { m3u8: episode.url, decoded: false, msg: "直连线路" };
    }
    const r = await this.decode(episode.url, source.source);
    if (r.code !== 1) return { m3u8: null, decoded: true, msg: r.msg, code: r.code };
    return { m3u8: r.data, decoded: true, msg: r.msg };
  }
}

module.exports = { DecodeFast };
