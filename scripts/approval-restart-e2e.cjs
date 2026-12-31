// Run with node after npm run build. Each phase launches the built Electron main.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");

if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mission-approval-e2e-"));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_RENDERER_URL;
  for (const phase of ["start", "resume"]) {
    console.log(`[approval-e2e] Starting ${phase}`);
    const run = spawnSync(require("electron"), [__filename, dir, phase], {
      stdio: "inherit", timeout: 50000,
      env,
    });
    if (run.status !== 0) {
      console.error(`[approval-e2e] ${phase} failed`, run.error?.message ?? `exit=${run.status} signal=${run.signal}`);
      process.exit(1);
    }
  }
} else {
  const { app, BrowserWindow } = require("electron");
  const { pathToFileURL } = require("node:url");
  const [dir, phase] = process.argv.slice(-2);
  app.setPath("userData", dir);
  const fixturePath = path.join(dir, "fixture.json");
  let fixture = phase === "resume" ? JSON.parse(fs.readFileSync(fixturePath, "utf8")) : {};
  let sends = 0;
  // Isolate transport only. Production IPC, model routing, tool dispatch and storage stay live.
  global.fetch = async (url, options) => {
    if (String(url).includes("/bot/v2/hook/")) {
      if (JSON.parse(options.body).content?.text === "e2e-delivery") sends++;
      return Response.json({ code: 0, msg: "ok" });
    }
    if (!String(url).includes("/chat/completions")) throw Error("Unexpected URL " + url);
    const delta = phase === "start" ? { tool_calls: [{ index: 0, id: "call-e2e", type: "function",
      function: { name: "builtin__feishu_send", arguments: JSON.stringify({
        integrationId: fixture.adapter, targetId: "webhook", text: "e2e-delivery",
      }) } }] } : { content: "Completed." };
    const chunk = { choices: [{ index: 0, delta, finish_reason: phase === "start" ? "tool_calls" : "stop" }] };
    return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } });
  };

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(fn, label) {
    for (let i = 0; i < 100; i++) {
      const result = await fn();
      if (result) return result;
      await sleep(150);
    }
    throw Error("Timed out waiting for " + label);
  }
  async function exercise() {
    await import(pathToFileURL(path.resolve(__dirname, "../out/main/index.js")).href);
    const win = await until(() => BrowserWindow.getAllWindows()[0], "main window");
    const js = code => win.webContents.executeJavaScript(code);
    await until(() => js("Boolean(window.missionConsole && document.querySelector('button'))"), "renderer");
    if (phase === "start") {
      fixture = await js(`(async () => {
        const api = window.missionConsole;
        await api.setConfig({ deepseek: { apiKey: 'fixture', model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com' } });
        const folder = await api.createFolder({name:'E2E approval', category:'ops', priority:'high', deadline:null, agentEnabled:true});
        await api.updateAgentConfig(folder.id, {permissions:{read:true, write:true, notify:true, create_subtask:true}});
        const adapter = await api.createIntegration({name:'Fixture', type:'chat', description:'test',
          config:{provider:'Feishu',account:'',endpoint:'https://open.feishu.cn',imapHost:'',imapPort:null,smtpHost:'',smtpPort:null,
            webhookUrl:'',authType:'webhook',mode:'feishu_webhook',targets:[{id:'webhook',name:'Fixture',kind:'webhook'}]},
          secrets:{webhookUrl:'https://open.feishu.cn/open-apis/bot/v2/hook/fixture'}});
        await api.testIntegration(adapter.id,'webhook');
        const actions = [{id:'child',type:'run_agent',label:'Child',config:{folderId:folder.id}},
          {id:'downstream',type:'write_timeline',label:'Record',config:{message:'e2e-downstream'}}];
        const workflow = await api.createWorkflow({name:'E2E approval restart',enabled:true,
          trigger:{type:'manual',label:'Start',folderId:folder.id},conditions:[],actions,
          layout:['trigger',...actions.map(a=>a.id)].map((id,i)=>({id,refId:id,kind:i?'action':'trigger',x:i*150,y:0}))});
        return {adapter:adapter.id,folder:folder.id,workflow:workflow.id};
      })()`);
      const loaded = new Promise(resolve => win.webContents.once("did-finish-load", resolve));
      win.webContents.reload();
      await loaded;
      await js("location.hash='#/workflow';");
      await until(() => js(`(() => {
        const title = Array.from(document.querySelectorAll('*')).find(e => e.children.length===0 && e.textContent==='E2E approval restart');
        let parent=title;
        while(parent && !parent.querySelector('button[title="手动运行"]')) parent=parent.parentElement;
        const btn=parent?.querySelector('button[title="手动运行"]'); if(btn) btn.click(); return !!btn;
      })()`), "workflow Run button");
      const run = await until(() => js(`window.missionConsole.getWorkflowRuns('${fixture.workflow}').then(rs => rs.find(r=>r.status==='interrupted' || r.status==='failed'))`), "paused parent");
      assert.equal(run.status, "interrupted", run.message);
      fixture.parent = run.id;
      const folder = await js(`window.missionConsole.getFolder('${fixture.folder}')`);
      assert.equal(folder.timeline.filter(t => t.action === "e2e-downstream").length, 0);
      const approvals = await js("window.missionConsole.listPendingApprovals()");
      assert.equal(approvals.length, 1);
      fixture.child = approvals[0].runId;
      assert.equal(sends, 0);
      fs.writeFileSync(fixturePath, JSON.stringify(fixture));
    } else {
      await js(`document.querySelector('button[title*="HITL"]').click()`);
      await until(() => js(`(() => {
        const btn=Array.from(document.querySelectorAll('button')).find(b=>/批准并恢复|Approve & Resume/.test(b.textContent));
        if(btn && !btn.disabled) {btn.click();return true;} return false;
      })()`), "Approve and Resume button");
      const result = await until(() => js(`window.missionConsole.getWorkflowRuns('${fixture.workflow}').then(rs => rs.find(r=>r.id==='${fixture.parent}' && ['success','failed'].includes(r.status)))`), "resumed parent");
      assert.equal(result.status, "success", result.message);
      const children = await js(`window.missionConsole.getAgentRuns('${fixture.folder}')`);
      assert.deepEqual(children.map(r=>[r.id,r.status]), [[fixture.child,"succeeded"]]);
      const folder = await js(`window.missionConsole.getFolder('${fixture.folder}')`);
      assert.equal(folder.timeline.filter(t=>t.action==="e2e-downstream").length, 1);
      assert.equal(sends, 1);
    }
    console.log(`[approval-e2e] PASS ${phase} (deliveries=${sends}, downstream=${phase === "start" ? 0 : 1})`);
  }
  exercise().then(() => app.exit(0), err => { console.error(err); app.exit(1); });
}
