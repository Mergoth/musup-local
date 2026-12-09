import fs from "fs";
import type { SendableMedia, WhatsappMessage } from "../digest/types.js";
import { isPdfMedia, type MediaItem, type MediaStatus } from "./mediaTypes.js";

const SENDABLE_ATTACHMENT_STATUSES = new Set<MediaStatus>([
  "pending",
  "done",
  "not_configured",
  "failed",
]);

type MediaTextInput = Pick<MediaItem, "kind" | "status" | "resultText" | "error">;

function baseText(item: MediaTextInput): string {
  const result = item.resultText?.trim();
  if (item.kind === "document") {
    return item.status === "done" && result ? `[pdf] ${result}` : "";
  }

  const picture = item.kind === "picture";

  switch (item.status) {
    case "done":
      if (result) return picture ? `[picture] ${result}` : `[voice note] ${result}`;
      break;
    case "skipped_view_once":
      return picture ? "[view-once picture]" : "[view-once voice note]";
    case "skipped_too_large":
      return picture ? "[picture too large, skipped]" : "[voice note too long, skipped]";
    case "unavailable":
      return picture ? "[picture, unavailable]" : "[voice note, unavailable]";
  }

  return picture ? "[picture, not described]" : "[voice note, not transcribed]";
}

// Text the digest sees for a media message: the model result or a placeholder, plus any caption.
export function mediaMessageText(item: MediaTextInput, caption?: string): string {
  const text = baseText(item);
  const trimmedCaption = caption?.trim();
  if (!text) return trimmedCaption || "";
  return trimmedCaption ? `${text}\nCaption: ${trimmedCaption}` : text;
}

function attachmentNote(item: MediaItem): string | undefined {
  if (item.status !== "done") return undefined;
  const result = item.resultText?.trim();
  if (!result) return undefined;
  if (item.kind === "picture") {
    return item.fileName ? `[picture: ${item.fileName}] ${result}` : `[picture] ${result}`;
  }
  if (isPdfMedia(item)) {
    return item.fileName ? `[pdf: ${item.fileName}] ${result}` : `[pdf] ${result}`;
  }
  return undefined;
}

function toSendableAttachment(item: MediaItem): SendableMedia | undefined {
  if (!SENDABLE_ATTACHMENT_STATUSES.has(item.status)) return undefined;
  if (!item.filePath || !fs.existsSync(item.filePath)) return undefined;
  const kind =
    item.kind === "picture"
      ? "picture"
      : isPdfMedia(item)
        ? "document"
        : undefined;
  if (!kind) return undefined;
  return {
    mediaId: item.messageId,
    kind,
    filePath: item.filePath,
    ...(item.fileName ? { fileName: item.fileName } : {}),
    ...(item.mimeType ? { mimeType: item.mimeType } : {}),
  };
}

// Replaces standalone media messages' text with their description/transcript (or a placeholder),
// and appends attachment descriptions/excerpts to messages while keeping attachment names intact.
export function applyMediaText(
  messages: WhatsappMessage[],
  items: Map<string, MediaItem | MediaItem[]>,
): WhatsappMessage[] {
  return messages.map((message) => {
    const raw = items.get(message.messageId);
    const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
    if (list.length === 0) {
      if (message.messageType === "imageMessage" && !message.text) {
        return { ...message, text: "[picture, not described]" };
      }
      if (message.messageType === "audioMessage" && !message.text) {
        return { ...message, text: "[voice note, not transcribed]" };
      }
      return message;
    }

    if (list.length === 1 && !list[0]!.parentMessageId) {
      const item = list[0]!;
      const sendablePicture = Boolean(
        item.kind === "picture" && item.status === "done" && item.filePath && fs.existsSync(item.filePath),
      );
      return {
        ...message,
        text: mediaMessageText(item, message.text || undefined),
        sendablePicture,
        pictureFilePath: sendablePicture ? item.filePath ?? undefined : undefined,
      };
    }

    const notes: string[] = [];
    const sendableAttachments: SendableMedia[] = [];
    for (const item of list) {
      const note = attachmentNote(item);
      if (note) notes.push(note);
      const sendable = toSendableAttachment(item);
      if (sendable) sendableAttachments.push(sendable);
    }

    return {
      ...message,
      text: notes.length > 0 ? [message.text, ...notes].filter(Boolean).join("\n") : message.text,
      ...(sendableAttachments.length > 0 ? { sendableAttachments } : {}),
    };
  });
}
