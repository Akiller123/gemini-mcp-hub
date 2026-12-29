// Load the full sidebar using isolated local storage and no network calls.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const source = fs.readFileSync("chrome-extension/content.js", "utf8");
assert.doesNotMatch(source, /ensureHighThinkingLevel|__gmhThinking|bard-mode-menu-button|thinking-level-option|gmhLevelCheck|btnAutoHigh/);
fs.writeFileSync(process.argv[2], `<!doctype html><meta charset="utf-8"><body>
<div><button>对话</button><gem-segmented-button data-value="40" aria-checked="false"><button id=task>任务</button></gem-segmented-button></div>
<button data-test-id="bard-mode-menu-button" id=model>Neon</button>
<div data-test-id="thinking-level-list" hidden><button data-test-id="thinking-level-option" id=high>High</button></div>
<div class="ql-editor" contenteditable=true>草稿</div>
<script>
let modelEvents=0, taskEvents=0, savedPrefs=null, failure="";
window.addEventListener("error",e=>failure=e.message);
window.addEventListener("unhandledrejection",e=>failure=String(e.reason));
const model=document.getElementById("model"),task=document.getElementById("task");
for (const type of ["click","pointerdown","mouseover","focus"]) {
  for(const btn of [model,document.getElementById("high")])btn.addEventListener(type,()=>modelEvents++);
}
model.onclick=()=>document.querySelector("[data-test-id=thinking-level-list]").hidden=false;
task.onclick=()=>{taskEvents++;task.parentElement.setAttribute("aria-checked","true")};
sessionStorage.setItem("gmh_pending_project_v1",JSON.stringify({projectId:"fixture",wantTaskMode:true,ts:Date.now()}));
const chrome={
 storage:{local:{get:(keys,cb)=>cb({gmh_sidebar_prefs_v1:{autoHighThinking:true}}),
 set:o=>{if(o.gmh_sidebar_prefs_v1)savedPrefs=o.gmh_sidebar_prefs_v1}}},
 runtime:{getURL:()=>"data:,",sendMessage:(_,cb)=>cb?.({ok:false}),onMessage:{addListener(){}}}
};
${source}
setTimeout(()=>{
 const root=document.getElementById("gmh-project-sidebar-host")?.shadowRoot;
 const ok=root?.getElementById("gmhPair") && !root?.getElementById("gmhLevel") &&
     !root?.getElementById("btnAutoHigh") && savedPrefs && !("autoHighThinking" in savedPrefs) &&
     taskEvents===1 && !modelEvents && !window.__gmhThinking && document.querySelector(".ql-editor").textContent==="草稿";
 document.body.dataset.check=failure || (ok?"passed":"task "+taskEvents+" model "+modelEvents+" prefs "+!!savedPrefs);
},3800);
</script>`);