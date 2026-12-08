/**
 * 媒体类型探测 —— 修复「MP4 被当 HLS 喂给 hls.js」的核心模块
 *
 * 问题背景（实测）：
 *   BBA 线路解码后返回 video/mp4，前端统一交给 hls.js
 *   hls.js 拉首字节期待 #EXTM3U，拿到 00000020 66747970(ftyp)
 *   → 抛出 manifestLoadError，用户看到"所有线路均不可播"
 *
 * 正确做法：探测真实类型，按类型分派播放器。
 */
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/** 媒体类型枚举 */
const MEDIA = {
  HLS: "hls",       // m3u8，hls.js 或 Safari 原声
  MP4: "mp4",       // 原生 <video src>
  TS: "ts",         // MPEG-TS 直链，原生 <video src>
  FLV: "flv",       // 需要 flv.js
  PLACEHOLDER: "placeholder", // 占位图（APP 专享）
  BLOCKED: "blocked",         // 403 地域封锁
  UNKNOWN: "unknown",
};

/**
 * 探测一个播放地址的真实媒体类型。
 * 只读前 1KB，代价极小，但能避免 90% 的播放失败。
 *
 * @param {string} url
 * @param {{timeout?:number}} opts
 * @returns {Promise<{ok:boolean,type:string,contentType:string,reason:string,scheme:string,isMixedContent:boolean}>}
 */
async function detectMediaType(url, opts = {}) {
  const timeout = opts.timeout || 12000;
  const result = {
    ok: false,
    type: MEDIA.UNKNOWN,
    contentType: "",
    reason: "",
    scheme: "",
    isMixedContent: false,
  };

  if (!url || typeof url !== "string") {
    result.reason = "地址为空";
    return result;
  }

  try {
    const u = new URL(url);
    result.scheme = u.protocol.replace(":", "");
    // 页面通常是 https，上游是 http 时浏览器会拦截
    result.isMixedContent = result.scheme === "http";
  } catch {
    result.reason = "地址格式非法";
    return result;
  }

  try {
    const r = await fetch(url, {
      headers: { "User-Agent": UA, Range: "bytes=0-1023" },
      signal: AbortSignal.timeout(timeout),
      redirect: "follow",
    });

    result.contentType = r.headers.get("content-type") || "";

    if (r.status === 403) {
      result.type = MEDIA.BLOCKED;
      result.reason = "403 被拒绝（地域封锁或防盗链）";
      return result;
    }
    if (r.status === 404) {
      result.reason = "404 地址已失效";
      return result;
    }
    if (!r.ok && r.status !== 206) {
      result.reason = `HTTP ${r.status}`;
      return result;
    }

    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 4) {
      result.reason = "响应体过短";
      return result;
    }

    const head4 = buf.subarray(0, 4).toString("hex");

    // m3u8：看内容而不是 content-type（NBY 返回 octet-stream 但内容是 m3u8）
    if (buf.toString("utf8", 0, 7) === "#EXTM3U") {
      result.ok = true;
      result.type = MEDIA.HLS;
      result.reason = "标准 HLS 清单";
      return result;
    }
    // MP4：ftyp box
    if (buf.length >= 8 && buf.subarray(4, 8).toString() === "ftyp") {
      result.ok = true;
      result.type = MEDIA.MP4;
      result.reason = "MP4（ftyp 头）";
      return result;
    }
    // MPEG-TS：0x47 同步字节
    if (buf[0] === 0x47) {
      result.ok = true;
      result.type = MEDIA.TS;
      result.reason = "MPEG-TS 直链";
      return result;
    }
    // FLV
    if (buf.toString("ascii", 0, 3) === "FLV") {
      result.ok = true;
      result.type = MEDIA.FLV;
      result.reason = "FLV";
      return result;
    }
    // 占位图：这是 APP 专享线路的特征
    if (head4 === "89504e47" || head4 === "ffd8ff") {
      result.type = MEDIA.PLACEHOLDER;
      result.reason = "返回占位图（APP 专享线路）";
      return result;
    }
    // HTML 错误页
    if (buf.toString("utf8", 0, 1) === "<") {
      result.reason = "返回 HTML，不是媒体";
      return result;
    }

    result.reason = `未知内容 首字节=${head4}`;
    return result;
  } catch (e) {
    result.reason = (e.cause && e.cause.code) || e.name || e.message;
    if (/ECONNRESET|ECONNREFUSED|ETIMEDOUT/.test(result.reason)) {
      result.reason = `连接失败: ${result.reason}`;
    }
    return result;
  }
}

/**
 * 校验 HLS 是否真正可播（下钻到分片，识别占位图）
 * 用于 /play 时决定是否把这个地址下发给前端。
 *
 * 关键：AES-128 加密的 HLS，分片是密文，首字节不可能是 0x47。
 * 这种情况必须看 EXT-X-KEY 而非分片头，否则会误判为"未知内容"。
 *
 * @param {string} m3u8Url
 * @param {{maxDepth?:number}} opts
 * @returns {Promise<{ok:boolean,reason:string,segments:number,firstSegmentType:string,encrypted:boolean}>}
 */
async function verifyHls(m3u8Url, opts = {}) {
  const maxDepth = opts.maxDepth ?? 3;
  let url = m3u8Url;
  let depth = 0;
  let sawKey = null;

  while (depth < maxDepth) {
    let text;
    try {
      const r = await fetch(url, {
        headers: { "User-Agent": UA },
        signal: AbortSignal.timeout(15000),
        redirect: "follow",
      });
      if (!r.ok) return { ok: false, reason: `m3u8 HTTP ${r.status}`, segments: 0, firstSegmentType: "", encrypted: false };
      text = await r.text();
    } catch (e) {
      return { ok: false, reason: `m3u8 拉取失败: ${(e.cause && e.cause.code) || e.name}`, segments: 0, firstSegmentType: "", encrypted: false };
    }

    if (!text.startsWith("#EXTM3U")) {
      return { ok: false, reason: "不是 HLS 清单", segments: 0, firstSegmentType: "", encrypted: false };
    }

    // 记录加密信息（可能在 master 或 media playlist 里）
    const keyLine = text.split("\n").find((l) => l.startsWith("#EXT-X-KEY"));
    if (keyLine) sawKey = keyLine;

    const segs = text.split("\n").filter((l) => l && !l.startsWith("#"));
    if (!segs.length) {
      return { ok: false, reason: "清单为空", segments: 0, firstSegmentType: "", encrypted: !!sawKey };
    }

    const first = /^https?:/.test(segs[0]) ? segs[0] : new URL(segs[0], url).toString();

    // 还是 m3u8（master playlist），继续下钻
    if (/\.m3u8(\?|$)/i.test(first)) {
      url = first;
      depth++;
      continue;
    }

    // ---- 加密 HLS：验证 key 能否拿到，而不是检查分片头 ----
    if (sawKey) {
      const m = sawKey.match(/METHOD=([^,\s]+)/);
      const method = m ? m[1] : "?";
      if (method === "NONE") {
        // 声明不加密，继续走普通检查
      } else {
        const uriMatch = sawKey.match(/URI="([^"]+)"/);
        if (!uriMatch) {
          return { ok: false, reason: `加密但无 key URI (METHOD=${method})`, segments: segs.length, firstSegmentType: "encrypted", encrypted: true };
        }
        const keyUrl = /^https?:/.test(uriMatch[1]) ? uriMatch[1] : new URL(uriMatch[1], url).toString();
        try {
          const kr = await fetch(keyUrl, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(12000) });
          if (!kr.ok) {
            return { ok: false, reason: `key 拉取失败 HTTP ${kr.status}`, segments: segs.length, firstSegmentType: "encrypted", encrypted: true };
          }
          const kb = Buffer.from(await kr.arrayBuffer());
          // AES-128 key 必须是 16 字节
          if (method === "AES-128" && kb.length !== 16) {
            return { ok: false, reason: `key 长度异常 ${kb.length} (期望 16)`, segments: segs.length, firstSegmentType: "encrypted", encrypted: true };
          }
          return {
            ok: true,
            reason: `${method} 加密，key 可获取（${kb.length} 字节），浏览器/AVPlayer 原生支持`,
            segments: segs.length,
            firstSegmentType: "encrypted",
            encrypted: true,
            keyMethod: method,
          };
        } catch (e) {
          return { ok: false, reason: `key 拉取异常: ${(e.cause && e.cause.code) || e.name}`, segments: segs.length, firstSegmentType: "encrypted", encrypted: true };
        }
      }
    }

    // ---- 未加密：直接验证分片头 ----
    const d = await detectMediaType(first, { timeout: 15000 });
    if (d.type === MEDIA.TS || d.type === MEDIA.MP4) {
      return { ok: true, reason: `分片正常 (${d.type})`, segments: segs.length, firstSegmentType: d.type, encrypted: false };
    }
    if (d.type === MEDIA.PLACEHOLDER) {
      return { ok: false, reason: "分片是占位图（APP 专享线路）", segments: segs.length, firstSegmentType: "placeholder", encrypted: false };
    }
    return { ok: false, reason: `分片异常: ${d.reason}`, segments: segs.length, firstSegmentType: d.type, encrypted: false };
  }

  return { ok: false, reason: "清单嵌套过深", segments: 0, firstSegmentType: "", encrypted: !!sawKey };
}

/**
 * 生成前端播放建议 —— 直接告诉前端该用什么播放器
 */
function playerHint(detection) {
  switch (detection.type) {
    case MEDIA.HLS:
      return { player: "hls", note: "用 hls.js；iOS Safari 用原生 video 即可" };
    case MEDIA.MP4:
    case MEDIA.TS:
      return { player: "native", note: "直接 <video src>，不要用 hls.js" };
    case MEDIA.FLV:
      return { player: "flv", note: "用 flv.js" };
    case MEDIA.PLACEHOLDER:
      return { player: "none", note: "APP 专享线路，Web 端无法播放" };
    case MEDIA.BLOCKED:
      return { player: "proxy", note: "需服务端代理绕过地域限制" };
    default:
      return { player: "none", note: detection.reason };
  }
}

module.exports = { MEDIA, detectMediaType, verifyHls, playerHint };
