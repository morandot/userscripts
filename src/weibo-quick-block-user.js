// ==UserScript==
// @name         微博一键拉黑
// @name:EN      Weibo Quick Block User
// @name:zh-CN   微博一键拉黑
// @namespace    http://tampermonkey.net/
// @version      1.5.0
// @description  一键拉黑微博用户。在博主、转发者、评论者及正文中@提及的用户名旁显示拉黑按钮。s.weibo.com 搜索页：点击拉黑 = 本地记录 UID + 立即移除整张卡片；回到微博主页自动批量调用官方 filterUser 接口生效。完美兼容 weibo.com / www.weibo.com / s.weibo.com。
// @description:EN  One-click block Weibo users. Adds a block button next to post authors, reposters, commenters, and @mentions in post bodies. On s.weibo.com search pages the click records the UID locally and hides the card; returning to weibo.com syncs the queue through the official filterUser API.
// @author       Moran
// @homepageURL  https://github.com/morandot/userscripts
// @supportURL   https://github.com/morandot/userscripts/issues
// @downloadURL  https://raw.githubusercontent.com/morandot/userscripts/main/src/weibo-quick-block-user.js
// @updateURL    https://raw.githubusercontent.com/morandot/userscripts/main/src/weibo-quick-block-user.js
// @match        https://weibo.com/*
// @match        https://www.weibo.com/*
// @match        https://s.weibo.com/*
// @run-at       document-idle
// @noframes
// @grant        GM_addStyle
// @grant        GM_xmlhttpRequest
// @grant        GM_cookie
// @grant        GM_setValue
// @grant        GM_getValue
// @connect      weibo.com
// @connect      s.weibo.com
// @license      MIT
// @icon         https://weibo.com/favicon.ico
// ==/UserScript==

(function () {
  'use strict';

  GM_addStyle(`
    .weibo-block-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      margin-left: 6px;
      padding: 1px 6px;
      font-size: 12px;
      border-radius: 6px;
      background-color: rgba(255, 77, 79, 0.15);
      color: #ff4d4f;
      cursor: pointer;
      transition: all 0.2s ease;
      white-space: nowrap;
      vertical-align: middle;
    }
    .weibo-block-btn:hover {
      background-color: rgba(255, 77, 79, 0.25);
    }
    .weibo-block-btn.blocked {
      background-color: rgba(82, 196, 26, 0.15);
      color: #52c41a;
      cursor: default;
    }
    .weibo-block-btn.loading {
      opacity: 0.6;
      cursor: wait;
    }
    .weibo-block-btn:disabled {
      pointer-events: none;
    }
    #wb-block-toast {
      position: fixed;
      top: 24px;
      left: 50%;
      transform: translateX(-50%);
      z-index: 999999;
      background: rgba(0, 0, 0, 0.78);
      color: #fff;
      padding: 10px 20px;
      border-radius: 6px;
      font-size: 14px;
      line-height: 1.5;
      max-width: 80vw;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.3);
      display: none;
    }
    @media (prefers-color-scheme: dark) {
      .weibo-block-btn {
        background-color: rgba(255, 99, 99, 0.2);
        color: #ff7875;
      }
      .weibo-block-btn:hover {
        background-color: rgba(255, 99, 99, 0.35);
      }
    }
  `);

  // Userscript managers inject on *.weibo.com only; the s.weibo.com
  // branch is the queue-only mode. Allow an explicit ?wbs=search override
  // so the search branch stays testable in a local sandbox (iframe).
  const IS_SEARCH = location.hostname === 's.weibo.com' ||
    /(?:^|[?&])wbs=search(?:&|$)/.test(location.search);
  const IS_MAIN = !IS_SEARCH;
  const WEIBO_HOSTS = ['weibo.com', 'www.weibo.com', 's.weibo.com'];

  // Verified against the live frontend bundle (2026-12): the official
  // shield action posts to /ajax/statuses/filterUser; /ajax/user/block
  // answers with an HTML 404 page on weibo.com.
  const BLOCK_URL = "/ajax/statuses/filterUser";
  const BLOCK_URL_ABS = "https://weibo.com/ajax/statuses/filterUser";
  const NICK_INFO_URL = "/ajax/profile/info?scene=profile&screen_name=";
  const NICK_INFO_URL_ABS = "https://weibo.com/ajax/profile/info?scene=profile&screen_name=";
  const CUSTOM_INFO_URL_ABS = "https://weibo.com/ajax/profile/info?custom=";
  const DEBUG = /[?&]wbdbg=1/.test(location.search);
  function dbg(...args) {
    if (DEBUG) console.log("[weibo-block]", ...args);
  }

  const QUEUE_KEY = 'wb_block_queue_v1';
  function loadQueue() {
    try {
      const raw = typeof GM_getValue === 'function'
        ? GM_getValue(QUEUE_KEY, '')
        : (localStorage.getItem(QUEUE_KEY) || '');
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr.filter(x => typeof x === 'string' && /^\d{5,12}$/.test(x)) : [];
    } catch { return []; }
  }
  // Nick/custom targets have no stable uid until resolved on click, so
  // keep a durable target -> uid map in the same storage: search-page
  // refreshes can then hide queued users behind /n/ or vanity links, and
  // a failed lookup can be queued as a pending target and resolved again
  // during the main-site sync.
  const TARGET_KEY = 'wb_harrr_wfxyy_targets_v1';
  function loadTargets() {
    try {
      const raw = typeof GM_getValue === 'function'
        ? GM_getValue(TARGET_KEY, '')
        : (localStorage.getItem(TARGET_KEY) || '');
      const obj = raw ? JSON.parse(raw) : {};
      return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
    } catch { return {}; }
  }
  function saveTargets(obj) {
    try {
      const s = JSON.stringify(obj);
      if (typeof GM_setValue === 'function') GM_setValue(TARGET_KEY, s);
      else localStorage.setItem(TARGET_KEY, s);
    } catch { /* storage unavailable */ }
  }
  function targetHasUid(target) {
    const uid = loadTargets()[target];
    return typeof uid === 'string' && /^\d{5,12}$/.test(uid) ? uid : '';
  }
  function targetRemember(target, uid) {
    if (!target || !/^\d+$/.test(String(uid))) return;
    const obj = loadTargets();
    obj[String(target)] = String(uid);
    saveTargets(obj);
  }
  function targetForgetByUid(uid) {
    const obj = loadTargets();
    let changed = false;
    for (const k of Object.keys(obj)) {
      if (obj[k] === String(uid)) { delete obj[k]; changed = true; }
    }
    if (changed) saveTargets(obj);
  }
  function saveQueue(arr) {
    try {
      const s = JSON.stringify(arr);
      if (typeof GM_setValue === 'function') GM_setValue(QUEUE_KEY, s);
      else localStorage.setItem(QUEUE_KEY, s);
    } catch { /* storage unavailable */ }
  }
  function queueHas(uid) { return loadQueue().includes(String(uid)); }
  function queueAdd(uid) {
    uid = String(uid);
    const arr = loadQueue();
    if (!arr.includes(uid)) { arr.push(uid); saveQueue(arr); }
    return arr;
  }
  function queueRemove(uid) {
    saveQueue(loadQueue().filter(x => x !== String(uid)));
    targetForgetByUid(uid);
  }
  function ownPendingTarget(target) {
    if (!target || !(target.startsWith("nick:") || target.startsWith("custom:"))) return false;
    if (targetHasUid(target)) return false;
    return Object.prototype.hasOwnProperty.call(loadTargets(), target);
  }

  function toast(msg, ms = 2600) {
    try {
      let el = document.getElementById('wb-block-toast');
      if (!el) {
        el = document.createElement('div');
        el.id = 'wb-block-toast';
        document.body.appendChild(el);
      }
      el.textContent = msg;
      el.style.display = 'block';
      clearTimeout(el._t);
      el._t = setTimeout(() => { el.style.display = 'none'; }, ms);
    } catch { /* ignore */ }
  }

  const NAME_SELECTOR = [
    'a[href*="/u/"]:not([data-block-added])',
    'a[href*="/n/"]:not([data-block-added])',
    'a[class*="head_name"]:not([data-block-added])',
    'a.name:not([data-block-added])',
    'a[nick-name]:not([data-block-added]):not(.txt)',
    'a[usercard]:not([data-block-added]):not(.txt)',
    'a[data-usercard]:not([data-block-added]):not(.txt)',
    'a[data-uid]:not([data-block-added]):not(.txt)',
    '.card-feed .info a[href*="weibo.com"]:not([data-block-added]):not(.from)',
    '.card .info a[href*="weibo.com"]:not([data-block-added]):not(.from)',
    'a[href*="/p/100505"]:not([data-block-added]):not(.from)'
  ].join(', ');

  const COMMENT_ITEM_SELECTOR = ".item1, .item2";
  const COMMENT_AUTHOR_PARENT = "div.text";
  const LEGACY_COMMENT_BODY = 'div[data-comment-id] span[class*="cmt_text"]';

  const PERMALINK_RE = /weibo\.(?:com|cn)\/\d{5,11}\/[A-Za-z0-9]+/;
  const RESERVED_PATHS = ["u", "p", "ajax", "n", "hot", "category", "mygroups", "fav", "search", "weibo", "s", "ttarticle", "statuses", "profile", "user"];

  const nickToUid = new Map();
  let myUid = "";
  let cachedXsrfToken = "";

  function extractUid(value) {
    if (value == null) return "";
    const s = String(value);
    const fromUrl = s.match(/\/u\/(\d{6,12})/);
    if (fromUrl) return fromUrl[1];
    const digits = s.match(/\d{6,12}/);
    return digits ? digits[0] : "";
  }

  function safeDecodeNick(raw) {
    try { return decodeURIComponent(raw); } catch { return null; }
  }

  function getMyUid() {
    const candidates = [
      window.$CONFIG && window.$CONFIG.uid,
      window.$CONFIG && window.$CONFIG.user && window.$CONFIG.user.uid,
      window.__INITIAL_STATE__ && window.__INITIAL_STATE__.config && window.__INITIAL_STATE__.config.uid,
      window.__INITIAL_STATE__ && window.__INITIAL_STATE__.loginUserInfo && window.__INITIAL_STATE__.loginUserInfo.uid,
      document.body && document.body.dataset && document.body.dataset.uid,
      document.documentElement && document.documentElement.dataset && document.documentElement.dataset.uid,
      document.cookie.match(/wb_myuid_(\d+)/)?.[1],
      document.cookie.match(/wb_uid_(\d+)/)?.[1],
      document.cookie.match(/SUB=.*?uid%3D(\d+)/)?.[1],
    ];
    for (const candidate of candidates) {
      const uid = extractUid(candidate);
      if (uid) { myUid = uid; return uid; }
    }
    try {
      const nav = document.querySelector(
        'nav a[href*="/u/"], header a[href*="/u/"], [class*="Nav"] a[href*="/u/"], [class*="nav"] a[href*="/u/"]'
      );
      const uid = nav && extractUid(nav.href);
      if (uid) { myUid = uid; return uid; }
    } catch { /* ignore */ }
    return myUid;
  }

  try { getMyUid(); } catch (e) { console.error("[weibo-block] Error getting myUid:", e); }

  function getXsrfTokenSync() {
    if (cachedXsrfToken) return cachedXsrfToken;
    const direct = document.cookie.match(/XSRF-TOKEN=([^;]+)/);
    if (direct && direct[1]) {
      cachedXsrfToken = decodeURIComponent(direct[1]);
      return cachedXsrfToken;
    }
    return "";
  }
  async function getXsrfToken() {
    const direct = getXsrfTokenSync();
    if (direct) return direct;
    if (typeof GM_cookie !== "undefined" && GM_cookie.list) {
      try {
        const token = await new Promise((resolve) => {
          GM_cookie.list({ url: "https://weibo.com", name: "XSRF-TOKEN" }, (cookies, error) => {
            resolve(!error && cookies && cookies[0] && cookies[0].value
              ? decodeURIComponent(cookies[0].value) : "");
          });
        });
        if (token) { cachedXsrfToken = token; return token; }
      } catch (e) { dbg("GM_cookie read failed:", e); }
    }
    return "";
  }

  function isSuccess(data) {
    return !!data && typeof data === "object" &&
      data.ok === 1 && data.result !== false && data.result !== "false";
  }

  function postBlockViaGM(uid, token) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: "POST",
        url: BLOCK_URL_ABS,
        headers: {
          "Content-Type": "application/json;charset=UTF-8",
          "x-xsrf-token": token || "",
          "x-requested-with": "XMLHttpRequest",
          "Origin": "https://weibo.com",
          "Referer": "https://weibo.com/"
        },
        data: JSON.stringify({ uid: String(uid), status: 1, interact: 1, follow: 1 }),
        onload: (res) => {
          if (res.status < 200 || res.status >= 300) {
            reject(new Error("Unexpected HTTP status " + res.status));
            return;
          }
          try { resolve(isSuccess(JSON.parse(res.responseText))); }
          catch (e) { reject(e); }
        },
        onerror: () => reject(new Error("XHR network error"))
      });
    });
  }

  async function tryBlockUid(uid) {
    const token = await getXsrfToken();
    if (typeof fetch === "function") {
      const res = await fetch(BLOCK_URL, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "x-xsrf-token": token,
          "x-requested-with": "XMLHttpRequest",
        },
        body: JSON.stringify({ uid: String(uid), status: 1, interact: 1, follow: 1 }),
      });
      if (!res.ok) throw new Error("Unexpected HTTP status " + res.status);
      const data = await res.json();
      return isSuccess(data);
    }
    return postBlockViaGM(uid, token);
  }

  function setButtonState(btn, text, state) {
    btn.textContent = text;
    btn.classList.toggle("loading", state === "loading");
    btn.classList.toggle("blocked", state === "blocked");
    btn.disabled = state === "loading" || state === "blocked";
    if (state === "error") {
      btn.style.backgroundColor = "rgba(255, 0, 0, 0.3)";
    } else {
      btn.style.removeProperty("background-color");
    }
  }

  async function blockUser(uid, btn) {
    setButtonState(btn, "处理中...", "loading");
    try {
      const blocked = await tryBlockUid(uid);
      if (blocked) {
        queueRemove(uid);
        setButtonState(btn, "已拉黑", "blocked");
      } else {
        queueAdd(uid);
        setButtonState(btn, "失败", "error");
        toast("接口暂不可用，已记录，回到微博主页自动重试");
      }
    } catch (err) {
      console.error("[weibo-block] Request failed:", err);
      queueAdd(uid);
      setButtonState(btn, "出错", "error");
      toast("请求出错，已记录，回到微博主页自动重试");
    }
  }

  function pickIdStr(data) {
    const u = data && (data.data && data.data.user ? data.data.user : data.user);
    const id = u && (u.idstr != null ? u.idstr : u.id);
    return id ? String(id) : "";
  }

  function fetchProfileViaGM(url) {
    if (typeof GM_xmlhttpRequest !== "function") return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: "GET",
        url: url,
        headers: { "Accept": "application/json", "x-requested-with": "XMLHttpRequest" },
        onload: (res) => {
          if (res.status < 200 || res.status >= 300) {
            reject(new Error("Unexpected HTTP status " + res.status));
            return;
          }
          try { resolve(JSON.parse(res.responseText)); }
          catch (e) { reject(e); }
        },
        onerror: () => reject(new Error("XHR network error"))
      });
    });
  }

  async function resolveNickName(nick) {
    if (nickToUid.has(nick)) return nickToUid.get(nick);
    if (IS_SEARCH && typeof GM_xmlhttpRequest === "function") {
      const uid = pickIdStr(await fetchProfileViaGM(NICK_INFO_URL_ABS + encodeURIComponent(nick)));
      if (!uid) return null;
      nickToUid.set(nick, uid);
      return uid;
    }
    const res = await fetch(NICK_INFO_URL + encodeURIComponent(nick), {
      credentials: "same-origin",
      headers: { "x-requested-with": "XMLHttpRequest" },
    });
    if (!res.ok) throw new Error("Unexpected HTTP status " + res.status);
    const uid = pickIdStr(await res.json());
    if (!uid) return null;
    nickToUid.set(nick, uid);
    return uid;
  }

  async function resolveCustomName(name) {
    if (typeof GM_xmlhttpRequest === "function") {
      const uid = pickIdStr(await fetchProfileViaGM(CUSTOM_INFO_URL_ABS + encodeURIComponent(name)));
      return uid || null;
    }
    const res = await fetch(CUSTOM_INFO_URL_ABS + encodeURIComponent(name), {
      credentials: "include",
      headers: { "x-requested-with": "XMLHttpRequest" },
    });
    if (!res.ok) throw new Error("Unexpected HTTP status " + res.status);
    return pickIdStr(await res.json()) || null;
  }

  function findBlockRoot(a) {
    const card = a.closest('.card-wrap[action-type="feed_list_item"], .card-wrap[mid], .card-wrap, .card-comment');
    if (card) return card;
    return a.closest('.card, .list_li, .Feed_wrap_') || a;
  }
  function removeCardFor(a) {
    const root = findBlockRoot(a);
    if (root && root.parentNode) { root.parentNode.removeChild(root); return true; }
    return false;
  }

  async function syncQueue() {
    if (!IS_MAIN) return;
    const pending = loadQueue();
    const pendingTargets = Object.keys(loadTargets())
      .filter(t => (t.startsWith("nick:") || t.startsWith("custom:")) && !targetHasUid(t));
    if (!pending.length && !pendingTargets.length) return;
    const me = getMyUid();
    let ok = 0, fail = 0;
    for (const uid of pending) {
      if (me && uid === me) { queueRemove(uid); continue; }
      try {
        if (await tryBlockUid(uid)) { queueRemove(uid); ok++; } else { fail++; }
      } catch { fail++; }
      await new Promise(r => setTimeout(r, 250));
    }
    // Targets whose lookup failed on the search page have no uid yet;
    // resolve them here so the main-site sync still fulfils the click.
    for (const target of pendingTargets) {
      const isNick = target.startsWith("nick:");
      const name = target.slice(isNick ? 5 : 7);
      let uid = "";
      try {
        uid = isNick ? await resolveNickName(name) : await resolveCustomName(name);
      } catch { uid = ""; }
      if (!uid) { fail++; continue; }
      uid = String(uid);
      if (me && uid === me) {
        const obj = loadTargets(); delete obj[target]; saveTargets(obj);
        continue;
      }
      targetRemember(target, uid);
      try {
        if (await tryBlockUid(uid)) {
          queueRemove(uid);
          const obj = loadTargets(); delete obj[target]; saveTargets(obj);
          ok++;
        } else { fail++; }
      } catch { fail++; }
      await new Promise(r => setTimeout(r, 250));
    }
    if (ok > 0) toast(`已批量拉黑 ${ok} 个用户${fail > 0 ? `，${fail} 个待重试` : ''}`);
    else if (fail > 0) dbg("queue sync failures kept:", fail);
  }

  function looksLikeUserNode(a) {
    return (
      a.classList.contains("name") ||
      a.hasAttribute("nick-name") ||
      a.hasAttribute("usercard") ||
      a.hasAttribute("data-usercard") ||
      a.hasAttribute("data-uid") ||
      a.hasAttribute("uid") ||
      /(?:^|\/)(?:u|n)\/\d|100505\d+/.test(a.getAttribute("href") || "") ||
      /\/n\/[^/]+/.test(a.getAttribute("href") || "")
    );
  }

  function resolveTarget(a) {
    for (const attr of ["usercard", "data-usercard"]) {
      const uc = a.getAttribute(attr);
      if (uc) {
        const m = uc.match(/id=(\d{6,12})/) ||
          uc.match(/(?:^|[?&#;\s])(?:uid|ouid|user_id)=(\d{6,12})/);
        if (m) return m[1];
      }
    }
    for (const attr of ["data-uid", "uid", "data-user-id"]) {
      const digits = extractUid(a.getAttribute(attr));
      if (digits) return digits;
    }

    let pathname = "";
    try { pathname = new URL(a.href).pathname; } catch { pathname = ""; }
    // URL pathname is percent-encoded; decode so CJK vanity paths can match.
    const decodedPath = safeDecodeNick(pathname) || pathname;
    let m;
    if ((m = pathname.match(/^\/u\/(\d{6,12})(?:\/|$)/))) return m[1];
    if ((m = pathname.match(/^\/p\/100505(\d{6,12})/))) return m[1];
    if ((m = pathname.match(/^\/user\/(\d{6,12})/))) return m[1];
    if ((m = pathname.match(/^\/n\/(.+)$/))) {
      const nick = safeDecodeNick(m[1].replace(/\/$/, ""));
      return nick ? "nick:" + nick : "";
    }
    if ((m = decodedPath.match(/^\/(\d{6,12})\/?$/))) return m[1];
    if ((m = decodedPath.match(/^\/([A-Za-z0-9_\u4e00-\u9fa5-]+)\/?$/)) &&
        !RESERVED_PATHS.includes(m[1])) {
      return "custom:" + m[1];
    }

    for (const attr of ["action-data", "tbinfo", "suda-data", "diss-data", "data-card"]) {
      const v = a.getAttribute(attr) || "";
      const mm = v.match(/(?:^|[?&#;\s])ouid=(\d{6,12})/);
      if (mm) return mm[1];
    }
    if (looksLikeUserNode(a)) {
      const card = a.closest('.card-wrap, .card, .card-feed, .list_li');
      if (card) {
        const menuEl = card.querySelector('[action-data*="ouid="], .avator a[href*="weibo.com"], .face a[href*="weibo.com"]');
        if (menuEl) {
          const mm = (menuEl.getAttribute("action-data") || "").match(/ouid=(\d{6,12})/);
          if (mm) return mm[1];
          const hrefDigits = extractUid(menuEl.getAttribute("href") || "");
          if (hrefDigits) return hrefDigits;
        }
      }
    }
    return "";
  }

  function collectNameNodes(root) {
    const nodes = [];
    if (!root) return nodes;
    if (root === document) {
      return Array.from(document.querySelectorAll(NAME_SELECTOR));
    }
    if (root.nodeType !== Node.ELEMENT_NODE) return nodes;
    if (root.matches && root.matches(NAME_SELECTOR)) {
      nodes.push(root);
    }
    if (root.querySelectorAll) {
      return nodes.concat(Array.from(root.querySelectorAll(NAME_SELECTOR)));
    }
    return nodes;
  }

  async function handleClick(target, a, btn) {
    let uid = target;
    if (target.startsWith("nick:") || target.startsWith("custom:")) {
      const known = targetHasUid(target);
      if (known) {
        uid = known;
      } else {
        const isNick = target.startsWith("nick:");
        const name = target.slice(isNick ? 5 : 7);
        setButtonState(btn, "解析中...", "loading");
        try {
          uid = isNick ? await resolveNickName(name) : await resolveCustomName(name);
        } catch (err) {
          console.error("[weibo-block] Resolution failed:", err);
          if (IS_SEARCH) {
            // A failed lookup must not lose the search-page click: queue
            // the unresolved target so the main-site sync retries it.
            const obj = loadTargets(); obj[target] = ""; saveTargets(obj);
            removeCardFor(a);
            const label = (btn.getAttribute('aria-label') || '').replace('拉黑用户 ', '') || name;
            toast(`已拉黑 ${label}（已记录，回微博主页自动生效）`);
            return;
          }
          setButtonState(btn, "出错", "error");
          return;
        }
        if (!uid) {
          setButtonState(btn, isNick ? "用户不存在" : "获取UID失败", "error");
          return;
        }
        uid = String(uid);
        targetRemember(target, uid);
      }
    }

    const nowMyUid = getMyUid();
    if (nowMyUid && uid === nowMyUid) {
      setButtonState(btn, "自己", "blocked");
      return;
    }

    if (IS_SEARCH) {
      queueAdd(uid);
      removeCardFor(a);
      const name = (btn.getAttribute('aria-label') || '').replace('拉黑用户 ', '') || uid;
      toast(`已拉黑 ${name}（已记录，回微博主页自动生效）`);
      return;
    }
    return blockUser(uid, btn);
  }

  function injectButtons(root) {
    const nameNodes = collectNameNodes(root);
    if (!nameNodes.length) return;
    const currentMyUid = getMyUid();

    nameNodes.forEach(a => {
      const label = a.innerText || a.textContent || "";
      if (label.trim() === '') {
        a.setAttribute("data-block-added", "true");
        return;
      }
      if (a.classList.contains('from') || a.closest('div.from') ||
          a.closest('.card-act, .tool')) {
        a.setAttribute("data-block-added", "true");
        return;
      }
      if (PERMALINK_RE.test(a.href) && !looksLikeUserNode(a)) {
        a.setAttribute("data-block-added", "true");
        return;
      }

      let parsedUrl = null;
      try { parsedUrl = new URL(a.href); } catch { parsedUrl = null; }
      const hostAllowed = parsedUrl &&
        (parsedUrl.origin === location.origin || WEIBO_HOSTS.includes(parsedUrl.hostname));
      if (!hostAllowed) {
        a.setAttribute("data-block-added", "true");
        return;
      }

      const target = resolveTarget(a);
      if (!target) {
        a.setAttribute("data-block-added", "true");
        return;
      }

      let knownUid = "";
      if (/^\d+$/.test(target)) knownUid = target;
      else if (target.startsWith("nick:") && nickToUid.has(target.slice(5))) {
        knownUid = nickToUid.get(target.slice(5));
      }
      if (!knownUid) knownUid = targetHasUid(target);
      if (currentMyUid && knownUid && knownUid === currentMyUid) {
        a.setAttribute("data-block-added", "true");
        return;
      }

      const inCommentItem = a.closest(COMMENT_ITEM_SELECTOR);
      if (inCommentItem && !(a.parentElement && a.parentElement.matches(COMMENT_AUTHOR_PARENT))) {
        a.setAttribute("data-block-added", "true");
        return;
      }
      if (a.closest(LEGACY_COMMENT_BODY)) {
        a.setAttribute("data-block-added", "true");
        return;
      }

      if (IS_SEARCH && ((knownUid && queueHas(knownUid)) || ownPendingTarget(target))) {
        removeCardFor(a);
        a.setAttribute("data-block-added", "true");
        return;
      }

      if (a.nextElementSibling && a.nextElementSibling.classList.contains("weibo-block-btn")) {
        a.setAttribute("data-block-added", "true");
        return;
      }

      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "拉黑";
      btn.className = "weibo-block-btn";
      btn.setAttribute("aria-label", "拉黑用户 " + label.trim());
      btn.addEventListener("click", e => {
        e.preventDefault();
        e.stopPropagation();
        if (btn.disabled) return;
        handleClick(target, a, btn);
      });

      a.setAttribute("data-block-added", "true");
      a.insertAdjacentElement("afterend", btn);
      if (DEBUG) dbg("injected button for:", target, label.trim());
    });
  }

  const pendingRoots = new Set();
  let injectScheduled = false;
  function scheduleInject(root) {
    pendingRoots.add(root || document);
    if (injectScheduled) return;
    injectScheduled = true;
    requestAnimationFrame(() => {
      const roots = Array.from(pendingRoots);
      pendingRoots.clear();
      injectScheduled = false;
      roots.forEach(injectButtons);
    });
  }

  function startObserver() {
    const observer = new MutationObserver((mutations) => {
      mutations.forEach((mutation) => {
        mutation.addedNodes.forEach((node) => {
          if (node.nodeType === Node.ELEMENT_NODE) scheduleInject(node);
        });
      });
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  if (document.body) {
    startObserver();
  } else {
    window.addEventListener("DOMContentLoaded", startObserver, { once: true });
  }
  scheduleInject(document);
  if (IS_MAIN) setTimeout(syncQueue, 3000);
})();
