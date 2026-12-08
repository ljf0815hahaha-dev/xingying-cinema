/**
 * 模块职责：红牛资源帮助中心每日自动挖掘与域名自愈同步器。
 * 逻辑：
 *   1. 抓取红牛帮助页（hongniuzy.vip / hongniuzy.tv / hongniuzy.com 等多个发布入口）
 *   2. 正则提取所有最新 /api.php/provide/vod 采集域名与 P2P/m3u8 解析接口
 *   3. 并行健康探测所有候选 API 域名，按真实耗时排序
 *   4. 落盘至 CACHE_DIR/hongniu_sources.json 并热更新 config.UPSTREAM_B（免重启）
 *
 * 导出：syncHongniu(), loadSavedHongniu(), startDailySync()
 * 依赖：node:fs, node:path, ../config.js, ../infra/http.js, ../infra/logger.js
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { config } = require("../config.js");
const http = require("../infra/http.js");
const { createLogger } = require("../infra/logger.js");

const log = createLogger("hongniu-sync");

const HELP_PAGES = [
  "https://hongniuzy.vip/index.php/help",
  "https://hongniuzy.tv/index.php/help",
  "https://hongniuzy.com/index.php/help",
  "https://hongniuzy.net/index.php/help",
];

const SEED_API_HOSTS = [
  "www.hongniuzy2.com",
  "www.hongniuzy3.com",
  "cj.hongniuzy1.com",
];

const SAVE_FILE = () => path.join(config.CACHE_DIR, "hongniu_sources.json");
const DAILY_MS = 24 * 60 * 60 * 1000;

/**
 * 启动时读取上次每日同步保存的红牛可用源并应用到 config.UPSTREAM_B。
 * @returns {object|null}
 */
function loadSavedHongniu() {
  try {
    const fp = SAVE_FILE();
    if (!fs.existsSync(fp)) return null;
    const saved = JSON.parse(fs.readFileSync(fp, "utf8"));
    if (saved && saved.bestHost) {
      applyBestHost(saved.bestHost);
      log.info(`已加载本地红牛源缓存: ${saved.bestHost}`);
      return saved;
    }
  } catch (err) {
    log.debug(`读取红牛源缓存失败: ${err.message}`);
  }
  return null;
}

/**
 * 将最优可用红牛域名热更新到 config.UPSTREAM_B。
 * @param {string} host
 */
function applyBestHost(host) {
  if (!host) return;
  config.UPSTREAM_B = [
    { name: "红牛", host, ref: `https://${host}/` },
  ];
}

/**
 * 探测单个红牛 API 域名是否可用。
 * @param {string} host
 */
async function probeApiHost(host) {
  const start = Date.now();
  try {
    const res = await http.request(`https://${host}/api.php/provide/vod/?ac=list`, {
      headers: { Accept: "application/json", Referer: `https://${host}/` },
      timeoutMs: 8000,
      retries: 0,
    });
    const j = JSON.parse(res.body);
    const ok = Boolean(j && (j.total > 0 || Array.isArray(j.list)));
    return { host, ok, ms: Date.now() - start, total: Number(j.total) || 0 };
  } catch (err) {
    return { host, ok: false, ms: Date.now() - start, error: err.message };
  }
}

/**
 * 执行一次完整的红牛帮助页挖掘 + 健康测速 + 热更新。
 * @returns {Promise<object>}
 */
async function syncHongniu() {
  const apiHosts = new Set(SEED_API_HOSTS);
  const parsers = new Set();
  const portals = new Set();
  let fetchedFrom = null;

  for (const helpUrl of HELP_PAGES) {
    try {
      const res = await http.request(helpUrl, { timeoutMs: 10000, retries: 0 });
      if (res.status !== 200 || !res.body) continue;
      fetchedFrom = helpUrl;
      const urls = res.body.match(/https?:\/\/[a-zA-Z0-9._\-\/:?=&%]+/g) || [];
      for (const raw of urls) {
        try {
          const u = new URL(raw);
          if (/\/api\.php\/provide\/+vod/i.test(u.pathname)) {
            apiHosts.add(u.hostname.toLowerCase());
          } else if (/jiexi|m3u8\.php|\?url=/i.test(raw)) {
            parsers.add(raw);
          } else if (/hongniu/i.test(u.hostname) && (u.pathname === "/" || u.pathname === "")) {
            portals.add(u.origin);
          }
        } catch {}
      }
      break;
    } catch (err) {
      log.debug(`红牛帮助页不可达 (${helpUrl}): ${err.message}`);
    }
  }

  const probes = await Promise.all([...apiHosts].map((h) => probeApiHost(h)));
  const alive = probes.filter((p) => p.ok).sort((a, b) => a.ms - b.ms);
  const bestHost = alive.length ? alive[0].host : SEED_API_HOSTS[0];

  applyBestHost(bestHost);

  const report = {
    updatedAt: new Date().toISOString(),
    fetchedFrom,
    bestHost,
    alive,
    dead: probes.filter((p) => !p.ok),
    parsers: [...parsers],
    portals: [...portals],
  };

  try {
    fs.mkdirSync(config.CACHE_DIR, { recursive: true });
    fs.writeFileSync(SAVE_FILE(), JSON.stringify(report, null, 2), "utf8");
  } catch (err) {
    log.warn(`写入红牛源报告失败: ${err.message}`);
  }

  log.info("红牛资源接口每日同步完成", {
    bestHost,
    aliveCount: alive.length,
    parsersCount: report.parsers.length,
  });
  return report;
}

/**
 * 启动进程内 24 小时定时同步任务。
 */
function startDailySync() {
  loadSavedHongniu();
  const timer = setInterval(() => {
    syncHongniu().catch((err) => log.warn(`红牛定时同步异常: ${err.message}`));
  }, DAILY_MS);
  timer.unref();
  return timer;
}

module.exports = {
  syncHongniu,
  loadSavedHongniu,
  startDailySync,
};
