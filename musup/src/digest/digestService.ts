import { config } from "../config.js";
import { appLogger } from "../appLogger.js";
import { loadMessages, markProcessed, purgeOldMessages } from "./messageStore.js";
import { buildPrompt } from "./promptBuilder.js";
import { summarize as defaultSummarize } from "./llmClient.js";
import {
  sendTelegramDocument,
  sendTelegramMessage,
  sendTelegramPhoto,
} from "./telegramClient.js";
import {
  sendWhatsappDocument,
  sendWhatsappImage,
  sendWhatsappText,
  telegramHtmlToWhatsappText,
} from "../whatsappDelivery.js";
import { deliverDigest, type DeliveryTarget } from "./digestDelivery.js";
import type { DigestResult, WhatsappMessage } from "./types.js";
import {
  parseStructuredSummary,
  renderStructuredSummary,
  type StructuredSummary,
  type StructuredSummaryChat,
} from "./structuredSummary.js";
import { ensureMediaProcessed } from "../media/mediaWorker.js";
import { deleteMediaFile, getMediaItemsForMessages } from "../media/mediaStore.js";
import { applyMediaText } from "../media/mediaText.js";
import { purgeOldSummaries, recordSummary } from "./summaryStore.js";
import { getSettings, purgeOldMessageAnchors, recordEvent } from "../db/database.js";
import {
  markDigestFailed,
  markDigestFinished,
  markDigestStarted,
} from "../runtimeState.js";
import { collectPolledSources } from "../sources/registry.js";
import type { SourceItemKind } from "../sources/types.js";

// Structured school facts (grades, exams, absences, events, authorizations, signatures)
// are rendered directly without ever being sent to an LLM.
const DETERMINISTIC_IPASEN_KINDS = new Set<SourceItemKind>([
  "grade",
  "term_grade",
  "activity",
  "absence",
  "event",
  "authorization",
  "signature",
]);

export function isDeterministicDigestItem(message: WhatsappMessage): boolean {
  return (
    message.source === "ipasen" &&
    Boolean(message.kind && DETERMINISTIC_IPASEN_KINDS.has(message.kind))
  );
}

export function mergeDeterministicItems(
  summary: StructuredSummary,
  deterministicItems: WhatsappMessage[],
): StructuredSummary {
  if (deterministicItems.length === 0) return summary;

  const chats: StructuredSummaryChat[] = summary.chats.map((chat) => ({
    ...chat,
    actionItems: [...chat.actionItems],
    notes: [...chat.notes],
    pictures: [...chat.pictures],
    ...(chat.documents ? { documents: [...chat.documents] } : {}),
  }));

  for (const item of deterministicItems) {
    let chat = chats.find((c) => c.chatJid === item.chatJid);
    if (!chat) {
      chat = {
        chatJid: item.chatJid,
        chatName: item.chatLabel,
        actionItems: [],
        notes: [],
        pictures: [],
      };
      chats.push(chat);
    }
    if (item.text) {
      chat.notes.push(item.text);
    }
  }

  return { ...summary, chats };
}

export type RunDigestOptions = {
  summarize?: (prompt: string) => Promise<string>;
  targets?: DeliveryTarget[];
  skipCollect?: boolean;
};

function safeRecordSummary(input: Parameters<typeof recordSummary>[0]): void {
  try {
    recordSummary(input);
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    appLogger.error("Failed to record summary journal entry", error);
    recordEvent("error", "summary.record_failed", "Failed to record summary journal entry", {
      message: error.message,
    });
  }
}

export async function runDigest(options: RunDigestOptions = {}): Promise<DigestResult> {
  markDigestStarted();
  const settings = getSettings();
  let now = new Date();
  let from = new Date(now.getTime() - config.messageRetentionHours * 60 * 60 * 1000);

  try {
    if (!settings.summarizationEnabled) {
      const result: DigestResult = {
        status: "disabled",
        messageCount: 0,
        from: from.toISOString(),
        to: now.toISOString(),
        reason: "Summarization is disabled",
      };
      appLogger.info("Digest skipped because summarization is disabled");
      recordEvent("info", "digest.disabled", "Digest skipped because summarization is disabled");
      safeRecordSummary(result);
      markDigestFinished(result);
      return result;
    }

    const missingDelivery = [
      settings.telegramEnabled && !settings.telegramBotToken ? "Telegram bot token" : null,
      settings.telegramEnabled && settings.telegramChatIds.length === 0 ? "Telegram chat ID" : null,
      settings.whatsappDeliveryEnabled && !settings.whatsappDeliveryChatJid
        ? "WhatsApp delivery target"
        : null,
    ].filter((value): value is string => Boolean(value));

    if (missingDelivery.length > 0 && !options.targets) {
      throw new Error(`Cannot run digest. Missing: ${missingDelivery.join(", ")}`);
    }

    if (!options.skipCollect) {
      await collectPolledSources();
      now = new Date();
      from = new Date(now.getTime() - config.messageRetentionHours * 60 * 60 * 1000);
    }

    appLogger.info("Running digest", {
      from: from.toISOString(),
      to: now.toISOString(),
    });
    recordEvent("info", "digest.started", "Digest run started", {
      from: from.toISOString(),
      to: now.toISOString(),
      retentionHours: config.messageRetentionHours,
    });

    const loadedMessages = loadMessages(
      Math.floor(from.getTime() / 1000),
      Math.floor(now.getTime() / 1000) + 1,
    );
    const mediaOwnerIds = loadedMessages
      .filter((message) => !isDeterministicDigestItem(message))
      .map((message) => message.messageId);
    const initialMedia = getMediaItemsForMessages(mediaOwnerIds);
    const mediaItemIds = [...initialMedia.values()].flat().map((item) => item.messageId);
    await ensureMediaProcessed(mediaItemIds);
    const resolvedMedia = getMediaItemsForMessages(mediaOwnerIds);
    const messages = applyMediaText(loadedMessages, resolvedMedia);

    if (messages.length === 0) {
      appLogger.info("No new messages in window");
      const result: DigestResult = {
        status: "no_messages",
        messageCount: 0,
        from: from.toISOString(),
        to: now.toISOString(),
      };
      recordEvent("info", "digest.no_messages", "Digest found no new messages", {
        from: from.toISOString(),
        to: now.toISOString(),
      });
      safeRecordSummary(result);
      markDigestFinished(result);
      return result;
    }

    const deterministicMessages = messages.filter(isDeterministicDigestItem);
    const llmMessages = messages.filter((message) => !isDeterministicDigestItem(message));

    let structured: StructuredSummary = {
      askedText: "asks",
      emptySummaryText: "No meaningful updates",
      chats: [],
    };

    if (llmMessages.length > 0) {
      if (!options.summarize) {
        const missingLlm = [
          !settings.llmApiKey ? "LLM API key" : null,
          !settings.llmApiUrl ? "LLM API URL" : null,
          !settings.llmModel ? "LLM model" : null,
        ].filter((value): value is string => Boolean(value));
        if (missingLlm.length > 0) {
          throw new Error(`Cannot run digest. Missing: ${missingLlm.join(", ")}`);
        }
      }

      const prompt = buildPrompt(llmMessages, from, now);
      const summarizeFn = options.summarize ?? defaultSummarize;
      const rawSummary = await summarizeFn(prompt);
      structured = parseStructuredSummary(rawSummary);
    }

    structured = mergeDeterministicItems(structured, deterministicMessages);
    const summary = renderStructuredSummary(structured);

    const targets: DeliveryTarget[] = options.targets ?? [];
    if (!options.targets) {
      if (settings.telegramEnabled) {
        targets.push({
          name: "telegram",
          sendText: (html) => sendTelegramMessage(html),
          sendPhoto: (photo, caption) => sendTelegramPhoto(photo, caption),
          sendDocument: (document, fileName, mimeType, caption) =>
            sendTelegramDocument(document, fileName, mimeType, caption),
        });
      } else {
        recordEvent("info", "telegram.skipped", "Telegram delivery skipped because it is disabled");
      }
      if (settings.whatsappDeliveryEnabled) {
        const jid = settings.whatsappDeliveryChatJid;
        targets.push({
          name: "whatsapp",
          sendText: async (html) => {
            await sendWhatsappText(jid, telegramHtmlToWhatsappText(html));
          },
          sendPhoto: async (photo, caption) => {
            await sendWhatsappImage(jid, photo, caption);
          },
          sendDocument: async (document, fileName, mimeType, caption) => {
            await sendWhatsappDocument(jid, document, fileName, mimeType, caption);
          },
        });
      } else {
        recordEvent(
          "info",
          "whatsapp.delivery_skipped",
          "WhatsApp delivery skipped because it is disabled",
        );
      }
    }

    const delivery = await deliverDigest(structured, messages, targets);
    if (
      targets.length > 0 &&
      structured.chats.length > 0 &&
      delivery.deliveredChats + delivery.skippedChats === 0
    ) {
      throw new Error("Digest delivery failed for every chat");
    }
    if (!options.targets && settings.whatsappDeliveryEnabled) {
      recordEvent("info", "whatsapp.delivery_sent", "WhatsApp digest delivered", {
        jid: settings.whatsappDeliveryChatJid,
      });
    }

    // Chats that failed stay unprocessed so the next digest retries them, pictures included.
    const processed = delivery.unresolvedFailure
      ? []
      : messages.filter((message) => !delivery.failedChatJids.has(message.chatJid));
    markProcessed(processed.map((message) => message.messageId));
    for (const message of processed) {
      if (message.messageType === "imageMessage") deleteMediaFile(message.messageId);
      for (const item of resolvedMedia.get(message.messageId) ?? []) {
        deleteMediaFile(item.messageId);
      }
    }

    appLogger.info("Digest complete", {
      messageCount: processed.length,
      failedChats: delivery.failedChatJids.size,
      pictures: delivery.sentPictures.length,
      documents: delivery.sentDocuments.length,
    });
    recordEvent("info", "digest.complete", "Digest completed", {
      messageCount: processed.length,
      failedChats: delivery.failedChatJids.size,
      picturesSent: delivery.sentPictures.length,
      documentsSent: delivery.sentDocuments.length,
      deliveredToTelegram: settings.telegramEnabled,
      deliveredToWhatsapp: settings.whatsappDeliveryEnabled,
    });
    const result: DigestResult = {
      status: "ok",
      messageCount: processed.length,
      from: from.toISOString(),
      to: now.toISOString(),
      summary,
      deliveredToTelegram: settings.telegramEnabled,
      deliveredToWhatsapp: settings.whatsappDeliveryEnabled,
      pictures: delivery.sentPictures,
      ...(delivery.sentDocuments.length > 0 ? { documents: delivery.sentDocuments } : {}),
    };
    safeRecordSummary(result);
    markDigestFinished(result);
    return result;
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    recordEvent("error", "digest.error", "Digest failed", { message: error.message });
    safeRecordSummary({
      status: "error",
      messageCount: 0,
      from: from.toISOString(),
      to: now.toISOString(),
      error: error.message,
    });
    markDigestFailed(error);
    throw error;
  } finally {
    try {
      purgeOldMessages();
      purgeOldSummaries();
      purgeOldMessageAnchors();
    } catch (purgeErr) {
      const error = purgeErr instanceof Error ? purgeErr : new Error(String(purgeErr));
      appLogger.warn("Failed to purge old digest storage", { message: error.message });
    }
  }
}
