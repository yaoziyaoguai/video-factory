import type { ConnectionModel, ProviderConnection, TextModelCapability, TextModelCapacity, TextModelIdentity } from "./generated/contracts.js";

type TextSettings = Pick<ConnectionModel, "contextWindowTokens" | "maxOutputTokens" | "thinkingLevel">;
type TextField = keyof TextSettings;

export const TEXT_CONTEXT_SAFETY_TOKENS = 4096;

export function canonicalTextBaseUrl(url: URL): string {
  return url.href.replace(/\/+$/, "");
}

/** 原样传回的配置地址保留储存形式，文本执行地址另按条目的冻结版本判断。 */
export function preserveTextBaseUrl(input: string, canonical: string, previous: string | null | undefined): string {
  return input.trim() === previous ? previous : canonical;
}

/** 按实际请求地址匹配，显式填写连接地址与继承地址属于同一身份。 */
export function normalizedTextIdentity(
  connection: Pick<ProviderConnection, "protocol" | "baseUrl">,
  model: Pick<ConnectionModel, "modelId" | "baseUrl">,
): TextModelIdentity | null {
  const modelId = model.modelId.trim();
  if (!modelId) return null;
  let url: URL;
  try { url = new URL((model.baseUrl ?? connection.baseUrl).trim()); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
  return { protocol: connection.protocol, baseUrl: canonicalTextBaseUrl(url), modelId };
}

export function textIdentityKey(identity: TextModelIdentity | null): string {
  return identity ? JSON.stringify([identity.protocol, identity.baseUrl, identity.modelId]) : "";
}

/** 对照锁定版本 Pi 的空上下文安全预留。只用于文案，不调整注册值或请求。 */
export function reducedTextOutputBudget(contextWindow: number | null, maxOutput: number | null): number | null {
  if (contextWindow === null || maxOutput === null || !Number.isSafeInteger(contextWindow) || !Number.isSafeInteger(maxOutput)
    || contextWindow <= 0 || maxOutput <= 0) return null;
  const available = Math.max(1, contextWindow - TEXT_CONTEXT_SAFETY_TOKENS);
  return available < maxOutput ? available : null;
}

export function reliableTextLimit(field: TextModelCapacity | undefined): number | null {
  return field?.source === "pi_catalog" || field?.source === "verified_spec" ? field.reference : null;
}

/** 传入旧值时仅校验受修改影响的约束；身份或启用状态变更传 null。 */
export function textModelConfigIssues(
  settings: TextSettings,
  capability: TextModelCapability | null,
  previous: TextSettings | null = null,
): Partial<Record<TextField, string>> {
  const { contextWindowTokens: window, maxOutputTokens: output, thinkingLevel = "default" } = settings;
  const issues: Partial<Record<TextField, string>> = {};
  const windowChanged = !previous || window !== previous.contextWindowTokens;
  const outputChanged = !previous || output !== previous.maxOutputTokens;
  const windowLimit = reliableTextLimit(capability?.contextWindow);
  const outputLimit = reliableTextLimit(capability?.maxOutput);
  if (windowChanged && window !== null) {
    if (!Number.isSafeInteger(window) || window <= 0) issues.contextWindowTokens = "上下文窗口必须是正整数。";
    else if (windowLimit !== null && window > windowLimit) {
      issues.contextWindowTokens = `上下文窗口 ${window} 超过该型号上限 ${windowLimit}。`;
    }
  }
  if (outputChanged && output !== null) {
    if (!Number.isSafeInteger(output) || output <= 0) issues.maxOutputTokens = "最大输出必须是正整数。";
    else if (outputLimit !== null && output > outputLimit) {
      issues.maxOutputTokens = `最大输出 ${output} 超过该型号上限 ${outputLimit}。`;
    }
  }
  if ((windowChanged || outputChanged) && window !== null && output !== null && output >= window) {
    issues.maxOutputTokens ??= "最大输出必须小于上下文窗口。";
  }
  if (thinkingLevel !== "default" && thinkingLevel !== previous?.thinkingLevel) {
    if (!capability?.thinking) issues.thinkingLevel = "推理能力未核实，只能选择默认。";
    else if (!capability.thinking.levels.includes(thinkingLevel)) {
      issues.thinkingLevel = `不支持“${thinkingLevel}”推理档位。请选择默认或其他支持档位。`;
    }
  }
  return issues;
}
