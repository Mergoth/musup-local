import path from "path";
import type { WhatsappMessage } from "./types.js";

export type SummaryPicture = {
  messageId: string;
  caption: string;
};

// One request aimed at the reader: who asked, who it is for, and what to do (with when/where/what to bring).
export type ActionItem = {
  requestedBy: string;
  audience: string;
  action: string;
};

export type StructuredSummaryChat = {
  chatJid?: string;
  chatName: string;
  actionItems: ActionItem[];
  // Facts the reader should know that ask nothing of them; never a repeat of an action item.
  notes: string[];
  pictures: SummaryPicture[];
  documents?: SummaryPicture[];
};

export type SelectedPicture = SummaryPicture & { filePath: string };

export type SelectedMedia =
  | {
      kind: "picture";
      messageId: string;
      caption: string;
      filePath: string;
    }
  | {
      kind: "document";
      messageId: string;
      caption: string;
      filePath: string;
      fileName: string;
      mimeType: string;
    };

export type StructuredSummary = {
  // The verb between the requester and the action, e.g. "asks" / "просит".
  askedText: string;
  emptySummaryText: string;
  chats: StructuredSummaryChat[];
};

function extractJsonObject(raw: string): string {
  const trimmed = raw.trim();
  const withoutFence = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const start = withoutFence.indexOf("{");
  const end = withoutFence.lastIndexOf("}");

  if (start === -1 || end === -1 || end <= start) {
    throw new Error("LLM returned no JSON object");
  }

  return withoutFence.slice(start, end + 1);
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(readString).filter(Boolean);
}

// Models tend to add their own colon or brackets around these; the renderer adds them itself.
function readLabel(value: unknown): string {
  return readString(value)
    .replace(/[\s:：,]+$/u, "")
    .replace(/^\(([^()]*)\)$/su, "$1")
    .replace(/[\s:：,]+$/u, "")
    .trim();
}

// Older answers used plain strings; keep them as actions without a requester.
function readActionItems(value: unknown): ActionItem[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item): ActionItem => {
      if (typeof item === "string") return { requestedBy: "", audience: "", action: item.trim() };
      if (!item || typeof item !== "object") return { requestedBy: "", audience: "", action: "" };
      const raw = item as Record<string, unknown>;
      return {
        requestedBy: readLabel(raw.requestedBy),
        audience: readLabel(raw.audience),
        action: readString(raw.action),
      };
    })
    .filter((item) => item.action);
}

function readPictures(value: unknown): SummaryPicture[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .map((item) => ({ messageId: readString(item.messageId), caption: readString(item.caption) }))
    .filter((picture) => picture.messageId);
}

export function escapeTelegramHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function parseStructuredSummary(raw: string): StructuredSummary {
  let parsed: unknown;

  try {
    parsed = JSON.parse(extractJsonObject(raw));
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    throw new Error(`LLM returned invalid structured summary: ${error.message}`);
  }

  if (!parsed || typeof parsed !== "object") {
    throw new Error("LLM returned invalid structured summary: root must be an object");
  }

  const root = parsed as Record<string, unknown>;
  const rawChats = Array.isArray(root.chats) ? root.chats : [];
  const chats = rawChats
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .map((item) => {
      const documents = readPictures(item.documents);
      return {
        chatJid: readString(item.chatJid) || undefined,
        chatName: readString(item.chatName) || readString(item.chatLabel) || "Unknown chat",
        actionItems: readActionItems(item.actionItems),
        notes: readStringArray(item.notes),
        pictures: readPictures(item.pictures),
        ...(documents.length > 0 ? { documents } : {}),
      };
    })
    // A chat with nothing for the reader is not posted at all.
    .filter(
      (chat) =>
        chat.actionItems.length > 0 ||
        chat.notes.length > 0 ||
        chat.pictures.length > 0 ||
        (chat.documents?.length ?? 0) > 0,
    );

  return {
    askedText: readLabel(root.askedText) || "asks",
    emptySummaryText: readString(root.emptySummaryText) || "No meaningful updates",
    chats,
  };
}

function renderActionItem(item: ActionItem, askedText: string): string {
  const action = escapeTelegramHtml(item.action);
  const audience = escapeTelegramHtml(item.audience);
  if (!item.requestedBy) return `✅ ${audience ? `${audience}: ` : ""}${action}`;
  const requester = `<b>${escapeTelegramHtml(item.requestedBy)}</b> ${escapeTelegramHtml(askedText)}`;
  return `✅ ${requester}${audience ? ` (${audience})` : ""}: ${action}`;
}

export function renderChatBlock(chat: StructuredSummaryChat, askedText: string): string {
  return [
    `<b>${escapeTelegramHtml(chat.chatName)}</b>`,
    ...chat.actionItems.map((item) => renderActionItem(item, askedText)),
    ...chat.notes.map((note) => `ℹ️ ${escapeTelegramHtml(note)}`),
  ].join("\n");
}

// Used for the summaries journal; with no chats nothing is delivered.
export function renderStructuredSummary(summary: StructuredSummary): string {
  if (summary.chats.length === 0) {
    return escapeTelegramHtml(summary.emptySummaryText);
  }

  return summary.chats
    .map((chat) => renderChatBlock(chat, summary.askedText))
    .join("\n\n");
}

function matchesChat(chat: StructuredSummaryChat, message: WhatsappMessage): boolean {
  return chat.chatJid ? message.chatJid === chat.chatJid : message.chatLabel === chat.chatName;
}

// The model may only pick real, still-stored pictures or PDF documents from the chat it is summarising.
export function selectMedia(
  chat: StructuredSummaryChat,
  sendable: Map<string, WhatsappMessage>,
): SelectedMedia[] {
  const byMediaId = new Map<
    string,
    {
      kind: "picture" | "document";
      filePath: string;
      fileName?: string;
      mimeType?: string;
    }
  >();

  for (const message of sendable.values()) {
    if (!matchesChat(chat, message)) continue;
    if (message.sendablePicture && message.pictureFilePath) {
      byMediaId.set(message.messageId, {
        kind: "picture",
        filePath: message.pictureFilePath,
      });
    }
    for (const att of message.sendableAttachments ?? []) {
      byMediaId.set(att.mediaId, {
        kind: att.kind,
        filePath: att.filePath,
        fileName: att.fileName,
        mimeType: att.mimeType,
      });
    }
  }

  const selected: SelectedMedia[] = [];
  const seen = new Set<string>();
  const refs = [...chat.pictures, ...(chat.documents ?? [])];

  for (const ref of refs) {
    if (seen.has(ref.messageId)) continue;
    const entry = byMediaId.get(ref.messageId);
    if (!entry) continue;

    seen.add(ref.messageId);
    if (entry.kind === "document") {
      selected.push({
        kind: "document",
        messageId: ref.messageId,
        caption: ref.caption,
        filePath: entry.filePath,
        fileName: entry.fileName || path.basename(entry.filePath),
        mimeType: entry.mimeType || "application/pdf",
      });
    } else {
      selected.push({
        kind: "picture",
        messageId: ref.messageId,
        caption: ref.caption,
        filePath: entry.filePath,
      });
    }
  }

  return selected;
}

// The model may only pick real, still-stored pictures from the chat it is summarising.
export function selectPictures(
  chat: StructuredSummaryChat,
  sendable: Map<string, WhatsappMessage>,
): SelectedPicture[] {
  return selectMedia(chat, sendable)
    .filter((item): item is Extract<SelectedMedia, { kind: "picture" }> => item.kind === "picture")
    .map(({ messageId, caption, filePath }) => ({ messageId, caption, filePath }));
}
