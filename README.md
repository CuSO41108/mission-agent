<p align="center">
  <h1 align="center">Mission Console · 本地优先持久化 Agent 运行时与控制面</h1>
  <p align="center">Local-First Durable Agent Runtime &amp; Control Plane — 面向严肃工程任务的桌面端持久执行、真 DAG 编排与人机协同审批控制台</p>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-555555" alt="Platform">
  <img src="https://img.shields.io/badge/Electron-42-47848F?logo=electron&logoColor=white" alt="Electron 42">
  <img src="https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=white" alt="React 18">
  <img src="https://img.shields.io/badge/Node-%E2%89%A5%2022.13-339933?logo=nodedotjs&logoColor=white" alt="Node >= 22.13">
  <img src="https://img.shields.io/badge/SQLite-node%3Asqlite%20%2B%20FTS5-003B57?logo=sqlite&logoColor=white" alt="SQLite FTS5">
  <img src="https://img.shields.io/badge/tests-87%20passed%20%2B%20Electron%20smoke-16a34a" alt="87 Tests">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
  <a href="https://www.orcarouter.ai/ref/ref_4f30a916a92f0886a7a9"><img src="https://img.shields.io/badge/Powered_by-OrcaRouter-2563eb" alt="Powered by OrcaRouter"></a>
</p>

<p align="center">
  <img src="./docs/screenshots/dashboard.png" alt="Mission Console 指挥中心概览：模型路由健康与熔断遥测、预算进度条、今日焦点与全局 HITL 待审批角标" width="1000">
</p>

## 为什么做 Mission Console？

当前桌面与工程场景下的 Agent 工具通常落在两个极端：

- **云端黑盒 Agent**：本地代码/文档必须上传第三方服务，缺乏细粒度成本上限、熔断降级与外部副作用审批，一旦执行中途失败只能整轮重跑。
- **脆弱的本地脚本**：无持久化状态机与步骤级 Checkpoint，应用崩溃或断网后无法确认外部副作用是否已送达；多任务并行易发生竞态，且常被 C++ 原生模块（`better-sqlite3` / `sqlite-vec`）的跨平台 ABI 编译问题拖累。

**Mission Console** 将每一类工程任务收敛进独立的**任务舱（Mission Folder）**，在 **Node.js ≥ 22.13 内置 `node:sqlite`（零原生编译依赖）** 与 **Electron 42 严格沙箱**之上，提供完整的本地持久化 Agent 运行时、T0–T3 人工审批闸门、真 DAG v2 编排引擎、时间旅行分叉重跑（`$0 / 0ms` 上游复用）、本地双轨混合检索与 `stdio` MCP 工具生态。

---

## Core Engineering Pillars

### 1. Durable Streaming Agent Runtime & T0–T3 HITL 审批闸门

- **SSE 流式执行与双超时保护**：支持 OpenAI 兼容接口 SSE 流式输出（含 `reasoning_content` 推理链与 `tool_calls` 增量解析），内置首字延迟（TTFT）与流空闲（Idle）双超时控制，并通过主进程 `32ms` 帧合并器推送至前端，避免高频 IPC 阻塞 UI。
- **步骤级持久化与租约互斥**：每轮模型推理、工具调用与审批门控均原子落盘至 `agent_run_steps`；队列认领基于 SQLite `BEGIN IMMEDIATE` 事务与 `agent_resource_locks` 资源租约，支持不同任务舱受控并行（1–4）与同舱互斥。
- **T0–T3 分级风险与锁释放审批**：
  - `T0`（只读检索）/ `T1`（受控本地写入）按权限策略执行；
  - `T2`（外部副作用，如飞书发送 / 未受信任 MCP 工具）与 `T3`（高危破坏性操作 / 崩溃不确定态）自动挂起进入 `waiting_approval`，**立即释放资源锁**避免阻塞其他任务。
- **OCC 乐观漂移校验与崩溃对账**：审批恢复前计算任务舱 `state_etag`（乐观并发控制），若等待期间数据发生变更则弹出 `APPROVAL_STATE_DRIFT` 告警由人工确认是否覆盖；若应用在 T2/T3 副作用执行中途崩溃，重启恢复不会盲目重放，而是自动升级为 `T3 · UNCERTAIN_SIDE_EFFECT_ON_CRASH` 供人工选择「标记外部已完成」或「批准重试」。

### 2. 真 DAG v2 编排引擎与时间旅行分叉重跑（Time-Travel Fork）

- **Schema v2 有向无环图运行时**：支持 `trigger`、`agent`、`router`（条件分支路由）、`join`（`all` / `any` 汇聚与 `fail_fast` 策略）、`approval_gate`（显式人工审批门）、`mcp_tool`（MCP 节点）、`save_artifact`、`send_feishu_message` 等节点，完整保留 v1 线性工作流向后兼容并内置环路检测。
- **死分支剪枝与租约 Fencing Token**：`router` 仅激活命中端口的下游路径，未命中分支自动标记 `skipped`；长时运行工作流通过 `20s` 心跳续租 `workflow_checkpoints` 与单调递增 Fencing Token（`lease_epoch`）防止多实例脑裂恢复。
- **时间旅行分叉重跑（`$0 / 0ms` 缓存复用）**：支持对任意历史 **Agent Run** 或 **Workflow Run** 从指定步骤/节点发起 Fork，自动将所有未变更的上游已完成步骤零成本克隆（标记 `REUSED · $0 · 0ms`），并支持切换模型配置（`modelProfileOverride`）、注入覆盖指令（`overrideMessage`）以及开启副作用演练模式（`dryRunSideEffects`）。

### 3. 零原生依赖本地混合检索引擎与 `stdio` MCP

- **双外部内容 FTS5 + 严格同步触发器**：无需任何 C++ 原生扩展，内置 `context_chunks_fts_trigram`（覆盖中文短词与子串召回）与 `context_chunks_fts_uni`（覆盖英文标识符与报错码精确匹配）双虚表，并绑定 `INSERT / UPDATE / DELETE` 同步触发器，确保 `materials ON DELETE CASCADE` 时索引零残留。
- **纯 JS 向量检索 + RRF/MMR + PDF 解析**：`chunk_embeddings` 以 `Float32Array` BLOB 落库并执行本地余弦相似度计算，经 RRF 倒排融合与 MMR 去重按 Token 预算打包；集成纯 JS `unpdf` 解析本地 PDF、`fs.watch` 增量监听变更，并在结果中附带精确到行号的 `[cite:materialId#chunk file="..." lines="Lstart-Lend"]` 来源锚点。
- **最小权限 `stdio` MCP Client**：内置 MCP Server 管理面板与工具缓存（`mcp_servers`），本地子进程仅透传显式配置的 `envAllowlist` 环境变量防止主进程凭据泄漏；`untrusted` Server 工具默认走 HITL 审批门控，`trusted` Server 的只读工具可自动放行。

### 4. 多模型路由熔断、成本账本与 Electron 沙箱安全

- **`ModelRouter` 三态熔断与自动降级**：按模型 Profile 维护 `CLOSED / OPEN / HALF_OPEN` 熔断器（连续重试型 429/5xx 故障触发指数退避冷却，半开探针自动恢复，支持仪表盘一键手动重置）与 `fallbackProfileIds` 降级链路，配合 RPM/TPM 速率控制与 `Retry-After` 退避。
- **实时用量账本与预算闸门**：每次 LLM 调用均落盘至 `llm_usage_ledger`（TTFT、延迟、输入/缓存/输出 Token、估算费用 USD 与降级来源），支持配置日消费上限（`dailyUsdCap`）、单次 Run 费用/Token 上限，并在超限时触发 `pause_hitl` 审批或自动降级。
- **Electron 42 纵深安全边界**：`BrowserWindow` 强制 `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`；Preload 独立打包为 CommonJS（`out/preload/index.cjs`）仅通过 `contextBridge` 暴露白名单 API；生产环境注入严格 CSP 响应头；所有运行时 IPC 参数经 Zod Schema 校验；产物分片读取强制 `realpath` 根目录校验阻断路径遍历与符号链接逃逸；敏感 API Key 与飞书凭据全部由 Electron `safeStorage` 加密存储。

---

## Screenshots

### 任务舱列表（Mission Folders）

<p align="center">
  <img src="./docs/screenshots/folders.png" alt="任务舱列表视图：按优先级、状态、截止倒计时与自动托管标识管理多类工程任务" width="1000">
</p>
<p align="center"><sub>按任务舱隔离待办、本地材料、索引切片、时间线与 Agent 托管策略。</sub></p>

### 任务舱详情与本地混合检索（Hybrid Context Engine）

<p align="center">
  <img src="./docs/screenshots/folder-detail.png" alt="任务舱详情：待办清单、双轨 FTS5 混合检索与 [cite] 锚点、任务舱笔记、Agent 托管状态与时间线" width="1000">
</p>
<p align="center"><sub>内置零原生依赖本地索引与混合检索，命中结果附带 <code>[cite:...]</code> 行号锚点供 Agent 与人工直接核验。</sub></p>

### Agent 控制台与步骤级瀑布图（Run Trace Waterfall & Time-Travel Fork）

<p align="center">
  <img src="./docs/screenshots/agents.png" alt="Agent 控制台：持久化 Run 历史列表与步骤级瀑布图，展示 FORK #1、REUSED · $0 · 0ms 与展开的参数/输出载荷" width="1000">
</p>
<p align="center"><sub>每条 Run 完整记录 TTFT、延迟、Token、成本与步骤载荷，支持在任意 <code>llm_turn</code> 节点发起 <strong>Fork &amp; Replay</strong> 零成本复用上游轨迹。</sub></p>

### 全局 HITL 人工审批抽屉（T2 / T3 Approval Drawer）

<p align="center">
  <img src="./docs/screenshots/hitl-approval.png" alt="全局 HITL 人工审批抽屉：展示 T2 外部副作用可编辑 JSON 参数审批与 T3 崩溃对账告警" width="1000">
</p>
<p align="center"><sub>支持审批前编辑工具 JSON 参数、拒绝并中止 Run，以及对崩溃不确定态（<code>UNCERTAIN_SIDE_EFFECT_ON_CRASH</code>）执行「标记外部已完成」对账。</sub></p>

### 工作流概览（Workflows Overview）

<p align="center">
  <img src="./docs/screenshots/workflow.png" alt="工作流概览：展示 DAG v2 多分支规则、触发器与动作链路" width="1000">
</p>
<p align="center"><sub>统一管理手动、定时与事件触发的本地自动化规则，标注 <code>DAG v2</code> 编排图与真实执行统计。</sub></p>

### DAG v2 可视化画布与运行检查器（DAG v2 Canvas & Fork Inspector）

<p align="center">
  <img src="./docs/screenshots/workflow-detail.png" alt="DAG v2 画布与运行检查器：包含 trigger、agent、router、并行 agent + mcp_tool、join、approval_gate 及 REUSED · $0 叠加态" width="1000">
</p>
<p align="center"><sub>支持端口级贝塞尔连线、并行分支汇合、节点实时状态/耗时/费用叠加，以及底部 Run Inspector 一键单节点分叉重放。</sub></p>

### 集成与 `stdio` MCP Servers 管理

<p align="center">
  <img src="./docs/screenshots/integrations.png" alt="集成与 MCP 管理面板：展示 trusted 与 untrusted 本地 stdio MCP Server、环境变量白名单及已发现工具列表" width="1000">
</p>
<p align="center"><sub>每个本地 <code>stdio</code> MCP Server 均配置最小环境变量白名单与信任级别，自动发现工具并安全注入 Agent 工具注册表。</sub></p>

---

## Architecture

```mermaid
flowchart LR
  subgraph Renderer["渲染进程 (React 18 · sandbox: true · CSP)"]
    UI["Pages & Stores (Dashboard / Folders / Workflow / Agents)"]
    HITL["Global HITL Approval Drawer"]
    Trace["RunTraceWaterfall & DAG v2 Canvas"]
  end

  Preload["Preload CJS (contextBridge 白名单)"]

  subgraph Main["主进程 (Electron 42 · Node >= 22.13)"]
    Bridge["runtimeBridge (Zod IPC · 32ms 合帧 · realpath 边界)"]
    Scheduler["心跳调度器 & 事件总线"]
    Vault["Electron safeStorage 凭据加密"]
  end

  subgraph Core["业务核心 src/core (零 Electron 依赖)"]
    AgentLoop["Durable Streaming AgentLoop + AgentRunQueue"]
    Workflow["DAG v2 WorkflowEngine + Time-Travel Fork"]
    Context["Hybrid Context Engine (Dual FTS5 + Float32 + unpdf)"]
    Router["ModelRouter (Circuit Breaker · Fallback · Budget Gate)"]
    MCP["stdio MCP Client Manager (env 白名单)"]
    Tools["ToolRegistry (T0-T3 风险分级 + HITL)"]
    DB[("node:sqlite (Schema v10 · WAL · FTS5)")]
  end

  LLM["OpenAI 兼容模型 API (DeepSeek / Qwen / OrcaRouter)"]
  McpProc["本地 stdio MCP 子进程"]
  Feishu["飞书开放平台 / Webhook"]

  UI -->|window.missionConsole| Preload
  HITL --> Preload
  Trace --> Preload
  Preload -->|IPC Handle / Events| Bridge
  Bridge --> AgentLoop
  Bridge --> Workflow
  Bridge --> Context
  Bridge --> Router
  Bridge --> MCP
  Scheduler --> AgentLoop
  Scheduler --> Workflow
  AgentLoop --> Tools
  AgentLoop --> Router
  Workflow --> Tools
  Workflow --> Router
  Tools --> Context
  Tools --> MCP
  Tools --> Feishu
  AgentLoop --> DB
  Workflow --> DB
  Context --> DB
  Router --> DB
  Router --> LLM
  MCP --> McpProc
  Main --> Vault
```

- **数据真相层**：`node:sqlite` 嵌入式数据库（Schema v10，WAL 模式 + `PRAGMA foreign_keys = ON`），包含任务舱/待办/材料/时间线、持久化队列（`agent_runs`、`agent_run_steps`、`agent_resource_locks`）、HITL 审批（`approval_requests`）、DAG v2 与断点（`workflows`、`workflow_versions`、`workflow_runs`、`workflow_step_runs`、`workflow_checkpoints`）、混合检索（`material_index_state`、`context_chunks`、`context_chunks_fts_trigram`、`context_chunks_fts_uni`、`chunk_embeddings`）、MCP 工具缓存（`mcp_servers`）以及用量账本（`llm_usage_ledger`）。
- **配置与安全**：普通应用配置存入 `userData/config.yaml`；模型 API Key 与飞书适配器敏感凭据经 `safeStorage` 加密落盘，渲染进程永不接触明文密钥。

---

## Quickstart

### 环境要求

- **Node.js ≥ 22.13**（使用内置 `node:sqlite`，零 C++ 原生模块编译）
- Windows 10/11 或 macOS 12+

### 本地开发与启动

```bash
git clone https://github.com/CuSO41108/mission-agent.git
cd mission-agent
npm ci
npm run dev
```

### 构建并安装为本地桌面命令

```bash
npm run build
npm install -g .
mission-console
```

日常使用可直接执行 `mission-console`。支持 `mission-console --check-update` / `mission-console --update` 校验并更新版本；关闭主窗口后应用最小化至系统托盘，按 **Ctrl+Alt+Space**（macOS：**Option+Space**）随时唤起。

### 首次配置建议

1. **模型路由与预算**：打开 **设置**，配置一个或多个 OpenAI 兼容模型（如 DeepSeek、Qwen 或 [OrcaRouter](https://www.orcarouter.ai/ref/ref_4f30a916a92f0886a7a9)），设置定价、熔断降级链（`fallbackProfileIds`）与每日/单 Run 美元预算上限。
2. **任务舱与本地材料**：新建任务舱并挂载本地 Markdown、源码或 PDF 文件，混合索引引擎将自动切片并构建双轨 FTS5 索引。
3. **MCP 工具与消息通道**：在 **集成与 MCP** 页面添加本地 `stdio` MCP Server（配置最小环境变量白名单与 `trusted` / `untrusted` 级别），或配置并验证飞书消息适配器。
4. **编排与审批**：在 **工作流** 画布中拖拽构建 DAG v2 流水线，运行过程中所有 T2/T3 外部副作用将自动汇总至顶部与侧边栏的 **人工审批（HITL）** 抽屉。

---

## Verification

仓库内置完整的类型检查、单元测试、集成测试、真实 Electron 沙箱 GUI 冒烟测试与发布包完整性校验：

```bash
# TypeScript 静态类型检查
npm run typecheck

# 87 项单元与集成测试（Schema v9/v10 迁移、Hybrid Context、AgentLoop、DAG v2 & Fork、ModelRouter、RuntimeBridge）
npm run test

# 构建主进程 / CJS Preload / React 渲染层产物
npm run build

# 真实 Electron 42 沙箱冒烟测试（验证 sandbox:true、CSP、Phase 2 IPC、7 条路由与 HITL 审批抽屉）
npm run test:smoke

# 校验 npm pack 发布产物完整性
npm run package:check

# ESLint 代码规范检查
npm run lint
```

---

## Project Structure

```text
src/
├── shared/
│   └── types/                 # 跨进程共享领域类型与 Runtime / DAG v2 / HITL / MCP 契约
├── main/
│   ├── index.ts               # Electron 42 主进程生命周期、sandbox:true 窗口、CSP、托盘与核心 IPC
│   ├── runtimeBridge.ts       # 17 个运行时 IPC、Zod 校验、32ms 事件合帧器、realpath 安全切片读取
│   ├── scheduler.ts           # 心跳调度器与定时触发器
│   └── integrationSecretVault.ts # Electron safeStorage 加密凭据仓库
├── preload/
│   └── index.ts               # 编译为独立 CJS (out/preload/index.cjs) 的 contextBridge 白名单
├── renderer/
│   ├── pages/                 # Dashboard / Folders / FolderDetail / Agents / Workflow / Integrations / Settings
│   ├── components/            # dashboard / folder-detail / hitl / integrations / trace / workflow / layout / ui
│   └── store/                 # Zustand 状态中心与 slices (hitlSlice / traceSlice / contextSlice)
└── core/                      # 零 Electron 依赖的核心引擎
    ├── agent/                 # Durable Streaming AgentLoop、AgentRunQueue、agentFork、modelCapacity
    ├── context/               # chunker、pdfParser (unpdf)、hybridRetriever (FTS5+Float32)、contextPacker、fileWatcher
    ├── mcp/                   # stdio MCP Client Manager（最小 env 白名单 + 工具缓存）
    ├── models/                # ModelRouter（三态熔断器、降级链、限速器、预算闸门）
    ├── tools/                 # ToolRegistry（内置工具 + MCP 适配 + T0-T3 风险分类）
    ├── workflow/              # DAG v2 WorkflowEngine（router/join/approval_gate/mcp_tool）、Fork 与 20s 租约心跳
    ├── db/                    # node:sqlite 客户端、Schema v10 DDL 与幂等迁移引擎
    ├── repositories/          # SQLite Repository 层（含 usageLedger、approval、context、mcpServer 等）
    ├── config/                # AppConfig、YAML 读写与 OpenAI 兼容 SSE 客户端
    ├── copilot/               # 本地 Copilot 草稿规划服务
    ├── integrations/          # 飞书自建应用与 Webhook 连接器
    └── services/              # 任务舱、材料、工作流与适配器领域服务
```

---

## Roadmap

- [x] **Phase 1**：Durable Streaming `AgentLoop`、T0–T3 HITL 审批抽屉与崩溃对账、零原生依赖双轨 FTS5 + Float32 混合检索、最小权限 `stdio` MCP
- [x] **Phase 2**：真 DAG v2 编排引擎（`router` / `join` / `approval_gate` / `mcp_tool`）、Time-Travel Fork（`$0 / 0ms` 上游复用）、`ModelRouter` 熔断降级与预算账本、Electron 42 沙箱与 CSP 加固
- [ ] **Phase 3（规划中）**：Eval Studio 本地评测工作台（数据集回放、多模型 A/B 对比评分与回归基准）

---

## License

MIT License © 2026 CuSO41108

---

有任何问题或建议，欢迎提交 Issue 或 PR；如果这个项目对你有帮助，欢迎 Star。
