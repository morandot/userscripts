// ==UserScript==
// @name         微博一键屏蔽
// @name:EN      Weibo Quick Filter User
// @name:zh-CN   微博一键屏蔽
// @namespace    http://tampermonkey.net/
// @version      1.5.0
// @description  一键屏蔽微博用户动态与评论。s.weibo.com 搜索页：点击屏蔽 = 本地记录 UID + 立即移除整张卡片；回到微博主页自动批量调用官方接口 (ajax/user/block) 生效。完美兼容 weibo.com / www.weibo.com / s.weibo.com。
// @author       Moran (本地队列·批量同步版)
// @homepageURL  https://github.com/morandot/userscripts
// @supportURL   https://github.com/morandot/userscripts/issues
// @downloadURL  https://raw.githubusercontent.com/morandot/userscripts/main/src/weibo-quick-block-user.js
// @updateURL    https://raw.githubusercontent.com/morandot/userscripts/main/src/weibo-quick-block-user.js
// @match        https://weibo.com/*
// @match        https://www.weibo.com/*
// @match        https://s.weibo.com/*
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
      border-radius: 4px;
      background-color: rgba(255, 77, 79, 0.15);
      color: #ff4d4f;
      cursor: pointer;
      transition: all 0.2s ease;
      white-space: nowrap;
      vertical-align: middle;
      border: none;
      line-height: 1.5;
      font-family: inherit;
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

  const IS_SEARCH = location.hostname === 's.weibo.com';
  const IS_MAIN = location.hostname === 'weibo.com' || location.hostname === 'www.weibo.com';

  // ---- 屏蔽接口（仅在 weibo.com 上可用；s.weibo.com 不发起请求，走本地队列）----
  const API_BLOCK = "https://weibo.com/ajax/user/block";
  const API_FILTER_AJAX = "https://weibo.com/ajax/statuses/filterUser";
  const API_FILTER_LEGACY = "https://weibo.com/aj/filter/adduser?ajfun=1";

  // 调试开关：URL 上加 ?wbdbg=1 在控制台打印匹配/解析日志
  const DEBUG = /[?&]wbdbg=1/.test(location.search);
  function dbg(...args) {
    if (DEBUG) console.log("[微博一键屏蔽]", ...args);
  }

  // ---- 本地屏蔽队列（GM_setValue 持久化；非油猴环境回退 localStorage）----
  const QUEUE_KEY = 'wb_block_queue_v1';
  function loadQueue() {
    try {
      const raw = typeof GM_getValue === 'function'
        ? GM_getValue(QUEUE_KEY, '')
        : (localStorage.getItem(QUEUE_KEY) || '');
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr.filter(x => typeof x === 'string' && /^\d{5,12}$/.test(x)) : [];
    } catch (e) { return []; }
  }
  function saveQueue(arr) {
    try {
      const s = JSON.stringify(arr);
      if (typeof GM_setValue === 'function') GM_setValue(QUEUE_KEY, s);
      else localStorage.setItem(QUEUE_KEY, s);
    } catch (e) { /* 忽略存储错误 */ }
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
    } catch (e) { /* 忽略 */ }
  }

  // ---- 用户节点选择器（s.weibo.com 真实卡片结构）----
  // .card-wrap[action-type=feed_list_item] > .card > .card-feed > (.avator, .content > .info)
  // 作者链接：<a class="name" nick-name href="//weibo.com/{uid}?refer_flag=..."> 等形态
  const NAME_SELECTOR = [
    'a[class*="head_name"]:not([data-block-added])',
    'a.name:not([data-block-added])',
    'a[nick-name]:not([data-block-added]):not(.txt)',
    'a[usercard]:not([data-block-added]):not(.txt)',
    'a[data-usercard]:not([data-block-added]):not(.txt)',
    'a[data-uid]:not([data-block-added]):not(.txt)',
    '.card-feed .info a[href*="weibo.com"]:not([data-block-added]):not(.from)',
    '.card .info a[href*="weibo.com"]:not([data-block-added]):not(.from)',
    'div.from > a:first-child[href*="weibo.com"]:not([data-block-added])',
    'a[href*="/u/"]:not([data-block-added]):not(.from)',
    'a[href*="/n/"]:not([data-block-added]):not(.from)',
    'a[href*="/p/100505"]:not([data-block-added]):not(.from)'
  ].join(', ');

  // 单条微博 permalink：weibo.com/{uid}/{mid} —— 时间/来源链接特征，绝不能挂按钮
  const PERMALINK_RE = /weibo\.(?:com|cn)\/\d{5,11}\/[A-Za-z0-9]+/;
  const UID_RE = /\d{6,12}/;

  let cachedXsrfToken = "";

  function extractDigits(val) {
    if (!val) return "";
    const m = String(val).match(UID_RE);
    return m ? m[0] : "";
  }

  // 获取当前登录用户自己的 UID（防止误伤自己）
  function getMyUid() {
    const candidates = [
      window.$CONFIG?.uid,
      window.$CONFIG?.user?.uid,
      window.__INITIAL_STATE__?.config?.uid,
      window.__INITIAL_STATE__?.loginUserInfo?.uid,
      document.cookie.match(/wb_myuid_(\d+)/)?.[1],
      document.cookie.match(/wb_uid_(\d+)/)?.[1],
      document.cookie.match(/SUB=.*?uid%3D(\d+)/)?.[1]
    ];
    for (const c of candidates) {
      const uid = extractDigits(c);
      if (uid) return uid;
    }
    try {
      const nav = document.querySelector(
        'nav a[href*="/u/"], header a[href*="/u/"], [class*="Nav"] a[href*="/u/"], [class*="nav"] a[href*="/u/"]'
      );
      if (nav) {
        const m = nav.href.match(/\/u\/(\d{6,12})/);
        if (m) return m[1];
      }
    } catch (e) { /* 忽略 */ }
    return "";
  }

  // 跨域/预热获取 XSRF-TOKEN（weibo.com 页面 document.cookie 可直接读到）
  async function getXsrfToken() {
    if (cachedXsrfToken) return cachedXsrfToken;

    const direct = document.cookie.match(/XSRF-TOKEN=([^;]+)/);
    if (direct && direct[1]) {
      cachedXsrfToken = decodeURIComponent(direct[1]);
      return cachedXsrfToken;
    }

    if (typeof GM_cookie !== "undefined" && GM_cookie.list) {
      try {
        const token = await new Promise((resolve) => {
          GM_cookie.list({ url: "https://weibo.com", name: "XSRF-TOKEN" }, (cookies, error) => {
            if (!error && cookies?.length > 0 && cookies[0].value) {
              resolve(decodeURIComponent(cookies[0].value));
            } else {
              resolve("");
            }
          });
        });
        if (token) {
          cachedXsrfToken = token;
          return token;
        }
      } catch (e) {
        dbg("GM_cookie 读取失败:", e);
      }
    }

    // 预热主站请求以激活 Token
    return new Promise((resolve) => {
      GM_xmlhttpRequest({
        method: "GET",
        url: "https://weibo.com/ajax/top/summary",
        headers: { "Accept": "application/json, text/plain, */*" },
        onload: (res) => {
          const match = res.responseHeaders?.match(/XSRF-TOKEN=([^;]+)/i);
          if (match) {
            cachedXsrfToken = decodeURIComponent(match[1]);
            return resolve(cachedXsrfToken);
          }
          if (typeof GM_cookie !== "undefined" && GM_cookie.list) {
            try {
              GM_cookie.list({ url: "https://weibo.com", name: "XSRF-TOKEN" }, (list) => {
                cachedXsrfToken = list?.[0]?.value ? decodeURIComponent(list[0].value) : "";
                resolve(cachedXsrfToken);
              });
            } catch (e) {
              resolve("");
            }
            return;
          }
          resolve("");
        },
        onerror: () => resolve("")
      });
    });
  }

  async function resolveCustomNameToUid(customName) {
    return new Promise((resolve) => {
      GM_xmlhttpRequest({
        method: "GET",
        url: `https://weibo.com/ajax/profile/info?custom=${encodeURIComponent(customName)}`,
        headers: { "Accept": "application/json", "x-requested-with": "XMLHttpRequest" },
        onload: (res) => {
          try {
            const data = JSON.parse(res.responseText);
            const uid = data?.data?.user?.idstr || data?.data?.user?.id;
            resolve(uid ? String(uid) : "");
          } catch {
            resolve("");
          }
        },
        onerror: () => resolve("")
      });
    });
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

  // 判断接口响应是否为成功（注意：100001 是「请求方式不正确」等错误码，不算成功）
  function isSuccess(data) {
    if (!data || typeof data !== "object") return false;
    return (
      data.ok === 1 ||
      data.ok === true ||
      data.code === "100000" ||
      data.code === 100000 ||
      data.result === true ||
      data.result === "true"
    );
  }

  function postJSON(url, payload, token) {
    return new Promise((resolve) => {
      GM_xmlhttpRequest({
        method: "POST",
        url: url,
        headers: {
          "Content-Type": "application/json;charset=UTF-8",
          "x-xsrf-token": token || "",
          "x-requested-with": "XMLHttpRequest",
          "Origin": "https://weibo.com",
          "Referer": "https://weibo.com/"
        },
        data: JSON.stringify(payload),
        onload: (res) => {
          try {
            resolve(isSuccess(JSON.parse(res.responseText)));
          } catch {
            resolve(false);
          }
        },
        onerror: () => resolve(false)
      });
    });
  }

  function postLegacyFilter(uid) {
    return new Promise((resolve) => {
      GM_xmlhttpRequest({
        method: "POST",
        url: API_FILTER_LEGACY,
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "X-Requested-With": "XMLHttpRequest",
          "Origin": "https://weibo.com",
          "Referer": "https://weibo.com/"
        },
        data: `uid=${encodeURIComponent(uid)}&filter_type=1&status=1&interact=1&follow=1`,
        onload: (res) => {
          try {
            resolve(isSuccess(JSON.parse(res.responseText)));
          } catch {
            resolve(false);
          }
        },
        onerror: () => resolve(false)
      });
    });
  }

  // 尽力屏蔽一个 uid（仅在 weibo.com 上调用；s.weibo.com 上 token 不可得，由队列在主页补发）
  async function tryBlockUid(uid) {
    const token = await getXsrfToken();
    const payload = { uid: String(uid), status: 1, interact: 1, follow: 1 };
    let success = false;
    if (token) success = await postJSON(API_BLOCK, payload, token);
    if (!success) success = await postJSON(API_FILTER_AJAX, payload, token);
    if (!success) success = await postLegacyFilter(uid);
    if (DEBUG) dbg("屏蔽结果:", uid, success ? "成功" : "失败", "token:", token ? "有" : "无");
    return success;
  }

  // 找到节点所属的整张卡片（s.weibo.com: .card-wrap）或评论块
  function findBlockRoot(a) {
    const card = a.closest('.card-wrap[action-type="feed_list_item"], .card-wrap[mid], .card-wrap, .card-comment');
    if (card) return card;
    const fallback = a.closest('.card, .list_li, .Feed_wrap_');
    return fallback || a;
  }

  // 从 DOM 中移除节点所属卡片（本地隐藏）
  function removeCardFor(a) {
    const root = findBlockRoot(a);
    if (root && root.parentNode) {
      root.parentNode.removeChild(root);
      return true;
    }
    return false;
  }

  // 点击「屏蔽」：s.weibo.com 走本地队列 + 移除卡片；weibo.com 直接调接口
  async function filterUser(target, btn, anchorEl) {
    setButtonState(btn, "处理中...", "loading");

    let realUid = target;
    if (target.startsWith("custom:")) {
      realUid = await resolveCustomNameToUid(target.replace("custom:", ""));
      if (!realUid) {
        setButtonState(btn, "获取UID失败", "error");
        return;
      }
    }

    if (IS_SEARCH) {
      // s.weibo.com：拿不到 weibo.com 的 XSRF token，屏蔽接口只在 weibo.com 可用
      // → 本地记录 UID + 立即移除整张卡片，回到主页后由队列批量补发
      const me = getMyUid();
      if (me && realUid === me) {
        toast("不能屏蔽自己");
        if (btn.parentNode) btn.parentNode.removeChild(btn);
        return;
      }
      queueAdd(realUid);
      removeCardFor(anchorEl || btn);
      const name = (btn.getAttribute('aria-label') || '').replace('屏蔽用户 ', '') || realUid;
      toast(`已屏蔽 ${name}（已记录，回微博主页自动生效）`);
      return;
    }

    // weibo.com：直接调官方接口
    const success = await tryBlockUid(realUid);
    if (success) {
      setButtonState(btn, "已屏蔽", "blocked");
      queueRemove(realUid); // 若之前在 s.weibo 记录过，视为已同步
      toast("已屏蔽");
    } else {
      // 接口失败：仍记录到队列，回主页/稍后重试
      queueAdd(realUid);
      setButtonState(btn, "已记录", "blocked");
      toast("接口暂不可用，已记录，稍后自动重试");
    }
  }

  // 在 weibo.com 主页批量同步队列
  async function syncQueue() {
    if (!IS_MAIN) return;
    const pending = loadQueue();
    if (!pending.length) return;
    const me = getMyUid();
    let ok = 0, fail = 0;
    for (const uid of pending) {
      if (me && uid === me) { queueRemove(uid); continue; }
      try {
        const success = await tryBlockUid(uid);
        if (success) { queueRemove(uid); ok++; }
        else fail++;
      } catch (e) {
        fail++;
      }
      await new Promise(r => setTimeout(r, 250)); // 限速，避免触发风控
    }
    if (ok > 0) toast(`已批量屏蔽 ${ok} 个用户${fail > 0 ? `，${fail} 个待重试` : ''}`);
    else if (fail > 0) dbg("批量屏蔽失败数:", fail, "队列保留");
  }

  // 判断链接是否为明确的用户节点（用于把时间/来源链接与作者链接区分开）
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

  // 精准提取对应博主的真实 UID
  function resolveUidFromNode(a) {
    const href = a.getAttribute("href") || "";

    for (const attr of ["usercard", "data-usercard"]) {
      const uc = a.getAttribute(attr);
      if (uc) {
        const m = uc.match(/id=(\d{6,12})/);
        if (m) return m[1];
        const m2 = uc.match(/(?:^|[?&#;\s])(?:uid|ouid|user_id)=(\d{6,12})/);
        if (m2) return m2[1];
      }
    }

    for (const attr of ["data-uid", "uid", "data-user-id"]) {
      const v = a.getAttribute(attr);
      const d = extractDigits(v);
      if (d) return d;
    }

    let match = href.match(/\/u\/(\d{6,12})/);
    if (match) return match[1];

    match = href.match(/\/p\/100505(\d{6,12})/);
    if (match) return match[1];

    match = href.match(/s\.weibo\.com\/user\/(\d{6,12})/);
    if (match) return match[1];

    match = href.match(/weibo\.(?:com|cn)\/(\d{6,12})(?:[/?#]|$)/);
    if (match && !PERMALINK_RE.test(href)) return match[1];

    const customMatch = href.match(/weibo\.(?:com|cn)\/(?:n\/)?([a-zA-Z0-9_\u4e00-\u9fa5-]+)(?:[/?#]|$)/);
    if (
      customMatch &&
      !PERMALINK_RE.test(href) &&
      !["u", "p", "ajax", "n", "hot", "category", "mygroups", "fav", "search", "weibo", "s", "ttarticle", "statuses", "profile", "user"].includes(customMatch[1])
    ) {
      return "custom:" + customMatch[1];
    }

    for (const attr of ["action-data", "tbinfo", "suda-data", "diss-data", "data-card"]) {
      const v = a.getAttribute(attr) || "";
      const m = v.match(/(?:^|[?&#;\s])ouid=(\d{6,12})/);
      if (m) return m[1];
    }

    if (looksLikeUserNode(a)) {
      const card = a.closest('.card-wrap, .card, .card-feed, .list_li');
      if (card) {
        const menuEl = card.querySelector('[action-data*="ouid="], .avator a[href*="weibo.com"], .face a[href*="weibo.com"]');
        if (menuEl) {
          const actionData = menuEl.getAttribute("action-data") || "";
          const m = actionData.match(/ouid=(\d{6,12})/);
          if (m) return m[1];

          const avatarHref = menuEl.getAttribute("href") || "";
          const mHref = avatarHref.match(/(?:\/u\/|s\.weibo\.com\/user\/|weibo\.(?:com|cn)\/)(\d{6,12})/);
          if (mHref) return mHref[1];
        }
      }
    }

    return "";
  }

  function injectButtons(root) {
    const nodes = Array.from(root.querySelectorAll(NAME_SELECTOR));
    const currentMyUid = getMyUid();

    nodes.forEach(a => {
      if (
        (a.innerText.trim() === '' && a.querySelector('img')) ||
        a.href.includes('/category') ||
        a.href.includes('/hot/') ||
        a.classList.contains('from') ||
        a.closest('.card-act, .tool, .txt') ||
        (PERMALINK_RE.test(a.href) && !looksLikeUserNode(a))
      ) {
        a.setAttribute("data-block-added", "true");
        return;
      }

      const uidTarget = resolveUidFromNode(a);
      if (!uidTarget) {
        if (DEBUG) dbg("未解析到 UID，跳过:", a.href, a.outerHTML.slice(0, 200));
        return;
      }

      if (currentMyUid && uidTarget === currentMyUid) {
        a.setAttribute("data-block-added", "true");
        return;
      }

      // 已在本地屏蔽队列中的用户：s.weibo 直接隐藏整张卡片，不再注入按钮
      if (IS_SEARCH && queueHas(uidTarget)) {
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
      btn.textContent = "屏蔽";
      btn.className = "weibo-block-btn";
      btn.setAttribute("aria-label", "屏蔽用户 " + a.innerText.trim());
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!btn.disabled) {
          filterUser(uidTarget, btn, a);
        }
      });

      a.setAttribute("data-block-added", "true");
      a.insertAdjacentElement("afterend", btn);
      if (DEBUG) dbg("已注入屏蔽按钮:", uidTarget, a.innerText.trim());
    });
  }

  const pendingRoots = new Set();
  let injectScheduled = false;

  function scheduleInject(root) {
    pendingRoots.add(root || document.body);
    if (injectScheduled) return;

    injectScheduled = true;
    requestAnimationFrame(() => {
      pendingRoots.forEach((r) => injectButtons(r));
      pendingRoots.clear();
      injectScheduled = false;
    });
  }

  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          scheduleInject(node);
        }
      }
    }
  });

  function init() {
    if (document.body) {
      observer.observe(document.body, { childList: true, subtree: true });
      scheduleInject(document.body);
      // 回到微博主页：自动批量同步本地队列
      if (IS_MAIN) {
        setTimeout(syncQueue, 3000);
      }
    } else {
      window.addEventListener("DOMContentLoaded", init, { once: true });
    }
  }
  init();
})();
