/**
 * 模块职责：WASM 签名与 protobuf 编解码适配层（封装 wasm_decode.js）。
 * 约束：
 *   - 不修改 wasm_decode.js 核心逻辑，仅做适配与串行化
 *   - 启动时加载 wasm 常驻内存；wasm 文件缺失时立即报错退出，绝不静默降级
 *   - 使用 Promise 队列严格串行化所有 wasm 调用（防止共享全局内存竞争）
 *   - 绝不缓存 decode 结果（auth_key 分钟级过期）
 *   - 遇 HTTP 456 / 458 或网络失败时自动刷新域名/凭据后重试一次
 *
 * 导出：
 *   - initWasm(wasmPath): 初始化并常驻 WASM 实例
 *   - decodeUrl(url, key): 调用 /api.php/web/decode/url 返回 { code, msg, data, errorCode }
 *   - isReady(): 是否已初始化
 *
 * 依赖：node:fs, ../config.js, ./http.js, ./logger.js, ./wasm_decode.js, ../upstream/resolver.js
 */
"use strict";

const fs = require("fs");
const { config } = require("../config.js");
const http = require("./http.js");
const { createLogger } = require("./logger.js");
const wasmGlue = require("./wasm_decode.js");
const resolver = require("../upstream/resolver.js");

const log = createLogger("wasm");

const DECODE_ENDPOINT = "/api.php/web/decode/url";
const SIGN_RETRY_STATUSES = new Set([456, 457, 458]);

let initialized = false;
let initPromise = null;
let serialTail = Promise.resolve();

/**
 * 将异步任务排入串行 Promise 队列，保证同一时间只有一个任务操作 WASM 全局状态。
 * @template T
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
function enqueue(task) {
  const next = serialTail.then(task, task);
  serialTail = next.catch(() => {});
  return next;
}

/**
 * 加载并初始化 WASM 模块，缺失文件时抛出致命错误。
 * @param {string} [customPath] 可选自定义 wasm 文件路径
 * @returns {Promise<void>}
 * @throws {Error} 文件不存在或实例化失败时抛错
 */
async function initWasm(customPath) {
  if (initialized) return;
  if (initPromise) return initPromise;

  const targetPath = customPath || config.WASM_PATH;
  if (!fs.existsSync(targetPath)) {
    throw new Error(`缺少必需的 WASM 解码文件: ${targetPath}（请确认 assets/web_app_wasm_bg.wasm 完整存在）`);
  }

  const stat = fs.statSync(targetPath);
  if (stat.size <= 0) {
    throw new Error(`WASM 解码文件为空: ${targetPath}`);
  }

  initPromise = (async () => {
    await wasmGlue.init(targetPath);
    initialized = true;
    log.info(`WASM 解码模块已加载常驻内存 (${stat.size} 字节)`);
  })();

  try {
    await initPromise;
  } catch (err) {
    initPromise = null;
    throw new Error(`WASM 初始化失败 (${targetPath}): ${err.message}`, { cause: err });
  }
}

/**
 * 构造 protobuf 解码请求所需的 HTTP 请求头。
 * @param {string} base
 * @param {{ xClient: string, webSign: string }} creds
 * @returns {Record<string, string>}
 */
function buildPbHeaders(base, creds) {
  return {
    "User-Agent": config.HEADERS["User-Agent"],
    Accept: "application/x-protobuf",
    "Content-Type": "application/x-protobuf",
    "X-Client": creds.xClient,
    "web-sign": creds.webSign,
    Referer: `${base}/`,
    Origin: base,
  };
}

/**
 * 执行一次完整的 decode 流程：createDecodeRequest -> POST -> parseDecodeResponse。
 * 注意：decode 结果绝不缓存。
 *
 * @param {string} url 线路密文（vod_play_url 中 $ 之后的部分）
 * @param {string} key 线路 key（如 BBA / PAN1 / mgtv）
 * @param {boolean} [allowRetry=true] 遇到 456/458 或网络异常时是否自动刷新凭据后重试一次
 * @returns {Promise<{ code: number, msg: string, data: string, errorCode: number }>}
 */
async function decodeUrl(url, key, allowRetry = true) {
  await initWasm();

  // 1. 串行调用 WASM 构造带签名的 protobuf 请求体
  const reqBytes = await enqueue(() => wasmGlue.createDecodeRequest(String(url), String(key)));

  // 2. 获取当前路线 A 目标并发送 protobuf POST
  const target = await resolver.getTarget();
  let resp;
  try {
    resp = await http.request(`${target.base}${DECODE_ENDPOINT}`, {
      method: "POST",
      headers: buildPbHeaders(target.base, target.creds),
      body: reqBytes,
      binary: true,
    });
  } catch (err) {
    if (allowRetry) {
      log.warn(`decode 请求异常 (${err.message})，刷新域名后重试一次`);
      await resolver.forceRefresh();
      return decodeUrl(url, key, false);
    }
    throw err;
  }

  // 3. 遇 456 / 457 / 458 凭据失效，自动重新提取凭据并重试一次
  if (SIGN_RETRY_STATUSES.has(resp.status)) {
    if (allowRetry) {
      log.warn(`decode 返回 HTTP ${resp.status}，刷新 web-sign 凭据后重试一次`);
      await resolver.forceRefresh();
      return decodeUrl(url, key, false);
    }
    throw http.createHttpError(
      resp.status,
      `${target.base}${DECODE_ENDPOINT}`,
      resp.buf.toString("utf8", 0, 160),
      resp.ms
    );
  }

  if (resp.status < 200 || resp.status >= 300) {
    throw http.createHttpError(
      resp.status,
      `${target.base}${DECODE_ENDPOINT}`,
      resp.buf.toString("utf8", 0, 200),
      resp.ms
    );
  }

  // 4. 串行调用 WASM 解析 protobuf 响应并立即释放原生内存
  const parsed = await enqueue(async () => {
    const resObj = await wasmGlue.parseDecodeResponse(new Uint8Array(resp.buf));
    try {
      return {
        code: resObj.code,
        msg: String(resObj.msg || ""),
        data: String(resObj.data || ""),
        errorCode: resObj.error_code,
      };
    } finally {
      resObj.free();
    }
  });

  log.debug("decode 完成", { key, code: parsed.code, msg: parsed.msg, ms: resp.ms });
  return parsed;
}

/**
 * 返回 WASM 是否已初始化完成。
 * @returns {boolean}
 */
function isReady() {
  return initialized;
}

module.exports = {
  initWasm,
  decodeUrl,
  isReady,
  DECODE_ENDPOINT,
};
