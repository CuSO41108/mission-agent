// 模型客户端 · OpenAI 兼容协议（DeepSeek 是默认示例，不是硬依赖）
// 用 fetch 直调，不依赖 openai npm 包（减少打包体积）
// 零 electron 依赖，未来 Web 版可复用

import type { DeepSeekConfig, ModelProfile } from "./defaultConfig";
import type {
  StreamEvent,
  TokenUsage,
  ToolCall,
  ToolDefinition,
} from "../../shared/types";

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ChatContentPart[] | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
  reasoning_content?: string;
}

export type ChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: "auto" | "low" | "high" } };

export interface ChatResult {
  content: string;
  model: string;
  usage?: TokenUsage;
  reasoningContent?: string;
  toolCalls?: ToolCall[];
  finishReason?: string | null;
  ttftMs?: number;
  latencyMs?: number;
}

export type ChatToolChoice =
  | "auto"
  | "none"
  | "required"
  | { type: "function"; function: { name: string } };

export interface ChatOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxTokens?: number;
  temperature?: number;
  responseFormat?: "json_object";
  tools?: ToolDefinition[];
  toolChoice?: ChatToolChoice;
  parallelToolCalls?: boolean;
  /** 首个有效 SSE chunk / 响应头的超时阈值（默认 30s） */
  ttftTimeoutMs?: number;
  /** 流式读取期间相邻 chunk 之间的空闲超时阈值（默认 20s） */
  idleChunkTimeoutMs?: number;
}

interface RawUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_cache_hit_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
  };
}

interface RawToolCall {
  id?: string;
  type?: "function";
  index?: number;
  function?: {
    name?: string;
    arguments?: string;
  };
}

interface RawCompletionResponse {
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      role?: string;
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: RawToolCall[];
    };
  }>;
  model?: string;
  usage?: RawUsage;
}

interface RawStreamChunk {
  model?: string;
  usage?: RawUsage | null;
  choices?: Array<{
    finish_reason?: string | null;
    delta?: {
      role?: string;
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: RawToolCall[];
    };
  }>;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
export const DEFAULT_TTFT_TIMEOUT_MS = 30_000;
export const DEFAULT_IDLE_CHUNK_TIMEOUT_MS = 20_000;
export const MODEL_PROFILE_TEST_TIMEOUT_MS = 15_000;

function completionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/$/, "");
  return `${trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`}/chat/completions`;
}

function serializeOpenAiTools(tools?: ToolDefinition[]) {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    type: "function" as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  }));
}

function serializeMessages(messages: ChatMessage[]) {
  return messages.map((msg) => {
    const out: Record<string, unknown> = {
      role: msg.role,
      content: msg.content,
    };
    if (msg.tool_calls && msg.tool_calls.length > 0) {
      out.tool_calls = msg.tool_calls;
    }
    if (msg.tool_call_id !== undefined) {
      out.tool_call_id = msg.tool_call_id;
    }
    if (msg.name !== undefined) {
      out.name = msg.name;
    }
    if (msg.reasoning_content !== undefined) {
      out.reasoning_content = msg.reasoning_content;
    }
    return out;
  });
}

function parseUsage(raw?: RawUsage | null): TokenUsage | undefined {
  if (!raw) return undefined;
  const promptTokens = Number(raw.prompt_tokens ?? 0);
  const completionTokens = Number(raw.completion_tokens ?? 0);
  const totalTokens = Number(raw.total_tokens ?? promptTokens + completionTokens);
  const cachedTokens =
    raw.prompt_tokens_details?.cached_tokens ?? raw.prompt_cache_hit_tokens;
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    ...(cachedTokens !== undefined ? { cachedTokens: Number(cachedTokens) } : {}),
  };
}

function normalizeRawToolCalls(raw?: RawToolCall[]): ToolCall[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  return raw.map((item, idx) => ({
    id: item.id && item.id.trim() ? item.id : `call_${idx}`,
    type: "function",
    function: {
      name: item.function?.name ?? "",
      arguments: item.function?.arguments ?? "",
    },
  }));
}

function buildRequestBody(
  config: DeepSeekConfig,
  messages: ChatMessage[],
  options: ChatOptions,
  stream: boolean,
): Record<string, unknown> {
  const openAiTools = serializeOpenAiTools(options.tools);
  const body: Record<string, unknown> = {
    model: config.model,
    messages: serializeMessages(messages),
    stream,
    max_tokens: options.maxTokens ?? 1024,
  };
  if (stream) {
    body.stream_options = { include_usage: true };
  }
  if (options.temperature !== undefined) {
    body.temperature = options.temperature;
  }
  if (options.responseFormat) {
    body.response_format = { type: options.responseFormat };
  }
  if (openAiTools) {
    body.tools = openAiTools;
    if (options.toolChoice !== undefined) {
      body.tool_choice = options.toolChoice;
    }
    if (options.parallelToolCalls !== undefined) {
      body.parallel_tool_calls = options.parallelToolCalls;
    }
  }
  return body;
}

/**
 * 测试 OpenAI 兼容模型 API 连接
 * 发一个最小请求验证 key 是否有效
 *
 * @returns 成功返回模型回复内容，失败抛 Error
 */
export async function testDeepSeek(config: DeepSeekConfig): Promise<ChatResult> {
  if (!config.apiKey) {
    throw new Error("API key 为空，请先在设置页配置");
  }

  return chat(config, [
    { role: "user", content: "ping" },
  ]);
}

/** 用一个小请求验证任意 OpenAI 兼容模型配置，连接测试使用更短的固定超时。 */
export async function testModelProfileConnection(
  profile: ModelProfile,
  timeoutMs = MODEL_PROFILE_TEST_TIMEOUT_MS,
): Promise<ChatResult> {
  if (!profile.apiKey.trim()) throw new Error("API Key 为空，请先填写");
  if (!profile.baseUrl.trim()) throw new Error("Base URL 为空，请先填写");
  if (!profile.model.trim()) throw new Error("模型 ID 为空，请先填写");
  return chat(profile, [{ role: "user", content: "ping" }], {
    timeoutMs,
    maxTokens: 8,
    temperature: 0,
  });
}

/**
 * 调用 Chat Completions API（OpenAI 兼容协议，非流式，保持 100% 向后兼容）
 *
 * @param config 模型配置（apiKey + baseUrl + model）
 * @param messages 消息列表
 * @returns ChatResult，失败抛 Error（含状态码与响应体）
 */
export async function chat(
  config: DeepSeekConfig,
  messages: ChatMessage[],
  options: ChatOptions = {},
): Promise<ChatResult> {
  const startedAt = Date.now();
  const url = completionsUrl(config.baseUrl);

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  let timedOut = false;
  const onExternalAbort = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) {
    controller.abort(options.signal.reason);
  } else {
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`模型请求超过 ${timeoutMs}ms`));
  }, timeoutMs);

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify(buildRequestBody(config, messages, options, false)),
      signal: controller.signal,
    });
  } catch (err) {
    if (timedOut) {
      throw new Error(`模型请求超时（${timeoutMs}ms）`);
    }
    if (options.signal?.aborted) {
      throw new Error("模型请求已取消");
    }
    throw err;
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", onExternalAbort);
  }

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(
      `模型 API 返回 ${response.status}：${errorBody.slice(0, 200)}`,
    );
  }

  const data = (await response.json()) as RawCompletionResponse;
  const choice = data.choices?.[0];
  if (!choice) {
    throw new Error("模型 API 返回为空（choices 数组为空）");
  }

  const latencyMs = Date.now() - startedAt;
  const toolCalls = normalizeRawToolCalls(choice.message?.tool_calls);
  const content = choice.message?.content ?? "";
  const reasoningContent = choice.message?.reasoning_content ?? undefined;
  const finishReason =
    choice.finish_reason ?? (toolCalls.length > 0 ? "tool_calls" : "stop");

  return {
    content,
    model: data.model || config.model,
    usage: parseUsage(data.usage),
    ...(reasoningContent ? { reasoningContent } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    finishReason,
    latencyMs,
  };
}

/**
 * 调用流式 Chat Completions API（SSE），逐事件产出 StreamEvent 并在结束时返回完整 ChatResult。
 * - 支持分离的 TTFT 超时（默认 30s）与 idle-chunk 超时（默认 20s）+ AbortSignal。
 * - 增量拼接 delta.tool_calls[idx].function.arguments。
 * - 若服务端返回非流式 application/json，则平滑降级为单批事件输出以保证兼容性。
 */
export async function* chatStream(
  config: DeepSeekConfig,
  messages: ChatMessage[],
  options: ChatOptions = {},
): AsyncGenerator<StreamEvent, ChatResult, void> {
  const startedAt = Date.now();
  const url = completionsUrl(config.baseUrl);
  const ttftTimeoutMs = options.ttftTimeoutMs ?? options.timeoutMs ?? DEFAULT_TTFT_TIMEOUT_MS;
  const idleChunkTimeoutMs = options.idleChunkTimeoutMs ?? DEFAULT_IDLE_CHUNK_TIMEOUT_MS;

  const controller = new AbortController();
  let timeoutReason: "ttft" | "idle" | null = null;
  let ttftTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let receivedFirstToken = false;

  const clearTimers = () => {
    if (ttftTimer) {
      clearTimeout(ttftTimer);
      ttftTimer = null;
    }
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timeoutReason = "idle";
      controller.abort(new Error(`模型流式响应空闲超时（${idleChunkTimeoutMs}ms）`));
    }, idleChunkTimeoutMs);
  };

  const onExternalAbort = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) {
    controller.abort(options.signal.reason);
  } else {
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });
  }

  ttftTimer = setTimeout(() => {
    timeoutReason = "ttft";
    controller.abort(new Error(`模型首字响应超时（TTFT ${ttftTimeoutMs}ms）`));
  }, ttftTimeoutMs);

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream, application/json",
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify(buildRequestBody(config, messages, options, true)),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimers();
    options.signal?.removeEventListener("abort", onExternalAbort);
    if (timeoutReason === "ttft") {
      throw new Error(`模型请求超时（TTFT ${ttftTimeoutMs}ms）`);
    }
    if (timeoutReason === "idle") {
      throw new Error(`模型请求超时（流空闲 ${idleChunkTimeoutMs}ms）`);
    }
    if (options.signal?.aborted) {
      throw new Error("模型请求已取消");
    }
    throw err;
  }

  if (!response.ok) {
    clearTimers();
    options.signal?.removeEventListener("abort", onExternalAbort);
    const errorBody = await response.text();
    throw new Error(
      `模型 API 返回 ${response.status}：${errorBody.slice(0, 200)}`,
    );
  }

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("application/json") || !response.body) {
    try {
      const data = (await response.json()) as RawCompletionResponse;
      clearTimers();
      const choice = data.choices?.[0];
      if (!choice) {
        throw new Error("模型 API 返回为空（choices 数组为空）");
      }
      const latencyMs = Date.now() - startedAt;
      const ttftMs = latencyMs;
      const model = data.model || config.model;
      const content = choice.message?.content ?? "";
      const reasoningContent = choice.message?.reasoning_content ?? undefined;
      const toolCalls = normalizeRawToolCalls(choice.message?.tool_calls);
      const usage = parseUsage(data.usage);
      const finishReason =
        choice.finish_reason ?? (toolCalls.length > 0 ? "tool_calls" : "stop");

      if (reasoningContent) {
        yield { type: "reasoning_delta", delta: reasoningContent };
      }
      if (content) {
        yield { type: "token_delta", delta: content };
      }
      for (let idx = 0; idx < toolCalls.length; idx += 1) {
        const tc = toolCalls[idx];
        yield {
          type: "tool_call_delta",
          index: idx,
          id: tc.id,
          name: tc.function.name,
          argumentsDelta: tc.function.arguments,
        };
      }
      if (usage) {
        yield { type: "usage", usage };
      }
      yield {
        type: "done",
        finishReason,
        model,
        content,
        ...(reasoningContent ? { reasoningContent } : {}),
        toolCalls,
        usage,
        ttftMs,
        latencyMs,
      };
      return {
        content,
        model,
        usage,
        ...(reasoningContent ? { reasoningContent } : {}),
        toolCalls,
        finishReason,
        ttftMs,
        latencyMs,
      };
    } catch (err) {
      if (timeoutReason === "ttft") {
        throw new Error(`模型请求超时（TTFT ${ttftTimeoutMs}ms）`);
      }
      if (options.signal?.aborted) {
        throw new Error("模型请求已取消");
      }
      throw err;
    } finally {
      clearTimers();
      options.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let dataLines: string[] = [];

  let model = config.model;
  let content = "";
  let reasoningContent = "";
  let finishReason: string | null = null;
  let usage: TokenUsage | undefined;
  let ttftMs: number | undefined;

  const toolCallsByIndex = new Map<
    number,
    { id: string; name: string; arguments: string }
  >();

  const markFirstToken = () => {
    if (!receivedFirstToken) {
      receivedFirstToken = true;
      ttftMs = Date.now() - startedAt;
      if (ttftTimer) {
        clearTimeout(ttftTimer);
        ttftTimer = null;
      }
    }
  };

  const processDataPayload = (payload: string): { events: StreamEvent[]; done: boolean } => {
    const trimmed = payload.trim();
    if (!trimmed) return { events: [], done: false };
    if (trimmed === "[DONE]") return { events: [], done: true };

    let chunk: RawStreamChunk;
    try {
      chunk = JSON.parse(trimmed) as RawStreamChunk;
    } catch {
      return { events: [], done: false };
    }

    const events: StreamEvent[] = [];
    if (chunk.model) model = chunk.model;

    const parsedUsage = parseUsage(chunk.usage);
    if (parsedUsage) {
      usage = parsedUsage;
      events.push({ type: "usage", usage: parsedUsage });
    }

    const choice = chunk.choices?.[0];
    if (choice) {
      if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
        finishReason = choice.finish_reason;
      }
      const delta = choice.delta;
      if (delta) {
        if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
          markFirstToken();
          reasoningContent += delta.reasoning_content;
          events.push({ type: "reasoning_delta", delta: delta.reasoning_content });
        }
        if (typeof delta.content === "string" && delta.content.length > 0) {
          markFirstToken();
          content += delta.content;
          events.push({ type: "token_delta", delta: delta.content });
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tcDelta of delta.tool_calls) {
            markFirstToken();
            const idx = typeof tcDelta.index === "number" ? tcDelta.index : 0;
            const current = toolCallsByIndex.get(idx) ?? {
              id: "",
              name: "",
              arguments: "",
            };
            if (tcDelta.id) {
              current.id = current.id ? current.id : tcDelta.id;
            }
            if (tcDelta.function?.name) {
              current.name += tcDelta.function.name;
            }
            if (tcDelta.function?.arguments) {
              current.arguments += tcDelta.function.arguments;
            }
            toolCallsByIndex.set(idx, current);
            events.push({
              type: "tool_call_delta",
              index: idx,
              ...(tcDelta.id ? { id: tcDelta.id } : {}),
              ...(tcDelta.function?.name ? { name: tcDelta.function.name } : {}),
              ...(tcDelta.function?.arguments !== undefined
                ? { argumentsDelta: tcDelta.function.arguments }
                : {}),
            });
          }
        }
      }
    }

    return { events, done: false };
  };

  let streamFinished = false;
  try {
    resetIdleTimer();
    while (!streamFinished) {
      const { value, done } = await reader.read();
      if (done) break;
      resetIdleTimer();
      buffer += decoder.decode(value, { stream: true });

      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        let line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);

        if (line === "") {
          if (dataLines.length > 0) {
            const payload = dataLines.join("\n");
            dataLines = [];
            const processed = processDataPayload(payload);
            for (const event of processed.events) {
              yield event;
            }
            if (processed.done) {
              streamFinished = true;
              break;
            }
          }
        } else if (line.startsWith("data:")) {
          const slice = line.slice(5);
          dataLines.push(slice.startsWith(" ") ? slice.slice(1) : slice);
        }
        newlineIdx = buffer.indexOf("\n");
      }
    }

    // Flush any remaining buffered bytes / trailing SSE event without terminating blank line
    buffer += decoder.decode();
    if (buffer.trim()) {
      for (let line of buffer.split("\n")) {
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (line.startsWith("data:")) {
          const slice = line.slice(5);
          dataLines.push(slice.startsWith(" ") ? slice.slice(1) : slice);
        }
      }
    }
    if (!streamFinished && dataLines.length > 0) {
      const processed = processDataPayload(dataLines.join("\n"));
      for (const event of processed.events) {
        yield event;
      }
    }
  } catch (err) {
    if (timeoutReason === "ttft") {
      throw new Error(`模型请求超时（TTFT ${ttftTimeoutMs}ms）`);
    }
    if (timeoutReason === "idle") {
      throw new Error(`模型请求超时（流空闲 ${idleChunkTimeoutMs}ms）`);
    }
    if (options.signal?.aborted) {
      throw new Error("模型请求已取消");
    }
    throw err;
  } finally {
    clearTimers();
    options.signal?.removeEventListener("abort", onExternalAbort);
    try {
      reader.releaseLock();
    } catch {
      // ignore release errors
    }
  }

  const latencyMs = Date.now() - startedAt;
  const toolCalls: ToolCall[] = Array.from(toolCallsByIndex.entries())
    .sort(([a], [b]) => a - b)
    .map(([idx, item]) => ({
      id: item.id && item.id.trim() ? item.id : `call_${idx}`,
      type: "function",
      function: {
        name: item.name,
        arguments: item.arguments,
      },
    }));

  const resolvedFinishReason =
    finishReason ?? (toolCalls.length > 0 ? "tool_calls" : "stop");

  const finalResult: ChatResult = {
    content,
    model,
    usage,
    ...(reasoningContent ? { reasoningContent } : {}),
    toolCalls,
    finishReason: resolvedFinishReason,
    ttftMs,
    latencyMs,
  };

  yield {
    type: "done",
    finishReason: resolvedFinishReason,
    model,
    content,
    ...(reasoningContent ? { reasoningContent } : {}),
    toolCalls,
    usage,
    ttftMs,
    latencyMs,
  };

  return finalResult;
}
