/**
 * 模块职责：线路质量记忆与动态排序（按 CODEX_SPEC.md §7.4）。
 * 权重公式：
 *   weight = 历史成功率 + (isCooling ? -1 : 0) - sortHint / 100
 *   其中：未测源默认成功率 0.5；10 分钟内失败过视为 cooling（扣 1 分排到最后）。
 *
 * 导出：
 *   - ScoreStore: 质量记忆类（支持自定义文件与冷却时长，便于单元测试）
 *   - defaultScores: 默认全局持久化实例（落盘 CACHE_DIR/scores.json）
 *   - record / get / isCooling / weight / rank / setSortHint / summary / save
 *
 * 依赖：node:fs, node:path, ../config.js, ../infra/logger.js
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { config } = require("../config.js");
const { createLogger } = require("../infra/logger.js");

const log = createLogger("scores");

const SCORES_FILENAME = "scores.json";
const DEFAULT_SUCCESS_RATE = 0.5;
const COOLING_PENALTY = -1;
const SORT_HINT_DIVISOR = 100;

class ScoreStore {
  /**
   * @param {object} [opts]
   * @param {string} [opts.filePath] 持久化文件路径（默认 CACHE_DIR/scores.json）
   * @param {number} [opts.coolingMs] 失败冷却时长（默认 config.TTL.sourceFail = 10 分钟）
   * @param {boolean} [opts.persist=true] 是否落盘持久化
   */
  constructor(opts = {}) {
    this.filePath = opts.filePath || path.join(config.CACHE_DIR, SCORES_FILENAME);
    this.coolingMs =
      typeof opts.coolingMs === "number" && opts.coolingMs > 0
        ? opts.coolingMs
        : config.TTL.sourceFail;
    this.persist = opts.persist !== false;
    this.data = {};
    if (this.persist) {
      this._load();
    }
  }

  /**
   * 从磁盘加载已有质量记忆。
   */
  _load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          this.data = parsed;
        }
      }
    } catch (err) {
      log.warn(`加载源质量记忆失败，使用空状态: ${err.message}`);
      this.data = {};
    }
  }

  /**
   * 持久化到磁盘（目录被删时自动重建）。
   */
  save() {
    if (!this.persist) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2), "utf8");
    } catch (err) {
      log.warn(`保存源质量记忆失败: ${err.message}`);
    }
  }

  /**
   * 查询某线路的统计记录。
   * @param {string} source 线路 key
   * @returns {{ ok: number, fail: number, lastFailAt: number, lastMsg: string, sortHint?: number }}
   */
  get(source) {
    const existing = this.data[source];
    if (!existing) {
      return { ok: 0, fail: 0, lastFailAt: 0, lastMsg: "" };
    }
    return {
      ok: Number(existing.ok) || 0,
      fail: Number(existing.fail) || 0,
      lastFailAt: Number(existing.lastFailAt) || 0,
      lastMsg: String(existing.lastMsg || ""),
      ...(existing.sortHint !== undefined ? { sortHint: existing.sortHint } : {}),
    };
  }

  /**
   * 记录某线路的原始 sortHint（不覆盖已存在值）。
   * @param {string} source
   * @param {number} sortHint
   */
  setSortHint(source, sortHint) {
    if (!source || typeof sortHint !== "number" || !Number.isFinite(sortHint)) return;
    const entry = this.get(source);
    if (entry.sortHint === undefined) {
      entry.sortHint = sortHint;
      this.data[source] = entry;
      this.save();
    }
  }

  /**
   * 记录一次尝试结果（成功/失败）并持久化。
   * @param {string} source 线路 key
   * @param {boolean} ok 是否成功
   * @param {string} [msg=""] 失败原因
   */
  record(source, ok, msg = "") {
    if (!source) return;
    const entry = this.get(source);
    if (ok) {
      entry.ok++;
      entry.lastMsg = "";
    } else {
      entry.fail++;
      entry.lastFailAt = Date.now();
      entry.lastMsg = String(msg || "");
    }
    this.data[source] = entry;
    this.save();
  }

  /**
   * 判断某线路是否处于失败冷却期（默认 10 分钟内失败过）。
   * @param {string} source 线路 key
   * @param {number} [now=Date.now()] 当前时间戳
   * @returns {boolean}
   */
  isCooling(source, now = Date.now()) {
    const entry = this.get(source);
    return Boolean(entry.lastFailAt > 0 && now - entry.lastFailAt < this.coolingMs);
  }

  /**
   * 计算线路综合权重：
   *   weight = 历史成功率 + (isCooling ? -1 : 0) - sortHint / 100
   *
   * @param {string} source 线路 key
   * @param {number} [sortHintOverride] 可选当前线路 sort 值
   * @param {number} [now=Date.now()] 当前时间戳
   * @returns {number}
   */
  weight(source, sortHintOverride, now = Date.now()) {
    const entry = this.get(source);
    const total = entry.ok + entry.fail;
    const successRate = total > 0 ? entry.ok / total : DEFAULT_SUCCESS_RATE;
    const coolingPenalty = this.isCooling(source, now) ? COOLING_PENALTY : 0;
    const hint =
      typeof sortHintOverride === "number" && Number.isFinite(sortHintOverride)
        ? sortHintOverride
        : Number(entry.sortHint) || 0;
    return successRate + coolingPenalty - hint / SORT_HINT_DIVISOR;
  }

  /**
   * 按权重降序排列线路列表（不修改原数组）。
   * @template T
   * @param {Array<T>} sources 线路数组（元素可为字符串或含 source/sort 的对象）
   * @param {number} [now=Date.now()]
   * @returns {Array<T>}
   */
  rank(sources, now = Date.now()) {
    if (!Array.isArray(sources)) return [];
    return [...sources].sort((a, b) => {
      const keyA = typeof a === "string" ? a : a.source;
      const keyB = typeof b === "string" ? b : b.source;
      const hintA = typeof a === "object" && a !== null ? a.sort : undefined;
      const hintB = typeof b === "object" && b !== null ? b.sort : undefined;
      return this.weight(keyB, hintB, now) - this.weight(keyA, hintA, now);
    });
  }

  /**
   * 格式化单个源的质量摘要字符串（如 "5/6" 或 "未测"）。
   * @param {string} source
   * @returns {string}
   */
  formatQuality(source) {
    const entry = this.get(source);
    const total = entry.ok + entry.fail;
    return total > 0 ? `${entry.ok}/${total}` : "未测";
  }

  /**
   * 导出所有已记录源的汇总数组（按总尝试次数降序），供 /health 与 /admin/scores 使用。
   * @returns {Array<{ source: string, ok: number, fail: number, cooling: boolean, weight: number, lastMsg: string, lastFailAt: number }>}
   */
  summary() {
    const now = Date.now();
    return Object.entries(this.data)
      .map(([source, v]) => ({
        source,
        ok: Number(v.ok) || 0,
        fail: Number(v.fail) || 0,
        cooling: this.isCooling(source, now),
        weight: Number(this.weight(source, undefined, now).toFixed(4)),
        lastMsg: String(v.lastMsg || ""),
        lastFailAt: Number(v.lastFailAt) || 0,
      }))
      .sort((a, b) => b.ok + b.fail - (a.ok + a.fail));
  }

  /**
   * 清空记录。
   */
  clear() {
    this.data = {};
    this.save();
  }
}

const defaultScores = new ScoreStore();

module.exports = {
  ScoreStore,
  defaultScores,
  record: (...args) => defaultScores.record(...args),
  get: (...args) => defaultScores.get(...args),
  isCooling: (...args) => defaultScores.isCooling(...args),
  weight: (...args) => defaultScores.weight(...args),
  rank: (...args) => defaultScores.rank(...args),
  setSortHint: (...args) => defaultScores.setSortHint(...args),
  formatQuality: (...args) => defaultScores.formatQuality(...args),
  summary: () => defaultScores.summary(),
};
