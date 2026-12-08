#!/usr/bin/env node
/**
 * 模块职责：命令行工具入口（CLI），支持启动服务及全部诊断/查询/抓取命令。
 * 命令列表：
 *   node cli.js serve [--port <port>]
 *   node cli.js health
 *   node cli.js home
 *   node cli.js search <wd> [--limit <n>]
 *   node cli.js detail <id>
 *   node cli.js play <id> [--source <src>] [--episode <n>]
 *   node cli.js domains [force]
 *   node cli.js warmup
 *   node cli.js verify <url>
 *   node cli.js crawl <src> <startPage> <endPage>
 *   node cli.js playrate [--all] [--source <src>] [--samples <n>]
 *
 * 所有查询类命令向 stdout 输出格式化 JSON，异常退出码非零。
 *
 * 依赖：./src/config.js, ./src/infra/logger.js, ./src/infra/wasm.js,
 *       ./src/upstream/resolver.js, ./src/upstream/maccms.js,
 *       ./src/core/playable.js, ./src/core/unified.js, ./src/server.js
 */
"use strict";

const { config } = require("./src/config.js");
const { createLogger } = require("./src/infra/logger.js");
const wasm = require("./src/infra/wasm.js");
const resolver = require("./src/upstream/resolver.js");
const maccms = require("./src/upstream/maccms.js");
const hongniuSync = require("./src/upstream/hongniu_sync.js");
const playable = require("./src/core/playable.js");
const unified = require("./src/core/unified.js");
const { startServer } = require("./src/server.js");

const log = createLogger("cli");

/**
 * 解析命令行参数为位置参数与命名选项。
 * @param {string[]} argv
 * @returns {{ cmd: string, positional: string[], flags: Record<string, string|boolean> }}
 */
function parseArgs(argv) {
  const cmd = argv[0] || "help";
  const positional = [];
  const flags = {};

  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(token);
    }
  }

  return { cmd, positional, flags };
}

/**
 * 向标准输出打印格式化 JSON。
 * @param {unknown} data
 */
function printJson(data) {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

/**
 * 打印帮助信息。
 */
function printHelp() {
  printJson({
    usage: "node cli.js <command> [args] [options]",
    commands: [
      "serve [--port 8849]                  启动 HTTP 聚合服务",
      "health                               双路线健康检查",
      "home                                 获取首页数据",
      "search <wd> [--limit 40]             多源并行搜索",
      "detail <id>                          影片详情（dd:<id> 或 mac:<id>）",
      "play <id> [--source s] [--episode n] 解析可播地址",
      "domains [force]                      域名自愈发现与探测",
      "warmup                               预热热门影片线路质量",
      "verify <url>                         验证单个播放地址（直连+深度链路）",
      "crawl <src> <start> <end>            按页区间抓取 MacCMS 片库",
      "playrate [--all] [--samples 10]      测试上游 MacCMS 源端到端可播率",
    ],
  });
}

async function main() {
  const { cmd, positional, flags } = parseArgs(process.argv.slice(2));

  switch (cmd) {
    case "serve": {
      const port = flags.port ? Number.parseInt(String(flags.port), 10) : config.PORT;
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        throw new Error(`无效端口号: ${flags.port}`);
      }
      await startServer({ port });
      return;
    }

    case "health": {
      const res = await unified.health();
      printJson(res);
      if (!res.ok) process.exitCode = 1;
      return;
    }

    case "home": {
      const res = await unified.home();
      printJson(res);
      return;
    }

    case "search": {
      const wd = positional[0];
      if (!wd) throw new Error("用法: node cli.js search <关键词> [--limit 40]");
      const limit = flags.limit ? Number(flags.limit) : undefined;
      const res = await unified.search(wd, { limit });
      printJson(res);
      return;
    }

    case "detail": {
      const id = positional[0];
      if (!id) throw new Error("用法: node cli.js detail <dd:id|mac:id>");
      const res = await unified.detail(id);
      if (!res) {
        printJson({ ok: false, error: "影片不存在", id });
        process.exitCode = 1;
        return;
      }
      printJson(res);
      return;
    }

    case "play": {
      const id = positional[0];
      if (!id) throw new Error("用法: node cli.js play <dd:id|mac:id> [--source <src>] [--episode <n>]");
      await wasm.initWasm();
      const res = await unified.playback(id, {
        source: typeof flags.source === "string" ? flags.source : undefined,
        episode: typeof flags.episode === "string" ? flags.episode : undefined,
      });
      printJson(res);
      if (!res.ok) process.exitCode = 1;
      return;
    }

    case "domains": {
      const force = positional[0] === "force" || Boolean(flags.force);
      const res = await resolver.discover({ force });
      printJson(res);
      if (!res.base) process.exitCode = 1;
      return;
    }

    case "warmup": {
      await wasm.initWasm();
      const res = await unified.warmup();
      printJson({ ok: res.some((x) => x.ok), results: res });
      return;
    }

    case "verify": {
      const url = positional[0];
      if (!url) throw new Error("用法: node cli.js verify <url>");
      const direct = await playable.verifyDirect(url);
      const deep = await playable.deepVerify(url);
      printJson({ url, direct, deep });
      if (!direct.ok && !deep.ok) process.exitCode = 1;
      return;
    }

    case "crawl": {
      const [src, startStr, endStr] = positional;
      if (!src || !startStr || !endStr) {
        throw new Error("用法: node cli.js crawl <源名或host> <起始页> <结束页>");
      }
      const res = await maccms.crawl(src, Number(startStr), Number(endStr));
      printJson(res);
      return;
    }

    case "playrate": {
      const samples = flags.samples ? Number(flags.samples) : undefined;
      const source = typeof flags.source === "string" ? flags.source : undefined;
      const res = await playable.measurePlayrate({
        all: Boolean(flags.all),
        source,
        samples,
      });
      printJson(res);
      return;
    }

    case "sync": {
      const [hn, dd] = await Promise.all([
        hongniuSync.syncHongniu(),
        resolver.discover({ force: true }).catch((e) => ({ error: e.message })),
      ]);
      printJson({ ok: true, hongniu: hn, dduotv: { base: dd.base, hosts: (dd.hosts || []).length } });
      return;
    }

    case "help":
    case "--help":
    case "-h":
      printHelp();
      return;

    default:
      throw new Error(`未知命令: ${cmd}（运行 node cli.js help 查看可用命令）`);
  }
}

main().catch((err) => {
  log.error(err.message);
  printJson({ ok: false, error: err.message });
  process.exit(1);
});
