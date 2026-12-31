import { createHash, createHmac } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { DEFAULT_TOOL_TIMEOUT_MS, OperationTimeoutError, withDeadline } from "../deadline";
import type { IntegrationAdapter, IntegrationTarget, WorkflowDataEnvelope } from "../../shared/types";
import { IntegrationRepository } from "../repositories/integrationRepository";
import { getIntegrationSecrets, setIntegrationStatus } from "../services/integrationService";

const FEISHU_BASE_URL = "https://open.feishu.cn/open-apis";
const MAX_MESSAGE_LENGTH = 20_000;

interface FeishuEnvelope {
  code?: number;
  msg?: string;
  StatusCode?: number;
  StatusMessage?: string;
  tenant_access_token?: string;
  data?: {
    items?: Array<{ chat_id?: string; name?: string }>;
    page_token?: string;
    has_more?: boolean;
    message_id?: string;
  };
}

export class UncertainIntegrationStateError extends Error {}

interface FeishuRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  onExternalDispatch?: () => void;
}

interface FeishuSendInput extends FeishuRequestOptions {
  integrationId: string;
  targetId: string;
  text: string;
  idempotencyKey: string;
}

async function jsonRequest(
  url: string,
  init: RequestInit,
  options: { signal: AbortSignal; onExternalDispatch?: () => void; idempotent: boolean },
): Promise<FeishuEnvelope> {
  let uncertain = false;
  for (let attempt = 1; ; attempt++) {
    options.signal.throwIfAborted();
    let response: Response | undefined;
    let body: FeishuEnvelope | undefined;
    try {
      options.onExternalDispatch?.();
      response = await fetch(url, { ...init, signal: options.signal });
      body = await response.json() as FeishuEnvelope;
    } catch {
      // 连接中断、读取失败和无效 JSON 均不能证明消息没有送达。
    }
    options.signal.throwIfAborted();
    const code = body?.code ?? body?.StatusCode;
    const status = response?.status;
    const rejected = (typeof code === "number" && code !== 0) ||
      (status >= 400 && status < 500 && status !== 408);
    if (rejected) {
      if (uncertain) break; // 本次明确拒绝不能排除前一次已送达。
      throw new Error(`飞书接口失败（HTTP ${status} / ${code ?? "unknown"}）：${body?.msg || body?.StatusMessage || "请求被拒绝"}`);
    }
    if (response?.ok && code === 0) return body;
    uncertain = Boolean(options.onExternalDispatch);
    if (options.idempotent && attempt < 3) {
      await delay(100 * attempt, undefined, { signal: options.signal });
      continue;
    }
    if (!uncertain) throw new Error(`飞书请求未收到有效响应（${status ? `HTTP ${status}` : "连接中断"}）`);
    break;
  }
  throw new UncertainIntegrationStateError("飞书未返回有效发送确认，请先核对目标群，确认未送达后才可重试。");
}

async function tenantToken(adapter: IntegrationAdapter, signal: AbortSignal): Promise<string> {
  const secrets = getIntegrationSecrets(adapter.id);
  if (!secrets.clientId || !secrets.clientSecret) throw new Error("飞书自建应用缺少 App ID 或 App Secret");
  const response = await jsonRequest(`${FEISHU_BASE_URL}/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ app_id: secrets.clientId, app_secret: secrets.clientSecret }),
  }, { idempotent: true, signal });
  if (!response.tenant_access_token) throw new Error("飞书未返回 tenant access token");
  return response.tenant_access_token;
}

export async function listFeishuTargets(
  integrationId: string, options: FeishuRequestOptions = {},
): Promise<IntegrationTarget[]> {
  return withDeadline(options.signal, options.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS,
    (signal) => loadTargets(integrationId, signal));
}

async function loadTargets(integrationId: string, signal: AbortSignal): Promise<IntegrationTarget[]> {
  const adapter = IntegrationRepository.findById(integrationId);
  if (!adapter) throw new Error("适配器不存在");
  if (adapter.config.mode === "feishu_webhook") {
    return adapter.config.targets.length
      ? adapter.config.targets
      : [{ id: "webhook", name: adapter.name || "飞书群机器人", kind: "webhook" }];
  }
  if (adapter.config.mode !== "feishu_app") throw new Error("该适配器不是飞书连接器");
  const token = await tenantToken(adapter, signal);
  const targets: IntegrationTarget[] = [];
  let pageToken = "";
  do {
    const query = new URLSearchParams({ page_size: "100" });
    if (pageToken) query.set("page_token", pageToken);
    const response = await jsonRequest(`${FEISHU_BASE_URL}/im/v1/chats?${query.toString()}`, {
      headers: { Authorization: `Bearer ${token}` },
    }, { idempotent: true, signal });
    for (const item of response.data?.items ?? []) {
      if (item.chat_id && item.name) targets.push({ id: item.chat_id, name: item.name, kind: "chat" });
    }
    pageToken = response.data?.has_more ? response.data.page_token ?? "" : "";
  } while (pageToken && targets.length < 500);
  return targets;
}

export function deriveFeishuIdempotencyUuid(idempotencyKey: string): string {
  return createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 40);
}

function webhookSignature(secret: string, timestamp: string): string {
  return createHmac("sha256", `${timestamp}\n${secret}`).update("").digest("base64");
}

async function sendFeishuTextInternal(input: FeishuSendInput, requireVerified: boolean) {
  let dispatched = false;
  const onExternalDispatch = () => {
    dispatched = true;
    input.onExternalDispatch?.();
  };
  try {
    return await withDeadline(input.signal, input.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS,
      (signal) => deliver(input, requireVerified, signal, onExternalDispatch));
  } catch (error) {
    if (dispatched && (input.signal?.aborted || error instanceof OperationTimeoutError)) {
      const reason = error instanceof OperationTimeoutError ? "超时" : "取消";
      throw new UncertainIntegrationStateError(`飞书请求已发出后${reason}，请核对目标群后再决定是否重试。`);
    }
    throw error;
  }
}

async function deliver(
  input: FeishuSendInput, requireVerified: boolean, signal: AbortSignal, onExternalDispatch: () => void,
): Promise<{ messageId: string | null }> {
  const adapter = IntegrationRepository.findById(input.integrationId);
  if (!adapter) throw new Error("飞书适配器不存在或已删除");
  if (requireVerified && adapter.status !== "connected") throw new Error("飞书适配器尚未通过连接测试");
  const target = adapter.config.targets.find((item) => item.id === input.targetId);
  if (!target) throw new Error("目标群未在适配器授权列表中");
  const text = input.text.trim();
  if (!text) throw new Error("飞书消息不能为空");
  if (text.length > MAX_MESSAGE_LENGTH) throw new Error(`飞书消息超过 ${MAX_MESSAGE_LENGTH} 字符限制`);
  const secrets = getIntegrationSecrets(adapter.id);

  if (adapter.config.mode === "feishu_webhook") {
    if (!secrets.webhookUrl) throw new Error("飞书群机器人缺少 Webhook URL");
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const payload: Record<string, unknown> = { msg_type: "text", content: { text } };
    if (secrets.token) {
      payload.timestamp = timestamp;
      payload.sign = webhookSignature(secrets.token, timestamp);
    }
    await jsonRequest(secrets.webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }, { signal, onExternalDispatch, idempotent: false });
    IntegrationRepository.recordSuccessfulEvent(adapter.id);
    return { messageId: null };
  }

  if (adapter.config.mode !== "feishu_app") throw new Error("该适配器不是飞书连接器");
  const token = await tenantToken(adapter, signal);
  const query = new URLSearchParams({
    receive_id_type: "chat_id",
  });
  const response = await jsonRequest(`${FEISHU_BASE_URL}/im/v1/messages?${query.toString()}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      receive_id: target.id,
      uuid: deriveFeishuIdempotencyUuid(input.idempotencyKey),
      msg_type: "text",
      content: JSON.stringify({ text }),
    }),
  }, { signal, onExternalDispatch, idempotent: true });
  IntegrationRepository.recordSuccessfulEvent(adapter.id);
  return { messageId: response.data?.message_id ?? null };
}

export async function sendFeishuText(input: FeishuSendInput): Promise<{ messageId: string | null }> {
  return sendFeishuTextInternal(input, true);
}

export async function testFeishuConnection(integrationId: string, targetId: string): Promise<void> {
  try {
    // 测试消息必须由设置界面显式确认后调用；保存配置不会经过这里。
    const adapter = IntegrationRepository.findById(integrationId);
    if (!adapter) throw new Error("适配器不存在");
    await sendFeishuTextInternal({
      integrationId,
      targetId,
      text: "Mission Console 连接测试，可安全忽略。",
      idempotencyKey: `test-${Date.now()}`,
    }, false);
  } catch (error) {
    setIntegrationStatus(integrationId, "error");
    throw error;
  }
}

function valueAtPath(root: unknown, path: string): unknown {
  let current: unknown = root;
  for (const part of path.split(".")) {
    if (!part || current === null || typeof current !== "object" || !(part in current)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

export function renderIntegrationTemplate(template: string, envelope: WorkflowDataEnvelope): string {
  return template.replace(/\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g, (_match, path: string) => {
    const value = valueAtPath(envelope, path);
    if (value === undefined || value === null) throw new Error(`飞书消息变量“${path}”没有可用值`);
    return typeof value === "string" ? value : JSON.stringify(value);
  });
}
