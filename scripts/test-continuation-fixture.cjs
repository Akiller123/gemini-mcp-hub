// Offline: the send button only increments a local counter.
const fs=require('node:fs');
const src=fs.readFileSync("chrome-extension/content.js","utf8");
function take(start,end){
 const i=src.indexOf(start),j=src.indexOf(end,i);if(i<0||j<i)throw Error(start);
 return src.slice(i,j);
}
const code=[
 take("  const sleepMs =", "  function markedSelected("),
 take("  // One explicit opt-in","// Shared workflow view."),
 take("  // Progress is local", "  function getProjectChatStatusCounts"),
 take("  // Use Gemini's own suggestion popup.","  function insertTextIntoGeminiPrompt"),
 take("function progressLive(", "function progressView(")
].join("\n");
fs.writeFileSync(process.argv[2],`<!DOCTYPE html><meta charset="utf-8"><body>
<user-query>请求</user-query><model-response>完成了第一个步骤。</model-response>
<input-area-v2><div class="ql-editor" contenteditable="true"><p><br></p></div><button data-test-id="send-button">发送</button></input-area-v2>
<button id=gmhResumeOnce></button><span id=gmhResumeNote></span>
<button id=stop data-test-id="stop-button">停止</button>
<script>
const $=id=>document.getElementById(id), currentChat={chatId:"chat123"},detectCurrentChat=()=>currentChat,getAccountPrefix=()=>"",nativeChatState={};
const saved={},chrome={storage:{local:{get:async k=>({[k]:saved[k]}),set:async o=>Object.assign(saved,o)}}};
const task={active:true,status:"running",taskId:"task-124a",startedAt:"A",chatId:"chat123",steps:[{title:"do not put this in the message",status:"in_progress"}],sinceUpdateMs:65000};
const wfState={tasks:[task],pendingChoices:[]},selectedTaskId=task.taskId;
let busy=true,now=100000,count=0,hidden=false;
const hubFetch=async()=>({ok:true,data:{tasks:[task],defaultWorkspaceDir:"A"}});
const isCurrentPageGenerating=()=>busy,showToast=()=>{};
Date.now=()=>now;
document.hasFocus=()=>true;Object.defineProperty(document,"hidden",{get:()=>hidden});
${code}
const reply=document.querySelector("model-response"),ed=pairEditor();
document.querySelector("[data-test-id=send-button]").onclick=()=>count++;
workflowWorkspace="A";
function expect(x,m){if(!x)throw Error(m)}
async function arm(){
 busy=true;await toggleContinuation(task);expect(continuation,"arm");
 tickContinuation();busy=false;tickContinuation();now+=61000;tickContinuation();
 expect(continuation?.at===now+12000,"countdown");
}
async function run(){
 tickContinuation();expect(!count&&!continuation,"not off by default");
 await arm();$("stop").click();expect(!continuation,"manual stop");
 await arm();wfState.pendingChoices=[{}];tickContinuation();expect(!continuation,"pending approval");wfState.pendingChoices=[];
 await arm();reply.textContent="请确认是否继续？";tickContinuation();expect(!continuation,"question");reply.textContent="已完成第一步";
 await arm();currentChat.chatId="changed";tickContinuation();expect(!continuation,"route");currentChat.chatId="chat123";
 await arm();workflowWorkspace="B";tickContinuation();expect(!continuation,"project changed");workflowWorkspace="A";
 await arm();ed.textContent="草稿";tickContinuation();expect(!continuation&&ed.textContent==="草稿","draft");ed.innerHTML="<p><br></p>";
 await arm();task.status="reported";tickContinuation();expect(!continuation,"finished");task.status="running";
 await arm();task.activeCount=1;now+=13000;tickContinuation();expect(!continuation.at&&!count,"active tool");task.activeCount=0;cancelContinuation();
 await arm();task.pendingJobs=1;now+=13000;tickContinuation();expect(!continuation.at&&!count,"job pending");task.pendingJobs=0;cancelContinuation();
 await arm();hidden=true;now+=13000;tickContinuation();expect(!continuation.at&&!count,"hidden");hidden=false;cancelContinuation();
 await arm();now+=11000;tickContinuation();expect(count===0,"too early");now+=1100;
 tickContinuation();tickContinuation();for(let i=0;i<1000 && continuation;i++)await sleepMs(10);
 expect(count===1 && !continuation && ed.textContent.startsWith("请继续当前任务")&&!ed.textContent.includes("do not"),"single fixed send "+count);
 spentContinuations.clear();ed.innerHTML="<p><br></p>";busy=true;
 await toggleContinuation(task);
 expect(!continuation && count===1,"persisted guard");
 document.body.dataset.check="passed";
}
run().catch(e=>document.body.dataset.check=e.message);
</script>`);
