import { IntegrationRepository } from "../src/core/repositories/integrationRepository";
import { createIntegration } from "../src/core/services/integrationService";

export function createTestWebhook() {
  const integration = createIntegration({
    name: "模拟群机器人",
    type: "chat",
    description: "测试发送结果",
    config: {
      provider: "Feishu", account: "", endpoint: "", authType: "webhook",
      imapHost: "", imapPort: null, smtpHost: "", smtpPort: null, webhookUrl: "",
      mode: "feishu_webhook",
      targets: [{ id: "webhook", name: "测试群", kind: "webhook" }],
    },
    secrets: { webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/test-mock" },
  });
  IntegrationRepository.updateStatus(integration.id, "connected");
  return { integrationId: integration.id, targetId: "webhook", text: "测试消息" };
}

export const deliveryCases = [
  { name: "确认", response: () => Response.json({ code: 0 }), outcome: "sent" },
  { name: "明确拒绝", response: () => Response.json({ code: 19001 }), outcome: "rejected" },
  { name: "断连", response: () => { throw new TypeError("reset"); }, outcome: "unknown" },
  { name: "空响应", response: () => new Response(""), outcome: "unknown" },
  { name: "损坏响应", response: () => new Response("{"), outcome: "unknown" },
  { name: "缺少确认码", response: () => Response.json({}), outcome: "unknown" },
  { name: "网关错误", response: () => new Response("bad gateway", { status: 502 }), outcome: "unknown" },
  { name: "响应体读取中断", response: () => new Response(new ReadableStream({
    start(controller) { controller.error(new Error("body read failed")); },
  })), outcome: "unknown" },
] as const;
