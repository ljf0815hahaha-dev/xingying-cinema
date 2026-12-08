/**
 * 模块职责：统一门面层（按 CODEX_SPEC.md §6），整合路线 A、路线 B、可播性验证与源质量记忆。
 * 核心策略：
 *   - home / detail / search 接入两级缓存（严格按实测 TTL）
 *   - decode 结果绝不缓存（auth_key 分钟级过期）
 *   - playback 两轮兜底：第 1 轮详情线路按 scores.rank 逐条尝试 -> 第 2 轮 aggregate 站外池
 *   - 直连线路（decodeStatus === "0"）必须先经 verifyDirect 验证前 1KB 才可下发
 *   - search 并行打 4 个源（3 MacCMS + 1 dduotv），单源失败不影响整体，按片名去重合并且 dduotv 元数据优先
 *
 * 导出：
 *   - home()
 *   - search(wd, opts)
 *   - detail(id)
 *   - playback(id, opts)
 *   - health()
 *   - diagnose(id, opts)
 *   - warmup(vodIds)
 *
 * 依赖：../config.js, ../infra/cache.js, ../infra/http.js, ../infra/logger.js,
 *       ../upstream/dduotv.js, ../upstream/maccms.js, ../upstream/resolver.js,
 *       ./playable.js, ./scores.js
 */
"use strict";

const { config } = require("../config.js");
const { defaultCache } = require("../infra/cache.js");
const http = require("../infra/http.js");
const { createLogger } = require("../infra/logger.js");
const dduotv = require("../upstream/dduotv.js");
const maccms = require("../upstream/maccms.js");
const resolver = require("../upstream/resolver.js");
const playable = require("./playable.js");
const scores = require("./scores.js");
const { MEDIA, detectMediaType, verifyHls, playerHint } = require("./media.js");

const log = createLogger("unified");

const DEFAULT_SEARCH_LIMIT = 40;
const DDUOTV_SEARCH_PAGE_SIZE = 15;
const SHARE_PAGE_TIMEOUT_MS = 12000;

/** MacCMS 搜索源短熔断表：host -> 冷却截止时间戳 */
const macSearchCooldown = new Map();

/** 规范化片名用于双源自动补全匹配（兼容中文数字“第四季”与“第4季”） */
function normalizeMatchTitle(name) {
  const cnMap = { "一": "1", "二": "2", "三": "3", "四": "4", "五": "5", "六": "6", "七": "7", "八": "8", "九": "9", "十": "10" };
  return String(name || "")
    .toLowerCase()
    .replace(/[一二三四五六七八九十]/g, (ch) => cnMap[ch] || ch)
    .replace(/[\s\-_·:：,，.。!！?？()（）【】\[\]《》'"]/g, "")
    .trim();
}

/** 仅保留配置允许的多多线路（默认仅保留 BBA / BB蓝光） */
function filterAllowedDduoSources(sources) {
  const allowed = Array.isArray(config.ALLOWED_DDUO_SOURCES) ? config.ALLOWED_DDUO_SOURCES : null;
  if (!allowed || !allowed.length) return sources;
  const set = new Set(allowed.map((s) => String(s).toLowerCase()));
  return (sources || []).filter((s) => set.has(String(s.source || "").toLowerCase()));
}

/** 仅保留红牛的 m3u8 直连线路（剔除网页短链），并重命名为「红牛高清」 */
function pickHongniuM3u8Sources(vod, srcInfo) {
  const groups = maccms.parsePlay(vod);
  const m3u8Groups = groups.filter((g) => /m3u8/i.test(g.from) || (g.episodes[0] && /\.m3u8/i.test(g.episodes[0].url)));
  const chosen = m3u8Groups.length ? m3u8Groups : groups.slice(0, 1);
  return chosen.map((g, idx) => ({
    source: g.from || "hnm3u8",
    sourceName: `${srcInfo.name}高清`,
    sort: 10 + idx,
    decodeStatus: "0",
    referer: srcInfo.ref || null,
    episodes: g.episodes,
  }));
}

/** 根据片名从红牛资源站自动查找同名影片的线路（用于双源自动补全） */
async function findHongniuMatch(vodName) {
  if (!config.ENABLE_MACCMS || !vodName) return [];
  const targetNorm = normalizeMatchTitle(vodName);
  if (!targetNorm) return [];
  const shortQuery = String(vodName).replace(/第[0-9一二三四五六七八九十]+[季部].*$/, "").trim() || vodName;
  for (const src of maccms.getSources()) {
    try {
      let res = await maccms.search(src, vodName, { pg: 1, timeoutMs: 2500, retries: 0 });
      if ((!res.items || !res.items.length) && shortQuery !== vodName) {
        res = await maccms.search(src, shortQuery, { pg: 1, timeoutMs: 2500, retries: 0 });
      }
      const items = res.items || [];
      const hit =
        items.find((it) => normalizeMatchTitle(it.vod_name) === targetNorm) ||
        items.find((it) => normalizeMatchTitle(it.vod_name).includes(targetNorm)) ||
        items.find((it) => targetNorm.includes(normalizeMatchTitle(it.vod_name)));
      if (hit) {
        return pickHongniuM3u8Sources(hit, src);
      }
    } catch (err) {
      log.debug(`红牛自动补全失败 (${vodName}): ${err.message}`);
    }
  }
  return [];
}

/** 根据片名从多多影视自动查找同名影片的 BB蓝光 线路（用于双源自动补全） */
async function findDduoBbaMatch(vodName) {
  if (!vodName) return [];
  const targetNorm = normalizeMatchTitle(vodName);
  if (!targetNorm) return [];
  const shortQuery = String(vodName).replace(/第[0-9一二三四五六七八九十]+[季部].*$/, "").trim() || vodName;
  try {
    let list = await dduotv.searchIndex(vodName, 1, 8);
    if ((!list || !list.length) && shortQuery !== vodName) {
      list = await dduotv.searchIndex(shortQuery, 1, 8);
    }
    const hit =
      (list || []).find((it) => normalizeMatchTitle(it.vod_name) === targetNorm) ||
      (list || []).find((it) => normalizeMatchTitle(it.vod_name).includes(targetNorm));
    if (!hit) return [];
    const det = await dduotv.vodDetail(hit.vod_id);
    if (!det) return [];
    return filterAllowedDduoSources(det.sources);
  } catch (err) {
    log.debug(`多多 BB蓝光自动补全失败 (${vodName}): ${err.message}`);
    return [];
  }
}

/* ---------------- 归一化与合并工具 ---------------- */

/**
 * 归一化 MacCMS 搜索条目。
 * @param {object} v
 * @param {string} sourceName
 * @returns {object}
 */
function normalizeMacItem(v, sourceName) {
  return {
    id: `mac:${v.vod_id}`,
    name: v.vod_name || "",
    pic: v.vod_pic || "",
    year: String(v.vod_year || ""),
    area: String(v.vod_area || ""),
    remarks: v.vod_remarks || "",
    type: v.type_name || "",
    src: "maccms",
    sourceName,
    raw: { vod_id: v.vod_id, from: v.vod_play_from || "" },
  };
}

/**
 * 归一化 dduotv 搜索条目。
 * @param {object} v
 * @returns {object}
 */
function normalizeDduoItem(v) {
  return {
    id: `dd:${v.vod_id}`,
    name: v.vod_name || "",
    pic: v.vod_pic || "",
    year: String(v.vod_year || ""),
    area: String(v.vod_area || ""),
    remarks: v.vod_remarks || "",
    type: v.type_name || "",
    src: "dduotv",
    sourceName: "dduotv",
    raw: { vod_id: v.vod_id },
  };
}

/**
 * 按片名去重合并多源搜索结果，优先保留 dduotv 元数据（更完整）。
 * @param {Array<{ route: string, source: string, items: Array<object> }>} routeResults
 * @returns {Array<object>}
 */
function mergeByName(routeResults) {
  const map = new Map();
  for (const group of routeResults) {
    for (const item of group.items) {
      const key = String(item.name || "").trim();
      if (!key) continue;
      const existing = map.get(key);
      if (!existing) {
        map.set(key, { ...item, alsoFrom: [] });
        continue;
      }

      if (item.src === "dduotv" && existing.src !== "dduotv") {
        const also = [...existing.alsoFrom, existing.src];
        map.set(key, { ...item, alsoFrom: also });
      } else {
        existing.alsoFrom.push(item.src);
      }
    }
  }
  return [...map.values()].map(({ sourceName: _ignore, ...clean }) => clean);
}

/* ---------------- 1. 首页 ---------------- */

const MAC_CATEGORY_MAP = [
  { id: 1, name: "电影", en: "movie", macTypeId: 5 },    // 动作片（红牛父分类 1-4 为空壳，须查子分类）
  { id: 2, name: "剧集", en: "tv", macTypeId: 12 },      // 国产剧
  { id: 4, name: "动漫", en: "anime", macTypeId: 36 },   // 中国动漫
  { id: 3, name: "综艺", en: "variety", macTypeId: 39 }, // 大陆综艺
];

function formatMacAsCard(v) {
  return {
    id: `mac:${v.vod_id}`,
    vod_id: v.vod_id,
    vod_name: v.vod_name || "",
    vod_pic: v.vod_pic || "",
    vod_year: String(v.vod_year || ""),
    vod_area: String(v.vod_area || ""),
    vod_remarks: v.vod_remarks || "",
    vod_actor: v.vod_actor || "",
    vod_content: v.vod_content || "",
    type_name: v.type_name || "",
    src: "maccms",
  };
}

/** 当多多影视暂时 403/不可达时，自动用红牛 11 万片库构建首页，保证站点永不白屏 */
async function buildMacFallbackHome() {
  const src = maccms.getSources()[0];
  if (!src) throw new Error("暂无可用的备用资源站");
  const groups = await Promise.all(
    MAC_CATEGORY_MAP.map(async (cat) => {
      try {
        const res = await maccms.list(src, { pg: 1, t: cat.macTypeId });
        const videos = (res.items || []).slice(0, 12).map(formatMacAsCard);
        return { id: cat.id, name: cat.name, en: cat.en, videos };
      } catch {
        return { id: cat.id, name: cat.name, en: cat.en, videos: [] };
      }
    })
  );
  const all = groups.flatMap((g) => g.videos);
  const recommend = all.filter((v) => v.vod_pic).slice(0, 8);
  const hotSearch = all.slice(0, 10).map((v) => ({ vod_id: v.vod_id, vod_name: v.vod_name }));
  return {
    siteConfig: { domain: config.LANDING_URL, fallback: "hongniu" },
    categories: groups.filter((g) => g.videos.length > 0),
    hotSearch,
    recommend,
  };
}

/** 排行榜红牛兜底 */
async function fallbackRanking() {
  const src = maccms.getSources()[0];
  if (!src) return [];
  const groups = await Promise.all(
    MAC_CATEGORY_MAP.map(async (cat) => {
      try {
        const res = await maccms.list(src, { pg: 1, t: cat.macTypeId });
        return {
          type_id: cat.id,
          type_name: cat.name,
          videos: (res.items || []).slice(0, 20).map(formatMacAsCard),
        };
      } catch {
        return { type_id: cat.id, type_name: cat.name, videos: [] };
      }
    })
  );
  return groups.filter((g) => g.videos.length > 0);
}

/** 分类片库红牛兜底 */
async function fallbackFilter({ typeName = "电影", page = 1 } = {}) {
  const src = maccms.getSources()[0];
  if (!src) return [];
  const cat = MAC_CATEGORY_MAP.find((c) => c.name === typeName) || MAC_CATEGORY_MAP[0];
  const res = await maccms.list(src, { pg: page, t: cat.macTypeId });
  return (res.items || []).map(formatMacAsCard);
}

/**
 * 获取首页数据（带缓存；多多影视临时 403/不可达时自动无缝切换红牛片库）。
 * @returns {Promise<{ siteConfig: object, categories: Array<object>, hotSearch: Array<object>, recommend: Array<object> }>}
 */
async function home() {
  const cached = defaultCache.get("unified:home");
  if (cached !== undefined) return cached;
  try {
    const data = await dduotv.indexHome();
    const out = {
      siteConfig: data.siteConfig || { domain: config.LANDING_URL },
      categories: (data.categories || []).map((c) => ({
        id: c.type_id,
        name: c.type_name,
        en: c.type_en,
        videos: c.videos || [],
      })),
      hotSearch: data.hotSearch || [],
      recommend: data.recommend || [],
    };
    defaultCache.set("unified:home", out, config.TTL.home);
    return out;
  } catch (err) {
    log.warn(`多多影视首页暂不可用 (${err.message.slice(0, 80)})，自动切换红牛片库兜底`);
    const fallback = await buildMacFallbackHome();
    // 兜底结果缓存 2 分钟，多多恢复后自动切回
    defaultCache.set("unified:home", fallback, 120);
    return fallback;
  }
}

/* ---------------- 2. 多源并行搜索 ---------------- */

/**
 * 并行搜索 3 个 MacCMS 源 + 1 个 dduotv 源，单源失败不阻塞，按片名去重合并。
 * @param {string} wd 关键词
 * @param {{ limit?: number }} [opts]
 * @returns {Promise<{ wd: string, total: number, routes: Array<object>, items: Array<object> }>}
 */
async function search(wd, opts = {}) {
  const keyword = String(wd || "").trim();
  const limit = Math.max(1, Number(opts.limit) || DEFAULT_SEARCH_LIMIT);
  if (!keyword) {
    return { wd: "", total: 0, routes: [], items: [] };
  }

  const fullResult = await defaultCache.getOrSet(
    `unified:search:${keyword}`,
    config.TTL.search,
    async () => {
      const tasks = [];

      // 路线 B：仅在开启 ENABLE_MACCMS 时并发查询 MacCMS
      if (config.ENABLE_MACCMS) {
        const now = Date.now();
        for (const src of maccms.getSources()) {
          const coolUntil = macSearchCooldown.get(src.host) || 0;
          if (coolUntil > now) {
            log.debug(`MacCMS 搜索跳过冷却源 (${src.name}, 剩余 ${Math.ceil((coolUntil - now) / 1000)}s)`);
            continue;
          }
          tasks.push(
            maccms
              .search(src, keyword, {
                pg: 1,
                timeoutMs: config.MACCMS.searchTimeoutMs,
                retries: 0,
              })
              .then((r) => {
                macSearchCooldown.delete(src.host);
                return {
                  route: "maccms",
                  source: src.name,
                  items: r.items.map((v) => normalizeMacItem(v, src.name)),
                };
              })
              .catch((err) => {
                macSearchCooldown.set(src.host, Date.now() + config.MACCMS.failCooldownMs);
                log.warn(`MacCMS 搜索失败 (${src.name}, wd=${keyword})，已进入短冷却: ${err.message}`);
                return null;
              })
          );
        }
      }

      // 路线 A：dduotv 站内搜索
      tasks.push(
        dduotv
          .searchIndex(keyword, 1, DDUOTV_SEARCH_PAGE_SIZE)
          .then((items) => ({
            route: "dduotv",
            source: "dduotv",
            items: items.map(normalizeDduoItem),
          }))
          .catch((err) => {
            log.warn(`dduotv 搜索失败 (wd=${keyword}): ${err.message}`);
            return null;
          })
      );

      const settled = (await Promise.all(tasks)).filter(Boolean);
      const merged = mergeByName(settled);

      return {
        wd: keyword,
        total: merged.length,
        routes: settled.map((r) => ({ route: r.route, source: r.source, n: r.items.length })),
        items: merged,
      };
    }
  );

  return {
    ...fullResult,
    items: fullResult.items.slice(0, limit),
  };
}

/* ---------------- 3. 详情 ---------------- */

/**
 * 内部加载 dduotv 详情（含原始线路数据，带 5 分钟缓存）。
 * @param {string|number} vodId
 * @returns {Promise<object|null>}
 */
async function loadDduoDetail(vodId) {
  return defaultCache.getOrSet(`unified:detail:dd:v3:${vodId}`, config.TTL.detail, async () => {
    const res = await dduotv.vodDetail(vodId);
    if (!res) return null;
    // 只保留 BB蓝光 (BBA)，并自动按片名从红牛补全高清 m3u8 线路
    const bbaSources = filterAllowedDduoSources(res.sources);
    const hnSources = await findHongniuMatch(res.vod.vod_name);
    const mergedSources = [...bbaSources, ...hnSources];
    for (const s of mergedSources) {
      scores.setSortHint(s.source, s.sort);
    }
    return {
      id: `dd:${vodId}`,
      vodId: String(vodId),
      name: res.vod.vod_name || "",
      pic: res.vod.vod_pic || "",
      year: String(res.vod.vod_year || ""),
      area: String(res.vod.vod_area || ""),
      remarks: res.vod.vod_remarks || "",
      content: res.vod.vod_content || "",
      src: "dduotv",
      rawSources: mergedSources,
    };
  });
}

/**
 * 内部加载 MacCMS 详情（带 10 分钟缓存，并自动补全多多 BB蓝光 线路）。
 * @param {string|number} vodId
 * @returns {Promise<object|null>}
 */
async function loadMacDetail(vodId) {
  return defaultCache.getOrSet(`unified:detail:mac:v3:${vodId}`, config.TTL.maccms, async () => {
    for (const src of maccms.getSources()) {
      try {
        const items = await maccms.byIds(src, vodId);
        if (!items.length) continue;
        const v = items[0];
        const hnSources = pickHongniuM3u8Sources(v, src);
        const bbaSources = await findDduoBbaMatch(v.vod_name);
        const mergedSources = [...bbaSources, ...hnSources];
        return {
          id: `mac:${vodId}`,
          vodId: String(vodId),
          name: v.vod_name || "",
          pic: v.vod_pic || "",
          year: String(v.vod_year || ""),
          area: String(v.vod_area || ""),
          remarks: v.vod_remarks || "",
          content: v.vod_content || "",
          src: `maccms:${src.name}`,
          referer: src.ref || null,
          rawSources: mergedSources,
        };
      } catch (err) {
        log.debug(`MacCMS 详情查询失败 (${src.name}, id=${vodId}): ${err.message}`);
      }
    }
    return null;
  });
}

/**
 * 获取统一影片详情（支持 dd: / mac: 前缀，默认按 dd: 处理）。
 * @param {string|number} compositeId
 * @param {{ withEpisodes?: boolean }} [opts]
 * @returns {Promise<object|null>}
 */
async function detail(compositeId, opts = {}) {
  const idStr = String(compositeId || "").trim();
  if (!idStr) return null;

  const data = idStr.startsWith("mac:")
    ? await loadMacDetail(idStr.slice(4))
    : await loadDduoDetail(idStr.replace(/^dd:/, ""));

  if (!data) return null;

  const ranked = scores.rank(data.rawSources);
  return {
    id: data.id,
    name: data.name,
    pic: data.pic,
    year: data.year,
    area: data.area,
    remarks: data.remarks,
    content: data.content,
    src: data.src,
    sources: ranked.map((s) => ({
      source: s.source,
      name: s.sourceName,
      episodes: s.episodes.length,
      decodeStatus: s.decodeStatus,
      quality: scores.formatQuality(s.source),
      cooling: scores.isCooling(s.source),
      ...(opts.withEpisodes
        ? {
            episodeList: s.episodes.map((ep, idx) => ({
              episode: ep.episode || idx + 1,
              title: ep.title,
            })),
          }
        : {}),
    })),
  };
}

/* ---------------- 4. 播放解析（核心） ---------------- */

/**
 * 对 /share/ 短链页提取真实 m3u8 地址。
 * @param {string} shareUrl
 * @param {string|null} referer
 * @returns {Promise<{ url: string|null, reason?: string }>}
 */
async function resolveSharePage(shareUrl, referer) {
  try {
    const res = await http.request(shareUrl, {
      headers: referer ? { Referer: referer } : {},
      timeoutMs: SHARE_PAGE_TIMEOUT_MS,
      retries: 0,
    });
    if (res.status === 403) return { url: null, reason: "403 地域封锁" };
    if (res.status === 404) return { url: null, reason: "404 路径失效" };
    const match = res.body.match(/["']([^"']*\.m3u8[^"']*)["']/);
    if (!match) return { url: null, reason: "share 页未提取到 m3u8" };
    const extracted = match[1].startsWith("http")
      ? match[1]
      : new URL(match[1], shareUrl).toString();
    return { url: extracted };
  } catch (err) {
    return { url: null, reason: err.message };
  }
}

/**
 * 尝试解析单条线路的一集：
 *   - decodeStatus === "0"：先验证前 1KB（/share/ 先提取 m3u8 再验证）
 *   - decodeStatus === "1" | "2"：走 WASM decode（绝不缓存）
 *   - 成败均写入 scores 质量记忆
 *
 * @param {object} sourceObj 线路对象
 * @param {object} episode 集数对象
 * @param {Array<object>} attempts 尝试记录数组
 * @param {{ label?: string, referer?: string|null }} [extra]
 * @returns {Promise<{ m3u8: string, source: string, episode: string, type?: string }|null>}
 */
async function trySource(sourceObj, episode, attempts, extra = {}) {
  const sourceKey = sourceObj.source || sourceObj.sourceName || extra.label || "unknown";
  try {
    let playUrl = null;
    let mediaType = undefined;
    let failMsg = "";

    if (sourceObj.decodeStatus === "0") {
      let targetUrl = episode.url;
      if (/\/share\//i.test(targetUrl)) {
        const share = await resolveSharePage(targetUrl, extra.referer || null);
        if (!share.url) {
          failMsg = share.reason || "share 页解析失败";
          scores.record(sourceKey, false, failMsg);
          attempts.push({ source: sourceKey, ok: false, msg: failMsg });
          return null;
        }
        targetUrl = share.url;
      }

      const check = await playable.verifyDirect(targetUrl, { referer: extra.referer || null });
      if (check.ok) {
        playUrl = targetUrl;
        mediaType = check.type;
      } else {
        failMsg = check.reason;
      }
    } else {
      const decoded = await dduotv.decodeUrl(episode.url, sourceObj.source);
      if (decoded.code === 1 && decoded.data) {
        playUrl = decoded.data;
      } else {
        failMsg = decoded.msg || `decode 失败 (code=${decoded.code})`;
      }
    }

    if (playUrl) {
      const det = await detectMediaType(playUrl);
      if (!det.ok) {
        const reason = det.reason || "媒体探测失败";
        scores.record(sourceKey, false, reason);
        attempts.push({
          source: sourceKey,
          ok: false,
          msg: reason,
          type: det.type,
          isMixedContent: det.isMixedContent,
        });
        return null;
      }

      let segments = null;
      if (det.type === MEDIA.HLS) {
        const hlsCheck = await verifyHls(playUrl);
        if (!hlsCheck.ok) {
          const reason = hlsCheck.reason || "HLS 分片校验失败";
          scores.record(sourceKey, false, reason);
          attempts.push({
            source: sourceKey,
            ok: false,
            msg: reason,
            type: det.type,
            isMixedContent: det.isMixedContent,
          });
          return null;
        }
        segments = hlsCheck.segments;
      }

      const hint = playerHint(det);
      scores.record(sourceKey, true);
      attempts.push({
        source: sourceKey,
        ok: true,
        type: det.type,
        isMixedContent: det.isMixedContent,
      });
      return {
        m3u8: playUrl,
        source: sourceKey,
        episode: episode.title,
        type: det.type,
        player: hint.player,
        playerNote: hint.note,
        contentType: det.contentType,
        isMixedContent: det.isMixedContent,
        segments,
      };
    }

    scores.record(sourceKey, false, failMsg);
    attempts.push({ source: sourceKey, ok: false, msg: failMsg });
    return null;
  } catch (err) {
    const msg = err.message || "未知异常";
    scores.record(sourceKey, false, msg);
    attempts.push({ source: sourceKey, ok: false, msg });
    return null;
  }
}

/**
 * 选出目标集数（1-based，默认第 1 集）。
 * @param {Array<object>} episodes
 * @param {number|string} [episodeOpt]
 * @returns {object|null}
 */
function pickEpisode(episodes, episodeOpt) {
  if (!Array.isArray(episodes) || episodes.length === 0) return null;
  if (episodeOpt !== undefined && episodeOpt !== null && episodeOpt !== "") {
    const idx = Number.parseInt(episodeOpt, 10) - 1;
    if (Number.isInteger(idx) && idx >= 0 && idx < episodes.length) {
      return episodes[idx];
    }
    return null;
  }
  return episodes[0];
}

/**
 * 并行探测多个候选源（如 BB蓝光 + 红牛高清），按「清晰度权重 + 实测延迟」选出最优可播线路。
 */
async function selectBestPlayable(candidates, episodeOpt, attempts) {
  const tasks = candidates.map(async (s) => {
    const ep = pickEpisode(s.episodes, episodeOpt) || s.episodes[0];
    if (!ep) return null;
    const t0 = Date.now();
    const localAttempts = [];
    const hit = await trySource(s, ep, localAttempts, { referer: s.referer || null });
    const ms = Date.now() - t0;
    return { s, hit, ms, localAttempts };
  });

  const results = (await Promise.all(tasks)).filter(Boolean);
  const sourceLatencies = {};
  for (const r of results) {
    attempts.push(...r.localAttempts);
    sourceLatencies[r.s.source] = {
      ok: Boolean(r.hit),
      ms: r.ms,
      label: r.s.sourceName || r.s.source,
    };
  }

  const okList = results.filter((r) => r.hit);
  if (!okList.length) return { best: null, sourceLatencies };

  // 优先选 BB蓝光（国内大厂直链 MP4，支持 Range 随拖随播），红牛高清作为稳定兜底与补全；同级按延迟升序
  okList.sort((a, b) => {
    const tierA = a.s.source === "BBA" ? 0 : 1;
    const tierB = b.s.source === "BBA" ? 0 : 1;
    if (tierA !== tierB) return tierA - tierB;
    return a.ms - b.ms;
  });

  const best = okList[0];
  return {
    best: {
      ...best.hit,
      label: best.s.sourceName || best.hit.source,
      probeMs: best.ms,
    },
    sourceLatencies,
  };
}

/**
 * 解析可播地址（双源自动补全 + 优选清晰度高且延迟低的可播线路）。
 * @param {string|number} compositeId 影片 ID（dd:<id> 或 mac:<id>）
 * @param {{ source?: string, episode?: number|string }} [opts]
 * @returns {Promise<object>}
 */
async function playback(compositeId, opts = {}) {
  const idStr = String(compositeId || "").trim();
  const attempts = [];

  if (!idStr) {
    return { ok: false, error: "缺少影片 ID", attempts };
  }

  let vodDetail;
  try {
    vodDetail = idStr.startsWith("mac:")
      ? await loadMacDetail(idStr.slice(4))
      : await loadDduoDetail(idStr.replace(/^dd:/, ""));
  } catch (err) {
    return { ok: false, error: `获取详情失败: ${err.message}`, attempts };
  }

  if (!vodDetail) {
    return { ok: false, error: "影片不存在", attempts };
  }

  const vodBrief = { name: vodDetail.name, pic: vodDetail.pic };
  const allSources = vodDetail.rawSources || [];

  // 指定单源：只测指定源，失败直接返回原因不回退
  if (opts.source) {
    const target = allSources.find((s) => s.source === opts.source);
    if (!target) {
      return {
        ok: false,
        error: `线路 ${opts.source} 不存在`,
        reason: "该影片暂无此线路",
        source: opts.source,
        vod: vodBrief,
        attempts,
      };
    }
    const ep = pickEpisode(target.episodes, opts.episode);
    if (!ep) {
      return {
        ok: false,
        error: `线路 ${opts.source} 无对应集数`,
        reason: "集数超出范围",
        source: opts.source,
        vod: vodBrief,
        attempts,
      };
    }
    const t0 = Date.now();
    const hit = await trySource(target, ep, attempts, { referer: target.referer || null });
    const ms = Date.now() - t0;
    const sourceLatencies = { [target.source]: { ok: Boolean(hit), ms, label: target.sourceName || target.source } };
    if (hit) {
      return { ok: true, ...hit, label: target.sourceName || hit.source, probeMs: ms, sourceLatencies, vod: vodBrief, attempts };
    }
    const why = attempts[0] || {};
    return {
      ok: false,
      error: `线路 ${target.sourceName || opts.source} 不可用`,
      reason: why.msg || "解码或可播性校验失败",
      source: opts.source,
      sourceLatencies,
      vod: vodBrief,
      attempts,
      hint: "请点击切换另一条线路重试。",
    };
  }

  // 自动模式：并行测 BB蓝光 + 红牛高清，自动挑出可播且清晰度高、延迟低的线路
  const { best, sourceLatencies } = await selectBestPlayable(allSources, opts.episode, attempts);
  if (best) {
    return { ok: true, ...best, sourceLatencies, vod: vodBrief, attempts };
  }

  const reasons = [...new Set(attempts.map((a) => a.msg || a.error).filter(Boolean))];
  return {
    ok: false,
    error: "当前暂无可用播放线路",
    sourceLatencies,
    vod: vodBrief,
    attempts,
    hint: "BB蓝光与红牛高清均未找到可播资源，建议换一部影片或稍后重试。",
    diagnostic: { reasons, hasPlaceholder: false, hasPlatformLock: false, hasMixed: false },
  };
}

/* ---------------- 5. 健康检查 ---------------- */

/**
 * 双路线真实健康检查 + 源质量记忆状态（断网时返回 ok:false 而不崩溃）。
 * @returns {Promise<{ at: string, ok: boolean, routes: object, sourceScores: Array<object> }>}
 */
async function health() {
  const out = {
    at: new Date().toISOString(),
    ok: false,
    routes: {
      dduotv: null,
      maccms: [],
    },
    sourceScores: [],
  };

  // 路线 A
  const routeATask = (async () => {
    const startMs = Date.now();
    try {
      const homeData = await dduotv.indexHome();
      const target = await resolver.getTarget();
      return {
        ok: true,
        base: target.base,
        ms: Date.now() - startMs,
        categories: Array.isArray(homeData.categories) ? homeData.categories.length : 0,
        webSign: target.creds.webSign,
      };
    } catch (err) {
      return {
        ok: false,
        ms: Date.now() - startMs,
        error: err.message,
      };
    }
  })();

  // 路线 B（仅在开启 ENABLE_MACCMS 时探测）
  const routeBTask = config.ENABLE_MACCMS
    ? Promise.all(maccms.getSources().map((src) => maccms.health(src)))
    : Promise.resolve([]);

  const [dduotvHealth, maccmsHealth] = await Promise.all([routeATask, routeBTask]);
  out.routes.dduotv = dduotvHealth;
  out.routes.maccms = maccmsHealth;
  out.ok = Boolean(dduotvHealth.ok || maccmsHealth.some((m) => m.ok));
  out.sourceScores = scores.summary();

  return out;
}

/* ---------------- 6. 诊断与预热 ---------------- */

/**
 * 完整链路诊断：详情 -> 播放解析 -> 深度分片验证（deepVerify）。
 * @param {string|number} compositeId
 * @param {{ source?: string, episode?: number|string }} [opts]
 * @returns {Promise<object>}
 */
async function diagnose(compositeId, opts = {}) {
  const startMs = Date.now();
  const detailInfo = await detail(compositeId);
  if (!detailInfo) {
    return {
      ok: false,
      id: String(compositeId),
      at: new Date().toISOString(),
      ms: Date.now() - startMs,
      error: "影片不存在",
      steps: [],
    };
  }

  const playRes = await playback(compositeId, opts);
  let deep = null;
  if (playRes.ok && playRes.m3u8) {
    deep = await playable.deepVerify(playRes.m3u8);
  }

  return {
    ok: Boolean(playRes.ok && deep && deep.ok),
    id: detailInfo.id,
    name: detailInfo.name,
    at: new Date().toISOString(),
    ms: Date.now() - startMs,
    detail: {
      src: detailInfo.src,
      sourceCount: detailInfo.sources.length,
      sources: detailInfo.sources,
    },
    playback: {
      ok: playRes.ok,
      source: playRes.source || null,
      episode: playRes.episode || null,
      m3u8: playRes.m3u8 || null,
      viaAggregate: Boolean(playRes.viaAggregate),
      attempts: playRes.attempts,
      error: playRes.error || null,
    },
    deepVerify: deep,
  };
}

/**
 * 预热热门影片线路，刷新详情缓存与源质量记忆。
 * @param {Array<number|string>} [vodIds]
 * @returns {Promise<Array<{ id: string, ok: boolean, source: string|null, tried: number, error?: string }>>}
 */
async function warmup(vodIds = config.WARMUP_VOD_IDS) {
  const results = [];
  for (const id of vodIds) {
    const cid = String(id).includes(":") ? String(id) : `dd:${id}`;
    const res = await playback(cid);
    results.push({
      id: cid,
      ok: res.ok,
      source: res.source || null,
      tried: res.attempts.length,
      ...(res.error ? { error: res.error } : {}),
    });
  }
  return results;
}

module.exports = {
  home,
  fallbackRanking,
  fallbackFilter,
  search,
  detail,
  playback,
  health,
  diagnose,
  warmup,
  mergeByName,
};
