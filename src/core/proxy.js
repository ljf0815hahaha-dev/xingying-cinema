/**
 * 媒体代理 —— 解决两个浏览器无法绕过的问题
 *
 *  1. 混合内容：上游是 http://，页面是 https:// → 浏览器直接拦截
 *     解法：/proxy?u=<encoded> 由服务端去拉 http，再以 https 回给浏览器
 *
 *  2. CORS 缺失：部分上游不发 Access-Control-Allow-Origin → hls.js 拉不到
 *     解法：代理时补上 CORS 头
 *
 * 另外负责 m3u8 内容重写：把里面的绝对地址改写成经过代理的地址，
 * 否则浏览器拿到 m3u8 后仍会直连上游分片，混合内容/CORS 问题依旧。
 */
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range, Content-Type",
  "Access-Control-Expose-Headers": "Content-Length, Content-Range, Content-Type",
};

/** 判断是否是 m3u8 清单（需要重写内容） */
function looksLikeM3u8(url, contentType) {
  if (/\.m3u8(\?|$)/i.test(url)) return true;
  return /mpegurl/i.test(contentType || "");
}

/**
 * 把 m3u8 里所有分片/子清单地址改写成走代理的地址
 * @param {string} text 原始 m3u8 内容
 * @param {string} baseUrl 用于解析相对路径
 * @param {string} proxyPrefix 如 "/proxy?u="
 */
function rewriteM3u8(text, baseUrl, proxyPrefix = "/proxy?u=") {
  const lines = text.split("\n");
  const out = [];

  for (const line of lines) {
    const t = line.trim();
    if (!t) {
      out.push(line);
      continue;
    }
    // 注释/标签行：处理 URI="..." （EXT-X-KEY / EXT-X-MAP / EXT-X-MEDIA）
    if (t.startsWith("#")) {
      if (/URI="/.test(t)) {
        out.push(
          t.replace(/URI="([^"]+)"/g, (m, uri) => {
            const abs = /^https?:/.test(uri) ? uri : new URL(uri, baseUrl).toString();
            return `URI="${proxyPrefix}${encodeURIComponent(abs)}"`;
          })
        );
      } else {
        out.push(line);
      }
      continue;
    }
    // 分片行：绝对或相对路径
    const abs = /^https?:/.test(t) ? t : new URL(t, baseUrl).toString();
    out.push(`${proxyPrefix}${encodeURIComponent(abs)}`);
  }

  return out.join("\n");
}

/**
 * 代理请求处理
 * @param {import("http").IncomingMessage} req
 * @param {import("http").ServerResponse} res
 * @param {string} targetUrl 上游地址（已解码）
 */
async function proxyMedia(req, res, targetUrl) {
  if (!targetUrl) {
    res.writeHead(400, { ...CORS, "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "缺少 u 参数" }));
    return;
  }

  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch {
    res.writeHead(400, { ...CORS, "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "非法地址" }));
    return;
  }

  // 只允许 http/https，防止 file:// 之类
  if (!["http:", "https:"].includes(parsed.protocol)) {
    res.writeHead(400, { ...CORS, "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "不支持的协议" }));
    return;
  }

  const headers = {
    "User-Agent": UA,
  };
  // 透传 Range（视频拖动进度必需）
  if (req.headers.range) headers["Range"] = req.headers.range;
  // 部分 CDN 需要 Referer
  const referer = req.headers["x-upstream-referer"];
  if (referer) headers["Referer"] = referer;

  try {
    const upstream = await fetch(parsed.toString(), {
      headers,
      signal: AbortSignal.timeout(45000),
      redirect: "follow",
    });

    const ct = upstream.headers.get("content-type") || "application/octet-stream";
    const isM3u8 = looksLikeM3u8(parsed.toString(), ct);

    // m3u8 需要重写内容，不能用流式转发
    if (isM3u8) {
      const text = await upstream.text();

      // 如果内容不是 m3u8（比如占位图），原样返回
      if (!text.startsWith("#EXTM3U")) {
        res.writeHead(upstream.status, {
          ...CORS,
          "Content-Type": ct,
          "Content-Length": Buffer.byteLength(text),
          "X-Upstream-Status": String(upstream.status),
        });
        res.end(text);
        return;
      }

      const rewritten = rewriteM3u8(text, parsed.toString());
      const body = Buffer.from(rewritten, "utf8");
      res.writeHead(200, {
        ...CORS,
        "Content-Type": "application/vnd.apple.mpegurl",
        "Content-Length": body.length,
        "Cache-Control": "no-store",
      });
      res.end(body);
      return;
    }

    // 分片/视频：流式转发
    const respHeaders = { ...CORS, "Content-Type": ct };
    for (const h of ["content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
      const v = upstream.headers.get(h);
      if (v) respHeaders[h.replace(/(^|-)([a-z])/g, (m, a, b) => a + b.toUpperCase())] = v;
    }

    res.writeHead(upstream.status, respHeaders);

    if (!upstream.body) {
      res.end();
      return;
    }

    // Node 18+ 的 fetch 返回 Web ReadableStream，转成 Node 流
    const reader = upstream.body.getReader();
    const pump = async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!res.write(Buffer.from(value))) {
            await new Promise((r) => res.once("drain", r));
          }
        }
      } catch (e) {
        // 客户端断开很常见，不当作错误
      } finally {
        res.end();
      }
    };
    await pump();

    req.on("close", () => {
      try { reader.cancel(); } catch { }
    });
  } catch (e) {
    const msg = (e.cause && e.cause.code) || e.name || e.message;
    if (!res.headersSent) {
      res.writeHead(502, { ...CORS, "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "上游请求失败", detail: msg }));
    } else {
      res.end();
    }
  }
}

module.exports = { proxyMedia, rewriteM3u8, looksLikeM3u8, CORS };
