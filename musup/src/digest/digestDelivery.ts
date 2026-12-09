import fs from "fs";
import { appLogger } from "../appLogger.js";
import { recordEvent } from "../db/database.js";
import {
  renderChatBlock,
  selectMedia,
  type StructuredSummary,
  type SummaryPicture,
} from "./structuredSummary.js";
import type { WhatsappMessage } from "./types.js";

// A delivery channel. Text arrives as Telegram HTML; each target converts as it needs.
export type DeliveryTarget = {
  name: string;
  sendText: (html: string) => Promise<void>;
  sendPhoto: (photo: Buffer, caption: string) => Promise<void>;
  sendDocument?: (
    document: Buffer,
    fileName: string,
    mimeType: string,
    caption: string,
  ) => Promise<void>;
};

export type DeliveryOutcome = {
  deliveredChats: number;
  skippedChats: number;
  failedChatJids: Set<string>;
  // A chat failed but could not be matched to its messages; nothing should be marked processed.
  unresolvedFailure: boolean;
  sentPictures: SummaryPicture[];
  sentDocuments: SummaryPicture[];
};

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// The model echoes chat ids and names back; trust them only when they match the input.
function resolveChatJids(chatJid: string | undefined, chatName: string, messages: WhatsappMessage[]): string[] {
  if (chatJid && messages.some((message) => message.chatJid === chatJid)) return [chatJid];
  return [...new Set(messages.filter((message) => message.chatLabel === chatName).map((m) => m.chatJid))];
}

// Chat by chat: its text block to every target, then its pictures and documents. A failed chat is
// reported so its messages stay unprocessed; a failed picture or document is only logged.
export async function deliverDigest(
  summary: StructuredSummary,
  messages: WhatsappMessage[],
  targets: DeliveryTarget[],
  readFile: (filePath: string) => Buffer = (filePath) => fs.readFileSync(filePath),
): Promise<DeliveryOutcome> {
  const outcome: DeliveryOutcome = {
    deliveredChats: 0,
    skippedChats: 0,
    failedChatJids: new Set(),
    unresolvedFailure: false,
    sentPictures: [],
    sentDocuments: [],
  };

  // Nothing for the reader: post nothing rather than a "no updates" placeholder.
  if (summary.chats.length === 0) {
    recordEvent("info", "digest.nothing_for_reader", "Nothing for reader in digest");
    return outcome;
  }

  const byId = new Map(messages.map((message) => [message.messageId, message]));
  const canDeliverDocument = targets.length === 0 || targets.some((t) => Boolean(t.sendDocument));

  for (const chat of summary.chats) {
    const mediaItems = selectMedia(chat, byId).filter(
      (item) => item.kind === "picture" || canDeliverDocument,
    );
    if (chat.actionItems.length === 0 && chat.notes.length === 0 && mediaItems.length === 0) {
      outcome.skippedChats += 1;
      continue;
    }

    const block = renderChatBlock(chat, summary.askedText);

    try {
      for (const target of targets) await target.sendText(block);
    } catch (err) {
      const chatJids = resolveChatJids(chat.chatJid, chat.chatName, messages);
      if (chatJids.length === 0) outcome.unresolvedFailure = true;
      for (const jid of chatJids) outcome.failedChatJids.add(jid);
      appLogger.error("Digest chat delivery failed", { chatName: chat.chatName, error: errorMessage(err) });
      recordEvent("error", "digest.chat_delivery_failed", "Failed to deliver a chat's digest", {
        chatName: chat.chatName,
        error: errorMessage(err),
      });
      continue;
    }
    outcome.deliveredChats += 1;

    for (const media of mediaItems) {
      let sent = false;
      const isDocument = media.kind === "document";
      const eventType = isDocument ? "digest.document_delivery_failed" : "digest.picture_delivery_failed";
      const label = isDocument ? "document" : "picture";
      try {
        const bytes = readFile(media.filePath);
        for (const target of targets) {
          if (isDocument && !target.sendDocument) continue;
          try {
            if (isDocument) {
              await target.sendDocument!(bytes, media.fileName, media.mimeType, media.caption);
            } else {
              await target.sendPhoto(bytes, media.caption);
            }
            sent = true;
          } catch (err) {
            appLogger.warn(`Digest ${label} delivery failed`, {
              messageId: media.messageId,
              target: target.name,
              error: errorMessage(err),
            });
            recordEvent("warn", eventType, `Failed to send a digest ${label}`, {
              messageId: media.messageId,
              target: target.name,
              error: errorMessage(err),
            });
          }
        }
      } catch (err) {
        appLogger.warn(`Failed to read a digest ${label}`, {
          messageId: media.messageId,
          error: errorMessage(err),
        });
        recordEvent("warn", eventType, `Failed to read a digest ${label}`, {
          messageId: media.messageId,
          error: errorMessage(err),
        });
      }
      if (sent) {
        const entry = { messageId: media.messageId, caption: media.caption };
        if (isDocument) outcome.sentDocuments.push(entry);
        else outcome.sentPictures.push(entry);
      }
    }
  }

  if (outcome.skippedChats === summary.chats.length) {
    recordEvent("info", "digest.nothing_for_reader", "Nothing for reader in digest");
  }

  return outcome;
}
