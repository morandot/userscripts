// 微博一键拉黑 · 测试运行器
// Zero-dependency test harness. Each test runs the userscript under test in a
// FRESH sandboxed <iframe>: a new document and JS realm, so MutationObservers,
// closure state (nick cache, myUid) and the fetch stub never leak between
// tests. DOM inside the iframe is a real browser DOM.
//
//   Seam A — injection guards (which anchors get buttons)
//   Seam B — block contract & button state machine
//   Seam C — nick resolution (/n/ → uid lazy resolve, cache, error paths)
//
// Discriminative power: the suite must FAIL against published 1.0.5 (known
// bugs) and PASS against local src/ (1.5.0 queue-sync build). Tests are specifications of
// user-visible behavior, not of internal structure.

(() => {
  'use strict';

  const SCRIPTS = {
    local: "../src/weibo-quick-block-user.js",
    v105: "https://update.greasyfork.org/scripts/553542/%E5%BE%AE%E5%8D%9A%E4%B8%80%E9%94%AE%E6%8B%89%E9%BB%91.user.js",
  };
  const QUEUE_KEY = "wb_block_queue_v1";
  // The userscript's same-origin guard compares anchor origins against the
  // iframe's window.location.origin. The iframe is served from the local test
  // server, so test anchors are built from that origin to represent same-site
  // profile links, and from example.org to represent external ones.
  const MY_UID = "7776074496";
  const XSRF = "test-xsrf-token";

  // Native fetch saved before any stubbing — used to load script sources.
  const nativeFetch = window.fetch.bind(window);

  let results = [];
  let running = false;

  function currentSourceMode() {
    return document.querySelector('input[name="src"]:checked').value;
  }

  const wait = (ms) => new Promise(r => setTimeout(r, ms));

  function assert(cond, msg) { if (!cond) throw new Error("assert failed: " + msg); }
  function assertEq(actual, expected, msg) {
    if (actual !== expected) throw new Error("assertEq failed: " + msg + " | expected=" + JSON.stringify(expected) + " actual=" + JSON.stringify(actual));
  }

  // ------------------------------------------------------------ sandbox realm

  // Creates a fresh iframe with the stub API + helpers installed, loads the
  // selected userscript inside it, and returns { win, doc, api } where api is
  // the test-facing surface (addCard, btnOf, clickBtn, apiCalls, setMode).
  async function createSandbox(mode, opts) {
    const searchMode = !!(opts && opts.searchMode);
    const iframe = document.createElement("iframe");
    iframe.id = "sandbox-" + Date.now() + "-" + Math.random().toString(36).slice(2);
    iframe.style.cssText = "width:900px;height:200px;border:1px solid #ccc;display:block;margin-bottom:6px;";
    document.getElementById("host").appendChild(iframe);

    // Minimal document inside the iframe.
    const doc = iframe.contentDocument;
    doc.open();
    doc.write('<!DOCTYPE html><html><head></head><body><div id="cards"></div></body></html>');
    doc.close();

    const win = iframe.contentWindow;

    // --- stub API inside the iframe ---
    const apiLog = [];
    let modeFlag = { value: "success" };
    const nickDB = {
      "唐不闻": "1800591743",
      "光头风月": "1652802802",
      "我自己昵称": MY_UID, // resolves to self
      // nicks not in the DB → 用户不存在
    };

    win.fetch = async (url, init) => {
      const u = String(url);
      apiLog.push({ url: u, method: (init && init.method) || "GET", body: init && init.body });
      if (u.includes("/ajax/profile/info")) {
        if (modeFlag.value === "nick-http418") return { ok: false, status: 418, json: async () => ({}) };
        const m = u.match(/screen_name=([^&]+)/) || u.match(/custom=([^&]+)/);
        const nick = m ? decodeURIComponent(m[1]) : "";
        const rec = nickDB[nick];
        if (!rec) return { ok: true, status: 200, json: async () => ({ ok: 1, user: {}, message: "该昵称当前没有人使用", abnormal: true }) };
        return { ok: true, status: 200, json: async () => ({ ok: 1, data: { user: { idstr: rec, screen_name: nick } } }) };
      }
      if (u.includes("/ajax/statuses/filterUser")) {
        if (modeFlag.value === "http418") return { ok: false, status: 418, json: async () => ({}) };
        if (modeFlag.value === "okOnly") return { ok: true, status: 200, json: async () => ({ ok: 1 }) };
        if (modeFlag.value === "resultFalse") return { ok: true, status: 200, json: async () => ({ ok: 1, result: "false" }) };
        if (modeFlag.value === "badJson") return { ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected token"); } };
        if (modeFlag.value === "fakeSuccess") return { ok: true, status: 200, json: async () => ({ code: 100000 }) };
        return { ok: true, status: 200, json: async () => ({ ok: 1, result: "true" }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };
    doc.cookie = "XSRF-TOKEN=" + XSRF + "; path=/";

    // Deterministic scheduling: the script batches injections via rAF, which
    // is throttled in background tabs.
    win.requestAnimationFrame = (fn) => setTimeout(fn, 0);
    win.GM_addStyle = (css) => {
      const s = doc.createElement("style");
      s.textContent = css;
      doc.head.appendChild(s);
    };
    const gmStore = new Map();
    win.GM_getValue = (key, def) => gmStore.has(key) ? gmStore.get(key) : (def === undefined ? undefined : def);
    win.GM_setValue = (key, value) => { gmStore.set(key, value); };
    win.GM_cookie = { list: () => {} };
    win.GM_xmlhttpRequest = (opts) => {
      const u = String(opts.url || "");
      apiLog.push({ url: u, method: opts.method || "GET", body: opts.data });
      if (u.includes("/ajax/statuses/filterUser")) {
        if (modeFlag.value === "http418") { opts.onload({ status: 418, responseText: "{}" }); return; }
        if (modeFlag.value === "fakeSuccess") { opts.onload({ status: 200, responseText: JSON.stringify({ code: 100000 }) }); return; }
        if (modeFlag.value === "resultFalse") { opts.onload({ status: 200, responseText: JSON.stringify({ ok: 1, result: "false" }) }); return; }
        if (modeFlag.value === "okOnly") { opts.onload({ status: 200, responseText: JSON.stringify({ ok: 1 }) }); return; }
        if (modeFlag.value === "badJson") { opts.onload({ status: 200, responseText: "not-json" }); return; }
        opts.onload({ status: 200, responseText: JSON.stringify({ ok: 1, result: "true" }) });
        return;
      }
      if (u.includes("/ajax/profile/info")) {
        const m = u.match(/[?&](?:custom|screen_name)=([^&]+)/);
        const name = m ? decodeURIComponent(m[1]) : "";
        const rec = nickDB[name];
        if (!rec) { opts.onload({ status: 200, responseText: JSON.stringify({ ok: 1, user: {} }) }); return; }
        opts.onload({ status: 200, responseText: JSON.stringify({ ok: 1, data: { user: { idstr: rec } } }) });
        return;
      }
      if (opts.onerror) opts.onerror();
    };
    // Script reads uid from body dataset (works without $CONFIG).
    doc.body.dataset.uid = MY_UID;

    // Load + eval the userscript inside the iframe realm. Search-mode
    // tests first rewrite the sandbox URL to ?wbs=search so the script's
    // IS_SEARCH override fires on localhost.
    if (searchMode) {
      try { win.history.replaceState(null, "", win.location.pathname + "?wbs=search"); } catch { /* same-origin in harness */ }
    }
    const res = await nativeFetch(SCRIPTS[mode] + "?t=" + Date.now(), { cache: "no-store" });
    const src = await res.text();
    win.eval(src);
    await wait(100); // one rAF/timeout cycle

    // --- test-facing helpers (closed over this sandbox) ---
    const api = {
      win, doc,
      addCard(id, html) {
        const d = doc.createElement("div");
        d.id = id;
        d.innerHTML = html;
        doc.getElementById("cards").appendChild(d);
        return d;
      },
      btnOf(id) {
        const a = doc.querySelector("#" + id + " a");
        if (!a) return null;
        const b = a.nextElementSibling;
        return (b && b.classList.contains("weibo-block-btn")) ? b : null;
      },
      btnState(id) {
        const b = this.btnOf(id);
        return b ? { text: b.textContent, disabled: b.disabled, cls: b.className } : null;
      },
      clickBtn(id) {
        const b = this.btnOf(id);
        if (!b) throw new Error("button missing for " + id);
        b.click();
      },
      apiCalls(substr) { return apiLog.filter(c => c.url.includes(substr)); },
      apiLog,
      setMode(m) { modeFlag.value = m; },
      origin: win.location.origin,
      nickUrl(nick) { return "/n/" + encodeURIComponent(nick); },
      removeBodyUid() { delete doc.body.dataset.uid; },
      setBodyUid() { doc.body.dataset.uid = MY_UID; },
      addDirectAnchor(id, html) {
        const holder = doc.createElement("div");
        holder.innerHTML = html;
        const anchor = holder.querySelector("a");
        doc.getElementById("cards").appendChild(anchor);
        anchor.id = id + "-a";
        return anchor;
      },
      directBtn(id) {
        const a = doc.querySelector("#" + id + "-a");
        if (!a) return null;
        const b = a.nextElementSibling;
        return (b && b.classList.contains("weibo-block-btn")) ? b : null;
      },
      queue() {
        try { return JSON.parse(win.GM_getValue(QUEUE_KEY, "") || "[]"); } catch { return ["<unparsable>"]; }
      },
      setQueue(arr) { win.GM_setValue(QUEUE_KEY, JSON.stringify(arr)); },
      targets() {
        try { return JSON.parse(win.GM_getValue("wb_harrr_wfxyy_targets_v1", "") || "{}"); } catch { return { "<unparsable>": 1 }; }
      },
      setTarget(target, uid) {
        const obj = this.targets(); obj[target] = uid;
        win.GM_setValue("wb_harrr_wfxyy_targets_v1", JSON.stringify(obj));
      },
      async settle(ms) { await wait(ms); },
    };
    return api;
  }

  function destroySandbox(api) {
    const iframe = api.win.frameElement;
    if (iframe && iframe.parentNode) iframe.parentNode.removeChild(iframe);
  }

  async function test(name, fn, opts) {
    const mode = currentSourceMode();
    let api = null;
    try {
      api = await createSandbox(mode, opts);
      await fn(api);
      results.push({ name, pass: true, error: null });
    } catch (e) {
      results.push({ name, pass: false, error: e && (e.message || String(e)) });
    } finally {
      if (api) destroySandbox(api);
    }
  }

  // ---------------------------------------------------------------- Seam A

  const seamA = async () => {
    await test("A1 · 同站 /u/ 锚点注入按钮", async (t) => {
      t.addCard("a1", '<a href="' + t.origin + '/u/1111111111">张三</a>');
      await t.settle(80);
      assert(t.btnOf("a1"), "按钮应注入");
      assertEq(t.btnState("a1").text, "拉黑");
      assert(t.doc.querySelector("#a1 a").hasAttribute("data-block-added"), "应标记 data-block-added");
    });

    await test("A2 · 外站 /u/ 路径不注入(1.0.5 bug)", async (t) => {
      t.addCard("a2", '<a href="https://example.org/u/4444444445">外站用户</a>');
      await t.settle(80);
      assert(!t.btnOf("a2"), "外站锚点不应有按钮");
    });

    await test("A3 · 同站非 /u/ 路径不注入", async (t) => {
      t.addCard("a3", '<a href="' + t.origin + '/tv/u/5555555555">tv路径</a>');
      await t.settle(80);
      assert(!t.btnOf("a3"), "错误路径不应有按钮");
    });

    await test("A4 · 自己的 /u/ 锚点不注入", async (t) => {
      t.addCard("a4", '<a href="' + t.origin + '/u/' + MY_UID + '">我自己</a>');
      await t.settle(80);
      assert(!t.btnOf("a4"), "自己不应有按钮");
    });

    await test("A5 · 头像/纯图标/空文本锚点不注入", async (t) => {
      t.addCard("a5-img", '<a href="' + t.origin + '/u/2222222222"><img src="x.png"></a>');
      t.addCard("a5-svg", '<a href="' + t.origin + '/u/3333333333"><svg viewBox="0 0 10 10"></svg></a>');
      t.addCard("a5-empty", '<a href="' + t.origin + '/u/7777777777"></a>');
      await t.settle(80);
      assert(!t.btnOf("a5-img"), "img 锚点不应有按钮");
      assert(!t.btnOf("a5-svg"), "svg 锚点不应有按钮");
      assert(!t.btnOf("a5-empty"), "空锚点不应有按钮");
    });

    await test("A6 · 评论白名单:作者注入、头像与正文提及不注入(1.0.5 死代码)", async (t) => {
      t.addCard("a6", '<div class="item1"><a href="' + t.origin + '/u/7807098760"><img src="a.png"></a>' +
        '<div class="text"><a href="' + t.origin + '/u/8888888888">评论作者</a></div>' +
        '<span>正文<a href="' + t.nickUrl("唐不闻") + '">@唐不闻</a>继续</span></div>');
      await t.settle(80);
      const item = t.doc.querySelector("#a6 .item1");
      const author = item.querySelector('.text a');
      const avatar = item.querySelector('a[href*="7807098760"]');
      const mention = item.querySelector('span a');
      assert(author.nextElementSibling && author.nextElementSibling.classList.contains("weibo-block-btn"), "评论作者应有按钮");
      assert(!(avatar.nextElementSibling && avatar.nextElementSibling.classList.contains("weibo-block-btn")), "评论头像不应有按钮");
      assert(!(mention.nextElementSibling && mention.nextElementSibling.classList.contains("weibo-block-btn")), "评论正文提及不应有按钮");
    });

    await test("A7 · 外站 /n/ 不注入", async (t) => {
      t.addCard("a7", '<a href="https://example.org/n/hello">外站n链</a>');
      await t.settle(80);
      assert(!t.btnOf("a7"), "外站 /n/ 不应有按钮");
    });

    await test("A8 · 畸形百分号编码不炸批(后续锚点仍注入)", async (t) => {
      t.addCard("a8-bad", '<a href="' + t.nickUrl("唐不闻").replace("/n/", "/n/%ZZ") + '">@畸形</a>');
      t.addCard("a8-good", '<a href="' + t.origin + '/u/9999999991">正常锚点</a>');
      await t.settle(80);
      assert(t.btnOf("a8-good"), "畸形编码后的正常锚点必须仍被注入");
    });
  };

  // ---------------------------------------------------------------- Seam B

  const seamB = async () => {
    await test("B1 · 点击发真实契约请求并进入已拉黑", async (t) => {
      t.addCard("b1", '<a href="' + t.origin + '/u/1111111111">张三</a>');
      await t.settle(80);
      t.clickBtn("b1");
      await t.settle(200);
      assertEq(t.btnState("b1").text, "已拉黑");
      assertEq(t.btnState("b1").disabled, true);
      const calls = t.apiCalls("/ajax/statuses/filterUser");
      assertEq(calls.length, 1, "应恰好 1 次 /ajax/statuses/filterUser");
      assertEq(calls[0].method, "POST");
      const sent = JSON.parse(calls[0].body);
      assertEq(sent.uid, "1111111111", "uid 应来自锚点");
      assertEq(sent.status, 1); assertEq(sent.interact, 1); assertEq(sent.follow, 1);
    });

    await test("B2 · 响应 {ok:1} 无 result → 已拉黑(1.0.5 误报失败)", async (t) => {
      t.addCard("b2", '<a href="' + t.origin + '/u/1111111112">李四</a>');
      await t.settle(80);
      t.setMode("okOnly");
      t.clickBtn("b2");
      await t.settle(200);
      assertEq(t.btnState("b2").text, "已拉黑", "缺 result 字段应视为成功");
    });

    await test("B3 · 响应 result:\"false\" → 失败且可重试", async (t) => {
      t.addCard("b3", '<a href="' + t.origin + '/u/1111111113">王五</a>');
      await t.settle(80);
      t.setMode("resultFalse");
      t.clickBtn("b3");
      await t.settle(200);
      assertEq(t.btnState("b3").text, "失败");
      assertEq(t.btnState("b3").disabled, false, "失败后按钮应可重试");
      assertEq(JSON.stringify(t.queue()), JSON.stringify(["1111111113"]), "失败应保留在本地队列待重试");
    });

    await test("B4 · HTTP 418 → 出错且可重试", async (t) => {
      t.addCard("b4", '<a href="' + t.origin + '/u/1111111114">赵六</a>');
      await t.settle(80);
      t.setMode("http418");
      t.clickBtn("b4");
      await t.settle(200);
      assertEq(t.btnState("b4").text, "出错");
      assertEq(t.btnState("b4").disabled, false);
      assertEq(JSON.stringify(t.queue()), JSON.stringify(["1111111114"]), "出错应保留在本地队列待重试");
    });

    await test("B5 · 非 JSON 响应 → 出错", async (t) => {
      t.addCard("b5", '<a href="' + t.origin + '/u/1111111115">孙七</a>');
      await t.settle(80);
      t.setMode("badJson");
      t.clickBtn("b5");
      await t.settle(200);
      assertEq(t.btnState("b5").text, "出错");
      assertEq(JSON.stringify(t.queue()), JSON.stringify(["1111111115"]), "非 JSON 错误应保留在本地队列待重试");
    });

    await test("B6 · 状态机流转:默认→处理中→已拉黑,期间禁用", async (t) => {
      t.addCard("b6", '<a href="' + t.origin + '/u/1111111116">周八</a>');
      await t.settle(80);
      const b = t.btnOf("b6");
      assertEq(b.textContent, "拉黑");
      assertEq(b.disabled, false);
      b.click();
      assertEq(b.textContent, "处理中...", "点击后应立即进入处理中");
      assertEq(b.disabled, true, "处理中应禁用");
      await t.settle(200);
      assertEq(b.textContent, "已拉黑");
    });

    await test("B7 · {code:100000} 假成功不得判已拉黑(保留队列)", async (t) => {
      t.addCard("b7", '<a href="' + t.origin + '/u/1111111117">假成功</a>');
      await t.settle(80);
      t.setMode("fakeSuccess");
      t.clickBtn("b7");
      await t.settle(250);
      assert(t.btnState("b7").text !== "已拉黑", "假成功信封不得进入已拉黑");
      assertEq(t.btnState("b7").text, "失败");
      assertEq(t.btnState("b7").disabled, false, "假成功后按钮应可重试");
      assertEq(JSON.stringify(t.queue()), JSON.stringify(["1111111117"]), "假成功后 uid 必须保留在队列");
      assertEq(t.apiCalls("/ajax/user/block").length, 0, "不得请求不存在的 /ajax/user/block 假成功端点");
      assertEq(t.apiCalls("/ajax/statuses/filterUser").length, 1, "只应尝试 1 次官方 filterUser 接口");
    });

    await test("B8 · 成功后 uid 出队", async (t) => {
      t.setQueue(["1111111118"]);
      t.addCard("b8", '<a href="' + t.origin + '/u/1111111118">已入队用户</a>');
      await t.settle(80);
      t.clickBtn("b8");
      await t.settle(250);
      assertEq(t.btnState("b8").text, "已拉黑");
      assertEq(JSON.stringify(t.queue()), JSON.stringify([]), "成功应从队列移除");
    });
  };

  // ---------------------------------------------------------------- Seam C

  const seamC = async () => {
    await test("C1 · /n/ 提及注入按钮且 aria 完整", async (t) => {
      t.addCard("c1", '<a href="' + t.nickUrl("唐不闻") + '">@唐不闻</a>');
      await t.settle(80);
      assert(t.btnOf("c1"), "/n/ 提及应有按钮");
      assertEq(t.btnOf("c1").getAttribute("aria-label"), "拉黑用户 @唐不闻");
    });

    await test("C2 · 点击解析昵称→拉黑,请求序列正确", async (t) => {
      t.addCard("c2", '<a href="' + t.nickUrl("唐不闻") + '">@唐不闻</a>');
      await t.settle(80);
      t.clickBtn("c2");
      await t.settle(250);
      assertEq(t.btnState("c2").text, "已拉黑");
      const info = t.apiCalls("profile/info");
      assertEq(info.length, 1, "应恰好 1 次 profile/info");
      assert(info[0].url.includes("screen_name=%E5%94%90%E4%B8%8D%E9%97%BB"), "screen_name 参数应为编码昵称");
      const block = t.apiCalls("/ajax/statuses/filterUser");
      assertEq(block.length, 1);
      assertEq(JSON.parse(block[0].body).uid, "1800591743", "拉黑 uid 应来自解析结果");
    });

    await test("C3 · 同昵称第二锚点走缓存,零重复查询", async (t) => {
      t.addCard("c3-a", '<a href="' + t.nickUrl("唐不闻") + '">@唐不闻一号</a>');
      await t.settle(80);
      t.clickBtn("c3-a");
      await t.settle(250);
      const before = t.apiCalls("profile/info").length;
      t.addCard("c3-b", '<a href="' + t.nickUrl("唐不闻") + '">@唐不闻二号</a>');
      await t.settle(80);
      t.clickBtn("c3-b");
      await t.settle(250);
      assertEq(t.btnState("c3-b").text, "已拉黑");
      assertEq(t.apiCalls("profile/info").length, before, "缓存命中,不应再查 profile/info");
    });

    await test("C4 · 昵称不存在 → 用户不存在,不发拉黑", async (t) => {
      t.addCard("c4", '<a href="' + t.nickUrl("zzz_不存在的昵称") + '">@不存在</a>');
      await t.settle(80);
      t.clickBtn("c4");
      await t.settle(250);
      assertEq(t.btnState("c4").text, "用户不存在");
      assertEq(t.apiCalls("/ajax/statuses/filterUser").length, 0, "不应发拉黑请求");
    });

    await test("C5 · 解析到自己 → 自己,不发拉黑(点击时现查)", async (t) => {
      // simulate login-after-inject: uid absent at load time, present at click time
      t.removeBodyUid();
      t.addCard("c5", '<a href="' + t.nickUrl("我自己昵称") + '">@我自己昵称</a>');
      await t.settle(80);
      t.setBodyUid();
      t.clickBtn("c5");
      await t.settle(250);
      assertEq(t.btnState("c5").text, "自己", "解析到自己必须拦截");
      assertEq(t.apiCalls("/ajax/statuses/filterUser").length, 0);
    });

    await test("C6 · 解析接口 HTTP 418 → 出错", async (t) => {
      t.addCard("c6", '<a href="' + t.nickUrl("zzz_http_error") + '">@出错</a>');
      await t.settle(80);
      t.setMode("nick-http418");
      t.clickBtn("c6");
      await t.settle(250);
      assertEq(t.btnState("c6").text, "出错");
    });

    await test("C7 · custom: 解析到自己 \u2192 自己,不入队不发拉黑", async (t) => {
      t.removeBodyUid();
      t.addCard("c7", '<div class="card"><div class="info"><a class="name" href="' + t.origin + '/我自己昵称">我自己</a></div></div>');
      await t.settle(80);
      assert(t.btnOf("c7"), "custom 链接应先注入按钮,点击时再复查");
      t.setBodyUid();
      t.clickBtn("c7");
      await t.settle(300);
      assertEq(t.btnState("c7").text, "自己", "custom 解析到自己必须拦截");
      assertEq(t.apiCalls("/ajax/statuses/filterUser").length, 0, "不应发拉黑请求");
      assertEq(JSON.stringify(t.queue()), JSON.stringify([]), "不应把自己写入队列");
    });
  };

  // ---------------------------------------------------------------- Seam E

  const seamE = async () => {
    await test("E1 · nick 目标已入队后刷新仍隐藏卡片(持久目标映射)", async (t) => {
      t.setTarget("nick:唐不闻", "1800591743");
      t.setQueue(["1800591743"]);
      t.addCard("e1", '<a href="' + t.nickUrl("唐不闻") + '">@唐不闻</a>');
      await t.settle(120);
      assert(!t.doc.querySelector("#e1 a"), "已入队 nick 目标刷新后整卡应被隐藏");
    }, { searchMode: true });

    await test("E2 · custom 目标已入队后刷新仍隐藏卡片(持久目标映射)", async (t) => {
      t.setTarget("custom:光头风月", "1652802802");
      t.setQueue(["1652802802"]);
      t.addCard("e2", '<div class="card"><div class="info"><a class="name" href="' + t.origin + '/光头风月">光头风月</a></div></div>');
      await t.settle(120);
      assert(!t.doc.querySelector("#e2 a"), "已入队 custom 目标刷新后整卡应被隐藏");
    }, { searchMode: true });
  };

  // ---------------------------------------------------------------- Seam D

  const seamD = async () => {
    await test("D1 · MutationObserver 直接新增锚点本身要扫描", async (t) => {
      t.addDirectAnchor("d1", '<a href="' + t.origin + '/u/2222222223">直接新增</a>');
      await t.settle(120);
      assert(t.directBtn("d1"), "直接插入的锚点本身应有按钮(root.matches)");
    });

    await test("D2 · 队列种子不被注入改动", async (t) => {
      t.setQueue(["3333333333", "4444444444"]);
      assertEq(JSON.stringify(t.queue()), JSON.stringify(["3333333333", "4444444444"]));
      t.addCard("d2", '<a href="' + t.origin + '/u/5555555555">未入队</a>');
      await t.settle(80);
      assert(t.btnOf("d2"), "未入队用户应有按钮");
      assertEq(JSON.stringify(t.queue()), JSON.stringify(["3333333333", "4444444444"]), "注入不应改动队列");
    });
  };

  // ---------------------------------------------------------------- runner

  async function runAll() {
    if (running) return;
    running = true;
    results = [];
    const box = document.getElementById("results");
    const srcLabel = document.getElementById("src-label");
    const runBtn = document.getElementById("run");
    const radios = [...document.querySelectorAll('input[name="src"]')];
    const mode = currentSourceMode();
    srcLabel.textContent = "脚本源:" + (mode === "local" ? "本地 src/(1.5.0)" : "greasyfork 1.0.5");
    box.innerHTML = "";
    document.getElementById("summary").textContent = "运行中…";
    runBtn.disabled = true;
    radios.forEach(r => { r.disabled = true; });

    try {
      await seamA();
      await seamB();
      await seamC();
      await seamD();
      await seamE();
    } finally {
      document.getElementById("host").innerHTML = "";
      runBtn.disabled = false;
      radios.forEach(r => { r.disabled = false; });
      running = false;
    }

    const pass = results.filter(r => r.pass).length;
    const fail = results.length - pass;
    for (const r of results) {
      const det = document.createElement("details");
      const sum = document.createElement("summary");
      sum.innerHTML = '<span class="tag ' + (r.pass ? "PASS" : "FAIL") + '">' + (r.pass ? "PASS" : "FAIL") + "</span>" + r.name;
      det.appendChild(sum);
      if (!r.pass) {
        const pre = document.createElement("pre");
        pre.textContent = r.error;
        det.appendChild(pre);
      }
      box.appendChild(det);
    }
    const sm = document.getElementById("summary");
    sm.innerHTML = '<span class="' + (fail ? "fail" : "pass") + '">' + pass + " 通过 / " + fail + " 失败</span>" +
      ' <span style="font-weight:400;color:gray">· 源:' + (mode === "local" ? "1.5.0" : "1.0.5") + "</span>";
  }

  document.getElementById("run").addEventListener("click", () => { runAll().catch(e => alert(e.message)); });
  // Auto-run once with the default (local 1.0.7) on open.
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => runAll().catch(e => alert(e.message)));
  } else {
    runAll().catch(e => alert(e.message));
  }
})();
