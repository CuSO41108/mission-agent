import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IpcMainInvokeEvent } from "electron";
import { initDatabase, closeDatabase } from "../src/core/db/client";
import { migrateDatabase } from "../src/core/db/migrate";
import { DEFAULT_CONFIG, type AppConfig, type ModelProfile } from "../src/core/config";
import { FolderRepository, MaterialRepository } from "../src/core/repositories";
import { McpClientManager } from "../src/core/mcp/McpClientManager";
import {
  createRuntimeBridge,
  createRuntimeEventCoalescer,
  readArtifactSlice,
  resolveEmbeddingProviderFromConfig,
  type IpcMainLike,
} from "../src/main/runtimeBridge";
import type { RuntimeEvent } from "../src/shared/types";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("32ms frame coalescer merges adjacent token_delta and flushes immediately before non-delta events", async () => {
  const emitted: RuntimeEvent[] = [];
  const coalescer = createRuntimeEventCoalescer((event) => emitted.push(event), 32);

  // 1. Coalesce adjacent token_delta within the 32ms window
  coalescer.push({
    type: "token_delta",
    runId: "run-1",
    runKind: "agent",
    stepId: "step-1",
    delta: "Hel",
    ttftMs: 120,
    timestamp: 1000,
  });
  coalescer.push({
    type: "token_delta",
    runId: "run-1",
    runKind: "agent",
    stepId: "step-1",
    delta: "lo ",
    timestamp: 1005,
  });
  coalescer.push({
    type: "token_delta",
    runId: "run-1",
    runKind: "agent",
    stepId: "step-1",
    delta: "world",
    timestamp: 1010,
  });

  // Still buffered before 32ms elapses
  assert.equal(emitted.length, 0);

  await sleep(60);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].type, "token_delta");
  if (emitted[0].type === "token_delta") {
    assert.equal(emitted[0].delta, "Hello world");
    assert.equal(emitted[0].ttftMs, 120);
    assert.equal(emitted[0].timestamp, 1010);
  }

  // 2. Non-delta event must flush pending reasoning/token deltas synchronously first, preserving strict order
  emitted.length = 0;
  coalescer.push({
    type: "reasoning_delta",
    runId: "run-1",
    runKind: "agent",
    stepId: "step-2",
    delta: "think-",
    timestamp: 2000,
  });
  coalescer.push({
    type: "reasoning_delta",
    runId: "run-1",
    runKind: "agent",
    stepId: "step-2",
    delta: "more",
    timestamp: 2002,
  });
  coalescer.push({
    type: "token_delta",
    runId: "run-1",
    runKind: "agent",
    stepId: "step-2",
    delta: "answer-",
    timestamp: 2005,
  });
  coalescer.push({
    type: "token_delta",
    runId: "run-1",
    runKind: "agent",
    stepId: "step-2",
    delta: "ok",
    timestamp: 2007,
  });
  coalescer.push({
    type: "step_finished",
    runId: "run-1",
    runKind: "agent",
    stepId: "step-2",
    stepType: "llm_turn",
    status: "succeeded",
    timestamp: 2010,
  });

  // Immediately flushed in exact chronological order without waiting for timer
  const secondBatch: RuntimeEvent[] = [...emitted];
  assert.deepEqual(
    secondBatch.map((e) => e.type),
    ["reasoning_delta", "token_delta", "step_finished"],
  );
  if (secondBatch[0].type === "reasoning_delta") {
    assert.equal(secondBatch[0].delta, "think-more");
  }
  if (secondBatch[1].type === "token_delta") {
    assert.equal(secondBatch[1].delta, "answer-ok");
  }

  // 3. Interleaved concurrent runs coalesce per-run cleanly
  emitted.length = 0;
  coalescer.push({
    type: "token_delta",
    runId: "run-A",
    runKind: "agent",
    stepId: "sA",
    delta: "A1",
    timestamp: 3000,
  });
  coalescer.push({
    type: "token_delta",
    runId: "run-B",
    runKind: "agent",
    stepId: "sB",
    delta: "B1",
    timestamp: 3001,
  });
  coalescer.push({
    type: "token_delta",
    runId: "run-A",
    runKind: "agent",
    stepId: "sA",
    delta: "A2",
    timestamp: 3002,
  });
  coalescer.push({
    type: "run_status_changed",
    runId: "run-A",
    runKind: "agent",
    status: "succeeded",
    timestamp: 3005,
  });

  const thirdBatch: RuntimeEvent[] = [...emitted];
  assert.equal(thirdBatch.length, 3);
  assert.equal(thirdBatch[0].runId, "run-A");
  assert.equal(thirdBatch[1].runId, "run-B");
  assert.equal(thirdBatch[2].type, "run_status_changed");
  if (thirdBatch[0].type === "token_delta") assert.equal(thirdBatch[0].delta, "A1A2");
  if (thirdBatch[1].type === "token_delta") assert.equal(thirdBatch[1].delta, "B1");

  coalescer.dispose();
});

test("readArtifactSlice blocks path traversal and arbitrary disk paths, and reads bounded slices inside allowed roots", async () => {
  const baseDir = makeTempDir("mc-artifact-slice-");
  const stateRoot = path.join(baseDir, "runtime-state");
  const artifactRoot = path.join(baseDir, "artifacts");
  const siblingEvilDir = path.join(baseDir, "runtime-state-evil");
  fs.mkdirSync(path.join(stateRoot, "run-1"), { recursive: true });
  fs.mkdirSync(artifactRoot, { recursive: true });
  fs.mkdirSync(siblingEvilDir, { recursive: true });

  const outsideFile = path.join(baseDir, "secret.txt");
  const siblingFile = path.join(siblingEvilDir, "leak.txt");
  const validStateFile = path.join(stateRoot, "run-1", "step-1.json");
  const validArtifactFile = path.join(artifactRoot, "report.md");

  fs.writeFileSync(outsideFile, "TOP_SECRET", "utf8");
  fs.writeFileSync(siblingFile, "PREFIX_BYPASS_SECRET", "utf8");
  fs.writeFileSync(validStateFile, "0123456789abcdefghij", "utf8"); // 20 bytes
  fs.writeFileSync(validArtifactFile, "# Mission Report\nAll clear.", "utf8");

  const allowedRoots = [stateRoot, artifactRoot];

  try {
    // 1. Rejects arbitrary system disk paths
    await assert.rejects(
      () =>
        readArtifactSlice(
          process.platform === "win32"
            ? "C:\\Windows\\System32\\drivers\\etc\\hosts"
            : "/etc/passwd",
          { allowedRoots },
        ),
      /拒绝访问/,
    );

    // 2. Rejects traversal via ../.. outside stateRoot
    await assert.rejects(
      () =>
        readArtifactSlice(path.join(stateRoot, "..", "secret.txt"), {
          allowedRoots,
        }),
      /拒绝访问/,
    );
    await assert.rejects(
      () => readArtifactSlice("../../secret.txt", { allowedRoots }),
      /拒绝访问/,
    );

    // 3. Rejects sibling directory sharing string prefix (runtime-state-evil vs runtime-state)
    await assert.rejects(
      () => readArtifactSlice(siblingFile, { allowedRoots }),
      /拒绝访问/,
    );

    // 4. Rejects direct outside file
    await assert.rejects(
      () => readArtifactSlice(outsideFile, { allowedRoots }),
      /拒绝访问/,
    );

    // 5. Rejects null-byte injection
    await assert.rejects(
      () => readArtifactSlice(`${validStateFile}\0.txt`, { allowedRoots }),
    );

    // 6. Rejects symlink pointing outside allowedRoots (when OS permits creating symlinks)
    const symlinkPath = path.join(stateRoot, "run-1", "escape-link.txt");
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideFile, symlinkPath);
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      await assert.rejects(
        () => readArtifactSlice(symlinkPath, { allowedRoots }),
        /拒绝访问/,
      );
    }

    // 7. Reads bounded slice + truncation flag accurately inside stateRoot
    const first = await readArtifactSlice(validStateFile, {
      allowedRoots,
      offset: 0,
      limit: 10,
    });
    assert.deepEqual(first, {
      content: "0123456789",
      truncated: true,
      totalBytes: 20,
    });

    const second = await readArtifactSlice(validStateFile, {
      allowedRoots,
      offset: 10,
      limit: 10,
    });
    assert.deepEqual(second, {
      content: "abcdefghij",
      truncated: false,
      totalBytes: 20,
    });

    const pastEof = await readArtifactSlice(validStateFile, {
      allowedRoots,
      offset: 100,
      limit: 10,
    });
    assert.deepEqual(pastEof, {
      content: "",
      truncated: false,
      totalBytes: 20,
    });

    // 8. Also allows valid files inside artifactRoot
    const artifact = await readArtifactSlice(validArtifactFile, {
      allowedRoots,
    });
    assert.equal(artifact.content, "# Mission Report\nAll clear.");
    assert.equal(artifact.truncated, false);
    assert.equal(artifact.totalBytes, Buffer.byteLength("# Mission Report\nAll clear.", "utf8"));
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test("resolveEmbeddingProviderFromConfig degrades gracefully to null and resolves embedding-capable profiles", () => {
  assert.equal(resolveEmbeddingProviderFromConfig(DEFAULT_CONFIG), null);

  const localOllamaEmbedding = {
    id: "ollama-embed",
    name: "Ollama Local Embed",
    provider: "openai_compatible" as const,
    apiKey: "",
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "nomic-embed-text",
    capabilities: ["embedding"],
  } as unknown as ModelProfile;

  const configWithEmbedding: AppConfig = {
    ...DEFAULT_CONFIG,
    models: {
      ...DEFAULT_CONFIG.models,
      profiles: [...DEFAULT_CONFIG.models.profiles, localOllamaEmbedding],
    },
  };

  const provider = resolveEmbeddingProviderFromConfig(configWithEmbedding);
  assert.ok(provider);
  assert.equal(provider.modelId, "ollama-embed:nomic-embed-text");
});

test("createRuntimeBridge registers all 11 IPC channels with zod validation and end-to-end context/MCP/slice wiring", async () => {
  const tmpDir = makeTempDir("mc-bridge-ipc-");
  const dbPath = path.join(tmpDir, "mission.db");
  const artifactRoot = path.join(tmpDir, "artifacts");
  fs.mkdirSync(artifactRoot, { recursive: true });

  initDatabase({ dbPath });
  migrateDatabase();

  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  const mockIpcMain: IpcMainLike = {
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
  };
  const pushedEvents: Array<{ channel: string; payload: unknown }> = [];
  const fakeEvent = {} as IpcMainInvokeEvent;

  const mcpManager = new McpClientManager();
  const bridge = createRuntimeBridge({
    ipcMain: mockIpcMain,
    getConfig: () => DEFAULT_CONFIG,
    getUserDataDir: () => tmpDir,
    getArtifactRoot: () => artifactRoot,
    sendToMainWindow: (channel, payload) => pushedEvents.push({ channel, payload }),
    mcpManager,
    coalesceWindowMs: 16,
  });

  try {
    const expectedChannels = [
      "approval:listPending",
      "approval:resolve",
      "agent:listRunSteps",
      "trace:readArtifactSlice",
      "context:searchFolder",
      "context:getFolderState",
      "context:reindexFolder",
      "mcp:listServers",
      "mcp:upsertServer",
      "mcp:deleteServer",
      "mcp:testServer",
    ];
    for (const ch of expectedChannels) {
      assert.ok(handlers.has(ch), `Missing IPC handler: ${ch}`);
    }

    // Seed a folder + note material and test context:* IPC handlers
    FolderRepository.insert({
      id: "folder-bridge-1",
      name: "Bridge Test Folder",
      category: "工程",
      priority: "high",
      status: "active",
      deadline: null,
      progress: 0,
      coverColor: "#6366f1",
      todos: [],
      materials: [],
      agentConfig: {
        enabled: true,
        strategy: "follow_up",
        permissions: {
          read: true,
          write: true,
          notify: true,
          create_subtask: true,
        },
        lastAction: null,
      },
      timeline: [],
      createdAt: Date.now(),
    });
    MaterialRepository.insert({
      id: "mat-note-1",
      folderId: "folder-bridge-1",
      type: "note",
      name: "架构备忘.md",
      content: "# Runtime Bridge\n支持混合检索引擎与 32ms 流式合帧机制。",
      addedAt: Date.now(),
    });

    const reindexRes = (await handlers.get("context:reindexFolder")!(
      fakeEvent,
      "folder-bridge-1",
    )) as { indexed: number; failed: number };
    assert.equal(reindexRes.indexed, 1);
    assert.equal(reindexRes.failed, 0);

    const states = (await handlers.get("context:getFolderState")!(
      fakeEvent,
      "folder-bridge-1",
    )) as Array<{ materialId: string; status: string }>;
    assert.equal(states.length, 1);
    assert.equal(states[0].materialId, "mat-note-1");
    assert.equal(states[0].status, "ready");

    const searchRes = (await handlers.get("context:searchFolder")!(
      fakeEvent,
      "folder-bridge-1",
      "流式合帧",
      { limit: 5, tokenBudget: 2000 },
    )) as { hits: Array<{ materialId: string }>; manifest?: { folderId: string } };
    assert.ok(searchRes.hits.length >= 1);
    assert.equal(searchRes.hits[0].materialId, "mat-note-1");
    assert.equal(searchRes.manifest?.folderId, "folder-bridge-1");
    assert.ok(pushedEvents.some((e) => e.channel === "context:event"));

    // Test MCP CRUD + zod validation
    await assert.rejects(async () =>
      handlers.get("mcp:upsertServer")!(fakeEvent, {
        name: "Invalid",
        slug: "BAD SLUG!",
        transport: "stdio",
        enabled: true,
        trustLevel: "untrusted",
      }),
    );

    const upserted = (await handlers.get("mcp:upsertServer")!(fakeEvent, {
      name: "Local Demo MCP",
      slug: "local_demo",
      transport: "stdio",
      command: "node",
      args: ["-v"],
      envAllowlist: ["NODE_ENV"],
      enabled: true,
      trustLevel: "untrusted",
    })) as { id: string; slug: string };
    assert.equal(upserted.slug, "local_demo");

    const list = (await handlers.get("mcp:listServers")!(fakeEvent)) as Array<{ id: string }>;
    assert.equal(list.length, 1);
    assert.equal(list[0].id, upserted.id);

    const deleted = (await handlers.get("mcp:deleteServer")!(fakeEvent, upserted.id)) as boolean;
    assert.equal(deleted, true);

    // Test approval:resolve zod validation rejects invalid action
    await assert.rejects(async () =>
      handlers.get("approval:resolve")!(fakeEvent, "apr-1", { action: "invalid_action" }),
    );

    // Test trace:readArtifactSlice through IPC handler (reject outside + read inside)
    const spillover = path.join(bridge.stateRoot, "run-x", "step-y.json");
    fs.mkdirSync(path.dirname(spillover), { recursive: true });
    fs.writeFileSync(spillover, "hello-spillover-output", "utf8");

    const slice = (await handlers.get("trace:readArtifactSlice")!(
      fakeEvent,
      spillover,
      0,
      5,
    )) as { content: string; truncated: boolean; totalBytes: number };
    assert.deepEqual(slice, { content: "hello", truncated: true, totalBytes: 22 });

    await assert.rejects(async () =>
      handlers.get("trace:readArtifactSlice")!(
        fakeEvent,
        path.join(tmpDir, "mission.db"),
      ),
    );
  } finally {
    bridge.dispose();
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
