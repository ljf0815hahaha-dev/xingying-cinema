/**
 * 模块职责：dduotv HTTP/2 极速通道（整合自 FAST_PATH 实测方案）。
 * 核心优化：
 *   1. HTTP/2 单会话多路复用（H2Pool，支持 100 并发流 + gzip）
 *   2. web-sign 磁盘缓存（CACHE_DIR/fast/sign.json，省去冷启 723ms）
 *   3. 三级缓存（内存 LRU 800 条 + 磁盘 JSON + SWR 后台刷新）
 *   4. 并发请求合流（同 key 只发一次网络请求）
 *
 * 导出：FastClient, H2Pool, FastCache, SignManager, EP, DOMAINS
 * 依赖：node:http2, node:zlib, node:fs, node:path, node:crypto, ../config.js
 */
"use strict";

const http2 = require("http2");
const zlib = require("zlib");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { config } = require("../config.js");

const UA = config.HEADERS["User-Agent"];
const DOMAINS = ["dduotv01.top", "dduotv.com", "323433ssdfd.top", "duoduotv.top"];
const FAST_CACHE_DIR = path.join(config.CACHE_DIR, "fast");
const now = () => Number(process.hrtime.bigint() / 1000n) / 1000;

fs.mkdirSync(FAST_CACHE_DIR, { recursive: true });

/* ============================================================
 * 1. HTTP/2 连接池
 * ============================================================ */
class H2Pool {
  constructor(host) {
    this.host = host;
    this.session = null;
    this.connecting = null;
    this.stats = { requests: 0, reused: 0, errors: 0, reconnects: 0 };
  }

  async connect() {
    if (this.session && !this.session.closed && !this.session.destroyed) {
      this.stats.reused++;
      return this.session;
    }
    if (this.connecting) return this.connecting;

    this.connecting = new Promise((resolve, reject) => {
      const s = http2.connect(`https://${this.host}`, {
        rejectUnauthorized: false,
        settings: { enablePush: false, initialWindowSize: 1 << 20 },
      });
      const onErr = (e) => {
        this.connecting = null;
        reject(e);
      };
      s.once("error", onErr);
      s.once("connect", () => {
        s.off("error", onErr);
        s.on("error", () => { this.session = null; });
        s.on("close", () => { this.session = null; });
        s.setTimeout(120000, () => { try { s.close(); } catch {} });
        this.session = s;
        this.connecting = null;
        this.stats.reconnects++;
        resolve(s);
      });
    });
    return this.connecting;
  }

  async warm() {
    const t0 = now();
    await this.connect();
    return now() - t0;
  }

  async request(pathname, { headers = {}, method = "GET", body = null, timeout = 20000 } = {}) {
    let session;
    try {
      session = await this.connect();
    } catch (e) {
      this.stats.errors++;
      throw e;
    }

    this.stats.requests++;
    return new Promise((resolve, reject) => {
      let req;
      try {
        req = session.request({
          ":path": pathname,
          ":method": method,
          "user-agent": UA,
          "accept-encoding": "gzip",
          ...headers,
        });
      } catch (e) {
        this.stats.errors++;
        return reject(e);
      }

      const t0 = now();
      let status = 0;
      let ttfb = 0;
      const chunks = [];
      let settled = false;
      const done = (v) => { if (!settled) { settled = true; resolve(v); } };
      const fail = (e) => { if (!settled) { settled = true; this.stats.errors++; reject(e); } };

      const timer = setTimeout(() => {
        try { req.close(); } catch {}
        fail(new Error("TIMEOUT"));
      }, timeout);

      req.on("response", (h) => { status = Number(h[":status"]); });
      req.on("data", (c) => {
        if (!ttfb) ttfb = now() - t0;
        chunks.push(c);
      });
      req.on("end", () => {
        clearTimeout(timer);
        let buf = Buffer.concat(chunks);
        const wireLen = buf.length;
        if (buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
          try { buf = zlib.gunzipSync(buf); } catch {}
        }
        done({
          status,
          buf,
          text: buf.toString("utf8"),
          ms: now() - t0,
          ttfb: ttfb || now() - t0,
          wire: wireLen,
          raw: buf.length,
        });
      });
      req.on("error", (e) => { clearTimeout(timer); fail(e); });
      req.end(body || undefined);
    });
  }

  close() {
    try { if (this.session) this.session.close(); } catch {}
    this.session = null;
  }
}

/* ============================================================
 * 2. 二级缓存：内存 LRU + 磁盘，支持 SWR + 合流
 * ============================================================ */
class FastCache {
  constructor({ memMax = 800, dir = FAST_CACHE_DIR } = {}) {
    this.mem = new Map();
    this.memMax = memMax;
    this.dir = dir;
    this.hits = { mem: 0, disk: 0, miss: 0, swr: 0 };
    this._pending = new Map();
  }

  _key(k) { return crypto.createHash("sha1").update(k).digest("hex").slice(0, 20); }
  _file(k) { return path.join(this.dir, `${this._key(k)}.json`); }

  get(key) {
    const m = this.mem.get(key);
    const t = Date.now();
    if (m && m.exp > t) { this.hits.mem++; return { v: m.v, fresh: true }; }
    if (m && m.stale > t) return { v: m.v, fresh: false, stale: true };

    try {
      const p = this._file(key);
      if (fs.existsSync(p)) {
        const d = JSON.parse(fs.readFileSync(p, "utf8"));
        if (d.exp > t) {
          this.mem.set(key, d);
          this.hits.disk++;
          return { v: d.v, fresh: true };
        }
        if (d.stale > t) {
          this.mem.set(key, d);
          return { v: d.v, fresh: false, stale: true };
        }
      }
    } catch {}
    this.hits.miss++;
    return null;
  }

  set(key, val, { ttl = 60000, stale = 600000 } = {}) {
    const t = Date.now();
    const entry = { v: val, exp: t + ttl, stale: t + ttl + stale, at: t };
    if (this.mem.size >= this.memMax) {
      const first = this.mem.keys().next().value;
      if (first) this.mem.delete(first);
    }
    this.mem.set(key, entry);
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(this._file(key), JSON.stringify(entry));
    } catch {}
  }

  _inflight(key, fetcher) {
    if (this._pending.has(key)) return this._pending.get(key);
    const p = Promise.resolve().then(fetcher).finally(() => this._pending.delete(key));
    this._pending.set(key, p);
    return p;
  }
}

/* ============================================================
 * 3. web-sign 磁盘缓存（6 小时有效，遇 456/458 强制刷新）
 * ============================================================ */
const SIGN_FILE = path.join(FAST_CACHE_DIR, "sign.json");

class SignManager {
  constructor(pool) {
    this.pool = pool;
    this.sign = null;
    this.exp = 0;
    this.refreshing = null;
  }

  loadFromDisk() {
    try {
      const d = JSON.parse(fs.readFileSync(SIGN_FILE, "utf8"));
      if (d.sign && d.exp > Date.now()) {
        this.sign = d.sign;
        this.exp = d.exp;
        return true;
      }
    } catch {}
    return false;
  }

  async fetchNew() {
    const t0 = now();
    const home = await this.pool.request("/");
    const m = home.text.match(/\/assets\/(index|main)[-.\w]*\.js/);
    if (!m) throw new Error("找不到入口 JS");
    const js = await this.pool.request(m[0]);
    const s = js.text.match(/["'](ddtv[a-z0-9]{10,})["']/);
    if (!s) throw new Error("入口 JS 里找不到 web-sign");

    this.sign = s[1];
    this.exp = Date.now() + 6 * 3600 * 1000;
    try {
      fs.mkdirSync(FAST_CACHE_DIR, { recursive: true });
      fs.writeFileSync(SIGN_FILE, JSON.stringify({ sign: this.sign, exp: this.exp }));
    } catch {}
    return { sign: this.sign, ms: now() - t0 };
  }

  async get(force = false) {
    if (!force && this.sign && this.exp > Date.now()) return this.sign;
    if (!force && this.loadFromDisk()) return this.sign;
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.fetchNew()
      .then((r) => { this.refreshing = null; return r.sign; })
      .catch((e) => {
        this.refreshing = null;
        if (!this.sign) return config.FALLBACK_CREDENTIALS.webSign;
        throw e;
      });
    return this.refreshing;
  }
}

/* ============================================================
 * 4. FastClient：对外主接口
 * ============================================================ */
const EP = {
  home: "/api.php/web/index/home",
  searchIndex: "/api.php/web/search/index",
  suggest: "/api.php/web/search/suggest",
  detail: "/api.php/web/vod/get_detail",
  aggregate: "/api.php/web/internal/search_aggregate",
  ranking: "/api.php/web/ranking/list",
  filter: "/api.php/web/filter/vod",
  feature: "/api.php/web/feature",
};

class FastClient {
  constructor({ host = DOMAINS[0] } = {}) {
    this.host = host;
    this.pool = new H2Pool(host);
    this.cache = new FastCache();
    this.sign = new SignManager(this.pool);
    this.ready = false;
    this.bootMs = 0;
  }

  async boot() {
    const t0 = now();
    this.sign.loadFromDisk();
    // 依次尝试候选域名，选第一个能快速建连 HTTP/2 的
    for (const cand of DOMAINS) {
      try {
        if (cand !== this.host) {
          this.pool.close();
          this.host = cand;
          this.pool = new H2Pool(cand);
          this.sign.pool = this.pool;
        }
        await this.pool.warm();
        break;
      } catch {
        continue;
      }
    }
    try { await this.sign.get(); } catch {}
    this.ready = true;
    this.bootMs = now() - t0;
    return { bootMs: Math.round(this.bootMs), host: this.host, sign: this.sign.sign, hasDiskSign: !!this.sign.sign };
  }

  async _rawApi(full) {
    const sign = await this.sign.get();
    let r = await this.pool.request(full, {
      headers: {
        "web-sign": sign,
        "x-client": config.FALLBACK_CREDENTIALS.xClient,
        referer: `https://${this.host}/`,
        origin: `https://${this.host}`,
      },
    });
    if (r.status === 456 || r.status === 458) {
      const freshSign = await this.sign.get(true);
      r = await this.pool.request(full, {
        headers: {
          "web-sign": freshSign,
          "x-client": config.FALLBACK_CREDENTIALS.xClient,
          referer: `https://${this.host}/`,
          origin: `https://${this.host}`,
        },
      });
    }
    let j = null;
    try { j = JSON.parse(r.text); } catch {}
    return { json: j, status: r.status, ms: r.ms, wire: r.wire, raw: r.raw };
  }

  async api(pathname, params = {}, { ttl = 60000, stale = 600000, bypass = false } = {}) {
    const qs = Object.entries(params)
      .filter(([, v]) => v !== undefined && v !== null && v !== "")
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join("&");
    const full = qs ? `${pathname}?${qs}` : pathname;
    const key = `api:${full}`;

    if (!bypass) {
      const hit = this.cache.get(key);
      if (hit && hit.fresh) return { ...hit.v, cached: "mem" };
      if (hit && hit.stale) {
        this.cache.hits.swr++;
        this._refresh(key, full, ttl, stale);
        return { ...hit.v, cached: "swr" };
      }
    }

    const v = await this.cache._inflight(key, () => this._rawApi(full));
    if (v.json && v.json.code === 200) {
      this.cache.set(key, v, { ttl, stale });
    }
    return { ...v, cached: "miss" };
  }

  _refresh(key, full, ttl, stale) {
    this.cache
      ._inflight(key, () => this._rawApi(full))
      .then((v) => {
        if (v.json && v.json.code === 200) this.cache.set(key, v, { ttl, stale });
      })
      .catch(() => {});
  }

  home(opts) { return this.api(EP.home, {}, { ttl: 300000, stale: 1800000, ...opts }); }
  detail(vodId, opts) { return this.api(EP.detail, { vod_id: vodId }, { ttl: 300000, stale: 1800000, ...opts }); }
  search(wd, page = 1, opts) { return this.api(EP.searchIndex, { wd, page }, { ttl: 120000, stale: 600000, ...opts }); }
  suggest(keyword, opts) { return this.api(EP.suggest, { keyword }, { ttl: 600000, stale: 3600000, ...opts }); }
  aggregate(params, opts) { return this.api(EP.aggregate, params, { ttl: 120000, stale: 600000, ...opts }); }
  ranking(opts) { return this.api(EP.ranking, {}, { ttl: 300000, stale: 1800000, ...opts }); }
  filter(params, opts) { return this.api(EP.filter, params, { ttl: 180000, stale: 900000, ...opts }); }
  feature(opts) { return this.api(EP.feature, {}, { ttl: 600000, stale: 3600000, ...opts }); }

  stats() {
    return {
      host: this.host,
      pool: this.pool.stats,
      cache: this.cache.hits,
      bootMs: Math.round(this.bootMs),
      signCached: !!this.sign.sign,
    };
  }

  close() { this.pool.close(); }
}

module.exports = { FastClient, H2Pool, FastCache, SignManager, EP, DOMAINS };
