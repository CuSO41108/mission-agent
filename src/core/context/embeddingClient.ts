// Embedding Client · OpenAI 兼容 /v1/embeddings 协议客户端
// 支持云端 API（OpenAI / DashScope 等）与本地 Ollama（http://127.0.0.1:11434/v1）
// 零 Electron 依赖，内置分批（默认 16）、L2 归一化 Float32Array、AbortSignal 与超时控制

import type { ModelProfile } from "../config/defaultConfig";

export interface NormalizedEmbedding {
  vector: Float32Array;
  /** 归一化前的原始 L2 范数（若全零向量则为 0） */
  originalNorm: number;
  /** 归一化后的 L2 范数（通常为 1.0，全零向量为 0） */
  norm: number;
}

export interface EmbeddingProvider {
  /** 持久化到 chunk_embeddings.embedding_model_id 的稳定标识 */
  readonly modelId: string;
  /** 批量计算 L2 归一化向量；返回 null 表示当前不可用/已禁用 */
  embedTexts(
    texts: string[],
    options?: { signal?: AbortSignal },
  ): Promise<NormalizedEmbedding[] | null>;
}

export interface EmbeddingClientConfig {
  /** 可选配置 ID，用于拼接稳定的 embedding_model_id */
  profileId?: string;
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** 每批发送文本条数，默认 16 */
  batchSize?: number;
  /** 单批请求超时（ms），默认 30_000 */
  timeoutMs?: number;
  /** 可选 fetch 注入（便于单测 mock） */
  fetchImpl?: typeof fetch;
}

const DEFAULT_BATCH_SIZE = 16;
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * 将数值向量 L2 归一化为 Float32Array（单机 V8 点积直接等于余弦相似度）
 */
export function l2Normalize(values: ArrayLike<number>): NormalizedEmbedding {
  const len = values.length;
  const vec = new Float32Array(len);
  let sumSq = 0;
  for (let i = 0; i < len; i += 1) {
    const v = Number(values[i]);
    const finite = Number.isFinite(v) ? v : 0;
    vec[i] = finite;
    sumSq += finite * finite;
  }
  const originalNorm = Math.sqrt(sumSq);
  if (originalNorm === 0) {
    return { vector: vec, originalNorm: 0, norm: 0 };
  }
  const inv = 1 / originalNorm;
  for (let i = 0; i < len; i += 1) {
    vec[i] *= inv;
  }
  return { vector: vec, originalNorm, norm: 1.0 };
}

/**
 * 规范化 OpenAI 兼容 /v1/embeddings 端点 URL
 */
export function resolveEmbeddingsEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/embeddings")) {
    return trimmed;
  }
  if (/\/v\d+(?:alpha|beta)?$/i.test(trimmed)) {
    return `${trimmed}/embeddings`;
  }
  return `${trimmed}/v1/embeddings`;
}

function isLocalhostUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export class OpenAICompatibleEmbeddingClient implements EmbeddingProvider {
  readonly modelId: string;
  private readonly endpoint: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly batchSize: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: EmbeddingClientConfig) {
    this.endpoint = resolveEmbeddingsEndpoint(config.baseUrl);
    this.apiKey = (config.apiKey ?? "").trim();
    this.model = config.model.trim();
    this.modelId = config.profileId ? `${config.profileId}:${this.model}` : this.model;
    this.batchSize = Math.max(1, Math.min(128, Math.floor(config.batchSize ?? DEFAULT_BATCH_SIZE)));
    this.timeoutMs = Math.max(1_000, Math.floor(config.timeoutMs ?? DEFAULT_TIMEOUT_MS));
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async embedTexts(
    texts: string[],
    options?: { signal?: AbortSignal },
  ): Promise<NormalizedEmbedding[] | null> {
    if (texts.length === 0) return [];
    if (options?.signal?.aborted) {
      throw new Error("Embedding 请求已取消");
    }

    const results: NormalizedEmbedding[] = new Array(texts.length);

    for (let offset = 0; offset < texts.length; offset += this.batchSize) {
      const batch = texts.slice(offset, offset + this.batchSize);
      const batchVectors = await this.requestBatch(batch, options?.signal);
      for (let i = 0; i < batchVectors.length; i += 1) {
        results[offset + i] = batchVectors[i];
      }
    }

    return results;
  }

  private async requestBatch(
    batch: string[],
    externalSignal?: AbortSignal,
  ): Promise<NormalizedEmbedding[]> {
    const controller = new AbortController();
    let timedOut = false;

    const onExternalAbort = () => controller.abort(externalSignal?.reason);
    if (externalSignal?.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Embedding 请求超过 ${this.timeoutMs}ms`));
    }, this.timeoutMs);

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    let response: Response;
    try {
      response = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: this.model,
          input: batch,
        }),
        signal: controller.signal,
      });
    } catch (err) {
      if (timedOut) {
        throw new Error(`Embedding 请求超时（${this.timeoutMs}ms）`);
      }
      if (externalSignal?.aborted) {
        throw new Error("Embedding 请求已取消");
      }
      throw err;
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }

    if (!response.ok) {
      const errorBody = await response.text().catch(() => "");
      throw new Error(
        `Embedding API 返回 ${response.status}：${errorBody.slice(0, 200)}`,
      );
    }

    const payload = (await response.json()) as {
      data?: Array<{
        index?: number;
        embedding?: number[];
      }>;
    };

    if (!Array.isArray(payload.data) || payload.data.length !== batch.length) {
      throw new Error(
        `Embedding API 返回条数不匹配：期望 ${batch.length}，实际 ${payload.data?.length ?? 0}`,
      );
    }

    // 严格按 OpenAI 规范的 data[i].index 排序对齐
    const ordered: Array<NormalizedEmbedding | undefined> = new Array(batch.length);
    for (let i = 0; i < payload.data.length; i += 1) {
      const item = payload.data[i];
      const idx = typeof item.index === "number" ? item.index : i;
      if (idx < 0 || idx >= batch.length || !Array.isArray(item.embedding)) {
        throw new Error(`Embedding API 返回第 ${i} 项格式无效`);
      }
      ordered[idx] = l2Normalize(item.embedding);
    }

    const missing = ordered.findIndex((item) => item === undefined);
    if (missing !== -1) {
      throw new Error(`Embedding API 返回缺失索引 ${missing}`);
    }

    return ordered as NormalizedEmbedding[];
  }
}

/**
 * 从 EmbeddingClientConfig 或 ModelProfile 创建 EmbeddingClient；
 * 当未配置有效 baseUrl/model（或非本地端点缺少 apiKey）时返回 null，优雅降级为纯 FTS5 检索。
 */
export function createEmbeddingClient(
  config: EmbeddingClientConfig | ModelProfile | null | undefined,
  options?: { batchSize?: number; timeoutMs?: number; fetchImpl?: typeof fetch },
): EmbeddingProvider | null {
  if (!config) return null;
  const baseUrl = config.baseUrl?.trim() ?? "";
  const model = config.model?.trim() ?? "";
  const apiKey = config.apiKey?.trim() ?? "";

  if (!baseUrl || !model) {
    return null;
  }
  // 本地 Ollama / 自托管本地服务允许无 API Key；远端服务要求配置 API Key
  if (!apiKey && !isLocalhostUrl(baseUrl)) {
    return null;
  }

  const profileId = "id" in config ? config.id : config.profileId;
  return new OpenAICompatibleEmbeddingClient({
    profileId,
    baseUrl,
    apiKey,
    model,
    batchSize: options?.batchSize ?? ("batchSize" in config ? config.batchSize : undefined),
    timeoutMs: options?.timeoutMs ?? ("timeoutMs" in config ? config.timeoutMs : undefined),
    fetchImpl: options?.fetchImpl ?? ("fetchImpl" in config ? config.fetchImpl : undefined),
  });
}
