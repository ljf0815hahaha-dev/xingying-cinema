/**
 * 模块职责：抢跑起播引擎（HTTP/2 并发解码 + media.js 防占位图/AES-128 校验 + 分片预取 + 列表预取）。
 * 导出：PlayFast, LINE_PRIORITY, LINE_LABEL, DEAD_LINES
 * 依赖：../upstream/dduotv.js, ../core/media.js, ./fast.js, ./decodefast.js
 */
"use strict";

const http = require("http");
const https = require("https");
const dduotv = require("../upstream/dduotv.js");
const { MEDIA, detectMediaType, verifyHls, playerHint } = require("../core/media.js");
const { H2Pool } = require("./fast.js");
const { DecodeFast } = require("./decodefast.js");

const now = () => Number(process.hrtime.bigint() / 1000n) / 1000;

/** 线路优先级（越大越优先） */
const LINE_PRIORITY = {
  zijianm3u8: 100, // ZJ4K（质量最好，解码较慢）
  qsvip: 90,       // 青山蓝光（解码快）
  mgtv: 85,        // 芒果
  bilibili: 85,    // B站
  qq: 85,          // 腾讯
  BBA: 80,         // BB蓝光（常给 MP4 直链）
  PAN1: 35,        // PO蓝光（HTTP 混合内容，需代理）
  NBY: 20,         // NB蓝光（多为占位二维码）
  CO4K: 1,         // APP 专享，必失败
};

const LINE_LABEL = {
  PAN1: "PO蓝光",
  zijianm3u8: "ZJ4K",
  CO4K: "CO4K",
  NBY: "NB蓝光",
  qsvip: "青山蓝光",
  BBA: "BB蓝光",
  qiyi: "奇艺",
  bilibili: "bilibili",
  youku: "优酷",
  qq: "腾讯",
  mgtv: "芒果",
  co: "CO蓝光",
};

/** 已知必失败的 APP 专享线路，直接跳过 */
const DEAD_LINES = new Set(["CO4K"]);

class PlayFast {
  constructor(fastClient, { maxPrefetchSegs = 2, segTTL = 240000 } = {}) {
    this.c = fastClient;
    this.dec = new DecodeFast(fastClient);
    this.maxPrefetchSegs = maxPrefetchSegs;
    this.segTTL = segTTL;
    this.segCache = new Map();
    this.verifyCache = new Map();
    this.pools = new Map(); // host -> H2Pool
    this.stats = { resolves: 0, firstWin: 0, segPrefetched: 0, segHits: 0 };
  }

  getPool(host) {
    if (host === this.c.host) return this.c.pool;
    let p = this.pools.get(host);
    if (!p) {
      p = new H2Pool(host);
      this.pools.set(host, p);
    }
    return p;
  }

  async fetchExternal(url, { headers = {}, timeout = 12000 } = {}) {
    const u = new URL(url);
    const h = { referer: `${u.protocol}//${u.host}/`, ...headers };
    if (u.protocol === "https:") {
      try {
        return await this.getPool(u.hostname).request(u.pathname + (u.search || ""), { headers: h, timeout });
      } catch {
        // 某些 CDN 不支持 H2，回退 H1
      }
    }
    return this._http1(u, h, timeout);
  }

  _http1(u, headers, timeout) {
    const mod = u.protocol === "https:" ? https : http;
    return new Promise((resolve) => {
      const t0 = now();
      const q = mod.request(
        {
          hostname: u.hostname,
          port: u.port || (u.protocol === "https:" ? 443 : 80),
          path: u.pathname + (u.search || ""),
          method: "GET",
          headers: { "user-agent": "Mozilla/5.0", "accept-encoding": "identity", ...headers },
          timeout,
          rejectUnauthorized: false,
        },
        (s) => {
          const ch = [];
          s.on("data", (c) => ch.push(c));
          s.on("end", () => {
            const buf = Buffer.concat(ch);
            resolve({ status: s.statusCode, buf, text: buf.toString("utf8"), ms: now() - t0 });
          });
        }
      );
      q.on("error", () => resolve(null));
      q.on("timeout", () => { q.destroy(); resolve(null); });
      q.end();
    });
  }

  /* ---------------- 分片内存缓存（供 /proxy 命中秒吐） ---------------- */
  segGet(url) {
    const e = this.segCache.get(url);
    if (e && e.exp > Date.now()) {
      this.stats.segHits++;
      return e;
    }
    if (e) this.segCache.delete(url);
    return null;
  }

  segSet(url, buf, ct) {
    if (this.segCache.size > 300) this.segCache.delete(this.segCache.keys().next().value);
    this.segCache.set(url, { buf, ct, exp: Date.now() + this.segTTL });
  }

  /* ---------------- 媒体校验（严格复用 media.js，拦截占位图 + 支持 AES-128） ---------------- */
  async verifyStream(streamUrl) {
    const hit = this.verifyCache.get(streamUrl);
    if (hit && hit.exp > Date.now()) return hit.v;

    const det = await detectMediaType(streamUrl, { timeout: 10000 });
    if (!det.ok) {
      return { ok: false, reason: det.reason, det };
    }

    let hls = null;
    let segmentUrls = [];
    if (det.type === MEDIA.HLS) {
      hls = await verifyHls(streamUrl);
      if (!hls.ok) {
        return { ok: false, reason: hls.reason, det, hls };
      }
      // 顺手提取前几个分片地址供后台预取
      try {
        const r = await this.fetchExternal(streamUrl, { timeout: 8000 });
        if (r && r.text && r.text.startsWith("#EXTM3U")) {
          const base = streamUrl.slice(0, streamUrl.lastIndexOf("/") + 1);
          const lines = r.text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
          segmentUrls = lines
            .filter((l) => !/\.m3u8(\?|$)/i.test(l))
            .slice(0, this.maxPrefetchSegs)
            .map((l) => (/^https?:/.test(l) ? l : new URL(l, base).toString()));
        }
      } catch {}
    }

    const hint = playerHint(det);
    const out = {
      ok: true,
      det,
      hls,
      hint,
      type: det.type,
      player: hint.player,
      playerNote: hint.note,
      contentType: det.contentType,
      isMixedContent: det.isMixedContent,
      segments: hls ? hls.segments : null,
      encrypted: hls ? Boolean(hls.encrypted) : false,
      segmentUrls,
    };

    if (this.verifyCache.size > 300) this.verifyCache.delete(this.verifyCache.keys().next().value);
    this.verifyCache.set(streamUrl, { v: out, exp: Date.now() + 90000 });
    return out;
  }

  async prefetchSegments(segmentUrls) {
    if (!Array.isArray(segmentUrls) || !segmentUrls.length) return 0;
    let got = 0;
    await Promise.allSettled(
      segmentUrls.slice(0, this.maxPrefetchSegs).map(async (u) => {
        if (this.segGet(u)) { got++; return; }
        const r = await this.fetchExternal(u, { timeout: 10000 });
        if (r && r.status === 200 && r.buf && r.buf.length > 1024 && r.buf.length < 4 * 1024 * 1024) {
          this.segSet(u, r.buf, "video/mp2t");
          this.stats.segPrefetched++;
          got++;
        }
      })
    );
    return got;
  }

  /* ---------------- 抢跑解码（谁先验证通过谁赢） ---------------- */
  async raceDecode(candidates) {
    if (!candidates.length) return { winner: null, attempts: [] };

    const attempts = [];
    return new Promise((resolve) => {
      let settled = false;
      let remaining = candidates.length;
      const t0 = now();

      const markFail = (source, msg) => {
        attempts.push({ source, ok: false, msg });
        remaining--;
        if (!settled && remaining === 0) {
          settled = true;
          resolve({ winner: null, attempts });
        }
      };

      candidates.forEach((cand) => {
        this.dec
          .resolvePlay(cand, cand.episode)
          .then(async (r) => {
            if (!r || !r.m3u8 || !/^https?:\/\//.test(r.m3u8)) {
              return markFail(cand.source, (r && r.msg) || "解码失败");
            }
            const info = await this.verifyStream(r.m3u8);
            if (!info.ok) {
              return markFail(cand.source, info.reason || "媒体校验失败");
            }
            attempts.push({ source: cand.source, ok: true, type: info.type });
            if (!settled) {
              settled = true;
              this.stats.firstWin++;
              resolve({
                winner: {
                  source: cand.source,
                  label: LINE_LABEL[cand.source] || cand.sourceName || cand.source,
                  episodeTitle: cand.episode.title,
                  m3u8: r.m3u8,
                  info,
                  decodeMs: Math.round(now() - t0),
                },
                attempts,
              });
            }
            remaining--;
          })
          .catch((e) => markFail(cand.source, e.message));
      });
    });
  }

  /* ---------------- 主解析流程 ---------------- */
  async resolve(rawId, { episode = 1, source = null, prefetch = true } = {}) {
    const t0 = now();
    const vodId = String(rawId || "").replace(/^dd:/, "").trim();
    const timings = {};
    this.stats.resolves++;

    const tD = now();
    const d = await this.c.detail(vodId);
    timings.detail = Math.round(now() - tD);

    const v = d.json && d.json.data && d.json.data[0];
    if (!v) return { ok: false, error: "影片不存在", ms: Math.round(now() - t0), timings };

    let play = dduotv.parsePlay(v.vod_play_from, v.vod_play_url, d.json.vodplayer);
    if (!play.length) return { ok: false, error: "无线路", ms: Math.round(now() - t0), timings };

    if (source) {
      play = play.filter((p) => p.source === source);
    } else {
      play = play.filter((p) => !DEAD_LINES.has(p.source));
      play.sort((a, b) => (LINE_PRIORITY[b.source] ?? 50) - (LINE_PRIORITY[a.source] ?? 50));
    }

    const candidates = play
      .map((p) => ({
        ...p,
        episode: p.episodes[episode - 1] || p.episodes[0],
      }))
      .filter((p) => p.episode);

    if (!candidates.length) {
      return { ok: false, error: source ? `线路 ${source} 不存在` : "该集无可用线路", ms: Math.round(now() - t0), timings };
    }

    const tDec = now();
    const { winner, attempts } = await this.raceDecode(candidates);
    timings.decode = Math.round(now() - tDec);

    if (!winner) {
      // 未指定线路时尝试站外 aggregate 池兜底
      if (!source) {
        try {
          const agg = await this.c.aggregate({ vod_id: vodId });
          const pool = (agg.json && Array.isArray(agg.json.data) && agg.json.data) || [];
          const aggCands = [];
          for (const item of pool) {
            const parsed = dduotv.parsePlay(item.vod_play_from, item.vod_play_url, [
              { from: item.vod_play_from, show: item.site_name, sort: item.sort, decode_status: item.decode_status },
            ]);
            for (const s of parsed) {
              const ep = s.episodes[episode - 1] || s.episodes[0];
              if (ep) aggCands.push({ ...s, episode: ep });
            }
          }
          if (aggCands.length) {
            const aggRes = await this.raceDecode(aggCands);
            if (aggRes.winner) {
              const info = aggRes.winner.info;
              if (prefetch && info.segmentUrls.length) {
                this.prefetchSegments(info.segmentUrls).catch(() => {});
              }
              return {
                ok: true,
                vodId,
                episode: aggRes.winner.episodeTitle,
                name: v.vod_name,
                m3u8: aggRes.winner.m3u8,
                source: aggRes.winner.source,
                label: aggRes.winner.label,
                type: info.type,
                player: info.player,
                playerNote: info.playerNote,
                contentType: info.contentType,
                isMixedContent: info.isMixedContent,
                segments: info.segments,
                encrypted: info.encrypted,
                viaAggregate: true,
                ms: Math.round(now() - t0),
                timings,
                attempts: [...attempts, ...aggRes.attempts],
              };
            }
          }
        } catch {}
      }

      const why = attempts[0] || {};
      return {
        ok: false,
        error: source ? `线路 ${source} 不可用` : "当前暂无可用 Web 播放线路",
        reason: why.msg || "解码或分片校验失败",
        ms: Math.round(now() - t0),
        timings,
        attempts,
      };
    }

    const info = winner.info;
    if (prefetch && info.segmentUrls.length) {
      this.prefetchSegments(info.segmentUrls).catch(() => {});
    }

    return {
      ok: true,
      vodId,
      episode: winner.episodeTitle,
      name: v.vod_name,
      m3u8: winner.m3u8,
      source: winner.source,
      label: winner.label,
      type: info.type,
      player: info.player,
      playerNote: info.playerNote,
      contentType: info.contentType,
      isMixedContent: info.isMixedContent,
      segments: info.segments,
      encrypted: info.encrypted,
      ms: Math.round(now() - t0),
      timings,
      attempts,
    };
  }

  async prefetch(vodId, opts = {}) {
    try {
      const r = await this.resolve(vodId, { ...opts, prefetch: true });
      return { vodId, ok: r.ok, ms: r.ms, source: r.source, type: r.type };
    } catch (e) {
      return { vodId, ok: false, error: e.message };
    }
  }

  async prefetchList(vodIds, { concurrency = 2, episode = 1 } = {}) {
    const out = [];
    const q = [...vodIds];
    await Promise.all(
      Array.from({ length: Math.min(concurrency, q.length) }, async () => {
        while (q.length) {
          const id = q.shift();
          if (id === undefined) break;
          out.push(await this.prefetch(id, { episode }));
        }
      })
    );
    return out;
  }

  statsReport() {
    const tot = this.stats.segHits + this.stats.segPrefetched;
    return {
      ...this.stats,
      decode: this.dec.stats,
      segCacheSize: this.segCache.size,
      segHitRate: tot ? `${((this.stats.segHits / tot) * 100).toFixed(1)}%` : "0%",
    };
  }
}

module.exports = { PlayFast, LINE_PRIORITY, LINE_LABEL, DEAD_LINES };
