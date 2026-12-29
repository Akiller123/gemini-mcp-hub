const s=require('node:fs').readFileSync("chrome-extension/content.js","utf8");
function take(start,end){const i=s.indexOf(start),j=s.indexOf(end,i);if(i<0||j<0)throw Error(start); return s.slice(i,j)}
const js=[
 "",
 take("  // Progress is local","  function getProjectChatStatusCounts"),
 take("  const handledApprovals =", "  async function toggleWorkspaceLock"),
 take("  // Use Gemini's own suggestion popup.","  function insertTextIntoGeminiPrompt"),
 take("function progressLive(", "function progressView("),
 take('  $("gmhPickup").onmousedown=', '  $("gmhBind").onchange=')
];
js[0]=take("  const sleepMs =", "  function markedSelected(");
const html=`<!DOCTYPE html><meta charset="utf-8"><body><button id="gmhPair">双 @</button>
<button id="gmhPickup">填入工作台任务</button>
<div contenteditable="true" class="ql-editor"><p>已有任务</p></div>
<div class="cdk-overlay-pane" id="popup"></div><button id="send">发送</button><div id="permission" role="dialog"></div>
<script>
// This synthetic document has no active tab in --dump-dom.
document.hasFocus=()=>true;Object.defineProperty(document,'hidden',{value:false});
const $=id=>document.getElementById(id), nativeChatState={},getAccountPrefix=()=>"",currentChat={chatId:"abc123"},detectCurrentChat=()=>currentChat;
const state={hubOnline:true,executionMode:"turbo",autoApproveWeb:true,hubPermissionTitles:["Manage filesystem & checkpoints","List directory","Find files","Write file","Grep search"]};
let notes=[];function showToast(msg){notes.push(msg)}
const task={taskId:"one",title:"demo",steps:[{title:"x",status:"in_progress"}],status:"running",active:true};
const wfState={tasks:[task,{...task,taskId:"two",chatId:"otherid"}]};
function expect(x,msg){if(!x)throw Error(msg)}
let workflowWorkspace="fixture", pickups=0;
async function hubFetch(path,method,body){
 if(path!=="/api/workbench/pickup"||method!=="POST"||body.root!==workflowWorkspace)return {ok:false};
 pickups++;
 return {ok:true,data:{text:"检查页面\\nproject:review"}};
}
${js.join("\n")}
const ed=pairEditor(),popup=$("popup");
let mode="simple", sent=0, wrong=0;
$("send").onclick=()=>sent++;
const other=document.createElement("button");
other.textContent="Gemini Local Master Hub";
other.onclick=()=>wrong++;
document.body.append(other);
let trigger=false,menuReady=false,physical=false;
ed.addEventListener("keydown",e=>{
 if(e.key==="Enter")sent++;
 if(e.key==="@"&&e.code==="Digit2"&&e.shiftKey)trigger=true;
});
ed.addEventListener("input",e=>{
 const t=ed.textContent.trimEnd();
 if(mode==="physical"){
   if(t.endsWith("@"))menuReady=physical;
   if(!menuReady)return;
 }
 if(mode==="edit"&&e.data==="@"){
   setTimeout(()=>document.execCommand("insertText",false,"用户补充"),50);
   return;
 }
 if(mode==="keyboard"){
   if(t.endsWith("@")){
     menuReady=false;
     if(trigger)setTimeout(()=>{menuReady=ed.textContent.endsWith("@");},320);
     trigger=false;
     return;
   }
   if(!menuReady||e.data?.length!==1){menuReady=false;return}
 }
 if(mode==="noMenu")return;
 const name=t.endsWith("@Hub")?hubPair[1]:t.endsWith("@antigravity")?hubPair[0]:null;
 if(!name)return;
 const item=document.createElement(mode==="material"?"mat-option":"button");
 item.style.display="block";
 if(mode!=="button"&&mode!=="material")item.setAttribute("role","menuitem");
 if(mode==="simple")item.textContent=name;
 else{
  item.innerHTML='<span class="material-icons">extension</span><span class="label"><strong>'+name.slice(0,3)+'</strong>'+name.slice(3)+'</span><span>已连接的应用</span>';
  if(mode!=="button")item.setAttribute("aria-label", name+"，已连接的应用");
 }
 if(mode==="labelled"){
   item.removeAttribute("aria-label");
   item.textContent="选择应用";
   const label=document.createElement("span");label.textContent=name;label.hidden=true;
   label.id="ref-"+document.querySelectorAll("[id^=ref-]").length;
   document.body.append(label);item.setAttribute("aria-labelledby",label.id);
 }
 function choose(){
  const line=ed.querySelector("p");
  line.lastChild.textContent=line.lastChild.textContent.replace(/@[^@]+$/,"");
  const tag=document.createElement("span");tag.setAttribute("contenteditable","false");
  if(mode==="simple")tag.textContent=name;
  else tag.innerHTML='<span>＠'+name+'</span><i>close</i>';
  line.append(tag);popup.replaceChildren();
 }
 if(mode==="mousedown")item.addEventListener("mousedown",choose);else item.onclick=choose;
 const alternative=document.createElement("button");
 alternative.setAttribute("role","menuitem");
 alternative.textContent=mode==="duplicate"?name:name+" Pro";
 alternative.onclick=()=>wrong++;
 const update=()=>{
    if(mode==="nested"){
      const outer=document.createElement("div");outer.setAttribute("role","option");outer.append(item);
      popup.replaceChildren(outer,alternative);
    }else popup.replaceChildren(item,alternative);
 };
 if(mode==="slow")setTimeout(update,2800);else update();
});
async function exercise(variant){
 mode=variant;
 ed.innerHTML="<p>已有任务</p>";
 popup.replaceChildren();
 await preparePair();expect(!preparingPair,"continued lock");
 expect(hubPair.every(n=>chipPresent(ed,n)),mode+" first click");
 await preparePair();
 expect(hubPair.every(n=>chipPresent(ed,n))&&ed.querySelectorAll("[contenteditable=false]").length===2,mode+" chips");
 expect(ed.textContent.startsWith("已有任务")&&!ed.textContent.includes("@Hub")&&!ed.textContent.includes("@antigravity"),mode+" draft");
 expect((ed.textContent.match(/chat_id=/g)||[]).length===1,mode+" tag");
 expect(sent===0&&wrong===0,mode+" unrelated click");
}
async function run(){
 expect(getActiveTasksList().length===0,"foreign or ambiguous task");
 await exercise("keyboard");
 mode="keyboard";ed.innerHTML="<p>@antigravity</p>";popup.replaceChildren();
 await preparePair();
 expect(hubPair.every(n=>chipPresent(ed,n))&&!ed.textContent.includes("@antigravity"),"retry screenshot");
 mode="keyboard";ed.innerHTML="<p><br></p>";popup.replaceChildren();
 await preparePair();
 expect(hubPair.every(n=>chipPresent(ed,n))&&!ed.textContent.includes("@antigravity"),"empty composer");
 mode="edit";ed.innerHTML="<p>已有任务</p>";popup.replaceChildren();
 await preparePair();
 expect(ed.textContent.endsWith("@用户补充")&&!wrong&&!sent,"draft changed during trigger");
 mode="noMenu";ed.innerHTML="<p>已有任务</p>";popup.replaceChildren();
 await preparePair();
 expect(ed.textContent==="已有任务"&&!preparingPair&&!sent&&!wrong,"no popup left query in draft");
 ed.innerHTML="<p>@</p>";focusPairEnd(ed);
 await preparePair();
 expect(ed.textContent==="@"&&!preparingPair&&!sent&&!wrong,"preexisting @ removed");
 mode="physical";ed.innerHTML="<p>已有任务</p>";popup.replaceChildren();
 let manualCount=0;
 const assist=setInterval(()=>{
   if($("gmhPair").textContent!=="请按 @"||manualCount>=2)return;
   physical=true;document.execCommand("insertText",false,"@");physical=false;manualCount++;
 },120);
 try {await preparePair();} finally {clearInterval(assist);}
 expect(manualCount===2&&hubPair.every(n=>chipPresent(ed,n))&&!wrong&&!sent,"physical @ handoff");
 mode="simple";ed.innerHTML="<p>@</p>";popup.replaceChildren();focusPairEnd(ed);
 await preparePair();
 expect(hubPair.every(n=>chipPresent(ed,n))&&!ed.textContent.includes("@@"),"existing @");
 for(const variant of ["simple","button","material","nested","mousedown","labelled","slow"])await exercise(variant);
 task.chatId=/chat_id=(gh-[a-f0-9]+)/.exec(ed.textContent)[1];
 expect(getActiveTasksList().length===1,"did not associate marker");
 currentChat.chatId="otherid";
 expect(getActiveTasksList().map(getTaskId).join(",")==="two","other chat");
 currentChat.chatId="";
 expect(!getActiveTasksList().length,"blank chat");
 currentChat.chatId="abc123";
 let clicked=[];
 function promptCard(name,settings={}){
 const card=$("permission").cloneNode(false);$("permission").replaceWith(card);
 if(settings.inline)card.removeAttribute("role");else card.setAttribute("role","dialog");
 card.className=settings.markdown?"markdown":"";
 const box=document.createElement(settings.inline?"model-response":"div");
 card.append(box);
 const caption=document.createElement("div");
 caption.textContent=(settings.other?"Another app":"Gemini Local Master Hub")+" 要允许 Gemini 使用“"+name+"”？ 选择允许 Gemini 在此应用上执行操作，无需再询问。 查看权限";
 box.append(caption);
 const actions=document.createElement("div");box.append(actions);
 for(const label of ["不允许","允许一次","始终允许"]){
 if(settings.onceOnly&&label==="始终允许")continue;
 const btn=document.createElement("button");btn.textContent=label;btn.disabled=!!settings.disabled;btn.onclick=()=>clicked.push(label);actions.appendChild(btn);
 }
 tryAutoApproveGeminiToolDialog();tryAutoApproveGeminiToolDialog();
 }
 promptCard("Manage filesystem & checkpoints",{inline:true});
 expect(clicked.join("")==="始终允许","inline filesystem approval");
 promptCard("Manage filesystem & checkpoints",{inline:true});
 expect(clicked.length===1,"rerender duplicate");
 promptCard("List directory");
 expect(clicked.length===2&&clicked[1]==="始终允许","dialog approval");
 promptCard("Find files",{disabled:true});
 promptCard("Find files",{markdown:true});
 promptCard("Find files",{onceOnly:true});
 promptCard("Find files",{other:true});
 promptCard("Custom tool");
 currentChat.chatId="different";promptCard("Find files");currentChat.chatId="abc123";
 state.executionMode="balanced";promptCard("Find files");
 state.executionMode="confirm";promptCard("Find files");
 state.executionMode="turbo";state.autoApproveWeb=false;promptCard("Find files");
 expect(clicked.length===2,"unrelated or non-turbo approval");
 state.autoApproveWeb=true;
 task.status="reported";promptCard("Find files");
 expect(clicked.length===2,"finished history");
 const submitted=document.createElement("user-query");submitted.textContent="进度请传 chat_id="+task.chatId+"。";
 document.body.append(submitted);
 promptCard("Write file");
 expect(clicked.length===2,"already completed marker");
 wfState.tasks=wfState.tasks.filter(t=>t!==task);
 promptCard("Write file");
 wfState.tasks.push(task);
 expect(clicked.length===3&&clicked[2]==="始终允许","early prompt after submission");
 submitted.remove();task.status="running";
 mode="duplicate";ed.innerHTML="<p>已有任务</p>";popup.replaceChildren();
 await preparePair();
 expect(!wrong&&!sent&&!ed.querySelector("[contenteditable=false]"),"ambiguous");
 mode="button";
 popup.replaceChildren();
 await preparePair();
 expect(hubPair.every(n=>chipPresent(ed,n)) && !ed.textContent.includes("@antigravity"),"retry closed popup");
 ed.innerHTML='<p>已有任务 <span contenteditable="false">antigravity-local-agent</span> @Hub</p>';
 await preparePair();
 expect(hubPair.every(n=>chipPresent(ed,n)) && !ed.textContent.includes("@Hub") && ed.querySelectorAll("[contenteditable=false]").length===2,"partial retry");
 ed.innerHTML="<p>已有任务 @Hub</p>";
 await preparePair();
 expect(hubPair.every(n=>chipPresent(ed,n)) && !ed.textContent.includes("@Hub") && !wrong && !sent,"reverse retry");
 await $("gmhPickup").onclick();
 expect(!pickups&&ed.textContent.includes("已有任务"),"preserve existing draft");
 ed.innerHTML="<p><br></p>";popup.replaceChildren();mode="simple";
 await $("gmhPickup").onclick();
 expect(pickups===1&&ed.textContent.includes("project:review")&&hubPair.every(n=>chipPresent(ed,n))&&!sent,"staged task transfer");
 document.body.dataset.check="passed";
}
run().catch(e=>document.body.dataset.check=e.message+" "+notes.join("|"))
</script>`;
require('node:fs').writeFileSync(process.argv[2],html);
