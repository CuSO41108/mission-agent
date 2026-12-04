<p align="center">
  <h1 align="center">Mission Console</h1>
  <p align="center">本地优先的桌面端 Agent 运行时与任务工作台</p>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-555555" alt="Platform">
  <img src="https://img.shields.io/badge/Electron-42-47848F?logo=electron&logoColor=white" alt="Electron 42">
  <img src="https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=white" alt="React 18">
  <img src="https://img.shields.io/badge/Node-%E2%89%A5%2022.13-339933?logo=nodedotjs&logoColor=white" alt="Node >= 22.13">
  <img src="https://img.shields.io/badge/SQLite-node%3Asqlite%20%2B%20FTS5-003B57?logo=sqlite&logoColor=white" alt="SQLite FTS5">
  <img src="https://img.shields.io/badge/tests-87%20passed-16a34a" alt="87 Tests">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
  <a href="https://www.orcarouter.ai/ref/ref_4f30a916a92f0886a7a9"><img src="https://img.shields.io/badge/Powered_by-OrcaRouter-2563eb" alt="Powered by OrcaRouter"></a>
</p>

<p align="center">
  <img src="./docs/screenshots/dashboard.png" alt="Mission Console 概览" width="1000">
</p>

Mission Console 按**任务舱（Folder）**组织待办、本地资料、工作流和 Agent 运行记录，数据全部保存在本地 `node:sqlite`（无需编译原生模块），不要求把本地文件上传到云端。支持流式工具调用、高风险操作前的人工审批、条件分支与并行工作流、从任意步骤分叉重跑、本地混合检索、MCP 工具接入以及多模型熔断降级。

---

## Features

- **持久化 Agent 运行时**：SSE 流式输出与工具调用，每一步推理、工具参数和耗时都会落库；队列按任务舱互斥，支持 1–4 路并发调度与超时中止。
- **高风险人工审批（HITL）**：工具按风险分为 T0–T3，涉及外部发送、高危写入或陌生 MCP 工具时自动挂起并释放任务舱锁，支持在审批抽屉里修改 JSON 参数、批准续跑或驳回；若在外部副作用执行中途崩溃，重启后会转入人工对账而不是盲目重发。
- **DAG 工作流与分叉重跑**：画布支持条件分流（`router`）、并行汇聚（`join`）、审批门控（`approval_gate`）和 MCP 节点，兼容旧版线性工作流；支持对任意历史 Agent Run 或 Workflow Run 从指定步骤发起 **Fork & Replay**，未变更的上游步骤零成本复用缓存，并可开启副作用演练模式（`dryRunSideEffects`）。
- **本地混合检索**：基于 Node.js 内置 SQLite 的 `trigram` + `unicode61` 双 FTS5 索引和本地向量相似度融合（RRF + MMR），内置纯 JS PDF 解析与文件监听，召回结果附带 `[cite:...]` 行号定位；未配置 Embedding 时自动退回纯全文检索。
- **本地 `stdio` MCP 工具接入**：内置 MCP Server 管理面板与工具缓存，子进程只透传白名单环境变量，不泄露主进程密钥；未受信任的 Server 默认强制走审批。
- **多模型路由与预算控制**：支持为多个 OpenAI 兼容模型（DeepSeek、Qwen、OrcaRouter 等）配置档位、单价和降级链，遇到 429/5xx 自动熔断切换；记录每次调用的延迟、Token 与费用，超预算时按策略降级、拦截或转审批。
- **桌面端隔离与安全**：窗口开启 `sandbox: true`、`contextIsolation: true` 和 CSP，Preload 独立打包为 CJS；API Key 与飞书凭据使用 Electron `safeStorage` 加密，长输出分片读取做了 `realpath` 目录边界校验。

---

## Screenshots

### 任务舱

<p align="center">
  <img src="./docs/screenshots/folders.png" alt="任务舱列表" width="1000">
</p>

### 任务舱详情与本地检索

<p align="center">
  <img src="./docs/screenshots/folder-detail.png" alt="任务舱详情与混合检索" width="1000">
</p>
<p align="center"><sub>挂载 Markdown、源码、PDF 后自动建立本地索引，检索结果附带行号引用。</sub></p>

### Agent 控制台与步骤瀑布图

<p align="center">
  <img src="./docs/screenshots/agents.png" alt="Agent 控制台与步骤瀑布图" width="1000">
</p>
<p align="center"><sub>查看每步推理、工具入参与出参、延迟和费用，可在任意步骤发起分叉重跑并复用上游缓存。</sub></p>

### 人工审批抽屉

<p align="center">
  <img src="./docs/screenshots/hitl-approval.png" alt="人工审批抽屉" width="1000">
</p>
<p align="center"><sub>高风险外部操作和崩溃不确定态会汇总到全局审批抽屉，支持改参批准、驳回或标记外部已完成。</sub></p>

### 工作流列表与 DAG 画布

<p align="center">
  <img src="./docs/screenshots/workflow.png" alt="工作流列表" width="1000">
</p>

<p align="center">
  <img src="./docs/screenshots/workflow-detail.png" alt="DAG 工作流画布与运行检查器" width="1000">
</p>
<p align="center"><sub>支持条件分支、并行汇聚、节点状态/费用叠加，以及底部检查器一键单节点分叉重跑。</sub></p>

### 集成与 MCP 管理

<p align="center">
  <img src="./docs/screenshots/integrations.png" alt="MCP Server 管理" width="1000">
</p>
<p align="center"><sub>管理本地 <code>stdio</code> MCP Server、环境变量白名单与信任级别，同时保留飞书适配器支持。</sub></p>

---

## Architecture

```mermaid
flowchart LR
  subgraph Renderer["渲染进程 (React 18 · sandbox: true · CSP)"]
    UI["Pages & Zustand Slices"]
    HITL["HITL Approval Drawer"]
    Trace["RunTraceWaterfall & DAG Canvas"]
  end

  Preload["Preload CJS (contextBridge)"]

  subgraph Main["主进程 (Electron 42 · Node >= 22.13)"]
    Bridge["runtimeBridge (Zod IPC · 32ms 合帧)"]
    Scheduler["心跳调度器"]
    Vault["safeStorage 凭据加密"]
  end

  subgraph Core["src/core (零 Electron 依赖)"]
    AgentLoop["AgentLoop & AgentRunQueue"]
    Workflow["DAG WorkflowEngine & Fork"]
    Context["Hybrid Context (FTS5 + Float32 + unpdf)"]
    Router["ModelRouter (熔断 · 降级 · 预算)"]
    MCP["stdio MCP Client"]
    Tools["ToolRegistry (T0-T3 + HITL)"]
    DB[("node:sqlite (Schema v10 · WAL · FTS5)")]
  end

  LLM["OpenAI 兼容模型 API"]
  McpProc["本地 stdio MCP 子进程"]
  Feishu["飞书 API / Webhook"]

  UI --> Preload
  HITL --> Preload
  Trace --> Preload
  Preload --> Bridge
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

- **数据层**：`node:sqlite`（Schema v10，WAL 模式），持久化任务舱、待办、材料、时间线、Agent Run 与步骤记录、资源锁、审批单、DAG 版本快照与检查点、本地检索切片与向量、MCP 缓存及用量账本。
- **配置层**：常规配置存 `userData/config.yaml`，模型 API Key 与适配器密钥经 Electron `safeStorage` 加密存储，渲染层无法读取明文。

---

## Quickstart

### 环境要求

- **Node.js ≥ 22.13**（使用内置 `node:sqlite`，无需原生编译）
- Windows 10/11 或 macOS 12+

### 本地开发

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

日常使用直接执行 `mission-console`，支持 `mission-console --check-update` 与 `--update`。关闭主窗口后应用留在系统托盘，按 **Ctrl+Alt+Space**（macOS：**Option+Space**）唤起。

### 首次配置

1. **模型与预算**：在 **设置** 中添加 OpenAI 兼容模型（DeepSeek、Qwen 或 [OrcaRouter](https://www.orcarouter.ai/ref/ref_4f30a916a92f0886a7a9)），按需配置单价、备用降级链与每日预算上限。
2. **任务舱与材料**：新建任务舱并添加本地 Markdown、源码或 PDF 文件，后台自动建立本地索引。
3. **MCP 与飞书**：在 **集成** 中添加本地 `stdio` MCP Server（配置环境变量白名单与信任级别），或配置并测试飞书适配器。
4. **工作流与审批**：在 **工作流** 中编排节点与连线；触发高风险外部操作时，在侧栏或顶栏打开 **人工审批** 抽屉处理。

---

## Verification

```bash
npm run typecheck      # TypeScript 类型检查
npm run test           # 87 项单元与集成测试
npm run build          # 构建 main / CJS preload / renderer
npm run test:smoke     # Electron 42 沙箱 GUI 冒烟测试（7 条路由 + 审批抽屉）
npm run package:check  # 校验 npm pack 产物
npm run lint           # ESLint 检查
```

---

## Project Structure

```text
src/
├── shared/types/              # 跨进程共享类型与 Runtime / DAG / HITL / MCP 契约
├── main/
│   ├── index.ts               # 主进程生命周期、sandbox 窗口、CSP、托盘与核心 IPC
│   ├── runtimeBridge.ts       # 运行时 IPC、Zod 校验、32ms 事件合帧、切片读取边界
│   ├── scheduler.ts           # 心跳调度器
│   └── integrationSecretVault.ts
├── preload/index.ts           # CJS contextBridge 白名单 (out/preload/index.cjs)
├── renderer/
│   ├── pages/                 # Dashboard / Folders / FolderDetail / Agents / Workflow / Integrations / Settings
│   ├── components/            # dashboard / folder-detail / hitl / integrations / trace / workflow / layout / ui
│   └── store/                 # Zustand store 与 hitl / trace / context slices
└── core/                      # 零 Electron 依赖的核心模块
    ├── agent/                 # AgentLoop、AgentRunQueue、agentFork、modelCapacity
    ├── context/               # chunker、pdfExtractor (unpdf)、hybridRetriever、contextPacker、fileWatcher
    ├── mcp/                   # stdio MCP ClientManager
    ├── models/                # ModelRouter（熔断、降级、限流、预算闸门）
    ├── tools/                 # ToolRegistry 与 T0-T3 风险分类
    ├── workflow/              # DAG WorkflowEngine、Fork 与租约心跳
    ├── db/                    # node:sqlite 客户端与 Schema v10 迁移
    ├── repositories/          # SQLite Repository 层
    ├── config/                # AppConfig、YAML 读写与 SSE 客户端
    ├── copilot/               # Copilot 草稿规划
    ├── integrations/          # 飞书连接器
    └── services/              # 任务舱、材料、工作流与适配器服务
```

---

## License

MIT License © 2026 CuSO41108

---

有问题或建议欢迎提 Issue / PR，觉得有帮助的话欢迎 Star。
