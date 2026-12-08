/**
 * 模块职责：配置层，统一管理所有可变量与命名常量，杜绝其他模块硬编码。
 * 优先级：环境变量 > config.local.json > 内置默认值。
 *
 * 导出：
 *   - config: 当前生效的配置对象
 *   - loadConfig(options): 重新加载配置并返回新对象
 *   - ROOT_DIR: 项目根目录绝对路径
 *   - LOCAL_CONFIG_PATH: config.local.json 路径
 *
 * 依赖：node:fs, node:path
 */
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT_DIR = path.resolve(__dirname, "..");
const LOCAL_CONFIG_PATH = path.join(ROOT_DIR, "config.local.json");

const DEFAULT_PORT = 8849;
const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60 * MS_PER_SECOND;
const BYTES_PER_MB = 1024 * 1024;

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const DEFAULT_SEED_DOMAINS = [
  "dduotv01.top",
  "dduotv02.top",
  "dduotv03.top",
  "dduotv04.top",
  "323433ssdfd.top",
  "duoduosdf12223234334.top",
  "xds2435u23422342342u.top",
  "dduotv.com",
  "dduo.tv",
  "duoduotv.top",
];

const DEFAULT_UPSTREAM_B = [
  { name: "量子", host: "cj.lziapi.com", ref: null },
  { name: "暴风", host: "bfzyapi.com", ref: "https://bfzyapi.com/" },
  { name: "非凡", host: "cj.ffzyapi.com", ref: "https://ffzyapi.com/" },
];

const VALID_LOG_LEVELS = new Set(["error", "warn", "info", "debug"]);

/**
 * 构建默认配置对象（每次调用返回全新深拷贝，避免调用方污染默认值）。
 * @returns {object} 默认配置
 */
function buildDefaults() {
  return {
    PORT: DEFAULT_PORT,
    HOST: "0.0.0.0",
    LOG_LEVEL: "info",
    CACHE_DIR: path.join(ROOT_DIR, "data"),
    ADMIN_TOKEN: "dd-admin-token",

    // 路线 A 基址：空字符串表示由 resolver 自动发现
    UPSTREAM_A: "",
    LANDING_URL: "https://duoduozhuiju.com",
    SEED_DOMAINS: [...DEFAULT_SEED_DOMAINS],
    FALLBACK_CREDENTIALS: {
      xClient: "8f3d2a1c7b6e5d4c9a0b1f2e3d4c5b6a",
      webSign: "ddtvf65f3a83d6d9ad6f",
    },

    // 路线 B：MacCMS 采集源列表
    UPSTREAM_B: DEFAULT_UPSTREAM_B.map((item) => ({ ...item })),

    // 通用请求头模板
    HEADERS: {
      "User-Agent": DEFAULT_USER_AGENT,
      Accept: "application/json",
    },

    // 各层缓存 TTL（严格按 CODEX_SPEC.md §4 实测基线，decode 绝不缓存）
    TTL: {
      home: 10 * MS_PER_MINUTE,
      detail: 5 * MS_PER_MINUTE,
      search: 2 * MS_PER_MINUTE,
      maccms: 10 * MS_PER_MINUTE,
      sourceFail: 10 * MS_PER_MINUTE,
      domains: 30 * MS_PER_MINUTE,
    },

    // 各端点 QPS 限制
    RATE_LIMIT: {
      vodDetail: 2.5,
      default: 20,
    },

    // 基础设施与子模块运行参数
    WASM_PATH: path.join(ROOT_DIR, "assets", "web_app_wasm_bg.wasm"),
    HTTP: {
      timeoutMs: 15 * MS_PER_SECOND,
      maxRetries: 2,
      retryDelaysMs: [500, 1500],
      logRequests: false,
    },
    CACHE: {
      maxEntries: 5000,
    },
    RESOLVER: {
      probeTimeoutMs: 5 * MS_PER_SECOND,
      probeConcurrency: 10,
      landingTimeoutMs: 3 * MS_PER_SECOND,
      tlsTimeoutMs: 5 * MS_PER_SECOND,
      credsTimeoutMs: 12 * MS_PER_SECOND,
      entryJsTimeoutMs: 20 * MS_PER_SECOND,
    },
    MACCMS: {
      timeoutMs: 25 * MS_PER_SECOND,
      searchTimeoutMs: 3500,
      healthTimeoutMs: 10 * MS_PER_SECOND,
      failCooldownMs: 5 * MS_PER_MINUTE,
      maxRetries: 2,
      crawlDelayMs: 800,
    },
    PLAYABLE: {
      verifyTimeoutMs: 12 * MS_PER_SECOND,
      deepTimeoutMs: 15 * MS_PER_SECOND,
      maxDepth: 3,
      directRangeEnd: 1023,
      segmentRangeEnd: 4095,
      defaultPlayrateSamples: 10,
    },
    IMAGE_PROXY: {
      maxBytes: 5 * BYTES_PER_MB,
      timeoutMs: 15 * MS_PER_SECOND,
      baiduProxyPrefix: "https://gimg0.baidu.com/gimg/app=2001&n=0&g=0n&fmt=jpeg&src=",
      enableDiskCache: true,
    },
    SERVER: {
      timeouts: {
        default: 30 * MS_PER_SECOND,
        health: 30 * MS_PER_SECOND,
        metrics: 5 * MS_PER_SECOND,
        home: 20 * MS_PER_SECOND,
        search: 25 * MS_PER_SECOND,
        detail: 20 * MS_PER_SECOND,
        play: 45 * MS_PER_SECOND,
        diagnose: 60 * MS_PER_SECOND,
        image: 20 * MS_PER_SECOND,
        refresh: 30 * MS_PER_SECOND,
        scores: 5 * MS_PER_SECOND,
        playrate: 120 * MS_PER_SECOND,
      },
      shutdownGraceMs: 10 * MS_PER_SECOND,
    },

    // 仅专精多多影视（dduotv）源；默认关闭 MacCMS 采集站避免多余耗时与无效源
    ENABLE_MACCMS: false,
    PREFER_MACCMS: false,
    ENABLE_REMOTE_PROBE: true,
    WARMUP_VOD_IDS: [363, 168557, 166331],
  };
}

/**
 * 深度合并纯对象（数组直接覆盖，避免源列表重复拼接）。
 * @param {object} target 目标对象
 * @param {object} source 覆盖对象
 * @returns {object} 合并后的对象
 */
function deepMerge(target, source) {
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    return target;
  }
  const out = { ...target };
  for (const [key, val] of Object.entries(source)) {
    if (val === undefined) continue;
    if (
      val !== null &&
      typeof val === "object" &&
      !Array.isArray(val) &&
      out[key] !== null &&
      typeof out[key] === "object" &&
      !Array.isArray(out[key])
    ) {
      out[key] = deepMerge(out[key], val);
    } else if (Array.isArray(val)) {
      out[key] = val.map((item) =>
        item && typeof item === "object" && !Array.isArray(item) ? { ...item } : item
      );
    } else {
      out[key] = val;
    }
  }
  return out;
}

/**
 * 读取本地覆盖配置文件 config.local.json。
 * @param {string} filePath 配置文件路径
 * @returns {object} 解析后的配置对象，不存在时返回空对象
 * @throws {Error} 文件存在但 JSON 非法时抛错
 */
function readLocalConfig(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, "utf8");
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("配置根节点必须为 JSON 对象");
    }
    return parsed;
  } catch (err) {
    throw new Error(`解析本地配置文件失败 (${filePath}): ${err.message}`, { cause: err });
  }
}

/**
 * 解析并应用环境变量覆盖。
 * @param {object} cfg 当前配置对象
 * @param {NodeJS.ProcessEnv} env 环境变量映射
 * @returns {object} 应用环境变量后的配置对象
 */
function applyEnvOverrides(cfg, env) {
  const out = { ...cfg };

  if (env.DD_PORT !== undefined && env.DD_PORT !== "") {
    const port = Number.parseInt(env.DD_PORT, 10);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error(`环境变量 DD_PORT 无效: ${env.DD_PORT}`);
    }
    out.PORT = port;
  }

  if (env.DD_BASE !== undefined) {
    out.UPSTREAM_A = String(env.DD_BASE).trim().replace(/\/+$/, "");
  }

  if (env.DD_LANDING !== undefined && env.DD_LANDING.trim() !== "") {
    out.LANDING_URL = String(env.DD_LANDING).trim().replace(/\/+$/, "");
  }

  if (env.DD_CACHE_DIR !== undefined && env.DD_CACHE_DIR.trim() !== "") {
    const rawDir = env.DD_CACHE_DIR.trim();
    out.CACHE_DIR = path.isAbsolute(rawDir) ? rawDir : path.resolve(ROOT_DIR, rawDir);
  }

  if (env.DD_LOG_LEVEL !== undefined && env.DD_LOG_LEVEL.trim() !== "") {
    const lvl = env.DD_LOG_LEVEL.trim().toLowerCase();
    if (VALID_LOG_LEVELS.has(lvl)) {
      out.LOG_LEVEL = lvl;
    }
  }

  if (env.DD_ADMIN_TOKEN !== undefined && env.DD_ADMIN_TOKEN.trim() !== "") {
    out.ADMIN_TOKEN = env.DD_ADMIN_TOKEN.trim();
  }

  if (env.DD_HTTP_LOG !== undefined) {
    out.HTTP = { ...out.HTTP, logRequests: env.DD_HTTP_LOG === "1" || env.DD_HTTP_LOG === "true" };
  }

  // 规范化相对路径 CACHE_DIR / WASM_PATH
  if (typeof out.CACHE_DIR === "string" && !path.isAbsolute(out.CACHE_DIR)) {
    out.CACHE_DIR = path.resolve(ROOT_DIR, out.CACHE_DIR);
  }
  if (typeof out.WASM_PATH === "string" && !path.isAbsolute(out.WASM_PATH)) {
    out.WASM_PATH = path.resolve(ROOT_DIR, out.WASM_PATH);
  }
  if (typeof out.UPSTREAM_A === "string") {
    out.UPSTREAM_A = out.UPSTREAM_A.trim().replace(/\/+$/, "");
  }

  return out;
}

/**
 * 加载完整配置（默认值 + config.local.json + 环境变量）。
 * @param {{ localPath?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {object} 最终配置对象
 */
function loadConfig(options = {}) {
  const localPath = options.localPath || LOCAL_CONFIG_PATH;
  const env = options.env || process.env;
  const defaults = buildDefaults();
  const localCfg = readLocalConfig(localPath);
  const merged = deepMerge(defaults, localCfg);
  return applyEnvOverrides(merged, env);
}

const config = loadConfig();

module.exports = {
  config,
  loadConfig,
  ROOT_DIR,
  LOCAL_CONFIG_PATH,
  VALID_LOG_LEVELS,
};
