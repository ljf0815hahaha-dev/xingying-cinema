/**
 * 模块职责：路线 B（MacCMS v10 采集站）客户端，实现 CODEX_SPEC.md §2。
 * 特性：
 *   - 源列表来自 config.UPSTREAM_B（量子 / 暴风 / 非凡）
 *   - 支持源级 Referer（暴风/非凡必需）
 *   - 结果缓存 10 分钟（config.TTL.maccms，接入两级缓存）
 *   - 网络错误自动重试最多 2 次
 *   - 响应非 JSON 或非 MacCMS 结构时抛出明确 BUSINESS 错误
 *
 * 导出：
 *   - getSources() / findSource(nameOrHost)
 *   - list(source, { pg, t })
 *   - search(source, wd, { pg })
 *   - byIds(source, ids)
 *   - classes(source)
 *   - health(source)
 *   - parsePlay(vod) / parseDown(vod)
 *   - crawl(source, startPage, endPage, opts)
 *
 * 依赖：../config.js, ../infra/http.js, ../infra/cache.js, ../infra/logger.js
 */
"use strict";

const { config } = require("../config.js");
const http = require("../infra/http.js");
const { defaultCache } = require("../infra/cache.js");
const { createLogger } = require("../infra/logger.js");

const log = createLogger("maccms");

const API_PATH = "/api.php/provide/vod/";
const CACHE_PREFIX = "maccms:";

/**
 * 获取当前配置的所有 MacCMS 源列表。
 * @returns {Array<{ name: string, host: string, ref?: string|null }>}
 */
function getSources() {
  return config.UPSTREAM_B || [];
}

/**
 * 按名称、host 或索引查找 MacCMS 源。
 * @param {string|object} sourceOrName
 * @returns {{ name: string, host: string, ref?: string|null }}
 * @throws {Error} 找不到匹配源时抛错
 */
function resolveSource(sourceOrName) {
  const sources = getSources();
  if (!sourceOrName) {
    if (sources.length === 0) throw new Error("未配置任何 MacCMS 上游源");
    return sources[0];
  }
  if (typeof sourceOrName === "object" && sourceOrName.host) {
    return sourceOrName;
  }
  const key = String(sourceOrName).trim().toLowerCase();
  const matched = sources.find(
    (s) => s.name.toLowerCase() === key || s.host.toLowerCase() === key || s.host.toLowerCase().includes(key)
  );
  if (!matched) {
    const names = sources.map((s) => `${s.name}(${s.host})`).join(", ");
    throw new Error(`未知 MacCMS 源: ${sourceOrName}，可选: ${names}`);
  }
  return matched;
}

/**
 * 构造确定性的缓存键。
 * @param {string} host
 * @param {Record<string, unknown>} params
 * @returns {string}
 */
function buildCacheKey(host, params) {
  const sorted = Object.entries(params || {})
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  return `${CACHE_PREFIX}${host}|${sorted}`;
}

/**
 * 向指定 MacCMS 源发起标准接口查询。
 * @param {{ name: string, host: string, ref?: string|null }} source
 * @param {Record<string, unknown>} params
 * @param {{ timeoutMs?: number, noCache?: boolean }} [opts]
 * @returns {Promise<object>}
 * @throws {HttpClientError} HTTP 错误、非 JSON 或非 MacCMS 响应时抛错
 */
async function query(source, params = {}, opts = {}) {
  const src = resolveSource(source);
  const cacheKey = buildCacheKey(src.host, params);

  if (!opts.noCache) {
    const hit = defaultCache.get(cacheKey);
    if (hit !== undefined) return hit;
  }

  const u = new URL(API_PATH, `https://${src.host}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") {
      u.searchParams.set(k, String(v));
    }
  }

  const headers = {
    Accept: "application/json",
    ...(src.ref ? { Referer: src.ref } : {}),
  };

  const res = await http.request(u.toString(), {
    headers,
    timeoutMs: opts.timeoutMs || config.MACCMS.timeoutMs,
    retries: opts.retries !== undefined ? opts.retries : config.MACCMS.maxRetries,
  });

  if (res.status < 200 || res.status >= 300) {
    throw http.createHttpError(res.status, u.toString(), res.body, res.ms);
  }

  let json;
  try {
    json = JSON.parse(res.body);
  } catch (err) {
    throw http.createBusinessError(
      `MacCMS 源 ${src.name} 返回非 JSON 响应 (HTTP ${res.status}): ${res.body.slice(0, 120)}`,
      { status: res.status, url: u.toString(), cause: err }
    );
  }

  if (!json || (json.list === undefined && json.class === undefined)) {
    throw http.createBusinessError(
      `MacCMS 源 ${src.name} 返回结构异常（缺少 list/class 字段）`,
      { status: res.status, url: u.toString(), body: res.body.slice(0, 120) }
    );
  }

  if (!opts.noCache) {
    defaultCache.set(cacheKey, json, config.TTL.maccms);
  }
  return json;
}

/**
 * 获取分页列表（含播放地址）。
 * @param {object|string} source
 * @param {{ pg?: number, t?: number|string }} [opts]
 * @returns {Promise<{ page: number, pagecount: number, limit: number, total: number, items: Array<object> }>}
 */
async function list(source, { pg = 1, t } = {}) {
  const j = await query(source, { ac: "detail", pg, t });
  return {
    page: Number(j.page) || pg,
    pagecount: Number(j.pagecount) || 0,
    limit: Number(j.limit) || 20,
    total: Number(j.total) || 0,
    items: Array.isArray(j.list) ? j.list : [],
  };
}

/**
 * 关键词搜索（含播放地址）。
 * @param {object|string} source
 * @param {string} wd 关键词
 * @param {{ pg?: number, timeoutMs?: number, retries?: number }} [opts]
 * @returns {Promise<{ page: number, pagecount: number, total: number, items: Array<object> }>}
 */
async function search(source, wd, { pg = 1, timeoutMs, retries } = {}) {
  const j = await query(source, { ac: "detail", wd: String(wd || "").trim(), pg }, { timeoutMs, retries });
  return {
    page: Number(j.page) || pg,
    pagecount: Number(j.pagecount) || 0,
    total: Number(j.total) || 0,
    items: Array.isArray(j.list) ? j.list : [],
  };
}

/**
 * 按 ID（或 ID 数组）查询详情。
 * @param {object|string} source
 * @param {number|string|Array<number|string>} ids
 * @returns {Promise<Array<object>>}
 */
async function byIds(source, ids) {
  const idStr = [].concat(ids).map((x) => String(x).trim()).filter(Boolean).join(",");
  if (!idStr) return [];
  const j = await query(source, { ac: "detail", ids: idStr });
  return Array.isArray(j.list) ? j.list : [];
}

/**
 * 获取分类清单。
 * @param {object|string} source
 * @returns {Promise<Array<{ type_id: number, type_pid: number, type_name: string }>>}
 */
async function classes(source) {
  const j = await query(source, { ac: "list" });
  return Array.isArray(j.class) ? j.class : [];
}

/**
 * 源健康检查（跳过缓存，直连探测）。
 * @param {object|string} source
 * @returns {Promise<{ name: string, host: string, ref: string|null, ok: boolean, ms: number, total?: number, pages?: number, classes?: number, error?: string }>}
 */
async function health(source) {
  const src = resolveSource(source);
  const startMs = Date.now();
  try {
    const j = await query(src, { ac: "list" }, {
      noCache: true,
      timeoutMs: config.MACCMS.healthTimeoutMs,
      retries: 0,
    });
    return {
      name: src.name,
      host: src.host,
      ref: src.ref || null,
      ok: true,
      ms: Date.now() - startMs,
      total: Number(j.total) || 0,
      pages: Number(j.pagecount) || 0,
      classes: Array.isArray(j.class) ? j.class.length : 0,
    };
  } catch (err) {
    return {
      name: src.name,
      host: src.host,
      ref: src.ref || null,
      ok: false,
      ms: Date.now() - startMs,
      total: 0,
      error: err.message,
    };
  }
}

/**
 * 解析 MacCMS 分段集数（共用逻辑）。
 * @param {string} rawFrom
 * @param {string} rawUrl
 * @returns {Array<{ from: string, episodes: Array<{ title: string, url: string, episode: number }> }>}
 */
function parseSegments(rawFrom, rawUrl) {
  const froms = String(rawFrom || "")
    .split("$$$")
    .map((s) => s.trim())
    .filter(Boolean);
  const groups = String(rawUrl || "")
    .split("$$$")
    .map((s) => s.trim())
    .filter(Boolean);

  const count = Math.min(froms.length, groups.length);
  const out = [];
  for (let i = 0; i < count; i++) {
    const from = froms[i];
    const group = groups[i];
    if (!from || !group) continue;
    const episodes = group
      .split("#")
      .map((seg, idx) => {
        const parts = seg.split("$");
        if (parts.length !== 2) return null;
        const title = parts[0].trim();
        const url = parts[1].trim();
        if (!title || !url) return null;
        return { title, url, episode: idx + 1 };
      })
      .filter(Boolean);
    if (episodes.length > 0) {
      out.push({ from, episodes });
    }
  }
  return out;
}

/**
 * 解析 MacCMS vod_play_from / vod_play_url。
 * @param {object} vod
 * @returns {Array<{ from: string, episodes: Array<{ title: string, url: string, episode: number }> }>}
 */
function parsePlay(vod) {
  if (!vod) return [];
  return parseSegments(vod.vod_play_from, vod.vod_play_url);
}

/**
 * 解析 MacCMS vod_down_from / vod_down_url（注意：实测大量 404，仅作结构解析不作播放依赖）。
 * @param {object} vod
 * @returns {Array<{ from: string, episodes: Array<{ title: string, url: string, episode: number }> }>}
 */
function parseDown(vod) {
  if (!vod) return [];
  return parseSegments(vod.vod_down_from, vod.vod_down_url);
}

/**
 * 按页区间抓取 MacCMS 片库（用于 CLI crawl 命令）。
 * @param {object|string} source
 * @param {number} startPage 起始页（>=1）
 * @param {number} endPage 结束页（>=startPage）
 * @param {{ delayMs?: number }} [opts]
 * @returns {Promise<{ source: string, host: string, startPage: number, endPage: number, pagesFetched: number, totalItems: number, errors: Array<object>, items: Array<object> }>}
 */
async function crawl(source, startPage = 1, endPage = 1, opts = {}) {
  const src = resolveSource(source);
  const start = Math.max(1, Number(startPage) || 1);
  const end = Math.max(start, Number(endPage) || start);
  const delayMs = opts.delayMs ?? config.MACCMS.crawlDelayMs;

  const collected = [];
  const errors = [];
  let pagesFetched = 0;

  for (let pg = start; pg <= end; pg++) {
    try {
      const pageRes = await list(src, { pg });
      pagesFetched++;
      collected.push(...pageRes.items);
      if (pageRes.pagecount && pg >= pageRes.pagecount) break;
    } catch (err) {
      log.warn(`抓取 ${src.name} 第 ${pg} 页失败: ${err.message}`);
      errors.push({ page: pg, error: err.message });
    }
    if (pg < end && delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  return {
    source: src.name,
    host: src.host,
    startPage: start,
    endPage: end,
    pagesFetched,
    totalItems: collected.length,
    errors,
    items: collected,
  };
}

module.exports = {
  getSources,
  resolveSource,
  query,
  list,
  search,
  byIds,
  classes,
  health,
  parsePlay,
  parseDown,
  crawl,
};
