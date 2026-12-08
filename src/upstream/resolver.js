/**
 * 模块职责：路线 A 域名自愈与凭据动态提取器（按 CODEX_SPEC.md §5）。
 * 四条发现路径：
 *   1. 发布页 js/config.js
 *   2. 存活节点 TLS 证书 SAN（node:tls）
 *   3. 种子池（config.SEED_DOMAINS）
 *   4. 同 IP 反查（stub，前三条全空时兜底预留）
 *
 * 特性：
 *   - 并发探测候选域名（单次超时 5s，并发上限 10）
 *   - 从活站点首页入口 JS 动态提取 web-sign / X-Client / wasm 路径
 *   - 结果缓存 30 分钟并持久化到 CACHE_DIR/domains.json（目录被删自动重建）
 *   - 支持手动 UPSTREAM_A 不可达或 456/458 时自动回退到全池发现并恢复
 *
 * 导出：
 *   - getBase(opts)
 *   - getTarget(opts)
 *   - refresh()
 *   - forceRefresh()
 *   - discover(opts)
 *   - extractCredentials(host)
 *   - probeHost(host, credentials)
 *   - fromLanding()
 *   - certSan(host, ip)
 *   - fromReverseIp()
 *   - readCache()
 *
 * 依赖：node:crypto, node:dns, node:fs, node:path, node:tls, ../config.js, ../infra/http.js, ../infra/logger.js
 */
"use strict";

const crypto = require("crypto");
const dns = require("dns").promises;
const fs = require("fs");
const path = require("path");
const tls = require("tls");
const { config } = require("../config.js");
const http = require("../infra/http.js");
const { createLogger } = require("../infra/logger.js");

const log = createLogger("resolver");

const CACHE_FILENAME = "domains.json";
const HTTPS_PORT = 443;
const SIGN_ERROR_STATUSES = new Set([456, 457, 458]);

let memoryCache = null;
let inflightDiscover = null;
let bypassConfiguredUpstream = false;

/**
 * 获取磁盘缓存文件路径。
 * @returns {string}
 */
function getCacheFilePath() {
  return path.join(config.CACHE_DIR, CACHE_FILENAME);
}

/**
 * 读取磁盘域名缓存。
 * @returns {object|null}
 */
function readCache() {
  try {
    const fp = getCacheFilePath();
    if (!fs.existsSync(fp)) return null;
    const data = JSON.parse(fs.readFileSync(fp, "utf8"));
    return data && typeof data === "object" ? data : null;
  } catch (err) {
    log.debug(`读取域名缓存失败: ${err.message}`);
    return null;
  }
}

/**
 * 写入磁盘域名缓存（自动确保 CACHE_DIR 存在）。
 * @param {object} payload 缓存对象
 */
function writeCache(payload) {
  try {
    fs.mkdirSync(config.CACHE_DIR, { recursive: true });
    fs.writeFileSync(getCacheFilePath(), JSON.stringify(payload, null, 2), "utf8");
  } catch (err) {
    log.warn(`写入域名缓存失败: ${err.message}`);
  }
}

/**
 * 带并发上限的异步映射工具。
 * @template T, R
 * @param {T[]} items 输入列表
 * @param {number} limit 最大并发数
 * @param {(item: T, index: number) => Promise<R>} worker 任务函数
 * @returns {Promise<R[]>}
 */
async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const count = Math.min(Math.max(1, limit), items.length);

  async function runWorker() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const runners = [];
  for (let i = 0; i < count; i++) runners.push(runWorker());
  await Promise.all(runners);
  return results;
}

/**
 * 从 URL 或 host 字符串提取纯主机名。
 * @param {string} raw
 * @returns {string}
 */
function extractHost(raw) {
  if (!raw) return "";
  const trimmed = String(raw).trim();
  if (!trimmed) return "";
  try {
    const u = /^https?:\/\//i.test(trimmed) ? new URL(trimmed) : new URL(`https://${trimmed}`);
    return u.hostname.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * 路径 1：从发布页 js/config.js 提取官方线路域名。
 * @returns {Promise<string[]>}
 */
async function fromLanding() {
  const url = `${config.LANDING_URL}/js/config.js`;
  try {
    const res = await http.request(url, {
      timeoutMs: config.RESOLVER.landingTimeoutMs,
      retries: 0,
    });
    if (res.status !== 200) {
      log.debug(`发布页返回非 200: ${res.status}`);
      return [];
    }
    const hosts = [...res.body.matchAll(/host:\s*['"]([^'"]+)['"]/g)]
      .map((m) => extractHost(m[1]))
      .filter(Boolean);
    log.debug("发布页发现域名", { count: hosts.length, hosts });
    return [...new Set(hosts)];
  } catch (err) {
    log.warn(`发布页域名发现失败 (${url}): ${err.message}`);
    return [];
  }
}

/**
 * 路径 2：通过 TLS 握手读取存活节点证书 SAN 中的同族域名。
 * @param {string} host 目标域名
 * @param {string} [ip] 已解析 IPv4 地址
 * @returns {Promise<string[]>}
 */
function certSan(host, ip) {
  const timeoutMs = config.RESOLVER.tlsTimeoutMs;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (list) => {
      if (settled) return;
      settled = true;
      resolve(list);
    };

    const socket = tls.connect(
      {
        host: ip || host,
        port: HTTPS_PORT,
        servername: host,
        ALPNProtocols: ["h2", "http/1.1"],
        timeout: timeoutMs,
      },
      () => {
        try {
          const cert = socket.getPeerCertificate() || {};
          const san = String(cert.subjectaltname || "")
            .split(/,\s*/)
            .map((entry) => entry.replace(/^DNS:/i, "").trim().toLowerCase())
            .filter((name) => name && !name.startsWith("*") && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(name));
          socket.end();
          finish([...new Set(san)]);
        } catch {
          socket.destroy();
          finish([]);
        }
      }
    );

    socket.once("error", () => {
      socket.destroy();
      finish([]);
    });
    socket.setTimeout(timeoutMs, () => {
      socket.destroy();
      finish([]);
    });
  });
}

/**
 * 路径 4：同 IP 反查（按规格书要求实现为 stub，前三条全空时预留）。
 * @param {string[]} [_ips] 已知 IP 列表
 * @returns {Promise<string[]>}
 */
async function fromReverseIp(_ips = []) {
  log.debug("同 IP 反查为 stub 实现，跳过");
  return [];
}

/**
 * 从活站点的首页入口 JS 动态提取凭据（web-sign / X-Client / wasm 路径）。
 * @param {string} host 存活站点域名
 * @returns {Promise<{ host: string, entry: string, webSign: string|null, xClient: string|null, wasm: string|null, apiPaths: string[], jsSha: string }|null>}
 */
async function extractCredentials(host) {
  const cleanHost = extractHost(host);
  if (!cleanHost) return null;
  const base = `https://${cleanHost}`;

  try {
    const home = await http.request(`${base}/`, {
      timeoutMs: config.RESOLVER.credsTimeoutMs,
      retries: 1,
    });
    const entryMatch = home.body.match(/src="(\/assets\/index-[A-Za-z0-9_\-]+\.js)"/);
    if (!entryMatch) {
      log.warn(`站点 ${cleanHost} 首页未匹配到入口 JS`);
      return null;
    }
    const entry = entryMatch[1];
    const jsRes = await http.request(`${base}${entry}`, {
      timeoutMs: config.RESOLVER.entryJsTimeoutMs,
      retries: 1,
    });
    const js = jsRes.body;

    const webSign =
      (js.match(/"web-sign"\s*=\s*"([^"]+)"/) || [])[1] ||
      (js.match(/web-sign"\]\s*=\s*"([^"]+)"/) || [])[1] ||
      (js.match(/["']web-sign["']\s*:\s*["']([^"']+)["']/) || [])[1] ||
      (js.match(/Me\s*=\s*"([A-Za-z0-9_\-]{12,64})"/) || [])[1] ||
      null;
    const xClient = (js.match(/"X-Client"\s*:\s*"([a-f0-9]{32})"/) || [])[1] || null;
    const wasm = (js.match(/(\/assets\/[A-Za-z0-9_\-]+\.wasm)/) || [])[1] || null;
    const apiPaths = [...new Set(js.match(/\/api\.php\/web\/[a-z_\/]+/g) || [])];
    const jsSha = crypto.createHash("sha256").update(js).digest("hex").slice(0, 12);

    log.info(`凭据提取完成 (${cleanHost})`, {
      hasWebSign: Boolean(webSign),
      hasXClient: Boolean(xClient),
      wasm,
      jsSha,
    });

    return { host: cleanHost, entry, webSign, xClient, wasm, apiPaths, jsSha };
  } catch (err) {
    log.warn(`提取凭据失败 (${cleanHost}): ${err.message}`);
    return null;
  }
}

/**
 * 探测单个候选域名的 API 健康度。
 * @param {string} host 候选域名
 * @param {{ xClient?: string, webSign?: string }} [credentials] 探测用凭据
 * @returns {Promise<{ host: string, ok: boolean, ms: number, status: number|null, code: number|null, msg: string|null, categories: number, needSign: boolean, err?: string }>}
 */
async function probeHost(host, credentials) {
  const base = `https://${host}`;
  const startMs = Date.now();
  const xClient = (credentials && credentials.xClient) || config.FALLBACK_CREDENTIALS.xClient;
  const webSign = (credentials && credentials.webSign) || config.FALLBACK_CREDENTIALS.webSign;

  try {
    const res = await http.request(`${base}/api.php/web/index/home`, {
      timeoutMs: config.RESOLVER.probeTimeoutMs,
      retries: 0,
      headers: {
        Accept: "application/json",
        "X-Client": xClient,
        "web-sign": webSign,
        Referer: `${base}/`,
        Origin: base,
      },
    });
    let json = null;
    try {
      json = JSON.parse(res.body);
    } catch {
      json = null;
    }

    const ok = Boolean(json && json.code === 200 && json.data);
    const needSign =
      SIGN_ERROR_STATUSES.has(res.status) ||
      Boolean(json && SIGN_ERROR_STATUSES.has(json.code));

    return {
      host,
      ok,
      ms: res.ms,
      status: res.status,
      code: json ? json.code : null,
      msg: json ? json.msg || null : null,
      categories: ok && Array.isArray(json.data.categories) ? json.data.categories.length : 0,
      needSign,
    };
  } catch (err) {
    return {
      host,
      ok: false,
      ms: Date.now() - startMs,
      status: err.status || null,
      code: null,
      msg: null,
      categories: 0,
      needSign: false,
      err: err.code || err.message,
    };
  }
}

/**
 * 执行完整域名发现流程：4 路径收集 → 并行健康探测（并发上限 10）→ 提取凭据 → 458 复测 → 持久化。
 * @param {{ force?: boolean }} [opts]
 * @returns {Promise<{ at: number, base: string|null, hosts: Array<{ host: string, ms: number }>, dead: Array<object>, credentials: object|null, landing: string }>}
 */
async function discover({ force = false } = {}) {
  const ttlMs = config.TTL.domains;

  if (!force) {
    if (memoryCache && memoryCache.base) {
      if (Date.now() - memoryCache.at >= ttlMs && !inflightDiscover) {
        // SWR：先 0ms 返回现有域名，后台静默刷新，不阻塞用户的 /detail 请求
        discover({ force: true }).catch(() => {});
      }
      return memoryCache;
    }
    const disk = readCache();
    if (disk && disk.base) {
      memoryCache = disk;
      if (Date.now() - disk.at >= ttlMs && !inflightDiscover) {
        discover({ force: true }).catch(() => {});
      }
      return disk;
    }
  }

  if (inflightDiscover) {
    return inflightDiscover;
  }

  inflightDiscover = (async () => {
    const candidates = new Set();

    // 路径 1：发布页
    const landingHosts = await fromLanding();
    landingHosts.forEach((h) => candidates.add(h));

    // 路径 3：种子池
    for (const h of config.SEED_DOMAINS) {
      const clean = extractHost(h);
      if (clean) candidates.add(clean);
    }

    // 路径 2：从任意可解析节点提取 TLS 证书 SAN
    for (const h of [...candidates]) {
      try {
        const ips = await dns.lookup(h, { all: true, family: 4 });
        if (!ips.length) continue;
        const san = await certSan(h, ips[0].address);
        if (san.length) {
          san.forEach((s) => candidates.add(s));
          log.debug(`TLS SAN 发现完成 (${h})`, { count: san.length });
          break;
        }
      } catch {
        // DNS 或 TLS 失败则尝试下一个候选
      }
    }

    // 路径 4：前三条全空时的兜底 stub
    if (candidates.size === 0) {
      const reverseHosts = await fromReverseIp();
      reverseHosts.forEach((h) => candidates.add(h));
    }

    const candList = [...candidates];
    log.info(`开始并行探测 ${candList.length} 个候选域名`, {
      concurrency: config.RESOLVER.probeConcurrency,
      timeoutMs: config.RESOLVER.probeTimeoutMs,
    });

    const firstPass = await mapWithConcurrency(
      candList,
      config.RESOLVER.probeConcurrency,
      (host) => probeHost(host)
    );

    const alive = firstPass.filter((r) => r.ok).sort((a, b) => a.ms - b.ms);
    const needSignList = firstPass.filter((r) => r.needSign).sort((a, b) => a.ms - b.ms);

    let credentials = null;
    // 优先从最快的存活站点取凭据（若首个首页超时，顺延尝试次快节点）；
    // 若全部返回 456/458（如 web-sign 已轮换或错误），从最快返回 456/458 的站点取凭据
    const credCandidates = alive.length > 0 ? alive.slice(0, 2) : needSignList.slice(0, 2);
    for (const cand of credCandidates) {
      const extracted = await extractCredentials(cand.host);
      if (extracted && extracted.webSign) {
        credentials = extracted;
        break;
      }
    }

    // 对返回 456/458 的站点用最新提取的凭据复测
    if (needSignList.length && credentials && credentials.webSign) {
      await mapWithConcurrency(
        needSignList,
        config.RESOLVER.probeConcurrency,
        async (item) => {
          const retried = await probeHost(item.host, credentials);
          const idx = firstPass.indexOf(item);
          if (idx >= 0) firstPass[idx] = retried;
        }
      );
    }

    const usable = firstPass.filter((r) => r.ok).sort((a, b) => a.ms - b.ms);
    const dead = firstPass
      .filter((r) => !r.ok)
      .map((r) => ({ host: r.host, status: r.status, code: r.code, err: r.err || r.msg || "unreachable" }));

    const payload = {
      at: Date.now(),
      base: usable.length ? `https://${usable[0].host}` : null,
      hosts: usable.map((r) => ({ host: r.host, ms: r.ms })),
      dead,
      credentials,
      landing: config.LANDING_URL,
    };

    memoryCache = payload;
    writeCache(payload);

    log.info("域名发现完成", {
      base: payload.base,
      usableCount: usable.length,
      deadCount: dead.length,
      webSignExtracted: Boolean(credentials && credentials.webSign),
    });

    return payload;
  })();

  try {
    return await inflightDiscover;
  } finally {
    inflightDiscover = null;
  }
}

/**
 * 归一化凭据对象，优先采用动态提取值，缺省才回退到配置兜底值。
 * @param {object|null} extracted
 * @returns {{ xClient: string, webSign: string, wasm: string|null }}
 */
function resolveCredentials(extracted) {
  return {
    xClient: (extracted && extracted.xClient) || config.FALLBACK_CREDENTIALS.xClient,
    webSign: (extracted && extracted.webSign) || config.FALLBACK_CREDENTIALS.webSign,
    wasm: (extracted && extracted.wasm) || null,
  };
}

/**
 * 获取当前生效的路线 A 目标（base + 动态凭据）。
 * 当配置了 UPSTREAM_A 且尚未失效时优先使用它；一旦外部触发 forceRefresh，
 * 将绕过失效的 UPSTREAM_A 并自动切换为发现池中最快的可用域名。
 *
 * @param {{ force?: boolean }} [opts]
 * @returns {Promise<{ base: string, creds: { xClient: string, webSign: string, wasm: string|null }, hosts: Array<object>, configured: boolean }>}
 * @throws {Error} 全部域名不可达时抛错
 */
async function getTarget({ force = false } = {}) {
  const configuredBase = String(config.UPSTREAM_A || "").trim().replace(/\/+$/, "");

  if (configuredBase && !force && !bypassConfiguredUpstream) {
    // 尽量复用已提取的凭据（若无则先用兜底，遇 456/458 会触发 forceRefresh 自动提取）
    const cachedCreds = memoryCache && memoryCache.credentials ? memoryCache.credentials : null;
    return {
      base: configuredBase,
      creds: resolveCredentials(cachedCreds),
      hosts: [{ host: extractHost(configuredBase), ms: 0 }],
      configured: true,
    };
  }

  if (force && configuredBase) {
    // 先探测配置的 UPSTREAM_A 是否只是凭据过期；若本身不可达则标记绕过，切自动发现
    const configuredHost = extractHost(configuredBase);
    const probe = configuredHost ? await probeHost(configuredHost) : { ok: false, needSign: false };
    if (probe.ok || probe.needSign) {
      const freshCreds = await extractCredentials(configuredHost);
      if (freshCreds && freshCreds.webSign) {
        const verified = await probeHost(configuredHost, freshCreds);
        if (verified.ok) {
          bypassConfiguredUpstream = false;
          memoryCache = {
            at: Date.now(),
            base: configuredBase,
            hosts: [{ host: configuredHost, ms: verified.ms }],
            dead: [],
            credentials: freshCreds,
            landing: config.LANDING_URL,
          };
          writeCache(memoryCache);
          return {
            base: configuredBase,
            creds: resolveCredentials(freshCreds),
            hosts: memoryCache.hosts,
            configured: true,
          };
        }
      }
    }
    log.warn(`配置的 UPSTREAM_A (${configuredBase}) 不可用，自动切换为多路径域名发现`);
    bypassConfiguredUpstream = true;
  }

  const discovered = await discover({ force });
  if (!discovered.base) {
    throw new Error("无可用路线 A 域名（发布页、证书 SAN 与种子池均不可达）");
  }

  return {
    base: discovered.base,
    creds: resolveCredentials(discovered.credentials),
    hosts: discovered.hosts || [],
    configured: false,
  };
}

/**
 * 获取当前最优路线 A 基址。
 * @param {{ force?: boolean }} [opts]
 * @returns {Promise<string>}
 */
async function getBase(opts = {}) {
  const target = await getTarget(opts);
  return target.base;
}

/**
 * 刷新域名与凭据缓存。
 * @returns {Promise<object>}
 */
async function refresh() {
  return forceRefresh();
}

/**
 * 强制重新发现域名并刷新凭据（清空内存缓存后重探）。
 * @returns {Promise<object>}
 */
async function forceRefresh() {
  memoryCache = null;
  const target = await getTarget({ force: true });
  return {
    base: target.base,
    creds: target.creds,
    hosts: target.hosts,
    at: Date.now(),
  };
}

/**
 * 重置内部状态（仅测试使用）。
 */
function resetState() {
  memoryCache = null;
  inflightDiscover = null;
  bypassConfiguredUpstream = false;
}

module.exports = {
  getBase,
  getTarget,
  refresh,
  forceRefresh,
  discover,
  extractCredentials,
  probeHost,
  fromLanding,
  certSan,
  fromReverseIp,
  readCache,
  resetState,
};
