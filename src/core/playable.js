/**
 * 模块职责：播放地址可播性验证与深度链路诊断（按 CODEX_SPEC.md §7.3）。
 * 特性：
 *   - verifyDirect(url): Range 探测前 1KB，识别 #EXTM3U / 0x47 (MPEG-TS) / ftyp (MP4)，
 *     将 HTTP 403 单独标记为「地域封锁」
 *   - deepVerify(playUrl, referer): 完整链路 share页 -> m3u8 -> 子m3u8 -> 分片（最多下钻 3 层），
 *     输出每一步详情 steps[]，用于 /diagnose 与 /admin/playrate
 *   - measurePlayrate(opts): 遍历 MacCMS 上游源跑端到端可播率抽样
 *
 * 导出：
 *   - verifyDirect(url, opts)
 *   - deepVerify(playUrl, referer, opts)
 *   - measurePlayrate(opts)
 *   - sniffMediaBuffer(buf)
 *
 * 依赖：../config.js, ../infra/http.js, ../infra/logger.js, ../upstream/maccms.js
 */
"use strict";

const { config } = require("../config.js");
const http = require("../infra/http.js");
const { createLogger } = require("../infra/logger.js");
const maccms = require("../upstream/maccms.js");

const log = createLogger("playable");

const M3U8_MAGIC = "#EXTM3U";
const TS_SYNC_BYTE = 0x47;
const MP4_BOX_TYPE = "ftyp";
const GEO_BLOCKED_STATUS = 403;
const NOT_FOUND_STATUS = 404;

/**
 * 嗅探媒体字节头（前 1KB 足够）。
 * @param {Buffer} buf 字节缓冲区
 * @returns {"m3u8"|"TS"|"MP4"|null}
 */
function sniffMediaBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return null;
  if (buf.length >= M3U8_MAGIC.length && buf.toString("utf8", 0, M3U8_MAGIC.length) === M3U8_MAGIC) {
    return "m3u8";
  }
  if (buf[0] === TS_SYNC_BYTE) {
    return "TS";
  }
  if (buf.length >= 8 && buf.subarray(4, 8).toString("ascii") === MP4_BOX_TYPE) {
    return "MP4";
  }
  return null;
}

/**
 * 直连播放地址验证（CODEX_SPEC.md §7.3）：
 * 发送 Range: bytes=0-1023 请求，判断是否为真实媒体流。
 *
 * @param {string} url 待验证地址
 * @param {{ referer?: string, timeoutMs?: number, requester?: Function }} [opts]
 * @returns {Promise<{ ok: boolean, type: string|null, reason: string, status?: number, geoBlocked?: boolean }>}
 */
async function verifyDirect(url, opts = {}) {
  if (!url || typeof url !== "string") {
    return { ok: false, type: null, reason: "空播放地址" };
  }

  const doRequest = opts.requester || http.request;
  const headers = {
    Range: `bytes=0-${config.PLAYABLE.directRangeEnd}`,
    ...(opts.referer ? { Referer: opts.referer } : {}),
  };

  try {
    const res = await doRequest(url, {
      headers,
      timeoutMs: opts.timeoutMs || config.PLAYABLE.verifyTimeoutMs,
      retries: 0,
      binary: true,
    });

    if (res.status === GEO_BLOCKED_STATUS) {
      return { ok: false, type: null, reason: "403 地域封锁", status: res.status, geoBlocked: true };
    }
    if (res.status === NOT_FOUND_STATUS) {
      return { ok: false, type: null, reason: "404 资源不存在", status: res.status, geoBlocked: false };
    }

    const mediaType = sniffMediaBuffer(res.buf);
    if (mediaType) {
      return { ok: true, type: mediaType, reason: "可播", status: res.status, geoBlocked: false };
    }

    return {
      ok: false,
      type: null,
      reason: `HTTP ${res.status} 非媒体内容`,
      status: res.status,
      geoBlocked: false,
    };
  } catch (err) {
    return {
      ok: false,
      type: null,
      reason: err.code || err.kind || err.message || "网络不可达",
      geoBlocked: false,
    };
  }
}

/**
 * 深度链路验证：share页 -> m3u8 -> 子m3u8 -> 分片（最多下钻 3 层）。
 *
 * @param {string} playUrl 初始播放地址
 * @param {string|null} [referer] 可选 Referer
 * @param {{ timeoutMs?: number, requester?: Function }} [opts]
 * @returns {Promise<{ ok: boolean, at: string, type: string|null, reason: string, geoBlocked: boolean, steps: Array<object> }>}
 */
async function deepVerify(playUrl, referer = null, opts = {}) {
  const steps = [];
  if (!playUrl || typeof playUrl !== "string") {
    return { ok: false, at: "init", type: null, reason: "空播放地址", geoBlocked: false, steps };
  }

  const doRequest = opts.requester || http.request;
  const timeoutMs = opts.timeoutMs || config.PLAYABLE.deepTimeoutMs;
  const maxDepth = config.PLAYABLE.maxDepth;
  const baseHeaders = referer ? { Referer: referer } : {};

  let currentUrl = playUrl;

  // 1. 处理 /share/ 短链页
  if (/\/share\//i.test(currentUrl)) {
    try {
      const shareRes = await doRequest(currentUrl, { headers: baseHeaders, timeoutMs, retries: 0 });
      const step = { step: "share页", url: currentUrl, status: shareRes.status, ms: shareRes.ms, ok: false };
      if (shareRes.status === GEO_BLOCKED_STATUS) {
        step.reason = "403 地域封锁";
        steps.push(step);
        return { ok: false, at: "share页", type: null, reason: step.reason, geoBlocked: true, steps };
      }
      if (shareRes.status === NOT_FOUND_STATUS) {
        step.reason = "404 路径失效";
        steps.push(step);
        return { ok: false, at: "share页", type: null, reason: step.reason, geoBlocked: false, steps };
      }
      const match = shareRes.body.match(/["']([^"']*\.m3u8[^"']*)["']/);
      if (!match) {
        step.reason = "未提取到 m3u8 地址";
        steps.push(step);
        return { ok: false, at: "share页", type: null, reason: step.reason, geoBlocked: false, steps };
      }
      currentUrl = match[1].startsWith("http") ? match[1] : new URL(match[1], currentUrl).toString();
      step.ok = true;
      step.extracted = currentUrl;
      steps.push(step);
    } catch (err) {
      steps.push({ step: "share页", url: currentUrl, ok: false, reason: err.message });
      return { ok: false, at: "share页", type: null, reason: err.message, geoBlocked: false, steps };
    }
  }

  // 2. 请求主 m3u8（或直连 MP4/TS）
  let manifestText = "";
  let manifestBase = "";
  try {
    const firstRes = await doRequest(currentUrl, {
      headers: { ...baseHeaders, Range: `bytes=0-${config.PLAYABLE.segmentRangeEnd}` },
      timeoutMs,
      retries: 0,
    });
    const step = { step: "m3u8", url: currentUrl, status: firstRes.status, ms: firstRes.ms, ok: false };

    if (firstRes.status === GEO_BLOCKED_STATUS) {
      step.reason = "403 地域封锁";
      steps.push(step);
      return { ok: false, at: "m3u8", type: null, reason: step.reason, geoBlocked: true, steps };
    }

    const mediaType = sniffMediaBuffer(firstRes.buf);
    if (mediaType === "MP4" || mediaType === "TS") {
      step.ok = true;
      step.type = mediaType;
      steps.push(step);
      return { ok: true, at: "直连媒体", type: mediaType, reason: "可播", geoBlocked: false, steps };
    }

    if (mediaType !== "m3u8") {
      step.reason = `HTTP ${firstRes.status} 非 m3u8 内容`;
      steps.push(step);
      return { ok: false, at: "m3u8", type: null, reason: step.reason, geoBlocked: false, steps };
    }

    // 如果是 m3u8 且可能被 Range 截断，拉取完整清单以正确提取分片
    let fullRes = firstRes;
    if (firstRes.status === 206) {
      fullRes = await doRequest(currentUrl, { headers: baseHeaders, timeoutMs, retries: 0 });
    }
    manifestText = fullRes.body;
    manifestBase = currentUrl.slice(0, currentUrl.lastIndexOf("/") + 1);
    step.ok = true;
    step.type = "m3u8";
    steps.push(step);
  } catch (err) {
    steps.push({ step: "m3u8", url: currentUrl, ok: false, reason: err.message });
    return { ok: false, at: "m3u8", type: null, reason: err.message, geoBlocked: false, steps };
  }

  // 3. 逐层下钻子 m3u8 直到分片（最多 maxDepth 层）
  for (let depth = 0; depth < maxDepth; depth++) {
    const lines = manifestText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));

    if (lines.length === 0) {
      steps.push({ step: "解析分片", ok: false, reason: "m3u8 清单无有效分片" });
      return { ok: false, at: "无分片", type: null, reason: "m3u8 清单无有效分片", geoBlocked: false, steps };
    }

    const nextUrl = /^https?:\/\//i.test(lines[0])
      ? lines[0]
      : new URL(lines[0], manifestBase).toString();

    if (/\.m3u8(\?|$)/i.test(nextUrl)) {
      try {
        const subRes = await doRequest(nextUrl, { headers: baseHeaders, timeoutMs, retries: 0 });
        const step = { step: `子m3u8#${depth + 1}`, url: nextUrl, status: subRes.status, ms: subRes.ms, ok: false };
        if (subRes.status === GEO_BLOCKED_STATUS) {
          step.reason = "403 地域封锁";
          steps.push(step);
          return { ok: false, at: "子m3u8", type: null, reason: step.reason, geoBlocked: true, steps };
        }
        if (sniffMediaBuffer(subRes.buf) !== "m3u8") {
          step.reason = `HTTP ${subRes.status} 非合法子 m3u8`;
          steps.push(step);
          return { ok: false, at: "子m3u8", type: null, reason: step.reason, geoBlocked: false, steps };
        }
        step.ok = true;
        steps.push(step);
        manifestText = subRes.body;
        manifestBase = nextUrl.slice(0, nextUrl.lastIndexOf("/") + 1);
        continue;
      } catch (err) {
        steps.push({ step: `子m3u8#${depth + 1}`, url: nextUrl, ok: false, reason: err.message });
        return { ok: false, at: "子m3u8", type: null, reason: err.message, geoBlocked: false, steps };
      }
    }

    // 探测首个分片
    try {
      const segRes = await doRequest(nextUrl, {
        headers: { ...baseHeaders, Range: `bytes=0-${config.PLAYABLE.segmentRangeEnd}` },
        timeoutMs,
        retries: 0,
        binary: true,
      });
      const step = { step: "分片", url: nextUrl, status: segRes.status, ms: segRes.ms, ok: false };
      if (segRes.status === GEO_BLOCKED_STATUS) {
        step.reason = "403 地域封锁";
        steps.push(step);
        return { ok: false, at: "分片", type: null, reason: step.reason, geoBlocked: true, steps };
      }
      const segType = sniffMediaBuffer(segRes.buf);
      if (segType === "TS" || segType === "MP4") {
        step.ok = true;
        step.type = segType;
        steps.push(step);
        return { ok: true, at: "分片", type: segType, reason: "可播", geoBlocked: false, steps };
      }
      const hexHead = segRes.buf.subarray(0, 4).toString("hex");
      step.reason = `HTTP ${segRes.status} 非媒体分片 (首字节 ${hexHead || "empty"})`;
      steps.push(step);
      return { ok: false, at: "分片", type: null, reason: step.reason, geoBlocked: false, steps };
    } catch (err) {
      steps.push({ step: "分片", url: nextUrl, ok: false, reason: err.message });
      return { ok: false, at: "分片", type: null, reason: err.message, geoBlocked: false, steps };
    }
  }

  return { ok: false, at: "层级过深", type: null, reason: `超过最大下钻层数 (${maxDepth})`, geoBlocked: false, steps };
}

/**
 * 端到端测量所有 MacCMS 源（或指定源）的可播率（用于 /admin/playrate 与 CLI playrate）。
 * @param {{ all?: boolean, source?: string, samples?: number }} [opts]
 * @returns {Promise<{ at: string, samplesPerSource: number, sources: Array<object>, summary: object }>}
 */
async function measurePlayrate(opts = {}) {
  const samples = Math.max(1, Number(opts.samples) || config.PLAYABLE.defaultPlayrateSamples);
  let targetSources;
  if (opts.source) {
    targetSources = [maccms.resolveSource(opts.source)];
  } else {
    targetSources = maccms.getSources();
  }

  const results = [];
  for (const src of targetSources) {
    const report = {
      name: src.name,
      host: src.host,
      tested: 0,
      ok: 0,
      geoBlocked: 0,
      ratePercent: 0,
      failAt: {},
      samples: [],
    };

    try {
      const page = await maccms.list(src, { pg: 1 });
      for (const vod of page.items) {
        if (report.tested >= samples) break;
        const groups = maccms.parsePlay(vod);
        const firstGroup = groups[0];
        const firstEp = firstGroup && firstGroup.episodes[0];
        if (!firstEp) continue;

        report.tested++;
        const check = await deepVerify(firstEp.url, src.ref || null);
        if (check.ok) report.ok++;
        if (check.geoBlocked) report.geoBlocked++;
        const bucket = check.ok ? "OK" : check.at;
        report.failAt[bucket] = (report.failAt[bucket] || 0) + 1;
        report.samples.push({
          vodId: vod.vod_id,
          name: vod.vod_name,
          from: firstGroup.from,
          ok: check.ok,
          at: check.at,
          type: check.type,
          reason: check.reason,
        });
      }
      report.ratePercent = report.tested > 0 ? Number(((report.ok / report.tested) * 100).toFixed(1)) : 0;
    } catch (err) {
      log.warn(`可播率测试失败 (${src.name}): ${err.message}`);
      report.error = err.message;
    }
    results.push(report);
  }

  const totalTested = results.reduce((acc, r) => acc + r.tested, 0);
  const totalOk = results.reduce((acc, r) => acc + r.ok, 0);
  const totalGeo = results.reduce((acc, r) => acc + r.geoBlocked, 0);

  return {
    at: new Date().toISOString(),
    samplesPerSource: samples,
    sources: results,
    summary: {
      tested: totalTested,
      ok: totalOk,
      geoBlocked: totalGeo,
      overallRatePercent: totalTested > 0 ? Number(((totalOk / totalTested) * 100).toFixed(1)) : 0,
    },
  };
}

module.exports = {
  verifyDirect,
  deepVerify,
  measurePlayrate,
  sniffMediaBuffer,
};
