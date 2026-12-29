const vm=require("node:vm"),fs=require("node:fs"),assert=require("node:assert/strict");
const src=fs.readFileSync("chrome-extension/background.js","utf8").split("chrome.sidePanel")[0];
function memory(){const m={};return {get:async()=>m,set:async v=>Object.assign(m,v),remove:async k=>delete m[k]}}
let handler,win,kind="ok",creates=0;
const chrome={
 storage:{local:memory(),session:memory()},
 runtime:{onMessage:{addListener:fn=>handler=fn}},
 windows:{
  create:async opts=>{
   assert.equal(opts.url,"https://gemini.google.com/app");
   const id=++creates;
   return win={id,type:opts.type,state:opts.state||"normal",tabs:[{id:id+100}]};
  },
  get:async id=>{if(id!==win?.id)throw Error();return win},
  update:async(id,o)=>{assert.equal(win.id,id);Object.assign(win,o)}
 },
 tabs:{update:async id=>assert.equal(id,win.tabs[0].id),sendMessage:async(id,m)=>{
  assert.equal(win.tabs[0].id,id);
  assert(["gmh_connect_owned","gmh_wake_owned"].includes(m.type));
  return kind==="ok"?{ok:true}:{note:"login required"}
 }}
};
vm.runInNewContext(src,{chrome,setTimeout});
const sender={url:"http://127.0.0.1:28791/workbench",frameId:0};
function call(action){return new Promise(r=>assert.equal(handler({type:"gmh_popup",action},sender,r),true))}
(async()=>{
 assert.equal(handler({type:"gmh_popup",action:"show"},{...sender,frameId:1}),false);
 assert.equal(handler({type:"gmh_popup",action:"show"},{...sender,url:"https://example.org"}),false);
 assert.equal((await call("restore")).state,"idle");
 assert.equal(creates,0);
 await Promise.all([call("show"),call("show")]);assert.equal(creates,1);
 kind="login";assert.equal((await call("connect")).state,"waiting");assert.equal(win.state,"normal");
 kind="ok";assert.equal((await call("connect")).state,"ready");assert.equal(win.state,"minimized");
 await call("show");assert.equal(win.state,"normal");await call("hide");assert.equal(win.state,"minimized");
 win=null;assert.equal((await call("restore")).state,"ready");assert.equal(creates,2);
 win.tabs.push({id:999});const previous=win;await call("show");assert.equal(creates,3);assert.equal(previous.state,"minimized");
 await call("pause");win=null;await call("restore");assert.equal(creates,3);
 console.log("PASS login, scoped window reuse, minimize, restore, pause, stale window, origin checks");
})().catch(e=>{console.error(e);process.exitCode=1});
