const HUB_BASE = "http://127.0.0.1:28791";
// Dedicated Gemini popup. Never search for or manipulate the user's other tabs.
const ownedKey="gmhManagedWindow",resumeKey="gmhResumeWindow";
let ownerQueue=Promise.resolve();
async function ownedPopup(){
 const ref=(await chrome.storage.session.get(ownedKey))[ownedKey];
 if(!ref)return null;
 try{
  const w=await chrome.windows.get(ref.wid,{populate:true});
  if(w.type==="popup"&&w.tabs?.length===1&&w.tabs[0].id===ref.tid)return ref;
 }catch{}
 await chrome.storage.session.remove(ownedKey);
 return null;
}
async function openOwned(background){
 const win=await chrome.windows.create({type:"popup",url:"https://gemini.google.com/app",...(background?{state:"minimized",focused:false}:{width:1080,height:790,focused:true})});
 const ref={wid:win.id,tid:win.tabs[0].id};
 await chrome.storage.session.set({[ownedKey]:ref});
 await chrome.tabs.update(ref.tid,{autoDiscardable:false}).catch(()=>{});
 return ref;
}
async function managePopup(action){
 let ref=await ownedPopup();
 if(action==="wake"){
  if(ref)await chrome.tabs.sendMessage(ref.tid,{type:"gmh_wake_owned"}).catch(()=>{});
  return {};
 }
 const enabled=!!(await chrome.storage.local.get(resumeKey))[resumeKey];
 if(action==="pause"){
  await chrome.storage.local.set({[resumeKey]:false});return {state:"idle"};
 }
 if(action==="restore"&&!enabled)return {state:ref?"waiting":"idle"};
 if(action==="show"){
  if(!ref)await openOwned(false);
  else await chrome.windows.update(ref.wid,{state:"normal",focused:true});
  return {state:"waiting"};
 }
 if(!ref&&action==="restore")ref=await openOwned(true);
 if(!ref)return {state:"idle",note:"请先打开登录窗口"};
 if(action==="hide"){await chrome.windows.update(ref.wid,{state:"minimized"});return {state:"ready"}}
 for(let i=0;i<12;i++){
  let r;
  try{r=await chrome.tabs.sendMessage(ref.tid,{type:"gmh_connect_owned",restore:action==="restore"})}catch{}
  if(r?.ok){
   if((await ownedPopup())?.tid!==ref.tid)break;
   await chrome.storage.local.set({[resumeKey]:true});
   await chrome.windows.update(ref.wid,{state:"minimized"});
   return {state:"ready"};
  }
  if(r?.note)return {state:"waiting",note:r.note};
  await new Promise(resolve=>setTimeout(resolve,650));
 }
 return {state:"waiting",note:"请打开专用窗口，完成 Google 登录并等输入框出现后再连接"};
}
chrome.runtime.onMessage.addListener((msg,sender,respond)=>{
 if(msg?.type!=="gmh_popup"||sender.url!==HUB_BASE+"/workbench"||sender.frameId!==0||
    !["restore","show","connect","hide","pause","wake"].includes(msg.action))return false;
 ownerQueue=ownerQueue.then(()=>managePopup(msg.action)).then(respond,()=>respond({state:"waiting",note:"窗口未就绪，请重新打开 Gemini"}));
 return true;
});

chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch(() => {});

chrome.commands.onCommand.addListener(async (command) => {
  if (command === "toggle_projects_sidebar") {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab && tab.id) {
        chrome.tabs.sendMessage(tab.id, { type: "toggle_project_sidebar" }).catch(() => {});
      }
    } catch (e) {}
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;

  if (msg.type === "hub_fetch") {
    const path = String(msg.path || "");
    if (!path.startsWith("/")) {
      sendResponse({ ok: false, error: "invalid path" });
      return false;
    }
    const opts = {
      method: msg.method || "GET",
      cache: "no-store",
      headers: {}
    };
    if (msg.body !== undefined) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = typeof msg.body === "string" ? msg.body : JSON.stringify(msg.body);
    }
    const ctrl = new AbortController();
    const timeoutMs = msg.timeoutMs || 6000;
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    opts.signal = ctrl.signal;

    fetch(HUB_BASE + path, opts)
      .then(async (resp) => {
        clearTimeout(timer);
        const text = await resp.text();
        let data = null;
        try { data = JSON.parse(text); } catch (e) { data = { raw: text }; }
        sendResponse({ ok: resp.ok, status: resp.status, data, error: resp.ok ? "" : text });
      })
      .catch((err) => {
        clearTimeout(timer);
        sendResponse({ ok: false, status: 0, error: String(err && err.message ? err.message : err) });
      });
    return true; // keep channel open for async response
  }

  if (msg.type === "open_sidepanel") {
    const winId = sender && sender.tab ? sender.tab.windowId : undefined;
    if (winId && chrome.sidePanel && chrome.sidePanel.open) {
      chrome.sidePanel.open({ windowId: winId })
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }
    sendResponse({ ok: false, error: "sidePanel.open unavailable" });
    return false;
  }

  return false;
});
