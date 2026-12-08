"use strict";

(() => {
  const HISTORY_KEY = "xiaowang_watch_history_v1";
  const MAX_HISTORY = 12;
  const EP_PAGE_SIZE = 50;
  const SPEED_STEPS = [1.0, 1.25, 1.5, 2.0, 0.75];
  const IS_IOS =
    /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

  // 全部手绘可爱圆润 SVG 图标（彻底替代所有 Emoji）
  const ICONS = {
    play: '<svg viewBox="0 0 24 24" width="19" height="19" fill="currentColor"><path d="M7.5 5.8C7.5 4.6 8.8 3.9 9.8 4.5l9.4 6.2c.9.6.9 1.9 0 2.5l-9.4 6.2c-1 .7-2.3 0-2.3-1.2V5.8z"/></svg>',
    pause: '<svg viewBox="0 0 24 24" width="19" height="19" fill="currentColor"><rect x="6" y="4.5" width="4.2" height="15" rx="2.1"/><rect x="13.8" y="4.5" width="4.2" height="15" rx="2.1"/></svg>',
    forward: '<svg viewBox="0 0 24 24" width="17" height="17" fill="currentColor"><path d="M4 6.5c0-1 1.1-1.6 1.9-1l5.6 4.2v-3.2c0-1 1.1-1.6 1.9-1l7.1 5.3c.7.5.7 1.5 0 2l-7.1 5.3c-.8.6-1.9 0-1.9-1v-3.2l-5.6 4.2c-.8.6-1.9 0-1.9-1v-11z"/></svg>',
    rewind: '<svg viewBox="0 0 24 24" width="17" height="17" fill="currentColor"><path d="M20 6.5c0-1-1.1-1.6-1.9-1l-5.6 4.2v-3.2c0-1-1.1-1.6-1.9-1l-7.1 5.3c-.7.5-.7 1.5 0 2l7.1 5.3c.8.6 1.9 0 1.9-1v-3.2l5.6 4.2c.8.6 1.9 0 1.9-1v-11z"/></svg>',
    sun: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4l1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4m11.4-11.4l1.4-1.4"/></svg>',
    vol: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5L6 9H3v6h3l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a9 9 0 0 1 0 14"/></svg>',
    spark: '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M12 2l2.4 6.4L21 10.8l-6.6 2.4L12 20l-2.4-6.8L3 10.8l6.6-2.4z"/></svg>',
  };

  const state = {
    homeData: null,
    heroIndex: 0,
    rankingData: null,
    rankingTab: 0,
    filter: { typeName: "电影", sort: "hits", cls: "", area: "", year: "", page: 1, hasMore: false },
    prevView: "home",
    currentView: "home",
    currentVod: null,
    currentSource: null,
    sourceLatencies: {},
    currentEpisode: 1,
    currentStreamUrl: "",
    epReversed: false,
    epPage: 0,
    hls: null,
    proxyHosts: new Set(),
    playbackRate: 1.0,
    brightness: 1.0,
    isWebFullscreen: false,
  };

  const $ = (id) => document.getElementById(id);

  function formatTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return "00:00";
    const s = Math.floor(sec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const pad = (n) => String(n).padStart(2, "0");
    return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
  }

  function imgProxy(url) {
    if (!url) return "";
    return `/image?url=${encodeURIComponent(url)}`;
  }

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
    toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
  }

  async function apiGet(path, retries = 1) {
    const resp = await fetch(path);
    const ct = resp.headers.get("content-type") || "";
    if (!ct.includes("application/json")) {
      if (retries > 0 && (resp.status >= 500 || resp.status === 0)) {
        await new Promise((r) => setTimeout(r, 600));
        return apiGet(path, retries - 1);
      }
      throw new Error(`服务响应异常 (HTTP ${resp.status})，请点重试`);
    }
    const data = await resp.json();
    if (!resp.ok && !data.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    return data;
  }

  let hlsLoaderPromise = null;
  function loadHlsLib() {
    if (window.Hls) return Promise.resolve(window.Hls);
    if (hlsLoaderPromise) return hlsLoaderPromise;
    const cdns = [
      "/hls.min.js",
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

  /* ---------------- 观看历史 ---------------- */

  function loadHistory() {
    try {
      const list = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
      return Array.isArray(list) ? list : [];
    } catch { return []; }
  }

  function saveHistory(entry) {
    const list = loadHistory().filter((item) => item.id !== entry.id);
    list.unshift({ ...entry, at: Date.now() });
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, MAX_HISTORY))); } catch {}
    renderHistory();
  }

  function renderHistory() {
    const list = loadHistory();
    const sec = $("historySection");
    const row = $("historyRow");
    if (!list.length) { sec.hidden = true; return; }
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
    $("rankingView").hidden = name !== "ranking";
    $("filterView").hidden = name !== "filter";
    $("searchView").hidden = name !== "search";
    $("playerView").hidden = name !== "player";

    if (name !== "player") {
      document.body.classList.remove("in-fullscreen");
      $("videoShell").classList.remove("web-fullscreen", "rotated-landscape");
      state.isWebFullscreen = false;
      destroyHls();
      const video = $("videoPlayer");
      video.pause();
      video.removeAttribute("src");
      video.load();
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function setActiveNav(view, typeName) {
    document.querySelectorAll(".nav-tab").forEach((b) => {
      const match = b.dataset.view === view && (!typeName || b.dataset.type === typeName);
      b.classList.toggle("active", match);
    });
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
      srcTag.textContent = item.src === "dduotv" ? "双源高清" : "红牛高清";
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
    playHover.innerHTML = `<span>${ICONS.play}</span>`;
    posterWrap.appendChild(playHover);

    const body = document.createElement("div");
    body.className = "vod-card-body";
    const title = document.createElement("h3");
    title.className = "vod-card-title";
    title.textContent = item.name || item.vod_name || "未命名";
    body.appendChild(title);

    const areaText = Array.isArray(item.vod_area) ? item.vod_area.join("/") : (item.area || item.vod_area || "");
    const subText = [item.year || item.vod_year, areaText, item.type || item.type_name].filter(Boolean).join(" · ");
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

  /* ---------------- 视图 1：首页 ---------------- */

  function renderHero() {
    const hero = $("heroSection");
    const rec = (state.homeData && state.homeData.recommend) || [];
    if (!rec.length) { hero.hidden = true; return; }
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
    kicker.innerHTML = `${ICONS.spark}<span>小王宝宝今日精选</span>`;

    const title = document.createElement("h1");
    title.className = "hero-title";
    title.textContent = active.vod_name;

    const meta = document.createElement("div");
    meta.className = "hero-meta";
    meta.textContent = active.vod_remarks || "BB蓝光 + 红牛高清双源秒播";

    const cta = document.createElement("div");
    cta.className = "hero-cta";

    const playBtn = document.createElement("button");
    playBtn.className = "primary-btn";
    playBtn.innerHTML = `${ICONS.play}<span>立即观看</span>`;
    playBtn.addEventListener("click", () => openPlayer(active.id || `dd:${active.vod_id}`));

    const rankBtn = document.createElement("button");
    rankBtn.className = "secondary-btn";
    rankBtn.textContent = "去逛排行榜";
    rankBtn.addEventListener("click", () => openRankingView());

    cta.append(playBtn, rankBtn);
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
      thumb.addEventListener("click", () => { state.heroIndex = idx; renderHero(); });
      strip.appendChild(thumb);
    });

    hero.append(bg, vig, content, strip);
  }

  function renderHome(data) {
    state.homeData = data;
    renderHero();
    renderHistory();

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

    const container = $("categoriesContainer");
    container.textContent = "";
    for (const cat of data.categories || []) {
      const sec = document.createElement("section");
      sec.className = "section";

      const head = document.createElement("div");
      head.className = "section-head";
      const h2 = document.createElement("h2");
      h2.className = "section-title";
      h2.textContent = cat.name;
      const moreBtn = document.createElement("button");
      moreBtn.className = "section-more";
      moreBtn.textContent = `全部${cat.name} →`;
      moreBtn.addEventListener("click", () => openFilterView(cat.name));
      head.append(h2, moreBtn);

      const grid = document.createElement("div");
      grid.className = "card-grid";
      for (const v of cat.videos || []) grid.appendChild(createVodCard(v));

      sec.append(head, grid);
      container.appendChild(sec);
    }
  }

  async function loadHome() {
    try {
      const data = await apiGet("/home");
      renderHome(data);
    } catch (err) {
      $("categoriesContainer").innerHTML = `<div class="empty-state"><p>首页加载失败：${err.message}</p></div>`;
    }
  }

  /* ---------------- 视图 2：独立热播排行榜 ---------------- */

  async function openRankingView() {
    setActiveNav("ranking");
    showView("ranking");
    const listEl = $("rankingList");
    if (!state.rankingData) {
      listEl.innerHTML = Array(6).fill('<div class="card-skeleton shimmer" style="aspect-ratio:auto;height:130px"></div>').join("");
      try {
        const res = await apiGet("/ranking");
        state.rankingData = res.rankings || [];
      } catch (err) {
        listEl.innerHTML = `<div class="empty-state"><p>排行榜加载失败：${err.message}</p></div>`;
        return;
      }
    }
    renderRanking();
  }

  function renderRanking() {
    const rankings = state.rankingData || [];
    const tabsEl = $("rankingTabs");
    const listEl = $("rankingList");
    tabsEl.textContent = "";
    listEl.textContent = "";

    rankings.forEach((group, idx) => {
      const tab = document.createElement("button");
      tab.className = `pill-tab${idx === state.rankingTab ? " active" : ""}`;
      tab.textContent = `${group.type_name}榜`;
      tab.addEventListener("click", () => { state.rankingTab = idx; renderRanking(); });
      tabsEl.appendChild(tab);
    });

    const active = rankings[state.rankingTab];
    if (!active || !active.videos || !active.videos.length) {
      listEl.innerHTML = '<div class="empty-state"><p>暂无榜单数据</p></div>';
      return;
    }

    active.videos.forEach((v, idx) => {
      const card = document.createElement("article");
      card.className = "rank-card";

      const num = document.createElement("div");
      num.className = `rank-num${idx < 3 ? ` top${idx + 1}` : ""}`;
      num.textContent = String(idx + 1);

      const img = document.createElement("img");
      img.className = "rank-poster";
      applyPoster(img, v.vod_pic);
      img.alt = v.vod_name;
      img.loading = "lazy";

      const info = document.createElement("div");
      info.className = "rank-info";
      const t = document.createElement("h3");
      t.className = "rank-title";
      t.textContent = v.vod_name;
      const meta = document.createElement("div");
      meta.className = "rank-meta";
      meta.textContent = [v.vod_year, v.vod_area, v.vod_actor ? `主演：${v.vod_actor.slice(0, 24)}` : ""].filter(Boolean).join(" · ");
      const desc = document.createElement("p");
      desc.className = "rank-desc";
      desc.textContent = stripHtml(v.vod_content) || "点击立即高清播放";

      info.append(t, meta, desc);
      card.append(num, img, info);
      card.addEventListener("click", () => openPlayer(v.id || `dd:${v.vod_id}`));
      listEl.appendChild(card);
    });
  }

  /* ---------------- 视图 3：独立分类筛选片库 ---------------- */

  async function openFilterView(typeName) {
    setActiveNav("filter", typeName);
    showView("filter");
    state.filter = { typeName, sort: "hits", cls: "", area: "", year: "", page: 1, hasMore: false };
    $("filterHeading").textContent = `${typeName}片库`;
    document.querySelectorAll("#filterSortTabs .pill-tab").forEach((b) => {
      b.classList.toggle("active", b.dataset.sort === "hits");
    });
    await loadFilterPage(true);
  }

  function renderFilterPanel(filters) {
    const panel = $("filterPanel");
    panel.textContent = "";
    const rows = [
      { key: "cls", label: "类型", items: filters.class || [] },
      { key: "area", label: "地区", items: filters.area || [] },
      { key: "year", label: "年份", items: filters.year || [] },
    ];
    for (const r of rows) {
      if (!r.items.length) continue;
      const row = document.createElement("div");
      row.className = "filter-row";
      const lbl = document.createElement("span");
      lbl.className = "filter-label";
      lbl.textContent = r.label;
      const opts = document.createElement("div");
      opts.className = "filter-options";

      const allBtn = document.createElement("button");
      allBtn.className = `filter-chip${state.filter[r.key] === "" ? " active" : ""}`;
      allBtn.textContent = "全部";
      allBtn.addEventListener("click", () => { state.filter[r.key] = ""; state.filter.page = 1; loadFilterPage(true); });
      opts.appendChild(allBtn);

      for (const val of r.items) {
        const chip = document.createElement("button");
        chip.className = `filter-chip${state.filter[r.key] === val ? " active" : ""}`;
        chip.textContent = val;
        chip.addEventListener("click", () => { state.filter[r.key] = val; state.filter.page = 1; loadFilterPage(true); });
        opts.appendChild(chip);
      }
      row.append(lbl, opts);
      panel.appendChild(row);
    }
  }

  async function loadFilterPage(reset) {
    const grid = $("filterGrid");
    const moreWrap = $("filterMoreWrap");
    if (reset) {
      grid.innerHTML = Array(6).fill('<div class="card-skeleton shimmer"></div>').join("");
      moreWrap.hidden = true;
    }

    const q = new URLSearchParams({
      type_name: state.filter.typeName,
      sort: state.filter.sort,
      page: String(state.filter.page),
    });
    if (state.filter.cls) q.set("class", state.filter.cls);
    if (state.filter.area) q.set("area", state.filter.area);
    if (state.filter.year) q.set("year", state.filter.year);

    try {
      const res = await apiGet(`/filter?${q.toString()}`);
      renderFilterPanel(res.filters || {});
      if (reset) grid.textContent = "";
      for (const item of res.items || []) grid.appendChild(createVodCard(item));
      state.filter.hasMore = Boolean(res.hasMore);
      moreWrap.hidden = !state.filter.hasMore;
      if (reset && (!res.items || !res.items.length)) {
        grid.innerHTML = '<div class="empty-state" style="grid-column:1/-1"><p>该筛选条件下暂无影片</p></div>';
      }
    } catch (err) {
      if (reset) grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1"><p>加载失败：${err.message}</p></div>`;
    }
  }

  /* ---------------- 视图 4：搜索 ---------------- */

  async function performSearch(wd) {
    const keyword = String(wd || "").trim();
    if (!keyword) return;
    $("searchInput").value = keyword;
    showView("search");
    $("searchTitle").textContent = `正在搜 “${keyword}”...`;
    $("searchRoutes").textContent = "";
    $("searchEmpty").hidden = true;

    const grid = $("searchGrid");
    grid.innerHTML = Array(6).fill('<div class="card-skeleton shimmer"></div>').join("");

    try {
      const data = await apiGet(`/search?wd=${encodeURIComponent(keyword)}&limit=48`);
      $("searchTitle").textContent = `“${data.wd}” 找到 ${data.total} 部`;

      const routesEl = $("searchRoutes");
      routesEl.textContent = "";
      for (const r of data.routes || []) {
        const b = document.createElement("span");
        b.className = "route-badge";
        b.textContent = `${r.source === "dduotv" ? "BB蓝光库" : r.source}: ${r.n}`;
        routesEl.appendChild(b);
      }

      grid.textContent = "";
      if (!data.items || !data.items.length) { $("searchEmpty").hidden = false; return; }
      for (const item of data.items) grid.appendChild(createVodCard(item));
    } catch (err) {
      grid.textContent = "";
      $("searchTitle").textContent = `搜索失败：${err.message}`;
    }
  }

  /* ---------------- 视图 5：播放器（优先直连大厂 CDN 省服务器流量 + 纯 SVG） ---------------- */

  function destroyHls() {
    if (state.hls) {
      try { state.hls.destroy(); } catch {}
      state.hls = null;
    }
  }

  function showVideoLoading(msg) {
    $("videoError").hidden = true;
    $("overlayMsg").textContent = msg || "小王宝宝正在解析高清线路...";
    $("videoOverlay").hidden = false;
  }

  function hideVideoLoading() { $("videoOverlay").hidden = true; }

  function showVideoError(title, desc) {
    hideVideoLoading();
    $("errorTitle").textContent = title || "当前线路暂不可播";
    $("errorDesc").textContent = desc || "";
    $("videoError").hidden = false;
  }

  function proxyStreamUrl(url) { return `/proxy?u=${encodeURIComponent(url)}`; }

  async function mountStream(url, playMeta = {}) {
    const video = $("videoPlayer");
    destroyHls();
    state.currentStreamUrl = url;
    $("videoError").hidden = true;

    const proxied = proxyStreamUrl(url);
    const isHttpsPage = location.protocol === "https:";
    let streamHost = "";
    try { streamHost = new URL(url).host; } catch {}
    const mustProxy =
      Boolean(playMeta.isMixedContent) ||
      (isHttpsPage && /^http:\/\//i.test(url)) ||
      (streamHost && state.proxyHosts.has(streamHost));
    const isHls =
      playMeta.player === "hls" ||
      playMeta.type === "hls" ||
      (!playMeta.player && (/\.m3u8(\?|#|$)/i.test(url) || /mpegurl/i.test(url)));

    const canNativeHls = Boolean(video.canPlayType && video.canPlayType("application/vnd.apple.mpegurl"));

    // 1. MP4 / iOS Safari 原生 HLS：优先直连（零服务器流量），失败时平滑切换 /proxy 并调用 load()
    if (!isHls || canNativeHls) {
      let triedProxy = mustProxy;
      const playSrc = (srcUrl) => {
        const onReady = () => {
          hideVideoLoading();
          video.play().catch(() => {});
        };
        video.onloadedmetadata = onReady;
        video.oncanplay = onReady;
        video.onloadeddata = onReady;
        video.onplaying = hideVideoLoading;
        video.onerror = () => {
          if (!triedProxy) {
            triedProxy = true;
            if (streamHost) state.proxyHosts.add(streamHost);
            showVideoLoading("正在切换高速代理通道...");
            playSrc(proxied);
            return;
          }
          showVideoError("当前视频流加载失败", "请点击「切线路」试试另一条高清线路");
        };
        video.src = srcUrl;
        video.load();
      };
      playSrc(mustProxy ? proxied : url);
      return;
    }

    // 2. 桌面浏览器播 HLS：先直连上游 HTTPS m3u8（红牛带 ACAO:*，零服务器流量！），若报 CORS 再回退 /proxy
    const HlsLib = await loadHlsLib();
    if (HlsLib && HlsLib.isSupported()) {
      let triedProxy = mustProxy;
      const startHls = (srcUrl) => {
        destroyHls();
        const hls = new HlsLib({
          enableWorker: true,
          lowLatencyMode: false,
          startFragPrefetch: true,
          maxBufferLength: 60,
          maxMaxBufferLength: 120,
          backBufferLength: 60,
          manifestLoadingTimeOut: 15000,
          fragLoadingTimeOut: 25000,
          fragLoadingMaxRetry: 4,
          nudgeMaxRetry: 6,
        });
        state.hls = hls;
        hls.loadSource(srcUrl);
        hls.attachMedia(video);
        let waitTimer = null;
        video.onwaiting = () => {
          clearTimeout(waitTimer);
          waitTimer = setTimeout(() => {
            if (video.readyState < 3 && $("videoError").hidden) {
              showVideoLoading("正在缓冲视频分片，请稍候...");
            }
          }, 400);
        };
        const clearWait = () => { clearTimeout(waitTimer); hideVideoLoading(); };
        video.onplaying = clearWait;
        video.oncanplay = clearWait;
        video.onseeked = clearWait;
        hls.on(HlsLib.Events.MANIFEST_PARSED, () => {
          clearWait();
          video.play().catch(() => {});
        });
        hls.on(HlsLib.Events.ERROR, (_ev, data) => {
          if (data && data.fatal) {
            if (!triedProxy) {
              triedProxy = true;
              if (streamHost) state.proxyHosts.add(streamHost);
              showVideoLoading("直连跨域受限，切换高速代理中...");
              startHls(proxied);
              return;
            }
            showVideoError("视频流加载失败", "请点击「切线路」尝试另一条高清源");
          }
        });
      };
      startHls(mustProxy ? proxied : url);
    } else {
      video.src = proxied;
      video.onloadeddata = () => { hideVideoLoading(); video.play().catch(() => {}); };
    }
  }

  function isLongEpisodeList(eps) {
    if (!eps || !eps.length) return false;
    const sample = eps.slice(0, 12);
    const longCount = sample.filter((e) => String(e.title || "").trim().length > 6).length;
    return longCount >= Math.max(1, Math.floor(sample.length / 3));
  }

  function fillEpisodeButton(btn, title, isLong) {
    const raw = String(title || "").trim();
    if (!isLong) { btn.textContent = raw; return; }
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

  function createLatencyBadge(sourceKey) {
    const info = state.sourceLatencies && state.sourceLatencies[sourceKey];
    if (!info) return null;
    const badge = document.createElement("span");
    if (!info.ok) {
      badge.className = "source-ms fail";
      badge.textContent = "暂不可用";
    } else {
      badge.className = `source-ms${info.ms > 1200 ? " slow" : ""}`;
      badge.textContent = `${info.ms}ms`;
    }
    return badge;
  }

  function renderSources() {
    const listEl = $("sourceList");
    const sources = (state.currentVod && state.currentVod.sources) || [];
    $("sourceCountHint").textContent = `${sources.length} 条高清线路`;
    listEl.textContent = "";

    for (const src of sources) {
      const btn = document.createElement("button");
      const isActive = state.currentSource && state.currentSource.source === src.source;
      btn.className = `source-pill${isActive ? " active" : ""}`;
      const nameSpan = document.createElement("span");
      nameSpan.textContent = src.name || src.source;
      const qSpan = document.createElement("span");
      qSpan.className = "source-q";
      qSpan.textContent = `${src.episodes}集`;
      btn.append(nameSpan, qSpan);
      const msBadge = createLatencyBadge(src.source);
      if (msBadge) btn.appendChild(msBadge);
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
        tab.addEventListener("click", () => { state.epPage = p; renderEpisodes(); });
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
        ? `正在切换到指定线路第 ${episodeNum} 集...`
        : `小王宝宝正在双源测速，为你优选最高清的线路...`
    );

    const params = new URLSearchParams({ id: state.currentVod.id, episode: String(episodeNum) });
    if (explicitSource) params.set("source", explicitSource);

    try {
      const res = await apiGet(`/fast/play?${params.toString()}`);
      if (res.sourceLatencies) {
        state.sourceLatencies = { ...state.sourceLatencies, ...res.sourceLatencies };
        renderSources();
      }
      if (!res.ok || !res.m3u8) {
        showVideoError(res.error || "线路暂不可播", res.reason || res.hint || "请切换另一条线路试试");
        return;
      }

      const matched = (state.currentVod.sources || []).find((s) => s.source === res.source);
      if (matched) {
        state.currentSource = matched;
        renderSources();
        renderEpisodes();
      }

      $("playerEpBadge").textContent = res.episode || `第${episodeNum}集`;
      $("playerSrcBadge").textContent = res.label || res.source;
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
    } catch (err) {
      showVideoError("请求播放接口失败", err.message);
    }
  }

  async function openPlayer(vodId, initialEpisode = 1) {
    showView("player");
    $("playerTitle").textContent = "加载影片信息...";
    $("playerEpBadge").textContent = "";
    $("playerSrcBadge").textContent = "";
    $("sourceList").textContent = "";
    $("episodeGrid").textContent = "";
    showVideoLoading("正在双源补全 BB蓝光 + 红牛高清线路...");

    try {
      const detail = await apiGet(`/detail?id=${encodeURIComponent(vodId)}&withEpisodes=1`);
      state.currentVod = detail;
      state.sourceLatencies = {};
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
      for (const t of [detail.year, detail.area].filter(Boolean)) {
        const s = document.createElement("span");
        s.className = "vod-tag";
        s.textContent = t;
        tagsEl.appendChild(s);
      }

      renderSources();
      renderEpisodes();
      await playEpisode(state.currentEpisode, undefined);
    } catch (err) {
      showVideoError("影片详情加载失败", err.message);
    }
  }

  function switchNextSource() {
    const sources = (state.currentVod && state.currentVod.sources) || [];
    if (sources.length <= 1) { showToast("当前影片暂无其他线路"); return; }
    const curIdx = state.currentSource ? sources.findIndex((s) => s.source === state.currentSource.source) : -1;
    const next = sources[(curIdx + 1) % sources.length];
    state.currentSource = next;
    renderSources();
    renderEpisodes();
    playEpisode(state.currentEpisode, next.source);
  }

  /* ---------------- 状态弹窗 ---------------- */

  async function refreshStatusDot() {
    try {
      const m = await apiGet("/metrics");
      const dot = $("statusDot");
      const txt = $("statusText");
      if (m.wasmReady) {
        dot.className = "status-dot ok";
        txt.textContent = "元气在线";
      } else {
        dot.className = "status-dot err";
        txt.textContent = "WASM 未就绪";
      }
    } catch {
      $("statusDot").className = "status-dot err";
      $("statusText").textContent = "离线中";
    }
  }

  async function openStatusModal() {
    $("statusModal").hidden = false;
    const body = $("statusModalBody");
    body.textContent = "正在检测 BB蓝光 与 红牛高清 状态...";
    try {
      const [h, m] = await Promise.all([apiGet("/health"), apiGet("/metrics")]);
      body.textContent = "";
      const grid = document.createElement("div");
      grid.className = "stat-grid";
      const stats = [
        ["运行时长", `${m.uptimeSec} 秒`],
        ["累计请求", `${m.requests.total} 次`],
        ["缓存命中率", `${(m.cache.hitRate * 100).toFixed(1)}%`],
      ];
      for (const [label, val] of stats) {
        const box = document.createElement("div");
        box.className = "stat-box";
        box.innerHTML = `<div class="stat-label">${label}</div><div class="stat-val">${val}</div>`;
        grid.appendChild(box);
      }
      body.appendChild(grid);

      const dd = h.routes.dduotv || {};
      const rowA = document.createElement("div");
      rowA.className = "route-row";
      rowA.innerHTML = `<span><strong>BB蓝光 (dduotv)</strong> · ${dd.base || ""}</span><span class="${dd.ok ? "tag-ok" : "tag-err"}">${dd.ok ? `正常 (${dd.ms}ms)` : "不可用"}</span>`;
      body.appendChild(rowA);

      for (const mac of h.routes.maccms || []) {
        const rowB = document.createElement("div");
        rowB.className = "route-row";
        rowB.innerHTML = `<span><strong>${mac.name}高清</strong> · ${mac.host}</span><span class="${mac.ok ? "tag-ok" : "tag-err"}">${mac.ok ? `正常 (${mac.ms}ms · ${mac.total}部)` : "不可用"}</span>`;
        body.appendChild(rowB);
      }
    } catch (err) {
      body.textContent = `加载状态失败: ${err.message}`;
    }
  }

  /* ---------------- 自定义 SVG 手势播放器 ---------------- */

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

    ctrlPlayBtn.innerHTML = ICONS.play;

    let hideTimer = null;
    let hudTimer = null;
    let isScrubbingBar = false;
    let pendingBarSeek = null;

    function showControls(autoHide = true) {
      shell.classList.remove("controls-hidden");
      clearTimeout(hideTimer);
      if (autoHide && !video.paused && drawer.hidden) {
        hideTimer = setTimeout(() => shell.classList.add("controls-hidden"), 3500);
      }
    }

    function flashGestureHud(iconSvg, text, duration = 900) {
      gestureHud.innerHTML = `${iconSvg || ""}<span>${text}</span>`;
      gestureHud.hidden = false;
      clearTimeout(hudTimer);
      if (duration > 0) {
        hudTimer = setTimeout(() => { gestureHud.hidden = true; }, duration);
      }
    }

    function togglePlay() {
      if (video.paused) {
        video.play().catch(() => {});
        flashGestureHud(ICONS.play, "继续播放");
      } else {
        video.pause();
        flashGestureHud(ICONS.pause, "已暂停");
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
      ctrlPlayBtn.innerHTML = ICONS.pause;
      video.playbackRate = state.playbackRate;
      showControls(true);
    });
    video.addEventListener("pause", () => {
      ctrlPlayBtn.innerHTML = ICONS.play;
      showControls(false);
    });
    video.addEventListener("timeupdate", syncTimeUi);
    video.addEventListener("progress", syncTimeUi);
    video.addEventListener("loadedmetadata", syncTimeUi);

    ctrlPlayBtn.addEventListener("click", (e) => { e.stopPropagation(); togglePlay(); });
    $("ctrlNextBtn").addEventListener("click", (e) => {
      e.stopPropagation();
      const total = getActiveEpisodes().length;
      if (total && state.currentEpisode >= total) return showToast("已经是最后一集啦");
      playEpisode(state.currentEpisode + 1, state.currentSource ? state.currentSource.source : undefined);
    });

    ctrlSpeedBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const idx = SPEED_STEPS.indexOf(state.playbackRate);
      state.playbackRate = SPEED_STEPS[(idx + 1) % SPEED_STEPS.length];
      video.playbackRate = state.playbackRate;
      ctrlSpeedBtn.textContent = `${state.playbackRate}x`;
      flashGestureHud(ICONS.forward, `倍速 ${state.playbackRate}x`);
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
        drawerTitle.textContent = "切换高清线路";
        drawerBody.classList.add("list-mode");
        for (const src of (state.currentVod && state.currentVod.sources) || []) {
          const isActive = state.currentSource && state.currentSource.source === src.source;
          const btn = document.createElement("button");
          btn.className = `source-pill${isActive ? " active" : ""}`;
          btn.style.justifyContent = "space-between";
          const leftSpan = document.createElement("span");
          leftSpan.textContent = `${src.name || src.source} (${src.episodes}集)`;
          btn.appendChild(leftSpan);
          const msBadge = createLatencyBadge(src.source);
          if (msBadge) btn.appendChild(msBadge);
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
      if (!state.isWebFullscreen) { shell.classList.remove("rotated-landscape"); return; }
      shell.classList.toggle("rotated-landscape", IS_IOS && window.innerHeight > window.innerWidth);
    }

    function setFullscreen(enable) {
      state.isWebFullscreen = enable;
      document.body.classList.toggle("in-fullscreen", enable);
      shell.classList.toggle("web-fullscreen", enable);
      updateRotationClass();
      $("hudExitFullBtn").hidden = !enable;
      if (enable && shell.requestFullscreen && !IS_IOS) {
        shell.requestFullscreen().catch(() => {});
      } else if (!enable && document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      }
      showControls();
    }

    window.addEventListener("resize", updateRotationClass);
    $("ctrlFullBtn").addEventListener("click", (e) => { e.stopPropagation(); setFullscreen(!state.isWebFullscreen); });
    $("hudExitFullBtn").addEventListener("click", (e) => { e.stopPropagation(); setFullscreen(false); });
    $("ctrlNativeFullBtn").addEventListener("click", (e) => {
      e.stopPropagation();
      if (typeof video.webkitEnterFullscreen === "function") video.webkitEnterFullscreen();
      else if (shell.requestFullscreen) shell.requestFullscreen().catch(() => {});
      else setFullscreen(!state.isWebFullscreen);
    });

    function commitSeek(targetSec) {
      if (!Number.isFinite(video.duration) || video.duration <= 0) return;
      const clamped = Math.max(0, Math.min(Math.max(0, video.duration - 0.5), targetSec));
      const wasPlaying = !video.paused;
      video.addEventListener("seeked", () => { if (wasPlaying) video.play().catch(() => {}); }, { once: true });
      try {
        if (typeof video.fastSeek === "function" && IS_IOS) video.fastSeek(clamped);
        else video.currentTime = clamped;
      } catch { video.currentTime = clamped; }
    }

    function previewBarByPointer(e) {
      const rect = progressWrap.getBoundingClientRect();
      const rotated = shell.classList.contains("rotated-landscape");
      const ratio = rotated
        ? Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height))
        : Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      progressPlayed.style.width = `${ratio * 100}%`;
      if (Number.isFinite(video.duration) && video.duration > 0) {
        pendingBarSeek = ratio * video.duration;
        flashGestureHud(ICONS.forward, `${formatTime(pendingBarSeek)} / ${formatTime(video.duration)}`, 0);
      }
    }

    progressWrap.addEventListener("pointerdown", (e) => { e.stopPropagation(); isScrubbingBar = true; pendingBarSeek = null; progressWrap.setPointerCapture(e.pointerId); previewBarByPointer(e); });
    progressWrap.addEventListener("pointermove", (e) => { if (isScrubbingBar) previewBarByPointer(e); });
    progressWrap.addEventListener("pointerup", () => {
      if (isScrubbingBar && pendingBarSeek !== null) commitSeek(pendingBarSeek);
      isScrubbingBar = false;
      pendingBarSeek = null;
      gestureHud.hidden = true;
      showControls();
    });

    let startX = 0, startY = 0, startTime = 0, startBright = 1, startVol = 1;
    let mode = "none", holdTimer = null, lastTapAt = 0, singleTapTimer = null, seekTarget = 0;

    function clearHold() {
      clearTimeout(holdTimer);
      holdTimer = null;
      if (mode === "hold") {
        if ("preservesPitch" in video) video.preservesPitch = true;
        video.playbackRate = state.playbackRate;
        speedHud.hidden = true;
      }
    }

    gestureLayer.addEventListener("pointerdown", (e) => {
      if (!drawer.hidden) { drawer.hidden = true; showControls(); return; }
      gestureLayer.setPointerCapture(e.pointerId);
      startX = e.clientX; startY = e.clientY;
      startTime = video.currentTime || 0; startBright = state.brightness; startVol = video.volume;
      seekTarget = startTime; mode = "none";
      clearTimeout(holdTimer);
      holdTimer = setTimeout(() => {
        if (mode === "none" && !video.paused) {
          mode = "hold";
          if ("preservesPitch" in video) video.preservesPitch = false;
          video.playbackRate = 2.0;
          speedHud.hidden = false;
        }
      }, 220);
    });

    gestureLayer.addEventListener("pointermove", (e) => {
      if (e.buttons === 0 && e.pointerType === "mouse") return;
      const rotated = shell.classList.contains("rotated-landscape");
      const rawDx = e.clientX - startX;
      const rawDy = e.clientY - startY;
      const dx = rotated ? rawDy : rawDx;
      const dy = rotated ? -rawDx : rawDy;
      if (mode === "hold") return;

      if (mode === "none" && (Math.abs(dx) > 16 || Math.abs(dy) > 16)) {
        clearTimeout(holdTimer);
        if (Math.abs(dx) >= Math.abs(dy)) mode = "seek";
        else if (IS_IOS) mode = "bright";
        else {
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
        flashGestureHud(deltaSec >= 0 ? ICONS.forward : ICONS.rewind, `${formatTime(seekTarget)} / ${formatTime(video.duration)} (${sign}${Math.round(deltaSec)}s)`, 0);
        progressPlayed.style.width = `${(seekTarget / video.duration) * 100}%`;
      } else if (mode === "bright") {
        const nextB = Math.max(0.25, Math.min(1, startBright - dy / spanH));
        state.brightness = nextB;
        brightnessMask.style.opacity = String((1 - nextB) * 0.75);
        flashGestureHud(ICONS.sun, `亮度 ${Math.round(nextB * 100)}%`, 0);
      } else if (mode === "vol") {
        const nextV = Math.max(0, Math.min(1, startVol - dy / spanH));
        video.volume = nextV;
        flashGestureHud(ICONS.vol, `音量 ${Math.round(nextV * 100)}%`, 0);
      }
    });

    gestureLayer.addEventListener("pointerup", () => {
      const prevMode = mode;
      clearHold();
      if (prevMode === "seek") { commitSeek(seekTarget); gestureHud.hidden = true; }
      else if (prevMode === "bright" || prevMode === "vol") { gestureHud.hidden = true; }
      else if (prevMode === "none") {
        const now = Date.now();
        if (now - lastTapAt < 260) { clearTimeout(singleTapTimer); lastTapAt = 0; togglePlay(); }
        else {
          lastTapAt = now;
          singleTapTimer = setTimeout(() => {
            if (shell.classList.contains("controls-hidden")) showControls(true);
            else shell.classList.add("controls-hidden");
          }, 260);
        }
      }
      mode = "none";
    });
  }

  /* ---------------- 事件绑定 ---------------- */

  function bindEvents() {
    $("brandBtn").addEventListener("click", (e) => { e.preventDefault(); setActiveNav("home"); showView("home"); });

    $("navTabs").addEventListener("click", (e) => {
      const btn = e.target.closest(".nav-tab");
      if (!btn) return;
      const view = btn.dataset.view;
      if (view === "home") { setActiveNav("home"); showView("home"); }
      else if (view === "ranking") openRankingView();
      else if (view === "filter") openFilterView(btn.dataset.type || "电影");
    });

    $("filterSortTabs").addEventListener("click", (e) => {
      const btn = e.target.closest(".pill-tab");
      if (!btn) return;
      document.querySelectorAll("#filterSortTabs .pill-tab").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.filter.sort = btn.dataset.sort;
      state.filter.page = 1;
      loadFilterPage(true);
    });

    $("filterLoadMoreBtn").addEventListener("click", () => {
      state.filter.page += 1;
      loadFilterPage(false);
    });

    $("searchForm").addEventListener("submit", (e) => { e.preventDefault(); performSearch($("searchInput").value); });
    $("searchBackBtn").addEventListener("click", () => { setActiveNav("home"); showView("home"); });
    $("playerBackBtn").addEventListener("click", () => showView(state.prevView || "home"));

    $("clearHistoryBtn").addEventListener("click", () => { localStorage.removeItem(HISTORY_KEY); renderHistory(); showToast("已清空观看足迹"); });
    $("prevEpBtn").addEventListener("click", () => { if (state.currentEpisode <= 1) return showToast("已经是第一集啦"); playEpisode(state.currentEpisode - 1, state.currentSource ? state.currentSource.source : undefined); });
    $("nextEpBtn").addEventListener("click", () => {
      const total = getActiveEpisodes().length;
      if (total && state.currentEpisode >= total) return showToast("已经是最后一集啦");
      playEpisode(state.currentEpisode + 1, state.currentSource ? state.currentSource.source : undefined);
    });
    $("switchNextSourceBtn").addEventListener("click", switchNextSource);
    $("errorNextSourceBtn").addEventListener("click", switchNextSource);
    $("retryPlayBtn").addEventListener("click", () => playEpisode(state.currentEpisode, undefined));
    $("reverseEpBtn").addEventListener("click", () => { state.epReversed = !state.epReversed; state.epPage = 0; $("reverseEpBtn").textContent = state.epReversed ? "正序" : "倒序"; renderEpisodes(); });

    $("copyUrlBtn").addEventListener("click", async () => {
      if (!state.currentStreamUrl) return showToast("暂无播放地址");
      try { await navigator.clipboard.writeText(state.currentStreamUrl); showToast("已复制直链"); } catch { showToast("复制失败"); }
    });

    $("videoPlayer").addEventListener("ended", () => {
      if (!$("autoNextToggle").checked) return;
      const total = getActiveEpisodes().length;
      if (state.currentEpisode < total) {
        showToast(`即将自动连播第 ${state.currentEpisode + 1} 集`);
        playEpisode(state.currentEpisode + 1, state.currentSource ? state.currentSource.source : undefined);
      }
    });

    bindCustomPlayerControls();

    $("statusBtn").addEventListener("click", openStatusModal);
    $("closeStatusModal").addEventListener("click", () => { $("statusModal").hidden = true; });
    $("statusModal").addEventListener("click", (e) => { if (e.target === $("statusModal")) $("statusModal").hidden = true; });
  }

  document.addEventListener("DOMContentLoaded", () => {
    bindEvents();
    loadHome();
    refreshStatusDot();
    setInterval(refreshStatusDot, 30000);
  });
})();
