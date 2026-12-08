"use strict";

(() => {
  const HISTORY_KEY = "dd_cinema_watch_history_v1";
  const MAX_HISTORY = 12;
  const EP_PAGE_SIZE = 50;

  const state = {
    homeData: null,
    heroIndex: 0,
    prevView: "home",
    currentView: "home",
    currentVod: null,      // detail 响应
    currentSource: null,   // 当前线路对象
    currentEpisode: 1,     // 1-based
    currentStreamUrl: "",
    epReversed: false,
    epPage: 0,
    hls: null,
    playbackRate: 1.0,
    brightness: 1.0,
    isWebFullscreen: false,
  };

  const SPEED_STEPS = [1.0, 1.25, 1.5, 2.0, 0.75];
  const IS_IOS = /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

  /** 判断当前集数列表是否为长标题（如综艺带日期与看点），只要有超过 6 字的标题即切单列宽卡片 */
  function isLongEpisodeList(eps) {
    if (!eps || !eps.length) return false;
    const sample = eps.slice(0, 12);
    const longCount = sample.filter((e) => String(e.title || "").trim().length > 6).length;
    return longCount >= Math.max(1, Math.floor(sample.length / 3));
  }

  /** 拆分综艺长标题开头的 8 位日期（如 20261128），让内容主题更醒目 */
  function fillEpisodeButton(btn, title, isLong) {
    const raw = String(title || "").trim();
    if (!isLong) {
      btn.textContent = raw;
      return;
    }
    btn.classList.add("long-ep");
    const m = raw.match(/^(\d{8})[\s\-:：]*([\s\S]+)$/);
    if (m) {
      const dateStr = `${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}`;
      const rest = m[2].replace(/^[（(]/, "").replace(/[）)]$/, "").trim();
      const dateEl = document.createElement("span");
      dateEl.className = "ep-date-tag";
      dateEl.textContent = dateStr;
      const textEl = document.createElement("span");
      textEl.className = "ep-main-text";
      textEl.textContent = rest || raw;
      btn.append(dateEl, textEl);
    } else {
      const textEl = document.createElement("span");
      textEl.className = "ep-main-text";
      textEl.textContent = raw;
      btn.appendChild(textEl);
    }
  }

  function formatTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return "00:00";
    const s = Math.floor(sec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const pad = (n) => String(n).padStart(2, "0");
    return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
  }

  const $ = (id) => document.getElementById(id);

  /* ---------------- 工具函数 ---------------- */

  function imgProxy(url) {
    if (!url) return "";
    return `/image?url=${encodeURIComponent(url)}`;
  }

  /**
   * 优先直连大厂图床 CDN（带 no-referrer 绕过防盗链，不占腾讯云轻量带宽），
   * 加载失败或 HTTP 混合内容时自动降级走服务端 /image 代理。
   */
  function applyPoster(imgEl, rawUrl) {
    if (!rawUrl) return;
    imgEl.referrerPolicy = "no-referrer";
    const isHttpsPage = location.protocol === "https:";
    const isHttpImg = /^http:\/\//i.test(rawUrl);
    if (isHttpsPage && isHttpImg) {
      imgEl.src = imgProxy(rawUrl);
      return;
    }
    imgEl.dataset.fallbackTried = "";
    imgEl.onerror = () => {
      if (imgEl.dataset.fallbackTried) return;
      imgEl.dataset.fallbackTried = "1";
      imgEl.src = imgProxy(rawUrl);
    };
    imgEl.src = rawUrl;
  }

  let hlsLoaderPromise = null;
  function loadHlsLib() {
    if (window.Hls) return Promise.resolve(window.Hls);
    if (hlsLoaderPromise) return hlsLoaderPromise;
    const cdns = [
      "https://lf9-cdn-tos.bytecdntp.com/cdn/expire-1-M/hls.js/1.1.5/hls.min.js",
      "https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js",
    ];
    hlsLoaderPromise = (async () => {
      for (const src of cdns) {
        try {
          await new Promise((resolve, reject) => {
            const s = document.createElement("script");
            s.src = src;
            s.async = true;
            s.onload = resolve;
            s.onerror = reject;
            document.head.appendChild(s);
          });
          if (window.Hls) return window.Hls;
        } catch {}
      }
      return null;
    })();
    return hlsLoaderPromise;
  }

  function stripHtml(html) {
    if (!html) return "";
    const div = document.createElement("div");
    div.innerHTML = String(html);
    return (div.textContent || div.innerText || "").trim();
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.hidden = true;
    }, 2600);
  }

  async function apiGet(path) {
    const resp = await fetch(path);
    const data = await resp.json();
    if (!resp.ok && !data.ok) {
      throw new Error(data.error || `HTTP ${resp.status}`);
    }
    return data;
  }

  /* ---------------- 观看历史 ---------------- */

  function loadHistory() {
    try {
      const list = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  function saveHistory(entry) {
    const list = loadHistory().filter((item) => item.id !== entry.id);
    list.unshift({ ...entry, at: Date.now() });
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, MAX_HISTORY)));
    } catch {}
    renderHistory();
  }

  function renderHistory() {
    const list = loadHistory();
    const sec = $("historySection");
    const row = $("historyRow");
    if (!list.length) {
      sec.hidden = true;
      return;
    }
    sec.hidden = false;
    row.textContent = "";
    for (const item of list) {
      const card = document.createElement("div");
      card.className = "history-card";
      const img = document.createElement("img");
      applyPoster(img, item.pic);
      img.alt = item.name;
      img.loading = "lazy";
      const info = document.createElement("div");
      info.className = "history-info";
      const name = document.createElement("div");
      name.className = "history-name";
      name.textContent = item.name;
      const ep = document.createElement("div");
      ep.className = "history-ep";
      ep.textContent = `看到 ${item.episodeTitle || `第${item.episode}集`}`;
      info.append(name, ep);
      card.append(img, info);
      card.addEventListener("click", () => openPlayer(item.id, item.episode));
      row.appendChild(card);
    }
  }

  /* ---------------- 视图切换 ---------------- */

  function showView(name) {
    if (state.currentView !== name) {
      state.prevView = state.currentView === "player" ? state.prevView : state.currentView;
      state.currentView = name;
    }
    $("homeView").hidden = name !== "home";
    $("searchView").hidden = name !== "search";
    $("playerView").hidden = name !== "player";

    if (name !== "player") {
      destroyHls();
      const video = $("videoPlayer");
      video.pause();
      video.removeAttribute("src");
      video.load();
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  /* ---------------- 卡片工厂 ---------------- */

  function createVodCard(item) {
    const card = document.createElement("article");
    card.className = "vod-card";

    const posterWrap = document.createElement("div");
    posterWrap.className = "vod-card-poster";

    const img = document.createElement("img");
    applyPoster(img, item.pic || item.vod_pic);
    img.alt = item.name || item.vod_name || "";
    img.loading = "lazy";
    posterWrap.appendChild(img);

    if (item.src) {
      const srcTag = document.createElement("span");
      srcTag.className = "vod-card-src";
      srcTag.textContent = item.src === "dduotv" ? "多线路" : "采集源";
      posterWrap.appendChild(srcTag);
    }

    const remarks = item.remarks || item.vod_remarks || "";
    if (remarks) {
      const rem = document.createElement("span");
      rem.className = "vod-card-remark";
      rem.textContent = remarks;
      posterWrap.appendChild(rem);
    }

    const playHover = document.createElement("div");
    playHover.className = "vod-card-play";
    playHover.innerHTML =
      '<span><svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M8 5.14v14l11-7-11-7z"/></svg></span>';
    posterWrap.appendChild(playHover);

    const body = document.createElement("div");
    body.className = "vod-card-body";
    const title = document.createElement("h3");
    title.className = "vod-card-title";
    title.textContent = item.name || item.vod_name || "未命名";
    body.appendChild(title);

    const subText = [item.year, item.area, item.type].filter(Boolean).join(" · ");
    if (subText) {
      const sub = document.createElement("div");
      sub.className = "vod-card-sub";
      sub.textContent = subText;
      body.appendChild(sub);
    }

    card.append(posterWrap, body);
    const vodId = item.id || `dd:${item.vod_id}`;
    card.addEventListener("click", () => openPlayer(vodId));
    return card;
  }

  /* ---------------- 首页渲染 ---------------- */

  function renderHero() {
    const hero = $("heroSection");
    const rec = (state.homeData && state.homeData.recommend) || [];
    if (!rec.length) {
      hero.hidden = true;
      return;
    }
    hero.hidden = false;
    const active = rec[state.heroIndex % rec.length];
    const rawPic = active.vod_pic || "";
    const posterUrl = /^http:\/\//i.test(rawPic) && location.protocol === "https:" ? imgProxy(rawPic) : rawPic;

    hero.textContent = "";

    const bg = document.createElement("div");
    bg.className = "hero-backdrop";
    bg.style.backgroundImage = `url("${posterUrl}")`;

    const vig = document.createElement("div");
    vig.className = "hero-vignette";

    const content = document.createElement("div");
    content.className = "hero-content";

    const left = document.createElement("div");
    const kicker = document.createElement("div");
    kicker.className = "hero-kicker";
    kicker.textContent = "精选推荐 · 高速多线路";

    const title = document.createElement("h1");
    title.className = "hero-title";
    title.textContent = active.vod_name;

    const meta = document.createElement("div");
    meta.className = "hero-meta";
    meta.textContent = active.vod_remarks || "高清在线播放";

    const cta = document.createElement("div");
    cta.className = "hero-cta";

    const playBtn = document.createElement("button");
    playBtn.className = "primary-btn";
    playBtn.innerHTML =
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M8 5.14v14l11-7-11-7z"/></svg> 立即观看';
    playBtn.addEventListener("click", () => openPlayer(`dd:${active.vod_id}`));

    const searchSameBtn = document.createElement("button");
    searchSameBtn.className = "secondary-btn";
    searchSameBtn.textContent = "全网搜同片";
    searchSameBtn.addEventListener("click", () => performSearch(active.vod_name));

    cta.append(playBtn, searchSameBtn);
    left.append(kicker, title, meta, cta);

    const posterWrap = document.createElement("div");
    posterWrap.className = "hero-poster-wrap";
    const pImg = document.createElement("img");
    applyPoster(pImg, active.vod_pic);
    pImg.alt = active.vod_name;
    posterWrap.appendChild(pImg);

    content.append(left, posterWrap);

    const strip = document.createElement("div");
    strip.className = "hero-strip";
    rec.forEach((item, idx) => {
      const thumb = document.createElement("button");
      thumb.className = `hero-thumb${idx === state.heroIndex ? " active" : ""}`;
      const tImg = document.createElement("img");
      applyPoster(tImg, item.vod_pic);
      tImg.alt = item.vod_name;
      tImg.loading = "lazy";
      const tInfo = document.createElement("div");
      tInfo.className = "hero-thumb-info";
      const tTitle = document.createElement("div");
      tTitle.className = "hero-thumb-title";
      tTitle.textContent = item.vod_name;
      const tRem = document.createElement("div");
      tRem.className = "hero-thumb-rem";
      tRem.textContent = item.vod_remarks || "推荐";
      tInfo.append(tTitle, tRem);
      thumb.append(tImg, tInfo);
      thumb.addEventListener("click", () => {
        state.heroIndex = idx;
        renderHero();
      });
      strip.appendChild(thumb);
    });

    hero.append(bg, vig, content, strip);
  }

  function renderHome(data) {
    state.homeData = data;
    renderHero();
    renderHistory();

    // 热搜词
    const hotList = data.hotSearch || [];
    const hotBar = $("hotBar");
    const hotChips = $("hotChips");
    if (hotList.length) {
      hotBar.hidden = false;
      hotChips.textContent = "";
      for (const h of hotList) {
        const btn = document.createElement("button");
        btn.className = "hot-chip";
        btn.textContent = h.vod_name;
        btn.addEventListener("click", () => openPlayer(`dd:${h.vod_id}`));
        hotChips.appendChild(btn);
      }
    }

    // 4 分类
    const container = $("categoriesContainer");
    container.textContent = "";
    for (const cat of data.categories || []) {
      const sec = document.createElement("section");
      sec.className = "section";
      sec.id = `cat-${cat.id}`;

      const head = document.createElement("div");
      head.className = "section-head";
      const h2 = document.createElement("h2");
      h2.className = "section-title";
      h2.textContent = cat.name;
      const en = document.createElement("span");
      en.className = "section-en";
      en.textContent = cat.en || "";
      head.append(h2, en);

      const grid = document.createElement("div");
      grid.className = "card-grid";
      for (const v of cat.videos || []) {
        grid.appendChild(createVodCard(v));
      }

      sec.append(head, grid);
      container.appendChild(sec);
    }

    // 列表页后台静默预取推荐与热门前 6 部（点击即 0~2ms 起播）
    const prefetchIds = [
      ...((data.recommend || []).slice(0, 4).map((x) => x.vod_id)),
      ...((data.categories && data.categories[0] && data.categories[0].videos || []).slice(0, 2).map((x) => x.vod_id)),
    ].filter(Boolean);
    if (prefetchIds.length) {
      fetch(`/fast/prefetch?ids=${[...new Set(prefetchIds)].join(",")}`).catch(() => {});
    }
  }

  async function loadHome() {
    try {
      const data = await apiGet("/home");
      renderHome(data);
    } catch (err) {
      $("categoriesContainer").innerHTML = `<div class="empty-state"><div class="empty-icon">⚠️</div><p>首页加载失败：${err.message}</p></div>`;
    }
  }

  /* ---------------- 搜索 ---------------- */

  async function performSearch(wd) {
    const keyword = String(wd || "").trim();
    if (!keyword) return;
    $("searchInput").value = keyword;
    showView("search");
    $("searchTitle").textContent = `正在搜索 “${keyword}”...`;
    $("searchRoutes").textContent = "";
    $("searchEmpty").hidden = true;

    const grid = $("searchGrid");
    grid.innerHTML = Array(6).fill('<div class="card-skeleton shimmer"></div>').join("");

    try {
      const data = await apiGet(`/search?wd=${encodeURIComponent(keyword)}&limit=48`);
      $("searchTitle").textContent = `“${data.wd}” 共找到 ${data.total} 条结果`;

      const routesEl = $("searchRoutes");
      routesEl.textContent = "";
      for (const r of data.routes || []) {
        const b = document.createElement("span");
        b.className = "route-badge";
        b.textContent = `${r.source}: ${r.n}`;
        routesEl.appendChild(b);
      }

      grid.textContent = "";
      if (!data.items || !data.items.length) {
        $("searchEmpty").hidden = false;
        return;
      }
      for (const item of data.items) {
        grid.appendChild(createVodCard(item));
      }
      // 搜索结果页静默预取前 4 条
      const topIds = data.items
        .slice(0, 4)
        .map((x) => String(x.id || "").replace(/^dd:/, ""))
        .filter(Boolean);
      if (topIds.length) {
        fetch(`/fast/prefetch?ids=${topIds.join(",")}`).catch(() => {});
      }
    } catch (err) {
      grid.textContent = "";
      $("searchTitle").textContent = `搜索失败：${err.message}`;
    }
  }

  /* ---------------- 播放器与 HLS ---------------- */

  function destroyHls() {
    if (state.hls) {
      try { state.hls.destroy(); } catch {}
      state.hls = null;
    }
  }

  function showVideoLoading(msg) {
    $("videoError").hidden = true;
    $("overlayMsg").textContent = msg || "正在解析播放线路...";
    $("videoOverlay").hidden = false;
  }

  function hideVideoLoading() {
    $("videoOverlay").hidden = true;
  }

  function showVideoError(title, desc) {
    hideVideoLoading();
    $("errorTitle").textContent = title || "当前线路不可播";
    $("errorDesc").textContent = desc || "";
    $("videoError").hidden = false;
  }

  function proxyStreamUrl(url) {
    return `/proxy?u=${encodeURIComponent(url)}`;
  }

  async function mountStream(url, playMeta = {}) {
    const video = $("videoPlayer");
    destroyHls();
    state.currentStreamUrl = url;
    $("videoError").hidden = true;

    const proxied = proxyStreamUrl(url);
    const isHttpsPage = location.protocol === "https:";
    const mustProxy = Boolean(playMeta.isMixedContent) || (isHttpsPage && /^http:\/\//i.test(url));
    const isHls =
      playMeta.player === "hls" ||
      playMeta.type === "hls" ||
      (!playMeta.player && (/\.m3u8(\?|#|$)/i.test(url) || /mpegurl/i.test(url)));

    const canNativeHls = Boolean(video.canPlayType && video.canPlayType("application/vnd.apple.mpegurl"));

    // 1. 原生播放（MP4/TS 或 iOS Safari 原生 HLS）：优先直连上游大厂 CDN，不占轻量服务器带宽；失败自动回退 /proxy
    if (!isHls || canNativeHls) {
      let triedProxy = mustProxy;
      const playSrc = (srcUrl) => {
        video.src = srcUrl;
        video.onloadeddata = () => {
          hideVideoLoading();
          video.play().catch(() => {});
        };
        video.onerror = () => {
          if (!triedProxy) {
            triedProxy = true;
            showVideoLoading("直连受限，自动切换服务端高速代理...");
            playSrc(proxied);
            return;
          }
          showVideoError(
            "当前视频流加载失败",
            playMeta.playerNote || "请点击“换线路”尝试其他源，或点击“复制直链”用外部播放器打开。"
          );
        };
      };
      playSrc(mustProxy ? proxied : url);
      return;
    }

    // 2. 非 Safari 桌面浏览器播 HLS：按需加载 hls.js 并走 /proxy 解决 CORS
    const HlsLib = await loadHlsLib();
    if (HlsLib && HlsLib.isSupported()) {
      const hls = new HlsLib({
        enableWorker: true,
        lowLatencyMode: false,
        manifestLoadingTimeOut: 20000,
        fragLoadingTimeOut: 20000,
      });
      state.hls = hls;
      hls.loadSource(proxied);
      hls.attachMedia(video);
      hls.on(HlsLib.Events.MANIFEST_PARSED, () => {
        hideVideoLoading();
        video.play().catch(() => {});
      });
      hls.on(HlsLib.Events.ERROR, (_ev, data) => {
        if (data && data.fatal) {
          showVideoError(
            "HLS 流播放失败（上游分片异常）",
            `错误类型: ${data.type} / ${data.details}。请点击“换线路”尝试其他源，或“复制直链”到 PotPlayer / VLC 播放。`
          );
        }
      });
    } else {
      video.src = proxied;
      video.onloadeddata = () => {
        hideVideoLoading();
        video.play().catch(() => {});
      };
    }
  }

  function renderSources() {
    const listEl = $("sourceList");
    const sources = (state.currentVod && state.currentVod.sources) || [];
    $("sourceCountHint").textContent = `${sources.length} 条线路`;
    listEl.textContent = "";

    for (const src of sources) {
      const btn = document.createElement("button");
      const isActive = state.currentSource && state.currentSource.source === src.source;
      btn.className = `source-pill${isActive ? " active" : ""}${src.cooling ? " cooling" : ""}`;
      const nameSpan = document.createElement("span");
      nameSpan.textContent = src.name || src.source;
      const qSpan = document.createElement("span");
      qSpan.className = "source-q";
      qSpan.textContent = src.cooling ? "冷却中" : src.quality;
      btn.append(nameSpan, qSpan);
      btn.addEventListener("click", () => {
        state.currentSource = src;
        state.epPage = 0;
        renderSources();
        renderEpisodes();
        playEpisode(state.currentEpisode, src.source);
      });
      listEl.appendChild(btn);
    }
  }

  function getActiveEpisodes() {
    if (!state.currentSource) return [];
    if (Array.isArray(state.currentSource.episodeList) && state.currentSource.episodeList.length) {
      return state.currentSource.episodeList;
    }
    const count = state.currentSource.episodes || 0;
    return Array.from({ length: count }, (_, i) => ({ episode: i + 1, title: `第${i + 1}集` }));
  }

  function renderEpisodes() {
    const rawEps = getActiveEpisodes();
    const eps = state.epReversed ? [...rawEps].reverse() : rawEps;
    const total = eps.length;
    const rangeTabs = $("epRangeTabs");
    const grid = $("episodeGrid");

    rangeTabs.textContent = "";
    grid.textContent = "";

    const totalPages = Math.ceil(total / EP_PAGE_SIZE);
    if (totalPages > 1) {
      rangeTabs.hidden = false;
      if (state.epPage >= totalPages) state.epPage = 0;
      for (let p = 0; p < totalPages; p++) {
        const start = p * EP_PAGE_SIZE + 1;
        const end = Math.min((p + 1) * EP_PAGE_SIZE, total);
        const tab = document.createElement("button");
        tab.className = `ep-range-tab${p === state.epPage ? " active" : ""}`;
        tab.textContent = `${start}-${end}`;
        tab.addEventListener("click", () => {
          state.epPage = p;
          renderEpisodes();
        });
        rangeTabs.appendChild(tab);
      }
    } else {
      rangeTabs.hidden = true;
      state.epPage = 0;
    }

    const slice = eps.slice(state.epPage * EP_PAGE_SIZE, (state.epPage + 1) * EP_PAGE_SIZE);
    const longMode = isLongEpisodeList(eps);
    grid.classList.toggle("long-titles", longMode);
    for (const ep of slice) {
      const btn = document.createElement("button");
      btn.className = `ep-btn${ep.episode === state.currentEpisode ? " active" : ""}`;
      fillEpisodeButton(btn, ep.title, longMode);
      btn.title = ep.title;
      btn.addEventListener("click", () => {
        playEpisode(ep.episode, state.currentSource ? state.currentSource.source : undefined);
      });
      grid.appendChild(btn);
    }
  }

  async function playEpisode(episodeNum, explicitSource) {
    if (!state.currentVod) return;
    state.currentEpisode = episodeNum;
    renderEpisodes();
    showVideoLoading(
      explicitSource
        ? `正在解析线路 [${explicitSource}] 第 ${episodeNum} 集...`
        : `正在智能优选线路并解析第 ${episodeNum} 集...`
    );

    const params = new URLSearchParams({ id: state.currentVod.id, episode: String(episodeNum) });
    if (explicitSource) params.set("source", explicitSource);

    try {
      // 走 HTTP/2 极速抢跑通道（预取命中 0~2ms，首次抢跑取最快可用线路）
      const res = await apiGet(`/fast/play?${params.toString()}`);
      if (!res.ok || !res.m3u8) {
        const reasons = (res.attempts || [])
          .map((a) => `${a.source}: ${a.msg || "失败"}`)
          .join(" | ");
        showVideoError(res.error || "线路解析失败", res.reason || res.hint || reasons);
        return;
      }

      // 同步选中实际命中的线路并刷新选集列表（防止不同线路集数标题不同）
      const matched = (state.currentVod.sources || []).find((s) => s.source === res.source);
      if (matched) {
        state.currentSource = matched;
        renderSources();
        renderEpisodes();
      }

      $("playerEpBadge").textContent = res.episode || `第${episodeNum}集`;
      $("playerSrcBadge").textContent = res.viaAggregate ? `${res.source} · 站外聚合` : (res.label || res.source);
      $("hudTitle").textContent = state.currentVod.name;
      $("hudSub").textContent = `${res.episode || `第${episodeNum}集`} · ${res.label || res.source}`;
      $("playerDrawer").hidden = true;

      saveHistory({
        id: state.currentVod.id,
        name: state.currentVod.name,
        pic: state.currentVod.pic,
        episode: episodeNum,
        episodeTitle: res.episode || `第${episodeNum}集`,
      });

      mountStream(res.m3u8, res);

      // 后台自动预取下一集，实现无缝秒切集
      const totalEps = getActiveEpisodes().length;
      if (totalEps && episodeNum < totalEps) {
        const rawId = String(state.currentVod.id).replace(/^dd:/, "");
        fetch(`/fast/prefetch?ids=${encodeURIComponent(rawId)}&episode=${episodeNum + 1}`).catch(() => {});
      }
    } catch (err) {
      showVideoError("请求播放接口失败", err.message);
    }
  }

  async function openPlayer(vodId, initialEpisode = 1) {
    showView("player");
    $("diagnosePanel").hidden = true;
    $("playerTitle").textContent = "加载影片信息...";
    $("playerEpBadge").textContent = "";
    $("playerSrcBadge").textContent = "";
    $("sourceList").textContent = "";
    $("episodeGrid").textContent = "";
    showVideoLoading("正在获取影片详情与可用线路...");

    try {
      const detail = await apiGet(`/detail?id=${encodeURIComponent(vodId)}&withEpisodes=1`);
      state.currentVod = detail;
      state.currentSource = (detail.sources && detail.sources[0]) || null;
      state.currentEpisode = initialEpisode || 1;
      state.epReversed = false;
      state.epPage = Math.floor((state.currentEpisode - 1) / EP_PAGE_SIZE);
      $("reverseEpBtn").textContent = "倒序";

      $("playerTitle").textContent = detail.name;
      applyPoster($("vodPoster"), detail.pic);
      $("vodName").textContent = detail.name;
      $("vodRemarks").textContent = detail.remarks || "";
      $("vodSynopsis").textContent = stripHtml(detail.content) || "暂无剧情简介";

      const tagsEl = $("vodTags");
      tagsEl.textContent = "";
      for (const t of [detail.year, detail.area, detail.src].filter(Boolean)) {
        const s = document.createElement("span");
        s.className = "vod-tag";
        s.textContent = t;
        tagsEl.appendChild(s);
      }

      renderSources();
      renderEpisodes();
      // 首次播放不锁死线路，让后端按源质量记忆 + 两轮兜底自动挑最稳的线路
      await playEpisode(state.currentEpisode, undefined);
    } catch (err) {
      showVideoError("影片详情加载失败", err.message);
    }
  }

  function switchNextSource() {
    const sources = (state.currentVod && state.currentVod.sources) || [];
    if (sources.length <= 1) {
      showToast("当前影片没有更多可切换的线路");
      return;
    }
    const curIdx = state.currentSource
      ? sources.findIndex((s) => s.source === state.currentSource.source)
      : -1;
    // 优先跳过已进入冷却的线路（如 CO4K）
    let next = null;
    for (let step = 1; step <= sources.length; step++) {
      const cand = sources[(curIdx + step) % sources.length];
      if (!cand.cooling) {
        next = cand;
        break;
      }
    }
    if (!next) next = sources[(curIdx + 1) % sources.length];
    state.currentSource = next;
    renderSources();
    renderEpisodes();
    playEpisode(state.currentEpisode, next.source);
  }

  /* ---------------- 健康状态指示与弹窗 ---------------- */

  async function refreshStatusDot() {
    try {
      const m = await apiGet("/metrics");
      const dot = $("statusDot");
      const txt = $("statusText");
      if (m.wasmReady) {
        dot.className = "status-dot ok";
        txt.textContent = `在线 · 命中率 ${Math.round((m.cache.hitRate || 0) * 100)}%`;
      } else {
        dot.className = "status-dot err";
        txt.textContent = "WASM 未就绪";
      }
    } catch {
      $("statusDot").className = "status-dot err";
      $("statusText").textContent = "服务离线";
    }
  }

  async function openStatusModal() {
    $("statusModal").hidden = false;
    const body = $("statusModalBody");
    body.textContent = "正在检测双路线与缓存指标...";

    try {
      const [h, m] = await Promise.all([apiGet("/health"), apiGet("/metrics")]);
      body.textContent = "";

      const grid = document.createElement("div");
      grid.className = "stat-grid";
      const stats = [
        ["运行时长", `${m.uptimeSec} 秒`],
        ["总请求 / 错误", `${m.requests.total} / ${m.requests.errors}`],
        ["缓存命中率", `${(m.cache.hitRate * 100).toFixed(1)}% (L1:${m.cache.l1Hit} L2:${m.cache.l2Hit})`],
      ];
      for (const [label, val] of stats) {
        const box = document.createElement("div");
        box.className = "stat-box";
        box.innerHTML = `<div class="stat-label">${label}</div><div class="stat-val">${val}</div>`;
        grid.appendChild(box);
      }
      body.appendChild(grid);

      // 路线 A
      const dd = h.routes.dduotv || {};
      const rowA = document.createElement("div");
      rowA.className = "route-row";
      rowA.innerHTML = `<span><strong>路线 A (dduotv)</strong> · ${dd.base || "未知"}</span><span class="${dd.ok ? "tag-ok" : "tag-err"}">${dd.ok ? `正常 (${dd.ms}ms)` : dd.error || "不可用"}</span>`;
      body.appendChild(rowA);

      // 路线 B
      for (const mac of h.routes.maccms || []) {
        const rowB = document.createElement("div");
        rowB.className = "route-row";
        rowB.innerHTML = `<span><strong>路线 B (${mac.name})</strong> · ${mac.host}</span><span class="${mac.ok ? "tag-ok" : "tag-err"}">${mac.ok ? `正常 (${mac.ms}ms · ${mac.total}部)` : "超时/受限"}</span>`;
        body.appendChild(rowB);
      }
    } catch (err) {
      body.textContent = `加载状态失败: ${err.message}`;
    }
  }

  /* ---------------- 事件绑定 ---------------- */

  function bindEvents() {
    $("brandBtn").addEventListener("click", (e) => {
      e.preventDefault();
      showView("home");
    });

    $("navTabs").addEventListener("click", (e) => {
      const btn = e.target.closest(".nav-tab");
      if (!btn) return;
      document.querySelectorAll(".nav-tab").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      const target = btn.dataset.target;
      showView("home");
      if (target !== "home") {
        const el = document.getElementById(target);
        if (el) el.scrollIntoView({ behavior: "smooth" });
      }
    });

    $("searchForm").addEventListener("submit", (e) => {
      e.preventDefault();
      performSearch($("searchInput").value);
    });

    $("searchBackBtn").addEventListener("click", () => showView("home"));
    $("playerBackBtn").addEventListener("click", () => showView(state.prevView || "home"));

    $("clearHistoryBtn").addEventListener("click", () => {
      localStorage.removeItem(HISTORY_KEY);
      renderHistory();
      showToast("已清空观看记录");
    });

    $("prevEpBtn").addEventListener("click", () => {
      if (state.currentEpisode <= 1) return showToast("已经是第一集了");
      playEpisode(state.currentEpisode - 1, state.currentSource ? state.currentSource.source : undefined);
    });

    $("nextEpBtn").addEventListener("click", () => {
      const total = getActiveEpisodes().length;
      if (total && state.currentEpisode >= total) return showToast("已经是最后一集了");
      playEpisode(state.currentEpisode + 1, state.currentSource ? state.currentSource.source : undefined);
    });

    $("switchNextSourceBtn").addEventListener("click", switchNextSource);
    $("errorNextSourceBtn").addEventListener("click", switchNextSource);
    $("retryPlayBtn").addEventListener("click", () => {
      playEpisode(state.currentEpisode, undefined);
    });

    $("reverseEpBtn").addEventListener("click", () => {
      state.epReversed = !state.epReversed;
      state.epPage = 0;
      $("reverseEpBtn").textContent = state.epReversed ? "正序" : "倒序";
      renderEpisodes();
    });

    $("copyUrlBtn").addEventListener("click", async () => {
      if (!state.currentStreamUrl) return showToast("当前暂无播放地址");
      try {
        await navigator.clipboard.writeText(state.currentStreamUrl);
        showToast("已复制真实播放直链，可粘贴到 PotPlayer / VLC");
      } catch {
        showToast("复制失败，请检查浏览器剪贴板权限");
      }
    });

    $("diagnoseBtn").addEventListener("click", async () => {
      if (!state.currentVod) return;
      const panel = $("diagnosePanel");
      const out = $("diagnoseOutput");
      panel.hidden = false;
      out.textContent = "正在逐层探测（详情 → 解析 → m3u8 → 子m3u8 → 分片）...";
      try {
        const res = await apiGet(`/diagnose?id=${encodeURIComponent(state.currentVod.id)}`);
        out.textContent = JSON.stringify(res, null, 2);
      } catch (err) {
        out.textContent = `诊断失败: ${err.message}`;
      }
    });

    $("closeDiagnoseBtn").addEventListener("click", () => {
      $("diagnosePanel").hidden = true;
    });

    $("videoPlayer").addEventListener("ended", () => {
      if (!$("autoNextToggle").checked) return;
      const total = getActiveEpisodes().length;
      if (state.currentEpisode < total) {
        showToast(`即将自动播放第 ${state.currentEpisode + 1} 集`);
        playEpisode(state.currentEpisode + 1, state.currentSource ? state.currentSource.source : undefined);
      }
    });

    bindCustomPlayerControls();

    $("statusBtn").addEventListener("click", openStatusModal);
    $("closeStatusModal").addEventListener("click", () => {
      $("statusModal").hidden = true;
    });
    $("statusModal").addEventListener("click", (e) => {
      if (e.target === $("statusModal")) $("statusModal").hidden = true;
    });
  }

  /* ---------------- 自定义手势影院播放器 ---------------- */

  function bindCustomPlayerControls() {
    const shell = $("videoShell");
    const video = $("videoPlayer");
    const gestureLayer = $("gestureLayer");
    const speedHud = $("speedHud");
    const gestureHud = $("gestureHud");
    const brightnessMask = $("brightnessMask");
    const progressWrap = $("progressWrap");
    const progressPlayed = $("progressPlayed");
    const progressBuffered = $("progressBuffered");
    const ctrlPlayBtn = $("ctrlPlayBtn");
    const ctrlTime = $("ctrlTime");
    const ctrlSpeedBtn = $("ctrlSpeedBtn");
    const drawer = $("playerDrawer");
    const drawerTitle = $("drawerTitle");
    const drawerBody = $("drawerBody");

    let hideTimer = null;
    let hudTimer = null;
    let isScrubbingBar = false;

    function showControls(autoHide = true) {
      shell.classList.remove("controls-hidden");
      clearTimeout(hideTimer);
      if (autoHide && !video.paused && drawer.hidden) {
        hideTimer = setTimeout(() => shell.classList.add("controls-hidden"), 3500);
      }
    }

    function flashGestureHud(text, duration = 900) {
      gestureHud.textContent = text;
      gestureHud.hidden = false;
      clearTimeout(hudTimer);
      if (duration > 0) {
        hudTimer = setTimeout(() => { gestureHud.hidden = true; }, duration);
      }
    }

    function togglePlay() {
      if (video.paused) {
        video.play().catch(() => {});
        flashGestureHud("▶ 继续播放");
      } else {
        video.pause();
        flashGestureHud("⏸ 已暂停");
      }
      showControls();
    }

    function syncTimeUi() {
      const cur = video.currentTime || 0;
      const dur = video.duration || 0;
      ctrlTime.textContent = `${formatTime(cur)} / ${formatTime(dur)}`;
      if (!isScrubbingBar && dur > 0) {
        progressPlayed.style.width = `${Math.min(100, (cur / dur) * 100)}%`;
      }
      if (dur > 0 && video.buffered && video.buffered.length > 0) {
        const end = video.buffered.end(video.buffered.length - 1);
        progressBuffered.style.width = `${Math.min(100, (end / dur) * 100)}%`;
      }
    }

    video.addEventListener("play", () => {
      ctrlPlayBtn.textContent = "⏸";
      video.playbackRate = state.playbackRate;
      showControls(true);
    });
    video.addEventListener("pause", () => {
      ctrlPlayBtn.textContent = "▶";
      showControls(false);
    });
    video.addEventListener("timeupdate", syncTimeUi);
    video.addEventListener("progress", syncTimeUi);
    video.addEventListener("loadedmetadata", syncTimeUi);

    ctrlPlayBtn.addEventListener("click", (e) => { e.stopPropagation(); togglePlay(); });
    $("ctrlNextBtn").addEventListener("click", (e) => {
      e.stopPropagation();
      const total = getActiveEpisodes().length;
      if (total && state.currentEpisode >= total) return showToast("已经是最后一集了");
      playEpisode(state.currentEpisode + 1, state.currentSource ? state.currentSource.source : undefined);
    });

    ctrlSpeedBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const idx = SPEED_STEPS.indexOf(state.playbackRate);
      state.playbackRate = SPEED_STEPS[(idx + 1) % SPEED_STEPS.length];
      video.playbackRate = state.playbackRate;
      ctrlSpeedBtn.textContent = `${state.playbackRate}x`;
      flashGestureHud(`倍速 ${state.playbackRate}x`);
      showControls();
    });

    function openDrawer(mode) {
      drawerBody.textContent = "";
      drawerBody.classList.remove("list-mode", "long-titles");
      if (mode === "episodes") {
        const eps = getActiveEpisodes();
        const longMode = isLongEpisodeList(eps);
        drawerTitle.textContent = `选集 (${eps.length})`;
        if (longMode) drawerBody.classList.add("long-titles");
        for (const ep of eps) {
          const btn = document.createElement("button");
          btn.className = `ep-btn${ep.episode === state.currentEpisode ? " active" : ""}`;
          fillEpisodeButton(btn, ep.title, longMode);
          btn.addEventListener("click", () => {
            drawer.hidden = true;
            playEpisode(ep.episode, state.currentSource ? state.currentSource.source : undefined);
          });
          drawerBody.appendChild(btn);
        }
      } else {
        drawerTitle.textContent = "切换播放线路";
        drawerBody.classList.add("list-mode");
        for (const src of (state.currentVod && state.currentVod.sources) || []) {
          const isActive = state.currentSource && state.currentSource.source === src.source;
          const btn = document.createElement("button");
          btn.className = `source-pill${isActive ? " active" : ""}${src.cooling ? " cooling" : ""}`;
          btn.style.justifyContent = "space-between";
          btn.innerHTML = `<span>${src.name || src.source}</span><span class="source-q">${src.cooling ? "冷却中" : src.quality}</span>`;
          btn.addEventListener("click", () => {
            drawer.hidden = true;
            state.currentSource = src;
            renderSources();
            renderEpisodes();
            playEpisode(state.currentEpisode, src.source);
          });
          drawerBody.appendChild(btn);
        }
      }
      drawer.hidden = false;
      showControls(false);
    }

    $("ctrlEpisodesBtn").addEventListener("click", (e) => { e.stopPropagation(); openDrawer("episodes"); });
    $("ctrlSourcesBtn").addEventListener("click", (e) => { e.stopPropagation(); openDrawer("sources"); });
    $("drawerCloseBtn").addEventListener("click", (e) => { e.stopPropagation(); drawer.hidden = true; showControls(); });

    function updateRotationClass() {
      if (!state.isWebFullscreen) {
        shell.classList.remove("rotated-landscape");
        return;
      }
      // 手机处于竖屏时自动旋转 90° 横屏铺满（配合 PWA 无地址栏即真全屏）
      const isPortrait = window.innerHeight > window.innerWidth;
      shell.classList.toggle("rotated-landscape", IS_IOS && isPortrait);
    }

    function setFullscreen(enable) {
      state.isWebFullscreen = enable;
      document.body.classList.toggle("in-fullscreen", enable);
      shell.classList.toggle("web-fullscreen", enable);
      updateRotationClass();
      $("hudExitFullBtn").hidden = !enable;
      if (enable && shell.requestFullscreen && !IS_IOS) {
        shell.requestFullscreen().catch(() => {});
        if (screen.orientation && screen.orientation.lock) {
          screen.orientation.lock("landscape").catch(() => {});
        }
      } else if (!enable && document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      }
      showControls();
    }

    window.addEventListener("resize", updateRotationClass);
    $("ctrlFullBtn").addEventListener("click", (e) => { e.stopPropagation(); setFullscreen(!state.isWebFullscreen); });
    $("hudExitFullBtn").addEventListener("click", (e) => { e.stopPropagation(); setFullscreen(false); });

    // 系统原生全屏按钮（彻底隐藏 Safari 地址栏，适合非 PWA 直接看片）
    const nativeFullBtn = $("ctrlNativeFullBtn");
    if (nativeFullBtn) {
      nativeFullBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (typeof video.webkitEnterFullscreen === "function") {
          video.webkitEnterFullscreen();
        } else if (shell.requestFullscreen) {
          shell.requestFullscreen().catch(() => {});
        } else {
          setFullscreen(!state.isWebFullscreen);
        }
      });
    }

    document.addEventListener("fullscreenchange", () => {
      if (!document.fullscreenElement && state.isWebFullscreen && !IS_IOS) {
        setFullscreen(false);
      }
    });

    // 安全单次跳转（绝不在拖动过程中高频写 video.currentTime，防止 iOS 视频解码器卡死只剩声音）
    function commitSeek(targetSec) {
      if (!Number.isFinite(video.duration) || video.duration <= 0) return;
      const clamped = Math.max(0, Math.min(Math.max(0, video.duration - 0.5), targetSec));
      const wasPlaying = !video.paused;
      const onSeeked = () => {
        video.removeEventListener("seeked", onSeeked);
        if (wasPlaying) {
          video.play().catch(() => {});
        }
      };
      video.addEventListener("seeked", onSeeked, { once: true });
      try {
        if (typeof video.fastSeek === "function" && IS_IOS) {
          video.fastSeek(clamped);
        } else {
          video.currentTime = clamped;
        }
      } catch {
        video.currentTime = clamped;
      }
    }

    // 进度条拖动：拖动时只预览 UI，松手才真正跳转一次
    let pendingBarSeek = null;

    function previewBarByPointer(e) {
      const rect = progressWrap.getBoundingClientRect();
      const rotated = shell.classList.contains("rotated-landscape");
      const ratio = rotated
        ? Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height))
        : Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      progressPlayed.style.width = `${ratio * 100}%`;
      if (Number.isFinite(video.duration) && video.duration > 0) {
        pendingBarSeek = ratio * video.duration;
        flashGestureHud(`${formatTime(pendingBarSeek)} / ${formatTime(video.duration)}`, 0);
      }
    }

    progressWrap.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      isScrubbingBar = true;
      pendingBarSeek = null;
      progressWrap.setPointerCapture(e.pointerId);
      previewBarByPointer(e);
    });
    progressWrap.addEventListener("pointermove", (e) => {
      if (!isScrubbingBar) return;
      previewBarByPointer(e);
    });
    progressWrap.addEventListener("pointerup", () => {
      if (isScrubbingBar && pendingBarSeek !== null) {
        commitSeek(pendingBarSeek);
      }
      isScrubbingBar = false;
      pendingBarSeek = null;
      gestureHud.hidden = true;
      showControls();
    });
    progressWrap.addEventListener("pointercancel", () => {
      isScrubbingBar = false;
      pendingBarSeek = null;
      gestureHud.hidden = true;
    });

    // 屏幕手势：单击显隐 / 双击播放暂停 / 长按 2x 快进 / 左右滑调进度 / 上下滑亮度与音量
    let startX = 0, startY = 0, startTime = 0, startBright = 1, startVol = 1;
    let mode = "none"; // none | hold | seek | bright | vol
    let holdTimer = null;
    let lastTapAt = 0;
    let singleTapTimer = null;
    let seekTarget = 0;

    function clearHold() {
      clearTimeout(holdTimer);
      holdTimer = null;
      if (mode === "hold") {
        video.playbackRate = state.playbackRate;
        speedHud.hidden = true;
      }
    }

    gestureLayer.addEventListener("pointerdown", (e) => {
      if (!drawer.hidden) {
        drawer.hidden = true;
        showControls();
        return;
      }
      gestureLayer.setPointerCapture(e.pointerId);
      startX = e.clientX;
      startY = e.clientY;
      startTime = video.currentTime || 0;
      startBright = state.brightness;
      startVol = video.volume;
      seekTarget = startTime;
      mode = "none";

      clearTimeout(holdTimer);
      holdTimer = setTimeout(() => {
        if (mode === "none" && !video.paused) {
          mode = "hold";
          video.playbackRate = 2.0;
          speedHud.hidden = false;
        }
      }, 360);
    });

    gestureLayer.addEventListener("pointermove", (e) => {
      if (e.buttons === 0 && e.pointerType === "mouse") return;
      const rotated = shell.classList.contains("rotated-landscape");
      // 顺时针旋转 90° 时，屏幕的上下即视频的左右，屏幕的左右即视频的上下
      const rawDx = e.clientX - startX;
      const rawDy = e.clientY - startY;
      const dx = rotated ? rawDy : rawDx;
      const dy = rotated ? -rawDx : rawDy;

      if (mode === "hold") return;

      if (mode === "none" && (Math.abs(dx) > 12 || Math.abs(dy) > 12)) {
        clearTimeout(holdTimer);
        if (Math.abs(dx) >= Math.abs(dy)) {
          mode = "seek";
        } else if (IS_IOS) {
          // iOS Safari 禁止网页 JS 修改 video.volume（只读），上下滑统一调节画面亮度，避免假音量提示
          mode = "bright";
        } else {
          const rect = gestureLayer.getBoundingClientRect();
          mode = startX < rect.left + rect.width / 2 ? "bright" : "vol";
        }
      }

      const rect = gestureLayer.getBoundingClientRect();
      const spanW = rotated ? rect.height : rect.width;
      const spanH = rotated ? rect.width : rect.height;

      if (mode === "seek" && Number.isFinite(video.duration) && video.duration > 0) {
        const deltaSec = (dx / spanW) * Math.min(180, Math.max(60, video.duration * 0.25));
        seekTarget = Math.max(0, Math.min(video.duration, startTime + deltaSec));
        const sign = deltaSec >= 0 ? "+" : "";
        flashGestureHud(
          `${deltaSec >= 0 ? "⏩" : "⏪"} ${formatTime(seekTarget)} / ${formatTime(video.duration)} (${sign}${Math.round(deltaSec)}s)`,
          0
        );
        progressPlayed.style.width = `${(seekTarget / video.duration) * 100}%`;
      } else if (mode === "bright") {
        const nextB = Math.max(0.25, Math.min(1, startBright - dy / spanH));
        state.brightness = nextB;
        brightnessMask.style.opacity = String((1 - nextB) * 0.75);
        flashGestureHud(`☀️ 亮度 ${Math.round(nextB * 100)}%`, 0);
      } else if (mode === "vol") {
        const nextV = Math.max(0, Math.min(1, startVol - dy / spanH));
        video.volume = nextV;
        flashGestureHud(`🔊 音量 ${Math.round(nextV * 100)}%`, 0);
      }
    });

    gestureLayer.addEventListener("pointerup", () => {
      const prevMode = mode;
      clearHold();
      if (prevMode === "seek") {
        commitSeek(seekTarget);
        gestureHud.hidden = true;
      } else if (prevMode === "bright" || prevMode === "vol") {
        gestureHud.hidden = true;
      } else if (prevMode === "none") {
        const now = Date.now();
        if (now - lastTapAt < 260) {
          clearTimeout(singleTapTimer);
          lastTapAt = 0;
          togglePlay();
        } else {
          lastTapAt = now;
          singleTapTimer = setTimeout(() => {
            if (shell.classList.contains("controls-hidden")) showControls(true);
            else shell.classList.add("controls-hidden");
          }, 260);
        }
      }
      mode = "none";
    });

    gestureLayer.addEventListener("pointercancel", () => {
      clearHold();
      gestureHud.hidden = true;
      mode = "none";
    });
  }

  /* ---------------- 启动 ---------------- */

  document.addEventListener("DOMContentLoaded", () => {
    bindEvents();
    loadHome();
    refreshStatusDot();
    setInterval(refreshStatusDot, 30000);
  });
})();
