import { useEffect, useRef, useState, type RefObject } from "react";
import type { ConnectionModel, TextModelCapability, TextModelCapacity, TextModelExecution, TextModelIdentity, ThinkingLevel } from "../../shared/agent/generated/contracts.js";
import { reducedTextOutputBudget, TEXT_CONTEXT_SAFETY_TOKENS, textIdentityKey, textModelConfigIssues } from "../../shared/agent/text-model-config.js";
import { agentApi } from "./api.js";

export const thinkingLabels: Record<ThinkingLevel, string> = { off: "关闭", minimal: "最低", low: "低", medium: "中", high: "高", xhigh: "很高", max: "最高" };

type CapabilityRead = { capability: TextModelCapability | null; loading: boolean; failed: boolean };

export function useTextCapability(identity: TextModelIdentity | null, known: TextModelCapability | null) {
  const key = textIdentityKey(identity);
  const [reads, setReads] = useState<Record<string, CapabilityRead>>({});
  const pending = useRef(new Map<string, Promise<TextModelCapability | null>>());
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const load = () => {
    const local = known ?? reads[key]?.capability;
    if (local || !identity) return Promise.resolve(local ?? null);
    const inFlight = pending.current.get(key);
    if (inFlight) return inFlight;
    const update = (read: CapabilityRead) => {
      if (active.current) setReads(previous => ({ ...previous, [key]: read }));
    };
    update({ capability: null, loading: true, failed: false });
    const request = agentApi.readTextModelCapability(identity).then(capability => {
      update({ capability, loading: false, failed: false });
      return capability;
    }, () => {
      update({ capability: null, loading: false, failed: true });
      return null;
    }).finally(() => pending.current.delete(key));
    pending.current.set(key, request);
    return request;
  };
  return {
    key, capability: known ?? reads[key]?.capability ?? null, load,
    loading: !known && (reads[key]?.loading ?? false),
    failed: !known && (reads[key]?.failed ?? false),
  };
}

export const capacityFields = ["contextWindowTokens", "maxOutputTokens"] as const;
export type CapacityField = (typeof capacityFields)[number];
const labels: Record<CapacityField, string> = { contextWindowTokens: "上下文窗口", maxOutputTokens: "最大输出" };
const formatTokens = (tokens: number) => tokens.toLocaleString("zh-CN");

export function recommendationSummary(recommendation: TextModelCapability["recommendation"] | undefined) {
  return capacityFields.flatMap(field => {
    const tokens = recommendation?.[field];
    return tokens == null ? [] : [`${labels[field]} ${formatTokens(tokens)}`];
  }).join(" · ");
}

function capacitySource(field: TextModelCapacity): string {
  const source = field.source === "pi_catalog" ? "型号上限（Pi 型号目录）"
    : field.source === "verified_spec" ? "型号上限（已核供应商规格）" : "容量参考（兼容推断）";
  const reference = field.reference === null ? null : `${source} ${formatTokens(field.reference)}`;
  const account = field.account === null ? null : `账户目录声明上限 ${formatTokens(field.account)}`;
  return [reference, account].filter(Boolean).join(" · ");
}

function protocolOutputNote(capability: TextModelCapability | null): string | null {
  if (capability?.requestOutputUsesProviderDefault) return "单次请求的输出上限由供应商决定。";
  if (capability?.requestOutputMinimum) {
    return `该协议发给供应商的输出上限至少为 ${formatTokens(capability.requestOutputMinimum)} tokens。`;
  }
  return null;
}

export function textOutputBudgetNote(
  settings: Pick<ConnectionModel, "contextWindowTokens" | "maxOutputTokens">,
  capability: TextModelCapability | null,
): string | null {
  const budget = reducedTextOutputBudget(settings.contextWindowTokens, settings.maxOutputTokens);
  if (budget === null) return null;
  const note = `Pi 为上下文预留 ${formatTokens(TEXT_CONTEXT_SAFETY_TOKENS)} tokens，即使上下文为空，输出预算也只有 ${formatTokens(budget)} tokens。`;
  const protocol = protocolOutputNote(capability);
  return protocol ? `${note} ${protocol}` : note;
}

export function hasCapacityConflict(field: TextModelCapacity | undefined): boolean {
  return field?.account != null && field.reference != null && field.account !== field.reference;
}

export function TextModelFields({ model, previous, existing, execution, capability, loading, failed, load, advanced, change, adopt, touchCapacity }: {
  model: ConnectionModel;
  previous: ConnectionModel | null;
  existing: boolean;
  execution: TextModelExecution | null;
  capability: TextModelCapability | null;
  loading: boolean;
  failed: boolean;
  load: () => Promise<TextModelCapability | null>;
  advanced: RefObject<HTMLDetailsElement | null>;
  change: (patch: Partial<ConnectionModel>) => void;
  adopt: (patch: Partial<ConnectionModel>) => void;
  touchCapacity: (field: CapacityField) => void;
}) {
  const recommendation = capability?.recommendation;
  const summary = recommendationSummary(recommendation);
  const outputBudgetNote = textOutputBudgetNote(model, capability);
  const contextMissing = model.contextWindowTokens === null;
  const outputMissing = model.maxOutputTokens === null;
  const thinking = capability?.thinking;
  const thinkingLevel = model.thinkingLevel ?? "default";
  const issues = textModelConfigIssues(model, capability, previous);
  const legacyIssues = previous ? textModelConfigIssues(model, capability) : {};
  const defaultLabel = thinking ? `跟随模型默认（${thinkingLabels[thinking.defaultLevel]}）` : "跟随模型默认";
  const supportsThinking = thinking?.levels.some(level => level !== "off") ?? false;
  const selectable = supportsThinking || (thinkingLevel !== "default" && (thinking === null || thinking === undefined || thinkingLevel !== "off"));
  const canAdopt = capability && ((recommendation?.contextWindowTokens != null && recommendation.contextWindowTokens !== model.contextWindowTokens)
    || (recommendation?.maxOutputTokens != null && recommendation.maxOutputTokens !== model.maxOutputTokens)
    || (thinking && thinkingLevel !== "default"));
  const uneven = model.contextWindowTokens !== null && model.maxOutputTokens !== null
    && model.maxOutputTokens < model.contextWindowTokens && model.maxOutputTokens > model.contextWindowTokens / 4;
  const applyRecommendation = () => {
    const patch: Partial<ConnectionModel> = {};
    for (const field of capacityFields) {
      const value = recommendation?.[field];
      if (value == null) continue;
      patch[field] = value;
    }
    if (thinking) patch.thinkingLevel = "default";
    adopt(patch);
  };

  return <>
    <div className="agent-text-model-summary">
      <div role="status">
        {loading ? <p>正在读取本地规格…</p>
          : failed ? <p>本地规格读取失败，可重试或按供应商规格手动填写。</p>
          : <>
            {existing && <p>{execution
              ? `当前执行配置 · 上下文窗口 ${formatTokens(execution.contextWindowTokens)} · 最大输出 ${formatTokens(execution.maxOutputTokens)} · 推理${thinkingLabels[execution.thinkingLevel]}`
              : "当前没有可用的执行配置。"}</p>}
            {summary && <p>推荐 · {summary} tokens</p>}
            {capability?.unavailableReason && <p className="agent-connection-unavailable">{capability.unavailableReason}</p>}
            {(contextMissing || outputMissing) && <p>可在高级设置补填{contextMissing && outputMissing ? "上下文窗口和最大输出" : contextMissing ? "上下文窗口" : "最大输出"}。缺少容量时仅登记，补齐后才可执行。</p>}
          </>}
        {outputBudgetNote && <p className="agent-connection-unavailable">{outputBudgetNote}</p>}
      </div>
      {failed && <button type="button" className="agent-text-link" onClick={() => void load()}>重试读取规格</button>}
    </div>
    {selectable ? <label className="agent-config-field">推理强度
      <select value={thinkingLevel} aria-invalid={Boolean(issues.thinkingLevel)} aria-describedby={legacyIssues.thinkingLevel || issues.thinkingLevel ? "text-thinking-issue" : undefined}
        onChange={event => change({ thinkingLevel: event.target.value as ThinkingLevel | "default" })}>
        <option value="default">{defaultLabel}</option>
        {thinking?.levels.map(level => <option key={level} value={level}>{thinkingLabels[level]}</option>)}
        {thinkingLevel !== "default" && !thinking?.levels.includes(thinkingLevel) && <option value={thinkingLevel}>{thinkingLabels[thinkingLevel]}（已选）</option>}
      </select>
    </label> : <p className="agent-config-note">{thinking
      ? thinkingLevel === "off" ? "已选关闭。此型号原生不支持推理。" : "此型号原生不支持推理，按关闭执行。"
      : capability?.unavailableReason ? "推理能力未核实。"
      : capability ? "推理能力未核实，当前适配按关闭执行。" : "推理随型号默认设置。"}</p>}
    {(issues.thinkingLevel || legacyIssues.thinkingLevel) &&
      <p id="text-thinking-issue" className={issues.thinkingLevel ? "agent-field-error" : "agent-config-note"}>{issues.thinkingLevel ?? legacyIssues.thinkingLevel}</p>}
    {capability?.thinkingSource === "compatibility" && <p className="agent-config-note">推理档位来自当前协议的兼容推断。</p>}
    <details ref={advanced} className="agent-text-model-advanced">
      <summary>高级设置</summary>
      <div className="agent-connection-capacity">
        {capacityFields.map(field => {
          const limit = field === "contextWindowTokens" ? capability?.contextWindow : capability?.maxOutput;
          const issue = issues[field] ?? legacyIssues[field];
          const value = model[field];
          return <div key={field}>
            <label className="agent-config-field">{labels[field]}（tokens）
              <input type="number" step="any" inputMode="numeric" value={model[field] ?? ""} aria-invalid={Boolean(issues[field])} aria-describedby={`${field}-detail${issue ? ` ${field}-issue` : ""}`}
                onChange={event => { touchCapacity(field); change({ [field]: event.target.value === "" ? null : Number(event.target.value) }); }} />
            </label>
            <p id={`${field}-detail`} className="agent-config-note">{limit && capacitySource(limit) || "支持上限未知"}{hasCapacityConflict(limit) && " · 来源数值不同"}</p>
            {value != null && limit?.account != null && value > limit.account && !issue &&
              <p className="agent-config-note">配置值超过账户目录声明的容量。</p>}
            {issue && <p id={`${field}-issue`} className={issues[field] ? "agent-field-error" : "agent-config-note"}>{issue}</p>}
          </div>;
        })}
      </div>
      {canAdopt && <button type="button" className="agent-model-config-button" onClick={applyRecommendation}>采用推荐</button>}
      {uneven && <p className="agent-config-note">最大输出超过窗口的四分之一，长对话可留给回复的空间会变小。</p>}
      <p className="agent-config-note">单次输出还受剩余上下文限制。{!outputBudgetNote && protocolOutputNote(capability)}</p>
    </details>
  </>;
}
