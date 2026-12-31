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

### Installation · 安装依赖

在 Windows 10/11 或 macOS 12+ 上准备 Git、**Node.js ≥ 22.13** 和 npm。项目使用 Node.js 内置的 `node:sqlite`，无需单独安装 SQLite。

```bash
git clone https://github.com/CuSO41108/mission-agent.git
cd mission-agent
npm ci
```

### Local Development · 开发运行

在仓库根目录执行 `npm run dev` 启动桌面应用。只想体验功能，可以直接跳到[首次运行](#first-run)。

### Local Deployment · 安装桌面命令（可选）

如果希望从任意目录启动应用，在仓库根目录构建并安装全局命令。应用在本机运行，无需部署服务端。

```bash
npm run build
npm install -g .
mission-console --version
mission-console
```

看到版本号后，最后一条命令会打开桌面窗口。全局命令默认链接到当前源码目录，请保留该目录和依赖。关闭窗口后应用仍在托盘运行，按 **Ctrl+Alt+Space**（macOS 为 **Option+Space**）可再次唤起。

<a id="first-run"></a>

### Configuration · 首次运行

1. 打开 **设置 → 模型配置**，填写服务商提供的 **API Key**、**模型** ID 和 **Base URL**。例如，界面中的 DeepSeek 示例使用 `deepseek-chat` 和 `https://api.deepseek.com`。应用会补齐请求路径，无需填写 `/chat/completions`。
2. 点击 **测试连接**。应用会保存配置并向模型发送一次真实请求，成功后显示模型名和回复片段。
3. 新建一个测试任务舱，保持「进行中」状态，暂不添加待办。在 **Agent 托管** 中开启托管，确认已授予读取权限，点击 **立即执行托管巡检**。看到「最近执行成功」后，到时间线查看记录。体验完成后可关闭托管，停止自动调度。

### Updates & Uninstall · 更新与卸载

先从托盘菜单选择 **退出**。从源码安装的用户可在仓库根目录更新：

```bash
git pull --ff-only
npm ci
npm run build
npm install -g .
```

如果只用开发模式，执行前两条命令后运行 `npm run dev` 即可。`mission-console --check-update` 和 `mission-console --update` 面向 [GitHub Releases](https://github.com/CuSO41108/mission-agent/releases)，不会跟踪 `main` 分支的每次提交。

用 `npm uninstall -g mission-console` 卸载全局命令。任务数据库 `mission.db` 和配置文件 `config.yaml` 保存在 Electron 的 `userData` 目录中，卸载命令会保留这些数据。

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
