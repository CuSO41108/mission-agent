import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { closeDatabase, initDatabase } from "../src/core/db/client";
import { migrateDatabase } from "../src/core/db/migrate";
import {
  DEFAULT_BUDGET_POLICY,
  DEFAULT_CONFIG,
  mergeConfig,
  type AppConfig,
  type ModelProfile,
} from "../src/core/config/defaultConfig";
import type { ChatMessage, ChatResult } from "../src/core/config/deepseekClient";
import {
  getRetryAfterRemainingMs,
  recordRetryAfter,
  resetModelCapacityForTests,
  setModelRateLimitClockForTests,
  withModelCapacity,
  withModelRateLimit,
} from "../src/core/agent/modelCapacity";
import { ApprovalRepository } from "../src/core/repositories/approvalRepository";
import {
  UsageLedgerRepository,
  getLocalMidnightMs,
} from "../src/core/repositories/usageLedgerRepository";
import {
  BudgetExceededError,
  ModelRouter,
  calculateCallCostUsd,
  parseRetryAfterMs,
} from "../src/core/models";
import type { StreamEvent } from "../src/shared/types";

function withTempDb<T>(fn: () => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-router-test-"));
  const dbPath = path.join(dir, "mission.db");
  initDatabase({ dbPath });
  migrateDatabase();
  const cleanup = () => {
    closeDatabase();
    resetModelCapacityForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return Promise.resolve()
    .then(fn)
    .finally(cleanup);
}

function makeProfiles(): {
  primary: ModelProfile;
  fallback: ModelProfile;
  fast: ModelProfile;
  unconfigured: ModelProfile;
} {
  const primary: ModelProfile = {
    id: "pro-reasoning",
    name: "Pro Reasoning",
    provider: "deepseek",
    apiKey: "sk-pro-test",
    baseUrl: "https://api.example.com",
    model: "deepseek-reasoner",
    capabilities: ["text", "structured_output", "reasoning"],
    tier: "reasoning",
    contextWindow: 64_000,
    pricing: {
      inputPer1MUsd: 2.0,
      outputPer1MUsd: 8.0,
      cachedInputPer1MUsd: 0.5,
    },
    fallbackProfileIds: ["unconfigured-profile", "balanced-backup"],
  };

  const fallback: ModelProfile = {
    id: "balanced-backup",
    name: "Balanced Backup",
    provider: "openai_compatible",
    apiKey: "sk-backup-test",
    baseUrl: "https://backup.example.com",
    model: "gpt-4o-mini-backup",
    capabilities: ["text", "structured_output"],
    tier: "balanced",
    contextWindow: 64_000,
    pricing: {
      inputPer1MUsd: 0.5,
      outputPer1MUsd: 1.5,
    },
    fallbackProfileIds: ["fast-lite"],
  };

  const fast: ModelProfile = {
    id: "fast-lite",
    name: "Fast Lite",
    provider: "openai_compatible",
    apiKey: "sk-fast-test",
    baseUrl: "https://fast.example.com",
    model: "fast-lite-v1",
    capabilities: ["text", "structured_output"],
    tier: "fast",
    contextWindow: 32_000,
    pricing: {
      inputPer1MUsd: 0.1,
      outputPer1MUsd: 0.3,
    },
    fallbackProfileIds: [],
  };

  const unconfigured: ModelProfile = {
    id: "unconfigured-profile",
    name: "Unconfigured",
    provider: "openai_compatible",
    apiKey: "",
    baseUrl: "https://empty.example.com",
    model: "empty-model",
    capabilities: ["text"],
    tier: "balanced",
  };

  return { primary, fallback, fast, unconfigured };
}

function makeConfig(
  profiles: ModelProfile[],
  budgetOverrides?: Partial<AppConfig["budget"]>,
): AppConfig {
  return mergeConfig(DEFAULT_CONFIG, {
    models: {
      defaultPlannerProfileId: profiles[0]?.id ?? "pro-reasoning",
      profiles,
    },
    budget: {
      ...DEFAULT_BUDGET_POLICY,
      ...budgetOverrides,
    },
  });
}

const SAMPLE_MESSAGES: ChatMessage[] = [{ role: "user", content: "Hello router" }];

test("calculateCallCostUsd: 精确计算输入/缓存命中/输出费用，缺省 pricing 返回 0", () => {
  assert.equal(calculateCallCostUsd(undefined, { promptTokens: 1000, completionTokens: 500 }), 0);
  assert.equal(
    calculateCallCostUsd({ inputPer1MUsd: 1, outputPer1MUsd: 2 }, undefined),
    0,
  );

  // 含 cachedInputPer1MUsd：600k uncached * 0.27 + 400k cached * 0.07 + 1M output * 1.1 = 0.162 + 0.028 + 1.1 = 1.29
  const withCache = calculateCallCostUsd(
    { inputPer1MUsd: 0.27, outputPer1MUsd: 1.1, cachedInputPer1MUsd: 0.07 },
    { promptTokens: 1_000_000, completionTokens: 1_000_000, cachedTokens: 400_000, totalTokens: 2_000_000 },
  );
  assert.ok(Math.abs(withCache - 1.29) < 1e-9);

  // 不含 cachedInputPer1MUsd 时，cachedTokens 按普通 inputPer1MUsd 计费
  const withoutCacheRate = calculateCallCostUsd(
    { inputPer1MUsd: 0.5, outputPer1MUsd: 2.0 },
    { promptTokens: 200_000, completionTokens: 100_000, cachedTokens: 50_000 },
  );
  assert.ok(Math.abs(withoutCacheRate - 0.3) < 1e-9);
});

test("Circuit Breaker & Fallback: 连续 3 次 429/5xx 熔断主模型，后续请求跳过主模型并记录 circuit_open 与 fallbackFromProfileId", async () => {
  await withTempDb(async () => {
    const { primary, fallback, fast, unconfigured } = makeProfiles();
    let nowMs = 1_750_000_000_000;
    const cfg = makeConfig([primary, unconfigured, fallback, fast]);
    const router = new ModelRouter({
      getConfig: () => cfg,
      now: () => nowMs,
    });

    const invokedProfiles: string[] = [];
    const mockChat = async (profile: ModelProfile): Promise<ChatResult> => {
      invokedProfiles.push(profile.id);
      if (profile.id === primary.id) {
        if (invokedProfiles.filter((id) => id === primary.id).length === 1) {
          throw new Error("模型 API 返回 429：rate limit exceeded");
        }
        throw new Error("模型 API 返回 503：service unavailable");
      }
      return {
        content: `ok from ${profile.id}`,
        model: profile.model,
        usage: { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 },
        latencyMs: 120,
      };
    };

    // 前 3 次调用：主模型每次失败（自动跳过未配置的 unconfigured-profile）并降级到 fallback 成功
    for (let i = 0; i < 3; i += 1) {
      nowMs += 5_000;
      const res = await router.routeChat(
        { profileId: primary.id, runId: "run-cb-1", runKind: "agent", stepId: `step-${i}` },
        SAMPLE_MESSAGES,
        {},
        mockChat,
      );
      assert.equal(res.profileId, fallback.id);
      assert.equal(res.fallbackFromProfileId, primary.id);
      assert.equal(res.result.content, `ok from ${fallback.id}`);
    }

    // 确认主模型熔断器已进入 open，冷却期为 30s
    const healthAfter3 = router.getHealthSnapshot();
    const primaryHealth = healthAfter3.profiles.find((p) => p.profileId === primary.id);
    assert.ok(primaryHealth);
    assert.equal(primaryHealth.state, "open");
    assert.equal(primaryHealth.consecutiveFailures, 3);
    assert.equal(primaryHealth.cooldownUntil, nowMs + 30_000);

    // 第 4 次调用（仍在 30s 冷却期内）：不应调用 primary，直接跳过并记录 circuit_open，走 fallback 成功
    invokedProfiles.length = 0;
    nowMs += 10_000;
    const fourth = await router.routeChat(
      { profileId: primary.id, runId: "run-cb-1", runKind: "agent", stepId: "step-3" },
      SAMPLE_MESSAGES,
      {},
      mockChat,
    );
    assert.deepEqual(invokedProfiles, [fallback.id]);
    assert.equal(fourth.profileId, fallback.id);
    assert.equal(fourth.fallbackFromProfileId, primary.id);

    // 验证 llm_usage_ledger 同时记录了 circuit_open 与带 fallbackFromProfileId 的 ok 记录
    const runLedger = UsageLedgerRepository.listByRun("run-cb-1");
    const circuitOpenEntries = runLedger.filter(
      (r) => r.modelProfileId === primary.id && r.status === "circuit_open",
    );
    assert.equal(circuitOpenEntries.length, 1);
    assert.equal(circuitOpenEntries[0]?.errorCode, "CIRCUIT_OPEN");

    const step3Ok = runLedger.find(
      (r) => r.stepId === "step-3" && r.status === "ok" && r.modelProfileId === fallback.id,
    );
    assert.ok(step3Ok);
    assert.equal(step3Ok.fallbackFromProfileId, primary.id);
  });
});

test("Circuit Breaker Half-Open 探针恢复、指数退避 (30s->60s->120s) 与手动 resetCircuitBreaker", async () => {
  await withTempDb(async () => {
    const { primary, fallback } = makeProfiles();
    let nowMs = 1_750_000_000_000;
    const cfg = makeConfig([primary, fallback]);
    const router = new ModelRouter({
      getConfig: () => cfg,
      now: () => nowMs,
    });

    let primaryShouldFail = true;
    const mockChat = async (profile: ModelProfile): Promise<ChatResult> => {
      if (profile.id === primary.id && primaryShouldFail) {
        throw new Error("模型 API 返回 502：bad gateway");
      }
      return {
        content: `ok:${profile.id}`,
        model: profile.model,
        usage: { promptTokens: 500, completionTokens: 200, totalTokens: 700 },
        latencyMs: 80,
      };
    };

    // 触发 3 次失败 -> open (30s)
    for (let i = 0; i < 3; i += 1) {
      nowMs += 1_000;
      await router.routeChat({ profileId: primary.id, runKind: "copilot" }, SAMPLE_MESSAGES, {}, mockChat);
    }
    let primaryHealth = router.getHealthSnapshot().profiles.find((p) => p.profileId === primary.id)!;
    assert.equal(primaryHealth.state, "open");
    assert.equal(primaryHealth.cooldownUntil, nowMs + 30_000);

    // 推进 30s -> half_open，探针失败 -> open (60s)
    nowMs += 30_000;
    assert.equal(
      router.getHealthSnapshot().profiles.find((p) => p.profileId === primary.id)?.state,
      "half_open",
    );
    await router.routeChat({ profileId: primary.id, runKind: "copilot" }, SAMPLE_MESSAGES, {}, mockChat);
    primaryHealth = router.getHealthSnapshot().profiles.find((p) => p.profileId === primary.id)!;
    assert.equal(primaryHealth.state, "open");
    assert.equal(primaryHealth.cooldownUntil, nowMs + 60_000);

    // 推进 60s -> half_open，探针再次失败 -> open (120s，达上限)
    nowMs += 60_000;
    await router.routeChat({ profileId: primary.id, runKind: "copilot" }, SAMPLE_MESSAGES, {}, mockChat);
    primaryHealth = router.getHealthSnapshot().profiles.find((p) => p.profileId === primary.id)!;
    assert.equal(primaryHealth.state, "open");
    assert.equal(primaryHealth.cooldownUntil, nowMs + 120_000);

    // 推进 120s -> half_open，此时主模型恢复 -> 探针成功 -> closed
    nowMs += 120_000;
    primaryShouldFail = false;
    const recovered = await router.routeChat(
      { profileId: primary.id, runKind: "copilot" },
      SAMPLE_MESSAGES,
      {},
      mockChat,
    );
    assert.equal(recovered.profileId, primary.id);
    assert.equal(recovered.fallbackFromProfileId, null);

    primaryHealth = router.getHealthSnapshot().profiles.find((p) => p.profileId === primary.id)!;
    assert.equal(primaryHealth.state, "closed");
    assert.equal(primaryHealth.consecutiveFailures, 0);
    assert.equal(primaryHealth.cooldownUntil, null);

    // 再次熔断后测试手动 resetCircuitBreaker
    primaryShouldFail = true;
    for (let i = 0; i < 3; i += 1) {
      nowMs += 1_000;
      await router.routeChat({ profileId: primary.id, runKind: "copilot" }, SAMPLE_MESSAGES, {}, mockChat);
    }
    assert.equal(
      router.getHealthSnapshot().profiles.find((p) => p.profileId === primary.id)?.state,
      "open",
    );

    const resetSnapshot = router.resetCircuitBreaker(primary.id);
    const afterReset = resetSnapshot.profiles.find((p) => p.profileId === primary.id)!;
    assert.equal(afterReset.state, "closed");
    assert.equal(afterReset.consecutiveFailures, 0);
    assert.equal(afterReset.cooldownUntil, null);
    assert.equal(afterReset.lastError, null);
  });
});

test("Budget Policy: downgrade_fast / pause_hitl / abort 三种超限动作均按契约生效", async () => {
  await withTempDb(async () => {
    const { primary, fallback, fast } = makeProfiles();
    const nowMs = Date.now();

    // 预写入今日已消耗 $2.00（超过设定上限 $1.00）
    UsageLedgerRepository.insert({
      id: "seed-spend-today",
      runId: "run-budget-1",
      runKind: "agent",
      stepId: "seed-step",
      folderId: "folder-1",
      modelProfileId: primary.id,
      modelResolved: primary.model,
      fallbackFromProfileId: null,
      ttftMs: 100,
      latencyMs: 500,
      promptTokens: 500_000,
      completionTokens: 125_000,
      cachedTokens: 0,
      costUsd: 2.0,
      status: "ok",
      errorCode: null,
      createdAt: nowMs - 1_000,
    });

    // 1) downgrade_fast：自动降级到健康的 fast-lite
    let currentConfig = makeConfig([primary, fallback, fast], {
      dailyUsdCap: 1.0,
      perRunUsdCap: 10.0,
      perRunTokenCap: 1_000_000,
      onExceed: "downgrade_fast",
    });

    let pauseCallbackCalled = false;
    const router = new ModelRouter({
      getConfig: () => currentConfig,
      now: () => nowMs,
      onBudgetPause: () => {
        pauseCallbackCalled = true;
      },
    });

    const calledModels: string[] = [];
    const mockChat = async (profile: ModelProfile): Promise<ChatResult> => {
      calledModels.push(profile.id);
      return {
        content: "downgraded response",
        model: profile.model,
        usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
        latencyMs: 45,
      };
    };

    const downgraded = await router.routeChat(
      { profileId: primary.id, runId: "run-budget-1", runKind: "agent", stepId: "step-dg" },
      SAMPLE_MESSAGES,
      {},
      mockChat,
    );
    assert.equal(downgraded.profileId, fast.id);
    assert.equal(downgraded.fallbackFromProfileId, primary.id);
    assert.deepEqual(calledModels, [fast.id]);

    // 2) pause_hitl：写 budget_blocked 账本、创建 BUDGET_EXCEEDED (T2) 审批单、回调 onBudgetPause 并抛 BudgetExceededError
    currentConfig = makeConfig([primary, fallback, fast], {
      dailyUsdCap: 1.0,
      perRunUsdCap: 10.0,
      perRunTokenCap: 1_000_000,
      onExceed: "pause_hitl",
    });
    calledModels.length = 0;

    let caughtPauseError: unknown;
    try {
      await router.routeChat(
        { profileId: primary.id, runId: "run-budget-pause", runKind: "agent", stepId: "step-pause" },
        SAMPLE_MESSAGES,
        {},
        mockChat,
      );
    } catch (err) {
      caughtPauseError = err;
    }

    assert.ok(caughtPauseError instanceof BudgetExceededError);
    assert.equal(caughtPauseError.code, "BUDGET_EXCEEDED");
    assert.ok(caughtPauseError.approvalId);
    assert.equal(pauseCallbackCalled, true);
    assert.equal(calledModels.length, 0);

    const approval = ApprovalRepository.getById(caughtPauseError.approvalId!);
    assert.ok(approval);
    assert.equal(approval.reasonCode, "BUDGET_EXCEEDED");
    assert.equal(approval.riskTier, "T2");
    assert.equal(approval.status, "pending");
    assert.equal(approval.runId, "run-budget-pause");

    const pauseLedger = UsageLedgerRepository.listByRun("run-budget-pause");
    assert.equal(pauseLedger.length, 1);
    assert.equal(pauseLedger[0]?.status, "budget_blocked");
    assert.equal(pauseLedger[0]?.errorCode, "BUDGET_EXCEEDED");

    // 3) abort：写 budget_blocked 账本并抛 BudgetExceededError（不调用模型，不创建审批单）
    currentConfig = makeConfig([primary, fallback, fast], {
      dailyUsdCap: 1.0,
      perRunUsdCap: 10.0,
      perRunTokenCap: 1_000_000,
      onExceed: "abort",
    });
    calledModels.length = 0;

    let caughtAbortError: unknown;
    try {
      await router.routeChat(
        { profileId: primary.id, runId: "run-budget-abort", runKind: "workflow", stepId: "step-abort" },
        SAMPLE_MESSAGES,
        {},
        mockChat,
      );
    } catch (err) {
      caughtAbortError = err;
    }

    assert.ok(caughtAbortError instanceof BudgetExceededError);
    assert.equal(caughtAbortError.approvalId, null);
    assert.equal(caughtAbortError.details.action, "abort");
    assert.equal(calledModels.length, 0);

    const abortLedger = UsageLedgerRepository.listByRun("run-budget-abort");
    assert.equal(abortLedger.length, 1);
    assert.equal(abortLedger[0]?.status, "budget_blocked");
    assert.equal(ApprovalRepository.listByRun("run-budget-abort").length, 0);
  });
});

test("routeChatStream: 首 token 前故障自动降级到备选流并采集 TTFT 与账本；首 token 后故障不静默重试", async () => {
  await withTempDb(async () => {
    const { primary, fallback } = makeProfiles();
    let nowMs = 1_750_000_000_000;
    const cfg = makeConfig([primary, fallback]);
    const router = new ModelRouter({
      getConfig: () => cfg,
      now: () => nowMs,
    });

    async function* preTokenFailStream(profile: ModelProfile): AsyncGenerator<StreamEvent, ChatResult, void> {
      if (profile.id === primary.id) {
        nowMs += 50;
        throw new Error("模型 API 返回 503：upstream overloaded (Retry-After: 4)");
      }
      nowMs += 120;
      yield { type: "token_delta", delta: "Hello " };
      nowMs += 80;
      yield { type: "token_delta", delta: "World" };
      const usage = { promptTokens: 200, completionTokens: 100, totalTokens: 300 };
      yield { type: "usage", usage };
      yield {
        type: "done",
        finishReason: "stop",
        model: profile.model,
        content: "Hello World",
        toolCalls: [],
        usage,
      };
      return {
        content: "Hello World",
        model: profile.model,
        usage,
        finishReason: "stop",
      };
    }

    const gen = router.routeChatStream(
      { profileId: primary.id, runId: "run-stream-1", runKind: "agent", stepId: "s-1" },
      SAMPLE_MESSAGES,
      {},
      preTokenFailStream,
    );

    const deltas: string[] = [];
    let finalResult: import("../src/core/models").RoutedStreamResult | undefined;
    while (true) {
      const next = await gen.next();
      if (next.done) {
        finalResult = next.value as import("../src/core/models").RoutedStreamResult;
        break;
      }
      const event = next.value as StreamEvent;
      if (event.type === "token_delta") {
        deltas.push(event.delta);
      }
    }
    assert.ok(finalResult);

    assert.equal(deltas.join(""), "Hello World");
    assert.equal(finalResult.profileId, fallback.id);
    assert.equal(finalResult.fallbackFromProfileId, primary.id);
    assert.equal(finalResult.ttftMs, 120);
    assert.equal(finalResult.latencyMs, 200);

    // 验证解析并写入了 Retry-After 退避窗口
    assert.equal(parseRetryAfterMs(new Error("429 Retry-After: 4")), 4000);
    assert.ok(getRetryAfterRemainingMs(`model:${primary.id}`) > 0);

    const ledger = UsageLedgerRepository.listByRun("run-stream-1");
    assert.equal(ledger.length, 2);
    assert.equal(ledger[0]?.status, "error");
    assert.equal(ledger[1]?.status, "ok");
    assert.equal(ledger[1]?.fallbackFromProfileId, primary.id);
    assert.equal(ledger[1]?.ttftMs, 120);

    // 首 token 已产出后发生中途断流 -> 不得降级，直接抛错
    resetModelCapacityForTests();
    async function* midStreamFail(profile: ModelProfile): AsyncGenerator<StreamEvent, ChatResult, void> {
      if (profile.id === primary.id) {
        yield { type: "token_delta", delta: "partial" };
        throw new Error("socket hang up ECONNRESET");
      }
      throw new Error("should not reach fallback after first token");
    }

    const gen2 = router.routeChatStream(
      { profileId: primary.id, runId: "run-stream-2", runKind: "agent", stepId: "s-2" },
      SAMPLE_MESSAGES,
      {},
      midStreamFail,
    );

    const firstEvent = await gen2.next();
    assert.equal(firstEvent.done, false);
    await assert.rejects(() => gen2.next(), /ECONNRESET/);
  });
});

test("UsageLedgerRepository.getSummary: 精确统计今日/7日花费、平均 TTFT、P95 延迟、降级次数与分模型明细", async () => {
  await withTempDb(() => {
    // 选一个本地今天 15:00 作为基准时刻
    const now = new Date();
    now.setHours(15, 0, 0, 0);
    const nowMs = now.getTime();
    const todayMidnight = getLocalMidnightMs(nowMs);
    const twoDaysAgo = nowMs - 2 * 24 * 60 * 60 * 1000;
    const tenDaysAgo = nowMs - 10 * 24 * 60 * 60 * 1000;

    // 10 天前（应被 7 日汇总排除）
    UsageLedgerRepository.insert({
      id: "old-1",
      runId: "r-old",
      runKind: "agent",
      stepId: null,
      folderId: "f-old",
      modelProfileId: "p-a",
      modelResolved: "model-a",
      fallbackFromProfileId: null,
      ttftMs: 999,
      latencyMs: 9999,
      promptTokens: 5000,
      completionTokens: 5000,
      cachedTokens: 0,
      costUsd: 5.0,
      status: "ok",
      errorCode: null,
      createdAt: tenDaysAgo,
    });

    // 2 天前（计入 7 日，不计入今日）
    UsageLedgerRepository.insert({
      id: "d2-1",
      runId: "r-d2",
      runKind: "workflow",
      stepId: "s1",
      folderId: "f-1",
      modelProfileId: "p-a",
      modelResolved: "model-a",
      fallbackFromProfileId: null,
      ttftMs: 200,
      latencyMs: 1000,
      promptTokens: 1000,
      completionTokens: 500,
      cachedTokens: 100,
      costUsd: 0.4,
      status: "ok",
      errorCode: null,
      createdAt: twoDaysAgo,
    });

    // 今日写入 18 条 p-a 成功调用（latency: 100, 200, ..., 1800）+ 1 条 p-b 降级成功（latency 2000）+ 1 条 p-a 失败（latency 500）
    // 7 日内共 20 条执行记录：latencies = [100,200,...,1800, 1000, 2000, 500] (共 21 条)
    for (let i = 1; i <= 18; i += 1) {
      UsageLedgerRepository.insert({
        id: `t-ok-${i}`,
        runId: "r-today",
        runKind: "agent",
        stepId: `s-${i}`,
        folderId: "f-1",
        modelProfileId: "p-a",
        modelResolved: "model-a",
        fallbackFromProfileId: null,
        ttftMs: 100,
        latencyMs: i * 100,
        promptTokens: 100,
        completionTokens: 50,
        cachedTokens: 10,
        costUsd: 0.01,
        status: "ok",
        errorCode: null,
        createdAt: todayMidnight + i * 60_000,
      });
    }

    UsageLedgerRepository.insert({
      id: "t-err-1",
      runId: "r-today",
      runKind: "agent",
      stepId: "s-err",
      folderId: "f-1",
      modelProfileId: "p-a",
      modelResolved: "model-a",
      fallbackFromProfileId: null,
      ttftMs: null,
      latencyMs: 500,
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      costUsd: 0,
      status: "error",
      errorCode: "HTTP_503",
      createdAt: todayMidnight + 20 * 60_000,
    });

    UsageLedgerRepository.insert({
      id: "t-fb-1",
      runId: "r-today",
      runKind: "agent",
      stepId: "s-err",
      folderId: "f-2",
      modelProfileId: "p-b",
      modelResolved: "model-b",
      fallbackFromProfileId: "p-a",
      ttftMs: 300,
      latencyMs: 2000,
      promptTokens: 200,
      completionTokens: 100,
      cachedTokens: 0,
      costUsd: 0.05,
      status: "ok",
      errorCode: null,
      createdAt: todayMidnight + 21 * 60_000,
    });

    const summary = UsageLedgerRepository.getSummary(7, 8.0, nowMs);

    // 今日花费：18 * 0.01 + 0.05 = 0.23
    assert.ok(Math.abs(summary.todaySpendUsd - 0.23) < 1e-9);
    // 7 日花费：0.40 + 0.23 = 0.63
    assert.ok(Math.abs(summary.sevenDaySpendUsd - 0.63) < 1e-9);
    assert.ok(Math.abs(summary.rangeSpendUsd - 0.63) < 1e-9);
    assert.equal(summary.dailyUsdCap, 8.0);
    assert.equal(summary.totalCalls, 21);
    assert.equal(summary.errorCount, 1);
    assert.equal(summary.fallbackCount, 1);

    // promptTokens: 1000 + 18*100 + 200 = 3000; completionTokens: 500 + 18*50 + 100 = 1500
    assert.equal(summary.promptTokens, 3000);
    assert.equal(summary.completionTokens, 1500);
    assert.equal(summary.totalTokens, 4500);

    // avgTtftMs: (200 + 18*100 + 300) / 20 = 2300 / 20 = 115
    assert.equal(summary.avgTtftMs, 115);

    // 21 latencies sorted: [100, 200, 300, 400, 500, 500, 600, 700, 800, 900, 1000, 1000, 1100, 1200, 1300, 1400, 1500, 1600, 1700, 1800, 2000]
    // ceil(0.95 * 21) - 1 = 20 - 1 = 19 -> 1800
    assert.equal(summary.p95LatencyMs, 1800);

    assert.equal(summary.perProfile.length, 2);
    assert.equal(summary.perProfile[0]?.modelProfileId, "p-a");
    assert.equal(summary.perProfile[0]?.calls, 20);
    assert.equal(summary.perProfile[0]?.errorCount, 1);
    assert.equal(summary.perProfile[1]?.modelProfileId, "p-b");
    assert.equal(summary.perProfile[1]?.fallbackCount, 1);

    // 验证 folder 维度过滤与 run 汇总
    const folder1Today = UsageLedgerRepository.getSpendSince(todayMidnight, "f-1");
    assert.ok(Math.abs(folder1Today - 0.18) < 1e-9);
    const runSpend = UsageLedgerRepository.getRunSpend("r-today");
    assert.ok(Math.abs(runSpend.costUsd - 0.23) < 1e-9);
    assert.equal(runSpend.totalTokens, 3000);
    assert.equal(UsageLedgerRepository.listRecent(5).length, 5);
  });
});

test("modelCapacity: RPM / TPM 令牌桶限速、Retry-After 退避窗口与并发闸门协同工作", async () => {
  resetModelCapacityForTests();
  try {
    let virtualNow = 1_000_000;
    const sleeps: number[] = [];
    setModelRateLimitClockForTests({
      now: () => virtualNow,
      sleep: async (ms, signal) => {
        if (signal?.aborted) throw new Error("模型请求已取消");
        sleeps.push(ms);
        virtualNow += ms;
      },
    });

    // 1) RPM = 2 -> 前 2 次突发立即执行，第 3 次等待 30_000ms
    await withModelRateLimit("rpm-key", { rpm: 2 }, 10, async () => "r1");
    await withModelRateLimit("rpm-key", { rpm: 2 }, 10, async () => "r2");
    assert.deepEqual(sleeps, []);

    await withModelRateLimit("rpm-key", { rpm: 2 }, 10, async () => "r3");
    assert.deepEqual(sleeps, [30_000]);

    // 2) TPM = 1000 -> 消耗 600 后剩 400，再请求 600 需等待补充 200 tokens = 12_000ms
    sleeps.length = 0;
    await withModelRateLimit("tpm-key", { tpm: 1000 }, 600, async () => "t1");
    assert.deepEqual(sleeps, []);

    await withModelRateLimit("tpm-key", { tpm: 1000 }, 600, async () => "t2");
    assert.deepEqual(sleeps, [12_000]);

    // 3) recordRetryAfter 退避窗口生效
    sleeps.length = 0;
    recordRetryAfter("retry-key", 5_000);
    assert.equal(getRetryAfterRemainingMs("retry-key"), 5_000);
    await withModelRateLimit("retry-key", { rpm: 60 }, 10, async () => "after-backoff");
    assert.deepEqual(sleeps, [5_000]);
    assert.equal(getRetryAfterRemainingMs("retry-key"), 0);

    // 4) AbortSignal 可立即中断等待中的限速任务
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () => withModelRateLimit("retry-key", { rpm: 60 }, 10, async () => "never", controller.signal),
      /已取消/,
    );

    // 5) 验证 withModelCapacity 向后兼容行为完好
    let concurrent = 0;
    let peak = 0;
    await Promise.all(
      [1, 2, 3].map(() =>
        withModelCapacity("compat-key", 2, async () => {
          concurrent += 1;
          peak = Math.max(peak, concurrent);
          await new Promise((resolve) => setImmediate(resolve));
          concurrent -= 1;
        }),
      ),
    );
    assert.equal(peak, 2);
  } finally {
    resetModelCapacityForTests();
  }
});
