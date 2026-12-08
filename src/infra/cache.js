/**
 * 模块职责：两级缓存（L1 进程内 Map + L2 磁盘 JSON）。
 * 特性：
 *   - L1 支持 TTL 过期与 LRU 上限淘汰（默认 5000 条）
 *   - L2 按 key 的 SHA-256 哈希命名 JSON 文件，落盘到 CACHE_DIR
 *   - 缓存目录被删除后自动重建，磁盘文件损坏时安全忽略并当作 miss
 *   - 统计 hit / miss / evict（含 L1/L2 细分），供 /metrics 接口使用
 *
 * 导出：
 *   - TwoLevelCache: 两级缓存类（提供 get / set / del / clear / stats / getOrSet）
 *   - defaultCache: 默认全局缓存实例
 *
 * 依赖：node:crypto, node:fs, node:path, ../config.js, ./logger.js
 */
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { config } = require("../config.js");
const { createLogger } = require("./logger.js");

const log = createLogger("cache");

const DEFAULT_CACHE_SUBDIR = "cache";

/**
 * 计算缓存 key 的安全磁盘文件名（SHA-256 hex）。
 * @param {string} key 原始缓存键
 * @returns {string}
 */
function hashKey(key) {
  return crypto.createHash("sha256").update(String(key)).digest("hex");
}

class TwoLevelCache {
  /**
   * @param {object} [opts]
   * @param {string} [opts.dir] 磁盘 L2 缓存目录（默认 path.join(config.CACHE_DIR, "cache")）
   * @param {number} [opts.maxEntries] L1 LRU 最大条目数（默认 config.CACHE.maxEntries）
   * @param {boolean} [opts.enableDisk=true] 是否启用 L2 磁盘持久化
   */
  constructor(opts = {}) {
    this.dir = opts.dir || path.join(config.CACHE_DIR, DEFAULT_CACHE_SUBDIR);
    this.maxEntries =
      typeof opts.maxEntries === "number" && opts.maxEntries > 0
        ? opts.maxEntries
        : config.CACHE.maxEntries;
    this.enableDisk = opts.enableDisk !== false;

    /** @type {Map<string, { value: any, expiresAt: number }>} */
    this.l1 = new Map();
    this._stats = {
      hit: 0,
      l1Hit: 0,
      l2Hit: 0,
      miss: 0,
      evict: 0,
    };

    if (this.enableDisk) {
      this._ensureDir();
    }
  }

  /**
   * 确保 L2 磁盘目录存在（目录被手动删除后自动重建）。
   */
  _ensureDir() {
    if (!this.enableDisk) return;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
    } catch (err) {
      log.warn(`创建缓存目录失败 (${this.dir}): ${err.message}`);
    }
  }

  /**
   * 获取 key 对应的 L2 磁盘文件路径。
   * @param {string} key
   * @returns {string}
   */
  _filePath(key) {
    return path.join(this.dir, `${hashKey(key)}.json`);
  }

  /**
   * 写入 L1 并在达到容量上限时按 LRU 淘汰最旧条目。
   * @param {string} key
   * @param {any} value
   * @param {number} expiresAt 过期时间戳（毫秒）
   */
  _setL1(key, value, expiresAt) {
    if (this.l1.has(key)) {
      this.l1.delete(key);
    } else if (this.l1.size >= this.maxEntries) {
      const oldestKey = this.l1.keys().next().value;
      if (oldestKey !== undefined) {
        this.l1.delete(oldestKey);
        this._stats.evict++;
      }
    }
    this.l1.set(key, { value, expiresAt });
  }

  /**
   * 读取缓存（先 L1 后 L2），过期则清理并计为 miss。
   * @param {string} key 缓存键
   * @returns {any} 命中返回值，未命中返回 undefined
   */
  get(key) {
    const k = String(key);
    const now = Date.now();

    // 1. 查 L1
    const memEntry = this.l1.get(k);
    if (memEntry !== undefined) {
      if (memEntry.expiresAt > now) {
        // 刷新 LRU 位置
        this.l1.delete(k);
        this.l1.set(k, memEntry);
        this._stats.hit++;
        this._stats.l1Hit++;
        return memEntry.value;
      }
      // L1 已过期，顺便删除对应 L2
      this.l1.delete(k);
      this._unlinkDisk(k);
      this._stats.miss++;
      return undefined;
    }

    // 2. 查 L2
    if (this.enableDisk) {
      const fp = this._filePath(k);
      try {
        if (fs.existsSync(fp)) {
          const raw = fs.readFileSync(fp, "utf8");
          const diskEntry = JSON.parse(raw);
          if (diskEntry && typeof diskEntry.expiresAt === "number" && diskEntry.expiresAt > now) {
            this._setL1(k, diskEntry.value, diskEntry.expiresAt);
            this._stats.hit++;
            this._stats.l2Hit++;
            return diskEntry.value;
          }
          // L2 已过期，清理文件
          this._unlinkDisk(k);
        }
      } catch (err) {
        log.debug(`读取 L2 缓存异常 (${k}): ${err.message}`);
        this._unlinkDisk(k);
      }
    }

    this._stats.miss++;
    return undefined;
  }

  /**
   * 写入缓存到 L1 和 L2。
   * @param {string} key 缓存键
   * @param {any} value 缓存值（需可 JSON 序列化）
   * @param {number} ttlMs 有效时长（毫秒，必须 > 0）
   */
  set(key, value, ttlMs) {
    if (typeof ttlMs !== "number" || ttlMs <= 0) return;
    const k = String(key);
    const expiresAt = Date.now() + ttlMs;

    this._setL1(k, value, expiresAt);

    if (this.enableDisk) {
      const payload = JSON.stringify({ key: k, expiresAt, value });
      const fp = this._filePath(k);
      try {
        this._ensureDir();
        fs.writeFileSync(fp, payload, "utf8");
      } catch (err) {
        log.warn(`写入 L2 缓存失败 (${k}): ${err.message}`);
      }
    }
  }

  /**
   * 删除指定缓存键（L1 + L2）。
   * @param {string} key 缓存键
   */
  del(key) {
    const k = String(key);
    this.l1.delete(k);
    if (this.enableDisk) {
      this._unlinkDisk(k);
    }
  }

  /**
   * 清空所有 L1 和 L2 缓存。
   */
  clear() {
    this.l1.clear();
    if (this.enableDisk) {
      try {
        if (fs.existsSync(this.dir)) {
          for (const name of fs.readdirSync(this.dir)) {
            if (name.endsWith(".json")) {
              fs.unlinkSync(path.join(this.dir, name));
            }
          }
        }
      } catch (err) {
        log.warn(`清空 L2 缓存目录失败: ${err.message}`);
      }
    }
  }

  /**
   * 获取缓存命中与容量统计。
   * @returns {{ hit: number, l1Hit: number, l2Hit: number, miss: number, evict: number, hitRate: number, l1Size: number, maxEntries: number }}
   */
  stats() {
    const total = this._stats.hit + this._stats.miss;
    return {
      ...this._stats,
      hitRate: total > 0 ? Number((this._stats.hit / total).toFixed(4)) : 0,
      l1Size: this.l1.size,
      maxEntries: this.maxEntries,
    };
  }

  /**
   * 便捷方法：命中则返回缓存，未命中则执行 loader 并写入缓存。
   * @param {string} key 缓存键
   * @param {number} ttlMs TTL（毫秒）
   * @param {() => Promise<any>|any} loader 加载函数
   * @returns {Promise<any>}
   */
  async getOrSet(key, ttlMs, loader) {
    const hit = this.get(key);
    if (hit !== undefined) return hit;
    const val = await loader();
    if (val !== undefined && val !== null) {
      this.set(key, val, ttlMs);
    }
    return val;
  }

  /**
   * 安全删除单个 L2 文件。
   * @param {string} key
   */
  _unlinkDisk(key) {
    try {
      const fp = this._filePath(key);
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    } catch {
      // 文件可能已被并发删除，忽略即可
    }
  }
}

const defaultCache = new TwoLevelCache();

module.exports = {
  TwoLevelCache,
  defaultCache,
  hashKey,
};
