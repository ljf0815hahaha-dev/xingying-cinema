/**
 * 模块职责：路线 A（dduotv）API 客户端，完整实现 CODEX_SPEC.md §1 的全部端点。
 * 特性：
 *   - 遇 HTTP 456/458（凭据错误或缺失）或配置域名不可达时，自动触发 resolver.forceRefresh() 并重试一次
 *   - 严格实现 §1.5 的 parsePlay 与 normalizeDecodeStatus 算法
 *   - vod/get_detail 遵循 config.RATE_LIMIT.vodDetail 进行温和限速
 *   - 遇到上游新增未知字段不报错，仅在 debug 日志中记录
 *
 * 导出：
 *   - indexHome / searchSuggest / searchIndex / externalSearch
 *   - vodDetail / searchAggregate / rankingList / filterVod / feature / gbookSubmit
 *   - decodeUrl (代理到 wasm.js)
 *   - parsePlay / normalizeDecodeStatus / needDecode
 *   - ENDPOINTS / TYPE_ENUM
 *
 * 依赖：../config.js, ../infra/http.js, ../infra/logger.js, ../infra/wasm.js, ./resolver.js
 */
"use strict";

const { config } = require("../config.js");
const http = require("../infra/http.js");
const { createLogger } = require("../infra/logger.js");
const wasm = require("../infra/wasm.js");
const resolver = require("./resolver.js");

const log = createLogger("dduotv");

const ENDPOINTS = Object.freeze({
  indexHome: "/api.php/web/index/home",
  searchSuggest: "/api.php/web/search/suggest",
  searchIndex: "/api.php/web/search/index",
  externalSearch: "/api.php/web/external_search/search",
  vodDetail: "/api.php/web/vod/get_detail",
  searchAggregate: "/api.php/web/internal/search_aggregate",
  rankingList: "/api.php/web/ranking/list",
  filterVod: "/api.php/web/filter/vod",
  feature: "/api.php/web/feature",
  gbookSubmit: "/api.php/web/gbook/submit",
  decodeUrl: "/api.php/web/decode/url",
});

const SIGN_ERROR_STATUSES = new Set([456, 457, 458]);
const VIP_SOURCES = ["qq", "qiyi", "youku", "mgtv", "bilibili"];
const DEFAULT_SORT_WEIGHT = 9999;

const KNOWN_HOME_KEYS = new Set(["siteConfig", "adConfig", "categories", "hotSearch", "recommend"]);

const TYPE_ENUM = Object.freeze({
  "电影": {
    class: ["动作", "喜剧", "爱情", "科幻", "恐怖", "悬疑", "犯罪", "战争", "动画", "冒险", "历史", "灾难", "纪录", "剧情"],
    area: ["大陆", "香港", "台湾", "美国", "日本", "韩国", "泰国", "印度", "英国", "法国", "德国", "加拿大", "西班牙", "意大利", "澳大利亚"],
    year: ["2026", "2025", "2024", "2023", "2022", "2021", "2020", "2019", "2018", "2017", "2016", "2015-2011", "2010-2000", "90年代", "80年代", "更早"],
  },
  "剧集": {
    class: ["爱情", "古装", "武侠", "历史", "家庭", "喜剧", "悬疑", "犯罪", "战争", "奇幻", "科幻", "恐怖"],
    area: ["大陆", "香港", "台湾", "美国", "日本", "韩国", "泰国", "英国"],
    year: ["2026", "2025", "2024", "2023", "2022", "2021", "2020-2016", "2015-2011", "2010-2000", "更早"],
  },
  "综艺": {
    class: ["真人秀", "音乐", "脱口秀", "歌舞", "爱情"],
    area: ["大陆", "香港", "台湾", "美国", "日本", "韩国"],
    year: ["2026", "2025", "2024", "2023", "2022", "2021", "2020", "2019", "2018", "2017", "2016", "2015", "2014", "2013", "2012", "2011", "更早"],
  },
  "动漫": {
    class: ["冒险", "奇幻", "科幻", "武侠", "悬疑"],
    area: ["大陆", "日本", "欧美"],
    year: ["2026", "2025", "2024", "2023", "2022", "2021", "2020", "2019", "2018", "2017", "2016", "2015", "2014", "2013", "2012", "2011", "更早"],
  },
});

/* ---------------- 简单速率限制（保护 vod/get_detail） ---------------- */

let nextDetailSlotMs = 0;

/**
 * 对 vod/get_detail 进行温和节流，避免打慢上游服务端。
 * @returns {Promise<void>}
 */
async function throttleDetail() {
  const qps = config.RATE_LIMIT && config.RATE_LIMIT.vodDetail;
  if (!qps || qps <= 0) return;
  const minInterval = Math.ceil(1000 / qps);
  const now = Date.now();
  const waitMs = Math.max(0, nextDetailSlotMs - now);
  nextDetailSlotMs = Math.max(now, nextDetailSlotMs) + minInterval;
  if (waitMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

/* ---------------- 请求与错误处理 ---------------- */

/**
 * 拼装带查询参数的 URL。
 * @param {string} base 基址
 * @param {string} ep 端点路径
 * @param {Record<string, unknown>} [params] 查询参数
 * @returns {string}
 */
function buildUrl(base, ep, params) {
  const u = new URL(ep, base);
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === "") continue;
    u.searchParams.set(k, String(v));
  }
  return u.toString();
}

/**
 * 构造路线 A JSON 请求头。
 * @param {string} base
 * @param {{ xClient: string, webSign: string }} creds
 * @param {Record<string, string>} [extra]
 * @returns {Record<string, string>}
 */
function buildJsonHeaders(base, creds, extra) {
  return {
    ...config.HEADERS,
    Accept: "application/json",
    "X-Client": creds.xClient,
    "web-sign": creds.webSign,
    Referer: `${base}/`,
    Origin: base,
    ...(extra || {}),
  };
}

/**
 * 记录未知字段（debug 级别），确保上游新增字段不会导致报错。
 * @param {string} scope 接口名
 * @param {object} obj 响应对象
 * @param {Set<string>} knownKeys 已知字段集合
 */
function logUnknownKeys(scope, obj, knownKeys) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
  const unknown = Object.keys(obj).filter((k) => !knownKeys.has(k));
  if (unknown.length > 0) {
    log.debug(`上游 ${scope} 返回未定义字段，已忽略`, { unknown });
  }
}

/**
 * 通用路线 A JSON 请求：自动注入动态域名与凭据，遇 456/458 或网络失败自动刷新并重试一次。
 *
 * @param {string} ep 端点路径
 * @param {Record<string, unknown>} [params] 查询参数
 * @param {object} [opts] 附加选项（method, headers, body, timeoutMs）
 * @param {boolean} [allowRetry=true] 是否允许自动刷新后重试一次
 * @returns {Promise<any>} 原始 JSON 响应对象
 */
async function rawRequest(ep, params, opts = {}, allowRetry = true) {
  const target = await resolver.getTarget();
  const url = buildUrl(target.base, ep, params);

  let resp;
  try {
    resp = await http.request(url, {
      method: opts.method || "GET",
      headers: buildJsonHeaders(target.base, target.creds, opts.headers),
      body: opts.body,
      timeoutMs: opts.timeoutMs,
    });
  } catch (err) {
    if (allowRetry && (err.kind === http.ERROR_KIND.NETWORK || err.kind === http.ERROR_KIND.TIMEOUT)) {
      log.warn(`路线 A 请求失败 (${err.message})，触发域名自愈后重试一次`);
      await resolver.forceRefresh();
      return rawRequest(ep, params, opts, false);
    }
    throw err;
  }

  // 456 = INVALID_LOGIN_USER, 458 = LOGIN_USERNAME_EMPTY -> 自动刷新凭据并重试一次
  if (SIGN_ERROR_STATUSES.has(resp.status)) {
    if (allowRetry) {
      log.warn(`路线 A 返回 HTTP ${resp.status}，重新提取 web-sign 后重试一次`);
      await resolver.forceRefresh();
      return rawRequest(ep, params, opts, false);
    }
    throw http.createHttpError(resp.status, url, resp.body, resp.ms);
  }

  if (resp.status < 200 || resp.status >= 300) {
    throw http.createHttpError(resp.status, url, resp.body, resp.ms);
  }

  try {
    return JSON.parse(resp.body);
  } catch (err) {
    throw http.createBusinessError(`路线 A 响应非 JSON: ${resp.body.slice(0, 160)}`, {
      status: resp.status,
      url,
      cause: err,
    });
  }
}

/**
 * 校验业务响应包装 { code, msg, data }。
 * @param {any} res 响应体
 * @param {string} ep 端点名
 * @returns {any} data 字段
 * @throws {HttpClientError} code !== 200 时抛 BUSINESS 错误
 */
function unwrap(res, ep) {
  if (!res || res.code !== 200) {
    throw http.createBusinessError(
      (res && res.msg) || `路线 A 业务异常 (code=${res ? res.code : "unknown"})`,
      { code: res ? res.code : null, url: ep }
    );
  }
  return res.data;
}

/* ---------------- §1.5 解析与归一化算法 ---------------- */

/**
 * 判断线路 key 是否属于 VIP 官方解析源。
 * @param {string} key
 * @returns {boolean}
 */
function isVipSource(key) {
  const k = String(key || "").toLowerCase();
  return VIP_SOURCES.includes(k) || VIP_SOURCES.some((vip) => k.endsWith(`_${vip}`));
}

/**
 * 按 CODEX_SPEC.md §1.5 归一化 decode_status。
 *
 * @param {string|number|null|undefined} v 原始 decode_status 值
 * @param {string} [key=""] 线路 key（兜底识别 VIP 源）
 * @returns {"0"|"1"|"2"}
 */
function normalizeDecodeStatus(v, key = "") {
  if (typeof v === "number" && (v === 0 || v === 1 || v === 2)) {
    return String(v);
  }
  if (typeof v === "string") {
    const trimmed = v.trim();
    if (trimmed === "0" || trimmed === "1" || trimmed === "2") {
      return trimmed;
    }
  }
  return isVipSource(key) ? "1" : "0";
}

/**
 * 判断线路是否需要经过 WASM decode。
 * @param {"0"|"1"|"2"} decodeStatus
 * @returns {boolean}
 */
function needDecode(decodeStatus) {
  return decodeStatus === "1" || decodeStatus === "2";
}

/**
 * 严格按 CODEX_SPEC.md §1.5 解析 vod_play_from / vod_play_url：
 *   1. from 与 url 各自 split("$$$") -> trim -> filter(Boolean)
 *   2. 按 Math.min(froms.length, groups.length) zip 对齐
 *   3. vodplayer 非空时，from 必须存在于 vodplayer 中，否则跳过
 *   4. 每段按 "#" 拆集数，每集按 "$" 拆分为恰好 2 段且非空
 *   5. 按 vodplayer.sort 升序排列
 *
 * @param {string} playFrom vod_play_from 字符串
 * @param {string} playUrl vod_play_url 字符串
 * @param {Array<{ from: string, show?: string, sort?: string|number, decode_status?: string|number }>} [vodplayer=[]]
 * @returns {Array<{ source: string, sourceName: string, sort: number, decodeStatus: "0"|"1"|"2", episodes: Array<{ id: string, title: string, url: string, episode: number }> }>}
 */
function parsePlay(playFrom, playUrl, vodplayer = []) {
  const meta = new Map();
  if (Array.isArray(vodplayer)) {
    for (const p of vodplayer) {
      if (p && p.from) meta.set(p.from, p);
    }
  }

  const froms = String(playFrom || "")
    .split("$$$")
    .map((s) => s.trim())
    .filter(Boolean);
  const groups = String(playUrl || "")
    .split("$$$")
    .map((s) => s.trim())
    .filter(Boolean);

  const out = [];
  const count = Math.min(froms.length, groups.length);

  for (let i = 0; i < count; i++) {
    const key = froms[i];
    const group = groups[i];
    if (!key || !group) continue;
    if (meta.size > 0 && !meta.has(key)) continue;

    const episodes = group
      .split("#")
      .map((seg, idx) => {
        const parts = seg.split("$");
        if (parts.length !== 2) return null;
        const title = parts[0].trim();
        const url = parts[1].trim();
        if (!title || !url) return null;
        return {
          id: `e${idx + 1}`,
          title,
          url,
          episode: idx + 1,
        };
      })
      .filter(Boolean);

    if (episodes.length === 0) continue;

    const m = meta.get(key) || {};
    const parsedSort = m.sort !== undefined && m.sort !== null && m.sort !== ""
      ? Number.parseFloat(m.sort)
      : DEFAULT_SORT_WEIGHT;

    out.push({
      source: key,
      sourceName: m.show || key,
      sort: Number.isFinite(parsedSort) ? parsedSort : DEFAULT_SORT_WEIGHT,
      decodeStatus: normalizeDecodeStatus(m.decode_status, key),
      episodes,
    });
  }

  out.sort((a, b) => a.sort - b.sort);
  return out;
}

/* ---------------- §1 业务端点实现 ---------------- */

/**
 * 1.1 首页数据：siteConfig / adConfig / categories / hotSearch / recommend。
 * @returns {Promise<object>}
 */
async function indexHome() {
  const res = await rawRequest(ENDPOINTS.indexHome);
  const data = unwrap(res, ENDPOINTS.indexHome);
  logUnknownKeys("indexHome", data, KNOWN_HOME_KEYS);
  return data;
}

/**
 * 1.2 搜索联想。
 * @param {string} keyword 关键词
 * @param {number} [limit=20] 返回上限
 * @returns {Promise<Array<object>>}
 */
async function searchSuggest(keyword, limit = 20) {
  const res = await rawRequest(ENDPOINTS.searchSuggest, {
    keyword: String(keyword || "").trim(),
    limit,
  });
  const data = unwrap(res, ENDPOINTS.searchSuggest);
  return Array.isArray(data) ? data : [];
}

/**
 * 1.3 站内搜索（不含播放地址）。
 * @param {string} wd 关键词
 * @param {number} [page=1] 页码
 * @param {number} [limit=15] 每页条数
 * @returns {Promise<Array<object>>}
 */
async function searchIndex(wd, page = 1, limit = 15) {
  const res = await rawRequest(ENDPOINTS.searchIndex, {
    wd: String(wd || "").trim(),
    page,
    limit,
  });
  const data = unwrap(res, ENDPOINTS.searchIndex);
  return Array.isArray(data) ? data : [];
}

/**
 * 1.4 站外搜索（聚合站条目）。
 * @param {string} keyword 关键词
 * @returns {Promise<Array<object>>}
 */
async function externalSearch(keyword) {
  const res = await rawRequest(ENDPOINTS.externalSearch, {
    keyword: String(keyword || "").trim(),
  });
  return res && res.code === 200 && Array.isArray(res.data) ? res.data : [];
}

/**
 * 1.5 影片详情（含解析后的多条线路）。
 * @param {number|string} vodId 影片 ID
 * @returns {Promise<{ vod: object, sources: Array<object>, vodplayer: Array<object> }|null>}
 */
async function vodDetail(vodId) {
  await throttleDetail();
  const res = await rawRequest(ENDPOINTS.vodDetail, { vod_id: vodId });
  if (!res || res.code === 404 || !Array.isArray(res.data) || res.data.length === 0) {
    return null;
  }
  if (res.code !== 200) {
    throw http.createBusinessError(res.msg || `vodDetail 异常 code=${res.code}`, {
      code: res.code,
      url: ENDPOINTS.vodDetail,
    });
  }
  const vod = res.data[0];
  const vodplayer = Array.isArray(res.vodplayer) ? res.vodplayer : [];
  return {
    vod,
    vodplayer,
    sources: parsePlay(vod.vod_play_from, vod.vod_play_url, vodplayer),
  };
}

/**
 * 1.6 多站聚合搜索线路（按 vodId 或元数据查询）。
 * @param {{ vodId?: number|string, name?: string, year?: string, type?: string, doubanId?: string|number }} opts
 * @returns {Promise<Array<object>>}
 */
async function searchAggregate(opts = {}) {
  const params = {};
  if (opts.vodId !== undefined && opts.vodId !== null && opts.vodId !== "") {
    params.vod_id = String(opts.vodId);
  } else {
    if (opts.name) params.name = opts.name;
    if (opts.year) params.year = opts.year;
    if (opts.type) params.type = opts.type;
    if (opts.doubanId !== undefined && opts.doubanId !== null && opts.doubanId !== "") {
      params.douban_id = String(opts.doubanId);
    }
  }
  if (Object.keys(params).length === 0) return [];
  const res = await rawRequest(ENDPOINTS.searchAggregate, params);
  return res && res.code === 200 && Array.isArray(res.data) ? res.data : [];
}

/**
 * 1.7 排行榜。
 * @returns {Promise<Array<object>>}
 */
async function rankingList() {
  const res = await rawRequest(ENDPOINTS.rankingList);
  const data = unwrap(res, ENDPOINTS.rankingList);
  return data && Array.isArray(data.rankings) ? data.rankings : [];
}

/**
 * 1.8 分类库筛选（注意响应中 vod_area / vod_class 为数组）。
 * @param {{ typeName?: string, typeId?: string|number, page?: number, sort?: string, class?: string, area?: string, year?: string }} [opts]
 * @returns {Promise<Array<object>>}
 */
async function filterVod(opts = {}) {
  const res = await rawRequest(ENDPOINTS.filterVod, {
    type_name: opts.typeName,
    type_id: opts.typeId !== undefined && opts.typeId !== null ? String(opts.typeId) : undefined,
    page: opts.page ?? 1,
    sort: opts.sort ?? "hits",
    class: opts.class,
    area: opts.area,
    year: opts.year,
  });
  const data = unwrap(res, ENDPOINTS.filterVod);
  return Array.isArray(data) ? data : [];
}

/**
 * 1.9 首页推广位 HTML 片段。
 * @returns {Promise<{ content: string }>}
 */
async function feature() {
  const res = await rawRequest(ENDPOINTS.feature);
  return unwrap(res, ENDPOINTS.feature);
}

/**
 * 意见反馈提交（JSON POST）。
 * @param {object} payload 反馈内容
 * @returns {Promise<any>}
 */
async function gbookSubmit(payload) {
  return rawRequest(ENDPOINTS.gbookSubmit, undefined, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload || {}),
  });
}

/**
 * 1.10 播放地址解码（直接代理到 wasm.js，绝不缓存）。
 * @param {string} url 密文地址
 * @param {string} key 线路 key
 * @returns {Promise<{ code: number, msg: string, data: string, errorCode: number }>}
 */
async function decodeUrl(url, key) {
  return wasm.decodeUrl(url, key);
}

module.exports = {
  ENDPOINTS,
  TYPE_ENUM,
  indexHome,
  searchSuggest,
  searchIndex,
  externalSearch,
  vodDetail,
  searchAggregate,
  rankingList,
  filterVod,
  feature,
  gbookSubmit,
  decodeUrl,
  parsePlay,
  normalizeDecodeStatus,
  needDecode,
};
