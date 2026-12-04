import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { closeDatabase, getDb, initDatabase } from "../src/core/db/client";
import { migrateDatabase } from "../src/core/db/migrate";
import { ContextRepository } from "../src/core/repositories/contextRepository";
import { MaterialRepository } from "../src/core/repositories/materialRepository";
import { addMaterial, createFolder, deleteMaterial, updateNoteMaterial } from "../src/core/services/mutationService";
import {
  chunkCsv,
  chunkJson,
  chunkMarkdown,
  createContextEngine,
  createEmbeddingClient,
  estimateTokens,
  extractPdfFromBuffer,
  l2Normalize,
  OpenAICompatibleEmbeddingClient,
  type EmbeddingProvider,
  type NormalizedEmbedding,
} from "../src/core/context";
import type { ContextIndexEvent } from "../src/shared/types/runtime";

function createTempWorkspace(prefix: string): { dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, dbPath: path.join(dir, "mission.db") };
}

/** 构造一个合法但极简的单页 ASCII PDF 字节流，用于离线验证 unpdf 文本提取 */
function createMinimalValidPdf(text: string): Buffer {
  const escaped = text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const streamContent = `BT\n/F1 14 Tf\n72 720 Td\n(${escaped}) Tj\nET\n`;
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(streamContent, "utf8")} >>\nstream\n${streamContent}endstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];

  let body = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, "utf8"));
    body += obj;
  }
  const xrefOffset = Buffer.byteLength(body, "utf8");
  body += `xref\n0 ${objects.length + 1}\n`;
  body += "0000000000 65535 f \n";
  for (let i = 1; i <= objects.length; i += 1) {
    body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body, "utf8");
}

/** 构造可控语义方向的 Mock EmbeddingProvider（4 维单位向量） */
function createMockSemanticEmbeddingProvider(modelId = "mock-embed-v1"): {
  provider: EmbeddingProvider;
  callCount: () => number;
  embeddedTexts: string[];
} {
  let calls = 0;
  const embeddedTexts: string[] = [];

  const vectorize = (text: string): NormalizedEmbedding => {
    const lower = text.toLowerCase();
    // 4 个语义主题维：[storage/db, latency/perf, security/auth, frontend/ui]
    let d0 = 0.05;
    let d1 = 0.05;
    let d2 = 0.05;
    let d3 = 0.05;

    if (/(sqlite|存储|wal|postgres|database|索引|事务|持久化)/.test(lower)) d0 += 1.0;
    if (/(latency|延迟|benchmark|吞吐|性能|p99|cache|缓存|内存)/.test(lower)) d1 += 1.0;
    if (/(security|安全|sandbox|csp|permission|权限|approval|审批|凭证)/.test(lower)) d2 += 1.0;
    if (/(react|electron|frontend|渲染|界面|ipc|流式|ui)/.test(lower)) d3 += 1.0;

    return l2Normalize([d0, d1, d2, d3]);
  };

  return {
    callCount: () => calls,
    embeddedTexts,
    provider: {
      modelId,
      async embedTexts(texts: string[]): Promise<NormalizedEmbedding[]> {
        calls += 1;
        embeddedTexts.push(...texts);
        return texts.map(vectorize);
      },
    },
  };
}

test("Chunker: Markdown 标题路径/代码围栏、CSV 保留表头、JSON 结构化与 Token 估算", () => {
  const md = [
    "# System RFC",
    "",
    "Overview paragraph.",
    "",
    "## Storage Engine",
    "",
    "```bash",
    "# this is a shell comment, NOT a markdown heading",
    "sqlite3 mission.db 'PRAGMA journal_mode=WAL;'",
    "```",
    "",
    "### WAL Concurrency",
    "Use BEGIN IMMEDIATE for atomic write locks.",
  ].join("\n");

  const mdChunks = chunkMarkdown(md, { targetTokens: 200, maxTokens: 300 });
  assert.ok(mdChunks.length >= 3);
  assert.equal(mdChunks[0].headingPath, "System RFC");
  assert.equal(mdChunks[1].headingPath, "System RFC > Storage Engine");
  assert.equal(mdChunks[2].headingPath, "System RFC > Storage Engine > WAL Concurrency");
  assert.equal(mdChunks[2].lineStart, 12);
  assert.equal(mdChunks[2].lineEnd, 13);
  assert.ok(mdChunks.every((c) => c.chunkHash.length === 64 && c.tokenCount > 0));

  // CSV 保留表头
  const csvRows = ["model,latency_ms,cost_usd,notes"];
  for (let i = 1; i <= 40; i += 1) {
    csvRows.push(`model-${i},${100 + i},0.00${i},benchmark evaluation row number ${i} with details`);
  }
  const csvChunks = chunkCsv(csvRows.join("\n"), "bench.csv", { targetTokens: 90, maxTokens: 120 });
  assert.ok(csvChunks.length >= 2, `Expected multiple CSV chunks, got ${csvChunks.length}`);
  for (const chunk of csvChunks) {
    assert.ok(
      chunk.text.startsWith("model,latency_ms,cost_usd,notes\n"),
      "Every CSV chunk must preserve the header row",
    );
  }

  // JSON 数组分块保留 schema 提示
  const items = Array.from({ length: 25 }, (_, i) => ({
    id: `case-${i}`,
    query: `benchmark query ${i}`,
    score: 0.9,
  }));
  const jsonChunks = chunkJson(JSON.stringify(items, null, 2), "eval.json", {
    targetTokens: 120,
    maxTokens: 160,
  });
  assert.ok(jsonChunks.length >= 2);
  assert.ok(jsonChunks[0].text.includes("keys: id, query, score"));

  // Token 估算基本单调性
  assert.equal(estimateTokens(""), 0);
  assert.ok(estimateTokens("SQLite 存储引擎选型") > 0);
});

test("PDF Extractor: 正常 PDF 提取文本，损坏/空 PDF 优雅返回错误绝不崩溃", async () => {
  const validPdf = createMinimalValidPdf("Mission Console PDF Extraction Works");
  const okResult = await extractPdfFromBuffer(validPdf);
  assert.equal(okResult.ok, true, `Expected valid PDF extraction, got: ${JSON.stringify(okResult)}`);
  if (okResult.ok) {
    assert.equal(okResult.totalPages, 1);
    assert.ok(okResult.text.includes("Mission Console PDF Extraction Works"));
    assert.ok(okResult.text.includes("## Page 1"));
  }

  const emptyResult = await extractPdfFromBuffer(Buffer.alloc(0));
  assert.equal(emptyResult.ok, false);
  if (!emptyResult.ok) {
    assert.equal(emptyResult.code, "EMPTY_FILE");
  }

  const corruptResult = await extractPdfFromBuffer(Buffer.from("not a pdf at all", "utf8"));
  assert.equal(corruptResult.ok, false);
  if (!corruptResult.ok) {
    assert.equal(corruptResult.code, "INVALID_PDF");
  }

  const truncatedPdf = await extractPdfFromBuffer(Buffer.from("%PDF-1.7\n1 0 obj\n<< /corrupt", "utf8"));
  assert.equal(truncatedPdf.ok, false);
});

test("EmbeddingClient: 分批发送、L2 归一化、无配置优雅返回 null", async () => {
  assert.equal(createEmbeddingClient(null), null);
  assert.equal(createEmbeddingClient({ baseUrl: "https://api.example.com", model: "text-embed", apiKey: "" }), null);
  // 本地 Ollama 允许无 apiKey
  assert.ok(createEmbeddingClient({ baseUrl: "http://127.0.0.1:11434/v1", model: "nomic-embed-text" }));

  const batchSizes: number[] = [];
  const requestedUrls: string[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    requestedUrls.push(String(input));
    const body = JSON.parse(String(init?.body ?? "{}")) as { input: string[] };
    batchSizes.push(body.input.length);
    const data = body.input.map((_text, index) => ({
      index,
      embedding: [3, 4], // norm = 5 -> normalized [0.6, 0.8]
    }));
    return new Response(JSON.stringify({ data }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const client = new OpenAICompatibleEmbeddingClient({
    profileId: "local-ollama",
    baseUrl: "http://127.0.0.1:11434",
    model: "bge-m3",
    batchSize: 2,
    fetchImpl: mockFetch,
  });

  const vectors = await client.embedTexts(["a", "b", "c", "d", "e"]);
  assert.ok(vectors);
  assert.equal(vectors.length, 5);
  assert.deepEqual(batchSizes, [2, 2, 1]);
  assert.equal(requestedUrls[0], "http://127.0.0.1:11434/v1/embeddings");
  assert.ok(Math.abs(vectors[0].vector[0] - 0.6) < 1e-5);
  assert.ok(Math.abs(vectors[0].vector[1] - 0.8) < 1e-5);
  assert.equal(vectors[0].norm, 1.0);
});

test("Ingestor: Markdown/TS 代码/内联 Note 增量摄取、未变更跳过、编辑后增量重建并复用未变 chunk_hash 向量", async () => {
  const { dir, dbPath } = createTempWorkspace("mc-ctx-ingest-");
  try {
    initDatabase({ dbPath });
    migrateDatabase();

    const folder = createFolder({
      name: "Storage RFC",
      category: "engineering",
      priority: "high",
      deadline: null,
    });

    const mdPath = path.join(dir, "architecture.md");
    const tsPath = path.join(dir, "retriever.ts");

    fs.writeFileSync(
      mdPath,
      [
        "# 存储引擎选型 RFC",
        "",
        "## 写入并发设计",
        "本地数据库采用 SQLite WAL 模式与 BEGIN IMMEDIATE 写事务，避免锁升级死锁。",
        "",
        "## 备份与恢复",
        "所有大产物通过 stageArtifact 原子暂存并 rename 落盘。",
      ].join("\n"),
      "utf8",
    );

    fs.writeFileSync(
      tsPath,
      [
        "export interface VectorSearchOptions {",
        "  topK: number;",
        "  mmrLambda: number;",
        "}",
        "",
        "export function computeHybridRrfScore(lexRank: number | null, vecRank: number | null): number {",
        "  const k = 60;",
        "  return (lexRank ? 1 / (k + lexRank) : 0) + (vecRank ? 1 / (k + vecRank) : 0);",
        "}",
      ].join("\n"),
      "utf8",
    );

    const mdMat = addMaterial(folder.id, { type: "doc", name: "architecture.md", content: mdPath });
    const tsMat = addMaterial(folder.id, { type: "file", name: "retriever.ts", content: tsPath });
    const noteMat = addMaterial(folder.id, {
      type: "note",
      name: "会议纪要",
      content: "## 结论\n优先保证零原生依赖与离线检索可用性，内存占用控制在 50MB 以内。",
    });

    const mockEmbed = createMockSemanticEmbeddingProvider();
    const events: ContextIndexEvent[] = [];
    const engine = createContextEngine({
      embeddingProvider: mockEmbed.provider,
      onEvent: (e) => events.push(e),
    });

    // 1. 首次全舱索引
    const firstRun = await engine.indexFolder(folder.id);
    assert.equal(firstRun.totalMaterials, 3);
    assert.equal(firstRun.indexedCount, 3);
    assert.equal(firstRun.skippedCount, 0);
    assert.equal(firstRun.failedCount, 0);
    assert.ok(events.some((e) => e.type === "folder_reindex_started"));
    assert.ok(events.some((e) => e.type === "folder_reindex_finished"));

    const embedCallsAfterFirst = mockEmbed.callCount();
    assert.ok(embedCallsAfterFirst >= 3);

    // 校验 TS 代码行号准确
    const tsChunks = ContextRepository.listChunksByMaterial(tsMat.id);
    assert.ok(tsChunks.length >= 1);
    assert.equal(tsChunks[0].lineStart, 1);
    assert.ok((tsChunks[0].lineEnd ?? 0) >= 9);
    assert.ok(tsChunks[0].headingPath.includes("computeHybridRrfScore"));

    // 2. 未变更再次索引：全部跳过，不触发新的 Embedding 调用
    const secondRun = await engine.indexFolder(folder.id);
    assert.equal(secondRun.skippedCount, 3);
    assert.equal(secondRun.indexedCount, 0);
    assert.equal(mockEmbed.callCount(), embedCallsAfterFirst);

    // 3. 仅修改 Markdown 最后一节，验证增量重索引并复用未变切片的既有 Embedding
    const oldMdContent = fs.readFileSync(mdPath, "utf8");
    fs.writeFileSync(
      mdPath,
      `${oldMdContent}\n\n## 新增回滚章节\n出现故障时回滚到上一版本快照。\n`,
      "utf8",
    );
    // 确保 mtime 变化（部分文件系统时间戳粒度较粗）
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(mdPath, future, future);

    const editedMdResult = await engine.indexMaterial(mdMat.id);
    assert.equal(editedMdResult.skipped, false);
    assert.equal(editedMdResult.status, "ready");
    assert.ok(
      editedMdResult.reusedEmbeddingCount >= 2,
      `Expected unchanged chunks to reuse embeddings, got ${editedMdResult.reusedEmbeddingCount}`,
    );
    assert.equal(editedMdResult.embeddedCount, 1, "Only the newly added section should be embedded");

    // 4. 修改内联 Note 后重新索引
    updateNoteMaterial(
      folder.id,
      noteMat.id,
      "## 结论\n新增要求：所有检索结果必须附带行级引用锚点。",
    );
    const updatedNoteRes = await engine.indexMaterial(noteMat.id);
    assert.equal(updatedNoteRes.skipped, false);
    assert.equal(updatedNoteRes.status, "ready");

    const folderSummary = engine.getFolderIndexState(folder.id);
    assert.equal(folderSummary.readyCount, 3);
    assert.equal(folderSummary.missingCount, 0);
    assert.ok(folderSummary.totalChunks >= 5);
  } finally {
    closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Search: 中英混合检索（trigram / unicode61 / 1-2 字中文 LIKE 兜底）、恶劣 FTS 标点防崩、舱级隔离", async () => {
  const { dir, dbPath } = createTempWorkspace("mc-ctx-search-");
  try {
    initDatabase({ dbPath });
    migrateDatabase();

    const folderA = createFolder({
      name: "Folder A",
      category: "dev",
      priority: "high",
      deadline: null,
    });
    const folderB = createFolder({
      name: "Folder B",
      category: "dev",
      priority: "low",
      deadline: null,
    });

    addMaterial(folderA.id, {
      type: "note",
      name: "storage-design.md",
      content: "# 存储选型\nSQLite WAL 模式下使用分布式事务对账与锁租约，内存占用极低。",
    });
    addMaterial(folderA.id, {
      type: "note",
      name: "hybrid.ts",
      content: "export class HybridRetriever {\n  async runFooBarBazCheck() { return 'foo:bar (baz)*'; }\n}",
    });
    addMaterial(folderB.id, {
      type: "note",
      name: "secret-b.md",
      content: "另一任务舱的存储选型机密文档：SQLite WAL 隔离验证。",
    });

    // 无 EmbeddingProvider（纯 FTS5 零配置模式）
    const engine = createContextEngine();
    await engine.indexFolder(folderA.id);
    await engine.indexFolder(folderB.id);

    // 1. >=3 字中文 trigram 检索
    const cnHits = await engine.searchFolder(folderA.id, "分布式事务");
    assert.ok(cnHits.length >= 1);
    assert.equal(cnHits[0].materialName, "storage-design.md");
    assert.equal(cnHits[0].source, "fts_trigram");
    assert.ok(cnHits.every((h) => h.folderId === folderA.id), "Folder isolation must hold");

    // 2. 英文与代码标识符 unicode61 检索
    const codeHits = await engine.searchFolder(folderA.id, "HybridRetriever runFooBarBazCheck");
    assert.ok(codeHits.length >= 1);
    assert.equal(codeHits[0].materialName, "hybrid.ts");
    assert.ok(codeHits[0].source === "fts_uni" || codeHits[0].source === "fts_trigram");

    // 3. 1-2 字短中文 LIKE 兜底（"锁" / "内存"）
    const oneCharHits = await engine.searchFolder(folderA.id, "锁");
    assert.ok(oneCharHits.length >= 1, "1-char CJK query must match via LIKE fallback");
    assert.equal(oneCharHits[0].source, "like_fallback");

    const twoCharHits = await engine.searchFolder(folderA.id, "内存");
    assert.ok(twoCharHits.length >= 1, "2-char CJK query must match via LIKE fallback");
    assert.equal(twoCharHits[0].materialName, "storage-design.md");

    // 4. 恶劣 FTS5 语法字符绝不抛错
    const hostileQueries = [
      'foo:bar (baz)*',
      '"unclosed quote OR NOT NEAR/3',
      "*** ((( ))) ::: ^^^ +++ --- {}",
      "text:foo AND NOT (bar* OR baz)",
      "select * from context_chunks; --",
    ];
    for (const q of hostileQueries) {
      const hits = await engine.searchFolder(folderA.id, q);
      assert.ok(Array.isArray(hits));
    }
    const fooBarHits = await engine.searchFolder(folderA.id, "foo:bar (baz)*");
    assert.ok(fooBarHits.length >= 1, "Sanitized hostile query should still match foo/bar/baz tokens");

    // 5. 纯 FTS 降级标识验证
    const detailed = await engine.retriever.searchDetailed(folderA.id, "HybridRetriever");
    assert.equal(detailed.degradedMode, "fts_only");
  } finally {
    closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HybridRetriever: Dense Float32Array BLOB + RRF + MMR 融合，以及无 Embedding 时零配置优雅降级", async () => {
  const { dir, dbPath } = createTempWorkspace("mc-ctx-hybrid-");
  try {
    initDatabase({ dbPath });
    migrateDatabase();

    const folder = createFolder({
      name: "Hybrid Fusion",
      category: "research",
      priority: "high",
      deadline: null,
    });

    // 材料 1：语义上谈“安全/权限/审批”，但正文不含英文 "security"
    addMaterial(folder.id, {
      type: "note",
      name: "hitl-policy.md",
      content: "# 审批与权限策略\n所有外部写入操作必须经过人工审批闸门与凭证隔离保护。",
    });
    // 材料 2：两份几乎重复的存储文档（用于验证 MMR 多样性去重）
    addMaterial(folder.id, {
      type: "note",
      name: "db-a.md",
      content: "# 数据库选型 A\nSQLite WAL 持久化存储引擎与索引性能对比分析。",
    });
    addMaterial(folder.id, {
      type: "note",
      name: "db-b.md",
      content: "# 数据库选型 B\nSQLite WAL 持久化存储引擎与索引性能对比分析（副本）。",
    });
    // 材料 3：前端性能与流式渲染
    addMaterial(folder.id, {
      type: "note",
      name: "ui-stream.md",
      content: "# Electron 流式渲染\nReact IPC 帧合并降低延迟并提升界面流畅度。",
    });

    const mockEmbed = createMockSemanticEmbeddingProvider("mock-4d");
    const engine = createContextEngine({ embeddingProvider: mockEmbed.provider });
    await engine.indexFolder(folder.id);

    // 验证 Float32Array BLOB 已正确落库且长度 = 4 * 4 bytes
    const storedEmbeddings = ContextRepository.listByFolderAndModel(folder.id, "mock-4d");
    assert.equal(storedEmbeddings.length, 4);
    assert.equal(storedEmbeddings[0].dims, 4);
    assert.equal(storedEmbeddings[0].vector.length, 4);

    // 1. 纯语义召回：查询英文 "security sandbox permission"，词法无法命中中文“审批与权限策略”，Dense 必须召回它！
    const semanticDetailed = await engine.retriever.searchDetailed(
      folder.id,
      "security sandbox permission",
      { topK: 3 },
    );
    assert.equal(semanticDetailed.degradedMode, null);
    assert.ok(semanticDetailed.hits.length >= 1);
    assert.equal(semanticDetailed.hits[0].materialName, "hitl-policy.md");
    assert.equal(semanticDetailed.hits[0].source, "vector");
    assert.equal(semanticDetailed.hits[0].vectorRank, 1);

    // 2. 混合召回（词法 + 向量同时命中 -> source = "hybrid"）
    const hybridHits = await engine.searchFolder(folder.id, "SQLite 持久化存储", { topK: 4 });
    assert.ok(hybridHits.some((h) => h.source === "hybrid"));
    assert.ok(hybridHits[0].lexicalRank != null && hybridHits[0].vectorRank != null);

    // 3. MMR 多样性：当检索同时涉及存储与渲染，且存在两份几乎相同的 db 文档时，λ=0.5 应把不同主题排在重复副本之前
    const mmrHits = await engine.searchFolder(folder.id, "SQLite 延迟", {
      topK: 3,
      mmrLambda: 0.55,
    });
    assert.equal(mmrHits.length, 3);
    const topTwoNames = new Set(mmrHits.slice(0, 2).map((h) => h.materialName));
    assert.ok(
      !(topTwoNames.has("db-a.md") && topTwoNames.has("db-b.md")),
      `MMR should diversify top-2 away from near-duplicate pair, got: ${Array.from(topTwoNames).join(", ")}`,
    );

    // 4. 关闭 EmbeddingProvider 后无缝降级为纯 FTS5
    engine.setEmbeddingProvider(null);
    const degraded = await engine.retriever.searchDetailed(folder.id, "SQLite WAL", { topK: 3 });
    assert.equal(degraded.degradedMode, "fts_only");
    assert.ok(degraded.hits.length >= 1);
    assert.ok(degraded.hits.every((h) => h.vectorRank == null));
  } finally {
    closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ContextPacker: Token 预算裁剪、确定性 [cite:...] 格式与未装入材料 Manifest", async () => {
  const { dir, dbPath } = createTempWorkspace("mc-ctx-pack-");
  try {
    initDatabase({ dbPath });
    migrateDatabase();

    const folder = createFolder({
      name: "Pack Budget Test",
      category: "dev",
      priority: "high",
      deadline: null,
    });

    const longParagraph = (topic: string) =>
      `# ${topic}\n` +
      Array.from(
        { length: 22 },
        (_, i) => `Line ${i + 1}: Detailed engineering analysis about ${topic} and SQLite WAL architecture.`,
      ).join("\n");

    const m1 = addMaterial(folder.id, { type: "note", name: "rfc-wal.md", content: longParagraph("WAL Locking") });
    const m2 = addMaterial(folder.id, { type: "note", name: "rfc-cache.md", content: longParagraph("LRU Cache") });
    const m3 = addMaterial(folder.id, {
      type: "note",
      name: "unrelated-glossary.md",
      content: "# 术语表\n这里记录了一些不涉及数据库的通用缩略语说明。",
    });

    const engine = createContextEngine();
    await engine.indexFolder(folder.id);

    const packed = await engine.packContext(folder.id, "SQLite WAL Locking", {
      tokenBudget: 320,
      systemText: "You are a concise engineering assistant.",
    });

    assert.ok(packed.hits.length >= 1);
    assert.ok(
      packed.manifest.usedTokens <= packed.manifest.tokenBudget,
      `usedTokens (${packed.manifest.usedTokens}) must not exceed tokenBudget (${packed.manifest.tokenBudget})`,
    );
    assert.ok(packed.manifest.tierTokens.system > 0);
    assert.ok(packed.manifest.tierTokens.retrieved > 0);
    assert.ok(packed.manifest.droppedChunkCount >= 1, "Tight token budget should drop lower-ranked chunks");

    // 校验确定性引用锚点格式
    const citePattern = /^\[cite:[^#\]]+#\d+ file="[^"]+" lines="L\d+-L\d+"\]$/;
    for (const item of packed.manifest.selectedChunks) {
      assert.match(item.citation, citePattern);
      assert.ok(packed.packedText.includes(item.citation));
    }

    // 未入选材料必须出现在 unpackedMaterialIds 与 packedText Manifest 中
    assert.ok(packed.manifest.unpackedMaterialIds.includes(m3.id));
    assert.ok(packed.packedText.includes("builtin__context_search"));
    assert.ok(
      packed.packedText.includes("unrelated-glossary.md") ||
        packed.manifest.unpackedMaterialIds.includes(m2.id) ||
        packed.manifest.unpackedMaterialIds.includes(m1.id),
    );
  } finally {
    closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Cascade Delete: 删除材料彻底级联清理 context_chunks / chunk_embeddings / 双 FTS5 且通过 integrity-check", async () => {
  const { dir, dbPath } = createTempWorkspace("mc-ctx-cascade-");
  try {
    initDatabase({ dbPath });
    migrateDatabase();
    const db = getDb();

    const folder = createFolder({
      name: "Cascade Clean",
      category: "test",
      priority: "medium",
      deadline: null,
    });

    const matKeep = addMaterial(folder.id, {
      type: "note",
      name: "keep.md",
      content: "# 保留文档\nKubernetes 调度器与容器编排架构说明。",
    });
    const matRemove = addMaterial(folder.id, {
      type: "note",
      name: "remove.md",
      content: "# 待删文档\nClickHouse 列式压缩引擎与实时物化视图分析。",
    });

    const mockEmbed = createMockSemanticEmbeddingProvider("cascade-model");
    const engine = createContextEngine({ embeddingProvider: mockEmbed.provider });
    await engine.indexFolder(folder.id);

    assert.ok((await engine.searchFolder(folder.id, "ClickHouse")).length >= 1);
    assert.ok((await engine.searchFolder(folder.id, "列式压缩引擎")).length >= 1);

    // 删除 matRemove
    const deleted = deleteMaterial(folder.id, matRemove.id);
    assert.equal(deleted, true);
    engine.invalidateFolderCache(folder.id);

    assert.equal(ContextRepository.getByMaterial(matRemove.id), null);
    assert.equal(ContextRepository.listChunksByMaterial(matRemove.id).length, 0);

    const remainingEmbeddings = ContextRepository.listByFolderAndModel(folder.id, "cascade-model");
    assert.ok(remainingEmbeddings.length >= 1);
    assert.ok(remainingEmbeddings.every((e) => e.materialId === matKeep.id));

    // 双 FTS5 零幽灵命中
    assert.equal(ContextRepository.searchFts(folder.id, "ClickHouse").length, 0);
    assert.equal(ContextRepository.searchFts(folder.id, "列式压缩引擎").length, 0);
    assert.ok(ContextRepository.searchFts(folder.id, "Kubernetes").length >= 1);
    assert.ok(ContextRepository.searchFts(folder.id, "容器编排架构").length >= 1);

    // SQLite 原生 FTS5 一致性检查
    db.exec("INSERT INTO context_chunks_fts_trigram(context_chunks_fts_trigram) VALUES('integrity-check');");
    db.exec("INSERT INTO context_chunks_fts_uni(context_chunks_fts_uni) VALUES('integrity-check');");
  } finally {
    closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("FolderFileWatcher: 文件编辑防抖触发增量重建，文件删除标记 missing，stopWatching 干净释放句柄", async () => {
  const { dir, dbPath } = createTempWorkspace("mc-ctx-watch-");
  const engine = createContextEngine({ debounceMs: 120 });
  try {
    initDatabase({ dbPath });
    migrateDatabase();

    const folder = createFolder({
      name: "Watcher Folder",
      category: "dev",
      priority: "medium",
      deadline: null,
    });

    const watchedFile = path.join(dir, "live-notes.md");
    await fsp.writeFile(watchedFile, "# 实时笔记\n初始版本内容 alphaToken。", "utf8");
    const mat = addMaterial(folder.id, {
      type: "doc",
      name: "live-notes.md",
      content: watchedFile,
    });

    await engine.indexFolder(folder.id);
    assert.ok((await engine.searchFolder(folder.id, "alphaToken")).length >= 1);

    const events: ContextIndexEvent[] = [];
    engine.onEvent((e) => events.push(e));

    engine.startWatching(folder.id);
    assert.equal(engine.watcher.getWatchedDirectoryCount(), 1);
    assert.equal(engine.getFolderIndexState(folder.id).watching, true);

    // 1. 修改文件，等待防抖 + 异步重建完成
    await new Promise((r) => setTimeout(r, 80));
    await fsp.writeFile(watchedFile, "# 实时笔记\n已更新版本内容 betaUpdatedToken。", "utf8");

    const waitForCondition = async (predicate: () => boolean, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((r) => setTimeout(r, 60));
      }
      throw new Error("Timed out waiting for watcher condition");
    };

    await waitForCondition(() => ContextRepository.searchFts(folder.id, "betaUpdatedToken").length > 0);
    assert.equal(ContextRepository.searchFts(folder.id, "alphaToken").length, 0);

    // 2. 删除文件，等待标记 missing
    await fsp.unlink(watchedFile);
    await waitForCondition(() => ContextRepository.getByMaterial(mat.id)?.status === "missing");
    assert.ok(events.some((e) => e.type === "material_index_updated" && e.status === "missing"));

    // 3. 停止监听并确认资源归零
    engine.stopWatching(folder.id);
    assert.equal(engine.watcher.getWatchedDirectoryCount(), 0);
    assert.equal(engine.getFolderIndexState(folder.id).watching, false);
    assert.equal(MaterialRepository.listByFolder(folder.id).length, 1);
  } finally {
    engine.stopWatching();
    closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
