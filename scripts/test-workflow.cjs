// Run with node scripts/test-workflow.cjs. No browser or account required.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const read = name => fs.readFileSync(name, "utf8");
const extension = read("chrome-extension/content.js");
const admin = read("internal/admin/ui.html").split("<script>")[1].split("</script>")[0];
for (const file of ["content.js", "manifest.json"]) {
  assert.equal(read("chrome-extension/" + file), read("internal/admin/ext/" + file));
}
new vm.Script(extension);
new vm.Script(admin);
function dock(source, start, end) {
  const i = source.indexOf(start);
  const j = source.indexOf(end, i);
  assert.ok(i >= 0 && j > i, "missing workflow rendering functions");
  return new vm.Script(source.slice(i,j) + "\nrenderWorkflowDock()");
}
const webDock = dock(extension, "// Shared workflow view.", "let lastWfSignature");
const dashboard = dock(admin, "// Shared workflow view.", "function selectDashTask(");
for (const [status, label] of [
  ["reported", "模型上报完成"], ["failed", "有失败"], ["idle", "工具空闲"]
]) {
  const tasks = [{
    active: true, chatId:"chat-1", title: "Demo", taskId: "A", auto: status === "idle", status,
    evidence: "工具记录样例", steps: [{ title: "Check", status: status === "failed" ? "failed" : "done" }]
  }];
  const nodes = {};
  const node = id => nodes[id] ||= { querySelectorAll: () => [], addEventListener() {} };
  const fixture = {
    document: { getElementById: node }, $: node, wfData: { tasks }, wfState: { tasks },
    nativeChatState: {}, currentChat: {chatId:"chat-1"}, selectedTaskId: "", dashSelectedTaskId: "",
    dashFolded: false, progCollapsed: false, seenDoneTaskIds: new Set(), esc: String, STAR_SVG: () => ""
  };
  dashboard.runInNewContext(fixture);
  webDock.runInNewContext(fixture);
  for (const id of ["wfProgHost", "dashWfDock"]) {
    assert.ok(nodes[id].innerHTML.includes(label), id + " " + status);
    assert.ok(nodes[id].innerHTML.includes(tasks[0].evidence));
  }
  fixture.progCollapsed = true;
  webDock.runInNewContext(fixture);
  assert.ok(nodes.wfProgHost.innerHTML.includes(label));
}
console.log("Workflow UI passed: dashboard, expanded and collapsed extension, embedded copies.");

function shared(text, start, end){
 const a=text.indexOf(start), b=text.indexOf(end,a);
 assert.ok(a>=0&&b>a);
 return text.slice(a,b);
}
for(const markers of [["// Shared workflow view.","// End shared workflow view"],["/* Shared workflow display","/* End shared workflow display"]]){
 assert.equal(shared(extension,...markers),shared(read("internal/admin/ui.html"),...markers));
}
const code = shared(extension,"// Shared workflow view.","// End shared workflow view");
const {progressView, progressMarkup, keepProgressPosition} = vm.runInNewContext(code+"\n({progressView,progressMarkup,keepProgressPosition})",{esc:s=>String(s).replaceAll("<","&lt;").replaceAll(">","&gt;")});
const plan={title:"test",status:"running",steps:[{title:"one",status:"done"},{title:"two",status:"in_progress"},{title:"three",status:"skipped"}],nextStep:"<test>",elapsedMs:62500};
assert.equal(progressView(plan).ratio,"1/2");
assert.equal(progressView({...plan,activeCount:1,sinceUpdateMs:90000}).phase,"工具执行中");
assert.equal(progressView({...plan,sinceUpdateMs:90000}).phase,"暂无更新");
assert.equal(progressView({...plan,pendingJobs:2,status:"reported"}).phase,"后台待查");
assert.equal(progressView({...plan,lastOutcome:"failed",status:"reported"}).phase,"有失败");
assert.ok(!progressMarkup({...plan,auto:true}).includes("progressbar"));
assert.ok(!progressMarkup({...plan,nativeLive:true}).includes("progressbar"));
assert.ok(progressMarkup(plan).includes("01:02")&&progressMarkup(plan).includes("&lt;test&gt;"));
const root={querySelector:()=>({dataset:{task:"a"},querySelector:()=>null})};
assert.doesNotThrow(()=>keepProgressPosition(root,"b")());
console.log("Workflow states passed: pending jobs, skipped steps, stale reports, active tools and switching.");
