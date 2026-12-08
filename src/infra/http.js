/**
 * 模块职责：统一 HTTP 客户端，封装 Node 内置全局 fetch。
 * 特性：
 *   - 统一超时控制（默认 15s，可覆盖，杜绝无超时请求）
 *   - 统一 User-Agent
 *   - 仅针对网络错误自动重试（最多 2 次，指数退避 500ms / 1500ms）
 *   - 可开关的请求/响应耗时日志
 *   - 明确区分四类错误：NETWORK / TIMEOUT / HTTP / BUSINESS
 *
 * 导出：
 *   - request(url, opts): 发起 HTTP 请求，返回 { status, headers, body, buf, ms, url }
 *   - requestJson(url, opts): 发起请求并解析 JSON
 *   - HttpClientError: 统一错误类
 *   - ERROR_KIND: 错误分类常量
 *   - createHttpError / createBusinessError: 错误构造辅助函数
 *
 * 依赖：../config.js, ./logger.js
 */
"use strict";

const { config } = require("../config.js");
const { createLogger } = require("./logger.js");

const log = createLogger("http");

const ERROR_KIND = Object.freeze({
  NETWORK: "NETWORK",
  TIMEOUT: "TIMEOUT",
  HTTP: "HTTP",
  BUSINESS: "BUSINESS",
});

const BODY_PREVIEW_LIMIT = 200;

/**
 * 统一 HTTP / 业务错误类，携带明确的错误分类 kind。
 */
class HttpClientError extends Error {
  /**
   * @param {string} kind 错误类别（ERROR_KIND）
   * @param {string} message 错误描述
   * @param {object} [details] 上下文信息
   */
  constructor(kind, message, details = {}) {
    super(message, details.cause ? { cause: details.cause } : undefined);
    this.name = "HttpClientError";
    this.kind = kind;
    this.status = details.status ?? null;
    this.code = details.code ?? null;
    this.url = details.url ?? "";
    this.body = details.body ?? "";
    this.ms = details.ms ?? 0;
  }
}

/**
 * 构造 HTTP 状态错误（4xx/5xx）。
 * @param {number} status HTTP 状态码
 * @param {string} url 请求地址
 * @param {string} [body=""] 响应正文片段
 * @param {number} [ms=0] 耗时
 * @returns {HttpClientError}
 */
function createHttpError(status, url, body = "", ms = 0) {
  const preview = String(body || "").slice(0, BODY_PREVIEW_LIMIT);
  return new HttpClientError(
    ERROR_KIND.HTTP,
    `HTTP ${status}: ${preview || "请求失败"}`,
    { status, url, body: preview, ms }
  );
}

/**
 * 构造业务错误（HTTP 200 但业务 code 非预期）。
 * @param {string} message 错误消息
 * @param {{ code?: number|string, url?: string, body?: string, status?: number }} [details]
 * @returns {HttpClientError}
 */
function createBusinessError(message, details = {}) {
  return new HttpClientError(ERROR_KIND.BUSINESS, message, details);
}

/**
 * 等待指定毫秒数。
 * @param {number} ms 毫秒
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 判断 fetch 抛出的异常是否属于超时。
 * @param {Error} err 异常对象
 * @returns {boolean}
 */
function isTimeoutError(err) {
  if (!err) return false;
  if (err.name === "TimeoutError" || err.name === "AbortError") return true;
  if (
    err.code === "ABORT_ERR" ||
    err.code === "UND_ERR_CONNECT_TIMEOUT" ||
    err.code === "UND_ERR_HEADERS_TIMEOUT" ||
    err.code === "UND_ERR_BODY_TIMEOUT"
  ) {
    return true;
  }
  if (err.cause && isTimeoutError(err.cause)) return true;
  return false;
}

/**
 * 将 Headers 对象转换为普通小写键对象。
 * @param {Headers} headersObj Fetch Headers 实例
 * @returns {Record<string, string>}
 */
function normalizeHeaders(headersObj) {
  const out = {};
  if (!headersObj || typeof headersObj.forEach !== "function") return out;
  headersObj.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

/**
 * 发起统一 HTTP 请求。
 *
 * @param {string|URL} url 请求 URL
 * @param {object} [opts] 请求选项
 * @param {string} [opts.method="GET"] HTTP 方法
 * @param {Record<string, string>} [opts.headers] 附加请求头
 * @param {string|Buffer|Uint8Array|null} [opts.body] 请求体
 * @param {number} [opts.timeoutMs] 超时毫秒数（默认读取 config.HTTP.timeoutMs）
 * @param {number} [opts.retries] 网络错误最大重试次数（默认读取 config.HTTP.maxRetries）
 * @param {number[]} [opts.retryDelaysMs] 指数退避延迟数组（默认 [500, 1500]）
 * @param {"follow"|"manual"|"error"} [opts.redirect="follow"] 重定向策略
 * @param {boolean} [opts.throwOnHttpError=false] 非 2xx 是否直接抛 HttpClientError(HTTP)
 * @param {boolean} [opts.binary=false] 为 true 时跳过 UTF-8 解码，body 为空串以减少大二进制开销
 * @param {boolean} [opts.logRequest] 是否记录请求/响应日志（默认读取 config.HTTP.logRequests）
 * @returns {Promise<{ status: number, headers: Record<string, string>, body: string, buf: Buffer, ms: number, url: string }>}
 * @throws {HttpClientError} 超时（TIMEOUT）、网络失败（NETWORK）或启用 throwOnHttpError 时的 HTTP 错误
 */
async function request(url, opts = {}) {
  const targetUrl = String(url);
  const method = (opts.method || "GET").toUpperCase();
  const timeoutMs =
    typeof opts.timeoutMs === "number" && opts.timeoutMs > 0
      ? opts.timeoutMs
      : config.HTTP.timeoutMs;
  const maxRetries =
    typeof opts.retries === "number" && opts.retries >= 0
      ? opts.retries
      : config.HTTP.maxRetries;
  const retryDelays = Array.isArray(opts.retryDelaysMs)
    ? opts.retryDelaysMs
    : config.HTTP.retryDelaysMs;
  const shouldLog = opts.logRequest !== undefined ? opts.logRequest : config.HTTP.logRequests;

  const headers = {
    "User-Agent": config.HEADERS["User-Agent"],
    ...(opts.headers || {}),
  };

  let lastError = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const startMs = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`请求超时 (${timeoutMs}ms)`)), timeoutMs);

    try {
      const fetchInit = {
        method,
        headers,
        redirect: opts.redirect || "follow",
        signal: controller.signal,
      };
      if (opts.body !== undefined && opts.body !== null) {
        fetchInit.body = opts.body;
      }

      const resp = await fetch(targetUrl, fetchInit);
      const arrayBuf = await resp.arrayBuffer();
      const buf = Buffer.from(arrayBuf);
      const body = opts.binary ? "" : buf.toString("utf8");
      const ms = Date.now() - startMs;
      const respHeaders = normalizeHeaders(resp.headers);

      if (shouldLog) {
        log.debug(`${method} ${targetUrl} -> ${resp.status} (${ms}ms, ${buf.length}B)`);
      }

      if (opts.throwOnHttpError && !resp.ok) {
        throw createHttpError(resp.status, resp.url || targetUrl, body, ms);
      }

      return {
        status: resp.status,
        headers: respHeaders,
        body,
        buf,
        ms,
        url: resp.url || targetUrl,
      };
    } catch (err) {
      const ms = Date.now() - startMs;

      // 已经分类的 HttpClientError 直接上抛（如 HTTP 错误）
      if (err instanceof HttpClientError) {
        throw err;
      }

      // 超时不重试，明确归类为 TIMEOUT
      if (isTimeoutError(err) || controller.signal.aborted) {
        const timeoutErr = new HttpClientError(
          ERROR_KIND.TIMEOUT,
          `请求超时 (${timeoutMs}ms): ${targetUrl}`,
          { url: targetUrl, code: "ETIMEDOUT", ms, cause: err }
        );
        if (shouldLog) {
          log.warn(`${method} ${targetUrl} -> TIMEOUT (${ms}ms)`);
        }
        throw timeoutErr;
      }

      // 其余归类为网络错误，按配置进行指数退避重试
      const netCode = (err && err.cause && err.cause.code) || (err && err.code) || "NETWORK_ERROR";
      lastError = new HttpClientError(
        ERROR_KIND.NETWORK,
        `网络错误 (${netCode}): ${err.message}`,
        { url: targetUrl, code: netCode, ms, cause: err }
      );

      if (attempt < maxRetries) {
        const delayMs = retryDelays[attempt] ?? retryDelays[retryDelays.length - 1] ?? 500;
        log.warn(`${method} ${targetUrl} 网络失败 (${netCode})，${delayMs}ms 后第 ${attempt + 1} 次重试`);
        await sleep(delayMs);
        continue;
      }

      if (shouldLog) {
        log.warn(`${method} ${targetUrl} -> NETWORK_ERROR (${netCode}, ${ms}ms)`);
      }
      throw lastError;
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError;
}

/**
 * 发起 HTTP 请求并解析 JSON 响应体。
 * @param {string|URL} url 请求 URL
 * @param {object} [opts] 同 request()
 * @returns {Promise<{ status: number, headers: Record<string, string>, json: any, body: string, buf: Buffer, ms: number, url: string }>}
 * @throws {HttpClientError} 响应非合法 JSON 时抛出 BUSINESS 错误
 */
async function requestJson(url, opts = {}) {
  const res = await request(url, opts);
  try {
    const json = JSON.parse(res.body);
    return { ...res, json };
  } catch (err) {
    throw createBusinessError(
      `响应非合法 JSON (HTTP ${res.status}): ${res.body.slice(0, BODY_PREVIEW_LIMIT)}`,
      { status: res.status, url: res.url, body: res.body.slice(0, BODY_PREVIEW_LIMIT), cause: err }
    );
  }
}

module.exports = {
  request,
  requestJson,
  HttpClientError,
  ERROR_KIND,
  createHttpError,
  createBusinessError,
};
