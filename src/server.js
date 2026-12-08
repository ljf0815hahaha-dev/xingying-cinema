/**
 * 模块职责：基于 node:http 的生产级 HTTP 服务层。
 * 端点：
 *   GET  /health
 *   GET  /metrics
 *   GET  /home
 *   GET  /search?wd=&limit=
 *   GET  /detail?id=
 *   GET  /play?id=&source=&episode=
 *   GET  /diagnose?id= (兼容 /api/diagnose?id=)
 *   GET  /image?url=
 *   POST /admin/refresh
 *   GET  /admin/scores
 *   GET  /admin/playrate
 *
 * 特性：
 *   - 启动时预加载 WASM，缺失立即报错退出
 *   - 端口占用检测与明确中文提示 + 防火墙 netsh 提示
 *   - CORS (*)、X-Response-Time、统一 JSON 错误处理、分级请求日志
 *   - 每端点独立超时、/admin/* Token 鉴权、SIGINT/SIGTERM 优雅关闭
 *   - 图片代理：防盗链绕过（非站内图走百度代理兜底）、磁盘缓存、5MB 大小上限
 *
 * 导出：
 *   - createAppServer(): 创建 http.Server 实例
 *   - startServer(opts): 启动并监听服务（含 WASM 初始化、优雅关闭注册）
 *
 * 依赖：node:crypto, node:fs, node:http, node:path, ../config.js, ../infra/*, ../upstream/resolver.js, ../core/*
 */
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const httpServerLib = require("http");
const path = require("path");
const { config, ROOT_DIR } = require("./config.js");
const { defaultCache } = require("./infra/cache.js");
const httpClient = require("./infra/http.js");
const { createLogger } = require("./infra/logger.js");
const wasm = require("./infra/wasm.js");
const resolver = require("./upstream/resolver.js");
const playable = require("./core/playable.js");
const scores = require("./core/scores.js");
const unified = require("./core/unified.js");
const { MEDIA, detectMediaType, verifyHls, playerHint } = require("./core/media.js");
const { proxyMedia, CORS: PROXY_CORS } = require("./core/proxy.js");
const { FastClient } = require("./fast/fast.js");
const { PlayFast } = require("./fast/playfast.js");
const dduotv = require("./upstream/dduotv.js");
const hongniuSync = require("./upstream/hongniu_sync.js");

const fastClient = new FastClient();
const playFast = new PlayFast(fastClient);
let fastBootInfo = { bootMs: -1, host: null, sign: null };

const log = createLogger("server");

const IMAGE_CACHE_SUBDIR = "images";
const JSON_CONTENT_TYPE = "application/json; charset=utf-8";
const PUBLIC_DIR = path.join(ROOT_DIR, "public");
const STATIC_MIME = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
});

/**
 * 托管 public/ 下的静态前端资源（带路径穿越防护）。
 * @param {httpServerLib.ServerResponse} res
 * @param {string} relFile 相对 public 目录的文件名
 * @param {number} startMs
 * @returns {boolean} 是否命中文件
 */
function serveStaticFile(res, relFile, startMs) {
  const safePath = path.resolve(PUBLIC_DIR, relFile);
  if (!safePath.startsWith(PUBLIC_DIR) || !fs.existsSync(safePath)) {
    return false;
  }
  const stat = fs.statSync(safePath);
  if (!stat.isFile()) return false;
  const ext = path.extname(safePath).toLowerCase();
  const contentType = STATIC_MIME[ext] || "application/octet-stream";
  const buf = fs.readFileSync(safePath);
  const elapsed = Date.now() - startMs;
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": buf.length,
    "Cache-Control": "no-cache, no-store, must-revalidate",
    "X-Response-Time": `${elapsed}ms`,
  });
  res.end(buf);
  return true;
}

const metricsState = {
  startedAt: Date.now(),
  totalRequests: 0,
  totalErrors: 0,
  inflight: 0,
  byEndpoint: {},
};

/**
 * 写入统一 JSON 响应并附加 CORS 与 X-Response-Time 头。
 * @param {httpServerLib.ServerResponse} res
 * @param {number} statusCode
 * @param {unknown} payload
 * @param {number} startMs
 */
function sendJson(res, statusCode, payload, startMs) {
  if (res.writableEnded) return;
  const elapsed = Date.now() - startMs;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": JSON_CONTENT_TYPE,
    "Content-Length": Buffer.byteLength(body),
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Admin-Token",
    "X-Response-Time": `${elapsed}ms`,
  });
  res.end(body);
}

/**
 * 写入二进制响应（用于图片代理）。
 * @param {httpServerLib.ServerResponse} res
 * @param {number} statusCode
 * @param {Buffer} buf
 * @param {string} contentType
 * @param {number} startMs
 * @param {Record<string, string>} [extraHeaders]
 */
function sendBinary(res, statusCode, buf, contentType, startMs, extraHeaders = {}) {
  if (res.writableEnded) return;
  const elapsed = Date.now() - startMs;
  res.writeHead(statusCode, {
    "Content-Type": contentType || "application/octet-stream",
    "Content-Length": buf.length,
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "public, max-age=86400",
    "X-Response-Time": `${elapsed}ms`,
    ...extraHeaders,
  });
  res.end(buf);
}

/**
 * 校验 /admin/* 鉴权 Token（支持 Authorization: Bearer / X-Admin-Token / ?token=）。
 * @param {httpServerLib.IncomingMessage} req
 * @param {URL} parsedUrl
 * @returns {boolean}
 */
function verifyAdminToken(req, parsedUrl) {
  const expected = String(config.ADMIN_TOKEN || "");
  if (!expected) return true;
  const authHeader = String(req.headers.authorization || "");
  const bearer = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
  const headerToken = String(req.headers["x-admin-token"] || "").trim();
  const queryToken = String(parsedUrl.searchParams.get("token") || "").trim();
  const provided = bearer || headerToken || queryToken;
  return Boolean(provided && provided === expected);
}

/**
 * 带端点级超时的 Promise 包装器。
 * @template T
 * @param {Promise<T>} promise
 * @param {number} timeoutMs
 * @param {string} label
 * @returns {Promise<T>}
 */
function withEndpointTimeout(promise, timeoutMs, label) {
  let timer = null;
  const timeoutPromise = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`端点处理超时 (${timeoutMs}ms): ${label}`);
      err.statusCode = 504;
      reject(err);
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * 判断图片 URL 是否与当前路线 A 站点同源。
 * @param {string} imgUrl
 * @returns {boolean}
 */
function isOnSiteImage(imgUrl) {
  try {
    const cached = resolver.readCache();
    const base = (cached && cached.base) || config.UPSTREAM_A || "";
    if (!base) return false;
    return new URL(imgUrl).hostname === new URL(base).hostname;
  } catch {
    return false;
  }
}

/**
 * 处理 GET /image?url= 请求（防盗链绕过 + 百度代理 + 磁盘缓存 + 5MB 上限）。
 * @param {string} rawUrl
 * @returns {Promise<{ buf: Buffer, contentType: string, cacheHit: boolean }>}
 */
async function fetchProxiedImage(rawUrl) {
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
    const err = new Error("无效的图片 URL（仅支持 http/https）");
    err.statusCode = 400;
    throw err;
  }

  const maxBytes = config.IMAGE_PROXY.maxBytes;
  const imgDir = path.join(config.CACHE_DIR, IMAGE_CACHE_SUBDIR);
  const hash = crypto.createHash("sha256").update(rawUrl).digest("hex");
  const binPath = path.join(imgDir, `${hash}.bin`);
  const metaPath = path.join(imgDir, `${hash}.json`);

  // 1. 尝试命中磁盘缓存
  if (config.IMAGE_PROXY.enableDiskCache) {
    try {
      if (fs.existsSync(binPath) && fs.existsSync(metaPath)) {
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        const buf = fs.readFileSync(binPath);
        if (buf.length > 0 && buf.length <= maxBytes) {
          return { buf, contentType: meta.contentType || "image/jpeg", cacheHit: true };
        }
      }
    } catch (err) {
      log.debug(`读取图片缓存失败 (${hash}): ${err.message}`);
    }
  }

  const onSite = isOnSiteImage(rawUrl);
  const candidates = [];

  if (onSite) {
    const targetOrigin = new URL(rawUrl).origin;
    candidates.push({ url: rawUrl, headers: { Referer: `${targetOrigin}/` } });
  } else {
    // 非站内图按规格优先走百度图片代理，失败再降级无 Referer 直拉
    const baiduUrl = `${config.IMAGE_PROXY.baiduProxyPrefix}${encodeURIComponent(rawUrl)}`;
    candidates.push({ url: baiduUrl, headers: { Accept: "image/*,*/*;q=0.8" } });
    candidates.push({ url: rawUrl, headers: { Accept: "image/*,*/*;q=0.8" } });
  }

  let lastErr = null;
  for (const cand of candidates) {
    try {
      const resp = await httpClient.request(cand.url, {
        headers: cand.headers,
        timeoutMs: config.IMAGE_PROXY.timeoutMs,
        retries: 1,
        binary: true,
      });

      const contentLength = Number(resp.headers["content-length"] || 0);
      if (contentLength > maxBytes || resp.buf.length > maxBytes) {
        const err = new Error(`图片超过最大允许体积 (${maxBytes} 字节)`);
        err.statusCode = 413;
        throw err;
      }

      const ct = resp.headers["content-type"] || "image/jpeg";
      if (resp.status >= 200 && resp.status < 300 && resp.buf.length > 0 && !ct.includes("text/html")) {
        if (config.IMAGE_PROXY.enableDiskCache) {
          try {
            fs.mkdirSync(imgDir, { recursive: true });
            fs.writeFileSync(binPath, resp.buf);
            fs.writeFileSync(metaPath, JSON.stringify({ url: rawUrl, contentType: ct, at: Date.now() }), "utf8");
          } catch (writeErr) {
            log.warn(`写入图片缓存失败: ${writeErr.message}`);
          }
        }
        return { buf: resp.buf, contentType: ct, cacheHit: false };
      }
      lastErr = new Error(`图片上游返回 HTTP ${resp.status} (${ct})`);
    } catch (err) {
      if (err.statusCode === 413) throw err;
      lastErr = err;
    }
  }

  const finalErr = new Error(`图片拉取失败: ${lastErr ? lastErr.message : "未知错误"}`);
  finalErr.statusCode = 502;
  throw finalErr;
}

/**
 * 根据路径匹配端点级超时毫秒数。
 * @param {string} pathname
 * @returns {number}
 */
function resolveTimeout(pathname) {
  const t = config.SERVER.timeouts;
  if (pathname === "/health") return t.health;
  if (pathname === "/metrics") return t.metrics;
  if (pathname === "/home") return t.home;
  if (pathname === "/search") return t.search;
  if (pathname === "/detail") return t.detail;
  if (pathname === "/play") return t.play;
  if (pathname === "/diagnose" || pathname === "/api/diagnose") return t.diagnose;
  if (pathname === "/image") return t.image;
  if (pathname === "/admin/refresh") return t.refresh;
  if (pathname === "/admin/scores") return t.scores;
  if (pathname === "/admin/playrate") return t.playrate;
  return t.default;
}

/**
 * 路由分发核心函数。
 * @param {httpServerLib.IncomingMessage} req
 * @param {httpServerLib.ServerResponse} res
 */
async function handleRequest(req, res) {
  const startMs = Date.now();
  const method = (req.method || "GET").toUpperCase();
  const parsedUrl = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
  const pathname = parsedUrl.pathname;

  metricsState.totalRequests++;
  metricsState.inflight++;
  metricsState.byEndpoint[pathname] = (metricsState.byEndpoint[pathname] || 0) + 1;

  let statusCode = 200;

  try {
    // CORS 预检
    if (method === "OPTIONS") {
      statusCode = 204;
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Range, Content-Type, Authorization, X-Admin-Token",
        "X-Response-Time": `${Date.now() - startMs}ms`,
      });
      res.end();
      return;
    }

/** 后台异步预取 HLS 的 enc.key 与前 2 个 .ts 分片进入内存缓存，实现红牛起播 0ms 吐字节 */
async function prefetchHlsStart(m3u8Url) {
  if (!m3u8Url || !/^https?:\/\//i.test(m3u8Url)) return;
  try {
    const r = await playFast.fetchExternal(m3u8Url, { timeout: 6000 });
    if (!r || !r.text || !r.text.includes("#EXTM3U")) return;
    const base = m3u8Url.slice(0, m3u8Url.lastIndexOf("/") + 1);
    const resolveRel = (u) => (/^https?:\/\//i.test(u) ? u : new URL(u, base).toString());
    const targets = [];
    const keyMatch = r.text.match(/#EXT-X-KEY:[^\n]*URI="([^"]+)"/);
    if (keyMatch && keyMatch[1]) {
      targets.push({ url: resolveRel(keyMatch[1]), ct: "application/octet-stream" });
    }
    const segs = r.text
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#") && !/\.m3u8(\?|$)/i.test(l))
      .slice(0, 2);
    for (const seg of segs) {
      targets.push({ url: resolveRel(seg), ct: "video/mp2t" });
    }
    await Promise.allSettled(
      targets.map(async (t) => {
        if (playFast.segGet(t.url)) return;
        const sr = await playFast.fetchExternal(t.url, { timeout: 8000 });
        if (sr && sr.status >= 200 && sr.status < 300 && sr.buf && sr.buf.length > 0 && sr.buf.length <= 6 * 1024 * 1024) {
          playFast.segSet(t.url, sr.buf, t.ct);
        }
      })
    );
  } catch {}
}

    // /proxy 必须在所有路由之前处理，直接走 proxyMedia 流式转发，不走 JSON 包装与鉴权
    if ((method === "GET" || method === "HEAD") && pathname === "/proxy") {
      const targetUrl = parsedUrl.searchParams.get("u") || parsedUrl.searchParams.get("url") || "";
      // 若命中 PlayFast 预取分片内存缓存（无 Range 或 bytes=0-），直接 0ms 吐字节
      const reqRange = req.headers.range || "";
      if (method === "GET" && (!reqRange || reqRange === "bytes=0-") && targetUrl) {
        const segHit = playFast.segGet(targetUrl);
        if (segHit) {
          const isPartial = reqRange === "bytes=0-";
          res.writeHead(isPartial ? 206 : 200, {
            ...PROXY_CORS,
            "Content-Type": segHit.ct || "video/mp2t",
            "Content-Length": segHit.buf.length,
            ...(isPartial ? { "Content-Range": `bytes 0-${segHit.buf.length - 1}/${segHit.buf.length}` } : {}),
            "Accept-Ranges": "bytes",
            "X-Seg-Cache": "HIT",
          });
          res.end(segHit.buf);
          statusCode = isPartial ? 206 : 200;
          return;
        }
      }
      await proxyMedia(req, res, targetUrl);
      statusCode = res.statusCode || 200;
      return;
    }

    // /admin/* 统一 Token 鉴权
    if (pathname.startsWith("/admin/")) {
      if (!verifyAdminToken(req, parsedUrl)) {
        statusCode = 401;
        sendJson(res, 401, { ok: false, error: "未授权：缺少或无效的 admin token" }, startMs);
        return;
      }
    }

    const timeoutMs = resolveTimeout(pathname);

    if (method === "GET" && pathname === "/") {
      if (serveStaticFile(res, "index.html", startMs)) return;
      sendJson(res, 200, { ok: true, service: "影视聚合平台后端服务" }, startMs);
      return;
    }

    if (
      method === "GET" &&
      (pathname === "/styles.css" ||
        pathname === "/app.js" ||
        pathname === "/hls.min.js" ||
        pathname === "/favicon.svg" ||
        pathname === "/manifest.json")
    ) {
      if (serveStaticFile(res, pathname.slice(1), startMs)) return;
    }

    if (method === "GET" && pathname === "/api") {
      sendJson(
        res,
        200,
        {
          ok: true,
          service: "影视聚合平台后端服务",
          endpoints: [
            "GET  /health",
            "GET  /metrics",
            "GET  /home",
            "GET  /search?wd=仙逆&limit=40",
            "GET  /detail?id=dd:363",
            "GET  /play?id=dd:363",
            "GET  /diagnose?id=dd:363",
            "GET  /image?url=<encoded_url>",
            "GET  /proxy?u=<encoded_media_url>",
            "GET  /mediatype?u=<encoded_url>",
            "GET  /fast/play?id=363&episode=1",
            "GET  /fast/prefetch?ids=363,168557",
            "GET  /fast/search?wd=仙逆",
            "GET  /fast/home",
            "GET  /fast/ranking",
            "GET  /stats",
            "POST /admin/refresh",
            "GET  /admin/scores",
            "GET  /admin/playrate?samples=10",
          ],
        },
        startMs
      );
      return;
    }

    if (method === "GET" && pathname === "/stats") {
      sendJson(
        res,
        200,
        {
          ok: true,
          uptimeSec: Math.floor((Date.now() - metricsState.startedAt) / 1000),
          boot: fastBootInfo,
          client: fastClient.stats(),
          play: playFast.statsReport(),
        },
        startMs
      );
      return;
    }

    if (method === "GET" && pathname === "/fast/play") {
      const id = parsedUrl.searchParams.get("id") || "";
      if (!id.trim()) {
        statusCode = 400;
        sendJson(res, 400, { ok: false, error: "缺少必填参数 id" }, startMs);
        return;
      }
      const episode = parsedUrl.searchParams.get("episode") || parsedUrl.searchParams.get("ep") || 1;
      const source = parsedUrl.searchParams.get("source") || undefined;
      const r = await withEndpointTimeout(
        unified.playback(id, { episode, source }),
        timeoutMs,
        pathname
      );
      if (!r.ok) {
        sendJson(res, 200, { ...r, elapsed: Date.now() - startMs }, startMs);
        return;
      }
      if (r.m3u8 && (r.type === "hls" || r.player === "hls")) {
        prefetchHlsStart(r.m3u8).catch(() => {});
      }
      const needProxy = Boolean(r.isMixedContent) || /^http:\/\//i.test(r.m3u8);
      sendJson(
        res,
        200,
        {
          ...r,
          playUrl: needProxy ? `/proxy?u=${encodeURIComponent(r.m3u8)}` : r.m3u8,
          proxied: needProxy,
          elapsed: Date.now() - startMs,
        },
        startMs
      );
      return;
    }

    if (method === "GET" && pathname === "/ranking") {
      let rankings = [];
      try {
        const fr = await withEndpointTimeout(fastClient.ranking(), timeoutMs, pathname);
        rankings = (fr.json && fr.json.data && fr.json.data.rankings) || [];
      } catch {
        try {
          rankings = await withEndpointTimeout(dduotv.rankingList(), timeoutMs, pathname);
        } catch {}
      }
      if (!rankings.length) {
        rankings = await withEndpointTimeout(unified.fallbackRanking(), timeoutMs, pathname);
      }
      sendJson(res, 200, { ok: true, rankings }, startMs);
      return;
    }

    if (method === "GET" && pathname === "/filter") {
      const typeName = parsedUrl.searchParams.get("type_name") || "电影";
      const page = Number(parsedUrl.searchParams.get("page") || 1);
      const sort = parsedUrl.searchParams.get("sort") || "hits";
      const cls = parsedUrl.searchParams.get("class") || undefined;
      const area = parsedUrl.searchParams.get("area") || undefined;
      const year = parsedUrl.searchParams.get("year") || undefined;
      let items = [];
      try {
        const fr = await withEndpointTimeout(
          fastClient.filter({ type_name: typeName, page, sort, class: cls, area, year }),
          timeoutMs,
          pathname
        );
        items = (fr.json && Array.isArray(fr.json.data) && fr.json.data) || [];
      } catch {
        try {
          items = await withEndpointTimeout(
            dduotv.filterVod({ typeName, page, sort, class: cls, area, year }),
            timeoutMs,
            pathname
          );
        } catch {}
      }
      if (!items.length) {
        items = await withEndpointTimeout(
          unified.fallbackFilter({ typeName, page }),
          timeoutMs,
          pathname
        );
      }
      sendJson(
        res,
        200,
        {
          ok: true,
          typeName,
          page,
          hasMore: items.length >= 18,
          items,
          filters: dduotv.TYPE_ENUM[typeName] || { class: [], area: [], year: [] },
        },
        startMs
      );
      return;
    }

    if (method === "GET" && pathname === "/fast/prefetch") {
      const ids = String(parsedUrl.searchParams.get("ids") || "")
        .split(",")
        .map((s) => s.trim().replace(/^dd:/, ""))
        .filter(Boolean)
        .slice(0, 12);
      if (!ids.length) {
        statusCode = 400;
        sendJson(res, 400, { ok: false, error: "缺少 ids 参数" }, startMs);
        return;
      }
      const episode = Number(parsedUrl.searchParams.get("episode") || 1);
      playFast.prefetchList(ids, { concurrency: 2, episode }).catch(() => {});
      sendJson(res, 200, { ok: true, queued: ids.length, episode }, startMs);
      return;
    }

    if (method === "GET" && pathname === "/fast/home") {
      const r = await withEndpointTimeout(fastClient.home(), timeoutMs, pathname);
      sendJson(res, 200, { ok: true, data: (r.json && r.json.data) || r.json, cached: r.cached, elapsed: Date.now() - startMs }, startMs);
      return;
    }

    if (method === "GET" && pathname === "/fast/ranking") {
      const r = await withEndpointTimeout(fastClient.ranking(), timeoutMs, pathname);
      sendJson(res, 200, { ok: true, data: (r.json && r.json.data) || r.json, cached: r.cached, elapsed: Date.now() - startMs }, startMs);
      return;
    }

    if (method === "GET" && pathname === "/fast/search") {
      const wd = parsedUrl.searchParams.get("wd") || "";
      if (!wd.trim()) {
        statusCode = 400;
        sendJson(res, 400, { ok: false, error: "缺少 wd" }, startMs);
        return;
      }
      const page = Number(parsedUrl.searchParams.get("page") || 1);
      const r = await withEndpointTimeout(fastClient.search(wd, page), timeoutMs, pathname);
      const items = ((r.json && r.json.data) || []).map((v) => ({
        id: `dd:${v.vod_id}`,
        name: v.vod_name,
        pic: v.vod_pic,
        year: v.vod_year,
        area: v.vod_area,
        remarks: v.vod_remarks,
        type: v.type_name,
        src: "dduotv",
      }));
      sendJson(res, 200, { ok: true, wd, total: items.length, items, cached: r.cached, elapsed: Date.now() - startMs }, startMs);
      return;
    }

    if (method === "GET" && pathname === "/fast/detail") {
      const id = String(parsedUrl.searchParams.get("id") || "").replace(/^dd:/, "").trim();
      if (!id) {
        statusCode = 400;
        sendJson(res, 400, { ok: false, error: "缺少 id" }, startMs);
        return;
      }
      const r = await withEndpointTimeout(fastClient.detail(id), timeoutMs, pathname);
      const v = r.json && r.json.data && r.json.data[0];
      if (!v) {
        statusCode = 404;
        sendJson(res, 404, { ok: false, error: "影片不存在" }, startMs);
        return;
      }
      const sources = dduotv.parsePlay(v.vod_play_from, v.vod_play_url, r.json.vodplayer);
      sendJson(
        res,
        200,
        {
          ok: true,
          id: `dd:${v.vod_id}`,
          name: v.vod_name,
          pic: v.vod_pic,
          year: v.vod_year,
          area: v.vod_area,
          remarks: v.vod_remarks,
          content: v.vod_content,
          sources: sources.map((s) => ({
            source: s.source,
            name: s.sourceName,
            episodes: s.episodes.length,
            decodeStatus: s.decodeStatus,
            episodeList: s.episodes.map((ep, idx) => ({ episode: ep.episode || idx + 1, title: ep.title })),
          })),
          cached: r.cached,
          elapsed: Date.now() - startMs,
        },
        startMs
      );
      return;
    }

    if (method === "GET" && pathname === "/fast/filter") {
      const r = await withEndpointTimeout(
        fastClient.filter({
          type_name: parsedUrl.searchParams.get("type_name") || undefined,
          type_id: parsedUrl.searchParams.get("type_id") || parsedUrl.searchParams.get("id") || undefined,
          page: parsedUrl.searchParams.get("page") || 1,
          sort: parsedUrl.searchParams.get("sort") || "hits",
          class: parsedUrl.searchParams.get("class") || undefined,
          area: parsedUrl.searchParams.get("area") || undefined,
          year: parsedUrl.searchParams.get("year") || undefined,
        }),
        timeoutMs,
        pathname
      );
      sendJson(res, 200, { ok: true, data: (r.json && r.json.data) || r.json, cached: r.cached, elapsed: Date.now() - startMs }, startMs);
      return;
    }

    if (method === "GET" && pathname === "/health") {
      const data = await withEndpointTimeout(unified.health(), timeoutMs, pathname);
      sendJson(res, 200, data, startMs);
      return;
    }

    if (method === "GET" && pathname === "/metrics") {
      const mem = process.memoryUsage();
      sendJson(
        res,
        200,
        {
          uptimeSec: Math.floor((Date.now() - metricsState.startedAt) / 1000),
          requests: {
            total: metricsState.totalRequests,
            errors: metricsState.totalErrors,
            inflight: metricsState.inflight,
            byEndpoint: metricsState.byEndpoint,
          },
          cache: defaultCache.stats(),
          wasmReady: wasm.isReady(),
          memoryMB: {
            rss: Number((mem.rss / 1048576).toFixed(1)),
            heapUsed: Number((mem.heapUsed / 1048576).toFixed(1)),
          },
        },
        startMs
      );
      return;
    }

    if (method === "GET" && pathname === "/home") {
      const data = await withEndpointTimeout(unified.home(), timeoutMs, pathname);
      sendJson(res, 200, data, startMs);
      return;
    }

    if (method === "GET" && pathname === "/search") {
      const wd = parsedUrl.searchParams.get("wd") || "";
      const limit = parsedUrl.searchParams.get("limit");
      if (!wd.trim()) {
        statusCode = 400;
        sendJson(res, 400, { ok: false, error: "缺少必填参数 wd" }, startMs);
        return;
      }
      const data = await withEndpointTimeout(
        unified.search(wd, { limit: limit ? Number(limit) : undefined }),
        timeoutMs,
        pathname
      );
      sendJson(res, 200, data, startMs);
      return;
    }

    if (method === "GET" && pathname === "/detail") {
      const id = parsedUrl.searchParams.get("id") || "";
      if (!id.trim()) {
        statusCode = 400;
        sendJson(res, 400, { ok: false, error: "缺少必填参数 id" }, startMs);
        return;
      }
      const withEpisodes = parsedUrl.searchParams.get("withEpisodes") === "1";
      const data = await withEndpointTimeout(unified.detail(id, { withEpisodes }), timeoutMs, pathname);
      if (!data) {
        statusCode = 404;
        sendJson(res, 404, { ok: false, error: "影片不存在", id }, startMs);
        return;
      }
      sendJson(res, 200, data, startMs);
      return;
    }

    if (method === "GET" && pathname === "/play") {
      const id = parsedUrl.searchParams.get("id") || "";
      const source = parsedUrl.searchParams.get("source") || undefined;
      const episode = parsedUrl.searchParams.get("episode") || undefined;
      if (!id.trim()) {
        statusCode = 400;
        sendJson(res, 400, { ok: false, error: "缺少必填参数 id" }, startMs);
        return;
      }
      const data = await withEndpointTimeout(
        unified.playback(id, { source, episode }),
        timeoutMs,
        pathname
      );
      sendJson(res, 200, data, startMs);
      return;
    }

    if (method === "GET" && (pathname === "/diagnose" || pathname === "/api/diagnose")) {
      const id = parsedUrl.searchParams.get("id") || "";
      const source = parsedUrl.searchParams.get("source") || undefined;
      const episode = parsedUrl.searchParams.get("episode") || undefined;
      if (!id.trim()) {
        statusCode = 400;
        sendJson(res, 400, { ok: false, error: "缺少必填参数 id" }, startMs);
        return;
      }
      const data = await withEndpointTimeout(
        unified.diagnose(id, { source, episode }),
        timeoutMs,
        pathname
      );
      sendJson(res, 200, data, startMs);
      return;
    }

    if (method === "GET" && pathname === "/mediatype") {
      const targetUrl = parsedUrl.searchParams.get("u") || "";
      const detection = await withEndpointTimeout(detectMediaType(targetUrl), timeoutMs, pathname);
      const hls =
        detection.type === MEDIA.HLS
          ? await withEndpointTimeout(verifyHls(targetUrl), timeoutMs, pathname)
          : null;
      const hint = playerHint(detection);
      sendJson(res, 200, { detection, hls, hint }, startMs);
      return;
    }

    if (method === "GET" && pathname === "/image") {
      const imgUrl = parsedUrl.searchParams.get("url") || "";
      const result = await withEndpointTimeout(fetchProxiedImage(imgUrl), timeoutMs, pathname);
      sendBinary(res, 200, result.buf, result.contentType, startMs, {
        "X-Image-Cache": result.cacheHit ? "HIT" : "MISS",
      });
      return;
    }

    if (method === "POST" && pathname === "/admin/refresh") {
      const refreshed = await withEndpointTimeout(resolver.forceRefresh(), timeoutMs, pathname);
      sendJson(res, 200, { ok: true, ...refreshed }, startMs);
      return;
    }

    if (method === "GET" && pathname === "/admin/scores") {
      sendJson(res, 200, { ok: true, scores: scores.summary() }, startMs);
      return;
    }

    if (method === "GET" && pathname === "/admin/playrate") {
      const samples = parsedUrl.searchParams.get("samples");
      const source = parsedUrl.searchParams.get("source") || undefined;
      const report = await withEndpointTimeout(
        playable.measurePlayrate({
          source,
          samples: samples ? Number(samples) : undefined,
        }),
        timeoutMs,
        pathname
      );
      sendJson(res, 200, { ok: true, ...report }, startMs);
      return;
    }

    statusCode = 404;
    sendJson(res, 404, { ok: false, error: `路由不存在: ${method} ${pathname}` }, startMs);
  } catch (err) {
    metricsState.totalErrors++;
    statusCode = err.statusCode || (err.kind === httpClient.ERROR_KIND.TIMEOUT ? 504 : 500);
    log.error(`${method} ${pathname} 处理异常: ${err.message}`);
    sendJson(
      res,
      statusCode,
      {
        ok: false,
        error: err.message || "服务内部错误",
        ...(err.kind ? { kind: err.kind } : {}),
      },
      startMs
    );
  } finally {
    metricsState.inflight = Math.max(0, metricsState.inflight - 1);
    const elapsed = Date.now() - startMs;
    log.info(`${method} ${pathname} ${statusCode} ${elapsed}ms`);
  }
}

/**
 * 创建 HTTP Server 实例。
 * @returns {httpServerLib.Server}
 */
function createAppServer() {
  return httpServerLib.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      log.error(`未捕获的请求异常: ${err.message}`);
      if (!res.writableEnded) {
        sendJson(res, 500, { ok: false, error: "服务内部错误" }, Date.now());
      }
    });
  });
}

/**
 * 启动 HTTP 服务（预加载 WASM、自动创建 CACHE_DIR、检测端口占用、注册优雅关闭）。
 * @param {{ port?: number, host?: string }} [opts]
 * @returns {Promise<httpServerLib.Server>}
 */
async function startServer(opts = {}) {
  const port = opts.port || config.PORT;
  const host = opts.host || config.HOST;

  // 1. 启动前强制加载 WASM，缺失则直接报错退出，绝不静默降级
  await wasm.initWasm();

  // 2. 自动创建数据缓存目录
  fs.mkdirSync(config.CACHE_DIR, { recursive: true });

  const server = createAppServer();

  await new Promise((resolve, reject) => {
    server.once("error", (err) => {
      if (err.code === "EADDRINUSE") {
        const altPort = port + 1;
        log.error(`端口 ${port} 已被占用，服务无法启动。`);
        log.error(`建议操作：关闭占用进程，或换端口启动：node cli.js serve --port ${altPort}（或设置 DD_PORT=${altPort}）`);
      }
      reject(err);
    });

    server.listen(port, host, () => {
      log.info(`影视聚合平台服务已启动: http://127.0.0.1:${port} (监听 ${host}:${port})`);
      log.info(`数据与缓存目录: ${config.CACHE_DIR}`);
      if (process.platform === "win32") {
        log.info(
          `[Windows 防火墙提示] 如需局域网/外网访问，请以管理员身份执行: ` +
            `netsh advfirewall firewall add rule name="DD-Media-API-${port}" dir=in action=allow protocol=TCP localport=${port}`
        );
      }
      resolve();
    });
  });

  // 2.5 启动后后台异步预热（HTTP/2 连接池 + 域名 + 红牛每日同步 + 首页 + 排行）
  if (opts.warmup !== false) {
    hongniuSync.startDailySync();
    setImmediate(() => {
      hongniuSync.syncHongniu().catch(() => {});
      fastClient
        .boot()
        .then((info) => {
          fastBootInfo = info;
          log.info(`HTTP/2 极速通道预热完成 (${info.bootMs}ms, host=${info.host})`);
          return Promise.allSettled([fastClient.home(), fastClient.ranking()]);
        })
        .catch((err) => log.debug(`HTTP/2 预热跳过: ${err.message}`));

      resolver
        .discover()
        .then(() => unified.home())
        .then(() => log.info("启动后台预热完成（域名、凭据与首页已就绪）"))
        .catch((err) => log.debug(`启动后台预热未完成: ${err.message}`));
    });
  }

  // 3. 注册 SIGINT / SIGTERM 优雅关闭
  let shuttingDown = false;
  const gracefulShutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`收到 ${signal}，正在优雅关闭（等待 ${metricsState.inflight} 个在途请求完成）...`);

    const forceTimer = setTimeout(() => {
      log.warn("优雅关闭超时，强制退出");
      process.exit(1);
    }, config.SERVER.shutdownGraceMs);
    forceTimer.unref();

    fastClient.close();
    server.close((closeErr) => {
      clearTimeout(forceTimer);
      if (closeErr) {
        log.error(`关闭服务异常: ${closeErr.message}`);
        process.exit(1);
      }
      log.info("服务已安全关闭");
      process.exit(0);
    });
  };

  process.once("SIGINT", () => gracefulShutdown("SIGINT"));
  process.once("SIGTERM", () => gracefulShutdown("SIGTERM"));

  return server;
}

module.exports = {
  createAppServer,
  startServer,
  fetchProxiedImage,
  verifyAdminToken,
};
