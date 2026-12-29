// Run against the isolated TestWorkbenchIntegration server and a disposable Chrome profile.
const fs=require("node:fs/promises");
const assert=require("node:assert/strict");
async function main(){
 const [port,path,expected]=process.argv.slice(2);
 assert.match(expected,/^http:\/\/127\.0\.0\.1:\d+\/workbench$/);
 const pages=await (await fetch("http://127.0.0.1:"+port+"/json/list")).json();
 const page=pages.find(p=>p.type==="page"&&p.url===expected);
 assert(page,"no fixture window");
 const ws=new WebSocket(page.webSocketDebuggerUrl);
 const pending=new Map(),frames=new Map();
 let n=0;
 ws.onmessage=e=>{
  const {id,method,params,result,error}=JSON.parse(e.data);
  if(method==="Runtime.executionContextCreated"&&params.context.auxData.isDefault)frames.set(params.context.auxData.frameId,params.context.id);
  const job=pending.get(id);if(!job)return;
  pending.delete(id);if(error)job.reject(Error(error.message));else job.resolve(result);
 };
 await new Promise(r=>ws.onopen=r);
 function send(method,params={}){return new Promise((resolve,reject)=>{
  pending.set(++n,{resolve,reject});ws.send(JSON.stringify({id:n,method,params}));
 })}
 async function run(expression,contextId){
  const r=await send("Runtime.evaluate",{expression,returnByValue:true,awaitPromise:true,contextId});
  if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);
  return r.result.value;
 }
 async function check(expr,contextId){
  for(let i=0;i<115;i++){
   if(await run(expr,contextId))return;
   await new Promise(r=>setTimeout(r,100));
  }
  throw Error(expr);
 }
 const capture=async name=>fs.writeFile(path+name+".png",Buffer.from((await send("Page.captureScreenshot",{format:"png"})).data,"base64"));
 try{
  await send("Page.enable");await send("Runtime.enable");
  await check('document.getElementById("plan")?.innerText.includes("重置按钮")');
  await check('document.querySelector(".line.del") && !!document.querySelector(".line.ins")');
  await run('$("viewPlan").click()');
  await capture("desktop");
  await run('$("atBtn").click()');
  await check('!$("picker").hidden && $("picker").innerText.includes("index.html")');
  await run('cmdList.findIndex(x=>x[0]==="index.html")>=0 && takeChoice(cmdList.findIndex(x=>x[0]==="index.html"))');
  assert(await run('writer.value.includes("index.html") && $("chatMode").value==="task"'));
  await run('writer.value="";$("slashBtn").click();takeChoice(cmdList.findIndex(x=>x[0]==="/usage"))');
  assert(await run('$("usageDialog").open && !writer.value'));
  await run('$("usageDialog").close();$("chatMode").value="chat"');
  console.log("PASS @ reference and / command");
  // The test's local Node shim stands in for the extension service worker.
  assert(await run('activeRoot.endsWith("north-studio")'));
  const src=await fs.readFile("chrome-extension/content.js","utf8");
  function take(begin,end){
   const i=src.indexOf(begin),j=src.indexOf(end,i);
   assert(i>=0&&j>i,begin);
   return src.slice(i,j);
  }
  const code=[
   take("  const sleepMs =","  function markedSelected("),
   take("  function lastUserQuery(", "  function waitingForUser("),
   take("  // Use Gemini's own suggestion popup.","  function insertTextIntoGeminiPrompt"),
   take("  // A connection lives", "  // Direct web chat end")
  ].join("\n");
  await send("Runtime.addBinding",{name:"localRelay"});
  ws.addEventListener("message",async e=>{
   const msg=JSON.parse(e.data);
   if(msg.method!=="Runtime.bindingCalled"||msg.params.name!=="localRelay")return;
   const {idx,body}=JSON.parse(msg.params.payload);
   const r=await fetch(new URL("/api/workbench/chat-link",expected),{method:"POST",headers:{"Content-Type":"application/json","Origin":"chrome-extension://fixture"},body:JSON.stringify(body)});
   const resp={ok:r.ok,status:r.status};
   if(r.ok)resp.data=await r.json();else resp.error=await r.text();
   await run('window.receive('+idx+','+JSON.stringify(resp)+')');
  });
  const init=function(){
   const fake=document.createElement("div");
   fake.id="nativeMock";fake.style.cssText="position:fixed;right:5px;bottom:5px;width:250px;background:white;z-index:20";
   fake.innerHTML='<button id=gmhLink>连接</button><button id=gmhPair>双 @</button><input-area-v2 style="display:block"><div class=ql-editor contenteditable=true style="height:46px;overflow:auto"></div><button id=nativeSend data-test-id=send-button>发送</button></input-area-v2><div id=turns style="max-height:65px;overflow:auto"></div>';
   document.body.append(fake);
   window.clicked=0;
   const ed=fake.querySelector(".ql-editor");
   $("nativeSend").onclick=()=>{
    window.clicked++;
    const q=document.createElement("user-query");q.style.display="block";q.textContent=ed.textContent;
    ed.innerHTML="";
    window.lastMessage=q.textContent;
    $("turns").append(q);
    if(window.clicked===1)history.pushState({},"","/app/localtest");
    const reply=document.createElement("model-response");
    reply.style.display="block";reply.innerHTML='<div class=markdown>收到</div>';
    $("turns").append(reply);
    setTimeout(()=>reply.firstChild.textContent="已收到第 "+window.clicked+" 条 <b>消息</b>",2000);
   };
   const workflowWorkspace=activeRoot,nativeChatState={},currentChat={},wfState={},continuation=null;
   const getAccountPrefix=()=>"",detectCurrentChat=()=>({chatId:location.pathname.includes("/app/")?"localtest":""}),isCurrentPageGenerating=()=>false,showToast=toast,taskToggle=()=>null;
   const replies=new Map();
   let index=0;
   window.receive=(i,r)=>{replies.get(i)(r);replies.delete(i)};
   function hubFetch(path,method,body){return new Promise(resolve=>{replies.set(++index,resolve);localRelay(JSON.stringify({idx:index,body}))})}
   /*include*/
  };
  await run("("+init.toString().replace("/*include*/",()=>code)+")()");
  const pos=await run('(()=>{const r=$("gmhLink").getBoundingClientRect();return {x:r.x+4,y:r.y+4}})()');
  for(const type of ["mousePressed","mouseReleased"])await send("Input.dispatchMouseEvent",{type,...pos,button:"left",clickCount:1});
  await check("chatOnline && !!chatLink");
  await run('const limitPanel=document.createElement("div");limitPanel.className="usage-limit";limitPanel.innerText="Usage Limits\\n5 hour 87% remaining\\nWeekly 93% remaining";document.body.append(limitPanel)');
  await check('chatLink.usage?.five===87 && chatLink.usage?.week===93');
  await run('limitPanel.remove()');
  console.log("PASS numeric quota in mock usage panel");
  async function ask(text){
   await run('$("prompt").value='+JSON.stringify(text)+';$("prompt").dispatchEvent(new Event("input"));$("sendChat").click();$("sendChat").click()');
  }
  await ask("你好\n第二行");
  await check("window.clicked===1 && chatLink.turns[0]?.state==='reply'");
  assert.equal(await run("window.lastMessage"),"你好第二行");
  await check('chatLink.turns[0]?.state==="done" && $("chatScroll").innerText.includes("<b>消息</b>")');
  await run('$("nativeMock").style.opacity=0');
  await capture("conversation");
  await ask("再说一次");
  await check("window.clicked===2");
  await check('chatLink.turns[1]?.state==="done"');
  await run('document.querySelector(".ql-editor").textContent="我自己的草稿"');
  await ask("不得发送");
  await check('chatLink.turns[2]?.state==="error"');
  assert(await run('window.clicked===2 && document.querySelector(".ql-editor").textContent==="我自己的草稿"'));
  await run('document.querySelector(".ql-editor").innerHTML=\'<p><span contenteditable=false>antigravity-local-agent</span> <span contenteditable=false>Gemini Local Master Hub</span> </p>\';selected.add("project:review");chips()');
  await ask("检查页面");
  await check('window.clicked===3 && window.lastMessage.includes("project:review") && window.lastMessage.includes("project_bootstrap")');
  await check('chatLink.turns[3]?.state==="done"');
  await run("selected.clear();chips()");
  console.log("PASS task with existing app chips and selected skill");
  await run('history.pushState({},"","/app/another")');
  await check("!chatLink");
  await run('$("nativeMock").remove();history.replaceState({},"","/workbench");$("viewPlan").click()');
  console.log("PASS direct chat, reply updates, multiline input, double-click, follow-up, draft protection, route detach");
  await run('$("openLib").click()');
  await check('$("guide").innerText.includes("Verify the counter")');
  await run('$("refs").value="references/test.md";$("refs").dispatchEvent(new Event("change"))');
  await check('$("guide").innerText.includes("fixture reference")');
  await run('$("attach").click();$("closeLib").click();$("prompt").value="Test";$("stage").click()');
  await check('!$("held").hidden && draft().includes("project:review")');
  await run('$("unhold").click()');await check('$("held").hidden');
  await run('$("tabPage").click();$("mobile").click()');
  await check('document.querySelector("iframe").getBoundingClientRect().width<=400 && document.querySelector("iframe").src.startsWith("http:")');
  await new Promise(r=>setTimeout(r,700));
  const sub=(await send("Page.getFrameTree")).frameTree.childFrames[0].frame;
  assert(frames.has(sub.id),"preview frame loaded");
  await check('!!document.querySelector("#add") && getComputedStyle(document.body).color==="rgb(32, 109, 99)"',frames.get(sub.id));
  assert.equal(await run('document.querySelector("#add").click();document.querySelector("#add").textContent',frames.get(sub.id)),"1");
  await capture("preview");
  const width=await run('document.querySelector("section").offsetWidth');
  await run('$("closePanel").click();refresh(true)');
  await check('$("rightPanel").hidden && $("togglePanel").getAttribute("aria-expanded")==="false"');
  assert(await run('document.querySelector("section").offsetWidth')>width+250);
  await capture("collapsed");
  await run('$("togglePanel").click()');
  assert(await run('!$("rightPanel").hidden && $("canvas").classList.contains("mobile") && !$("canvas").hidden && $("prompt").value==="Test"'));
  assert.equal(await run('document.querySelector("#add").textContent',frames.get(sub.id)),"1");
  await run('$("expand").click()');
  assert(await run('$("rightPanel").offsetWidth===innerWidth'));
  await send("Input.dispatchKeyEvent",{type:"keyDown",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
  await check('!$("rightPanel").classList.contains("maximized")');
  await run('$("expand").click();$("closePanel").click()');
  await send("Page.reload",{ignoreCache:true});
  await new Promise(r=>setTimeout(r,650));
  await check('document.querySelector("#files button") && $("rightPanel").hidden && !document.querySelector(".line.ins")');
  await run('document.querySelector("#files button").click()');
  await check('!$("rightPanel").hidden && !!document.querySelector(".line.ins") && !$("rightPanel").classList.contains("maximized")');
  for(const width of [1024,865,730,390,320]){
   await send("Emulation.setDeviceMetricsOverride",{width,height:760,deviceScaleFactor:1,mobile:false});
   assert(await run('$("closePanel").getBoundingClientRect().right <= innerWidth && $("togglePanel").getBoundingClientRect().right<=document.documentElement.clientWidth'),"controls fit "+width);
   await run('$("togglePanel").click()');
   assert(await run('$("rightPanel").hidden && Math.abs(document.querySelector("section").getBoundingClientRect().right-document.documentElement.clientWidth)<2'),"full width "+width);
   await run('$("togglePanel").click()');
  }
  console.log("PASS close, restore, resize, fullscreen, Esc, preview state, persisted preference, explicit file click");
  console.log("PASS plan, diff, skill guide and reference, staged draft, withdrawal, mobile preview, CSS, click");
 }catch(e){
  await capture("error");console.error(await run('document.body.innerText.slice(-500)'));throw e;
 }finally{ws.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
