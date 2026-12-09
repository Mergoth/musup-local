import { appLogger } from "../appLogger.js";
import { getSettings, type AppSettings } from "../db/database.js";

export type ReasoningEffort = "" | "none" | "low" | "medium" | "high";

export const VALID_REASONING_EFFORTS = new Set<ReasoningEffort>([
  "",
  "none",
  "low",
  "medium",
  "high",
]);

export function normalizeReasoningEffort(value: unknown): ReasoningEffort {
  if (typeof value !== "string") return "";
  const trimmed = value.trim().toLowerCase() as ReasoningEffort;
  return VALID_REASONING_EFFORTS.has(trimmed) ? trimmed : "";
}

export type LlmConnectionConfig = {
  llmApiUrl: string;
  llmModel: string;
  llmApiKey: string;
  maxTokens?: number;
  reasoningEffort?: ReasoningEffort;
};

export type ModelTarget = "digest" | "vision" | "transcription";

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } }
  | { type: "input_audio"; input_audio: { data: string; format: string } };

export type DigestPrompt = {
  system: string;
  user: string;
};

export type ChatCompletionOptions = {
  timeoutMs?: number;
  // Transcribing silence legitimately yields no text.
  allowEmpty?: boolean;
  systemPrompt?: string;
  maxTokens?: number;
  reasoningEffort?: ReasoningEffort;
};

export function getModelConfig(settings: AppSettings, target: ModelTarget): LlmConnectionConfig {
  if (target === "vision") {
    return {
      llmApiUrl: settings.visionApiUrl,
      llmModel: settings.visionModel,
      llmApiKey: settings.visionApiKey,
      ...(settings.visionMaxTokens ? { maxTokens: settings.visionMaxTokens } : {}),
      ...(settings.visionReasoningEffort ? { reasoningEffort: settings.visionReasoningEffort } : {}),
    };
  }
  if (target === "transcription") {
    return {
      llmApiUrl: settings.transcriptionApiUrl,
      llmModel: settings.transcriptionModel,
      llmApiKey: settings.transcriptionApiKey,
      ...(settings.transcriptionMaxTokens ? { maxTokens: settings.transcriptionMaxTokens } : {}),
      ...(settings.transcriptionReasoningEffort
        ? { reasoningEffort: settings.transcriptionReasoningEffort }
        : {}),
    };
  }
  return {
    llmApiUrl: settings.llmApiUrl,
    llmModel: settings.llmModel,
    llmApiKey: settings.llmApiKey,
    ...(settings.llmMaxTokens ? { maxTokens: settings.llmMaxTokens } : {}),
    ...(settings.llmReasoningEffort ? { reasoningEffort: settings.llmReasoningEffort } : {}),
  };
}

export function isModelConfigured(cfg: LlmConnectionConfig): boolean {
  return Boolean(cfg.llmApiUrl && cfg.llmModel && cfg.llmApiKey);
}

function resolveMaxTokens(value: number | undefined): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  return 4096;
}

export async function chatCompletion(
  content: string | ContentPart[],
  settings: LlmConnectionConfig,
  options: ChatCompletionOptions = {},
): Promise<string> {
  if (!settings.llmApiKey) {
    throw new Error("LLM API key is not configured");
  }
  if (!settings.llmApiUrl) {
    throw new Error("LLM API URL is not configured");
  }
  if (!settings.llmModel) {
    throw new Error("LLM model is not configured");
  }

  const maxTokens = resolveMaxTokens(options.maxTokens ?? settings.maxTokens);
  const reasoningEffort = normalizeReasoningEffort(
    options.reasoningEffort ?? settings.reasoningEffort,
  );
  const messages: Array<{ role: "system" | "user"; content: string | ContentPart[] }> = [];
  if (options.systemPrompt?.trim()) {
    messages.push({ role: "system", content: options.systemPrompt.trim() });
  }
  messages.push({ role: "user", content });

  const requestBody: Record<string, unknown> = {
    model: settings.llmModel,
    messages,
    max_tokens: maxTokens,
    temperature: 0.2,
  };
  if (reasoningEffort) {
    requestBody.reasoning_effort = reasoningEffort;
  }

  appLogger.info("Sending prompt to LLM", {
    model: settings.llmModel,
    maxTokens,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    length: typeof content === "string" ? content.length : undefined,
    parts: typeof content === "string" ? undefined : content.map((part) => part.type),
  });

  const response = await fetch(settings.llmApiUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${settings.llmApiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(requestBody),
    signal: options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined,
  });

  const body = await response.text();

  if (!response.ok) {
    appLogger.error("LLM API error", { status: response.status, body });
    throw new Error(`LLM API failed: status=${response.status}, body=${body}`);
  }

  const json = JSON.parse(body) as {
    choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
  };
  const text = json.choices?.[0]?.message?.content?.trim() || "";

  if (!text && !options.allowEmpty) {
    appLogger.error("LLM response missing content", body);
    throw new Error(`LLM response does not contain text: ${body}`);
  }

  appLogger.info("LLM response received", {
    length: text.length,
    finishReason: json.choices?.[0]?.finish_reason,
  });
  return text;
}

export async function summarize(prompt: string | DigestPrompt): Promise<string> {
  const settings = getSettings();
  const cfg = getModelConfig(settings, "digest");
  if (typeof prompt === "string") {
    return chatCompletion(prompt, cfg);
  }
  return chatCompletion(prompt.user, cfg, { systemPrompt: prompt.system });
}
