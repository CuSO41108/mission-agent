import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createTestWebhook, deliveryCases } from "./feishuFixture";
import { closeDatabase, getDb, initDatabase } from "../src/core/db/client";
import { migrateDatabase } from "../src/core/db/migrate";
import {
  chatStream,
  type ChatMessage,
  type ChatOptions,
  type ChatResult,
} from "../src/core/config/deepseekClient";
import {
  deriveFeishuIdempotencyUuid,
  UncertainIntegrationStateError,
  sendFeishuText,
} from "../src/core/integrations/feishuConnector";
import {
  buildSanitizedMcpEnv,
  McpClientManager,
  normalizeMcpToolName,
  resolveSpawnCommand,
} from "../src/core/mcp/McpClientManager";
import { AgentRunRepository } from "../src/core/repositories/agentRunRepository";
import { AgentRunStepRepository } from "../src/core/repositories/agentRunStepRepository";
import { ApprovalRepository } from "../src/core/repositories/approvalRepository";
import { IntegrationRepository } from "../src/core/repositories/integrationRepository";
import { McpServerRepository } from "../src/core/repositories/mcpServerRepository";
import { createIntegration } from "../src/core/services/integrationService";
import {
  createFolder,
  createTodo,
  updateAgentConfig,
} from "../src/core/services/mutationService";
import {
  BuiltinToolProvider,
  classifyToolRiskTier,
  McpToolProvider,
  ToolRegistry,
  type ToolProvider,
} from "../src/core/tools/ToolRegistry";
import { runAgentLoop, type LlmStreamFn } from "../src/core/agent/AgentLoop";
import { AgentRunQueue } from "../src/core/agent/AgentRunQueue";
import { runAgentOnce } from "../src/core/agent/AgentService";
import type { RuntimeEvent, StreamEvent, ToolCall } from "../src/shared/types";

const TEST_MODEL_CONFIG = {
  apiKey: "test-key",
  baseUrl: "https://example.invalid/v1",
  model: "deepseek-chat",
};

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("等待条件超时");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function makeSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}

function createScriptedLlm(
  turns: Array<
    (messages: ChatMessage[], options?: ChatOptions) => {
      content?: string;
      reasoningContent?: string;
      toolCalls?: ToolCall[];
      promptTokens?: number;
      completionTokens?: number;
    }
  >,
): { streamLlm: LlmStreamFn; getCallCount: () => number; recordedMessages: ChatMessage[][] } {
  let idx = 0;
  const recordedMessages: ChatMessage[][] = [];

  const streamLlm: LlmStreamFn = async function* (
    config,
    messages,
    options,
  ): AsyncGenerator<StreamEvent, ChatResult, void> {
    recordedMessages.push(messages.map((m) => ({ ...m })));
    const handler = turns[idx];
    if (!handler) {
      throw new Error(`Scripted LLM ran out of turns at call #${idx + 1}`);
    }
    idx += 1;
    const turn = handler(messages, options);
    const content = turn.content ?? "";
    const toolCalls = turn.toolCalls ?? [];
    const promptTokens = turn.promptTokens ?? 120;
    const completionTokens = turn.completionTokens ?? 40;
    const usage = {
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
    };

    if (turn.reasoningContent) {
      yield { type: "reasoning_delta", delta: turn.reasoningContent };
    }
    if (content) {
      yield { type: "token_delta", delta: content };
    }
    for (let i = 0; i < toolCalls.length; i += 1) {
      const tc = toolCalls[i];
      yield {
        type: "tool_call_delta",
        index: i,
        id: tc.id,
        name: tc.function.name,
        argumentsDelta: tc.function.arguments,
      };
    }
    yield { type: "usage", usage };
    const finishReason = toolCalls.length > 0 ? "tool_calls" : "stop";
    yield {
      type: "done",
      finishReason,
      model: config.model,
      content,
      ...(turn.reasoningContent ? { reasoningContent: turn.reasoningContent } : {}),
      toolCalls,
      usage,
      ttftMs: 5,
      latencyMs: 12,
    };
    return {
      content,
      model: config.model,
      usage,
      ...(turn.reasoningContent ? { reasoningContent: turn.reasoningContent } : {}),
      toolCalls,
      finishReason,
      ttftMs: 5,
      latencyMs: 12,
    };
  };

  return {
    streamLlm,
    getCallCount: () => idx,
    recordedMessages,
  };
}

test("chatStream 正确解析 SSE token_delta、reasoning_delta、分片 tool_calls 参数与 usage", async () => {
  const originalFetch = globalThis.fetch;
  let capturedBody: Record<string, unknown> | null = null;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    return makeSseResponse([
      `data: ${JSON.stringify({
        model: "deepseek-reasoner",
        choices: [{ delta: { reasoning_content: "先检索" } }],
      })}\n\n`,
      `data: ${JSON.stringify({
        model: "deepseek-reasoner",
        choices: [{ delta: { reasoning_content: "材料。" } }],
      })}\n\n`,
      `data: ${JSON.stringify({
        model: "deepseek-reasoner",
        choices: [{ delta: { content: "正在" } }],
      })}\n\n`,
      `data: ${JSON.stringify({
        model: "deepseek-reasoner",
        choices: [
          {
            delta: {
              content: "调用工具",
              tool_calls: [
                {
                  index: 0,
                  id: "call_abc",
                  type: "function",
                  function: { name: "builtin__context_search", arguments: '{"que' },
                },
              ],
            },
          },
        ],
      })}\n\n`,
      `data: ${JSON.stringify({
        model: "deepseek-reasoner",
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  function: { arguments: 'ry":"存储引擎","tokenBudget":2000}' },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      })}\n\n`,
      `data: ${JSON.stringify({
        model: "deepseek-reasoner",
        choices: [],
        usage: {
          prompt_tokens: 210,
          completion_tokens: 45,
          total_tokens: 255,
          prompt_tokens_details: { cached_tokens: 100 },
        },
      })}\n\n`,
      "data: [DONE]\n\n",
    ]);
  }) as typeof fetch;

  try {
    const events: StreamEvent[] = [];
    const gen = chatStream(
      TEST_MODEL_CONFIG,
      [{ role: "user", content: "检索存储引擎资料" }],
      {
        tools: new BuiltinToolProvider().listTools().slice(0, 2),
        toolChoice: "auto",
        parallelToolCalls: true,
      },
    );

    let finalResult: ChatResult | undefined;
    while (true) {
      const next = await gen.next();
      if (next.done) {
        finalResult = next.value as ChatResult;
        break;
      }
      events.push(next.value as StreamEvent);
    }

    assert.ok(finalResult);
    assert.equal(capturedBody?.stream, true);
    assert.deepEqual(capturedBody?.stream_options, { include_usage: true });
    assert.equal(finalResult.model, "deepseek-reasoner");
    assert.equal(finalResult.reasoningContent, "先检索材料。");
    assert.equal(finalResult.content, "正在调用工具");
    assert.equal(finalResult.finishReason, "tool_calls");
    assert.equal(finalResult.toolCalls?.length, 1);
    assert.equal(finalResult.toolCalls?.[0].id, "call_abc");
    assert.equal(finalResult.toolCalls?.[0].function.name, "builtin__context_search");
    assert.deepEqual(JSON.parse(finalResult.toolCalls![0].function.arguments), {
      query: "存储引擎",
      tokenBudget: 2000,
    });
    assert.deepEqual(finalResult.usage, {
      promptTokens: 210,
      completionTokens: 45,
      totalTokens: 255,
      cachedTokens: 100,
    });
    assert.ok(events.some((e) => e.type === "reasoning_delta"));
    assert.ok(events.some((e) => e.type === "token_delta"));
    assert.ok(events.some((e) => e.type === "tool_call_delta"));
    assert.ok(events.some((e) => e.type === "done"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("AgentLoop 多步 ReAct 循环：AJV 参数校验自修复、重复调用防循环、大输出 32KB 溢出落盘", async () => {
  initDatabase({ dbPath: ":memory:" });
  migrateDatabase();
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mission-loop-state-"));

  try {
    const folder = createFolder({
      name: "多步推理测试舱",
      category: "rd",
      priority: "high",
      deadline: null,
      agentEnabled: true,
    });
    updateAgentConfig(folder.id, {
      permissions: { read: true, write: true, notify: true, create_subtask: true },
    });

    const largePayloadText = "A".repeat(40 * 1024);
    const largeToolProvider: ToolProvider = {
      kind: "builtin",
      listTools: () => [
        {
          name: "builtin__large_dump",
          description: "返回超长文本以验证 32KB 溢出落盘",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          providerKind: "builtin",
          riskTier: "T0",
          annotations: { readOnlyHint: true },
        },
      ],
      executeTool: async () => ({
        ok: true,
        output: { text: largePayloadText },
        outputText: largePayloadText,
      }),
    };

    let searchCalledWith: { folderId: string; query: string; tokenBudget: number } | null = null;
    const registry = new ToolRegistry([
      new BuiltinToolProvider({
        contextSearch: async (folderId, query, tokenBudget) => {
          searchCalledWith = { folderId, query, tokenBudget };
          return { hits: [{ citation: "[cite:m1#0]", text: "SQLite WAL 架构笔记" }] };
        },
      }),
      largeToolProvider,
    ]);

    const { run } = AgentRunRepository.enqueue({ folderId: folder.id, source: "manual" });
    AgentRunRepository.claim(run.id);

    const events: RuntimeEvent[] = [];
    const scripted = createScriptedLlm([
      // Turn 0: 并行调用 T0 + 错误参数的 T1 todo_create（缺 title）
      () => ({
        reasoningContent: "先查概况并创建待办",
        toolCalls: [
          {
            id: "tc_overview_1",
            type: "function",
            function: { name: "builtin__folder_overview", arguments: "{}" },
          },
          {
            id: "tc_bad_todo",
            type: "function",
            function: { name: "builtin__todo_create", arguments: '{"assignee":"human"}' },
          },
        ],
      }),
      // Turn 1: 收到 INVALID_TOOL_ARGS 后自修复 + 调用注入的 context_search + 触发 32KB 大输出落盘
      (messages) => {
        const badToolMsg = messages.find(
          (m) => m.role === "tool" && m.tool_call_id === "tc_bad_todo",
        );
        assert.ok(badToolMsg && typeof badToolMsg.content === "string");
        assert.match(badToolMsg.content, /INVALID_TOOL_ARGS/);
        return {
          toolCalls: [
            {
              id: "tc_good_todo",
              type: "function",
              function: {
                name: "builtin__todo_create",
                arguments: '{"title":"补充压测报告","assignee":"human"}',
              },
            },
            {
              id: "tc_search",
              type: "function",
              function: {
                name: "builtin__context_search",
                arguments: '{"query":"SQLite WAL","tokenBudget":2048}',
              },
            },
            {
              id: "tc_large",
              type: "function",
              function: { name: "builtin__large_dump", arguments: "{}" },
            },
          ],
        };
      },
      // Turn 2: 重复调用相同参数的 builtin__folder_overview({}) 触发 duplicate >= 2 拦截
      (messages) => {
        const largeMsg = messages.find(
          (m) => m.role === "tool" && m.tool_call_id === "tc_large",
        );
        assert.ok(largeMsg && typeof largeMsg.content === "string");
        assert.match(largeMsg.content, /outputRef/);
        return {
          toolCalls: [
            {
              id: "tc_overview_dup",
              type: "function",
              function: { name: "builtin__folder_overview", arguments: "{}" },
            },
          ],
        };
      },
      // Turn 3: 看到 LOOP_DETECTED 观测后直接给出最终总结
      (messages) => {
        const dupMsg = messages.find(
          (m) => m.role === "tool" && m.tool_call_id === "tc_overview_dup",
        );
        assert.ok(dupMsg && typeof dupMsg.content === "string");
        assert.match(dupMsg.content, /LOOP_DETECTED/);
        return {
          content: "已完成检索并创建待办：补充压测报告。",
        };
      },
    ]);

    const outcome = await runAgentLoop({
      runId: run.id,
      folderId: folder.id,
      config: TEST_MODEL_CONFIG,
      systemPrompt: "你是测试 Agent",
      userMessage: "请检查任务舱并补充待办",
      toolRegistry: registry,
      stateRoot,
      emitRuntimeEvent: (ev) => events.push(ev),
      streamLlm: scripted.streamLlm,
    });

    assert.equal(outcome.status, "succeeded");
    assert.equal(outcome.content, "已完成检索并创建待办：补充压测报告。");
    assert.deepEqual(searchCalledWith, {
      folderId: folder.id,
      query: "SQLite WAL",
      tokenBudget: 2048,
    });

    const steps = AgentRunStepRepository.listByRun(run.id);
    // 验证 SQLite 中只记录 step 边界（4 个 llm_turn + 6 个 tool_call = 10 行），不含逐 token 写入
    assert.equal(steps.length, 10);
    const badStep = steps.find((s) => s.toolCallId === "tc_bad_todo");
    assert.equal(badStep?.status, "failed");
    assert.match(badStep?.error ?? "", /参数校验失败/);

    const dupStep = steps.find((s) => s.toolCallId === "tc_overview_dup");
    assert.equal(dupStep?.status, "failed");
    assert.match(dupStep?.error ?? "", /LOOP_DETECTED/);

    const largeStep = steps.find((s) => s.toolCallId === "tc_large");
    assert.equal(largeStep?.status, "succeeded");
    assert.ok(largeStep?.outputRef && fs.existsSync(largeStep.outputRef));
    assert.ok(Buffer.byteLength(largeStep?.outputJson ?? "", "utf8") < 10_000);

    assert.ok(events.some((e) => e.type === "token_delta"));
    assert.ok(events.some((e) => e.type === "reasoning_delta"));
    assert.ok(events.some((e) => e.type === "tool_call_started"));
    assert.ok(events.some((e) => e.type === "tool_call_finished"));
  } finally {
    fs.rmSync(stateRoot, { recursive: true, force: true });
    closeDatabase();
  }
});

test("HITL T2 审批全链路：暂停释放锁 -> 状态漂移触发 APPROVAL_STATE_DRIFT -> forceOverrideEtag 批准恢复并复用已完成步骤", async () => {
  initDatabase({ dbPath: ":memory:" });
  migrateDatabase();
  const originalFetch = globalThis.fetch;

  let feishuSendCalls = 0;
  let lastFeishuSentText = "";
  let overviewExecCount = 0;

  try {
    const folder = createFolder({
      name: "飞书外发审批舱",
      category: "ops",
      priority: "high",
      deadline: null,
      agentEnabled: true,
    });
    updateAgentConfig(folder.id, {
      permissions: { read: true, write: true, notify: true, create_subtask: true },
    });

    const feishu = createIntegration({
      name: "项目告警群",
      type: "chat",
      description: "HITL 测试飞书群",
      config: {
        provider: "Feishu",
        account: "",
        endpoint: "https://open.feishu.cn",
        imapHost: "",
        imapPort: null,
        smtpHost: "",
        smtpPort: null,
        webhookUrl: "",
        authType: "webhook",
        mode: "feishu_webhook",
        targets: [{ id: "webhook", name: "项目告警群", kind: "webhook" }],
      },
      secrets: {
        webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/hitl-test",
      },
    });
    IntegrationRepository.updateStatus(feishu.id, "connected");

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      feishuSendCalls += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        content?: { text?: string };
      };
      lastFeishuSentText = body.content?.text ?? "";
      return new Response(JSON.stringify({ code: 0, msg: "ok" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const builtin = new BuiltinToolProvider();
    const countedProvider: ToolProvider = {
      kind: "builtin",
      listTools: () => builtin.listTools(),
      executeTool: async (toolName, args, ctx) => {
        if (toolName === "builtin__folder_overview") {
          overviewExecCount += 1;
        }
        return builtin.executeTool(toolName, args, ctx);
      },
    };
    const registry = new ToolRegistry([countedProvider]);

    const scripted = createScriptedLlm([
      // Turn 0: 调用 T0 overview + T2 feishu_send
      () => ({
        toolCalls: [
          {
            id: "tc_t0_overview",
            type: "function",
            function: { name: "builtin__folder_overview", arguments: "{}" },
          },
          {
            id: "tc_t2_feishu",
            type: "function",
            function: {
              name: "builtin__feishu_send",
              arguments: JSON.stringify({
                integrationId: feishu.id,
                targetId: "webhook",
                text: "原始草稿消息",
              }),
            },
          },
        ],
      }),
      // Turn 1（审批通过恢复后）：确认已发送并收尾
      (messages) => {
        const feishuObs = messages.find(
          (m) => m.role === "tool" && m.tool_call_id === "tc_t2_feishu",
        );
        assert.ok(feishuObs && typeof feishuObs.content === "string");
        assert.match(feishuObs.content, /"sent":true/);
        return { content: "飞书通知已审批并发送成功。" };
      },
    ]);

    const queue = new AgentRunQueue(runAgentOnce);
    const runtimeEvents: RuntimeEvent[] = [];
    queue.configure(
      () => ({
        config: TEST_MODEL_CONFIG,
        options: {
          toolRegistry: registry,
          streamLlm: scripted.streamLlm,
        },
      }),
      undefined,
      {
        onRuntimeEvent: (ev) => runtimeEvents.push(ev),
        toolRegistry: registry,
      },
    );

    const { run } = queue.enqueue({ folderId: folder.id, source: "manual" });

    // 1. 等待暂停在 waiting_approval
    await waitUntil(() => AgentRunRepository.getById(run.id)?.status === "waiting_approval");
    assert.equal(feishuSendCalls, 0);
    assert.equal(overviewExecCount, 1);
    // 2. 验证独占资源锁已释放（防止审批等待饿死任务舱）
    assert.equal(AgentRunRepository.hasLockForKey(run.lockKey), false);

    const pending = ApprovalRepository.listPending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].riskTier, "T2");
    assert.equal(pending[0].reasonCode, "PRE_EXEC_SIDE_EFFECT");
    assert.ok(pending[0].stateEtag);

    // 3. 在审批等待期间修改任务舱待办，造成 state_etag 漂移
    createTodo(folder.id, {
      title: "等待审批期间新增的变更",
      dueDate: null,
      assignee: "human",
    });

    const driftResult = await queue.resolveApproval(pending[0].id, {
      action: "approve",
    });
    assert.equal(driftResult.ok, false);
    if (!driftResult.ok) {
      assert.equal(driftResult.errorCode, "APPROVAL_STATE_DRIFT");
      assert.ok(driftResult.drift);
      assert.notEqual(driftResult.drift.expectedEtag, driftResult.drift.actualEtag);
    }
    assert.equal(ApprovalRepository.getById(pending[0].id)?.status, "pending");

    // 4. 用户复核后使用 forceOverrideEtag + editedArgs 批准并恢复执行
    getDb().exec(`CREATE TEMP TRIGGER fail_resume BEFORE UPDATE OF status ON agent_runs
      WHEN NEW.status = 'queued' BEGIN SELECT RAISE(ABORT, 'injected resume failure'); END;`);
    const rolledBack = await queue.resolveApproval(pending[0].id, {
      action: "approve", forceOverrideEtag: true,
    });
    assert.equal(rolledBack.ok, false);
    assert.equal(ApprovalRepository.getById(pending[0].id)?.status, "pending");
    assert.equal(AgentRunRepository.getById(run.id)?.status, "waiting_approval");
    getDb().exec("DROP TRIGGER fail_resume");

    const approvedResult = await queue.resolveApproval(pending[0].id, {
      action: "approve",
      forceOverrideEtag: true,
      editedArgs: {
        integrationId: feishu.id,
        targetId: "webhook",
        text: "人工修订后的正式通知",
      },
      decisionNote: "已确认变更，按修订文案发送",
    });
    assert.equal(approvedResult.ok, true);
    if (approvedResult.ok) {
      assert.equal(approvedResult.resumed, true);
    }

    // 5. 验证双击 CAS 防重入
    const doubleClick = await queue.resolveApproval(pending[0].id, {
      action: "approve",
      forceOverrideEtag: true,
    });
    assert.equal(doubleClick.ok, false);
    if (!doubleClick.ok) {
      assert.equal(doubleClick.errorCode, "APPROVAL_ALREADY_DECIDED");
    }

    // 6. 等待 Run 完成并验证：飞书发出修订文案、Turn 0 LLM 和 T0 工具均未重跑！
    await waitUntil(() => AgentRunRepository.getById(run.id)?.status === "succeeded");
    assert.equal(feishuSendCalls, 1);
    assert.equal(lastFeishuSentText, "人工修订后的正式通知");
    assert.equal(overviewExecCount, 1);
    assert.equal(scripted.getCallCount(), 2);
    assert.ok(runtimeEvents.some((e) => e.type === "approval_required"));
    assert.ok(runtimeEvents.some((e) => e.type === "approval_resolved"));
    queue.stop();
  } finally {
    globalThis.fetch = originalFetch;
    closeDatabase();
  }
});

test("步骤感知崩溃恢复：运行中 T2 升级为 T3 UNCERTAIN_SIDE_EFFECT_ON_CRASH，经 mark_externally_completed 无重发完成", async () => {
  initDatabase({ dbPath: ":memory:" });
  migrateDatabase();

  let feishuCalledOnResume = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    feishuCalledOnResume = true;
    return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  }) as typeof fetch;

  try {
    const crashFolder = createFolder({
      name: "副作用崩溃恢复舱",
      category: "ops",
      priority: "high",
      deadline: null,
      agentEnabled: true,
    });
    const nonSideEffectFolder = createFolder({
      name: "普通中断恢复舱",
      category: "rd",
      priority: "medium",
      deadline: null,
      agentEnabled: true,
    });

    // Run 1: 模拟正在执行 T2 feishu_send 时进程崩溃
    const { run: crashRun } = AgentRunRepository.enqueue({
      folderId: crashFolder.id,
      source: "manual",
    });
    AgentRunRepository.claim(crashRun.id);
    AgentRunStepRepository.insert({
      runId: crashRun.id,
      stepIndex: 0,
      subIndex: 0,
      stepType: "llm_turn",
      status: "succeeded",
      model: "deepseek-chat",
      outputJson: JSON.stringify({
        content: "",
        toolCalls: [
          {
            id: "tc_crash_feishu",
            type: "function",
            function: {
              name: "builtin__feishu_send",
              arguments: JSON.stringify({
                integrationId: "int-1",
                targetId: "webhook",
                text: "崩溃前发送中",
              }),
            },
          },
        ],
        finishReason: "tool_calls",
      }),
    });
    const crashingStep = AgentRunStepRepository.insert({
      runId: crashRun.id,
      stepIndex: 0,
      subIndex: 1,
      stepType: "tool_call",
      status: "running",
      toolCallId: "tc_crash_feishu",
      toolName: "builtin__feishu_send",
      argsJson: JSON.stringify({
        integrationId: "int-1",
        targetId: "webhook",
        text: "崩溃前发送中",
      }),
      riskTier: "T2",
      startedAt: Date.now(),
    });

    // Run 2: 模拟正在执行 llm_turn（非副作用）时崩溃，但第 0 步已完成
    const { run: interruptedRun } = AgentRunRepository.enqueue({
      folderId: nonSideEffectFolder.id,
      source: "manual",
    });
    AgentRunRepository.claim(interruptedRun.id);
    const doneStep = AgentRunStepRepository.insert({
      runId: interruptedRun.id,
      stepIndex: 0,
      subIndex: 0,
      stepType: "llm_turn",
      status: "succeeded",
      model: "deepseek-chat",
      outputJson: JSON.stringify({ content: "中间进展", toolCalls: [], finishReason: "stop" }),
    });
    const runningLlmStep = AgentRunStepRepository.insert({
      runId: interruptedRun.id,
      stepIndex: 1,
      subIndex: 0,
      stepType: "llm_turn",
      status: "running",
      model: "deepseek-chat",
    });

    const recovered = AgentRunRepository.recoverInterruptedRuns();
    assert.equal(recovered, 2);

    // 验证 Run 1 升级为 T3 UNCERTAIN_SIDE_EFFECT_ON_CRASH
    const recoveredCrashRun = AgentRunRepository.getById(crashRun.id);
    assert.equal(recoveredCrashRun?.status, "waiting_approval");
    assert.equal(AgentRunStepRepository.getById(crashingStep.id)?.status, "waiting_approval");
    const approvals = ApprovalRepository.listByRun(crashRun.id);
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].riskTier, "T3");
    assert.equal(approvals[0].reasonCode, "UNCERTAIN_SIDE_EFFECT_ON_CRASH");
    assert.equal(approvals[0].status, "pending");

    // 验证 Run 2 保留已完成步骤且置为 interrupted
    assert.equal(AgentRunRepository.getById(interruptedRun.id)?.status, "interrupted");
    assert.equal(AgentRunStepRepository.getById(doneStep.id)?.status, "succeeded");
    assert.equal(AgentRunStepRepository.getById(runningLlmStep.id)?.status, "failed");

    // 人工确认飞书已送达：mark_externally_completed -> 跳过重发并继续完成 Run 1
    const scripted = createScriptedLlm([
      (messages) => {
        const toolMsg = messages.find(
          (m) => m.role === "tool" && m.tool_call_id === "tc_crash_feishu",
        );
        assert.ok(toolMsg && typeof toolMsg.content === "string");
        assert.match(toolMsg.content, /markedExternallyCompleted/);
        return { content: "已收到人工确认，无需重发，任务结束。" };
      },
    ]);
    const queue = new AgentRunQueue(runAgentOnce);
    queue.configure(() => ({
      config: TEST_MODEL_CONFIG,
      options: { streamLlm: scripted.streamLlm },
    }));

    const resolved = await queue.resolveApproval(approvals[0].id, {
      action: "mark_externally_completed",
      decisionNote: "群里已看到该消息",
    });
    assert.equal(resolved.ok, true);
    await waitUntil(() => AgentRunRepository.getById(crashRun.id)?.status === "succeeded");
    assert.equal(feishuCalledOnResume, false);
    assert.equal(AgentRunStepRepository.getById(crashingStep.id)?.status, "succeeded");
    queue.stop();
  } finally {
    globalThis.fetch = originalFetch;
    closeDatabase();
  }
});

function createTestApp() {
  const feishuApp = createIntegration({
    name: "自建应用机器人",
    type: "chat",
    description: "测试 sha256 uuid",
    config: {
      provider: "Feishu",
      account: "",
      endpoint: "https://open.feishu.cn",
      imapHost: "",
      imapPort: null,
      smtpHost: "",
      smtpPort: null,
      webhookUrl: "",
      authType: "oauth2",
      mode: "feishu_app",
      targets: [{ id: "oc_1", name: "产品群", kind: "chat" }],
    },
    secrets: { clientId: "cli_123", clientSecret: "sec_456" },
  });
  IntegrationRepository.updateStatus(feishuApp.id, "connected");
  return feishuApp;
}

test("飞书发送前取消、令牌获取中取消和重试等待超时", async (t) => {
  initDatabase({ dbPath: ":memory:" });
  migrateDatabase();
  t.after(closeDatabase);
  const input = {
    integrationId: createTestApp().id, targetId: "oc_1", text: "测试", idempotencyKey: "send-1",
  };
  let tokens = 0;
  let sends = 0;
  const controller = new AbortController();
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).includes("tenant_access_token")) {
      tokens++;
      if (tokens === 1) {
        controller.abort();
        assert.equal(init.signal.aborted, true);
      }
      return Response.json({ code: 0, tenant_access_token: "tok" });
    }
    sends++;
    throw new TypeError("connection reset");
  });
  await assert.rejects(sendFeishuText({ ...input, signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.equal(tokens, 0);
  await assert.rejects(sendFeishuText({ ...input, signal: controller.signal }), { name: "AbortError" });
  assert.equal(sends, 0);
  await assert.rejects(sendFeishuText({ ...input, timeoutMs: 50 }), UncertainIntegrationStateError);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(tokens, 2);
  assert.equal(sends, 1, "超时后不能继续重试");
});

test("总时限截断工具超时，定时器早于墙钟触发时仍归因 WALL_TIME_EXCEEDED", async (t) => {
  initDatabase({ dbPath: ":memory:" });
  migrateDatabase();
  t.after(closeDatabase);
  const folder = createFolder({
    name: "总时限", category: "ops", priority: "high", deadline: null, agentEnabled: true,
  });
  const { run } = AgentRunRepository.enqueue({ folderId: folder.id, source: "manual" });
  AgentRunRepository.claim(run.id);
  const start = Date.now();
  let now = start;
  t.mock.method(Date, "now", () => now);
  const registry = new ToolRegistry([{
    kind: "builtin",
    listTools: () => new BuiltinToolProvider().listTools(),
    async executeTool(_name, _args, context) {
      assert.equal(context.timeoutMs, 40);
      now = start + 49;
      return new Promise(() => {}); // 真实定时器运行，墙钟停在截止前 1ms。
    },
  }]);
  const scripted = createScriptedLlm([() => {
    now = start + 10;
    return { toolCalls: [{
      id: "read", type: "function", function: { name: "builtin__folder_overview", arguments: "{}" },
    }] };
  }]);
  const result = await runAgentLoop({
    runId: run.id, folderId: folder.id, config: TEST_MODEL_CONFIG, systemPrompt: "", userMessage: "",
    streamLlm: scripted.streamLlm, toolRegistry: registry, maxWallTimeMs: 50, toolTimeoutMs: 5_000,
  });
  assert.equal(result.errorCode, "WALL_TIME_EXCEEDED");
  assert.match(result.error!, /50ms/);
  assert.doesNotMatch(result.error!, /5000ms/);
});

test("MCP 自身的短超时保留实际时长，即使外层工具时限受总时限约束", async (t) => {
  initDatabase({ dbPath: ":memory:" });
  migrateDatabase();
  const folder = createFolder({
    name: "MCP 时限", category: "ops", priority: "high", deadline: null, agentEnabled: true,
  });
  const server = McpServerRepository.upsert({
    name: "测试", slug: "slow", transport: "stdio", command: "node",
    args: [], envAllowlist: [], cwd: os.tmpdir(), enabled: true, trustLevel: "trusted",
  });
  const manager = new McpClientManager({
    callTimeoutMs: 25,
    transportFactory: () => ({
      transport: { close: async () => undefined },
      client: {
        connect: async () => undefined, close: async () => undefined,
        listTools: async () => ({ tools: [
          { name: "read", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
          { name: "lookup", inputSchema: { type: "object" }, annotations: { readOnlyHint: true, openWorldHint: true } },
          { name: "write", inputSchema: { type: "object" }, annotations: { openWorldHint: true } },
        ] }),
        callTool: () => new Promise(() => {}),
      },
    }),
  });
  t.after(async () => { await manager.disposeAll(); closeDatabase(); });
  const { tools } = await manager.testServerConnection(server.id);
  const registry = new ToolRegistry([new McpToolProvider(manager)]);
  const { run } = AgentRunRepository.enqueue({ folderId: folder.id, source: "manual" });
  AgentRunRepository.claim(run.id);
  const scripted = createScriptedLlm([() => ({ toolCalls: [{
    id: "read", type: "function", function: { name: tools[0].exposedName, arguments: "{}" },
  }] })]);
  const result = await runAgentLoop({
    runId: run.id, folderId: folder.id, config: TEST_MODEL_CONFIG, systemPrompt: "", userMessage: "",
    streamLlm: scripted.streamLlm, toolRegistry: registry, maxWallTimeMs: 2_000, toolTimeoutMs: 5_000,
  });
  assert.equal(result.errorCode, "TOOL_TIMEOUT");
  assert.ok(result.error?.includes(tools[0].exposedName));
  assert.match(result.error!, /25ms/);
  assert.doesNotMatch(result.error!, /5000ms/);

  // 可信服务的外部查询仍须审批，但超时不需要对账。写操作则必须对账。
  for (const name of ["lookup", "write"]) {
    const tool = tools.find((item) => item.name === name)!;
    assert.equal((await registry.getTool(tool.exposedName))?.definition.riskTier, "T2");
    const outcome = await registry.executeTool(tool.exposedName, {}, {
      folderId: folder.id, runId: run.id, stepId: name, stepIndex: 1, idempotencyKey: name,
    });
    assert.equal(outcome.errorCode, name === "lookup" ? "TOOL_TIMEOUT" : "UNCERTAIN_SIDE_EFFECT");
  }
});

for (const mode of ["tool", "wall", "cancel"] as const) {
  test(`工具截止时间 ${mode}：只读工具退出，释放队列并忽略迟到结果`, async (t) => {
    initDatabase({ dbPath: ":memory:" });
    migrateDatabase();
    const queue = new AgentRunQueue();
    t.after(() => { queue.stop(); closeDatabase(); });
    const makeFolder = (name: string) => createFolder({
      name, category: "ops", priority: "high", deadline: null, agentEnabled: true,
    });
    const first = makeFolder("慢工具");
    const next = makeFolder("后续任务");
    let pendingSignal: AbortSignal | undefined;
    let finish: () => void;
    const late = new Promise<void>((resolve) => { finish = resolve; });
    const registry = new ToolRegistry([{
      kind: "builtin",
      listTools: () => new BuiltinToolProvider().listTools(),
      async executeTool(_name, _args, context) {
        pendingSignal = context.signal;
        await late; // 模拟无法取消的第三方调用
        return { ok: true, output: {}, outputText: "late" };
      },
    }]);
    const scripted = createScriptedLlm([
      () => ({ toolCalls: [{
        id: "read", type: "function", function: { name: "builtin__folder_overview", arguments: "{}" },
      }] }),
      () => ({ content: "已完成" }),
    ]);
    queue.configure(() => ({ config: TEST_MODEL_CONFIG, options: {
      toolRegistry: registry, streamLlm: scripted.streamLlm,
      toolTimeoutMs: mode === "tool" ? 100 : 5_000,
      maxWallTimeMs: mode === "wall" ? 150 : 5_000,
    } }));
    const { run } = queue.enqueue({ folderId: first.id, source: "manual" });
    const queued = queue.enqueue({ folderId: next.id, source: "manual" }).run;
    await waitUntil(() => Boolean(pendingSignal));
    assert.equal(AgentRunRepository.getById(queued.id)?.status, "queued");
    if (mode === "cancel") queue.cancel(run.id);
    await waitUntil(() => AgentRunRepository.getById(queued.id)?.status === "succeeded");
    assert.equal(pendingSignal.aborted, true);
    assert.equal(AgentRunRepository.hasLockForKey(run.lockKey), false);
    assert.equal(AgentRunRepository.getById(run.id)?.errorCode,
      mode === "cancel" ? "USER_CANCELLED" : mode === "wall" ? "WALL_TIME_EXCEEDED" : "TOOL_TIMEOUT");
    const step = AgentRunStepRepository.listByRun(run.id).find((s) => s.toolName === "builtin__folder_overview")!;
    assert.ok(step.latencyMs >= 0);
    assert.equal(JSON.parse(step.outputJson!).errorCode, mode === "cancel" ? "RUN_CANCELLED" : "TOOL_TIMEOUT");
    finish();
    await new Promise(setImmediate);
    assert.deepEqual(AgentRunStepRepository.getById(step.id), step);
  });
}

for (const [phase, cancel] of [["headers", false], ["body", true], ["body", false]] as const) {
  test(`Webhook 截止时间 ${phase} ${cancel ? "取消" : "超时"}：中断真实 HTTP 等待并暂停对账`, async (t) => {
    initDatabase({ dbPath: ":memory:" });
    migrateDatabase();
    const queue = new AgentRunQueue();
    let received = 0;
    let closed = false;
    const server = createServer((req, res) => {
      received++;
      req.resume();
      res.on("close", () => { closed = true; });
      if (phase === "body") res.write('{"code":');
    });
    t.after(() => {
      queue.stop();
      server.closeAllConnections();
      server.close();
      closeDatabase();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, "fetch", (_url, init) =>
      realFetch(`http://127.0.0.1:${address.port}`, init));
    const folder = createFolder({
      name: "慢请求", category: "ops", priority: "high", deadline: null, agentEnabled: true,
    });
    const args = createTestWebhook();
    const scripted = createScriptedLlm([() => ({ toolCalls: [{
      id: "slow", type: "function",
      function: { name: "builtin__feishu_send", arguments: JSON.stringify(args) },
    }] })]);
    queue.configure(() => ({ config: TEST_MODEL_CONFIG, options: {
      streamLlm: scripted.streamLlm, toolTimeoutMs: cancel ? 5_000 : 400,
    } }));
    const { run } = queue.enqueue({ folderId: folder.id, source: "manual" });
    await waitUntil(() => ApprovalRepository.listPending().length === 1);
    const initial = ApprovalRepository.listPending()[0];
    assert.ok((await queue.resolveApproval(initial.id, { action: "approve" })).ok);
    await waitUntil(() => received > 0);
    if (cancel) queue.cancel(run.id);
    await waitUntil(() => closed && AgentRunRepository.getById(run.id)?.status === "waiting_approval");
    assert.equal(AgentRunRepository.hasLockForKey(run.lockKey), false);
    assert.equal(received, 1);
    assert.deepEqual(ApprovalRepository.listPending().map((a) => a.riskTier), ["T3"]);
    const step = AgentRunStepRepository.getById(initial.stepId)!;
    assert.match(step.error!, cancel ? /取消/ : /超时/);
    assert.equal(scripted.getCallCount(), 1);
  });
}

for (const scenario of deliveryCases) {
  test(`Agent Webhook ${scenario.name}：审批、对账与恢复`, async (t) => {
    initDatabase({ dbPath: ":memory:" });
    migrateDatabase();
    const queue = new AgentRunQueue(runAgentOnce);
    t.after(() => { queue.stop(); closeDatabase(); });
    const folder = createFolder({
      name: "对账", category: "ops", priority: "high", deadline: null, agentEnabled: true,
    });
    const args = createTestWebhook();
    let sends = 0;
    t.mock.method(globalThis, "fetch", async () =>
      ++sends === 1 ? scenario.response() : Response.json({ StatusCode: 0 }));
    const scripted = createScriptedLlm([
      () => ({ toolCalls: [{
        id: "send", type: "function",
        function: { name: "builtin__feishu_send", arguments: JSON.stringify(args) },
      }] }),
      () => ({ content: "结束" }),
    ]);
    queue.configure(() => ({ config: TEST_MODEL_CONFIG, options: { streamLlm: scripted.streamLlm } }));
    const { run } = queue.enqueue({ folderId: folder.id, source: "manual" });
    await waitUntil(() => ApprovalRepository.listPending().length === 1);
    const initial = ApprovalRepository.listPending()[0];
    assert.equal(sends, 0);
    assert.ok((await queue.resolveApproval(initial.id, { action: "approve" })).ok);
    await waitUntil(() => sends > 0 && AgentRunRepository.getById(run.id)?.status !== "running");
    const step = () => AgentRunStepRepository.getById(initial.stepId)!;
    assert.equal(sends, 1);
    if (scenario.outcome === "unknown") {
      assert.equal(AgentRunRepository.getById(run.id)?.status, "waiting_approval");
      assert.equal(AgentRunRepository.hasLockForKey(run.lockKey), false);
      assert.equal(step().status, "waiting_approval");
      assert.equal(scripted.getCallCount(), 1);
      AgentRunRepository.recoverInterruptedRuns();
      const pending = ApprovalRepository.listPending();
      assert.equal(pending.length, 1);
      assert.equal(pending[0].riskTier, "T3");
      assert.equal(pending[0].idempotencyKey, initial.idempotencyKey);
      const retry = scenario.name === "断连";
      assert.ok((await queue.resolveApproval(pending[0].id, {
        action: retry ? "approve" : "mark_externally_completed",
      })).ok);
      await waitUntil(() => AgentRunRepository.getById(run.id)?.status === "succeeded");
      assert.equal(sends, retry ? 2 : 1);
      assert.match(step().outputJson!, retry ? /"sent":true/ : /markedExternallyCompleted/);
    } else {
      assert.equal(step().status, scenario.outcome === "sent" ? "succeeded" : "failed");
      assert.equal(JSON.parse(step().outputJson!).sent === true, scenario.outcome === "sent");
    }
    assert.equal(ApprovalRepository.listPending().length, 0);
    assert.equal(scripted.getCallCount(), 2);
  });
}

test("Feishu sha256 幂等键防截断碰撞 + McpClientManager env 白名单清洗与风险分级", async () => {
  initDatabase({ dbPath: ":memory:" });
  migrateDatabase();
  const originalFetch = globalThis.fetch;

  try {
    // 1. Feishu sha256 uuid 长度（40 hex）与长前缀唯一性
    const prefix = "run-20261203-very-long-run-identifier-shared-prefix-1234567890";
    const uuidA = deriveFeishuIdempotencyUuid(`${prefix}:step-a`);
    const uuidB = deriveFeishuIdempotencyUuid(`${prefix}:step-b`);
    assert.equal(uuidA.length, 40);
    assert.equal(uuidB.length, 40);
    assert.match(uuidA, /^[0-9a-f]{40}$/);
    assert.notEqual(uuidA, uuidB);

    // 同一逻辑发送即使响应丢失也要在请求体中复用 uuid。
    const feishuApp = createTestApp();

    const requests: { url: URL; uuid: string }[] = [];
    globalThis.fetch = async (url, init) => {
      if (String(url).includes("tenant_access_token")) {
        return Response.json({ code: 0, tenant_access_token: "tok" });
      }
      requests.push({ url: new URL(String(url)), uuid: JSON.parse(String(init?.body)).uuid });
      if (requests.length < 3) throw new TypeError("connection reset");
      return Response.json({ code: 0, data: { message_id: "om_1" } });
    };

    const payload = { integrationId: feishuApp.id, targetId: "oc_1", text: "hello" };
    await sendFeishuText({ ...payload, idempotencyKey: `${prefix}:step-a` });
    await sendFeishuText({ ...payload, idempotencyKey: `${prefix}:step-b` });
    assert.deepEqual(requests.map((r) => r.uuid), [uuidA, uuidA, uuidA, uuidB]);
    for (const { url } of requests) {
      assert.equal(url.searchParams.has("uuid"), false);
      assert.equal(url.searchParams.get("receive_id_type"), "chat_id");
    }

    // 2. McpClientManager env 白名单严格清洗
    const sanitized = buildSanitizedMcpEnv(["GITHUB_TOKEN"], {
      PATH: "C:\\Windows\\System32",
      SYSTEMROOT: "C:\\Windows",
      COMSPEC: "C:\\Windows\\System32\\cmd.exe",
      USERPROFILE: "C:\\Users\\dev",
      TEMP: "C:\\Temp",
      GITHUB_TOKEN: "ghp_allowed",
      DEEPSEEK_API_KEY: "sk-must-not-leak",
      FEISHU_APP_SECRET: "secret-must-not-leak",
      AWS_SECRET_ACCESS_KEY: "aws-must-not-leak",
    });
    assert.equal(sanitized.PATH, "C:\\Windows\\System32");
    assert.equal(sanitized.GITHUB_TOKEN, "ghp_allowed");
    assert.equal("DEEPSEEK_API_KEY" in sanitized, false);
    assert.equal("FEISHU_APP_SECRET" in sanitized, false);
    assert.equal("AWS_SECRET_ACCESS_KEY" in sanitized, false);

    // 3. Windows 命令映射 & 工具名 <= 64 字符规范化
    assert.equal(resolveSpawnCommand("npx", "win32"), "npx.cmd");
    assert.equal(resolveSpawnCommand("npm", "win32"), "npm.cmd");
    assert.equal(resolveSpawnCommand("npx", "linux"), "npx");
    const longName = normalizeMcpToolName(
      "enterprise-github-server-slug",
      "create_or_update_pull_request_review_comment_with_very_long_name",
    );
    assert.ok(longName.length <= 64);
    assert.match(longName, /^[a-zA-Z0-9_-]{1,64}$/);

    // 4. 风险分级：未信任 MCP Server 即使声明 readOnlyHint=true 也必须 >= T2；destructiveHint 强制 T3
    assert.equal(
      classifyToolRiskTier({
        providerKind: "mcp",
        trustLevel: "untrusted",
        annotations: { readOnlyHint: true },
      }),
      "T2",
    );
    assert.equal(
      classifyToolRiskTier({
        providerKind: "mcp",
        trustLevel: "trusted",
        annotations: { readOnlyHint: true },
      }),
      "T0",
    );
    assert.equal(
      classifyToolRiskTier({
        providerKind: "mcp",
        trustLevel: "trusted",
        annotations: { readOnlyHint: true, destructiveHint: true },
      }),
      "T3",
    );

    // 5. MCP Server 持久化 + 工具发现缓存 + McpToolProvider 风险映射
    const savedServer = McpServerRepository.upsert({
      name: "GitHub Local",
      slug: "github",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      envAllowlist: ["GITHUB_TOKEN"],
      cwd: os.tmpdir(),
      enabled: true,
      trustLevel: "untrusted",
    });

    const manager = new McpClientManager({
      defaultCwd: os.tmpdir(),
      transportFactory: () => ({
        transport: {
          close: async () => undefined,
        },
        client: {
          connect: async () => undefined,
          close: async () => undefined,
          listTools: async () => ({
            tools: [
              {
                name: "get_issue",
                description: "Read GitHub issue",
                inputSchema: {
                  type: "object",
                  properties: { issueNumber: { type: "integer" } },
                  required: ["issueNumber"],
                },
                annotations: { readOnlyHint: true },
              },
            ],
          }),
          callTool: async ({ name, arguments: args }) => ({
            content: [{ type: "text", text: `called ${name} with ${JSON.stringify(args)}` }],
          }),
        },
      }),
    });

    const testRes = await manager.testServerConnection(savedServer.id);
    assert.equal(testRes.ok, true);
    assert.equal(testRes.tools.length, 1);
    assert.equal(testRes.tools[0].exposedName, "mcp__github__get_issue");

    const mcpProvider = new McpToolProvider(manager);
    const exposedTools = mcpProvider.listTools();
    assert.equal(exposedTools.length, 1);
    assert.equal(exposedTools[0].riskTier, "T2"); // untrusted server floors at T2!
    await manager.disposeAll();
  } finally {
    globalThis.fetch = originalFetch;
    closeDatabase();
  }
});

test("chatStream 支持 TTFT 超时、idle-chunk 超时与 AbortSignal 取消", async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 1. TTFT 超时
    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
          once: true,
        });
      })) as typeof fetch;

    await assert.rejects(async () => {
      const gen = chatStream(
        TEST_MODEL_CONFIG,
        [{ role: "user", content: "hi" }],
        { ttftTimeoutMs: 20, idleChunkTimeoutMs: 200 },
      );
      await gen.next();
    }, /TTFT 20ms/);

    // 2. idle-chunk 超时（先收到首块，随后流挂起）
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n`,
            ),
          );
          init?.signal?.addEventListener(
            "abort",
            () => controller.error(new Error("aborted")),
            { once: true },
          );
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }) as typeof fetch;

    await assert.rejects(async () => {
      const gen = chatStream(
        TEST_MODEL_CONFIG,
        [{ role: "user", content: "hi" }],
        { ttftTimeoutMs: 200, idleChunkTimeoutMs: 25 },
      );
      const first = await gen.next();
      assert.equal(first.done, false);
      await gen.next();
    }, /流空闲 25ms/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("HITL reject 支持回喂 LLM 调整方案（!abortRun）以及直接中止（abortRun=true）", async () => {
  initDatabase({ dbPath: ":memory:" });
  migrateDatabase();

  try {
    const folder = createFolder({
      name: "审批拒绝测试舱",
      category: "ops",
      priority: "medium",
      deadline: null,
      agentEnabled: true,
    });
    updateAgentConfig(folder.id, {
      permissions: { read: true, write: true, notify: true, create_subtask: true },
    });

    const scripted = createScriptedLlm([
      () => ({
        toolCalls: [
          {
            id: "tc_reject_me",
            type: "function",
            function: {
              name: "builtin__feishu_send",
              arguments: JSON.stringify({
                integrationId: "int-1",
                targetId: "webhook",
                text: "敏感消息",
              }),
            },
          },
        ],
      }),
      (messages) => {
        const obs = messages.find(
          (m) => m.role === "tool" && m.tool_call_id === "tc_reject_me",
        );
        assert.ok(obs && typeof obs.content === "string");
        assert.match(obs.content, /rejectedByUser/);
        return { content: "已收到拒绝意见，改为仅本地记录摘要。" };
      },
    ]);

    const queue = new AgentRunQueue(runAgentOnce);
    queue.configure(() => ({
      config: TEST_MODEL_CONFIG,
      options: { streamLlm: scripted.streamLlm },
    }));

    const { run } = queue.enqueue({ folderId: folder.id, source: "manual" });
    await waitUntil(() => AgentRunRepository.getById(run.id)?.status === "waiting_approval");
    const [pending] = ApprovalRepository.listPending();
    assert.ok(pending);

    const res = await queue.resolveApproval(pending.id, {
      action: "reject",
      decisionNote: "不要外发到群里",
      abortRun: false,
    });
    assert.equal(res.ok, true);
    if (res.ok) assert.equal(res.resumed, true);

    await waitUntil(() => AgentRunRepository.getById(run.id)?.status === "succeeded");
    assert.match(AgentRunRepository.getById(run.id)?.summary ?? "", /仅本地记录摘要/);
    queue.stop();
  } finally {
    closeDatabase();
  }
});
