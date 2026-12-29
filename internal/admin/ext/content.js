(() => {
  if(location.origin==="http://127.0.0.1:28791"&&location.pathname==="/workbench"){
    const bar=document.getElementById("sessionBar");
    if(!bar||window!==window.top)return;
    async function manage(action){
      if(bar.dataset.pending)return;
      bar.dataset.pending="1";
      try{
        const result=await chrome.runtime.sendMessage({type:"gmh_popup",action});
        bar.dataset.state=result?.state||"waiting";
        bar.dataset.note=result?.note||"";
      }catch{bar.dataset.state="missing";bar.dataset.note="请刷新工作台以加载新版扩展"}
      finally{delete bar.dataset.pending;bar.dispatchEvent(new Event("managedchange"))}
    }
    bar.addEventListener("click",e=>{
      const button=e.target.closest("[data-manage]");
      if(e.isTrusted&&button)manage(button.dataset.manage);
    });
    document.getElementById("unlink").addEventListener("gmhPause",()=>manage("pause"));
    bar.dataset.state="idle";
    void manage("restore");
    setInterval(()=>{
      if(bar.dataset.state==="ready"&&!document.hidden&&!bar.dataset.pending)
        chrome.runtime.sendMessage({type:"gmh_popup",action:"wake"}).catch(()=>{});
    },5000);
    return;
  }
  if(location.hostname==="127.0.0.1")return;
  if (window.__gmhProjectSidebarLoaded) return;
  window.__gmhProjectSidebarLoaded = true;

  const SIDEBAR_W = 228;
  const DOCK_PAD = 246;
  const COLORS = ["#0ea5e9", "#10b981", "#f43f5e", "#f59e0b", "#6366f1", "#14b8a6", "#ec4899"];
  const PENDING_KEY = "gmh_pending_project_v1";
  const PREFS_KEY = "gmh_sidebar_prefs_v1";
  const CACHE_KEY = "gmh_projects_cache_v1";

  let state = {
    hubOnline: false,
    activeProjectId: "",
    defaultWorkspaceDir: "",
    workspaceLock: true,
    executionMode: "balanced",
    autoApproveWeb: false,
    hubPermissionTitles: [],
    uiTheme: "windchime",
    projects: []
  };
  let wfState = {
    progress: null,
    tasks: [],
    runningCount: 0,
    doneCount: 0,
    pendingChoices: []
  };
  let selectedTaskId = "";
  let selectedChoiceId = "";
  let seenDoneTaskIds = new Set();
  let dismissedNativeIds = new Set();

  let nativeChatState = {}; // { [chatId]: { title, running, since, finishedAt, unreadDone } }
  let lastNativeRunSig = "";
  let progCollapsed = false;
  let userExpandedDuringChoice = false;
  let choiceDrafts = {};
  let editingChatKey = "";
  let lastTitleSyncAt = 0;
  let prefs = {
    open: true,
    dockPush: window.innerWidth >= 1120,
    handleTop: 42, // % of viewport height
  };
  let searchQuery = "";
  let searchOpen = false;
  let currentChat = { chatId: "", title: "", url: "" };
  let activeModal = null; // null | "create" | "edit" | "discover" | "scan"
  let editProjectId = "";
  let discoverList = [];
  let scannedChats = [];
  let scanTargetProjId = "";
  let draggingChatId = "";
  let toastTimer = null;

  // ---------------- Messaging Bridge to Service Worker ----------------
  function hubFetch(path, method = "GET", body = undefined, timeoutMs = 6000) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: "hub_fetch", path, method, body, timeoutMs }, (resp) => {
          if (chrome.runtime.lastError || !resp) {
            resolve({ ok: false, error: chrome.runtime.lastError ? chrome.runtime.lastError.message : "no response" });
            return;
          }
          resolve(resp);
        });
      } catch (e) {
        resolve({ ok: false, error: String(e) });
      }
    });
  }

  function storageGet(keys) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(keys, (res) => resolve(res || {}));
      } catch (e) {
        resolve({});
      }
    });
  }

  function storageSet(obj) {
    try { chrome.storage.local.set(obj); } catch (e) {}
  }

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  // ---------------- Gemini Page Detection Helpers ----------------
  function getAccountPrefix() {
    const m = location.pathname.match(/^(\/u\/\d+)\//);
    return m ? m[1] : "";
  }

  function findSafeGeminiLinkByPath(targetPath) {
    const normTarget = String(targetPath || "").replace(/\/+$/, "");
    for (const a of document.querySelectorAll("a[href]")) {
      try {
        const u = new URL(a.href, location.origin);
        if (u.origin !== location.origin) continue;
        if (u.pathname.replace(/\/+$/, "") !== normTarget) continue;
        const aria = (a.getAttribute("aria-label") || "").toLowerCase();
        if (aria.includes("google") && (aria.includes("account") || aria.includes("账号") || aria.includes("账户"))) continue;
        if (a.closest("#gb, [data-ogsr-up], .gb_b, .gb_A, header")) continue;
        return a;
      } catch (e) {}
    }
    return null;
  }

  function navigateGeminiTo(targetUrl) {
    let targetPath = "";
    try {
      const u = new URL(targetUrl, location.origin);
      if (u.origin !== location.origin) { location.href = targetUrl; return; }
      targetPath = u.pathname;
    } catch (e) {
      location.href = targetUrl;
      return;
    }
    const normTarget = targetPath.replace(/\/+$/, "");
    if (location.pathname.replace(/\/+$/, "") === normTarget) return;

    const safeLink = findSafeGeminiLinkByPath(targetPath);
    if (safeLink && safeLink.offsetParent !== null) {
      safeLink.click();
      setTimeout(() => {
        if (location.pathname.replace(/\/+$/, "") !== normTarget) {
          location.href = targetUrl;
        }
      }, 220);
      return;
    }
    location.href = targetUrl;
  }

  function isPlaceholderOrDirtyTitle(t) {
    const s = String(t || "").trim();
    if (!s) return true;
    const low = s.toLowerCase();
    if (
      s.startsWith("Gemini 对话 ") ||
      s.startsWith("新对话") ||
      s.startsWith("正在生成") ||
      low === "new chat" ||
      low === "gemini"
    ) return true;
    if (s.startsWith("@")) return true;
    if (/@(?:Gemini\s+(?:MCP|Local\s+Master)\s+Hub|antigravity-[a-z0-9_-]+|local-dev-agent)/i.test(s)) return true;
    if (/(?:请)?基于工作区目录\s+/.test(s)) return true;
    if (/^(?:(?:你好|您好|哈喽|嗨|hello|hi|hey)[！!，,。\s]*|(?:请|麻烦|帮我|为我|给我|请帮我|麻烦帮我|我现在正在|我正在)[：:，,\s]*)+/i.test(s) && s.length >= 12) {
      return true;
    }
    return false;
  }

  function cleanAutoTitle(raw) {
    let s = String(raw || "").replace(/\s+/g, " ").trim();
    if (!s) return { title: "", source: "fallback" };
    s = s
      .replace(/@(?:Gemini\s+(?:MCP|Local\s+Master)\s+Hub|antigravity-[a-z0-9_-]+|local-dev-agent)/gi, " ")
      .replace(/@[A-Za-z0-9_.-]{2,48}/g, " ")
      .replace(/(?:请)?基于工作区目录\s+[^\s：:，,。！？!\n]+\s*(?:完成任务|处理|执行|开发)?[：:，,\s]*/g, " ")
      .replace(/^【项目[：:][^】]{1,40}】\s*/g, " ")
      .replace(/[A-Za-z]:\\[^\s"'<>|]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    s = s
      .replace(/^(?:(?:你好|您好|哈喽|嗨|hello|hi|hey)[！!，,。\s]*|(?:请|麻烦|可以|能不能|帮我|帮忙|为我|给我|请你|请帮我|麻烦帮我|麻烦你|我现在正在|我正在)[：:，,\s]*)+/i, "")
      .replace(/^[：:，,。.！!、；;\-—~\s]+/, "")
      .trim();
    const core = s.replace(/[.…·\s]/g, "");
    if (core.length < 2) return { title: "", source: "fallback" };
    if (s.length > 26) {
      const m = s.slice(8, 26).match(/[。！？!?]/);
      if (m && m.index !== undefined) {
        s = s.slice(0, 8 + m.index);
      } else {
        s = s.slice(0, 26).replace(/[：:，,、；;\-—\s]+$/, "") + "…";
      }
    }
    return { title: s, source: "cleaned_prompt" };
  }

  function isElementNativeSpinner(item) {
    if (!item) return false;
    const slot = item.querySelector(".trailing-slot-content, .trailing-content, .mdc-list-item__end");
    if (slot) {
      if (slot.querySelector("mat-progress-spinner, [role='progressbar'], .mdc-circular-progress, svg, [class*='spinner'], [class*='loading'], [class*='progress']")) {
        return true;
      }
      for (const ch of slot.children) {
        if (ch.matches && ch.matches("button, [role='button'], .mat-mdc-menu-trigger")) continue;
        if (ch.childElementCount > 0 && !ch.querySelector("button[aria-haspopup], button[aria-label*='更多'], button[aria-label*='More']")) {
          const rect = ch.getBoundingClientRect?.();
          if (rect && rect.width > 0 && rect.height > 0) return true;
        }
      }
    }
    return !!item.querySelector("mat-progress-spinner, [role='progressbar'], .mdc-circular-progress");
  }

  function isCurrentPageGenerating() {
    const stopBtn = document.querySelector(
      "input-area-v2 button[aria-label*='停止'], input-area-v2 button[aria-label*='Stop'], button[aria-label='停止回答'], button[aria-label='Stop response'], button[data-test-id='stop-button']"
    );
    return !!(stopBtn && stopBtn.offsetParent !== null);
  }

  // Scans Gemini's native sidebar (<gem-nav-list-item data-test-id="conversation">) for BOTH clean titles & live running spinners!
  function scanNativeSidebarState() {
    const titleMap = {};
    const liveRunningIds = new Set();
    const now = Date.now();

    // 1. Primary exact Gemini selector: <gem-nav-list-item data-test-id="conversation" data-conversation-id="c_...">
    document.querySelectorAll("gem-nav-list-item[data-test-id='conversation'], [data-conversation-id]").forEach((item) => {
      let cid = (item.getAttribute("data-conversation-id") || "").replace(/^c_/, "").trim();
      const a = item.querySelector("a[href]");
      if (!cid && a) {
        try {
          const u = new URL(a.href, location.origin);
          const m = u.pathname.match(/^(?:\/u\/\d+)?(?:\/app|\/agent|\/task)\/([a-zA-Z0-9_-]{6,})$/);
          if (m) cid = m[1];
        } catch (e) {}
      }
      if (!cid || cid.length < 6) return;

      const titleNode = item.querySelector(".title-text");
      const rawTxt = (
        (titleNode ? titleNode.textContent : "") ||
        (a ? (a.getAttribute("aria-label") || a.textContent) : "") ||
        ""
      ).replace(/\s+/g, " ").trim();

      if (rawTxt && rawTxt.length >= 2) {
        if (!isPlaceholderOrDirtyTitle(rawTxt)) {
          titleMap[cid] = { title: rawTxt.slice(0, 80), source: "native_sidebar" };
        } else if (!titleMap[cid]) {
          const cleaned = cleanAutoTitle(rawTxt);
          if (cleaned.title) titleMap[cid] = { title: cleaned.title, source: "cleaned_prompt" };
        }
      }
      if (isElementNativeSpinner(item)) {
        liveRunningIds.add(cid);
      }
    });

    // 2. Fallback scan of same-origin conversation links for any alternate Gemini layouts
    document.querySelectorAll("a[href]").forEach((a) => {
      let u;
      try { u = new URL(a.href, location.origin); } catch (e) { return; }
      if (u.origin !== location.origin) return;
      if (a.closest("#gb, [data-ogsr-up], .gb_b, .gb_A, header")) return;
      const m = u.pathname.match(/^(?:\/u\/\d+)?(?:\/app|\/agent|\/task)\/([a-zA-Z0-9_-]{6,})$/);
      if (!m) return;
      const cid = m[1];
      if (!titleMap[cid]) {
        const titleNode = a.querySelector(".title-text");
        const txt = ((titleNode ? titleNode.textContent : "") || a.getAttribute("aria-label") || a.textContent || "").replace(/\s+/g, " ").trim();
        if (txt && txt.length >= 2) {
          if (!isPlaceholderOrDirtyTitle(txt)) {
            titleMap[cid] = { title: txt.slice(0, 80), source: "native_sidebar" };
          } else {
            const cleaned = cleanAutoTitle(txt);
            if (cleaned.title) titleMap[cid] = { title: cleaned.title, source: "cleaned_prompt" };
          }
        }
      }
      if (!liveRunningIds.has(cid) && isElementNativeSpinner(a.closest("gem-nav-list-item") || a)) {
        liveRunningIds.add(cid);
      }
    });

    // 3. Current active chat page detection (document.title + stop button)
    const curM = location.pathname.match(/(?:\/app|\/agent|\/task)\/([a-zA-Z0-9_-]{6,})/);
    const curCid = curM ? curM[1] : "";
    if (curCid) {
      const docTitle = (document.title || "").replace(/\s*[-–—|]\s*(Google\s*)?Gemini\s*$/i, "").trim();
      if (docTitle && !/^(Google\s*)?Gemini$/i.test(docTitle) && !isPlaceholderOrDirtyTitle(docTitle) && !titleMap[curCid]) {
        titleMap[curCid] = { title: docTitle.slice(0, 80), source: "native_sidebar" };
      }
      if (isCurrentPageGenerating()) {
        liveRunningIds.add(curCid);
      }
    }

    // 4. Reconcile running -> finished transitions in nativeChatState
    let stateChanged = false;
    for (const cid of liveRunningIds) {
      const prev = nativeChatState[cid];
      const tTitle = (titleMap[cid] && titleMap[cid].title) || (prev && prev.title) || "";
      if (!prev || !prev.running) {
        dismissedNativeIds.delete("native-" + cid);
        nativeChatState[cid] = {
          title: tTitle,
          running: true,
          since: (prev && prev.running && prev.since) ? prev.since : now,
          finishedAt: 0,
          unreadDone: false
        };
        stateChanged = true;
      } else if (tTitle && tTitle !== prev.title) {
        prev.title = tTitle;
      }
    }
    for (const cid of Object.keys(nativeChatState)) {
      const st = nativeChatState[cid];
      if (!st) continue;
      if (titleMap[cid] && titleMap[cid].title) st.title = titleMap[cid].title;
      if (st.running && !liveRunningIds.has(cid)) {
        st.running = false;
        st.finishedAt = now;
        st.unreadDone = (cid !== curCid);
        stateChanged = true;
      } else if (!st.running && cid === curCid && st.unreadDone) {
        st.unreadDone = false;
        stateChanged = true;
      }
      // Expire non-unread finished state after 2 minutes
      if (!st.running && !st.unreadDone && st.finishedAt && now - st.finishedAt > 120000) {
        delete nativeChatState[cid];
        stateChanged = true;
      }
    }

    const sig = Object.keys(nativeChatState).sort().map((cid) => {
      const st = nativeChatState[cid];
      return `${cid}:${st.running ? "R" : (st.unreadDone ? "U" : "D")}`;
    }).join("|");
    if (sig !== lastNativeRunSig) {
      lastNativeRunSig = sig;
      stateChanged = true;
    }

    return { titleMap, stateChanged };
  }

  function collectNativeSidebarTitleMap() {
    return scanNativeSidebarState().titleMap;
  }

  function detectCurrentChat() {
    const m = location.pathname.match(/(?:\/app|\/agent|\/task)\/([a-zA-Z0-9_-]{6,})/);
    const chatId = m ? m[1] : "";
    let title = "";
    let titleSource = "fallback";
    if (chatId) {
      // 1. Prefer exact Gemini native sidebar item (<gem-nav-list-item data-conversation-id="c_...">)
      const navItem = document.querySelector(`gem-nav-list-item[data-conversation-id="c_${CSS.escape(chatId)}"]`);
      if (navItem) {
        const titleNode = navItem.querySelector(".title-text");
        const a = navItem.querySelector("a[href]");
        const txt = ((titleNode ? titleNode.textContent : "") || (a ? (a.getAttribute("aria-label") || a.textContent) : "") || "").replace(/\s+/g, " ").trim();
        if (txt && txt.length >= 2) {
          if (!isPlaceholderOrDirtyTitle(txt)) {
            title = txt;
            titleSource = "native_sidebar";
          } else {
            const c = cleanAutoTitle(txt);
            if (c.title) { title = c.title; titleSource = "cleaned_prompt"; }
          }
        }
      }
      // 2. Fallback: same-origin link match
      if (!title) {
        const link = findSafeGeminiLinkByPath(location.pathname)
          || findSafeGeminiLinkByPath(`${getAccountPrefix()}/app/${chatId}`)
          || findSafeGeminiLinkByPath(`/app/${chatId}`);
        if (link) {
          const titleNode = link.querySelector(".title-text");
          const txt = ((titleNode ? titleNode.textContent : "") || link.getAttribute("aria-label") || link.textContent || "").replace(/\s+/g, " ").trim();
          if (txt && txt.length >= 2) {
            if (!isPlaceholderOrDirtyTitle(txt)) {
              title = txt;
              titleSource = "native_sidebar";
            } else {
              const c = cleanAutoTitle(txt);
              if (c.title) { title = c.title; titleSource = "cleaned_prompt"; }
            }
          }
        }
      }
      // 3. Document title (e.g. "实时交互网页设计方案 - Google Gemini")
      if (!title) {
        const rawTitle = (document.title || "").replace(/\s*[-–—|]\s*(Google\s*)?Gemini\s*$/i, "").trim();
        if (rawTitle && !/^(Google\s*)?Gemini$/i.test(rawTitle)) {
          if (!isPlaceholderOrDirtyTitle(rawTitle)) {
            title = rawTitle;
            titleSource = "native_sidebar";
          } else {
            const c = cleanAutoTitle(rawTitle);
            if (c.title) { title = c.title; titleSource = "cleaned_prompt"; }
          }
        }
      }
      // 4. First query text fallback (NEVER use .conversation-title which holds mode label "自动"!)
      if (!title) {
        const h = document.querySelector(".query-text, user-query .query-text-line, h1");
        if (h && !h.closest("bard-mode-switcher, top-bar-actions")) {
          const t = (h.textContent || "").replace(/\s+/g, " ").trim();
          if (t && t.length >= 2) {
            const c = cleanAutoTitle(t);
            if (c.title) {
              title = c.title;
              titleSource = "cleaned_prompt";
            }
          }
        }
      }
      if (!title) {
        title = "新对话 · " + chatId.slice(0, 6);
        titleSource = "fallback";
      }
    }
    return {
      chatId,
      title: title.slice(0, 80),
      titleSource,
      url: chatId ? (location.origin + location.pathname) : location.href
    };
  }

  function findChatOwner(chatId) {
    if (!chatId) return null;
    for (const p of state.projects) {
      if ((p.chats || []).some((c) => c.chatId === chatId)) return p;
    }
    return null;
  }

  function detectTheme() {
    try {
      const bg = getComputedStyle(document.body).backgroundColor || "";
      const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (m) {
        const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
        return lum < 140 ? "dark" : "light";
      }
    } catch (e) {}
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }

  function getPendingNewChat() {
    try {
      const raw = sessionStorage.getItem(PENDING_KEY);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      if (!obj || !obj.projectId || Date.now() - (obj.ts || 0) > 30 * 60 * 1000) {
        sessionStorage.removeItem(PENDING_KEY);
        return null;
      }
      return obj;
    } catch (e) {
      return null;
    }
  }

  function setPendingNewChat(proj, opts) {
    try {
      if (!proj) sessionStorage.removeItem(PENDING_KEY);
      else sessionStorage.setItem(PENDING_KEY, JSON.stringify({
        projectId: proj.id,
        projectName: proj.name,
        projectPath: proj.path || "",
        wantTaskMode: !!(opts && opts.wantTaskMode),
        ts: Date.now()
      }));
    } catch (e) {}
  }

  function findGeminiNewChatTrigger() {
    const byAttr = document.querySelector(
      "button[data-test-id='new-chat-button'], a[data-test-id='new-chat-button'], button[aria-label='发起新对话'], button[aria-label='New chat'], a[aria-label='发起新对话'], a[aria-label='New chat']"
    );
    if (byAttr && byAttr.offsetParent !== null && !byAttr.closest("#gb, header")) return byAttr;

    const candidates = document.querySelectorAll("button, a, [role='button']");
    for (const el of candidates) {
      if (el.offsetParent === null || el.closest("#gb, header")) continue;
      const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
      if (txt === "发起新对话" || txt === "New chat" || txt === "新对话") {
        return el;
      }
    }
    return findSafeGeminiLinkByPath(`${getAccountPrefix()}/app`) || findSafeGeminiLinkByPath("/app");
  }

  // Native task controls. Model selection and reasoning settings belong to the user.
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  const normTxt = (el) => (el?.innerText || el?.textContent || "").replace(/\s+/g, " ").trim();

  function isDomElemReady(el) {
    if (!(el instanceof HTMLElement)) return false;
    if (el.closest("#gmh-project-sidebar-host")) return false;
    const s = getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden") return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function isElemEnabled(el) {
    if (!el) return false;
    if (el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true") return false;
    const inner = el.querySelector("button, [role='menuitem'], [role='menuitemradio'], [role='option']");
    if (inner && (inner.hasAttribute("disabled") || inner.getAttribute("aria-disabled") === "true")) return false;
    return true;
  }

  function resolveClickTarget(el) {
    if (!el) return null;
    if (el.matches("button, [role='menuitem'], [role='menuitemradio'], [role='option']")) return el;
    const inner = el.querySelector("button, [role='menuitem'], [role='menuitemradio'], [role='option']");
    return inner && isDomElemReady(inner) ? inner : el;
  }

  function dispatchRealClick(el) {
    const target = resolveClickTarget(el);
    if (!target) return;
    const r = target.getBoundingClientRect();
    const opts = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2,
      button: 0,
      buttons: 1
    };
    try { target.focus({ preventScroll: true }); } catch (e) {}
    if (typeof PointerEvent === "function") {
      target.dispatchEvent(new PointerEvent("pointerdown", { ...opts, pointerId: 1, pointerType: "mouse", isPrimary: true }));
    }
    target.dispatchEvent(new MouseEvent("mousedown", opts));
    if (typeof PointerEvent === "function") {
      target.dispatchEvent(new PointerEvent("pointerup", { ...opts, buttons: 0, pointerId: 1, pointerType: "mouse", isPrimary: true }));
    }
    target.dispatchEvent(new MouseEvent("mouseup", { ...opts, buttons: 0 }));
    target.dispatchEvent(new MouseEvent("click", { ...opts, buttons: 0 }));
  }

  function markedSelected(el) {
    return !!el && el.matches('[aria-selected=true],[aria-checked=true],[aria-pressed=true],[data-state=checked],[data-state=active],.active,.selected,.mdc-tab--active,.mdc-list-item--selected,.mat-button-toggle-checked');
  }

  function taskToggle() {
    const direct = document.querySelector("gem-segmented-button[data-value='40'] button");
    if (isDomElemReady(direct) && /^(任务|Tasks?)$/i.test(normTxt(direct))) return direct;
    return [...document.querySelectorAll('button,[role=tab],[role=radio],[role=button]')].find(el=>{
      if (!/^(任务|Tasks?)$/i.test(el.textContent.trim()) || !isDomElemReady(el) || el.closest("#gb,header,nav,user-query,model-response")) return false;
      const group=el.closest('[role=tablist],[role=radiogroup],gem-segmented-button-group') || el.parentElement;
      return /对话|Chat/.test(group?.textContent||"");
    });
  }

  function isGeminiTaskModeActive(el=taskToggle()) {
    return markedSelected(el) || markedSelected(el?.closest('gem-segmented-button,[role=tab],[role=radio]')) ||
      /\/(?:task|tasks)(?:\/|$)/i.test(location.pathname);
  }

  async function tryActivateGeminiTaskMode(maxAttempts = 18) {
    let attempts = 0;
    const tick = () => {
      attempts++;
      const taskBtn=taskToggle();
      if (taskBtn) {
        if (!isGeminiTaskModeActive()) dispatchRealClick(taskBtn);
        setTimeout(() => {
          const ed =
            document.querySelector(".ql-editor[contenteditable='true']") ||
            document.querySelector("rich-textarea [contenteditable='true']") ||
            document.querySelector("div[contenteditable='true'][role='textbox']") ||
            document.querySelector("textarea");
          if (ed) ed.focus();
        }, 120);
        const curP = getPendingNewChat();
        if (curP && curP.wantTaskMode) {
          curP.wantTaskMode = false;
          try { sessionStorage.setItem(PENDING_KEY, JSON.stringify(curP)); } catch (e) {}
        }
        return;
      }
      if (attempts < maxAttempts) {
        setTimeout(tick, 220);
      }
    };
    setTimeout(tick, 140);
  }

  // ---------------- Host Container + Dock Push Style ----------------
  const dockStyle = document.createElement("style");
  dockStyle.id = "gmh-project-dock-style";
  dockStyle.textContent = `
    html.gmh-proj-docked body {
      padding-left: ${DOCK_PAD}px !important;
      box-sizing: border-box !important;
      transition: padding-left 0.24s cubic-bezier(0.22, 1, 0.36, 1) !important;
    }
  `;
  (document.head || document.documentElement).appendChild(dockStyle);

  const host = document.createElement("div");
  host.id = "gmh-project-sidebar-host";
  host.style.cssText = "position:fixed;left:0;top:0;z-index:2147483000;pointer-events:none;width:0;height:0;";
  document.documentElement.appendChild(host);
  const shadow = host.attachShadow({ mode: "open" });

  const iconUrl = chrome.runtime.getURL("icon.png");

  shadow.innerHTML = `
<style>
  :host { all: initial; }
  .root, .root[data-theme="windchime"] {
    --bg: #F6FBF9;
    --surface: #FFFFFF;
    --soft: #ECF6F4;
    --soft-hi: #DFF0EC;
    --border: rgba(34, 160, 144, 0.18);
    --border-hi: rgba(34, 160, 144, 0.36);
    --ink: #16322D;
    --ink-2: #4B6A63;
    --ink-3: #7A9790;
    --accent: #22A090;
    --btn-bg: #22A090;
    --btn-fg: #FFFFFF;
    --accent-soft: #E5F6F3;
    --ok: #16A34A;
    --err: #DC2626;
    --shadow: 8px 0 28px rgba(28, 92, 82, 0.09);
    --input-bg: #F4FAF8;
    --sb-ease: cubic-bezier(0.22, 1, 0.36, 1); --sb-ms: 340ms; --sb-pill-r: 999px;
    font: 13px/1.5 "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Inter", system-ui, sans-serif;
    color: var(--ink);
  }
  .root[data-theme="ukiyo"] {
    --bg: #FBF8F0; --surface: #FFFDF8; --soft: #F1EDE2; --soft-hi: #E6E1D3;
    --border: rgba(27,77,126,0.18); --border-hi: rgba(27,77,126,0.38);
    --ink: #16304B; --ink-2: #4B6680; --ink-3: #7B92A8;
    --accent: #1B4D7E; --btn-bg: #1B4D7E; --btn-fg: #FFFDF8; --accent-soft: #E6F0F5; --input-bg: #F5F1E6;
    --sb-ease: cubic-bezier(0.16, 1, 0.3, 1); --sb-ms: 380ms; --sb-pill-r: 12px;
  }
  .root[data-theme="mincho"] {
    --bg: #F4F5F7; --surface: #FFFFFF; --soft: #ECEEF2; --soft-hi: #E1E4EB;
    --border: rgba(18,21,28,0.14); --border-hi: rgba(18,21,28,0.32);
    --ink: #12151C; --ink-2: #525C6E; --ink-3: #838C9C;
    --accent: #1D5BD6; --btn-bg: #1D5BD6; --btn-fg: #FFFFFF; --accent-soft: #EBF1FC; --input-bg: #F1F3F6;
    --sb-ease: cubic-bezier(0.2, 0, 0, 1); --sb-ms: 170ms; --sb-pill-r: 6px;
  }
  .root[data-theme="stained"] {
    --bg: #F9F6EE; --surface: #FFFDF8; --soft: #F0ECE0; --soft-hi: #E6E0D0;
    --border: rgba(31,49,66,0.16); --border-hi: rgba(212,154,58,0.52);
    --ink: #1F3142; --ink-2: #546B7E; --ink-3: #8498A8;
    --accent: #2A9D8F; --btn-bg: #1E6FD9; --btn-fg: #FFFFFF; --accent-soft: #E9F5F3; --input-bg: #F4F0E6;
    --sb-ease: cubic-bezier(0.25, 0.9, 0.35, 1); --sb-ms: 380ms; --sb-pill-r: 16px;
  }
  .root[data-theme="manga"] {
    --bg: #FBF9F5; --surface: #FFFFFF; --soft: #EFF5FF; --soft-hi: #E0ECFF;
    --border: rgba(30,58,138,0.22); --border-hi: #1E3A8A;
    --ink: #14223B; --ink-2: #475569; --ink-3: #7A89A0;
    --accent: #1E6BFF; --btn-bg: #1E6BFF; --btn-fg: #FFFFFF; --accent-soft: #E8F1FF; --input-bg: #F6F9FF;
    --sb-ease: cubic-bezier(0.85, 0, 0.15, 1); --sb-ms: 140ms; --sb-pill-r: 8px;
  }
  .root[data-theme="ramune"] {
    --bg: #F0FAFF; --surface: #FFFFFF; --soft: #E6F6FE; --soft-hi: #D6EFFD;
    --border: #C2E5FA; --border-hi: #38BDF8;
    --ink: #0F2C59; --ink-2: #3E628E; --ink-3: #7799C0;
    --accent: #1A66E5; --btn-bg: #1A66E5; --btn-fg: #FFFFFF; --accent-soft: #E2F4FF; --input-bg: #F2FAFF;
    --sb-ease: cubic-bezier(0.34, 1.48, 0.64, 1); --sb-ms: 340ms; --sb-pill-r: 999px;
  }
  .root[data-theme="station"] {
    --bg: #F5FAFF; --surface: #FFFFFF; --soft: #EAF3FC; --soft-hi: #DCEBFA;
    --border: rgba(22,119,217,0.20); --border-hi: #1677D9;
    --ink: #102542; --ink-2: #4A668A; --ink-3: #7C95B4;
    --accent: #1677D9; --btn-bg: #1677D9; --btn-fg: #FFFFFF; --accent-soft: #E8F3FF; --input-bg: #F2F7FD;
    --sb-ease: cubic-bezier(0.12, 0.88, 0.24, 1); --sb-ms: 320ms; --sb-pill-r: 999px;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  .ico { width: 14px; height: 14px; flex-shrink: 0; display: inline-block; }

  /* COLLAPSED FLOATING PILL HANDLE */
  .handle {
    position: fixed; left: 8px; top: 42%; transform: translateY(-50%);
    pointer-events: auto; cursor: pointer; user-select: none;
    display: flex; flex-direction: column; align-items: center; gap: 7px;
    padding: 10px 6px; width: 34px;
    background: color-mix(in srgb, var(--surface) 92%, var(--bg) 8%); color: var(--ink);
    backdrop-filter: blur(16px);
    border: 1px solid var(--border-hi);
    border-radius: 999px; box-shadow: 0 6px 20px rgba(18, 42, 68, 0.10);
    transition: transform 0.22s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.18s, box-shadow 0.2s;
  }
  .handle:hover { transform: translate(3px, -50%) scale(1.03); box-shadow: 0 8px 24px rgba(18, 42, 68, 0.14); }
  .handle.hidden { opacity: 0; pointer-events: none; transform: translate(-120%, -50%); }
  .handle-lbl { writing-mode: vertical-rl; font: 700 11px/1 inherit; letter-spacing: 2px; color: var(--ink-2); }
  .handle-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--accent); animation: gmhBreath 2.8s ease-in-out infinite; }

  /* FLOATING CAPSULE SIDEBAR PANEL */
  .sidebar {
    position: fixed; left: 10px; top: 10px; bottom: 10px; width: ${SIDEBAR_W}px;
    pointer-events: auto; display: flex; flex-direction: column;
    background: color-mix(in srgb, var(--bg) 92%, #FFFFFF 8%); color: var(--ink);
    backdrop-filter: blur(22px) saturate(1.15);
    border: 1px solid var(--border);
    border-radius: 22px;
    box-shadow: 0 10px 34px rgba(18, 45, 74, 0.08), 0 1px 3px rgba(18, 45, 74, 0.04);
    transform: translateX(0);
    transition: transform 0.26s cubic-bezier(0.22, 1, 0.36, 1), background 0.3s ease, border-color 0.3s ease;
    overflow: hidden;
  }
  .sidebar::before {
    content: ""; position: absolute; left: 20px; right: 20px; top: 0; height: 2px;
    background: linear-gradient(90deg, transparent, var(--accent), transparent);
    opacity: 0.55; pointer-events: none; z-index: 2;
  }
  .sidebar.closed { transform: translateX(calc(-100% - 22px)); pointer-events: none; }

  .hd {
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
    padding: 13px 12px 8px; background: transparent; flex-shrink: 0;
    position: relative;
  }
  .brand { display: flex; align-items: center; gap: 7px; min-width: 0; }
  .brand-emblem {
    width: 26px; height: 26px; border-radius: 10px; flex-shrink: 0;
    background: var(--accent-soft); display: grid; place-items: center;
    position: relative; overflow: visible; cursor: pointer;
    transition: transform 0.24s cubic-bezier(0.34, 1.56, 0.64, 1), background 0.25s;
  }
  .brand-emblem:hover { transform: scale(1.08); }
  .brand-emblem::after {
    content: ""; position: absolute; inset: -2px; border-radius: 12px;
    border: 1.5px solid var(--accent); opacity: 0; pointer-events: none;
  }
  .brand-emblem.pulse svg { animation: gmhStarBurst 0.44s cubic-bezier(0.22, 1, 0.36, 1); }
  .brand-emblem.pulse::after { animation: gmhRipple 0.52s ease-out; }
  .emblem-sway { transform-origin: 12px 3px; animation: gmhSway 4.4s ease-in-out infinite; }
  .emblem-bob { animation: gmhBob 3.2s ease-in-out infinite; }
  .emblem-spin-slow { transform-origin: 12px 12px; animation: gmhSpinSlow 16s linear infinite; }
  @keyframes gmhSway { 0%,100% { transform: rotate(-6deg); } 50% { transform: rotate(6deg); } }
  @keyframes gmhBob { 0%,100% { transform: translateY(0px); } 50% { transform: translateY(-2px); } }
  @keyframes gmhSpinSlow { to { transform: rotate(360deg); } }
  @keyframes gmhStarBurst { 0% { transform: scale(0.82) rotate(-28deg); } 55% { transform: scale(1.2) rotate(12deg); } 100% { transform: scale(1) rotate(0deg); } }
  @keyframes gmhRipple { 0% { transform: scale(0.9); opacity: 0.65; } 100% { transform: scale(1.45); opacity: 0; } }
  @keyframes gmhBreath { 0%,100% { transform: scale(1); opacity: 0.9; } 50% { transform: scale(1.35); opacity: 0.45; } }
  .brand-t { font-weight: 700; font-size: 13.5px; letter-spacing: 0.3px; white-space: nowrap; }
  .online-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--ink-3); flex-shrink: 0; }
  .online-dot.on { background: var(--ok); }

  .hd-acts { display: flex; align-items: center; gap: 2px; }
  .ghost-btn {
    width: 28px; height: 28px; border: 0; border-radius: 999px;
    background: transparent; color: var(--ink-2); cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center;
    transition: background 0.14s, color 0.14s, transform 0.16s cubic-bezier(0.34, 1.56, 0.64, 1);
  }
  .ghost-btn:hover { background: var(--soft); color: var(--ink); transform: scale(1.06); }
  .ghost-btn:active { transform: scale(0.94); }
  .ghost-btn.active { background: var(--accent-soft); color: var(--accent); }
  .btn {
    height: 26px; padding: 0 9px; border-radius: 8px; border: 1px solid var(--border);
    background: var(--surface); color: var(--ink); font: 600 11.5px/1 inherit;
    display: inline-flex; align-items: center; justify-content: center; gap: 4px;
    cursor: pointer; transition: background 0.12s, border-color 0.12s; white-space: nowrap; text-decoration: none;
  }
  .btn:hover { background: var(--soft); border-color: var(--border-hi); }
  .btn.primary { background: var(--btn-bg); border: none; color: var(--btn-fg); font-weight: 700; }
  .btn.primary:hover { opacity: 0.92; }
  .btn.danger { color: var(--err); border-color: rgba(225, 29, 72, 0.28); background: rgba(225, 29, 72, 0.06); }
  .btn.icon { width: 26px; padding: 0; }
  .btn.active { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); }

  /* MERGED '+' QUICK MENU POPOVER */
  .add-menu {
    position: absolute; right: 10px; top: 44px; z-index: 30;
    width: 164px; padding: 4px; border-radius: 10px;
    background: var(--surface); border: 1px solid var(--border-hi);
    box-shadow: 0 12px 28px rgba(15, 35, 55, 0.14);
    display: none; flex-direction: column; gap: 2px;
  }
  .add-menu.show { display: flex; }
  .add-menu button {
    border: 0; background: transparent; color: var(--ink); text-align: left;
    padding: 7px 9px; border-radius: 7px; font: 600 12px/1.2 inherit;
    display: flex; align-items: center; gap: 7px; cursor: pointer;
  }
  .add-menu button:hover { background: var(--soft); }

  .toolbar {
    display: none; align-items: center; gap: 5px; padding: 2px 10px 8px;
    flex-shrink: 0;
  }
  .toolbar.show { display: flex; }
  .inp {
    width: 100%; height: 30px; border-radius: 9px; border: 1px solid var(--border);
    background: var(--surface); color: var(--ink); padding: 0 10px;
    font: 12px/1 inherit; outline: none; transition: border-color 0.13s;
  }
  .inp:focus { border-color: var(--accent); }

  /* ULTRA-SLIM CURRENT CHAT STRIP (ONLY FOR PENDING OR UNFILED) */
  .cur-bar {
    margin: 2px 10px 6px; padding: 7px 9px; border-radius: 10px;
    background: var(--surface); border: 1px solid var(--border);
    display: flex; flex-direction: column; gap: 6px; flex-shrink: 0;
  }
  .cur-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .cur-lbl { font-size: 11px; font-weight: 600; color: var(--ink-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cur-row { display: flex; align-items: center; gap: 5px; }
  .sel {
    flex: 1; min-width: 0; height: 26px; border-radius: 7px; border: 1px solid var(--border);
    background: var(--input-bg); color: var(--ink); padding: 0 6px; font: 11.5px/1 inherit; outline: none;
  }

  /* AIRY CAPSULE PROJECT TREE + SLIDING ACTIVE PILL */
  .tree {
    position: relative;
    flex: 1; min-height: 0; overflow-y: auto; padding: 2px 8px 10px;
    display: flex; flex-direction: column; gap: 2px;
    scrollbar-width: thin; scrollbar-color: var(--border) transparent;
    -webkit-overflow-scrolling: touch;
  }
  .active-pill {
    position: absolute; left: 8px; right: 8px; top: 0; height: 34px;
    border-radius: var(--sb-pill-r); background: var(--accent-soft);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent) 20%, transparent);
    pointer-events: none; z-index: 0; opacity: 0;
    transition: transform var(--sb-ms) var(--sb-ease), height 0.22s ease, opacity 0.18s ease, background 0.25s ease, border-radius 0.22s ease;
  }
  .active-pill.show { opacity: 1; }
  .proj { position: relative; z-index: 1; border-radius: var(--sb-pill-r); border: 1px solid transparent; transition: border-color 0.15s; }
  .proj.dragover { border-color: var(--accent); background: var(--accent-soft); }
  .proj-hd {
    position: relative;
    display: flex; align-items: center; gap: 7px; padding: 7px 10px;
    border-radius: var(--sb-pill-r); cursor: pointer; transition: background 0.14s var(--sb-ease);
  }
  @media (prefers-reduced-motion: reduce) {
    .sidebar, .active-pill, .brand-emblem, .handle, .proj-dot { transition-duration: 0.01ms !important; animation: none !important; }
  }
  .proj-hd:hover { background: color-mix(in srgb, var(--soft) 80%, transparent); }
  .proj.active > .proj-hd:hover { background: transparent; }
  .chev { width: 12px; height: 12px; color: var(--ink-3); transition: transform 0.2s cubic-bezier(0.22, 1, 0.36, 1); flex-shrink: 0; }
  .chev.open { transform: rotate(90deg); }
  .chev-pad { width: 12px; height: 12px; flex-shrink: 0; }
  .proj-dot {
    width: 8px; height: 8px; border-radius: 999px; flex-shrink: 0; opacity: 0.9;
    transition: transform 0.22s cubic-bezier(0.34, 1.56, 0.64, 1), box-shadow 0.22s ease;
  }
  .proj-hd:hover .proj-dot { transform: translateX(2px) scale(1.22); }
  .proj.active > .proj-hd .proj-dot { transform: scale(1.15); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 18%, transparent); }
  .proj.running > .proj-hd .proj-dot { animation: gmhBreath 1.8s ease-in-out infinite; box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 26%, transparent); }
  .proj-run-tag {
    display: inline-flex; align-items: center; gap: 4px; flex-shrink: 0;
    padding: 2px 7px; border-radius: 999px; border: 1px solid color-mix(in srgb, var(--accent) 34%, transparent);
    background: var(--accent-soft); color: var(--accent);
    font: 700 10.5px/1.2 "JetBrains Mono", "Cascadia Code", ui-monospace, monospace;
    cursor: pointer; transition: transform 0.14s var(--sb-ease), background 0.14s;
  }
  .proj-run-tag:hover { background: var(--accent); color: var(--btn-fg); transform: scale(1.04); }
  .proj-done-tag {
    display: inline-flex; align-items: center; gap: 3px; flex-shrink: 0;
    padding: 2px 6px; border-radius: 999px; border: 1px solid rgba(22, 163, 74, 0.32);
    background: rgba(22, 163, 74, 0.10); color: var(--ok);
    font: 700 10px/1.2 inherit;
  }
  .proj-info { flex: 1; min-width: 0; }
  .proj-name-row { display: flex; align-items: center; gap: 6px; }
  .proj-name { font-weight: 500; font-size: 13px; color: var(--ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; transition: color 0.15s; }
  .proj.active > .proj-hd .proj-name { font-weight: 700; color: var(--ink); }
  .cnt-txt {
    font: 500 11px/1 "Cascadia Code", ui-monospace, monospace;
    color: var(--ink-3); flex-shrink: 0; margin-left: auto;
  }
  .proj-acts {
    display: none; align-items: center; gap: 1px; flex-shrink: 0;
  }
  .proj-hd:hover .proj-acts { display: flex; }
  .proj-hd:hover .cnt-txt { display: none; }
  .mini-btn {
    width: 22px; height: 22px; border: 0; border-radius: 999px; background: transparent;
    color: var(--ink-2); cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
    transition: background 0.12s, color 0.12s, transform 0.14s;
  }
  .mini-btn:hover { background: var(--soft-hi); color: var(--ink); transform: scale(1.08); }
  .mini-btn.add:hover { background: var(--accent); color: var(--btn-fg); }
  .mini-btn.del:hover { background: rgba(225, 29, 72, 0.14); color: var(--err); }

  /* CHATS UNDER PROJECT */
  .chats {
    margin: 2px 0 5px 20px; padding-left: 9px;
    border-left: 1.5px solid color-mix(in srgb, var(--border-hi) 65%, transparent);
    display: flex; flex-direction: column; gap: 1px;
    animation: gmhChatsIn 0.2s ease;
  }
  @keyframes gmhChatsIn { from { opacity: 0; transform: translateY(-3px); } to { opacity: 1; transform: translateY(0); } }
  .chat-row {
    display: flex; align-items: center; gap: 6px; padding: 5px 8px;
    border-radius: 10px; cursor: pointer; color: var(--ink-2); transition: background 0.13s, color 0.13s;
  }
  .chat-row:hover { background: var(--soft); color: var(--ink); }
  .chat-row.cur { background: var(--accent-soft); color: var(--ink); font-weight: 600; }
  .chat-row.is-running { background: color-mix(in srgb, var(--accent-soft) 68%, transparent); color: var(--ink); }
  .chat-title { flex: 1; min-width: 0; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .chat-spin {
    width: 11px; height: 11px; border-radius: 50%; flex-shrink: 0;
    border: 2px solid var(--accent); border-top-color: transparent;
    animation: wfSpin 0.85s linear infinite;
  }
  .chat-done-ico {
    width: 14px; height: 14px; border-radius: 50%; flex-shrink: 0;
    background: rgba(22, 163, 74, 0.14); color: var(--ok);
    font: 800 9.5px/1 inherit; display: inline-grid; place-items: center;
  }
  .chat-run-dot {
    width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0;
    background: var(--accent); animation: gmhBreath 1.6s ease-in-out infinite;
  }
  .chat-inline-inp {
    flex: 1; min-width: 0; height: 22px; padding: 0 6px; border-radius: 6px;
    border: 1.5px solid var(--accent); background: var(--surface); color: var(--ink);
    font: 600 12px/1 inherit; outline: none; box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 16%, transparent);
  }
  .chat-acts { display: none; align-items: center; gap: 1px; flex-shrink: 0; }
  .chat-row:hover .chat-acts { display: flex; }
  .chat-row.editing .chat-acts { display: none !important; }

  /* LIVING 7-THEME AMBIENT SCENIC STRIP (ZERO TEXT CLUTTER) */
  .ambient-strip {
    position: relative; height: 34px; width: 100%; flex-shrink: 0;
    pointer-events: none; overflow: hidden;
    -webkit-mask-image: linear-gradient(90deg, transparent 0%, #000 10%, #000 90%, transparent 100%);
    mask-image: linear-gradient(90deg, transparent 0%, #000 10%, #000 90%, transparent 100%);
  }
  .ambient-strip canvas { display: block; width: 100%; height: 100%; }

  .empty-box {
    text-align: center; padding: 24px 14px; display: flex; flex-direction: column;
    align-items: center; gap: 9px; color: var(--ink-2);
  }

  /* SLIM FOOTER */
  .ft {
    padding: 7px 10px; border-top: 1px solid var(--border);
    background: var(--surface); display: flex; flex-direction: column; gap: 6px; flex-shrink: 0;
  }
  .ws-line {
    font: 10.5px/1.3 "Cascadia Code", ui-monospace, monospace; color: var(--ink-3);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .ft-btns { display: flex; align-items: center; gap: 5px; }

  /* MODAL */
  .modal-bg {
    position: absolute; inset: 0; z-index: 40;
    background: rgba(17, 19, 24, 0.72);
    display: none; align-items: center; justify-content: center; padding: 12px;
  }
  .modal-bg.show { display: flex; }
  .modal {
    width: 100%; max-height: 86%; overflow-y: auto;
    background: var(--surface); border: 1px solid var(--border-hi);
    border-radius: 10px; padding: 12px; display: flex; flex-direction: column; gap: 9px;
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.35);
  }
  .modal-hd { display: flex; align-items: center; justify-content: space-between; font-weight: 800; font-size: 13px; }
  .field-lbl { font-size: 11px; font-weight: 700; color: var(--ink-2); margin-bottom: 3px; }
  .colors { display: flex; gap: 7px; flex-wrap: wrap; }
  .swatch { width: 20px; height: 20px; border-radius: 50%; cursor: pointer; border: 2px solid transparent; }
  .swatch.active { border-color: var(--ink); transform: scale(1.12); }
  .cand-item {
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
    padding: 7px 8px; border-radius: 7px; background: var(--soft); border: 1px solid var(--border);
  }
  .cand-info { min-width: 0; flex: 1; }
  .cand-name { font-weight: 700; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cand-path { font: 10px/1.3 "Cascadia Code", ui-monospace, monospace; color: var(--ink-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  .toast {
    position: absolute; left: 10px; right: 10px; bottom: 68px; z-index: 35;
    padding: 8px 10px; border-radius: 8px;
    background: var(--ink); color: var(--surface);
    font-size: 11.5px; font-weight: 600;
    display: none; align-items: center; justify-content: space-between; gap: 8px;
  }
  .toast.show { display: flex; }

  /* EXPANDABLE FOOTER SETTINGS POPOVER (KEEPS SIDEBAR AIRY!) */
  .ctrl-pop {
    position: absolute; left: 10px; right: 10px; bottom: 52px; z-index: 32;
    padding: 12px; border-radius: 14px; background: var(--surface);
    border: 1px solid var(--border-hi); box-shadow: 0 16px 42px rgba(20, 45, 80, 0.16);
    display: none; flex-direction: column; gap: 10px;
  }
  .ctrl-pop.show { display: flex; }
  .theme-dots { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .tdot-btn {
    padding: 4px 8px; border-radius: 99px; font-size: 11px; font-weight: 600;
    border: 1px solid var(--border); background: var(--soft); color: var(--ink-2); cursor: pointer;
  }
  .tdot-btn.active { background: var(--accent); color: var(--btn-fg); border-color: var(--accent); }
  .ft-mini {
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
    padding: 8px 10px; border-top: 1px solid var(--border); background: transparent; flex-shrink: 0;
  }
  .ft-status {
    display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--ink-2);
    min-width: 0; padding: 4px 7px; border-radius: 7px; cursor: pointer; border: 0; background: transparent;
    transition: background 0.12s;
  }
  .ft-status:hover { background: var(--soft); color: var(--ink); }
  .ft-links { display: flex; align-items: center; gap: 2px; flex-shrink: 0; }
  .pop-row {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    font-size: 11.5px; color: var(--ink-2);
  }

  .mode-bar { display: flex; flex-direction: column; gap: 6px; }
  .mode-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .mode-lbl { font-size: 11px; font-weight: 700; color: var(--ink-3); }
  .mode-seg {
    display: grid; grid-template-columns: repeat(3, 1fr); gap: 3px;
    padding: 3px; border-radius: 9px; background: var(--soft); border: 1px solid var(--border);
  }
  .mode-seg button {
    height: 26px; border: 0; border-radius: 6px; background: transparent;
    color: var(--ink-2); font: 600 11.5px/1 inherit; cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center; gap: 3px;
    transition: all 0.13s;
  }
  .mode-seg button:hover { color: var(--ink); }
  .mode-seg button.active { background: var(--surface); color: var(--accent); box-shadow: 0 1px 4px rgba(0,0,0,0.08); }
  .mode-seg button.active.turbo { background: var(--btn-bg); color: var(--btn-fg); font-weight: 700; }
  .turbo-sub {
    display: none; align-items: center; justify-content: space-between; gap: 6px;
    font-size: 11.5px; color: var(--ink-2); padding: 2px 2px 0;
  }
  .turbo-sub.show { display: flex; }

  /* ANTIGRAVITY-STYLE MULTI-TASK FLOATING PROGRESS & CHOICE DOCK (VIEWPORT CLAMPED!) */
  .wf-dock {
    position: fixed; right: 20px; bottom: 16px; z-index: 2147483645;
    width: 408px; max-width: calc(100vw - 32px);
    max-height: calc(100vh - 32px);
    display: flex; flex-direction: column; justify-content: flex-end; gap: 8px;
    pointer-events: none;
  }
  #wfChoiceHost {
    display: flex; flex-direction: column; min-height: 0; max-height: calc(100vh - 96px);
  }
  #wfProgHost { flex-shrink: 0; }
  .wf-prog-wrap, .wf-choice-card {
    pointer-events: auto;
    font-family: "Inter", "PingFang SC", "Microsoft YaHei UI", "Segoe UI", system-ui, sans-serif;
    color: var(--ink);
  }
  /* Collapsed compact capsule bar (40px, touch-swipe friendly) */
  .wf-capsule {
    display: flex; align-items: center; gap: 9px;
    height: 40px; padding: 0 12px; border-radius: 999px;
    background: var(--surface); border: 1px solid var(--border-hi);
    box-shadow: 0 10px 28px rgba(15, 23, 42, 0.13);
    cursor: pointer; user-select: none; touch-action: pan-y;
    transition: transform var(--sb-ms) var(--sb-ease), box-shadow 0.18s ease, border-color 0.18s ease;
  }
  .wf-capsule:hover { border-color: var(--accent); box-shadow: 0 12px 32px rgba(15, 23, 42, 0.17); transform: translateY(-1px); }
  .wf-cap-title {
    font-size: 12px; font-weight: 700; color: var(--ink);
    min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .wf-cap-cnt {
    font-size: 11px; font-weight: 700; color: var(--accent);
    background: var(--accent-soft); padding: 2px 7px; border-radius: 999px; flex-shrink: 0;
  }
  .wf-cap-meta {
    font: 600 11px/1 "JetBrains Mono", "Cascadia Code", ui-monospace, monospace;
    color: var(--ink-2); flex-shrink: 0; display: inline-flex; align-items: center; gap: 5px;
  }
  .wf-unread-dot {
    width: 7px; height: 7px; border-radius: 50%; background: var(--ok);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--ok) 25%, transparent); flex-shrink: 0;
  }

  /* Shared workflow display */
  .pv {
    --pv-muted:var(--ink-2,var(--ink2)); --pv-border:var(--border,var(--line));
    --pv-active:color-mix(in srgb,var(--accent) 68%,var(--ink));
    --pv-color:var(--pv-active); --pv-error:#bc3a3a;
    font-size:12px; font-weight:500; line-height:1.5; color:var(--ink); min-width:0;
  }
  .pv[data-tone=rest] { --pv-color:var(--pv-muted); }
  .pv[data-tone=bad] { --pv-color:var(--pv-error); }
  .pv[data-tone=wait] { --pv-color:#986009; }
  .pv-meta, .pv-phase, .pv-line, .pv-step, .pv-rail { display:flex;align-items:center; }
  .pv-meta { gap:9px; flex-wrap:wrap; font-variant-numeric:tabular-nums; margin:9px 0; }
  .pv-phase { font-weight:700; color:var(--pv-color); gap:6px; }
  .pv-phase:before { content:""; width:7px; height:7px; border-radius:50%; background:currentColor; box-shadow:0 0 0 3px color-mix(in srgb,currentColor 11%,transparent); margin:0 3px; }
  .pv-count,.pv-clock { color:var(--pv-muted);font-size:11.5px; }
  .pv-clock { margin-left:auto; font-family:ui-monospace,Consolas,monospace; font-weight:600; }
  .pv-rail { gap:4px; margin:0 0 11px; }
  .pv-rail i { flex:1;height:5px;border-radius:3px;background:color-mix(in srgb,var(--pv-muted) 15%,transparent); }
  .pv-rail i[data-state=done] { background:var(--accent); }
  .pv-rail i[data-state=in_progress] { background:repeating-linear-gradient(120deg,var(--accent) 0 3px,var(--accent-soft) 3px 6px); }
  .pv-rail i[data-state=failed] { background:var(--pv-error); }
  .pv-now { background:color-mix(in srgb,var(--pv-color) 8%,transparent);padding:8px 10px;border-radius:9px; margin:6px 0 8px; }
  .pv-line { gap:9px; align-items:baseline; }
  .pv-line b { flex-shrink:0; font-size:11px; color:var(--pv-color); min-width:33px; }
  .pv-line span, .pv-text { overflow-wrap:anywhere; display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; }
  .pv-line span { font-weight:650; }
  .pv-next { margin-top:3px; }
  .pv-next b,.pv-next span,.pv-note,.pv-detail { color:var(--pv-muted);font-weight:500; }
  .pv-note { font-size:11px; margin-top:3px; }
  .pv-steps { position:relative; overflow-y:auto; max-height:min(188px,31vh); overscroll-behavior:contain; scrollbar-width:thin; }
  .pv-step { gap:9px; min-height:30px; padding:4px 4px; border-radius:6px; color:var(--pv-muted); }
  .pv-index { width:17px;height:17px;border-radius:50%;flex:none;display:grid;place-items:center;font:600 11px/1 system-ui;background:var(--soft); }
  .pv-text { flex:1;min-width:0;font-size:12.5px; }
  .pv-state { font-size:11px; flex:none; }
  .pv-step[data-state=done] .pv-index { color:var(--pv-active);background:var(--accent-soft); }
  .pv-step[data-state=in_progress] { font-weight:700; color:var(--ink); }
  .pv-step[data-state=in_progress] .pv-index { background:var(--pv-active);color:white; }
  .pv-step[data-state=in_progress] .pv-state { color:var(--pv-active); }
  .pv-step[data-state=failed] { color:var(--pv-error);font-weight:650; }
  .pv-step[data-state=skipped] .pv-text { text-decoration:line-through; }
  .pv-proof { border-top:1px solid var(--pv-border); padding-top:8px; margin-top:7px; color:var(--pv-muted);font-size:11.5px;overflow-wrap:anywhere; }
  .pv-proof summary { cursor:pointer; }
  .pv-proof[open] summary { margin-bottom:6px; }
  .pv-detail { line-height:1.65; }
  .pv-age:not(:empty) { display:block; font-size:11px; margin-top:4px; color:var(--pv-muted); }
  .pv :focus-visible { outline:2px solid var(--accent);outline-offset:-2px; }
  /* End shared workflow display */
  .wf-prog-card { max-height:calc(100vh - 50px);overflow-y:auto!important;overscroll-behavior:contain; }
  .wf-dock:has(.wf-choice-card) .wf-prog-card { max-height:38vh; }
  .wf-prog-foot,.wf-foot-acts {flex-wrap:wrap;}
  .wf-ring.wait { border:2px solid #ab720d;animation:none; }
  .wf-cap-meta {font-family:inherit;font-size:11.5px;}
  .wf-capsule .wf-cap-cnt {padding:2px 5px;}
  .wf-cap-meta strong {font-variant-numeric:tabular-nums;color:var(--ink);}
  .wf-cap-meta .wf-elapsed-val {font-variant-numeric:tabular-nums;}
  .wf-cap-meta.bad {color:var(--err);}
  .wf-cap-meta.wait {color:#986009;}
  .wf-prog-wrap button.mini-btn {font-size:16px;}
  @media(max-width:430px) { .wf-capsule .wf-cap-cnt,.wf-prog-title-l .wf-proj-tag {display:none;} .wf-capsule {gap:6px;} }
  @media(prefers-reduced-motion:reduce) { .wf-ring {animation:none!important;} }
  .wf-ring {
    width: 11px; height: 11px; border-radius: 50%;
    border: 2px solid var(--accent); border-top-color: transparent;
    animation: wfSpin 0.9s linear infinite; flex-shrink: 0;
  }
  .wf-ring.settled { border: 2px solid var(--ink-3); animation: none; }
  .wf-ring.done { border: 2px solid var(--ok); animation: none; background: var(--ok); }
  .wf-ring.failed { border: 2px solid var(--err); animation: none; background: var(--err); }
  @keyframes wfSpin { to { transform: rotate(360deg); } }

  .wf-prog-card {
    position: relative; overflow: hidden;
    background: var(--surface); border: 1px solid var(--border-hi);
    border-radius: 16px; padding: 11px 13px;
    box-shadow: 0 14px 36px rgba(15, 23, 42, 0.14);
    transition: border-color 0.2s ease;
  }
  /* Horizontal multi-task switcher tabs (compact, zero stacking!) */
  .wf-tabs {
    display: flex; align-items: center; gap: 5px;
    overflow-x: auto; scrollbar-width: none; padding-bottom: 8px; margin-bottom: 8px;
    border-bottom: 1px solid var(--border);
  }
  .wf-tabs::-webkit-scrollbar { display: none; }
  .wf-tab {
    display: inline-flex; align-items: center; gap: 5px; flex-shrink: 0; max-width: 175px;
    height: 27px; padding: 0 8px; border-radius: var(--sb-pill-r);
    border: 1px solid var(--border); background: var(--soft); color: var(--ink-2);
    font: 600 11.5px/1 inherit; cursor: pointer;
    transition: background var(--sb-ms) var(--sb-ease), border-color var(--sb-ms) var(--sb-ease), color 0.14s, transform 0.14s var(--sb-ease);
  }
  .wf-tab:hover { background: var(--soft-hi); color: var(--ink); }
  .wf-tab.active {
    background: var(--accent-soft); border-color: var(--accent); color: var(--ink); font-weight: 700;
  }
  .wf-tab-t { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .wf-tab-r { font: 600 10px/1 "JetBrains Mono", ui-monospace, monospace; opacity: 0.72; flex-shrink: 0; }
  .wf-tab-x {
    width: 15px; height: 15px; border: 0; border-radius: 50%; padding: 0; margin-left: 1px;
    background: transparent; color: var(--ink-3); cursor: pointer; font-size: 12px; line-height: 1;
    display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
  }
  .wf-tab-x:hover { background: rgba(220, 38, 38, 0.14); color: var(--err); }

  .wf-prog-title-row {
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
    margin-bottom: 7px;
  }
  .wf-prog-title-l { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1; }
  .wf-prog-title { font-size: 13px; font-weight: 700; color: var(--ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .wf-proj-tag {
    font-size: 10px; font-weight: 700; color: var(--ink-2);
    background: var(--soft); border: 1px solid var(--border);
    padding: 1px 6px; border-radius: 999px; flex-shrink: 0; max-width: 110px;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .wf-prog-foot {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    margin-top: 9px; padding-top: 7px; border-top: 1px solid var(--border);
    font-size: 11px; color: var(--ink-3);
  }
  .wf-foot-acts { display: flex; align-items: center; gap: 6px; }
  .wf-link-btn {
    border: 0; background: transparent; color: var(--ink-2); font: 600 11px/1 inherit;
    padding: 3px 6px; border-radius: 6px; cursor: pointer; transition: background 0.12s, color 0.12s;
  }
  .wf-link-btn:hover { background: var(--soft); color: var(--accent); }

  /* INTERACTIVE CHOICE CARD (STICKY HEADER & FOOTER + SCROLLABLE BODY, NEVER CLIPS OFF-SCREEN!) */
  .wf-choice-card {
    position: relative; overflow: hidden;
    background: var(--surface); border: 1.5px solid var(--accent);
    border-radius: 16px; padding: 12px 14px;
    box-shadow: 0 16px 40px rgba(15, 23, 42, 0.22);
    display: flex; flex-direction: column; gap: 10px;
    max-height: calc(100vh - 96px);
    animation: wfSlideIn 0.2s ease;
  }
  @keyframes wfSlideIn { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
  .wf-choice-hd {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    flex-shrink: 0; padding-bottom: 8px; border-bottom: 1px solid var(--border);
  }
  .wf-choice-title {
    font-size: 13px; font-weight: 800; color: var(--ink);
    display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1;
  }
  .wf-choice-title > span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .wf-choice-badge {
    font-size: 10.5px; font-weight: 700; padding: 2px 6px; border-radius: 6px;
    background: var(--accent-soft); color: var(--accent); flex-shrink: 0;
  }
  .wf-choice-tabs {
    display: flex; align-items: center; gap: 5px; flex-shrink: 0;
    overflow-x: auto; scrollbar-width: none;
  }
  .wf-choice-body {
    flex: 1 1 auto; min-height: 0; overflow-y: auto;
    display: flex; flex-direction: column; gap: 10px;
    padding-right: 4px;
    scrollbar-width: thin; scrollbar-color: var(--border-hi) transparent;
  }
  .wf-q-block { display: flex; flex-direction: column; gap: 6px; }
  .wf-q-text { font-size: 12.5px; font-weight: 700; color: var(--ink); line-height: 1.45; }
  .wf-opt-list { display: flex; flex-direction: column; gap: 5px; }
  .wf-opt {
    width: 100%; text-align: left; padding: 7px 10px; border-radius: 9px;
    border: 1px solid var(--border-hi); background: var(--soft); color: var(--ink);
    font: 500 12px/1.38 inherit; cursor: pointer;
    display: flex; align-items: center; gap: 8px; transition: all 0.12s;
  }
  .wf-opt:hover { border-color: var(--accent); background: var(--soft-hi); }
  .wf-opt.selected { border-color: var(--accent); background: var(--accent-soft); color: var(--ink); font-weight: 700; }
  .wf-opt-num {
    width: 20px; height: 20px; border-radius: 5px; flex-shrink: 0;
    background: var(--surface); border: 1px solid var(--border-hi);
    font: 700 11px/1 "JetBrains Mono", ui-monospace, monospace; color: var(--ink-2);
    display: grid; place-items: center;
  }
  .wf-opt.selected .wf-opt-num { background: var(--btn-bg); color: var(--btn-fg); border-color: transparent; }
  .wf-choice-foot {
    display: flex; align-items: center; justify-content: flex-end; gap: 7px;
    flex-shrink: 0; padding-top: 8px; border-top: 1px solid var(--border);
  }

  @media (pointer: coarse) {
    .btn { height: 34px; padding: 0 10px; font-size: 12px; }
    .btn.icon, .ghost-btn { width: 34px; height: 34px; }
    .mini-btn { width: 28px; height: 28px; }
    .proj-acts, .chat-acts { display: flex; }
    .cnt-txt { display: none; }
    .proj-hd { padding: 9px 8px; }
    .chat-row { padding: 8px 7px; }
    .handle { width: 38px; padding: 10px 5px; }
  }
</style>

<div class="root" id="root" data-theme="windchime">
  <div class="handle hidden" id="handle" title="展开项目栏 (Alt+Shift+P / Alt+P)">
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M12 1C12 7.5 16.5 12 23 12C16.5 12 12 16.5 12 23C12 16.5 7.5 12 1 12C7.5 12 12 7.5 12 1Z" fill="var(--accent)"/></svg>
    <span class="handle-dot" id="handleDot"></span>
    <span class="handle-lbl">项目</span>
  </div>

  <aside class="sidebar" id="sidebar">
    <div class="hd">
      <div class="brand">
        <span class="brand-emblem" id="brandEmblem" title="切换界面主题">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M12 1C12 7.5 16.5 12 23 12C16.5 12 12 16.5 12 23C12 16.5 7.5 12 1 12C7.5 12 12 7.5 12 1Z" fill="var(--accent)"/></svg>
        </span>
        <span class="brand-t">项目</span>
        <span class="online-dot" id="onlineDot" title="本机服务状态"></span>
      </div>
      <div class="hd-acts">
        <button class="ghost-btn" id="btnSearchToggle" title="筛选项目或对话">
          <svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7.5"/><line x1="20" y1="20" x2="16.4" y2="16.4"/></svg>
        </button>
        <button class="ghost-btn" id="btnAddMenu" title="新建 / 发现项目 / 导入历史对话">
          <svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
        </button>
        <button class="ghost-btn" id="btnCollapse" title="收起 (Alt+P)">
          <svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="3"/><line x1="9" y1="3" x2="9" y2="21"/></svg>
        </button>
      </div>

      <div class="add-menu" id="addMenu">
        <button id="btnNewProj"><svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><line x1="12" y1="11" x2="12" y2="17"/><line x1="9" y1="14" x2="15" y2="14"/></svg>新建项目</button>
        <button id="btnDiscover"><svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>发现本机项目</button>
        <button id="btnScan"><svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>导入历史对话</button>
        <button id="btnSyncTitles"><svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>同步原生标题</button>
      </div>
    </div>

    <div class="toolbar" id="searchBar">
      <input class="inp" id="searchInp" placeholder="筛选项目或对话…" />
    </div>

    <div style="display:flex;gap:6px;padding:5px 10px;align-items:center">
      <button id="gmhPair" class="btn primary" title="在任务输入框选择 antigravity-local-agent 和 Gemini Local Master Hub，不发送">双 @</button>
      <select class="sel" id="gmhBind" style="min-width:0;flex:1" title="仅将选中的进度卡关联到当前对话"></select>
    </div>
    <button id="gmhLink" class="btn" style="margin:0 10px 6px" title="允许本机工作台在此对话发送消息并读取对应回复，切换对话会断开">连接工作台</button>
    <button id="gmhPickup" class="btn primary" style="display:none;margin:0 10px 6px" title="加载工作台暂存的任务，只填入当前空白输入框，不发送">填入工作台任务</button>
    <div class="cur-bar" id="curBar" style="display:none"></div>
    <div class="tree" id="tree"></div>

    <!-- LIVING 7-THEME AMBIENT SCENIC STRIP -->
    <div class="ambient-strip" aria-hidden="true">
      <canvas id="sbAmbient"></canvas>
    </div>

    <!-- COLLAPSIBLE SETTINGS POPOVER (MODE / LOCK / 7 THEMES / DOCK) -->
    <div class="ctrl-pop" id="ctrlPop">
      <div class="mode-bar">
        <div class="mode-top">
          <span class="mode-lbl">执行节奏</span>
          <span id="modeDesc" style="font-size:11px;color:var(--ink-3)">平衡自主</span>
        </div>
        <div class="mode-seg" id="modeSeg">
          <button data-mode="turbo">极速</button>
          <button data-mode="balanced" class="active">平衡</button>
          <button data-mode="confirm">确认</button>
        </div>
        <div class="turbo-sub" id="turboSub">
          <span title="仅限已关联任务的 Hub 内置工具，含文件和命令。关闭后不会撤销已记住的授权。">Hub 始终允许</span>
          <button class="btn" id="btnAutoApprove" style="height:22px;padding:0 8px;font-size:11px">关闭</button>
        </div>
      </div>
      <div class="pop-row">
        <span>目录写入锁定</span>
        <button class="btn" id="btnPopLock" style="height:22px;padding:0 8px;font-size:11px">已锁定</button>
      </div>
      <div class="pop-row">
        <span>侧栏停靠方式</span>
        <button class="btn" id="btnDock" style="height:22px;padding:0 8px;font-size:11px">推挤页面</button>
      </div>
      <div>
        <div class="mode-lbl" style="margin-bottom:6px">界面主题</div>
        <div class="theme-dots" id="extThemeDots">
          <button class="tdot-btn" data-t="windchime">风铃</button>
          <button class="tdot-btn" data-t="ukiyo">晴川</button>
          <button class="tdot-btn" data-t="mincho">谐波</button>
          <button class="tdot-btn" data-t="stained">花窗</button>
          <button class="tdot-btn" data-t="manga">漫画</button>
          <button class="tdot-btn" data-t="ramune">汽水</button>
          <button class="tdot-btn" data-t="station">车站</button>
        </div>
      </div>
      <div class="ws-line" id="wsLine">工作区：连接中...</div>
      <div class="ft-btns">
        <button class="btn primary" id="btnOpenLivePop" style="flex:1">后台画面</button>
        <a class="btn" href="http://127.0.0.1:28791/workbench" target="_blank" rel="noopener">工作台 ↗</a>
        <a class="btn" href="http://127.0.0.1:28791" target="_blank" rel="noopener">控制台 ↗</a>
      </div>
    </div>

    <!-- WHISPER-SLIM 1-LINE FOOTER -->
    <div class="ft-mini">
      <button class="ft-status" id="btnCtrlPop" title="执行模式、写入锁与主题">
        <span class="online-dot on" id="ftDot"></span>
        <span id="ftSummary" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">极速</span>
      </button>
      <div class="ft-links">
        <button class="ghost-btn" id="btnOpenLive" title="打开后台画面" style="width:auto;padding:0 7px;gap:4px;font:600 11.5px/1 inherit">
          <svg class="ico" style="width:13px;height:13px" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>
          <span>画面</span>
        </button>
        <button class="ghost-btn" id="btnCtrlGear" title="设置与主题">
          <svg class="ico" style="width:14px;height:14px" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
        </button>
      </div>
    </div>

    <div class="toast" id="toastBox">
      <span id="toastTxt"></span>
      <button class="mini-btn" id="toastAct" style="display:none;width:auto;padding:0 6px;background:var(--accent);color:var(--btn-fg);font-size:11px"></button>
    </div>

    <div class="modal-bg" id="modalBg">
      <div class="modal" id="modalBox"></div>
    </div>
  </aside>

  <!-- ANTIGRAVITY-STYLE LIVE PROGRESS & INTERACTIVE CHOICE DOCK -->
  <div class="wf-dock" id="wfDock">
    <div id="wfChoiceHost"></div>
    <div id="wfProgHost"></div>
  </div>
</div>
`;

  const $ = (id) => shadow.getElementById(id);
  const rootEl = $("root");
  const sidebarEl = $("sidebar");
  const handleEl = $("handle");
  const treeEl = $("tree");
  const curBarEl = $("curBar");
  const modalBg = $("modalBg");
  const modalBox = $("modalBox");

  function showToast(msg, actionLabel, actionFn, duration = 3600) {
    $("toastTxt").textContent = msg;
    const actBtn = $("toastAct");
    if (actionLabel && actionFn) {
      actBtn.style.display = "inline-flex";
      actBtn.textContent = actionLabel;
      actBtn.onclick = () => {
        actionFn();
        $("toastBox").classList.remove("show");
      };
    } else {
      actBtn.style.display = "none";
      actBtn.onclick = null;
    }
    $("toastBox").classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => $("toastBox").classList.remove("show"), duration);
  }

  function applyLayout() {
    sidebarEl.classList.toggle("closed", !prefs.open);
    handleEl.classList.toggle("hidden", prefs.open);
    handleEl.style.top = Math.min(82, Math.max(16, prefs.handleTop || 42)) + "%";
    const dockBtn = $("btnDock");
    if (dockBtn) {
      dockBtn.classList.toggle("active", !!prefs.dockPush);
      dockBtn.textContent = prefs.dockPush ? "推挤页面" : "悬浮覆盖";
    }
    document.documentElement.classList.toggle("gmh-proj-docked", !!(prefs.open && prefs.dockPush));
    storageSet({ [PREFS_KEY]: prefs });
  }

  const THEME_LIST = [
    { id: "windchime", name: "仲夏风铃" },
    { id: "ukiyo",     name: "浮世晴川" },
    { id: "mincho",    name: "白昼谐波" },
    { id: "stained",   name: "翡翠花窗" },
    { id: "manga",     name: "晴蓝漫画" },
    { id: "ramune",    name: "弹珠汽水" },
    { id: "station",   name: "碧海车站" }
  ];
  let lastAppliedTheme = "";
  let prevPillY = null;
  let prevPillH = null;

  function renderThemeEmblem(t) {
    const el = $("brandEmblem");
    if (!el) return;
    if (t === "windchime") {
      el.innerHTML = `<svg class="emblem-sway" width="18" height="18" viewBox="0 0 24 24" fill="none"><line x1="12" y1="2" x2="12" y2="5.5" stroke="var(--accent)" stroke-width="1.6" stroke-linecap="round"/><path d="M6.5 13.5a5.5 5.5 0 0 1 11 0H6.5z" fill="var(--surface)" stroke="var(--accent)" stroke-width="1.5"/><path d="M12 7.4C12 9.4 13.3 10.7 15.2 10.7C13.3 10.7 12 12 12 13.9C12 12 10.7 10.7 8.8 10.7C10.7 10.7 12 9.4 12 7.4Z" fill="var(--accent)"/><line x1="12" y1="13.5" x2="12" y2="20.5" stroke="#E0644A" stroke-width="1.5" stroke-linecap="round"/></svg>`;
    } else if (t === "ukiyo") {
      el.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none"><circle class="emblem-spin-slow" cx="12" cy="12" r="9.2" stroke="var(--accent)" stroke-width="1.2" stroke-dasharray="3 3" opacity="0.55"/><path d="M12 4.5C12 8.7 15.3 12 19.5 12C15.3 12 12 15.3 12 19.5C12 15.3 8.7 12 4.5 12C8.7 12 12 8.7 12 4.5Z" fill="var(--accent)"/><circle cx="12" cy="12" r="1.7" fill="#D4AF37"/></svg>`;
    } else if (t === "mincho") {
      el.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none"><line x1="3" y1="12" x2="21" y2="12" stroke="#D9381E" stroke-width="1.1" opacity="0.65"/><line x1="12" y1="3" x2="12" y2="21" stroke="var(--accent)" stroke-width="1.1" opacity="0.5"/><path d="M12 5C12 8.9 15.1 12 19 12C15.1 12 12 15.1 12 19C12 15.1 8.9 12 5 12C8.9 12 12 8.9 12 5Z" fill="var(--accent)"/></svg>`;
    } else if (t === "stained") {
      el.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none"><polygon points="12,2.5 21.5,12 12,21.5 2.5,12" stroke="#D49A3A" stroke-width="1.4" fill="var(--surface)"/><path d="M12 5.2C12 9 15 12 18.8 12C15 12 12 15 12 18.8C12 15 9 12 5.2 12C9 12 12 9 12 5.2Z" fill="var(--accent)"/></svg>`;
    } else if (t === "manga") {
      el.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none"><rect x="4" y="4" width="16" height="16" rx="4" transform="rotate(-8 12 12)" fill="#FFE600" opacity="0.65"/><path d="M12 3.2C12 8.2 15.8 12 20.8 12C15.8 12 12 15.8 12 20.8C12 15.8 8.2 12 3.2 12C8.2 12 12 8.2 12 3.2Z" fill="var(--accent)"/></svg>`;
    } else if (t === "ramune") {
      el.innerHTML = `<svg class="emblem-bob" width="18" height="18" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9.2" fill="var(--surface)" stroke="#38BDF8" stroke-width="1.5"/><path d="M12 5.2C12 9 15 12 18.8 12C15 12 12 15 12 18.8C12 15 9 12 5.2 12C9 12 12 9 12 5.2Z" fill="var(--accent)"/><circle cx="8.6" cy="8.2" r="1.4" fill="#FFFFFF" opacity="0.9"/></svg>`;
    } else {
      el.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="8.6" stroke="var(--accent)" stroke-width="1.4" opacity="0.45"/><line x1="2.5" y1="12" x2="21.5" y2="12" stroke="var(--accent)" stroke-width="1.2" opacity="0.55"/><path d="M12 5.5C12 9.1 14.9 12 18.5 12C14.9 12 12 14.9 12 18.5C12 14.9 9.1 12 5.5 12C9.1 12 12 9.1 12 5.5Z" fill="var(--accent)"/></svg>`;
    }
  }

  function pulseEmblem() {
    const el = $("brandEmblem");
    if (!el) return;
    el.classList.remove("pulse");
    void el.offsetWidth;
    el.classList.add("pulse");
  }

  function applyTheme() {
    const valid = THEME_LIST.map((x) => x.id);
    const t = valid.includes(state.uiTheme) ? state.uiTheme : "windchime";
    rootEl.setAttribute("data-theme", t);
    shadow.querySelectorAll("#extThemeDots button").forEach((b) => {
      b.classList.toggle("active", b.dataset.t === t);
    });
    if (t !== lastAppliedTheme) {
      lastAppliedTheme = t;
      renderThemeEmblem(t);
      pulseEmblem();
    }
  }

  function positionActivePill(animate) {
    const pill = $("activePill");
    if (!pill) return;
    const actHd = treeEl.querySelector(".proj.active > .proj-hd");
    if (!actHd) {
      pill.classList.remove("show");
      return;
    }
    const y = actHd.offsetTop + (actHd.offsetParent === treeEl ? 0 : (actHd.parentElement?.offsetTop || 0));
    const h = actHd.offsetHeight || 34;
    if (!animate || prevPillY === null) {
      const oldTr = pill.style.transition;
      pill.style.transition = "none";
      pill.style.transform = `translateY(${y}px)`;
      pill.style.height = `${h}px`;
      pill.classList.add("show");
      void pill.offsetHeight;
      pill.style.transition = oldTr;
    } else {
      pill.style.transition = "none";
      pill.style.transform = `translateY(${prevPillY}px)`;
      pill.style.height = `${prevPillH || h}px`;
      pill.classList.add("show");
      void pill.offsetHeight;
      pill.style.transition = "";
      pill.style.transform = `translateY(${y}px)`;
      pill.style.height = `${h}px`;
    }
    prevPillY = y;
    prevPillH = h;
  }

  // Living 60fps 7-Theme Ambient Scenic Strip (auto-pauses when collapsed or hidden)
  function startAmbientStrip() {
    const cv = $("sbAmbient");
    if (!cv) return;
    const ctx = cv.getContext("2d");
    let W = SIDEBAR_W, H = 34;
    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      W = cv.clientWidth || SIDEBAR_W;
      H = cv.clientHeight || 34;
      cv.width = Math.round(W * dpr);
      cv.height = Math.round(H * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();

    const motes = Array.from({ length: 14 }, (_, i) => ({
      x: (i / 14) * 240,
      y: 6 + (i * 19) % 24,
      r: 1.4 + (i % 4) * 0.9,
      vx: 0.16 + (i % 3) * 0.1,
      vy: -0.18 - (i % 3) * 0.11,
      p: i * 1.17
    }));

    let t = 0;
    const drawStar = (x, y, r, col, alpha) => {
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.moveTo(x, y - r);
      ctx.quadraticCurveTo(x, y, x + r, y);
      ctx.quadraticCurveTo(x, y, x, y + r);
      ctx.quadraticCurveTo(x, y, x - r, y);
      ctx.quadraticCurveTo(x, y, x, y - r);
      ctx.fill();
      ctx.restore();
    };

    const tick = () => {
      requestAnimationFrame(tick);
      if (!prefs.open || document.hidden) return;
      if (cv.clientWidth && Math.abs(cv.clientWidth - W) > 4) resize();
      t += 0.022;
      ctx.clearRect(0, 0, W, H);
      const th = state.uiTheme || "windchime";

      if (th === "windchime") {
        // Gentle summer breeze ribbons + warm komorebi motes
        ctx.strokeStyle = "rgba(34, 160, 144, 0.22)";
        ctx.lineWidth = 1.1;
        for (let k = 0; k < 2; k++) {
          ctx.beginPath();
          for (let x = 0; x <= W; x += 6) {
            const y = 14 + k * 9 + Math.sin(x * 0.032 - t * 1.1 + k * 2.1) * 3.5;
            if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
          }
          ctx.stroke();
        }
        for (const m of motes) {
          m.x = (m.x + m.vx) % (W + 16);
          const y = 16 + Math.sin(t + m.p) * 9;
          ctx.fillStyle = m.p % 2 < 1 ? "rgba(34,160,144,0.28)" : "rgba(234,162,74,0.34)";
          ctx.beginPath();
          ctx.arc(m.x - 8, y, m.r * 0.85, 0, Math.PI * 2);
          ctx.fill();
        }
      } else if (th === "ukiyo") {
        // Prussian-blue & mineral-teal wave crests + drifting sakura petals
        const cols = ["rgba(27,77,126,0.24)", "rgba(42,139,139,0.22)"];
        cols.forEach((col, k) => {
          ctx.strokeStyle = col;
          ctx.lineWidth = 1.3;
          ctx.beginPath();
          for (let x = 0; x <= W; x += 5) {
            const y = 21 + k * 5 + Math.sin(x * 0.045 - t * (1 + k * 0.35) + k) * 3.8;
            if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
          }
          ctx.stroke();
        });
        for (let i = 0; i < 6; i++) {
          const m = motes[i];
          m.x = (m.x + 0.28) % (W + 16);
          const py = 10 + Math.sin(t * 0.9 + m.p) * 6;
          ctx.save();
          ctx.translate(m.x - 8, py);
          ctx.rotate(t * 0.7 + m.p);
          ctx.fillStyle = "rgba(232, 134, 154, 0.55)";
          ctx.beginPath();
          ctx.ellipse(0, 0, 3.2, 1.7, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
      } else if (th === "mincho") {
        // Daytime dual-harmonic cobalt & vermilion oscilloscope waves
        ctx.strokeStyle = "rgba(29, 91, 214, 0.12)";
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(0, H * 0.52); ctx.lineTo(W, H * 0.52); ctx.stroke();
        const waves = [
          { col: "rgba(29, 91, 214, 0.42)", amp: 7.5, freq: 0.042, spd: 1.4, ph: 0 },
          { col: "rgba(217, 56, 30, 0.36)", amp: 4.8, freq: 0.072, spd: -1.1, ph: 1.5 }
        ];
        for (const w of waves) {
          ctx.strokeStyle = w.col;
          ctx.lineWidth = 1.25;
          ctx.beginPath();
          for (let x = 0; x <= W; x += 4) {
            const env = Math.sin((x / W) * Math.PI);
            const y = H * 0.52 + Math.sin(x * w.freq + t * w.spd + w.ph) * w.amp * env;
            if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
          }
          ctx.stroke();
        }
      } else if (th === "stained") {
        // Warm diagonal golden prism gleam + drifting translucent feathers
        const bx = ((t * 24) % (W + 90)) - 45;
        const grad = ctx.createLinearGradient(bx - 24, 0, bx + 24, H);
        grad.addColorStop(0, "rgba(212,154,58,0)");
        grad.addColorStop(0.5, "rgba(212,154,58,0.16)");
        grad.addColorStop(1, "rgba(42,157,143,0)");
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, W, H);
        for (let i = 0; i < 6; i++) {
          const m = motes[i];
          m.x = (m.x + 0.22) % (W + 18);
          const fy = 16 + Math.sin(t * 0.8 + m.p) * 8;
          ctx.save();
          ctx.translate(m.x - 9, fy);
          ctx.rotate(Math.sin(t + m.p) * 0.5);
          ctx.fillStyle = i % 2 === 0 ? "rgba(42,157,143,0.34)" : "rgba(212,154,58,0.42)";
          ctx.beginPath();
          ctx.ellipse(0, 0, 4.2, 1.3, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
      } else if (th === "manga") {
        // Crisp cobalt halftone pulse + twinkling comic stars
        for (let x = 10; x < W - 6; x += 12) {
          const wave = (Math.sin(x * 0.055 - t * 1.6) + 1) * 0.5;
          ctx.fillStyle = "rgba(30, 107, 255, 0.20)";
          ctx.beginPath();
          ctx.arc(x, 22 - wave * 5, 1.1 + wave * 1.3, 0, Math.PI * 2);
          ctx.fill();
        }
        drawStar(((t * 32) % (W - 20)) + 10, 11 + Math.sin(t * 2) * 3, 5.2, "#1E6BFF", 0.55);
        drawStar(((t * 22 + 95) % (W - 20)) + 10, 15 + Math.cos(t * 1.7) * 3, 4.2, "#EAB308", 0.72);
      } else if (th === "ramune") {
        // Rising translucent soda bubbles + lemon micro-stars
        for (const m of motes) {
          m.y += m.vy;
          if (m.y < -4) { m.y = H + 4; m.x = (m.x + 47) % W; }
          const bx = m.x + Math.sin(t * 1.4 + m.p) * 3;
          ctx.strokeStyle = "rgba(26, 102, 229, 0.28)";
          ctx.fillStyle = "rgba(186, 230, 253, 0.35)";
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.arc(bx, m.y, m.r + 0.6, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
        drawStar(W * 0.28, 12 + Math.sin(t * 2) * 2.5, 4.2, "#F59E0B", 0.55 + Math.sin(t * 3) * 0.25);
        drawStar(W * 0.74, 18 + Math.cos(t * 1.8) * 2.5, 3.6, "#38BDF8", 0.6);
      } else {
        // Coastal station rail line + gliding Gemini star beacon + shimmering ocean glints
        ctx.strokeStyle = "rgba(22, 119, 217, 0.22)";
        ctx.lineWidth = 1.2;
        ctx.beginPath(); ctx.moveTo(8, 13); ctx.lineTo(W - 8, 13); ctx.stroke();
        for (let i = 0; i < 5; i++) {
          const sx = 18 + (i / 4) * (W - 36);
          ctx.fillStyle = "rgba(22, 119, 217, 0.35)";
          ctx.beginPath(); ctx.arc(sx, 13, 2, 0, Math.PI * 2); ctx.fill();
        }
        const bx = 18 + ((Math.sin(t * 0.55) + 1) * 0.5) * (W - 36);
        drawStar(bx, 13, 5.8, "#1677D9", 0.85);
        for (let i = 0; i < 10; i++) {
          const gx = ((i * 29 + t * 14) % (W - 16)) + 8;
          const gy = 23 + (i % 3) * 3.5;
          const a = 0.14 + 0.28 * Math.max(0, Math.sin(t * 2.4 + i * 1.3));
          ctx.fillStyle = `rgba(22, 119, 217, ${a.toFixed(2)})`;
          ctx.fillRect(gx, gy, 7 + (i % 3) * 3, 1.4);
        }
      }
    };
    requestAnimationFrame(tick);
  }

  function syncHubStateFromResp(resp) {
    if (resp && resp.ok && resp.data) {
      state.hubOnline = true;
      state.activeProjectId = resp.data.activeProjectId || "";
      state.defaultWorkspaceDir = resp.data.defaultWorkspaceDir || "";
      if (typeof resp.data.workspaceLock === "boolean") {
        state.workspaceLock = resp.data.workspaceLock;
      }
      if (resp.data.executionMode) {
        state.executionMode = resp.data.executionMode;
      }
      if (typeof resp.data.autoApproveWeb === "boolean") {
        state.autoApproveWeb = resp.data.autoApproveWeb;
      }
      if (resp.data.uiTheme) {
        state.uiTheme = resp.data.uiTheme;
        applyTheme();
      }
      state.projects = Array.isArray(resp.data.projects) ? resp.data.projects : [];
      storageSet({ [CACHE_KEY]: state });
      renderAll();
      return true;
    }
    return false;
  }

  function renderModeBar() {
    const mode = state.executionMode || "balanced";
    const descMap = {
      turbo: "极速执行 · Hub 授权",
      balanced: "平衡自主 · 关键点询问",
      confirm: "谨慎确认 · 改前先问"
    };
    const shortMap = { turbo: "极速", balanced: "平衡", confirm: "确认" };
    const descEl = $("modeDesc");
    if (descEl) descEl.textContent = descMap[mode] || descMap.balanced;
    const sumEl = $("ftSummary");
    if (sumEl) sumEl.textContent = shortMap[mode] || "平衡";
    const lockBtn = $("btnPopLock");
    if (lockBtn) {
      const locked = state.workspaceLock !== false;
      lockBtn.textContent = locked ? "已锁定" : "跨区开放";
      lockBtn.classList.toggle("active", locked);
    }
    const ftDot = $("ftDot");
    if (ftDot) ftDot.classList.toggle("on", !!state.hubOnline);
    shadow.querySelectorAll("#modeSeg button").forEach((b) => {
      const m = b.dataset.mode;
      b.classList.toggle("active", m === mode);
      b.classList.toggle("turbo", m === "turbo" && m === mode);
    });
    const ts = $("turboSub");
    if (ts) ts.classList.toggle("show", mode === "turbo");
    const ab = $("btnAutoApprove");
    if (ab) {
      ab.textContent = state.autoApproveWeb ? "已开启" : "关闭";
      ab.classList.toggle("active", !!state.autoApproveWeb);
    }
  }

  async function setExecutionMode(mode) {
    appliedWorkflowPoll = ++workflowPollId;
    const r = await hubFetch("/api/policy", "POST", { executionMode: mode });
    if (r && r.ok) {
      state.executionMode = mode;
      state.autoApproveWeb = r.data?.autoApproveWeb === true;
      renderModeBar();
      const labels = {
        turbo: "已切换至极速 · 当前 Hub 内置工具默认始终允许",
        balanced: "已切换至平衡执行模式",
        confirm: "已切换至步步确认模式"
      };
      showToast(labels[mode] || "执行模式已更新");
    }
  }

  async function toggleAutoApproveWeb() {
    const next = !state.autoApproveWeb;
    appliedWorkflowPoll = ++workflowPollId;
    const r = await hubFetch("/api/policy", "POST", { autoApproveWeb: next });
    if (r && r.ok) {
      state.autoApproveWeb = next;
      renderModeBar();
      showToast(next ? "极速已开启 Hub 始终允许" : "已停止自动点击，已保存的授权需在 Gemini 中管理");
    }
  }

  // One explicit opt-in per live plan. Never derive a message from tool output.
  let continuation=null, workflowWorkspace="";
  const spentContinuations=new Set();
  function canContinuePlan(t) {
    return t && t.active && t.status==="running" && !t.auto && !t.nativeLive &&
      t.steps?.some(s=>s.status==="pending" || s.status==="in_progress") &&
      !t.steps.some(s=>s.status==="failed") && !t.deliveryError;
  }

  function continuationButton(t) {
    if (!canContinuePlan(t)) return "";
    return '<div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:7px;font-size:11px"><span id="gmhResumeNote">自动续做 · 仅本任务</span><button class="wf-link-btn" id="gmhResumeOnce" title="网页结束回复但任务未完成时，最多自动发一条继续消息。会使用额度，可能继续改文件。切换页面或手动停止会取消。">开启一次</button></div>';
  }
  function paintContinuation(t) {
    const button=$("gmhResumeOnce"), note=$("gmhResumeNote");
    if (!button || !note || !t || selectedTaskId!==getTaskId(t)) return;
    const key=taskScopeKey(t), used=spentContinuations.has(key);
    const armed=continuation?.key===key;
    button.disabled=used;
    button.textContent=used?"已用 1/1":armed?"取消续做":"开启一次";
    note.textContent=used?"本任务不再自动发送":!armed?"自动续做 · 仅本任务":
      continuation.at?"续做倒计时 "+Math.max(0,Math.ceil((continuation.at-Date.now())/1000))+" 秒":"已开启 · 最多发一次";
    button.onclick=()=>toggleContinuation(t);
  }
  function cancelContinuation(msg) {
    const plan=continuation;
    continuation=null;
    if (!plan) return;
    paintContinuation(plan.task);
    if (msg) showToast(msg);
  }
  function lastUserQuery() {
    const nodes=document.querySelectorAll("user-query,[data-test-id=user-query]");
    return nodes[nodes.length-1];
  }
  function replyAfter(user) {
    const replies=document.querySelectorAll("model-response,[data-test-id=model-response]");
    const reply=replies[replies.length-1];
    return reply && user && (user.compareDocumentPosition(reply)&Node.DOCUMENT_POSITION_FOLLOWING) &&
      isDomElemReady(reply) && normTxt(reply) ? reply : null;
  }
  function replyBusy() {
    return isCurrentPageGenerating() || !!nativeChatState[currentChat.chatId]?.running;
  }
  function resumeEditor(expected="") {
    const ed=pairEditor();
    if (!ed || pairText(ed).trim()!==expected || ed.querySelector('[contenteditable=false],img,[data-mention]')) return null;
    const box=ed.closest('input-area-v2,input-area,fieldset,form,[data-test-id="input-area"]');
    if (!box || box.querySelector('[data-test-id*="attachment-preview"],[class*="file-preview"],[class*="upload-chip"]') ||
        [...box.querySelectorAll('input[type=file]')].some(f=>f.files?.length)) return null;
    return ed;
  }
  function waitingForUser(reply) {
    if (wfState.pendingChoices?.length) return true;
    if ([...document.querySelectorAll('[role=dialog],[aria-modal=true]')].some(isDomElemReady)) return true;
    const permissions='tool-permission-card button,[data-test-id*="permission"] button,[data-test-id*="consent"] button';
    if ([...document.querySelectorAll(permissions)].some(b=>isDomElemReady(b) && isElemEnabled(b) &&
      /^(允许一次|始终允许|不允许|确认|Allow once|Always allow|Confirm)$/i.test(normTxt(b)))) return true;
    if (!reply) return false;
    const end=normTxt(reply).slice(-500);
    return /已停止|手动停止|取消了|暂停|已取消|需要你|请你|请确认|请提供|请先|是否继续|等待.{0,8}(确认|授权|输入)|达到.{0,8}(限额|上限)|已用完|(?:you |task |response )(?:stopped|cancell?ed)|please (?:confirm|provide|choose)|limit reached|[?？]\s*$/i.test(end) ||
      [...reply.querySelectorAll('button')].some(b=>isDomElemReady(b) && isElemEnabled(b) && /^(允许一次|始终允许|不允许|确认|Allow once|Always allow|Confirm)$/i.test(normTxt(b)));
  }
  async function toggleContinuation(t) {
    const key=taskScopeKey(t);
    if (continuation?.key===key) return cancelContinuation("已取消自动续做");
    if (!navigator.locks || !chrome.storage?.local) return showToast("此环境不支持防重复发送");
    if (continuation) return showToast("另一个任务已开启续做，请先取消它");
    const user=lastUserQuery(), path=location.pathname;
    if (!canContinuePlan(t) || !relatedTask(t) || !workflowWorkspace || !user || (pairEditor() && !resumeEditor()) || waitingForUser(replyAfter(user))) {
      return showToast("请检查任务状态、授权提示和输入框，保留现有草稿");
    }
    if (!replyBusy()) return showToast("仅可在 Gemini 正在回复时开启，已停止的任务不会自动重启");
    const id="gmh-resume-once:"+key;
    const store=await chrome.storage.local.get(id).catch(()=>null);
    if (!store || path!==location.pathname || lastUserQuery()!==user || !replyBusy()) return showToast("页面状态有变化，未开启");
    if (store[id]) {spentContinuations.add(key);paintContinuation(t);return;}
    continuation={key,id,task:t,user,path,workspace:workflowWorkspace,armedAt:Date.now(),at:0,idle:0,sending:false};
    paintContinuation(t);
    showToast("本任务若中途停下，最多自动发送一次继续消息，消耗额度并可能继续修改文件。",null,null,6500);
  }
  function samePlan(c) {
    if (continuation!==c || location.pathname!==c.path || !c.user.isConnected ||
        currentChat.chatId!==detectCurrentChat().chatId || lastUserQuery()!==c.user || c.workspace!==workflowWorkspace) return null;
    const plans=getActiveTasksList().filter(t=>!t.auto && !t.nativeLive && t.status==="running");
    const t=plans[0];
    return plans.length===1 && canContinuePlan(t) && taskScopeKey(t)===c.key ? t : null;
  }
  function readyToResume(c,send=false) {
    const t=samePlan(c), reply=replyAfter(c.user);
    return t && (!send || (c.at>0 && Date.now()>=c.at)) && !t.activeCount && !t.pendingJobs && t.sinceUpdateMs>=60000 && !replyBusy() &&
      !document.hidden && document.hasFocus() && reply && !waitingForUser(reply) && !preparingPair;
  }
  async function confirmIdle(c) {
    const r=await hubFetch("/api/ui/state","GET",undefined,2500);
    if(!r?.ok || r.data?.defaultWorkspaceDir!==c.workspace || r.data.pendingChoices?.length) return false;
    const tasks=(r.data.tasks||[]).filter(t=>relatedTask(t) && !t.auto && t.status==="running");
    const t=tasks[0];
    return tasks.length===1 && canContinuePlan(t) && taskScopeKey(t)===c.key && !t.activeCount &&
      !t.pendingJobs && t.sinceUpdateMs>=60000 && readyToResume(c,true);
  }
  async function sendContinuation(c) {
    // The browser lock serializes same-origin tabs. Persist the claim before
    // clicking so a refresh or uncertain send result never triggers a retry.
    await navigator.locks.request(c.id,{ifAvailable:true},async lock=>{
      if (!lock || !readyToResume(c,true) || !resumeEditor()) return;
      const store=await chrome.storage.local.get(c.id);
      if (store[c.id]) {spentContinuations.add(c.key);return;}
      if (!await confirmIdle(c) || !resumeEditor()) return;
      await chrome.storage.local.set({[c.id]:true});
      spentContinuations.add(c.key);
      const ed=resumeEditor();
      if (!ed || !readyToResume(c,true)) return;
      const msg="请继续当前任务。先用 project_bootstrap 的 resume_only=true 核对断点、原始要求和已有文件，优先读取待查结果，不重复已完成的操作。沿用原任务和进度标记，在原授权范围内补完、验证并修复。需要我决定或授权时请停下说明。";
      insertEnd(ed,msg);
      await sleepMs(350);
      if (!await confirmIdle(c) || resumeEditor(msg)!==ed || pairText(ed)!==msg) {
        showToast("任务状态发生变化，未自动发送，请检查草稿");return;
      }
      const box=ed.closest('input-area-v2,input-area,fieldset,form,[data-test-id="input-area"]');
      const buttons=[...(box?.querySelectorAll('button')||[])].filter(b=>isDomElemReady(b) && isElemEnabled(b) &&
        (b.dataset.testId==="send-button" || /^(发送|发送消息|发送提示|Send|Send message|Submit prompt)$/i.test(b.getAttribute("aria-label")||"")));
      if (buttons.length!==1) {showToast("未找到唯一的发送按钮，已保留续做草稿");return;}
      buttons[0].click();
      showToast("已请求继续，本任务不再自动发送");
    });
  }
  function tickContinuation() {
    const c=continuation;
    if (!c || c.sending) return;
    if (Date.now()-c.armedAt>7200000) return cancelContinuation("本次续做已到期");
    const t=samePlan(c);
    if (!t || (pairEditor() && !resumeEditor()) || waitingForUser(replyAfter(c.user))) return cancelContinuation();
    const replyText=normTxt(replyAfter(c.user));
    if (c.lastReply!==replyText) {c.lastReply=replyText;c.at=c.idle=0;}
    if (replyBusy() || t.activeCount || t.pendingJobs || !resumeEditor()) {c.idle=c.at=0;}
    else {
      c.idle ||= Date.now();
      if (Date.now()-c.idle>=60000 && readyToResume(c)) {
        if (!c.at) {
          c.at=Date.now()+12000;
          showToast("12 秒后自动请求继续一次","取消",()=>cancelContinuation(),12000);
        }
        if (Date.now()>=c.at) {
          c.sending=true;
          sendContinuation(c).catch(()=>showToast("续做未确认，已停止自动发送")).finally(()=>{
            if (continuation===c) cancelContinuation();
          });
        }
      } else c.at=0;
    }
    paintContinuation(t);
  }
  function stopOnManualAction(e) {
    if (!continuation || !(e.target instanceof Element)) return;
    if (e.type==="input" && !continuation.sending && e.target.closest('[contenteditable=true]')) return cancelContinuation();
    const button=e.target.closest('button,[role=button]');
    if (button && (button.dataset.testId==="stop-button" || /停止|取消任务|\bstop\b/i.test(button.getAttribute("aria-label") || normTxt(button)))) cancelContinuation();
  }
  for (const ev of ["input","click","pointerdown"]) document.addEventListener(ev,stopOnManualAction,true);
  document.addEventListener("keydown",e=>{if(e.key==="Escape")cancelContinuation();},true);
  window.addEventListener("blur",()=>{if(continuation)continuation.at=0;});
  window.addEventListener("pagehide",()=>cancelContinuation());

  // Shared workflow view. Keep both single-file clients in sync (scripts/test-workflow.cjs).
function progressTime(ms) {
  const s = Math.max(0, Math.floor((ms || 0) / 1000));
  const mm = String(Math.floor(s / 60) % 60).padStart(2, "0");
  return (s >= 3600 ? Math.floor(s / 3600) + ":" : "") + mm + ":" + String(s % 60).padStart(2, "0");
}

function progressLive(t) {
  return !!(t && (t.activeCount > 0 || t.pendingJobs > 0 || t.status === "running" ||
    (!t.status && t.steps?.some(s => ["in_progress","pending"].includes(s.status)))));
}

function progressView(t) {
  const steps = t.steps || [];
  const plan = !t.nativeLive && !t.auto;
  const done = steps.filter(s => s.status === "done").length;
  const skipped = steps.filter(s => s.status === "skipped").length;
  const total = steps.length - skipped;
  const current = steps.find(s => s.status === "in_progress");
  const failed = steps.find(s => s.status === "failed");
  const live = progressLive(t);
  const quiet = live && !t.nativeLive && !t.activeCount && !t.pendingJobs && t.sinceUpdateMs >= 60000;
  const problem = t.deliveryError || t.status === "failed" || failed || t.lastOutcome === "failed";
  const tone = t.deliveryError ? "bad" : t.activeCount ? "live" : t.pendingJobs || t.verificationPending ? "wait" : problem ? "bad" : quiet ? "wait" : live ? "live" : "rest";
  const phase = t.deliveryError ? "交付未确认" : t.activeCount ? "工具执行中" : t.pendingJobs ? "后台待查" :
    t.verificationPending ? "待复测" : problem ? "有失败" : quiet ? "暂无更新" : t.nativeLive ? (live ? "生成中" : "已回复") :
    t.auto ? (live ? "等待下一步" : "工具空闲") : live ? "进行中" : "模型上报完成";
  const ratio = plan && total ? done + "/" + total : "";
  const currentText = t.activeAction ? t.activeAction + (t.activeCount > 1 ? " 等 " + t.activeCount + " 项" : "") :
    t.pendingJobs ? t.pendingJobs + " 项后台结果待查询" : t.deliveryError || (t.lastOutcome === "failed" && t.lastAction) ||
    failed?.title || (t.auto ? t.lastAction : t.focus || current?.title);
  return {plan, live, quiet, tone, phase, ratio, done, skipped, total, currentText};
}

function progressStamp(t) {
  const age = Math.floor((t.sinceUpdateMs || 0) / 1000);
  const since = age < 60 ? age + " 秒" : age < 3600 ? Math.floor(age/60) + " 分钟" : Math.floor(age/3600) + " 小时";
  return age >= 10 && progressLive(t) && !t.nativeLive && !t.activeCount ? since + "前更新" : "";
}

function progressMarkup(t) {
  const v = progressView(t);
  const rows = t.steps || [];
  const labels = {done:"已完成", pending:"待执行", in_progress:"进行中", failed:"失败", skipped:"跳过", submitted:"已提交"};
  const outcome = {done:"已返回", failed:"失败", submitted:"已提交"};
  const count = v.plan ? (v.ratio ? "已完成 " + v.ratio + " 步" : "未执行") + (v.skipped ? " · 跳过 " + v.skipped : "") :
    t.nativeLive ? "网页对话" : "本机调用 " + (t.toolCalls || 0) + " 次";
  const taskLine = t.activeCount ? "本机" : t.pendingJobs ? "等待" : t.deliveryError ? "交付" :
    v.tone === "bad" ? "检查" : t.auto ? "最近" : t.nativeLive ? "网页" : "当前";
  const info = (label,value,kind="") => value ? `<div class="pv-line ${kind}"><b>${label}</b><span title="${esc(value)}">${esc(value)}</span></div>` : "";
  const next = v.live && !t.nativeLive && t.nextStep !== v.currentText ? t.nextStep : "";
  const previous = t.lastAction && t.lastAction !== v.currentText && !t.auto ?
    t.lastAction + " · " + (outcome[t.lastOutcome] || "已返回") : "";
  const evidence = t.evidence || (v.plan ? "未关联到本机工具记录" : "");
  const facts = [t.fileWrites ? "写入 " + t.fileWrites + " 次" : "", t.scriptChecked ? "脚本校验通过" : "",
    t.checkPassed ? "编辑校验通过" : "", t.toolErrors ? "失败 " + t.toolErrors + " 次" : ""].filter(Boolean);
  const summary = (v.plan ? "本机调用 " + (t.toolCalls || 0) + " 次" : "工具记录") +
    (facts.length ? " · " + facts.join(" · ") : !t.toolCalls && v.plan ? " · 尚无执行记录" : "");
  const steps = t.nativeLive ? [] : t.auto ? rows.slice().reverse() : rows;
  return `<section class="pv" data-tone="${v.tone}">
    <div class="pv-meta">
      <span class="pv-phase" role="status">${v.phase}</span>
      <span class="pv-count">${count}</span>
      <span class="pv-clock" title="累计用时">${progressTime(t.elapsedMs)}</span>
    </div>
    ${v.plan && v.total ? `<div class="pv-rail" role="progressbar" aria-label="计划已完成步数" aria-valuemin="0" aria-valuemax="${v.total}" aria-valuenow="${v.done}">
      ${rows.filter(s=>s.status!=="skipped").map(s=>`<i data-state="${esc(s.status)}"></i>`).join("")}
    </div>` : ""}
    ${(v.currentText || next || v.quiet) ? `<div class="pv-now">
      ${info(taskLine,v.currentText)}${info("下一步",next,"pv-next")}
      ${v.quiet ? '<div class="pv-note">暂未收到新进度，任务状态仍待确认</div>' : ""}
    </div>` : ""}
    ${steps.length ? `<div class="pv-steps" tabindex="0" aria-label="${v.plan?"计划步骤":"最近工具活动"}">
      ${steps.map((s,i)=>`<div class="pv-step" data-state="${esc(s.status)}">
        <span class="pv-index">${({done:"✓",failed:"×",skipped:"–",submitted:"↗"})[s.status] || (v.plan?i+1:"·")}</span>
        <span class="pv-text" title="${esc(s.title)}">${esc(s.title)}</span>
        <span class="pv-state">${esc(labels[s.status] || "待执行")}</span>
      </div>`).join("")}
    </div>` : ""}
    ${evidence ? `<details class="pv-proof"><summary>${esc(summary)}</summary>
      ${info("最近",previous)}<div class="pv-detail">${esc(evidence)}</div>
    </details>` : ""}
    <span class="pv-age">${progressStamp(t)}</span>
  </section>`;
}

function refreshProgressTime(root,task) {
  if (!root || !task) return;
  const timer = root.querySelector(".pv-clock");
  const age = root.querySelector(".pv-age");
  if (timer) timer.textContent = progressTime(task.elapsedMs);
  if (age) age.textContent = progressStamp(task);
}

function keepProgressPosition(root, id) {
  const old = root.querySelector?.(".pv");
  const saved = old && old.dataset.task === id;
  const open = saved && old.querySelector(".pv-proof")?.open;
  const steps = saved ? old.querySelector(".pv-steps") : null;
  const position = steps?.scrollTop || 0;
  const selected = steps?.querySelector('[data-state="in_progress"] .pv-text')?.textContent;
  return () => {
    const panel = root.querySelector?.(".pv");
    if (!panel) return;
    panel.dataset.task = id;
    const proof = panel.querySelector(".pv-proof");
    if (open && proof) proof.open = true;
    const list = panel.querySelector(".pv-steps");
    if (!list) return;
    const focus = list.querySelector('[data-state="in_progress"]') || list.querySelector('[data-state="failed"]');
    if (saved && selected === list.querySelector('[data-state="in_progress"] .pv-text')?.textContent) list.scrollTop = position;
    else if (focus) list.scrollTop = Math.max(0,focus.offsetTop - list.clientHeight / 3);
  };
}
// End shared workflow view

  // Progress is local to the current conversation. Never match on title or folder.
  function taskScopeKey(t) {
    return "gmh-bind:" + JSON.stringify([getTaskId(t),t.startedAt || ""]);
  }

  function relatedTask(t) {
    const id = currentChat.chatId;
    if (!id || !t) return false;
    if (t.chatId === id) return true;
    try {
      const key = t.chatId ? "gmh-ref:" + t.chatId : taskScopeKey(t);
      return sessionStorage.getItem(key) === getAccountPrefix() + "/" + id;
    } catch { return false; }
  }

  function learnChatReference() {
    if (!currentChat.chatId) return false;
    try {
      const token = sessionStorage.getItem("gmh-new-ref");
      if (!token || !/^gh-[a-f0-9]{16}$/.test(token)) return false;
      const rows = document.querySelectorAll("user-query, .query-text, [data-test-id='user-query']");
      if (![...rows].some(row => (row.textContent || "").includes("chat_id=" + token))) return false;
      sessionStorage.setItem("gmh-ref:" + token, getAccountPrefix() + "/" + currentChat.chatId);
      sessionStorage.removeItem("gmh-new-ref");
      return true;
    } catch {return false;}
  }

  function refreshBindingMenu() {
    const select = $("gmhBind");
    if (!select || !select.options || select === shadow.activeElement) return;
    const list = (wfState.tasks || []).filter(t=>t.active && (!t.chatId || t.chatId.startsWith("gh-")));
    select.disabled = !currentChat.chatId || !list.length;
    select.innerHTML = '<option value="">关联进度</option>' + list.map(t =>
      `<option value="${esc(getTaskId(t))}">${relatedTask(t)?"取消关联 · ":""}${esc(t.title || "本机工具")} · ${esc((t.startedAt||"").slice(11,19))}</option>`
    ).join("");
  }

  function bindSelectedTask() {
    const t = (wfState.tasks || []).find(t=>getTaskId(t)===$("gmhBind").value);
    if (!t || !currentChat.chatId || detectCurrentChat().chatId !== currentChat.chatId) return;
    const key = t.chatId ? "gmh-ref:" + t.chatId : taskScopeKey(t);
    try {
      if (relatedTask(t)) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key,getAccountPrefix()+"/"+currentChat.chatId);
      selectedTaskId = relatedTask(t) ? getTaskId(t) : "";
      refreshBindingMenu();
      renderWorkflowDock();
    } catch {showToast("当前标签页无法保存进度关联");}
  }

  function getActiveTasksList() {
    const hubRaw = Array.isArray(wfState.tasks) && wfState.tasks.length
      ? wfState.tasks
      : (wfState.progress && wfState.progress.active ? [wfState.progress] : []);
    const hubTasks = hubRaw.filter((t) => t && t.active && relatedTask(t) && Array.isArray(t.steps) && t.steps.length > 0)
      .map(t=>({...t,chatId:currentChat.chatId}));
    // Native reply indicators stay in the tree. Only linked Hub work belongs in the dock.
    return hubTasks.sort((a,b)=>Number(progressLive(b))-Number(progressLive(a)));
  }

  function getTaskId(t) {
    return (t && (t.taskId || t.id)) || "";
  }

  function isTaskRunning(t) { return progressLive(t); }

  function progressRing(view) {
    return view.tone === "bad" ? "failed" : view.tone === "wait" ? "wait" : view.live ? "" : "settled";
  }

  function getProjectChatStatusCounts(proj) {
    let running = 0;
    let unreadDone = 0;
    const runningTaskIds = [];
    if (!proj) return { running, unreadDone, runningTaskIds };

    const chatIds = new Set((proj.chats || []).map((c) => c.chatId));
    const matchedCids = new Set();

    // Count live native running / unreadDone chats in this project
    for (const cid of chatIds) {
      const st = nativeChatState[cid];
      if (!st) continue;
      if (st.running) {
        running++;
        matchedCids.add(cid);
        runningTaskIds.push("native-" + cid);
      } else if (st.unreadDone) {
        unreadDone++;
      }
    }

    // Also count Hub structured tasks targeting this project that aren't already counted by chatId
    const pName = String(proj.name || "").toLowerCase();
    const pBase = proj.path ? String(proj.path).split(/[\\/]/).filter(Boolean).pop()?.toLowerCase() : "";
    const hubTasks = (Array.isArray(wfState.tasks) && wfState.tasks.length ? wfState.tasks : (wfState.progress ? [wfState.progress] : []))
      .filter((t) => t && t.active && isTaskRunning(t));
    for (const t of hubTasks) {
      const tid = getTaskId(t);
      if (t.chatId && chatIds.has(t.chatId)) {
        if (!matchedCids.has(t.chatId)) {
          running++;
          matchedCids.add(t.chatId);
        }
        runningTaskIds.unshift(tid);
        continue;
      }
      const tp = String(t.project || "").toLowerCase();
      if ((tp && (tp === pName || (pBase && tp === pBase))) || (!tp && proj.id === state.activeProjectId)) {
        if (running === 0) running = 1;
        runningTaskIds.unshift(tid);
      }
    }
    return { running, unreadDone, runningTaskIds };
  }

  function focusTaskInHud(taskId) {
    if (!getActiveTasksList().some(t=>getTaskId(t)===taskId)) {
      showToast("请切换到对应对话，或在「关联进度」中选择本次任务");
      return;
    }
    if (taskId) selectedTaskId = taskId;
    progCollapsed = false;
    userExpandedDuringChoice = true;
    seenDoneTaskIds.add(selectedTaskId);
    renderWorkflowDock();
  }

  function fmtShortSec(ms) {
    const sec = Math.max(0, Math.floor((ms || 0) / 1000));
    if (sec < 60) return `${sec}s`;
    const m = Math.floor(sec / 60), s = sec % 60;
    return `${m}m${s < 10 ? "0" : ""}${s}s`;
  }

  function renderWorkflowDock() {
    const progHost = $("wfProgHost");
    const choiceHost = $("wfChoiceHost");
    if (!progHost || !choiceHost) return;

    const pending = Array.isArray(wfState.pendingChoices) ? wfState.pendingChoices : [];
    const hasPendingChoice = pending.length > 0;
    if (!hasPendingChoice) {
      userExpandedDuringChoice = false;
    }
    // Auto-collapse progress bar into compact 40px capsule when a choice card is visible so the choice card NEVER overflows the screen!
    const effectiveCollapsed = progCollapsed || (hasPendingChoice && !userExpandedDuringChoice);

    const tasks = getActiveTasksList();
    if (!tasks.length) {
      progHost.innerHTML = "";
    } else {
      let cur = tasks.find((t) => getTaskId(t) === selectedTaskId);
      if (!cur) {
        cur = (currentChat.chatId && tasks.find((t) => t.chatId === currentChat.chatId))
          || tasks.find(isTaskRunning)
          || tasks[0];
        selectedTaskId = getTaskId(cur);
      }
      const curId = getTaskId(cur);
      const curRun = isTaskRunning(cur);

      if (!curRun && !effectiveCollapsed) seenDoneTaskIds.add(curId);

      const runningTasks = tasks.filter(isTaskRunning);
      const doneTasks = tasks.filter((t) => !isTaskRunning(t));
      const view = progressView(cur);
      const ringCls = progressRing(view);
      const restore = keepProgressPosition(progHost, curId);
      const hasUnreadDone = doneTasks.some((t) => !seenDoneTaskIds.has(getTaskId(t)));

      if (effectiveCollapsed) {
        const countBadge = tasks.length > 1 ? `<span class="wf-cap-cnt">${tasks.length} 项</span>` : "";
        progHost.innerHTML = `
          <div class="wf-prog-wrap">
            <button type="button" class="wf-capsule" style="width:100%" id="wfCapsule" aria-expanded="false" title="${tasks.length > 1 ? "点击展开 · 触屏左右滑动切换任务" : "点击展开任务详情"}">
              <span class="wf-ring ${ringCls}"></span>
              ${countBadge}
              <span class="wf-cap-title">${esc(cur.title || "任务执行进度")}</span>
              <span class="wf-cap-meta ${view.tone}">
                ${view.ratio ? `<strong>${view.ratio}</strong>` : ""}
                <span>${view.phase}</span>
                <span class="wf-elapsed-val">${esc(fmtShortSec(cur.elapsedMs))}</span>
                ${hasUnreadDone ? `<span class="wf-unread-dot" title="有任务状态更新"></span>` : ""}
                <span style="opacity:.6">›</span>
              </span>
            </button>
          </div>
        `;
        const cap = $("wfCapsule");
        if (cap) {
          let sx = 0, swiped = false;
          cap.addEventListener("touchstart", (ev) => {
            if (ev.touches[0]) { sx = ev.touches[0].clientX; swiped = false; }
          }, { passive: true });
          cap.addEventListener("touchend", (ev) => {
            if (tasks.length <= 1 || !ev.changedTouches[0]) return;
            const dx = ev.changedTouches[0].clientX - sx;
            if (Math.abs(dx) > 36) {
              swiped = true;
              const idx = tasks.findIndex((t) => getTaskId(t) === curId);
              const nextIdx = (idx + (dx < 0 ? 1 : -1) + tasks.length) % tasks.length;
              selectedTaskId = getTaskId(tasks[nextIdx]);
              renderWorkflowDock();
            }
          }, { passive: true });
          cap.onclick = () => {
            if (swiped) { swiped = false; return; }
            progCollapsed = false;
            if (hasPendingChoice) userExpandedDuringChoice = true;
            seenDoneTaskIds.add(curId);
            renderWorkflowDock();
          };
        }
      } else {
        progHost.innerHTML = `
          <div class="wf-prog-wrap">
            <div class="wf-prog-card">
              ${tasks.length > 1 ? `
                <div class="wf-tabs" id="wfTabs">
                  ${tasks.map((t) => {
                    const tid = getTaskId(t);
                    const tile = progressView(t);
                    const trcls = progressRing(tile);
                    const ratioTxt = tile.tone === "live" && tile.ratio ? tile.ratio : tile.phase;
                    return `
                      <div class="wf-tab ${tid === curId ? "active" : ""}" data-tid="${esc(tid)}" title="${esc(t.title || "任务")}">
                        <span class="wf-ring ${trcls}" style="width:9px;height:9px"></span>
                        <span class="wf-tab-t">${esc(t.title || "未命名任务")}</span>
                        <span class="wf-tab-r">${ratioTxt}</span>
                        <button class="wf-tab-x" data-dismiss="${esc(tid)}" title="关闭此任务">×</button>
                      </div>
                    `;
                  }).join("")}
                </div>
              ` : ""}
              <div class="wf-task-body" data-cur-tid="${esc(curId)}">
                <div class="wf-prog-title-row">
                  <div class="wf-prog-title-l">
                    <span class="wf-prog-title" title="${esc(cur.title || "任务执行进度")}">${esc(cur.title || "任务执行进度")}</span>
                    ${cur.auto ? `<span class="wf-proj-tag">自动追踪</span>` : ""}
                    ${cur.project ? `<span class="wf-proj-tag" title="${esc(cur.project)}">${esc(cur.project)}</span>` : ""}
                  </div>
                  <div style="display:flex;align-items:center;gap:4px;flex-shrink:0">
                    ${cur.chatId && cur.chatId !== currentChat.chatId ? `<button class="wf-link-btn" id="wfJumpChat" title="跳转到此对话">跳转 ↗</button>` : ""}
                    <button type="button" class="mini-btn" id="wfProgToggle" aria-expanded="true" aria-label="收起进度" title="收起进度">⌄</button>
                    <button class="mini-btn" id="wfProgClose" title="关闭当前任务进度卡">×</button>
                  </div>
                </div>
                ${progressMarkup(cur)}
                ${cur.status==="running" ? continuationButton(cur) : ""}
              </div>
              ${(tasks.length > 1 || doneTasks.length > 0) ? `
                <div class="wf-prog-foot">
                  <span>共 ${tasks.length} 项${runningTasks.length ? ` · ${runningTasks.length} 运行中` : ""}${doneTasks.length ? ` · ${doneTasks.length} 暂无活动` : ""}</span>
                  <div class="wf-foot-acts">
                    ${doneTasks.length > 0 ? `<button class="wf-link-btn" id="wfClearDone">清理非活动项</button>` : ""}
                    ${tasks.length > 1 ? `<button class="wf-link-btn" id="wfClearAll">关闭本对话</button>` : ""}
                  </div>
                </div>
              ` : ""}
            </div>
          </div>
        `;

        restore();
        if(cur.status==="running") paintContinuation(cur);
        const currentTab = progHost.querySelector?.(".wf-tab.active");
        if (currentTab) currentTab.parentElement.scrollLeft = currentTab.offsetLeft - 10;
        $("wfProgToggle").onclick = () => {
          progCollapsed = true;
          userExpandedDuringChoice = false;
          renderWorkflowDock();
        };
        const jumpBtn = $("wfJumpChat");
        if (jumpBtn && cur.chatId) {
          jumpBtn.onclick = (ev) => {
            ev.stopPropagation();
            if (nativeChatState[cur.chatId]) nativeChatState[cur.chatId].unreadDone = false;
            navigateGeminiTo(`https://gemini.google.com${getAccountPrefix()}/app/${cur.chatId}`);
          };
        }
        const dismissSingleTask = async (tid) => {
          if (continuation && getTaskId(continuation.task)===tid) cancelContinuation();
          if (tid.startsWith("native-")) {
            dismissedNativeIds.add(tid);
            const rawCid = tid.slice(7);
            if (nativeChatState[rawCid]) nativeChatState[rawCid].unreadDone = false;
          } else {
            await hubFetch("/api/ui/progress/clear", "POST", { taskId: tid });
            wfState.tasks = (wfState.tasks || []).filter((t) => getTaskId(t) !== tid);
            wfState.progress = wfState.tasks[0] || null;
          }
          if (selectedTaskId === tid) selectedTaskId = "";
          renderWorkflowDock();
          renderTree();
        };
        const closeBtn = $("wfProgClose");
        if (closeBtn) {
          closeBtn.onclick = async (ev) => {
            ev.stopPropagation();
            await dismissSingleTask(curId);
          };
        }
        progHost.querySelectorAll(".wf-tab").forEach((tab) => {
          tab.onclick = (ev) => {
            if (ev.target.closest("[data-dismiss]")) return;
            selectedTaskId = tab.dataset.tid || "";
            seenDoneTaskIds.add(selectedTaskId);
            renderWorkflowDock();
          };
        });
        progHost.querySelectorAll("[data-dismiss]").forEach((btn) => {
          btn.onclick = async (ev) => {
            ev.stopPropagation();
            const tid = btn.dataset.dismiss || "";
            if (tid) await dismissSingleTask(tid);
          };
        });
        const btnClearDone = $("wfClearDone");
        if (btnClearDone) btnClearDone.onclick = async () => {
          for(const item of doneTasks) await dismissSingleTask(getTaskId(item));
        };
        const btnClearAll = $("wfClearAll");
        if (btnClearAll) btnClearAll.onclick = async () => {
          for(const item of tasks) await dismissSingleTask(getTaskId(item));
        };
      }
    }

    if (!pending.length) {
      choiceHost.innerHTML = "";
      return;
    }
    let p = pending.find((x) => x.id === selectedChoiceId) || pending[0];
    selectedChoiceId = p.id;
    if (!choiceDrafts[p.id]) {
      choiceDrafts[p.id] = {};
      (p.questions || []).forEach((_, qi) => { choiceDrafts[p.id][qi] = { selected: [], custom: "" }; });
    }
    const draft = choiceDrafts[p.id];
    const qs = p.questions || [];

    choiceHost.innerHTML = `
      <div class="wf-choice-card">
        <div class="wf-choice-hd">
          <div class="wf-choice-title">
            <span class="wf-choice-badge">需确认${pending.length > 1 ? ` ${pending.indexOf(p) + 1}/${pending.length}` : ""}</span>
            <span title="${esc(p.title || "请选择方案")}">${esc(p.title || "请选择方案")}</span>
          </div>
          <button class="mini-btn" id="wfChoiceCancel" title="跳过 / 取消">×</button>
        </div>
        ${pending.length > 1 ? `
          <div class="wf-choice-tabs">
            ${pending.map((item, idx) => `
              <button class="wf-tab ${item.id === p.id ? "active" : ""}" data-choice-id="${esc(item.id)}" style="height:24px;max-width:155px">
                <span class="wf-tab-t">${idx + 1}. ${esc(item.title || "待确认")}</span>
              </button>
            `).join("")}
          </div>
        ` : ""}
        <div class="wf-choice-body">
          ${qs.map((q, qi) => {
            const d = draft[qi] || { selected: [], custom: "" };
            return `
              <div class="wf-q-block">
                <div class="wf-q-text">${qs.length > 1 ? `${qi + 1}. ` : ""}${esc(q.question)}${q.multi_select ? ' <span style="font-size:11px;color:var(--ink-3);font-weight:500">(可多选)</span>' : ""}</div>
                <div class="wf-opt-list">
                  ${(q.options || []).map((opt, oi) => {
                    const isSel = d.selected.includes(opt);
                    return `<button class="wf-opt ${isSel ? "selected" : ""}" data-qi="${qi}" data-opt="${esc(opt)}" data-multi="${q.multi_select ? "1" : "0"}">
                      <span class="wf-opt-num">${oi + 1}</span>
                      <span style="flex:1">${esc(opt)}</span>
                    </button>`;
                  }).join("")}
                </div>
                ${p.allowCustom !== false ? `<input class="inp wf-custom-inp" data-qi="${qi}" value="${esc(d.custom || "")}" placeholder="其他 / 自定义补充说明（可选）..." />` : ""}
              </div>
            `;
          }).join("")}
        </div>
        <div class="wf-choice-foot">
          <button class="btn" id="wfChoiceSkip">跳过</button>
          <button class="btn primary" id="wfChoiceSubmit">确认选择并继续</button>
        </div>
      </div>
    `;

    choiceHost.querySelectorAll("[data-choice-id]").forEach((btn) => {
      btn.onclick = () => {
        selectedChoiceId = btn.dataset.choiceId || "";
        renderWorkflowDock();
      };
    });
    choiceHost.querySelectorAll(".wf-opt").forEach((btn) => {
      btn.onclick = () => {
        const qi = Number(btn.dataset.qi);
        const opt = btn.dataset.opt;
        const multi = btn.dataset.multi === "1";
        const d = draft[qi] || (draft[qi] = { selected: [], custom: "" });
        if (multi) {
          if (d.selected.includes(opt)) d.selected = d.selected.filter((x) => x !== opt);
          else d.selected.push(opt);
        } else {
          d.selected = [opt];
        }
        renderWorkflowDock();
      };
    });
    choiceHost.querySelectorAll(".wf-custom-inp").forEach((inp) => {
      inp.oninput = () => {
        const qi = Number(inp.dataset.qi);
        const d = draft[qi] || (draft[qi] = { selected: [], custom: "" });
        d.custom = inp.value;
      };
    });
    const submitAnswer = async (cancelled) => {
      const answers = qs.map((q, qi) => {
        const d = draft[qi] || { selected: [], custom: "" };
        return { question: q.question, selected: d.selected || [], custom_text: (d.custom || "").trim() };
      });
      if (!cancelled && answers.every((a) => a.selected.length === 0 && !a.custom_text)) {
        showToast("请先点选至少一个选项或填写补充说明");
        return;
      }
      const r = await hubFetch("/api/ui/choice/answer", "POST", {
        id: p.id,
        answers,
        cancelled
      });
      delete choiceDrafts[p.id];
      wfState.pendingChoices = pending.filter((x) => x.id !== p.id);
      if (selectedChoiceId === p.id) selectedChoiceId = "";
      renderWorkflowDock();
      if (r && r.ok) {
        showToast(cancelled ? "已跳过此确认项" : "已提交选择，Gemini 正在继续执行…");
      } else if (!cancelled) {
        const summary = answers.map((a) => `${a.question} -> ${[...a.selected, a.custom_text].filter(Boolean).join(" / ")}`).join("\n");
        insertTextIntoGeminiPrompt(summary);
      }
    };
    $("wfChoiceSubmit").onclick = () => submitAnswer(false);
    $("wfChoiceSkip").onclick = () => submitAnswer(true);
    $("wfChoiceCancel").onclick = () => submitAnswer(true);
  }

  let lastWfSignature = "";
  let workflowPollId = 0, appliedWorkflowPoll = 0;
  let lastRunningSig = "";
  async function pollWorkflowUI() {
    if (!state.hubOnline) return;
    const poll = ++workflowPollId;
    const r = await hubFetch("/api/ui/state?desk=2.3.0", "GET", undefined, 3000);
    if (poll < appliedWorkflowPoll) return;
    appliedWorkflowPoll = poll;
    if (!r || !r.ok || !r.data) return;
    if (r.data.executionMode && r.data.executionMode !== state.executionMode) {
      state.executionMode = r.data.executionMode;
      renderModeBar();
    }
    if (typeof r.data.autoApproveWeb === "boolean" && r.data.autoApproveWeb !== state.autoApproveWeb) {
      state.autoApproveWeb = r.data.autoApproveWeb;
      renderModeBar();
    }
    if (r.data.uiTheme && r.data.uiTheme !== state.uiTheme) {
      state.uiTheme = r.data.uiTheme;
      applyTheme();
    }
    state.hubPermissionTitles = Array.isArray(r.data.hubPermissionTitles) ? r.data.hubPermissionTitles : [];
    const nextProg = r.data.progress || null;
    $("gmhPickup").style.display=r.data.workbenchDraft?"block":"none";
    const nextTasks = Array.isArray(r.data.tasks) && r.data.tasks.length
      ? r.data.tasks
      : (nextProg && nextProg.active ? [nextProg] : []);
    const nextChoices = Array.isArray(r.data.pendingChoices) ? r.data.pendingChoices : [];

    // Signature ignores elapsedMs so ticking seconds NEVER causes DOM rebuild/flicker!
    const stableTasks = nextTasks.map((t) => ({
      id: getTaskId(t),
      title: t.title,
      focus: t.focus,
      project: t.project,
      chatId: t.chatId,
      status: t.status,
      evidence: t.evidence,
      phase:progressView(t).phase, action:t.activeAction, live:t.activeCount,
      recent:t.lastAction, outcome:t.lastOutcome, next:t.nextStep, pending:t.pendingJobs,
      active: t.active,
      steps: t.steps
    }));
    const sig = JSON.stringify({ t: stableTasks, c: nextChoices.map((x) => x.id) });

    wfState.progress = nextProg;
    wfState.tasks = nextTasks;
    workflowWorkspace=r.data.defaultWorkspaceDir || "";
    wfState.runningCount = typeof r.data.runningCount === "number" ? r.data.runningCount : nextTasks.filter(isTaskRunning).length;
    wfState.doneCount = typeof r.data.doneCount === "number" ? r.data.doneCount : nextTasks.filter((t) => !isTaskRunning(t)).length;
    wfState.pendingChoices = nextChoices;
    refreshBindingMenu();

    // Upgrade current unlocked chat title from active progress title when still placeholder/cleaned_prompt
    maybeUpgradeChatTitleFromProgress(nextTasks);

    const runSig = nextTasks.filter(isTaskRunning).map((t) => `${getTaskId(t)}:${t.project || ""}:${t.chatId || ""}`).join("|");
    if (runSig !== lastRunningSig) {
      lastRunningSig = runSig;
      if (!editingChatKey) renderTree();
    }

    const hasFocusedInput = shadow.activeElement && shadow.activeElement.classList?.contains("wf-custom-inp");
    if (sig !== lastWfSignature && !hasFocusedInput) {
      lastWfSignature = sig;
      renderWorkflowDock();
    } else if (nextTasks.length > 0) {
      const merged = getActiveTasksList();
      const cur = merged.find((t) => getTaskId(t) === selectedTaskId) || merged[0];
      refreshProgressTime($("wfProgHost"),cur);
      const el = shadow.querySelector(".wf-elapsed-val");
      if (el && cur) {
        el.textContent = fmtShortSec(cur.elapsedMs);
      }
    }

    tickContinuation();
    if (state.executionMode === "turbo" && state.autoApproveWeb) {
      tryAutoApproveGeminiToolDialog();
    }
  }

  let lastProgressTitleSent = "";
  async function maybeUpgradeChatTitleFromProgress(tasks) {
    if (!currentChat.chatId || !tasks || !tasks.length) return;
    const owner = findChatOwner(currentChat.chatId);
    if (!owner) return;
    const existing = (owner.chats || []).find((c) => c.chatId === currentChat.chatId);
    if (!existing || existing.titleLocked || existing.titleSource === "user" || existing.titleSource === "native_sidebar") return;
    const matchTask = tasks.find((t) => !t.auto && relatedTask(t));
    if (!matchTask || !matchTask.title || isPlaceholderOrDirtyTitle(matchTask.title)) return;
    const key = `${currentChat.chatId}::${matchTask.title}`;
    if (key === lastProgressTitleSent || existing.title === matchTask.title) return;
    lastProgressTitleSent = key;
    const r = await hubFetch("/api/projects/chat/sync-titles", "POST", {
      updates: [{ chatId: currentChat.chatId, title: matchTask.title, titleSource: "progress" }]
    });
    if (r && r.ok && r.data && r.data.updatedCount > 0) {
      syncHubStateFromResp(r);
    }
  }

  async function syncNativeTitlesToHub(manual = false) {
    if (!state.hubOnline || !state.projects.length) {
      if (manual) showToast("本机 Hub 离线或暂无项目");
      return;
    }
    const nativeMap = collectNativeSidebarTitleMap();
    const updates = [];
    for (const p of state.projects) {
      for (const c of (p.chats || [])) {
        if (c.titleLocked || c.titleSource === "user") continue;
        const found = nativeMap[c.chatId];
        if (!found || !found.title) continue;
        const curDirty = isPlaceholderOrDirtyTitle(c.title);
        const curRank = c.titleSource === "native_sidebar" ? 4 : (c.titleSource === "progress" ? 3 : (c.titleSource === "cleaned_prompt" ? 2 : 1));
        const inRank = found.source === "native_sidebar" ? 4 : 2;
        if ((curDirty || inRank >= curRank) && found.title !== c.title) {
          updates.push({ chatId: c.chatId, title: found.title, titleSource: found.source });
        }
      }
    }
    if (!updates.length) {
      if (manual) showToast("所有未锁定对话标题均已是最新");
      return;
    }
    const r = await hubFetch("/api/projects/chat/sync-titles", "POST", { updates });
    if (r && r.ok && r.data) {
      if (r.data.updatedCount > 0) {
        syncHubStateFromResp(r);
        if (manual) showToast(`已同步更新 ${r.data.updatedCount} 条原生对话标题`);
      } else if (manual) {
        showToast("所有未锁定对话标题均已是最新");
      }
    }
  }

  const handledApprovals = new WeakMap();
  let lastHubApproval = null;
  function hubTaskInCurrentChat() {
    const id=currentChat.chatId;
    if(!id || detectCurrentChat().chatId!==id) return false;
    if(getActiveTasksList().some(t=>!t.nativeLive && progressLive(t))) return true;
    // The first permission can precede update_progress. Match a submitted
    // reference in the most recent user turn, never text in a draft or reply.
    const requests=document.querySelectorAll("user-query,[data-test-id='user-query']");
    const latest=requests[requests.length-1];
    const tag=latest?.textContent.match(/chat_id=(gh-[0-9a-f]{16})\b/)?.[1];
    return !!tag && relatedTask({chatId:tag}) && !(wfState.tasks || []).some(t=>t.chatId===tag && !progressLive(t));
  }

  function hubPermissionCard(button) {
    const cardSelector = [
      '[role=dialog]', '.mat-mdc-dialog-container',
      '[data-test-id*="tool-confirmation"]', '[data-test-id*="permission"]',
      '[data-test-id*="consent"]','[class*="tool-confirmation"]',
      'tool-confirmation','tool-permission-card','mcp-tool-confirmation',
      'tool-permission-request','[class*="permission-card"]'
    ].join(",");
    const excluded = 'user-query,pre,code,[contenteditable=true],.markdown,[data-test-id="user-query"],[aria-hidden=true],[inert],nav,form';
    if(button.closest(excluded) || !isDomElemReady(button) || !isElemEnabled(button)) return null;
    // Gemini can render this as an inline permission card without role=dialog.
    // Search only inside the current native confirmation, never the full page.
    const scope=button.closest(cardSelector) || button.closest("model-response");
    if(!scope || scope.closest(excluded))return null;
    for(let box=button.parentElement; box && scope.contains(box); box=box.parentElement) {
      if(box.querySelector("user-query,.markdown,pre,code,[contenteditable=true]"))break;
      const txt=normTxt(box).replace(/[\u200b-\u200f\ufeff]/g,"");
      if(txt.length>600)break;
      const match=txt.match(/^Gemini Local Master Hub\s*(?:要允许\s*Gemini\s*使用|Allow\s+Gemini\s+to\s+use)\s*["“「]([^"”」]+)["”」]\s*[?？]/i);
      if(!match || !state.hubPermissionTitles.includes(match[1])) continue;
      const buttons=[...box.querySelectorAll("button")].filter(isDomElemReady);
      const labels=buttons.map(normTxt);
      const always=buttons.filter(b=>/^(始终允许|always allow)$/i.test(normTxt(b)));
      if(always.length!==1 || always[0]!==button ||
         labels.filter(l=>/^(不允许|拒绝|don['’]t allow|deny)$/i.test(l)).length!==1 ||
         labels.filter(l=>/^(允许一次|allow once)$/i.test(l)).length!==1) return null;
      return {button, title:match[1]};
    }
    return null;
  }

  function tryAutoApproveGeminiToolDialog() {
    if (!state.hubOnline || state.executionMode!=="turbo" || !state.autoApproveWeb ||
        document.hidden || !Array.isArray(state.hubPermissionTitles) || !state.hubPermissionTitles.length) return;
    const cards=[];
    for (const button of document.querySelectorAll("button")) {
      if (!/^(始终允许|always allow)$/i.test((button.textContent || "").trim())) continue;
      const card=hubPermissionCard(button);
      if(card)cards.push(card);
    }
    if(cards.length!==1 || !hubTaskInCurrentChat())return;
    const {button,title}=cards[0];
    const key=currentChat.chatId+"|"+title;
    if(handledApprovals.get(button)===key)return;
    if(lastHubApproval?.key===key && Date.now()-lastHubApproval.at<15000)return;
    handledApprovals.set(button,key);
    lastHubApproval={key,at:Date.now()};
    button.click();
    showToast("已为 Hub 选择「始终允许」 · "+title);
  }

  async function toggleWorkspaceLock() {
    const next = !state.workspaceLock;
    const r = await hubFetch("/api/policy", "POST", { workspaceLock: next });
    if (r && r.ok) {
      state.workspaceLock = next;
      renderModeBar();
      renderCurrentBar();
      showToast(next ? "已锁定写入：仅允许写入当前项目目录" : "已解锁：允许写入白名单内任意目录");
    } else {
      showToast("切换目录锁定失败：" + (r?.error || ""));
    }
  }

  async function loadProjects() {
    const resp = await hubFetch("/api/projects", "GET");
    if (!syncHubStateFromResp(resp)) {
      state.hubOnline = false;
      renderAll();
    }
  }

  // Use Gemini's own suggestion popup. Never send, clear a draft or use the clipboard.
  const hubPair = ["antigravity-local-agent","Gemini Local Master Hub"];
  let preparingPair = false;
  function pairEditor() {
    const fields = [...document.querySelectorAll(".ql-editor[contenteditable=true],rich-textarea [contenteditable=true]")].filter(isDomElemReady);
    return fields.length === 1 ? fields[0] : null;
  }
  function pairLabel(value) {
    return String(value || "").normalize("NFKC")
      .replace(/[\u200b-\u200f\u2060\ufeff]/g, "").replace(/[‑‐]/g, "-")
      .replace(/\s+/g, " ").trim().replace(/^@\s*/, "").toLowerCase();
  }

  // Search the title inside a row, not the concatenation of icon, title and description.
  // Never treat a highlighted substring ("Hub" inside "Hub Pro") as the title.
  function pairNameMatches(row, name) {
    const expected = pairLabel(name);
    const exact = val => pairLabel(val) === expected;
    const named = node => ["aria-label","data-mention","data-name","title"].some(a=>exact(node.getAttribute(a)));
    if (named(row) || exact(row.textContent) || (row.innerText || "").split("\n").some(exact)) return true;
    const refs = (row.getAttribute("aria-labelledby") || "").split(/\s+/).filter(Boolean);
    if (refs.some(id=>exact(document.getElementById(id)?.textContent))) return true;
    const aria = pairLabel(row.getAttribute("aria-label"));
    if (aria.startsWith(expected + ",") || aria.startsWith(expected + " · ")) return true;
    for (const node of row.querySelectorAll("span,div,p,small,[data-mention],[class*=title],[class*=label]")) {
      if (node.closest('[hidden],[aria-hidden="true"],.material-icons,mat-icon,svg')) continue;
      if (!isDomElemReady(node)) continue;
      if (named(node)) return true;
      if (!exact(node.textContent)) continue;
      if (node.matches('[class*=highlight], [class*=match]')) continue;
      if ([node.previousSibling,node.nextSibling].some(n=>n?.nodeType===Node.TEXT_NODE && n.textContent.trim())) continue;
      return true;
    }
    return false;
  }

  function chipPresent(ed, name) {
    const chips = ed.querySelectorAll('[contenteditable=false],[data-mention],[class*="mention"],[class*="chip"],[data-blot-name],gem-chip,mat-chip');
    return [...chips].some(n => !n.closest('[role=menu],[role=listbox],[role=option],[role=menuitem]') && pairNameMatches(n,name));
  }

  const popupSelector = '[role=menu],[role=listbox],.cdk-overlay-pane,.cdk-overlay-popover,.mat-mdc-menu-panel,gem-menu,[data-test-id*="mention"],[class*="mention-menu"],[class*="autocomplete-panel"]';
  const rowSelector = '[role=menuitem],[role=menuitemradio],[role=option],gem-menu-item,mat-option,[mat-menu-item],.mat-mdc-menu-item,[data-test-id*="mention-item"],[class*="suggestion-item"]';
  function pairSuggestions(ed,name) {
    const possible = new Set(document.querySelectorAll(rowSelector));
    for (const menu of document.querySelectorAll(popupSelector)) {
      for (const item of menu.querySelectorAll('button,[role=button],li,[tabindex]')) possible.add(item);
    }
    const matches = [...possible].filter(item =>
      !ed.contains(item) && !item.closest('user-query,model-response,.markdown,[contenteditable=true],nav,[hidden],[aria-hidden=true]') &&
      (!item.closest('[role=dialog]') || item.closest('[role=listbox],[role=menu],gem-menu')) &&
      isDomElemReady(item) && isElemEnabled(item) && pairNameMatches(item,name));
    // A wrapper and its actual clickable child describe the same item.
    return matches.filter(item=>!matches.some(other=>other!==item && item.contains(other)));
  }

  function chooseSuggestion(item,ed,name) {
    // Keep Quill's selection. Some menus commit on pointerdown or mousedown.
    const r=item.getBoundingClientRect();
    const options={bubbles:true,cancelable:true,composed:true,view:window,
      clientX:r.left+r.width/2,clientY:r.top+r.height/2,button:0};
    for (const type of ["pointerdown","mousedown","pointerup","mouseup","click"]) {
      if (!item.isConnected || !isDomElemReady(item) || !isElemEnabled(item) || chipPresent(ed,name)) return;
      const init={...options,buttons:type.endsWith("down")?1:0};
      const event=type.startsWith("pointer") && typeof PointerEvent==="function" ?
        new PointerEvent(type,{...init,pointerId:1,pointerType:"mouse",isPrimary:true}) : new MouseEvent(type,init);
      item.dispatchEvent(event);
    }
  }

  function focusPairEnd(ed) {
    ed.focus();
    const selection = getSelection();
    const r=document.createRange();
    const line=ed.lastElementChild?.matches("p,div") ? ed.lastElementChild : ed;
    r.selectNodeContents(line);
    if (line.lastChild?.nodeName==="BR") r.setEndBefore(line.lastChild);
    r.collapse(false);
    selection.removeAllRanges();
    selection.addRange(r);
  }
  function insertEnd(ed,text) {
    focusPairEnd(ed);
    if (!document.execCommand("insertText",false,text)) throw Error("输入框未接受文字，请手动选择 @ 应用");
  }
  function pairText(ed) {
    return ed.textContent.replace(/[\u200b\ufeff]/g,"").trimEnd();
  }

  // Limit retries and cleanup to the editable query at the very end of the draft.
  function removePairQuery(ed, suffix) {
    const walk = document.createTreeWalker(ed,NodeFilter.SHOW_TEXT);
    let tail;
    while (walk.nextNode()) {
      if (walk.currentNode.length) tail=walk.currentNode;
    }
    if (!tail || tail.parentElement.closest("[contenteditable=false]") ||
        !tail.data.endsWith(suffix) || !ed.textContent.endsWith(suffix)) return false;
    ed.focus();
    const range = document.createRange();
    range.setStart(tail,tail.length-suffix.length);
    range.setEnd(tail,tail.length);
    const selection=getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return document.execCommand("delete",false);
  }

  // Chromium normalizes a trailing NBSP when the next character arrives.
  function pairDraft(ed) {
    return ed.textContent.replace(/\u00a0/g," ");
  }

  // Keep Quill's live selection during a search. Moving it between characters can
  // dismiss the popup. execCommand emits input but does not emit keyboard events.
  function typePairKey(ed,key) {
    const at=key==="@", upper=key.toUpperCase();
    const before=pairDraft(ed);
    const opts={key,code:at?"Digit2":"Key"+upper,shiftKey:at||key===upper,
      keyCode:at?50:upper.charCodeAt(0),bubbles:true,cancelable:true,composed:true};
    const send=type=>ed.dispatchEvent(new KeyboardEvent(type,opts));
    const editable=()=>document.activeElement===ed && ed.contains(getSelection()?.anchorNode) && getSelection().isCollapsed;
    if (!editable()) throw Error("输入框焦点已变化，已暂停");
    try {
      if (send("keydown") && pairDraft(ed)===before && editable() &&
          ed.dispatchEvent(new InputEvent("beforeinput",{inputType:"insertText",data:key,bubbles:true,cancelable:true,composed:true})) &&
          pairDraft(ed)===before && editable()) {
        document.execCommand("insertText",false,key);
      }
    } finally { send("keyup"); }
    if (pairDraft(ed)!==before+key) throw Error("输入有变化，已暂停");
  }

  function pairMenuVisible(ed) {
    return [...document.querySelectorAll(popupSelector)].some(el=>
      !ed.contains(el) && !el.closest('nav,model-response,user-query,.markdown,[aria-hidden=true]') &&
      isDomElemReady(el) && el.querySelector(rowSelector+",button,[role=button],li"));
  }

  // Some sites only open suggestions for a physical @. Accept one key in
  // this same editor for a short time, with no listener left on other chats.
  function waitForPairAt(ed,btn,safe) {
    btn.textContent="请按 @";
    showToast("未检测到菜单。请在输入框按一次 Shift+2，自动继续选标签。",null,null,12000);
    const draft=pairDraft(ed);
    return new Promise(resolve=>{
      const done=value=>{
        clearTimeout(timer);
        ed.removeEventListener("input",input);
        ed.removeEventListener("blur",cancel);
        resolve(value);
      };
      const cancel=()=>done(false);
      const input=ev=>{
        try {safe();}catch{return cancel();}
        done(ev.inputType==="insertText" && ev.data==="@" && pairDraft(ed)===draft+"@");
      };
      const timer=setTimeout(cancel,12000);
      ed.addEventListener("input",input);
      ed.addEventListener("blur",cancel);
    });
  }

  async function preparePair(checkLink=null) {
    if (preparingPair) return;
    const route=location.pathname;
    preparingPair=true;
    const btn=$("gmhPair");
    btn.disabled=true;
    btn.textContent="正在选择…";
    try {
      const ed=pairEditor();
      if (!ed) throw Error("请先打开任务输入框");
      const safe=()=>{if(location.pathname!==route || ed!==pairEditor() || (typeof checkLink==="function"?!checkLink():!document.hasFocus())) throw Error("已暂停，请回到原输入框重试");};
      const wait=async (fn,polls=50)=>{
        for(let n=0;n<polls;n++){ await sleepMs(100);safe();const v=fn();if(v)return v; }
      };
      const names = /(?:^|\s)@Hub$/.test(pairText(ed)) ? [...hubPair].reverse() : hubPair;
      for (const [i,name] of names.entries()) {
        const stage=(name===hubPair[0]?"选技能 ":"选应用 ")+(i+1)+"/2";
        btn.textContent=stage;
        safe();
        if (chipPresent(ed,name)) continue;
        const short=name===hubPair[0]?"antigravity":"Hub";
        const suffix="@"+short;
        const pending=pairDraft(ed).endsWith(suffix) && /(?:^|\s)@(antigravity|Hub)$/.test(pairDraft(ed));
        const reuse=pending && pairSuggestions(ed,name).length>0;
        if (pending && !reuse && !removePairQuery(ed,suffix)) throw Error("请清除末尾的 "+suffix+" 后重试");
        const initial=pairDraft(ed);
        const existingAt=/(?:^|\s)@$/.test(initial);
        let manual=existingAt;
        if (!reuse && !manual && initial && !/\s$/.test(initial)) insertEnd(ed," ");
        const prefix=manual?initial.slice(0,-1):pairDraft(ed);
        let option;
        for (let attempt=0;attempt<2;attempt++) {
          btn.textContent=stage;
          if (!reuse) {
            if (!manual) {
              focusPairEnd(ed);
              await sleepMs(60);
              safe();
              if (pairDraft(ed)!==prefix) throw Error("草稿已变化，未继续选择");
              try { typePairKey(ed,"@"); }
              catch (error) {
                if (pairDraft(ed)!==prefix || document.activeElement!==ed) throw error;
                if (typeof checkLink==="function" || !await waitForPairAt(ed,btn,safe)) throw Error("已暂停。可手动输入 @ 后再点「双 @」");
                safe();
                btn.textContent=stage;
                manual=true;
              }
            }
            // Let the first menu mount before filtering. Never send Enter.
            await wait(()=>pairMenuVisible(ed),8);
            if (chipPresent(ed,name)) {option=true;break;}
            let expected=prefix+"@";
            for (const key of short) {
              safe();
              if (pairDraft(ed)!==expected) throw Error("草稿已变化，未继续选择");
              if (pairSuggestions(ed,name).length===1) break;
              typePairKey(ed,key);
              expected+=key;
              await sleepMs(55);
            }
            safe();
            if (chipPresent(ed,name)) {option=true;break;}
            if (pairDraft(ed)!==expected) throw Error("草稿已变化，未继续选择");
          }
          const expectedText=pairDraft(ed);
          let candidate=null, ambiguous=false, sawMenu=false;
          option=await wait(()=>{
            if (chipPresent(ed,name)) return true;
            if(pairDraft(ed)!==expectedText) throw Error("草稿已变化，未继续选择");
            const matches=pairSuggestions(ed,name);
            sawMenu ||= matches.length>0 || pairMenuVisible(ed);
            ambiguous=matches.length>1;
            const unique=matches.length===1?matches[0]:null;
            if (unique && candidate===unique) return unique;
            candidate=unique;
          });
          if (option) break;
          if (sawMenu || pairMenuVisible(ed)) throw Error((ambiguous?"出现多个同名候选，请手动选择 ":"请在菜单点选 ")+name+"，然后再点「双 @」");
          if (pairDraft(ed)!==prefix+suffix || !removePairQuery(ed,existingAt?short:suffix))
            throw Error("没有找到菜单，请检查输入框末尾的搜索词");
          if (existingAt) throw Error("未找到 "+name+"，请手动选择标签");
          if (pairDraft(ed)!==prefix) throw Error("草稿已变化，未继续选择");
          if (typeof checkLink==="function" || manual || !await waitForPairAt(ed,btn,safe)) {
            safe();
            if (prefix!==initial && pairDraft(ed)===prefix && prefix.startsWith(initial) && /^\s$/.test(prefix.slice(initial.length)))
              removePairQuery(ed,ed.textContent.slice(-1));
            throw Error("已暂停。可手动输入 @ 后再点「双 @」");
          }
          safe();
          manual=true;
        }
        if (!option) throw Error("未找到 "+name+"，请检查任务模式");
        if (option!==true) chooseSuggestion(option,ed,name);
        if (!await wait(()=>chipPresent(ed,name))) throw Error("未确认 "+name+" 已成为标签，请在菜单点选后重试");
      }
      safe();
      if(!hubPair.every(name=>chipPresent(ed,name))) throw Error("请检查两个应用标签");
      if (!/chat_id=gh-[a-f0-9]{16}/.test(ed.textContent)) {
        const tag="gh-"+Array.from(crypto.getRandomValues(new Uint8Array(8)),n=>n.toString(16).padStart(2,"0")).join("");
        const cid=detectCurrentChat().chatId;
        if (cid) sessionStorage.setItem("gmh-ref:"+tag,getAccountPrefix()+"/"+cid);
        else sessionStorage.setItem("gmh-new-ref",tag);
        insertEnd(ed," 进度请传 chat_id="+tag+"。 ");
      }
      if(typeof checkLink!=="function")showToast("已加入两个应用标签和进度标记，请核对后发送");
    } catch(e){showToast(e.message || "请检查任务模式下的 @ 菜单");}
    finally {preparingPair=false;btn.disabled=false;btn.textContent="双 @";}
  }

  function insertTextIntoGeminiPrompt(text) {
    const editors = [
      document.querySelector(".ql-editor[contenteditable='true']"),
      document.querySelector("rich-textarea [contenteditable='true']"),
      document.querySelector("div[contenteditable='true'][role='textbox']"),
      document.querySelector("textarea")
    ].filter(Boolean);
    const ed = editors[0];
    if (!ed) {
      navigator.clipboard?.writeText(text);
      showToast("已复制到剪贴板，在输入框按 Ctrl+V 粘贴即可");
      return;
    }
    ed.focus();
    if (ed.tagName === "TEXTAREA") {
      ed.value = text;
      ed.dispatchEvent(new Event("input", { bubbles: true }));
    } else {
      document.execCommand("insertText", false, text);
    }
    showToast("已填入项目工作区提示，直接输入任务即可");
  }

  // ---------------- Render Functions ----------------
  function renderCurrentBar() {
    const pending = getPendingNewChat();
    if (!currentChat.chatId) {
      if (pending) {
        const proj = state.projects.find((p) => p.id === pending.projectId);
        if (proj) {
          curBarEl.style.display = "flex";
          const starter = proj.path
            ? `请基于工作区目录 ${proj.path} 完成任务：`
            : `【项目：${proj.name}】`;
          curBarEl.innerHTML = `
            <div class="cur-top">
              <span class="cur-lbl">将归入 <b style="color:${esc(proj.color)}">${esc(proj.name)}</b></span>
              <div style="display:flex;align-items:center;gap:3px;flex-shrink:0">
                <button class="btn" id="btnFillStarter" style="height:22px;padding:0 7px;font-size:11px">填入路径</button>
                <button class="mini-btn" id="btnCancelPending" title="取消">×</button>
              </div>
            </div>
          `;
          $("btnCancelPending").onclick = () => { setPendingNewChat(null); renderCurrentBar(); };
          $("btnFillStarter").onclick = () => insertTextIntoGeminiPrompt(starter);
          return;
        }
      }
      curBarEl.style.display = "none";
      return;
    }

    const owner = findChatOwner(currentChat.chatId);
    if (owner) {
      // Already highlighted inside the project tree; keep top clean!
      curBarEl.style.display = "none";
      return;
    }

    curBarEl.style.display = "flex";
    const activeProj = state.projects.find((p) => p.id === state.activeProjectId) || state.projects[0];

    if (state.projects.length > 0) {
      curBarEl.innerHTML = `
        <div class="cur-row">
          <select class="sel" id="curAssignSel" title="归档当前对话至项目">
            ${state.projects.map((p) => `<option value="${esc(p.id)}" ${activeProj && p.id === activeProj.id ? "selected" : ""}>${esc(p.name)}</option>`).join("")}
          </select>
          <button class="btn primary" id="btnAssignCur">归档</button>
        </div>
      `;
      $("btnAssignCur").onclick = async () => {
        const pid = $("curAssignSel").value;
        const proj = state.projects.find((p) => p.id === pid);
        const r = await hubFetch("/api/projects/chat/assign", "POST", {
          projectId: pid,
          chatId: currentChat.chatId,
          title: currentChat.title,
          titleSource: currentChat.titleSource || "native_sidebar",
          url: currentChat.url,
          activate: true
        });
        if (syncHubStateFromResp(r)) {
          showToast(proj ? `已归档至「${proj.name}」` : "已归档当前对话");
        }
      };
    } else {
      curBarEl.innerHTML = `
        <button class="btn primary" id="btnQuickCreateFromCur" style="width:100%">+ 新建项目并归档</button>
      `;
      $("btnQuickCreateFromCur").onclick = () => openCreateModal();
    }
  }

  function renderTree() {
    const q = searchQuery.trim().toLowerCase();
    const list = state.projects || [];

    if (!list.length) {
      treeEl.innerHTML = `
        <div class="empty-box">
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="1.6"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
          <div style="font-weight:700;color:var(--ink)">还没有项目</div>
          <div style="font-size:11.5px;line-height:1.5">按本地项目目录归类对话，切换即同步工作区。</div>
          <div style="display:flex;gap:6px;margin-top:4px">
            <button class="btn primary" id="emptyDiscover">发现本机项目</button>
            <button class="btn" id="emptyCreate">新建</button>
          </div>
        </div>
      `;
      $("emptyDiscover").onclick = () => openDiscoverModal();
      $("emptyCreate").onclick = () => openCreateModal();
      return;
    }

    const htmlParts = [];
    for (const p of list) {
      const chats = p.chats || [];
      const projMatches = !q || p.name.toLowerCase().includes(q) || (p.path || "").toLowerCase().includes(q);
      const matchedChats = q ? chats.filter((c) => (c.title || "").toLowerCase().includes(q)) : chats;
      if (q && !projMatches && matchedChats.length === 0) continue;

      const isActive = p.id === state.activeProjectId;
      const projCounts = getProjectChatStatusCounts(p);
      const isRunning = projCounts.running > 0;
      const showChats = projMatches && !q ? chats : (matchedChats.length ? matchedChats : chats);
      const hasChats = showChats.length > 0;
      const expanded = hasChats && (q ? true : !p.collapsed);
      const hubRunChatIds = new Set((Array.isArray(wfState.tasks) ? wfState.tasks : []).filter((t) => t && t.active && isTaskRunning(t) && t.chatId).map((t) => t.chatId));

      htmlParts.push(`
        <div class="proj ${isActive ? "active" : ""} ${isRunning ? "running" : ""}" data-proj="${esc(p.id)}">
          <div class="proj-hd" data-action="activate" data-proj="${esc(p.id)}" title="${esc(p.path || p.name)}">
            ${hasChats
              ? `<svg class="chev ${expanded ? "open" : ""}" data-action="toggle" data-proj="${esc(p.id)}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><polyline points="9 18 15 12 9 6"/></svg>`
              : `<span class="chev-pad"></span>`}
            <span class="proj-dot" style="background:${esc(p.color || "#22A090")}"></span>
            <div class="proj-info">
              <div class="proj-name-row">
                <span class="proj-name">${esc(p.name)}</span>
                ${isRunning
                  ? `<button class="proj-run-tag" data-focus-task="${esc(projCounts.runningTaskIds[0] || "")}" title="${projCounts.running} 个任务正在后台运行，点击查看进度"><span class="wf-ring" style="width:8px;height:8px;border-width:1.6px"></span>${projCounts.running}</button>`
                  : (projCounts.unreadDone > 0 && !expanded
                    ? `<span class="proj-done-tag" title="有 ${projCounts.unreadDone} 个对话有新回复">✓ ${projCounts.unreadDone}</span>`
                    : (chats.length > 0 ? `<span class="cnt-txt">${chats.length}</span>` : ""))}
              </div>
            </div>
            <div class="proj-acts">
              <button class="mini-btn add" data-action="newchat" data-proj="${esc(p.id)}" title="在此项目下新建任务对话">
                <svg class="ico" style="width:13px;height:13px" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
              </button>
              <button class="mini-btn" data-action="edit" data-proj="${esc(p.id)}" title="编辑 / 打开本地目录 / 删除">
                <svg class="ico" style="width:13px;height:13px" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/><circle cx="5" cy="12" r="1.4"/></svg>
              </button>
            </div>
          </div>
          ${expanded ? `<div class="chats">
            ${showChats.map((c) => {
              const cKey = `${p.id}::${c.chatId}`;
              const isEd = editingChatKey === cKey;
              const nst = nativeChatState[c.chatId];
              const isChatRun = !!(nst && nst.running) || hubRunChatIds.has(c.chatId);
              const isChatUnreadDone = !isChatRun && !!(nst && nst.unreadDone);
              return `
              <div class="chat-row ${c.chatId === currentChat.chatId ? "cur" : ""} ${isChatRun ? "is-running" : ""} ${isEd ? "editing" : ""}" draggable="${isEd ? "false" : "true"}" data-chat="${esc(c.chatId)}" data-proj="${esc(p.id)}" data-url="${esc(c.url)}">
                ${isChatRun
                  ? `<span class="chat-spin" title="任务运行中"></span>`
                  : (isChatUnreadDone ? `<span class="chat-done-ico" title="有新回复（点击查看）">✓</span>` : "")}
                ${isEd
                  ? `<input class="chat-inline-inp" data-inline-proj="${esc(p.id)}" data-inline-chat="${esc(c.chatId)}" value="${esc(c.title)}" />`
                  : `<span class="chat-title" title="${esc(c.title)}${isChatRun ? "（进行中）" : (isChatUnreadDone ? "（有新回复）" : "")}${c.titleLocked ? " · 已手动命名" : " · 双击可重命名"}">${esc(c.title)}</span>`}
                <div class="chat-acts">
                  ${c.titleLocked ? `
                  <button class="mini-btn" data-cact="unlock" data-proj="${esc(p.id)}" data-chat="${esc(c.chatId)}" title="恢复自动同步原生标题">
                    <svg class="ico" style="width:11px;height:11px" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg>
                  </button>` : ""}
                  <button class="mini-btn" data-cact="pin" data-proj="${esc(p.id)}" data-chat="${esc(c.chatId)}" title="${c.pinned ? "取消置顶" : "置顶对话"}">
                    <svg class="ico" style="width:11px;height:11px" viewBox="0 0 24 24" fill="${c.pinned ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>
                  </button>
                  <button class="mini-btn" data-cact="rename" data-proj="${esc(p.id)}" data-chat="${esc(c.chatId)}" title="内联重命名">
                    <svg class="ico" style="width:11px;height:11px" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
                  </button>
                  <button class="mini-btn del" data-cact="remove" data-proj="${esc(p.id)}" data-chat="${esc(c.chatId)}" title="移出此项目（不删原对话）">×</button>
                </div>
              </div>
            `;
            }).join("")}
          </div>` : ""}
        </div>
      `);
    }

    treeEl.innerHTML = `<div class="active-pill" id="activePill"></div>` + (htmlParts.join("") || '<div class="empty-box" style="padding:18px">没有匹配项</div>');
    bindTreeEvents();
    positionActivePill(true);
  }

  function bindTreeEvents() {
    treeEl.querySelectorAll("[data-action]").forEach((el) => {
      el.addEventListener("click", async (ev) => {
        const act = el.dataset.action;
        const pid = el.dataset.proj;
        if (act !== "activate") ev.stopPropagation();
        const proj = state.projects.find((p) => p.id === pid);
        if (!proj) return;

        if (act === "toggle") {
          const r = await hubFetch("/api/projects/update", "POST", { id: pid, collapsed: !proj.collapsed });
          syncHubStateFromResp(r);
        } else if (act === "activate") {
          pulseEmblem();
          const r = await hubFetch("/api/projects/active", "POST", { id: pid });
          if (syncHubStateFromResp(r)) {
            if (proj.path) showToast(`工作区已切换至：${proj.name}`);
          }
        } else if (act === "newchat") {
          await startNewChatInProject(proj);
        } else if (act === "openfolder") {
          const r = await hubFetch("/api/projects/open-folder", "POST", { id: pid });
          if (!r.ok) showToast("打开文件夹失败：" + (r.error || ""));
        } else if (act === "edit") {
          openEditModal(proj);
        }
      });
    });

    treeEl.querySelectorAll("[data-focus-task]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        focusTaskInHud(btn.dataset.focusTask || "");
      });
    });

    // Inline chat title input events (Enter save, Esc cancel, blur save)
    treeEl.querySelectorAll(".chat-inline-inp").forEach((inp) => {
      let finished = false;
      const pid = inp.dataset.inlineProj || "";
      const cid = inp.dataset.inlineChat || "";
      const proj = state.projects.find((p) => p.id === pid);
      const chat = proj ? (proj.chats || []).find((c) => c.chatId === cid) : null;
      const commit = async (save) => {
        if (finished) return;
        finished = true;
        const next = (inp.value || "").trim();
        editingChatKey = "";
        if (save && chat && next && next !== chat.title) {
          const r = await hubFetch("/api/projects/chat/assign", "POST", {
            projectId: pid,
            chatId: cid,
            title: next,
            titleSource: "user",
            titleLocked: true,
            url: chat.url,
            activate: false
          });
          if (syncHubStateFromResp(r)) {
            showToast("已重命名（已锁定，不会被自动覆盖）");
            return;
          }
        }
        renderTree();
      };
      inp.addEventListener("click", (ev) => ev.stopPropagation());
      inp.addEventListener("keydown", (ev) => {
        ev.stopPropagation();
        if (ev.key === "Enter") { ev.preventDefault(); commit(true); }
        else if (ev.key === "Escape") { ev.preventDefault(); commit(false); }
      });
      inp.addEventListener("blur", () => commit(true));
      setTimeout(() => { inp.focus(); inp.select(); }, 10);
    });

    // Chat click + double-click inline rename + action buttons + Drag & Drop between folders!
    treeEl.querySelectorAll(".chat-row").forEach((row) => {
      row.addEventListener("click", async (ev) => {
        if (ev.target.closest("[data-cact]") || ev.target.closest(".chat-inline-inp")) return;
        const pid = row.dataset.proj;
        const url = row.dataset.url;
        const cid = row.dataset.chat || "";
        if (cid && nativeChatState[cid]) {
          nativeChatState[cid].unreadDone = false;
        }
        const targetUrl = cid
          ? `https://gemini.google.com${getAccountPrefix()}/app/${cid}`
          : url;
        if (pid && pid !== state.activeProjectId) {
          const ar = await hubFetch("/api/projects/active", "POST", { id: pid });
          syncHubStateFromResp(ar);
        }
        if (targetUrl) {
          navigateGeminiTo(targetUrl);
        }
      });

      row.addEventListener("dblclick", (ev) => {
        if (ev.target.closest("[data-cact]") || ev.target.closest(".chat-inline-inp")) return;
        ev.stopPropagation();
        const pid = row.dataset.proj || "";
        const cid = row.dataset.chat || "";
        if (pid && cid) {
          editingChatKey = `${pid}::${cid}`;
          renderTree();
        }
      });

      row.addEventListener("dragstart", (ev) => {
        draggingChatId = row.dataset.chat || "";
        ev.dataTransfer?.setData("text/plain", draggingChatId);
      });
    });

    treeEl.querySelectorAll(".proj").forEach((pEl) => {
      pEl.addEventListener("dragover", (ev) => {
        if (!draggingChatId) return;
        ev.preventDefault();
        pEl.classList.add("dragover");
      });
      pEl.addEventListener("dragleave", () => pEl.classList.remove("dragover"));
      pEl.addEventListener("drop", async (ev) => {
        ev.preventDefault();
        pEl.classList.remove("dragover");
        const targetPid = pEl.dataset.proj;
        if (!draggingChatId || !targetPid) return;
        const cid = draggingChatId;
        draggingChatId = "";
        let chatObj = null;
        for (const pr of state.projects) {
          const found = (pr.chats || []).find((c) => c.chatId === cid);
          if (found) { chatObj = found; break; }
        }
        if (!chatObj) return;
        const r = await hubFetch("/api/projects/chat/assign", "POST", {
          projectId: targetPid, chatId: cid, title: chatObj.title, url: chatObj.url
        });
        if (syncHubStateFromResp(r)) showToast("已移动对话至目标项目");
      });
    });

    treeEl.querySelectorAll("[data-cact]").forEach((btn) => {
      btn.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        const act = btn.dataset.cact;
        const pid = btn.dataset.proj;
        const cid = btn.dataset.chat;
        const proj = state.projects.find((p) => p.id === pid);
        const chat = proj ? (proj.chats || []).find((c) => c.chatId === cid) : null;
        if (!chat) return;

        if (act === "pin") {
          const r = await hubFetch("/api/projects/chat/assign", "POST", {
            projectId: pid, chatId: cid, title: chat.title, url: chat.url, pinned: !chat.pinned, activate: false
          });
          syncHubStateFromResp(r);
        } else if (act === "rename") {
          editingChatKey = `${pid}::${cid}`;
          renderTree();
        } else if (act === "unlock") {
          const nativeMap = collectNativeSidebarTitleMap();
          const found = nativeMap[cid];
          const nextTitle = (found && found.title) ? found.title : (cleanAutoTitle(chat.title).title || chat.title);
          const nextSrc = (found && found.source) ? found.source : "fallback";
          const r = await hubFetch("/api/projects/chat/assign", "POST", {
            projectId: pid, chatId: cid, title: nextTitle, titleSource: nextSrc, titleLocked: false, url: chat.url, activate: false
          });
          if (syncHubStateFromResp(r)) {
            showToast("已恢复自动同步原生标题");
          }
        } else if (act === "remove") {
          const r = await hubFetch("/api/projects/chat/remove", "POST", { projectId: pid, chatId: cid });
          if (syncHubStateFromResp(r)) showToast("已从项目移出（原对话保留）");
        }
      });
    });
  }

  function renderFooter() {
    $("onlineDot").classList.toggle("on", state.hubOnline);
    const activeProj = state.projects.find((p) => p.id === state.activeProjectId);
    if (activeProj) {
      $("handleDot").style.background = activeProj.color || "var(--accent)";
    }
    const wsEl = $("wsLine");
    if (!state.hubOnline) {
      wsEl.textContent = "本机 Hub 离线（使用本地缓存）";
      wsEl.title = "请启动 gemini-mcp-hub.exe";
    } else if (state.defaultWorkspaceDir) {
      wsEl.textContent = "工作区：" + state.defaultWorkspaceDir;
      wsEl.title = state.defaultWorkspaceDir;
    } else {
      wsEl.textContent = "本机 Hub 在线";
    }
  }

  function renderAll() {
    renderModeBar();
    renderCurrentBar();
    renderTree();
    renderFooter();
  }

  // ---------------- Project Actions & Modals ----------------
  async function startNewChatInProject(proj) {
    pulseEmblem();
    const r = await hubFetch("/api/projects/active", "POST", { id: proj.id });
    syncHubStateFromResp(r);
    setPendingNewChat(proj, { wantTaskMode: true });

    const newAppPath = `${getAccountPrefix()}/app`;
    const newAppUrl = `https://gemini.google.com${newAppPath}`;
    const trigger = findGeminiNewChatTrigger();
    if (trigger && trigger.offsetParent !== null) {
      trigger.click();
      setTimeout(() => {
        if (/(?:\/app|\/agent|\/task)\/[a-zA-Z0-9_-]{6,}/.test(location.pathname)) {
          location.href = newAppUrl;
        } else {
          tryActivateGeminiTaskMode();
          renderCurrentBar();
        }
      }, 260);
    } else if (/(?:\/app|\/agent|\/task)\/[a-zA-Z0-9_-]{6,}/.test(location.pathname)) {
      location.href = newAppUrl;
    } else {
      tryActivateGeminiTaskMode();
      renderCurrentBar();
    }
    showToast(`已开启「${proj.name}」新任务对话，发出首条消息后自动归入文件夹`);
  }

  function closeModal() {
    activeModal = null;
    modalBg.classList.remove("show");
  }

  function openCreateModal() {
    activeModal = "create";
    let pickedColor = COLORS[state.projects.length % COLORS.length];
    modalBox.innerHTML = `
      <div class="modal-hd">
        <span>新建项目文件夹</span>
        <button class="mini-btn" id="mClose">×</button>
      </div>
      <div>
        <div class="field-lbl">绑定本地文件夹（可选，绑定后自动同步工作区）</div>
        <div style="display:flex;gap:5px">
          <input class="inp" id="mPath" placeholder="例如 D:\\Projects\\my-project" />
          <button class="btn" id="mPick">浏览...</button>
        </div>
      </div>
      <div>
        <div class="field-lbl">项目名称（留空自动取文件夹名）</div>
        <input class="inp" id="mName" placeholder="例如 gemini-mcp-hub 或 日常学习" />
      </div>
      <div>
        <div class="field-lbl">标签颜色</div>
        <div class="colors" id="mColors">
          ${COLORS.map((c) => `<span class="swatch ${c === pickedColor ? "active" : ""}" data-c="${c}" style="background:${c}"></span>`).join("")}
        </div>
      </div>
      <div style="display:flex;gap:6px;justify-content:flex-end;margin-top:4px">
        <button class="btn" id="mCancel">取消</button>
        <button class="btn primary" id="mSave">创建项目</button>
      </div>
    `;
    modalBg.classList.add("show");
    $("mClose").onclick = closeModal;
    $("mCancel").onclick = closeModal;
    shadow.querySelectorAll("#mColors .swatch").forEach((sw) => {
      sw.onclick = () => {
        pickedColor = sw.dataset.c;
        shadow.querySelectorAll("#mColors .swatch").forEach((x) => x.classList.toggle("active", x === sw));
      };
    });
    $("mPick").onclick = async () => {
      $("mPick").textContent = "选择中...";
      const r = await hubFetch("/api/projects/pick-folder", "POST", {}, 95000);
      $("mPick").textContent = "浏览...";
      if (r.ok && r.data && r.data.ok && r.data.path) {
        $("mPath").value = r.data.path;
        if (!$("mName").value.trim()) $("mName").value = r.data.name || "";
      }
    };
    $("mSave").onclick = async () => {
      const name = $("mName").value.trim();
      const path = $("mPath").value.trim();
      if (!name && !path) { showToast("请填写项目名称或选择本地文件夹"); return; }
      const r = await hubFetch("/api/projects/create", "POST", { name, path, color: pickedColor, makeActive: true });
      if (syncHubStateFromResp(r)) {
        closeModal();
        showToast("项目已创建并设为活跃工作区");
      } else {
        showToast("创建失败，请确认本机 Hub 已启动");
      }
    };
  }

  function openEditModal(proj) {
    activeModal = "edit";
    editProjectId = proj.id;
    let pickedColor = proj.color || COLORS[0];
    modalBox.innerHTML = `
      <div class="modal-hd">
        <span>编辑项目</span>
        <button class="mini-btn" id="mClose">×</button>
      </div>
      <div>
        <div class="field-lbl">项目名称</div>
        <input class="inp" id="mName" value="${esc(proj.name)}" />
      </div>
      <div>
        <div class="field-lbl">绑定本地文件夹</div>
        <div style="display:flex;gap:5px">
          <input class="inp" id="mPath" value="${esc(proj.path || "")}" placeholder="可选：本地项目根目录" />
          <button class="btn" id="mPick">浏览...</button>
        </div>
        ${proj.path ? `<div style="margin-top:6px"><button class="btn" id="mOpenDir" style="height:24px;font-size:11px">在资源管理器中打开 ↗</button></div>` : ""}
      </div>
      <div>
        <div class="field-lbl">标签颜色</div>
        <div class="colors" id="mColors">
          ${COLORS.map((c) => `<span class="swatch ${c === pickedColor ? "active" : ""}" data-c="${c}" style="background:${c}"></span>`).join("")}
        </div>
      </div>
      <label style="display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer">
        <input type="checkbox" id="mPin" ${proj.pinned ? "checked" : ""} /> 置顶此项目
      </label>
      <div style="display:flex;gap:6px;justify-content:space-between;margin-top:4px">
        <button class="btn danger" id="mDel">删除项目</button>
        <div style="display:flex;gap:6px">
          <button class="btn" id="mCancel">取消</button>
          <button class="btn primary" id="mSave">保存</button>
        </div>
      </div>
    `;
    modalBg.classList.add("show");
    $("mClose").onclick = closeModal;
    $("mCancel").onclick = closeModal;
    shadow.querySelectorAll("#mColors .swatch").forEach((sw) => {
      sw.onclick = () => {
        pickedColor = sw.dataset.c;
        shadow.querySelectorAll("#mColors .swatch").forEach((x) => x.classList.toggle("active", x === sw));
      };
    });
    $("mPick").onclick = async () => {
      $("mPick").textContent = "选择中...";
      const r = await hubFetch("/api/projects/pick-folder", "POST", {}, 95000);
      $("mPick").textContent = "浏览...";
      if (r.ok && r.data && r.data.ok && r.data.path) {
        $("mPath").value = r.data.path;
      }
    };
    if ($("mOpenDir")) {
      $("mOpenDir").onclick = async () => {
        const r = await hubFetch("/api/projects/open-folder", "POST", { id: proj.id });
        if (!r.ok) showToast("打开文件夹失败：" + (r.error || ""));
      };
    }
    $("mDel").onclick = async () => {
      if (!confirm(`确定删除项目「${proj.name}」吗？（不会删除你的本地文件或 Gemini 对话）`)) return;
      const r = await hubFetch("/api/projects/delete", "POST", { id: proj.id });
      if (syncHubStateFromResp(r)) {
        closeModal();
        showToast("已删除项目分类");
      }
    };
    $("mSave").onclick = async () => {
      const r = await hubFetch("/api/projects/update", "POST", {
        id: proj.id,
        name: $("mName").value.trim() || proj.name,
        path: $("mPath").value.trim(),
        color: pickedColor,
        pinned: $("mPin").checked
      });
      if (syncHubStateFromResp(r)) {
        closeModal();
        showToast("已更新项目设置");
      }
    };
  }

  async function openDiscoverModal() {
    activeModal = "discover";
    modalBox.innerHTML = `<div class="modal-hd"><span>正在扫描本机代码/Git 项目...</span><button class="mini-btn" id="mClose">×</button></div>`;
    modalBg.classList.add("show");
    $("mClose").onclick = closeModal;

    const r = await hubFetch("/api/projects/discover", "GET");
    discoverList = (r.ok && r.data && r.data.candidates) ? r.data.candidates : [];

    modalBox.innerHTML = `
      <div class="modal-hd">
        <span>发现本机项目 (${discoverList.length})</span>
        <button class="mini-btn" id="mClose">×</button>
      </div>
      <div style="font-size:11px;color:var(--ink-2)">自动从你的允许目录里识别含 .git / go.mod / package.json / README 的文件夹：</div>
      <div style="display:flex;flex-direction:column;gap:6px;max-height:360px;overflow-y:auto" id="discWrap">
        ${discoverList.length ? discoverList.map((c, idx) => `
          <div class="cand-item">
            <div class="cand-info">
              <div class="cand-name">${esc(c.name)}</div>
              <div class="cand-path" title="${esc(c.path)}">${esc(c.path)}</div>
            </div>
            ${c.alreadyAdded
              ? '<span style="font-size:11px;color:var(--ok);font-weight:700">已添加</span>'
              : `<button class="btn primary" data-disc="${idx}">+ 导入</button>`}
          </div>
        `).join("") : '<div style="text-align:center;padding:18px;color:var(--ink-3)">未扫描到新项目，可点击「+ 项目」手动选择任意文件夹</div>'}
      </div>
      <div style="display:flex;justify-content:flex-end;gap:6px">
        <button class="btn" id="mManual">手动选择文件夹</button>
        <button class="btn" id="mDone">完成</button>
      </div>
    `;
    $("mClose").onclick = closeModal;
    $("mDone").onclick = closeModal;
    $("mManual").onclick = () => openCreateModal();
    shadow.querySelectorAll("[data-disc]").forEach((btn) => {
      btn.onclick = async () => {
        const c = discoverList[Number(btn.dataset.disc)];
        if (!c) return;
        btn.disabled = true;
        btn.textContent = "导入中...";
        const cr = await hubFetch("/api/projects/create", "POST", { name: c.name, path: c.path, makeActive: false });
        if (syncHubStateFromResp(cr)) {
          btn.outerHTML = '<span style="font-size:11px;color:var(--ok);font-weight:700">已导入</span>';
        }
      };
    });
  }

  function openScanModal() {
    if (!state.projects.length) {
      showToast("请先至少创建一个项目文件夹");
      openCreateModal();
      return;
    }
    activeModal = "scan";
    const seen = new Set();
    scannedChats = [];
    document.querySelectorAll("a[href]").forEach((a) => {
      let u;
      try { u = new URL(a.href, location.origin); } catch (e) { return; }
      if (u.origin !== location.origin) return;
      if (a.closest("#gb, [data-ogsr-up], .gb_b, .gb_A, header")) return;
      const m = u.pathname.match(/^(?:\/u\/\d+)?\/app\/([a-zA-Z0-9_-]{6,})$/);
      if (!m) return;
      const cid = m[1];
      if (seen.has(cid) || findChatOwner(cid)) return;
      seen.add(cid);
      const rawTxt = (a.textContent || "").replace(/\s+/g, " ").trim();
      let title = "";
      let titleSource = "fallback";
      if (rawTxt && !isPlaceholderOrDirtyTitle(rawTxt)) {
        title = rawTxt;
        titleSource = "native_sidebar";
      } else if (rawTxt) {
        const cl = cleanAutoTitle(rawTxt);
        if (cl.title) { title = cl.title; titleSource = cl.source; }
      }
      if (!title) title = "新对话 · " + cid.slice(0, 6);
      scannedChats.push({
        chatId: cid,
        title: title.slice(0, 80),
        titleSource,
        url: `https://gemini.google.com${getAccountPrefix()}/app/${cid}`
      });
    });

    scanTargetProjId = state.activeProjectId || state.projects[0].id;
    modalBox.innerHTML = `
      <div class="modal-hd">
        <span>导入未分类历史对话 (${scannedChats.length})</span>
        <button class="mini-btn" id="mClose">×</button>
      </div>
      <div style="font-size:11px;color:var(--ink-2)">从当前页面 Gemini 左侧列表中扫描到的未分类对话（先展开 Gemini 原生左侧历史记录可扫到更多）：</div>
      <div style="display:flex;align-items:center;gap:6px">
        <span style="font-size:11.5px;white-space:nowrap">归入项目：</span>
        <select class="sel" id="scanTargetSel">
          ${state.projects.map((p) => `<option value="${esc(p.id)}" ${p.id === scanTargetProjId ? "selected" : ""}>${esc(p.name)}</option>`).join("")}
        </select>
      </div>
      <div style="display:flex;flex-direction:column;gap:5px;max-height:300px;overflow-y:auto">
        ${scannedChats.length ? scannedChats.map((c, idx) => `
          <label class="cand-item" style="cursor:pointer">
            <input type="checkbox" class="scan-chk" data-idx="${idx}" checked />
            <div class="cand-info">
              <div class="cand-name">${esc(c.title)}</div>
              <div class="cand-path">/app/${esc(c.chatId)}</div>
            </div>
          </label>
        `).join("") : '<div style="text-align:center;padding:18px;color:var(--ink-3)">当前页面没有未分类的历史对话了（或请先点 Gemini 左上角 ☰ 展开历史列表再试）</div>'}
      </div>
      <div style="display:flex;justify-content:flex-end;gap:6px">
        <button class="btn" id="mCancel">取消</button>
        ${scannedChats.length ? '<button class="btn primary" id="mImport">一键归档所选</button>' : ""}
      </div>
    `;
    modalBg.classList.add("show");
    $("mClose").onclick = closeModal;
    $("mCancel").onclick = closeModal;
    const impBtn = $("mImport");
    if (impBtn) {
      impBtn.onclick = async () => {
        const pid = $("scanTargetSel").value;
        const items = [];
        shadow.querySelectorAll(".scan-chk:checked").forEach((chk) => {
          const c = scannedChats[Number(chk.dataset.idx)];
          if (c) items.push({ projectId: pid, chatId: c.chatId, title: c.title, titleSource: c.titleSource, url: c.url });
        });
        if (!items.length) { showToast("请至少勾选一条对话"); return; }
        const r = await hubFetch("/api/projects/chat/assign", "POST", { items });
        if (syncHubStateFromResp(r)) {
          closeModal();
          showToast(`成功归档 ${items.length} 条历史对话`);
        }
      };
    }
  }

  // ---------------- Bind Static Controls ----------------
  const addMenu = $("addMenu");
  const ctrlPop = $("ctrlPop");
  const searchBar = $("searchBar");
  const closeAddMenu = () => addMenu.classList.remove("show");
  const closeCtrlPop = () => ctrlPop?.classList.remove("show");
  const toggleCtrlPop = (ev) => {
    ev.stopPropagation();
    closeAddMenu();
    ctrlPop.classList.toggle("show");
  };
  $("btnSearchToggle").onclick = () => {
    searchOpen = !searchOpen;
    searchBar.classList.toggle("show", searchOpen);
    $("btnSearchToggle").classList.toggle("active", searchOpen);
    if (searchOpen) {
      setTimeout(() => $("searchInp").focus(), 40);
    } else if (searchQuery) {
      searchQuery = "";
      $("searchInp").value = "";
      renderTree();
    }
  };
  $("btnAddMenu").onclick = (ev) => {
    ev.stopPropagation();
    closeCtrlPop();
    addMenu.classList.toggle("show");
  };
  if ($("btnCtrlPop")) $("btnCtrlPop").onclick = toggleCtrlPop;
  if ($("btnCtrlGear")) $("btnCtrlGear").onclick = toggleCtrlPop;
  shadow.addEventListener("click", (ev) => {
    if (!ev.target.closest?.("#addMenu") && !ev.target.closest?.("#btnAddMenu")) closeAddMenu();
    if (!ev.target.closest?.("#ctrlPop") && !ev.target.closest?.("#btnCtrlPop") && !ev.target.closest?.("#btnCtrlGear")) closeCtrlPop();
  });
  shadow.querySelectorAll("#extThemeDots button").forEach((b) => {
    b.onclick = async () => {
      const t = b.dataset.t;
      state.uiTheme = t;
      applyTheme();
      await hubFetch("/api/policy", "POST", { uiTheme: t });
      const meta = THEME_LIST.find((x) => x.id === t);
      showToast(meta ? `已切换至「${meta.name}」` : "主题已同步至所有界面");
    };
  });
  if ($("brandEmblem")) {
    $("brandEmblem").onclick = async () => {
      const idx = THEME_LIST.findIndex((x) => x.id === state.uiTheme);
      const next = THEME_LIST[(idx + 1) % THEME_LIST.length];
      state.uiTheme = next.id;
      applyTheme();
      await hubFetch("/api/policy", "POST", { uiTheme: next.id });
      showToast(`已切换至「${next.name}」`);
    };
  }

  $("btnCollapse").onclick = () => { closeAddMenu(); prefs.open = false; applyLayout(); };
  $("btnDock").onclick = () => {
    prefs.dockPush = !prefs.dockPush;
    applyLayout();
    showToast(prefs.dockPush ? "已切为停靠推挤模式" : "已切为悬浮覆盖模式");
  };
  if ($("btnPopLock")) $("btnPopLock").onclick = toggleWorkspaceLock;
  $("btnNewProj").onclick = () => { closeAddMenu(); openCreateModal(); };
  $("btnDiscover").onclick = () => { closeAddMenu(); openDiscoverModal(); };
  $("btnScan").onclick = () => { closeAddMenu(); openScanModal(); };
  if ($("btnSyncTitles")) {
    $("btnSyncTitles").onclick = () => { closeAddMenu(); syncNativeTitlesToHub(true); };
  }
  $("searchInp").oninput = (ev) => { searchQuery = ev.target.value || ""; renderTree(); };
  $("searchInp").onkeydown = (ev) => {
    if (ev.key === "Escape") {
      searchQuery = "";
      $("searchInp").value = "";
      searchOpen = false;
      searchBar.classList.remove("show");
      $("btnSearchToggle").classList.remove("active");
      renderTree();
    }
  };
  shadow.querySelectorAll("#modeSeg button").forEach((b) => {
    b.onclick = () => setExecutionMode(b.dataset.mode);
  });
  // Keep the popup and the editor selection alive when retrying a pending @.
  $("gmhPair").onmousedown=ev=>ev.preventDefault();
  $("gmhPair").onclick=preparePair;
  // A connection lives in this document only. Never forward earlier turns.
  let deskLink=null;
  const deskButton=$("gmhLink");
  function deskRequest(c,action,fields={}){
    return hubFetch("/api/workbench/chat-link","POST",{root:c.root,key:c.key,action,...fields});
  }
  function disconnectDesk(c,message=""){
    if(!c || c!==deskLink)return;
    deskLink=null;clearTimeout(c.timer);
    deskButton.textContent="连接工作台";
    deskButton.classList.remove("primary");
    void deskRequest(c,"close");
    if(message)showToast(message);
  }
  deskButton.onclick=async event=>{
    if(!event.isTrusted)return;
    if(deskLink){disconnectDesk(deskLink,"已断开，已发送的任务仍由 Gemini 处理");return}
    await bindDesk(false);
  };
  async function bindDesk(managed){
    if(deskButton.disabled||deskLink)return;
    if(!workflowWorkspace || !pairEditor())return showToast("请先连接 Hub 并打开 Gemini 输入框");
    const page=detectCurrentChat();
    const c={root:workflowWorkspace,path:location.pathname,account:getAccountPrefix(),blank:!page.chatId&&!lastUserQuery(),active:null};
    deskButton.disabled=true;
    try{
      const label=page.chatId?((page.title||"当前对话").slice(0,65)+" · "+page.chatId.slice(-6)):"当前新对话";
      const r=await deskRequest(c,"bind",{label});
      if(!r?.ok || !r.data?.key)return showToast(r?.error||"请先启动新版工作台");
      c.managed=managed;
      c.key=r.data.key;deskLink=c;
      if(c.path!==location.pathname || c.root!==workflowWorkspace)return disconnectDesk(c,"页面已变化，请重新连接");
      deskButton.textContent="工作台已连接 · 断开";
      deskButton.classList.add("primary");
      showToast("只同步从工作台发起的消息和对应回复");
      void pollDesk(c);
    }finally{deskButton.disabled=false}
  };
  window.addEventListener("pagehide",()=>disconnectDesk(deskLink));
  const deskPlain=t=>String(t||"").replace(/[\s\u200b\ufeff]/g,"");
  function deskSame(c){
    return deskLink===c && c.root===workflowWorkspace && c.path===location.pathname && getAccountPrefix()===c.account;
  }
  function deskCanSend(c,ed){
    if(!deskSame(c)||!ed||ed!==pairEditor()||preparingPair||replyBusy()||continuation||
       wfState.pendingChoices?.length||[...document.querySelectorAll('[role=dialog],[aria-modal=true]')].some(isDomElemReady))
      throw Error("网页正在处理其他操作或已切换，请检查后再发");
    const box=ed.closest('input-area-v2,input-area,fieldset,form,[data-test-id="input-area"]');
    if(!box||box.querySelector('[data-test-id*="attachment-preview"],[class*="file-preview"],[class*="upload-chip"]')||
       [...box.querySelectorAll("input[type=file]")].some(el=>el.files?.length)||ed.querySelector("img"))
      throw Error("发送区域不明确或有附件，未发送");
    return box;
  }
  const deskChips='[contenteditable=false],[data-mention],[class*="mention"],[class*="chip"],[data-blot-name],gem-chip,mat-chip';
  function deskEmptyTask(ed){
    const copy=ed.cloneNode(true);
    for(const chip of copy.querySelectorAll(deskChips)){
      if(!copy.contains(chip))continue;
      if(!hubPair.some(name=>pairNameMatches(chip,name)))return false;
      chip.remove();
    }
    return !pairText(copy).replace(/进度请传 chat_id=gh-[a-f0-9]{16}。/,"").trim();
  }
  function deskSendButton(box){
    const buttons=[...box.querySelectorAll("button")].filter(b=>isDomElemReady(b)&&isElemEnabled(b)&&
      !/停止|Stop/i.test(b.getAttribute("aria-label")||"") &&
      (b.dataset.testId==="send-button"|| /^(发送|发送消息|发送提示|Send|Send message|Submit prompt)$/i.test(b.getAttribute("aria-label")||"")));
    return buttons.length===1?buttons[0]:null;
  }
  async function startDeskTurn(c,j){
    const ed=pairEditor(),task=j.mode==="task",before=lastUserQuery();
    deskCanSend(c,ed);
    if(task){
      if(!deskEmptyTask(ed))throw Error("Gemini 有草稿，未覆盖，请先处理网页输入框");
      if(!hubPair.every(n=>chipPresent(ed,n))){
        if(taskToggle()&&!isGeminiTaskModeActive())throw Error("请先在 Gemini 网页选择「任务」模式");
        await preparePair(()=>deskSame(c)&&before===lastUserQuery());
      }
      if(!hubPair.every(n=>chipPresent(ed,n))||!deskEmptyTask(ed))throw Error("未确认双 @，请在网页核对标签，未发送");
    }else if(!resumeEditor())throw Error("Gemini 有草稿或附件，未覆盖，请先处理网页输入框");
    const box=deskCanSend(c,ed);
    if(before!==lastUserQuery())throw Error("网页有新消息，未发送");
    const prefix=deskPlain(ed.textContent);
    insertEnd(ed,(task?" ":"")+j.text);
    const unchanged=()=>deskSame(c)&&before===lastUserQuery()&&deskPlain(ed.textContent)===prefix+deskPlain(j.text)&&
        (task?hubPair.every(n=>chipPresent(ed,n)):!ed.querySelector(deskChips));
    for(let n=0;n<20;n++){
      await sleepMs(100);
      if(!unchanged())throw Error("输入内容与原文不符，请检查网页草稿，未点击发送");
      if(deskSendButton(box))break;
    }
    if(!deskSendButton(box))throw Error("未找到唯一可用的发送按钮，请检查网页草稿");
    const claim=await deskRequest(c,"update",{seq:j.seq,state:"clicking"});
    if(!claim?.ok||!unchanged()||deskCanSend(c,ed)!==box)throw Error("连接或草稿发生变化，未点击发送");
    const send=deskSendButton(box);
    if(!send)throw Error("发送按钮不可用，已保留草稿");
    c.active={...j,before,start:Date.now(),answer:"",changed:0,loc:c.path};
    send.click();
  }
  async function observeDeskTurn(c){
    const a=c.active, user=lastUserQuery();
    if(!a)return;
    if(!a.user){
      if(Date.now()-a.start>20000)throw Error("无法确认是否已发送，请先核对网页，不会重发");
      if(!user||user===a.before||!deskPlain(user.textContent).includes(deskPlain(a.text)))return;
      a.user=user;
    }
    if(a.user!==user)return disconnectDesk(c,"网页已开始其他对话，工作台已断开");
    if(!deskSame(c)){
      if(!c.blank||!detectCurrentChat().chatId||c.account!==getAccountPrefix()||c.root!==workflowWorkspace)
        return disconnectDesk(c,"对话已切换，工作台已断开");
      c.path=location.pathname;c.blank=false;
    }
    const update=(state,reply)=>deskRequest(c,"update",{seq:a.seq,state,reply});
    if(!a.sent){
      const result=await update("sent");
      if(result?.ok)a.sent=true;
      else if(result?.status===409)throw Error("发送结果待核对，请查看网页");
      return;
    }
    const reply=replyAfter(user);
    if(!reply)return;
    const parts=[...reply.querySelectorAll("message-content .markdown, .markdown, [data-test-id=model-response-text]")].filter(n=>
      isDomElemReady(n)&&!n.closest('model-thoughts,[data-test-id*="thought"],[class*="thinking"]'));
    const nodes=parts.filter(n=>!parts.some(p=>p!==n&&p.contains(n)));
    const body=nodes.length?nodes.map(n=>n.innerText).join("\n"):reply.querySelector("message-content")?.innerText ||
      (!reply.children.length?reply.innerText:"");
    if(!body.trim())return;
    const answer=body.length>36000?body.slice(0,36000)+"\n… 完整回复请看 Gemini 网页":body.trim();
    if(answer!==a.answer){a.answer=answer;a.changed=Date.now()}
    const done=!replyBusy()&&!reply.querySelector('[aria-busy=true]')&&Date.now()-a.changed>3200;
    if(!done&&answer===a.last)return;
    const result=await update(done?"done":"reply",answer);
    if(result?.ok){a.last=answer;if(done)c.active=null}
    else if(result?.status===409)c.active=null;
  }
  // Only numeric values explicitly labelled "remaining" in a visible usage panel.
  function deskUsage(c){
    if(Date.now()-(c.checkedUsage||0)<4000)return;
    c.checkedUsage=Date.now();
    for(const pane of document.querySelectorAll('[role=dialog],mat-dialog-container,[data-test-id*="usage-limit"],[class*="usage-limit"]')){
      if(!isDomElemReady(pane)||pane.closest('user-query,model-response,input-area-v2'))continue;
      const title=(pane.innerText||"").trim();
      if(!/使用限额|使用量限制|使用上限|用量限制|使用情况|usage limits|usage & limits/i.test(title.slice(0,120)))continue;
      const usage={};
      let key="";
      for(const line of title.split("\n")){
        if(/5\s*(小时|hour)|five.hour/i.test(line))key="five";
        else if(/每周|周限额|周配额|weekly/i.test(line))key="week";
        if(!key)continue;
        const m=line.match(/(?:剩余|还剩|remaining)\s*[:：]?\s*(\d{1,3})\s*%|(\d{1,3})\s*%\s*(?:remaining|left|剩余)/i);
        if(m){usage[key]=Number(m[1]||m[2]);key=""}
      }
      if(Object.keys(usage).length)return usage;
    }
  }
  async function pollDesk(c){
    c.timer=0;
    if(deskLink!==c)return;
    try{
      if(!deskSame(c)&&!(c.active&&c.blank&&c.root===workflowWorkspace&&getAccountPrefix()===c.account))
        return disconnectDesk(c,"对话或项目已切换，工作台已断开");
      const r=await deskRequest(c,"poll",{usage:deskUsage(c)});
      if(!r?.ok){
        if(r?.status===409)return disconnectDesk(c);
        return;
      }
      const job=r.data?.job;
      if(job)c.active={seq:job.seq};
      if(job)await startDeskTurn(c,job);
      else if(c.active)await observeDeskTurn(c);
    }catch(err){
      const seq=c.active?.seq;c.active=null;
      if(seq)await deskRequest(c,"update",{seq,state:"error",error:String(err.message||"请检查 Gemini 网页").slice(0,240)});
    }finally{
      if(deskLink===c)c.timer=setTimeout(()=>pollDesk(c),c.active?600:1100);
    }
  }
  // Direct web chat end
  chrome.runtime.onMessage.addListener((msg,sender,respond)=>{
    if(msg?.type==="gmh_wake_owned"&&sender.id===chrome.runtime.id&&!sender.tab){
      if(deskLink?.managed&&deskLink.timer){clearTimeout(deskLink.timer);void pollDesk(deskLink)}
      respond({ok:true});return
    }
    if(msg?.type!=="gmh_connect_owned"||sender.id!==chrome.runtime.id||sender.tab)return false;
    if(deskLink){respond({ok:!!deskLink.managed,note:"已连接其他会话，请先断开"});return}
    if(!workflowWorkspace||!pairEditor()||deskButton.disabled){respond({ok:false});return}
    if(document.querySelector('a[href*="accounts.google.com/ServiceLogin"],a[href*="accounts.google.com/SignIn"]')){
      respond({note:"请在专用窗口登录 Google"});return
    }
    if(msg.restore&&(lastUserQuery()||detectCurrentChat().chatId||!resumeEditor())){
      respond({note:"请先在专用窗口核对已有对话，再点连接"});return
    }
    bindDesk(true).then(()=>respond(deskLink?.managed?{ok:true}:{note:"请确认 Hub 在线且没有其他对话占用连接"}),()=>respond({note:"连接失败，请打开窗口核对"}));
    return true;
  });
  $("gmhPickup").onmousedown=ev=>ev.preventDefault();
  $("gmhPickup").onclick=async()=>{
    const ed=pairEditor(), route=location.pathname, root=workflowWorkspace;
    if(!ed || preparingPair || !root) return showToast("请先打开任务输入框");
    if(pairText(ed) && !hubPair.every(name=>chipPresent(ed,name))) return showToast("已保留草稿，请先打开空白任务或完成双 @");
    const button=$("gmhPickup");
    button.disabled=true;
    try {
      if(!hubPair.every(name=>chipPresent(ed,name))) await preparePair();
      if(!hubPair.every(name=>chipPresent(ed,name)) || route!==location.pathname || ed!==pairEditor() || root!==workflowWorkspace) return;
      const clone=ed.cloneNode(true);
      clone.querySelectorAll('[contenteditable=false],[data-mention],[class*="mention"],[class*="chip"],[data-blot-name],gem-chip,mat-chip').forEach(el=>el.remove());
      if(pairText(clone).replace(/进度请传 chat_id=gh-[a-f0-9]{16}。/,"").trim()) return showToast("已保留草稿，请用空白任务接收");
      const before=ed.textContent;
      const r=await hubFetch("/api/workbench/pickup","POST",{root});
      if(!r?.ok || !r.data?.text) return showToast("暂存任务不可用，请回工作台重新暂存");
      if(route!==location.pathname || ed!==pairEditor() || ed.textContent!==before || root!==workflowWorkspace) return showToast("输入框有变化，未填入。请从工作台重新暂存");
      insertEnd(ed," "+r.data.text);
      showToast("任务已填入，请核对技能和任务后自行发送");
    } catch {showToast("未完成填入，可在工作台复制任务");}
    finally {button.disabled=false;}
  };
  $("gmhBind").onchange=bindSelectedTask;
  if ($("btnAutoApprove")) {
    $("btnAutoApprove").onclick = toggleAutoApproveWeb;
  }
  const openLivePanel = () => {
    closeCtrlPop();
    chrome.runtime.sendMessage({ type: "open_sidepanel" }, (res) => {
      if (!res || !res.ok) {
        window.open("http://127.0.0.1:28791/live", "gemini_live_big", "width=1200,height=840");
      }
    });
  };
  $("btnOpenLive").onclick = openLivePanel;
  if ($("btnOpenLivePop")) $("btnOpenLivePop").onclick = openLivePanel;
  modalBg.addEventListener("click", (ev) => {
    if (ev.target === modalBg) closeModal();
  });

  // Draggable + clickable collapsed handle (mouse & touch friendly!)
  let hDrag = null;
  const onHandleStart = (clientY) => {
    hDrag = { startY: clientY, startTop: prefs.handleTop || 42, moved: false };
  };
  const onHandleMove = (clientY) => {
    if (!hDrag) return;
    if (Math.abs(clientY - hDrag.startY) > 6) hDrag.moved = true;
    if (hDrag.moved) {
      const pct = Math.min(82, Math.max(16, (clientY / window.innerHeight) * 100));
      prefs.handleTop = Math.round(pct);
      handleEl.style.top = prefs.handleTop + "%";
    }
  };
  const onHandleEnd = () => {
    if (!hDrag) return;
    const wasDrag = hDrag.moved;
    hDrag = null;
    if (!wasDrag) {
      prefs.open = true;
      applyLayout();
    } else {
      storageSet({ [PREFS_KEY]: prefs });
    }
  };
  handleEl.addEventListener("mousedown", (ev) => { onHandleStart(ev.clientY); });
  window.addEventListener("mousemove", (ev) => { if (hDrag) onHandleMove(ev.clientY); });
  window.addEventListener("mouseup", () => { if (hDrag) onHandleEnd(); });
  handleEl.addEventListener("touchstart", (ev) => { if (ev.touches[0]) onHandleStart(ev.touches[0].clientY); }, { passive: true });
  handleEl.addEventListener("touchmove", (ev) => { if (hDrag && ev.touches[0]) { ev.preventDefault(); onHandleMove(ev.touches[0].clientY); } }, { passive: false });
  handleEl.addEventListener("touchend", () => { if (hDrag) onHandleEnd(); });

  // Keyboard shortcut: Alt+P inside Gemini page + Chrome command Alt+Shift+P
  window.addEventListener("keydown", (ev) => {
    if (ev.altKey && !ev.ctrlKey && !ev.metaKey && ev.key.toLowerCase() === "p") {
      ev.preventDefault();
      prefs.open = !prefs.open;
      applyLayout();
    }
  });
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === "toggle_project_sidebar") {
      prefs.open = !prefs.open;
      applyLayout();
    }
  });

  // ---------------- SPA URL Watcher & Auto-Filing New Chats ----------------
  let lastCheckedPath = "";
  let lastFiledChatTitle = "";
  async function checkUrlAndAutoFile() {
    applyTheme();
    const nativeScan = scanNativeSidebarState();
    const detected = detectCurrentChat();
    const changed = detected.chatId !== currentChat.chatId || detected.title !== currentChat.title;
    const routeChanged = detected.chatId !== currentChat.chatId || location.pathname !== lastCheckedPath;
    if (routeChanged) cancelContinuation();
    currentChat = detected;
    if (learnChatReference() || routeChanged) {
      selectedTaskId = "";
      refreshBindingMenu();
      renderWorkflowDock();
      lastCheckedPath = location.pathname;
    }

    if (detected.chatId) {

      const pending = getPendingNewChat();
      if (pending && !findChatOwner(detected.chatId)) {
        // Automatically bind newly created chat into the project user clicked '+' on!
        const r = await hubFetch("/api/projects/chat/assign", "POST", {
          projectId: pending.projectId,
          chatId: detected.chatId,
          title: detected.title,
          titleSource: detected.titleSource || "fallback",
          url: detected.url
        });
        if (syncHubStateFromResp(r)) {
          setPendingNewChat(null);
          lastFiledChatTitle = detected.title;
          showToast(`已自动将新对话归档至「${pending.projectName}」`);
          return;
        }
      }

      // If the user opened/switched to a chat belonging to a project, auto-sync that project's local workspace!
      const owner = findChatOwner(detected.chatId);
      if (owner && owner.id !== state.activeProjectId && owner.path) {
        const ar = await hubFetch("/api/projects/active", "POST", { id: owner.id });
        if (syncHubStateFromResp(ar)) {
          showToast(`工作区已联动至「${owner.name}」`);
        }
      }

      // Continuously upgrade unlocked auto-titles whenever Gemini finishes generating a cleaner/higher-priority title!
      if (owner && detected.title && detected.titleSource !== "fallback" && detected.title !== lastFiledChatTitle) {
        const existing = (owner.chats || []).find((c) => c.chatId === detected.chatId);
        if (existing && !existing.titleLocked && existing.titleSource !== "user") {
          const curDirty = isPlaceholderOrDirtyTitle(existing.title);
          const curRank = existing.titleSource === "native_sidebar" ? 4 : (existing.titleSource === "progress" ? 3 : (existing.titleSource === "cleaned_prompt" ? 2 : 1));
          const newRank = detected.titleSource === "native_sidebar" ? 4 : 2;
          if ((curDirty || newRank >= curRank) && existing.title !== detected.title) {
            lastFiledChatTitle = detected.title;
            const r = await hubFetch("/api/projects/chat/sync-titles", "POST", {
              updates: [{ chatId: detected.chatId, title: detected.title, titleSource: detected.titleSource }]
            });
            if (r && r.ok && r.data && r.data.updatedCount > 0) {
              syncHubStateFromResp(r);
              return;
            }
          }
        }
      }
    }

    // Periodically self-heal any unlocked legacy/dirty chat titles from visible Gemini native sidebar links
    const nowTs = Date.now();
    if (nowTs - lastTitleSyncAt > 3500 && !editingChatKey) {
      lastTitleSyncAt = nowTs;
      syncNativeTitlesToHub(false);
    }

    if (nativeScan.stateChanged && !editingChatKey) {
      renderTree();
      const hasFocusedInput = shadow.activeElement && shadow.activeElement.classList?.contains("wf-custom-inp");
      if (!hasFocusedInput) renderWorkflowDock();
    } else if ((changed || location.pathname !== lastCheckedPath) && !editingChatKey) {
      lastCheckedPath = location.pathname;
      renderCurrentBar();
      renderTree();
    } else if (Object.values(nativeChatState).some((st) => st && st.running)) {
      // Tick elapsed seconds smoothly for native-live HUD cards without rebuilding DOM
      const curList = getActiveTasksList();
      const cur = curList.find((t) => getTaskId(t) === selectedTaskId) || curList[0];
      refreshProgressTime($("wfProgHost"),cur);
      const el = shadow.querySelector(".wf-elapsed-val");
      if (el && cur && cur.nativeLive) {
        el.textContent = fmtShortSec(cur.elapsedMs);
      }
    }
  }

  // ---------------- Init ----------------
  (async () => {
    const saved = await storageGet([PREFS_KEY, CACHE_KEY]);
    if (saved[PREFS_KEY]) {
      prefs = Object.assign(prefs, saved[PREFS_KEY]);
      delete prefs.autoHighThinking; // Retire the legacy browser preference.
    }
    if (saved[CACHE_KEY] && Array.isArray(saved[CACHE_KEY].projects)) {
      state.projects = saved[CACHE_KEY].projects;
      state.activeProjectId = saved[CACHE_KEY].activeProjectId || "";
      state.defaultWorkspaceDir = saved[CACHE_KEY].defaultWorkspaceDir || "";
    }
    applyTheme();
    applyLayout();
    startAmbientStrip();
    currentChat = detectCurrentChat();
    renderAll();

    await loadProjects();
    await checkUrlAndAutoFile();
    await pollWorkflowUI();

    const initPending = getPendingNewChat();
    if (initPending && initPending.wantTaskMode && !currentChat.chatId) {
      tryActivateGeminiTaskMode();
    }

    window.addEventListener("popstate", () => { setTimeout(checkUrlAndAutoFile, 120); });
    setInterval(checkUrlAndAutoFile, 550);
    setInterval(pollWorkflowUI, 1200);
    setInterval(loadProjects, 8000);
  })();
})();
