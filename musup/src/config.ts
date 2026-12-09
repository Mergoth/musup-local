import dotenv from "dotenv";

dotenv.config();

function positiveHours(value: string | undefined, fallback: number): number {
  const hours = Number(value);
  return Number.isFinite(hours) && hours >= 1 ? hours : fallback;
}

const dataDir = process.env.DATA_DIR || "./data";

export const config = {
  dataDir,
  authDir: process.env.AUTH_DIR || `${dataDir}/auth`,
  logLevel: process.env.LOG_LEVEL || "silent",
  appLogLevel: process.env.APP_LOG_LEVEL || "info",

  digestCron: "0 0 9,18 * * ?",
  digestTimezone: process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  // Unsummarized messages are kept this long; summarized ones are dropped after summarizedMessageRetentionHours.
  messageRetentionHours: positiveHours(process.env.MESSAGE_RETENTION_HOURS, 168),
  summarizedMessageRetentionHours: positiveHours(process.env.SUMMARIZED_MESSAGE_RETENTION_HOURS, 24),
  summaryRetentionHours: 36,
  whatsappSyncFullHistory: process.env.WHATSAPP_SYNC_FULL_HISTORY === "true",

  llmApiUrl: "http://localhost:11434/v1/chat/completions",
  llmModel: "llama3.2",
  llmApiKey: "",
  llmMaxTokens: 16000,
  llmReasoningEffort: "",
  visionMaxTokens: 4096,
  transcriptionMaxTokens: 4096,

  telegramBotToken: "",
  telegramChatIds: [] as string[],

  port: Number(process.env.PORT || 8787),
  // Empty means all interfaces (the default, needed inside Docker); set 127.0.0.1 for loopback only.
  host: process.env.HOST?.trim() || "",
};
