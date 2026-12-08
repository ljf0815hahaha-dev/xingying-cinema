/**
 * 模块职责：统一分级日志模块（error / warn / info / debug），替代直接 console.log 调用。
 * 输出写入 process.stderr（避免污染 CLI stdout 的格式化 JSON 输出），
 * 并支持子模块标签与安全结构化元数据序列化。
 *
 * 导出：
 *   - createLogger(scope): 创建带模块前缀的日志器
 *   - setLevel(level): 运行时调整日志级别
 *   - getLevel(): 获取当前日志级别
 *   - logger: 默认根日志器
 *   - LEVELS: 日志级别权重表
 *
 * 依赖：../config.js
 */
"use strict";

const { config } = require("../config.js");

const LEVELS = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};

let currentLevel = LEVELS[config.LOG_LEVEL] !== undefined ? config.LOG_LEVEL : "info";

/**
 * 设置全局日志级别。
 * @param {string} level 日志级别（error | warn | info | debug）
 */
function setLevel(level) {
  const normalized = String(level || "").toLowerCase();
  if (LEVELS[normalized] !== undefined) {
    currentLevel = normalized;
  }
}

/**
 * 获取当前生效的日志级别。
 * @returns {string}
 */
function getLevel() {
  return currentLevel;
}

/**
 * 安全序列化附加元数据，避免 Error 对象为空或循环引用导致抛错。
 * @param {unknown} meta 附加数据
 * @returns {string}
 */
function serializeMeta(meta) {
  if (meta === undefined) return "";
  if (meta instanceof Error) {
    return JSON.stringify({
      name: meta.name,
      message: meta.message,
      code: meta.code,
      kind: meta.kind,
      status: meta.status,
    });
  }
  if (typeof meta === "string") return meta;
  const seen = new WeakSet();
  try {
    return JSON.stringify(meta, (_key, value) => {
      if (value instanceof Error) {
        return {
          name: value.name,
          message: value.message,
          code: value.code,
          kind: value.kind,
          status: value.status,
        };
      }
      if (typeof value === "object" && value !== null) {
        if (seen.has(value)) return "[Circular]";
        seen.add(value);
      }
      return value;
    });
  } catch {
    return String(meta);
  }
}

/**
 * 格式化本地 ISO 风格时间戳（YYYY-MM-DD HH:mm:ss.SSS）。
 * @returns {string}
 */
function formatTimestamp() {
  const d = new Date();
  const pad = (n, len = 2) => String(n).padStart(len, "0");
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
  );
}

/**
 * 写入单条日志记录。
 * @param {string} level 日志级别
 * @param {string} scope 模块名称
 * @param {string} message 日志消息
 * @param {unknown} [meta] 附加字段
 */
function emit(level, scope, message, meta) {
  const targetWeight = LEVELS[level];
  const activeWeight = LEVELS[currentLevel];
  if (targetWeight === undefined || targetWeight > activeWeight) return;

  const tag = level.toUpperCase().padEnd(5, " ");
  const scopePart = scope ? `[${scope}] ` : "";
  const metaStr = meta !== undefined ? ` ${serializeMeta(meta)}` : "";
  const line = `${formatTimestamp()} ${tag} ${scopePart}${message}${metaStr}\n`;
  process.stderr.write(line);
}

/**
 * 创建带模块名的日志器实例。
 * @param {string} [scope="app"] 模块标识
 * @returns {{ error: Function, warn: Function, info: Function, debug: Function, child: Function }}
 */
function createLogger(scope = "app") {
  return {
    error(message, meta) {
      emit("error", scope, message, meta);
    },
    warn(message, meta) {
      emit("warn", scope, message, meta);
    },
    info(message, meta) {
      emit("info", scope, message, meta);
    },
    debug(message, meta) {
      emit("debug", scope, message, meta);
    },
    child(subScope) {
      return createLogger(scope ? `${scope}:${subScope}` : subScope);
    },
  };
}

const logger = createLogger("app");

module.exports = {
  LEVELS,
  setLevel,
  getLevel,
  createLogger,
  logger,
};
