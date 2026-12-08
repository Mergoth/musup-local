import fs from "fs";
import path from "path";
import { config } from "./config.js";
import { appLogger } from "./appLogger.js";
import type { NormalizedMessage } from "./normalize.js";
import type { SourceItem } from "./sources/types.js";

const messagesDir = path.join(config.dataDir, "messages");

export function initStore(): void {
  fs.mkdirSync(messagesDir, { recursive: true });
}

function utcDateString(timestampSeconds: number): string {
  return new Date(timestampSeconds * 1000).toISOString().slice(0, 10);
}

function utcHourString(timestampSeconds: number): string {
  return new Date(timestampSeconds * 1000).toISOString().slice(11, 13);
}

function fileContainsMessage(filePath: string, messageId: string): boolean {
  if (!fs.existsSync(filePath)) return false;

  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    return raw
      .split("\n")
      .filter(Boolean)
      .some((line) => {
        try {
          const node = JSON.parse(line) as Record<string, unknown>;
          return node.messageId === messageId;
        } catch {
          return false;
        }
      });
  } catch (err) {
    appLogger.warn("Failed to check message file for duplicates", { filePath, err });
    return false;
  }
}

export function appendSourceItem(item: SourceItem): boolean {
  const dateStr = utcDateString(item.timestamp);
  const hourStr = utcHourString(item.timestamp);
  const dayDir = path.join(messagesDir, dateStr);
  const filePath = path.join(dayDir, `${hourStr}.ndjson`);

  const record: Record<string, unknown> = {
    source: item.source,
    kind: item.kind,
    messageId: item.id,
    chatJid: item.threadId,
    chatName: item.threadLabel,
    senderJid: item.senderJid ?? null,
    senderName: item.sender ?? null,
    fromMe: Boolean(item.fromMe),
    timestamp: item.timestamp,
    messageType: item.messageType ?? item.kind,
    text: item.text ?? "",
  };
  if (item.attachments && item.attachments.length > 0) {
    record.attachments = item.attachments;
  }
  if (item.facts && Object.keys(item.facts).length > 0) {
    record.facts = item.facts;
  }

  try {
    fs.mkdirSync(dayDir, { recursive: true });
    if (fileContainsMessage(filePath, item.id)) return false;
    fs.appendFileSync(filePath, JSON.stringify(record) + "\n", "utf-8");
    return true;
  } catch (err) {
    appLogger.error("Failed to append message to file", { filePath, err });
    throw err;
  }
}

export function appendMessage(
  normalized: NormalizedMessage,
  chatName: string,
): boolean {
  const kind =
    normalized.media?.kind === "picture" || normalized.messageType === "imageMessage"
      ? "picture"
      : normalized.media?.kind === "voice" || normalized.messageType === "audioMessage"
        ? "voice"
        : "message";

  return appendSourceItem({
    source: "whatsapp",
    id: normalized.messageId,
    threadId: normalized.chatJid,
    threadLabel: chatName,
    timestamp: normalized.timestamp,
    sender: normalized.senderName,
    kind,
    text: normalized.text ?? "",
    senderJid: normalized.senderJid,
    fromMe: normalized.fromMe,
    messageType: normalized.messageType,
  });
}
