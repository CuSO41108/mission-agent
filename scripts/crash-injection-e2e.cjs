// Real subprocess hard-kill crash-injection E2E test.
// Run with `npm run test:crash-injection` after `npm run build`.
//
// Proves both Workflow (direct send_feishu_message) and Agent (builtin__feishu_send)
// crash recovery under an actual OS-level hard kill (taskkill /F /T on Windows, SIGKILL on POSIX)
// triggered AFTER the external HTTP webhook receives the request and BEFORE the response returns
// or gets persisted to SQLite WAL:
//   1. Workflow crash -> restart -> automatic T3 UNCERTAIN_SIDE_EFFECT_ON_CRASH escalation ->
//      "Mark Externally Completed" in HITL drawer -> downstream runs once, webhook deliveries === 1.
//   2. Agent crash -> restart -> automatic T3 UNCERTAIN_SIDE_EFFECT_ON_CRASH escalation ->
//      "Mark Externally Completed" in HITL drawer -> agent completes, webhook deliveries === 1.
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");

const WF_DELIVERY_TEXT = "crash-e2e-wf-delivery";
const WF_DOWNSTREAM_TEXT = "crash-e2e-wf-downstream";
const AGENT_DELIVERY_TEXT = "crash-e2e-agent-delivery";

if (!process.versions.electron) {
  const { spawn, spawnSync } = require("node:child_process");

  function hardKillTree(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // already dead
        }
      }
    }
  }

  async function main() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mission-crash-e2e-"));
    const fixturePath = path.join(dir, "fixture.json");
    const electronBin = require("electron");
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.ELECTRON_RENDERER_URL;

    let activeChild = null;
    let activePhase = "";
    let killedByInjector = false;
    const heldSockets = new Set();
    const deliveries = { workflow: 0, agent: 0, testPings: 0 };
    let sawReconciledToolResult = false;

    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const url = req.url || "";

        if (url.includes("/open-apis/bot/v2/hook/")) {
          let payload = {};
          try {
            payload = JSON.parse(rawBody || "{}");
          } catch {
            // ignore
          }
          const text = payload?.content?.text || "";

          if (text === WF_DELIVERY_TEXT) {
            deliveries.workflow += 1;
            if (activePhase === "workflow-crash") {
              console.log(
                `[crash-e2e] External webhook received workflow delivery #${deliveries.workflow}; hard-killing Electron PID ${activeChild?.pid} before HTTP response`,
              );
              killedByInjector = true;
              heldSockets.add(req.socket);
              hardKillTree(activeChild);
              return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ code: 0, msg: "ok" }));
            return;
          }

          if (text === AGENT_DELIVERY_TEXT) {
            deliveries.agent += 1;
            if (activePhase === "agent-crash") {
              console.log(
                `[crash-e2e] External webhook received agent delivery #${deliveries.agent}; hard-killing Electron PID ${activeChild?.pid} before HTTP response`,
              );
              killedByInjector = true;
              heldSockets.add(req.socket);
              hardKillTree(activeChild);
              return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ code: 0, msg: "ok" }));
            return;
          }

          // Integration connection test message
          deliveries.testPings += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ code: 0, msg: "ok" }));
          return;
        }

        if (url.includes("/chat/completions")) {
          let body = {};
          try {
            body = JSON.parse(rawBody || "{}");
          } catch {
            // ignore
          }
          const messages = Array.isArray(body.messages) ? body.messages : [];
          const toolMessage = messages.find((m) => m.role === "tool");
          const fixture = fs.existsSync(fixturePath)
            ? JSON.parse(fs.readFileSync(fixturePath, "utf8"))
            : {};

          let delta;
          let finishReason;
          if (toolMessage) {
            if (String(toolMessage.content || "").includes("markedExternallyCompleted")) {
              sawReconciledToolResult = true;
            }
            delta = { content: "Crash reconciled without duplicate send." };
            finishReason = "stop";
          } else {
            delta = {
              tool_calls: [
                {
                  index: 0,
                  id: "call-crash-e2e",
                  type: "function",
                  function: {
                    name: "builtin__feishu_send",
                    arguments: JSON.stringify({
                      integrationId: fixture.adapter,
                      targetId: "webhook",
                      text: AGENT_DELIVERY_TEXT,
                    }),
                  },
                },
              ],
            };
            finishReason = "tool_calls";
          }

          const chunk = { choices: [{ index: 0, delta, finish_reason: finishReason }] };
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
          return;
        }

        res.writeHead(404);
        res.end("Not found");
      });
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const serverOrigin = `http://127.0.0.1:${port}`;

    function runPhase(phase, expectHardKill) {
      return new Promise((resolve, reject) => {
        activePhase = phase;
        console.log(`[crash-e2e] Starting ${phase}`);
        killedByInjector = false;
        const child = spawn(electronBin, [__filename, dir, phase], {
          stdio: "inherit",
          env: { ...env, MC_CRASH_E2E_ORIGIN: serverOrigin },
          detached: process.platform !== "win32",
        });
        activeChild = child;

        const timer = setTimeout(() => {
          hardKillTree(child);
          reject(new Error(`Phase "${phase}" timed out after 55s`));
        }, 55_000);

        child.once("exit", (code, signal) => {
          clearTimeout(timer);
          activeChild = null;
          for (const socket of heldSockets) {
            try {
              socket.destroy();
            } catch {
              // ignore
            }
          }
          heldSockets.clear();

          if (expectHardKill) {
            if (!killedByInjector) {
              reject(
                new Error(
                  `Phase "${phase}" exited (code=${code}, signal=${signal}) before crash injection fired`,
                ),
              );
              return;
            }
            console.log(`[crash-e2e] PASS ${phase} (hard-killed: code=${code}, signal=${signal})`);
            resolve();
            return;
          }

          if (code !== 0) {
            reject(new Error(`Phase "${phase}" failed with code=${code}, signal=${signal}`));
            return;
          }
          resolve();
        });
      });
    }

    try {
      await runPhase("setup", false);
      assert.equal(deliveries.testPings, 1, "Setup should verify integration connection once");

      await runPhase("workflow-crash", true);
      assert.equal(deliveries.workflow, 1, "Workflow webhook should have been received exactly once before kill");

      await runPhase("workflow-reconcile", false);
      assert.equal(deliveries.workflow, 1, "Workflow reconciliation must NOT re-send webhook");

      await runPhase("agent-crash", true);
      assert.equal(deliveries.agent, 1, "Agent webhook should have been received exactly once before kill");

      await runPhase("agent-reconcile", false);
      assert.equal(deliveries.agent, 1, "Agent reconciliation must NOT re-send webhook");
      assert.equal(sawReconciledToolResult, true, "Resumed agent turn must observe markedExternallyCompleted");

      console.log(
        `[crash-e2e] ALL PASSED (workflow deliveries=${deliveries.workflow}, agent deliveries=${deliveries.agent})`,
      );
    } finally {
      server.close();
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort temp cleanup on Windows
      }
    }
  }

  main().catch((err) => {
    console.error("[crash-e2e] FAILED:", err);
    process.exit(1);
  });
} else {
  const { app, BrowserWindow } = require("electron");
  const { pathToFileURL } = require("node:url");

  const [dir, phase] = process.argv.slice(-2);
  const serverOrigin = process.env.MC_CRASH_E2E_ORIGIN;
  if (!serverOrigin) throw new Error("Missing MC_CRASH_E2E_ORIGIN");
  app.setPath("userData", dir);
  const fixturePath = path.join(dir, "fixture.json");
  const readFixture = () =>
    fs.existsSync(fixturePath) ? JSON.parse(fs.readFileSync(fixturePath, "utf8")) : {};
  const writeFixture = (data) => fs.writeFileSync(fixturePath, JSON.stringify(data));

  // Redirect ONLY transport origin for Feishu webhook & DeepSeek API to the local test HTTP server.
  // Production IPC, SQLite WAL persistence, safeStorage vault, WorkflowEngine, AgentLoop, and HITL stay 100% live.
  const originalFetch = global.fetch.bind(global);
  global.fetch = (input, init) => {
    const rawUrl = typeof input === "string" ? input : input?.url || String(input);
    if (rawUrl.startsWith("https://open.feishu.cn/") || rawUrl.startsWith("https://api.deepseek.com/")) {
      const parsed = new URL(rawUrl);
      const redirected = `${serverOrigin}${parsed.pathname}${parsed.search}`;
      return originalFetch(redirected, init);
    }
    return originalFetch(input, init);
  };

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  async function until(fn, label, attempts = 120) {
    for (let i = 0; i < attempts; i += 1) {
      const result = await fn();
      if (result) return result;
      await sleep(150);
    }
    throw new Error("Timed out waiting for " + label);
  }

  async function exercise() {
    await import(pathToFileURL(path.resolve(__dirname, "../out/main/index.js")).href);
    const win = await until(() => BrowserWindow.getAllWindows()[0], "main window");
    const js = (code) => win.webContents.executeJavaScript(code);
    await until(
      () => js("Boolean(window.missionConsole && document.querySelector('button'))"),
      "renderer bootstrap",
    );

    if (phase === "setup") {
      // Clean initial launch: persist config, safeStorage keys (Chromium Local State),
      // Feishu integration, workflow, and folders, then exit cleanly via app.quit().
      const fixture = await js(`(async () => {
        const api = window.missionConsole;
        await api.setConfig({ deepseek: { apiKey: 'fixture', model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com' } });
        const wfFolder = await api.createFolder({
          name: 'Crash E2E Workflow',
          category: 'ops',
          priority: 'high',
          deadline: null,
          agentEnabled: true,
        });
        await api.updateAgentConfig(wfFolder.id, {
          permissions: { read: true, write: true, notify: true, create_subtask: true },
        });
        const agentFolder = await api.createFolder({
          name: 'Crash E2E Agent',
          category: 'ops',
          priority: 'high',
          deadline: null,
          agentEnabled: true,
        });
        await api.updateAgentConfig(agentFolder.id, {
          permissions: { read: true, write: true, notify: true, create_subtask: true },
        });
        const adapter = await api.createIntegration({
          name: 'Crash Fixture Feishu',
          type: 'chat',
          description: 'crash-injection e2e',
          config: {
            provider: 'Feishu',
            account: '',
            endpoint: 'https://open.feishu.cn',
            imapHost: '',
            imapPort: null,
            smtpHost: '',
            smtpPort: null,
            webhookUrl: '',
            authType: 'webhook',
            mode: 'feishu_webhook',
            targets: [{ id: 'webhook', name: 'Crash Group', kind: 'webhook' }],
          },
          secrets: { webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/crash-fixture' },
        });
        await api.testIntegration(adapter.id, 'webhook');
        const actions = [
          {
            id: 'send_fs',
            type: 'send_feishu_message',
            label: 'Send Feishu',
            config: {
              folderId: wfFolder.id,
              integrationId: adapter.id,
              integrationTargetId: 'webhook',
              messageTemplate: '${WF_DELIVERY_TEXT}',
            },
          },
          {
            id: 'downstream',
            type: 'write_timeline',
            label: 'Record Downstream',
            config: {
              folderId: wfFolder.id,
              message: '${WF_DOWNSTREAM_TEXT}',
            },
          },
        ];
        const workflow = await api.createWorkflow({
          name: 'Crash E2E Direct Feishu Workflow',
          enabled: true,
          trigger: { type: 'manual', label: 'Manual', folderId: wfFolder.id },
          conditions: [],
          actions,
          layout: ['trigger', ...actions.map((a) => a.id)].map((id, i) => ({
            id,
            refId: id,
            kind: i ? 'action' : 'trigger',
            x: i * 160,
            y: 0,
          })),
        });
        return {
          adapter: adapter.id,
          wfFolder: wfFolder.id,
          agentFolder: agentFolder.id,
          workflow: workflow.id,
        };
      })()`);
      writeFixture(fixture);
      await until(() => fs.existsSync(path.join(dir, "Local State")), "Chromium Local State");
      console.log("[crash-e2e] PASS setup");
      app.quit();
      return;
    }

    if (phase === "workflow-crash") {
      const fixture = readFixture();
      // Fire workflow run; parent HTTP server hard-kills this process mid-webhook before it can return.
      void js(`window.missionConsole.runWorkflow('${fixture.workflow}', '${fixture.wfFolder}')`);
      await new Promise(() => {});
      return;
    }

    if (phase === "workflow-reconcile") {
      const fixture = readFixture();
      const runs = await until(
        () =>
          js(`window.missionConsole.getWorkflowRuns('${fixture.workflow}').then(rs => rs.length ? rs : null)`),
        "recovered workflow run",
      );
      assert.equal(runs.length, 1);
      assert.equal(runs[0].status, "interrupted", `Expected interrupted workflow run, got ${runs[0].status}`);
      fixture.wfRun = runs[0].id;
      writeFixture(fixture);

      const approvals = await until(
        () => js("window.missionConsole.listPendingApprovals().then(list => list.length ? list : null)"),
        "workflow T3 crash approval",
      );
      assert.equal(approvals.length, 1);
      assert.equal(approvals[0].sourceType, "workflow_run");
      assert.equal(approvals[0].runId, fixture.wfRun);
      assert.equal(approvals[0].riskTier, "T3");
      assert.equal(approvals[0].reasonCode, "UNCERTAIN_SIDE_EFFECT_ON_CRASH");

      const folderBefore = await js(`window.missionConsole.getFolder('${fixture.wfFolder}')`);
      assert.equal(
        folderBefore.timeline.filter((t) => t.action === WF_DOWNSTREAM_TEXT).length,
        0,
        "Downstream step must not run before T3 reconciliation",
      );

      // Open real HITL drawer and click "Mark Externally Completed"
      await js(`document.querySelector('button[title*="HITL"]').click()`);
      await until(
        () =>
          js(`(() => {
            const dialog = document.querySelector('aside[role="dialog"]');
            if (!dialog) return false;
            const btn = Array.from(dialog.querySelectorAll('button')).find(
              (b) => /^(标记外部已完成|Mark Externally Completed)$/.test((b.textContent || '').trim())
            );
            if (btn && !btn.disabled) { btn.click(); return true; }
            return false;
          })()`),
        "Mark Externally Completed button (workflow)",
      );

      const finalRun = await until(
        () =>
          js(
            `window.missionConsole.getWorkflowRuns('${fixture.workflow}').then(rs => rs.find(r => r.id === '${fixture.wfRun}' && ['success', 'failed'].includes(r.status)))`,
          ),
        "completed workflow run after reconciliation",
      );
      assert.equal(finalRun.status, "success", finalRun.message);

      const folderAfter = await js(`window.missionConsole.getFolder('${fixture.wfFolder}')`);
      assert.equal(
        folderAfter.timeline.filter((t) => t.action === WF_DOWNSTREAM_TEXT).length,
        1,
        "Downstream step must execute exactly once after reconciliation",
      );
      const remaining = await js("window.missionConsole.listPendingApprovals()");
      assert.equal(remaining.length, 0);
      console.log("[crash-e2e] PASS workflow-reconcile");
      return;
    }

    if (phase === "agent-crash") {
      const fixture = readFixture();

      // Kick off agent run -> pauses at T2 PRE_EXEC_SIDE_EFFECT approval
      void js(`window.missionConsole.runAgentOnce('${fixture.agentFolder}')`);
      const preApprovals = await until(
        () =>
          js(
            "window.missionConsole.listPendingApprovals().then(list => list.filter(a => a.sourceType === 'agent_run' && a.reasonCode === 'PRE_EXEC_SIDE_EFFECT')).then(list => list.length ? list : null)",
          ),
        "T2 pre-exec approval",
      );
      assert.equal(preApprovals.length, 1);
      fixture.agentRun = preApprovals[0].runId;
      writeFixture(fixture);

      // Approve T2 in the real HITL drawer -> AgentLoop writes status='running' and sends webhook ->
      // parent HTTP server hard-kills Electron mid-request before response returns.
      await js(`document.querySelector('button[title*="HITL"]').click()`);
      await until(
        () =>
          js(`(() => {
            const dialog = document.querySelector('aside[role="dialog"]');
            if (!dialog) return false;
            const btn = Array.from(dialog.querySelectorAll('button')).find(
              (b) => /^(批准并恢复|Approve & Resume)$/.test((b.textContent || '').trim())
            );
            if (btn && !btn.disabled) { btn.click(); return true; }
            return false;
          })()`),
        "Approve & Resume button (agent T2)",
      );
      await new Promise(() => {});
      return;
    }

    if (phase === "agent-reconcile") {
      const fixture = readFixture();
      const runs = await until(
        () =>
          js(
            `window.missionConsole.getAgentRuns('${fixture.agentFolder}').then(rs => rs.find(r => r.id === '${fixture.agentRun}'))`,
          ),
        "recovered agent run",
      );
      assert.equal(runs.status, "waiting_approval");
      assert.equal(runs.errorCode, "UNCERTAIN_SIDE_EFFECT_ON_CRASH");

      const approvals = await until(
        () =>
          js(
            "window.missionConsole.listPendingApprovals().then(list => list.filter(a => a.sourceType === 'agent_run' && a.reasonCode === 'UNCERTAIN_SIDE_EFFECT_ON_CRASH')).then(list => list.length ? list : null)",
          ),
        "agent T3 crash approval",
      );
      assert.equal(approvals.length, 1);
      assert.equal(approvals[0].runId, fixture.agentRun);
      assert.equal(approvals[0].riskTier, "T3");

      await js(`document.querySelector('button[title*="HITL"]').click()`);
      await until(
        () =>
          js(`(() => {
            const dialog = document.querySelector('aside[role="dialog"]');
            if (!dialog) return false;
            const btn = Array.from(dialog.querySelectorAll('button')).find(
              (b) => /^(标记外部已完成|Mark Externally Completed)$/.test((b.textContent || '').trim())
            );
            if (btn && !btn.disabled) { btn.click(); return true; }
            return false;
          })()`),
        "Mark Externally Completed button (agent)",
      );

      const finalAgentRun = await until(
        () =>
          js(
            `window.missionConsole.getAgentRuns('${fixture.agentFolder}').then(rs => rs.find(r => r.id === '${fixture.agentRun}' && ['succeeded', 'failed', 'cancelled'].includes(r.status)))`,
          ),
        "completed agent run after reconciliation",
      );
      assert.equal(finalAgentRun.status, "succeeded", finalAgentRun.error || "agent run failed");
      const remaining = await js("window.missionConsole.listPendingApprovals()");
      assert.equal(remaining.length, 0);
      console.log("[crash-e2e] PASS agent-reconcile");
    }
  }

  exercise().then(
    () => {
      if (phase !== "setup") app.exit(0);
    },
    (err) => {
      console.error("[crash-e2e] Phase error:", err);
      app.exit(1);
    },
  );
}
