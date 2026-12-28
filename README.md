<p align="center">
  <h1 align="center">Mission Console</h1>
  <p align="center">可恢复的本地 Agent 运行时：工具调用可审批、执行过程可追踪、异常中断可对账、历史步骤可分叉重跑。</p>
</p>

<p align="center">
  <a href="https://github.com/CuSO41108/mission-agent/actions/workflows/ci.yml"><img src="https://github.com/CuSO41108/mission-agent/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <img src="https://img.shields.io/badge/Node-%E2%89%A5%2022.13-339933?logo=nodedotjs&logoColor=white" alt="Node >= 22.13">
  <img src="https://img.shields.io/badge/SQLite-node%3Asqlite%20%2B%20FTS5-003B57?logo=sqlite&logoColor=white" alt="SQLite FTS5">
  <img src="https://img.shields.io/badge/Electron-42-47848F?logo=electron&logoColor=white" alt="Electron 42">
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-555555" alt="Platform">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
</p>

<p align="center">
  <img src="./docs/screenshots/agents.png" alt="Agent 步骤瀑布图与分叉重跑" width="1000">
</p>

Mission Console 是一个基于 Node.js 内置 `node:sqlite`（WAL 模式，无需编译原生模块）的本地优先 Agent 运行时与调试工作台。核心引擎位于零 Electron 依赖的 `src/core`，围绕**高风险工具审批（HITL）**、**副作用崩溃对账**、**Time-Travel Fork & Replay** 与**多模型熔断降级**构建；Electron 桌面端仅作为隔离宿主、步骤追踪与审批交互层。

---

## Failure Recovery：外部副作用中断如何避免盲目重发

当 Agent 调用外部 Webhook、消息通知或高危写入工具时，最棘手的不是普通报错，而是**请求已经发出、进程却在收到响应并落库前崩溃**。此时盲目自动重试会导致重复发送，直接标记失败又会丢失真实外部状态。

Mission Console 采用“执行前落库意图 + 风险分级拦截 + 重启对账升级”的状态流转处理该边界：

```mermaid
flowchart LR
  Intent["1. 执行前落库意图与幂等键<br/>(AgentLoop)"] --> Tier{"2. 风险分级<br/>T0-T3 / MCP 信任"}
  Tier -->|T0-T1 低风险| Exec["直接执行并落库结果"]
  Tier -->|T2-T3 / 未受信任 MCP| Gate["挂起并释放资源锁<br/>等待人工审批"]
  Gate -->|批准 / 改参批准| Exec
  Gate -->|驳回| Reject["终止当前动作"]
  Exec -.->|结果落库前进程崩溃| Restart["3. 重启恢复扫描<br/>(Agent / Workflow 崩溃恢复)"]
  Restart --> Reconcile["识别不确定态<br/>禁止盲重发，升级 T3 人工对账"]
  Reconcile -->|标记外部已完成| Resume["跳过重发，继续后续步骤"]
  Reconcile -->|确认未生效后重试| Exec
```

<p align="center">
  <img src="./docs/screenshots/hitl-approval.png" alt="人工审批与崩溃对账抽屉" width="1000">
</p>
<p align="center"><sub>高风险外部操作与崩溃不确定态汇总到审批抽屉，支持修改 JSON 参数后放行、驳回，或标记外部已完成以跳过重发。</sub></p>

---

## Runtime Design

核心运行时能力均实现在无 Electron 依赖的 `src/core` 下，并配有对应的单元/集成验证：

| 工程问题 | 实现机制 | 代码与验证 |
| --- | --- | --- |
| **副作用控制与崩溃对账** | 工具按 T0–T3 风险分级；执行前持久化步骤意图与幂等键，高危或陌生 MCP 挂起并释放资源锁；崩溃中断的高风险步骤（Agent 与 Workflow）重启后自动释放僵尸租约并升级为 T3 人工对账 | [`AgentLoop.ts`](./src/core/agent/AgentLoop.ts) · [`agentRunRepository.ts`](./src/core/repositories/agentRunRepository.ts) · [`WorkflowEngine.ts`](./src/core/workflow/WorkflowEngine.ts) · [`crash-injection-e2e.cjs`](./scripts/crash-injection-e2e.cjs) |
| **Time-Travel Fork & Replay** | 支持对历史 Agent Run 或 Workflow Run 从任意步骤分叉重跑；未变更的前置步骤零成本克隆复用（`latency = 0`、`tokens = 0`），支持注入覆盖指令、切换模型与 `dryRunSideEffects` 演练 | [`agentFork.ts`](./src/core/agent/agentFork.ts) · [`WorkflowEngine.ts`](./src/core/workflow/WorkflowEngine.ts) · [`dagAndFork.test.ts`](./tests/dagAndFork.test.ts) |
| **DAG 编排与并发租约** | 支持条件分流（`router`）、并行汇聚（`join`）、审批门控（`approval_gate`）与 MCP 节点；通过图版本快照、上游哈希校验与租约心跳防止重复执行与并发抢占 | [`WorkflowEngine.ts`](./src/core/workflow/WorkflowEngine.ts) · [`dagAndFork.test.ts`](./tests/dagAndFork.test.ts) |
| **多模型熔断与首 Token 边界** | 多 OpenAI 兼容模型档位配置、429/5xx 熔断与降级链；**首 Token 输出前允许自动降级切换，流式输出开始后禁止静默重试**；按调用记账并在超预算时降级、拦截或转审批 | [`modelRouter.ts`](./src/core/models/modelRouter.ts) · [`modelRouter.test.ts`](./tests/modelRouter.test.ts) |
| **本地混合检索（零原生编译）** | 基于 `node:sqlite` 的 `trigram` + `unicode61` 双 FTS5 索引与本地向量 RRF + MMR 融合，内置纯 JS PDF 解析与 `[cite:...]` 行号定位；未配置 Embedding 时自动退回纯全文检索 | [`hybridRetriever.ts`](./src/core/context/hybridRetriever.ts) · [`hybridContext.test.ts`](./tests/hybridContext.test.ts) |
| **MCP 接入与进程隔离** | 本地 `stdio` MCP 子进程仅透传白名单环境变量，未受信任 Server 默认强制审批；Electron 开启 `sandbox`、`contextIsolation` 与 CSP，凭据经 `safeStorage` 加密，长输出分片读取做 `realpath` 边界校验 | [`McpClientManager.ts`](./src/core/mcp/McpClientManager.ts) · [`runtimeBridge.ts`](./src/main/runtimeBridge.ts) · [`runtimeBridge.test.ts`](./tests/runtimeBridge.test.ts) |

<p align="center">
  <img src="./docs/screenshots/workflow-detail.png" alt="DAG 工作流画布与单节点分叉重跑检查器" width="1000">
</p>
<p align="center"><sub>DAG 运行检查器展示节点状态、耗时/费用叠加以及单节点分叉重跑与缓存复用。</sub></p>

---

## Architecture

```mermaid
flowchart LR
  subgraph Renderer["Renderer (React 18 · sandbox: true · CSP)"]
    UI["RunTraceWaterfall · HITL Drawer · DAG Inspector"]
  end

  Preload["Preload CJS (contextBridge 白名单)"]

  subgraph Main["Main Process (Electron 42 · Node >= 22.13)"]
    Bridge["runtimeBridge (Zod IPC · 32ms 合帧)"]
    Vault["safeStorage 凭据加密 & 调度器"]
  end

  subgraph Core["src/core (零 Electron 依赖)"]
    Runtime["AgentLoop · AgentRunQueue · Fork"]
    Workflow["DAG WorkflowEngine & 租约心跳"]
    Router["ModelRouter (熔断 · 降级 · 预算)"]
    Tools["ToolRegistry (T0-T3 + HITL) · stdio MCP"]
    Context["Hybrid Context (双 FTS5 + Float32 + unpdf)"]
    DB[("node:sqlite (Schema v10 · WAL · FTS5)")]
  end

  UI --> Preload --> Bridge
  Bridge --> Runtime & Workflow & Context
  Vault --> Runtime & Workflow
  Runtime & Workflow --> Router & Tools & DB
  Tools --> Context
  Context & Router --> DB
```

---

## Quickstart

### 环境要求

- **Node.js ≥ 22.13**（使用内置 `node:sqlite`，无需原生编译）
- Windows 10/11 或 macOS 12+

### 本地运行

```bash
git clone https://github.com/CuSO41108/mission-agent.git
cd mission-agent
npm ci
npm run dev
```

### 构建并安装为本地命令

```bash
npm run build
npm install -g .
mission-console
```

安装后可直接执行 `mission-console`（支持 `--check-update` / `--update`）；关闭主窗口后常驻托盘，使用 **Ctrl+Alt+Space**（macOS：**Option+Space**）唤起。在 **设置** 中配置任意 OpenAI 兼容模型接口（如 DeepSeek、Qwen、Ollama 等）即可运行。

---

## Verification

```bash
npm run typecheck             # TypeScript 类型检查
npm run lint                  # ESLint 检查
npm test                      # 单元与集成测试
npm run build                 # 构建 main / CJS preload / renderer
npm run test:approval-restart # 审批挂起与重启恢复 E2E 验证
npm run test:crash-injection  # 真实进程强杀崩溃注入与重启对账 E2E（Workflow + Agent，断言外部调用恰好 1 次）
npm run test:smoke            # Electron 42 沙箱 GUI 冒烟测试
npm run package:check         # 校验 npm pack 发布产物
```

---

## Limitations & Scope

- **单机本地运行时**：所有运行记录、检查点、索引和用量账本均落在本地 `node:sqlite`，面向单用户本地调试与执行，不提供多租户服务端集群或云端同步；模型推理请求发往用户自行配置的外部 OpenAI 兼容 API。
- **不承诺绝对 Exactly-Once**：针对外部 HTTP/Webhook 调用，在请求已发出但响应落库前发生崩溃时，系统通过中断识别与人工对账防止自动重复发送，而非依赖分布式两阶段提交。
- **已收官定位**：本项目聚焦于验证本地 Agent 运行时的状态持久化、审批门禁、故障对账与分叉回放机制。

---

## License

MIT License © 2026 CuSO41108
