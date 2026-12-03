import { useState } from "react";
import { GitFork, Loader2, ShieldCheck, X } from "lucide-react";
import { usePreferences } from "@/i18n";
import type {
  ForkWorkflowRunInput,
  WorkflowGraphNode,
  WorkflowRun,
  WorkflowStepRunRecord,
} from "@/types";
import type { ModelProfile } from "@core/config";

interface WorkflowForkModalProps {
  run: WorkflowRun;
  step: WorkflowStepRunRecord;
  node: WorkflowGraphNode | null;
  modelProfiles: ModelProfile[];
  onClose: () => void;
  onForked: (forkedRun: WorkflowRun) => void;
}

export default function WorkflowForkModal({
  run,
  step,
  node,
  modelProfiles,
  onClose,
  onForked,
}: WorkflowForkModalProps) {
  const { text: t } = usePreferences();
  const isAgentNode = node?.type === "agent";
  const initialPrompt = isAgentNode
    ? node?.config.agent?.prompt ?? ""
    : node?.config.message ?? node?.config.messageTemplate ?? "";
  const [overrideText, setOverrideText] = useState(initialPrompt);
  const [overrideInputRaw, setOverrideInputRaw] = useState("");
  const [modelProfileOverride, setModelProfileOverride] = useState<string>(
    node?.config.agent?.modelProfileId ?? "",
  );
  const [dryRunSideEffects, setDryRunSideEffects] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    const api = window.missionConsole;
    if (typeof api?.forkWorkflowRun !== "function") {
      setError(
        t(
          "当前运行时未注册工作流时间旅行分叉接口 (workflow:forkRun)。",
          "Workflow fork IPC (workflow:forkRun) is not available in this runtime.",
        ),
      );
      return;
    }

    let parsedOverrideInput: unknown = undefined;
    if (overrideInputRaw.trim()) {
      try {
        parsedOverrideInput = JSON.parse(overrideInputRaw);
      } catch {
        parsedOverrideInput = overrideInputRaw.trim();
      }
    }

    let overrideNodeConfig: Record<string, unknown> | undefined = undefined;
    const trimmedOverride = overrideText.trim();
    if (trimmedOverride && trimmedOverride !== initialPrompt.trim()) {
      if (isAgentNode && node?.config.agent) {
        overrideNodeConfig = {
          agent: {
            ...node.config.agent,
            prompt: trimmedOverride,
          },
        };
      } else if (node?.type === "send_feishu_message") {
        overrideNodeConfig = { messageTemplate: trimmedOverride };
      } else {
        overrideNodeConfig = { message: trimmedOverride };
      }
    }

    const input: ForkWorkflowRunInput = {
      sourceRunId: run.id,
      fromStepId: step.stepId,
      ...(parsedOverrideInput !== undefined ? { overrideInput: parsedOverrideInput } : {}),
      ...(overrideNodeConfig ? { overrideNodeConfig } : {}),
      ...(modelProfileOverride ? { modelProfileOverride } : { modelProfileOverride: null }),
      dryRunSideEffects,
    };

    setSubmitting(true);
    setError("");
    try {
      const forkedRun = await api.forkWorkflowRun(input);
      onForked(forkedRun);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 backdrop-blur-xs p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg panel overflow-hidden shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="px-4 py-3 border-b border-obsidian-700 flex items-center justify-between gap-2 bg-obsidian-850/70">
          <div className="flex items-center gap-2 min-w-0">
            <GitFork className="w-4 h-4 text-phosphor-400 shrink-0" />
            <div className="min-w-0">
              <h3 className="text-[13px] font-semibold text-ink truncate">
                {t("时间旅行分叉与重放", "Time-Travel Fork & Replay")}
              </h3>
              <p className="text-[10px] data-mono text-ink-faint truncate">
                RUN {run.id.slice(0, 10)} · STEP {node?.label ?? step.stepId} ({step.stepId})
              </p>
            </div>
          </div>
          <button type="button" onClick={onClose} className="btn-icon w-7 h-7">
            <X className="w-3.5 h-3.5" />
          </button>
        </header>

        <form onSubmit={(event) => void handleSubmit(event)} className="p-4 space-y-3.5">
          <div className="rounded border border-jade/30 bg-jade/5 px-3 py-2 text-[11px] text-ink-muted leading-relaxed">
            {t(
              "该节点之前的上游步骤将直接复用原 Run 产物（REUSED · $0），仅从当前节点及其下游重新执行。",
              "Upstream steps prior to this node are reused at $0 cost (REUSED · $0). Replay starts from this step onward.",
            )}
          </div>

          <label className="block space-y-1">
            <span className="block text-[11px] font-medium text-ink-muted">
              {isAgentNode
                ? t("覆写提示词 (Prompt)", "Override Prompt")
                : t("覆写节点消息 / 模板 (可选)", "Override Node Message / Template (optional)")}
            </span>
            <textarea
              className="input min-h-24 text-[11px]"
              value={overrideText}
              onChange={(event) => setOverrideText(event.target.value)}
              placeholder={t(
                "留空或保持不变则沿用原节点配置…",
                "Leave unchanged to keep original node config…",
              )}
            />
          </label>

          <label className="block space-y-1">
            <span className="block text-[11px] font-medium text-ink-muted">
              {t("覆写输入载荷 JSON / 文本 (可选)", "Override Input Payload JSON / Text (optional)")}
            </span>
            <textarea
              className="input min-h-16 text-[11px] data-mono"
              value={overrideInputRaw}
              onChange={(event) => setOverrideInputRaw(event.target.value)}
              placeholder='{"note": "retry with stricter constraints"}'
            />
          </label>

          <label className="block space-y-1">
            <span className="block text-[11px] font-medium text-ink-muted">
              {t("模型配置覆写 (modelProfileOverride)", "Model Profile Override")}
            </span>
            <select
              className="input text-[11px]"
              value={modelProfileOverride}
              onChange={(event) => setModelProfileOverride(event.target.value)}
            >
              <option value="">{t("保持节点原模型配置", "Keep original node model profile")}</option>
              {modelProfiles.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.name} · {profile.model}
                  {profile.tier ? ` [${profile.tier}]` : ""}
                </option>
              ))}
            </select>
          </label>

          <label className="flex items-start gap-2.5 p-2.5 rounded border border-obsidian-700 bg-obsidian-850/50 cursor-pointer">
            <input
              type="checkbox"
              checked={dryRunSideEffects}
              onChange={(event) => setDryRunSideEffects(event.target.checked)}
              className="mt-0.5"
            />
            <div className="min-w-0">
              <span className="flex items-center gap-1.5 text-[11px] font-medium text-ink">
                <ShieldCheck className="w-3.5 h-3.5 text-jade" />
                {t("演练模式：跳过外部副作用 (dryRunSideEffects)", "Dry-run side effects (dryRunSideEffects)")}
              </span>
              <span className="block text-[10px] text-ink-faint mt-0.5">
                {t(
                  "开启后重放不会真实发送飞书消息或触发高风险外部写入，适合快速迭代提示词与模型。",
                  "Prevents sending real Feishu messages or destructive external calls during replay.",
                )}
              </span>
            </div>
          </label>

          {error && (
            <div className="rounded border border-coral/35 bg-coral/10 px-3 py-2 text-[11px] text-coral">
              {error}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-obsidian-700">
            <button type="button" onClick={onClose} className="btn-ghost" disabled={submitting}>
              {t("取消", "Cancel")}
            </button>
            <button type="submit" className="btn-phosphor" disabled={submitting}>
              {submitting ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <GitFork className="w-3.5 h-3.5" />
              )}
              {t("开始分叉重放", "Fork & Replay")}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
