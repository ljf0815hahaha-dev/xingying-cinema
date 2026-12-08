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

/**
 * 获取首页数据（带 10 分钟缓存）。
 * @returns {Promise<{ siteConfig: object, categories: Array<object>, hotSearch: Array<object>, recommend: Array<object> }>}
 */
async function home() {
  return defaultCache.getOrSet("unified:home", config.TTL.home, async () => {
    const data = await dduotv.indexHome();
    return {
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
  });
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
  return defaultCache.getOrSet(`unified:detail:dd:${vodId}`, config.TTL.detail, async () => {
    const res = await dduotv.vodDetail(vodId);
    if (!res) return null;
    for (const s of res.sources) {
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
      rawSources: res.sources,
    };
  });
}

/**
 * 内部加载 MacCMS 详情（带 10 分钟缓存）。
 * @param {string|number} vodId
 * @returns {Promise<object|null>}
 */
async function loadMacDetail(vodId) {
  return defaultCache.getOrSet(`unified:detail:mac:${vodId}`, config.TTL.maccms, async () => {
    for (const src of maccms.getSources()) {
      try {
        const items = await maccms.byIds(src, vodId);
        if (!items.length) continue;
        const v = items[0];
        const groups = maccms.parsePlay(v);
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
          rawSources: groups.map((g, idx) => ({
            source: g.from,
            sourceName: g.from,
            sort: idx + 1,
            decodeStatus: "0",
            episodes: g.episodes,
          })),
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
 * 解析可播地址（两轮兜底，绝不返回未经探测/解码的地址）。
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

  // MacCMS 路线
  if (idStr.startsWith("mac:")) {
    const macId = idStr.slice(4);
    const macDetail = await loadMacDetail(macId);
    if (!macDetail) {
      return { ok: false, error: "影片不存在", attempts };
    }
    const rankedMac = scores.rank(macDetail.rawSources);
    for (const s of rankedMac) {
      if (opts.source && s.source !== opts.source) continue;
      const ep = pickEpisode(s.episodes, opts.episode);
      if (!ep) continue;
      const hit = await trySource(s, ep, attempts, { referer: macDetail.referer });
      if (hit) {
        return {
          ok: true,
          ...hit,
          vod: { name: macDetail.name, pic: macDetail.pic },
          attempts,
        };
      }
    }
    return {
      ok: false,
      error: "上游源不可播",
      vod: { name: macDetail.name, pic: macDetail.pic },
      attempts,
      hint: "MacCMS 源为直连地址，受出口 IP 地域限制（常见 403 地域封锁）。部署到国内服务器可显著提升可播率。",
    };
  }

  // dduotv 路线
  const vodId = idStr.replace(/^dd:/, "");
  let dduoDetail;
  try {
    dduoDetail = await loadDduoDetail(vodId);
  } catch (err) {
    return { ok: false, error: `获取详情失败: ${err.message}`, attempts };
  }
  if (!dduoDetail) {
    return { ok: false, error: "影片不存在", attempts };
  }

  const vodBrief = { name: dduoDetail.name, pic: dduoDetail.pic };

  // 第 1 轮：详情线路（按源质量记忆权重排序）
  const rankedSources = scores.rank(dduoDetail.rawSources);
  for (const s of rankedSources) {
    if (opts.source && s.source !== opts.source) continue;
    const ep = pickEpisode(s.episodes, opts.episode);
    if (!ep) continue;
    const hit = await trySource(s, ep, attempts);
    if (hit) {
      return { ok: true, ...hit, vod: vodBrief, attempts };
    }
  }

  // 指定 source 且失败时，直接返回该源失败原因，绝不回退其它源
  if (opts.source) {
    const why = attempts.find((a) => a.source === opts.source) || attempts[0] || {};
    const reason = why.msg || why.error || "该线路不存在或无对应集数";
    let hint = "请切换其它可用线路重试。";
    if (/PLATFORM_NOT_ALLOWED/.test(reason)) {
      hint = "该线路为 APP 专享（PLATFORM_NOT_ALLOWED），Web 端无法解码，请切换其它线路。";
    } else if (/占位图/.test(reason)) {
      hint = "该线路分片返回二维码占位图（APP 专享），请切换其它线路。";
    } else if (why.isMixedContent) {
      hint = "该线路为 HTTP 明文地址，建议通过 /proxy?u= 代理播放或切换 HTTPS 线路。";
    }
    return {
      ok: false,
      error: `线路 ${opts.source} 不可用`,
      reason,
      source: opts.source,
      vod: vodBrief,
      attempts,
      hint,
    };
  }

  // 第 2 轮：aggregate 站外池兜底（若用户强制指定了不存在的 source 则跳过站外池）
  if (!opts.source) {
    try {
      let pool = await dduotv.searchAggregate({ vodId });
      if (!pool.length && dduoDetail.name && dduoDetail.year) {
        pool = await dduotv.searchAggregate({
          name: dduoDetail.name,
          year: dduoDetail.year,
        });
      }
      if (!pool.length && dduoDetail.name) {
        pool = await dduotv.searchAggregate({
          name: dduoDetail.name,
        });
      }

      const aggCandidates = [];
      for (const item of pool) {
        const parsed = dduotv.parsePlay(item.vod_play_from, item.vod_play_url, [
          {
            from: item.vod_play_from,
            show: item.site_name,
            sort: item.sort,
            decode_status: item.decode_status,
          },
        ]);
        for (const s of parsed) {
          scores.setSortHint(s.source, s.sort);
          aggCandidates.push({ sourceObj: s, label: item.site_name });
        }
      }

      const rankedAgg = aggCandidates.sort(
        (a, b) => scores.weight(b.sourceObj.source, b.sourceObj.sort) - scores.weight(a.sourceObj.source, a.sourceObj.sort)
      );

      for (const cand of rankedAgg) {
        const ep = pickEpisode(cand.sourceObj.episodes, opts.episode) || cand.sourceObj.episodes[0];
        if (!ep) continue;
        const hit = await trySource(cand.sourceObj, ep, attempts, { label: cand.label });
        if (hit) {
          return { ok: true, ...hit, vod: vodBrief, attempts, viaAggregate: true };
        }
      }
    } catch (err) {
      log.warn(`aggregate 兜底查询失败 (vodId=${vodId}): ${err.message}`);
      attempts.push({ source: "aggregate", ok: false, msg: err.message });
    }
  }

  const reasons = [...new Set(attempts.map((a) => a.msg || a.error).filter(Boolean))];
  const hasPlaceholder = attempts.some((a) => /占位图/.test(a.msg || ""));
  const hasPlatformLock = attempts.some((a) => /PLATFORM_NOT_ALLOWED/.test(a.msg || ""));
  const hasMixed = attempts.some((a) => Boolean(a.isMixedContent));
  const hints = [];
  if (hasPlatformLock) hints.push("部分线路为 APP 专享（PLATFORM_NOT_ALLOWED）");
  if (hasPlaceholder) hints.push("部分线路分片为二维码占位图（需 APP 观看）");
  if (hasMixed) hints.push("部分线路为 HTTP 混合内容地址，需通过 /proxy?u= 代理播放");

  return {
    ok: false,
    error: "当前暂无可用 Web 播放线路",
    vod: vodBrief,
    attempts,
    hint: hints.length
      ? `${hints.join("；")}，建议稍后重试或切换其它影片。`
      : "全部线路均未通过解码或媒体分片校验，请稍后重试。",
    diagnostic: { reasons, hasPlaceholder, hasPlatformLock, hasMixed },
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
  search,
  detail,
  playback,
  health,
  diagnose,
  warmup,
  mergeByName,
};
