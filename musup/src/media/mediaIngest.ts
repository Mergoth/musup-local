import fs from "fs";
import path from "path";
import type { WAMessage } from "@whiskeysockets/baileys";
import { appLogger } from "../appLogger.js";
import { recordEvent } from "../db/database.js";
import type { NormalizedMessage } from "../normalize.js";
import { getMediaItem, mediaDir, updateMediaItem, upsertMediaItem } from "./mediaStore.js";
import {
  AttachmentTooLargeError,
  MAX_ATTACHMENT_DOWNLOAD_ATTEMPTS,
  MAX_PICTURE_BYTES,
  MAX_VOICE_SECONDS,
  classifyAttachment,
  isStuckDownload,
  shouldDownloadAttachment,
  type MediaItem,
} from "./mediaTypes.js";
import { withTimeout } from "./timeout.js";

export type MediaDownloader = (message: WAMessage) => Promise<Buffer>;
export type AttachmentDownloadResult = { data: Buffer; mimeType: string };
export type AttachmentDownloader = (maxBytes: number) => Promise<AttachmentDownloadResult>;

// Baileys' download (and its re-upload request for expired media) has no timeout of its own.
const DOWNLOAD_TIMEOUT_MS = 60_000;
let downloads: Promise<unknown> = Promise.resolve();

// Message ids come from the sender; keep them from steering the file path.
function safeFileName(messageId: string): string {
  return messageId.replace(/[^A-Za-z0-9_-]/g, "_") || "media";
}

function extensionFor(mimeType: string, fileName?: string): string {
  const type = mimeType.split(";")[0]?.trim().toLowerCase() || "";
  if (type === "image/jpeg" || type === "image/jpg") return "jpg";
  if (type === "image/png") return "png";
  if (type === "image/webp") return "webp";
  if (type === "image/gif") return "gif";
  if (type === "audio/ogg") return "ogg";
  if (type === "application/pdf") return "pdf";
  const ext = fileName ? path.extname(fileName.trim()).replace(/^\./, "").toLowerCase() : "";
  if (ext && /^[a-z0-9]{1,8}$/.test(ext)) return ext;
  return "bin";
}

// Records and downloads a picture or voice note. Returns true when a new file is ready to process.
export async function ingestMedia(
  message: WAMessage,
  normalized: NormalizedMessage,
  download: MediaDownloader,
  opts: { timeoutMs?: number } = {},
): Promise<boolean> {
  const media = normalized.media;
  if (!media) return false;

  const base = {
    messageId: normalized.messageId,
    chatJid: normalized.chatJid,
    kind: media.kind,
    mimeType: media.mimeType,
  };

  if (media.viewOnce) {
    upsertMediaItem({ ...base, status: "skipped_view_once" });
    return false;
  }

  const tooLarge =
    media.kind === "picture"
      ? (media.fileLength ?? 0) > MAX_PICTURE_BYTES
      : (media.seconds ?? 0) > MAX_VOICE_SECONDS;
  if (tooLarge) {
    upsertMediaItem({ ...base, status: "skipped_too_large" });
    return false;
  }

  if (!upsertMediaItem({ ...base, status: "downloading" })) return false;

  try {
    const data = await withTimeout(download(message), opts.timeoutMs ?? DOWNLOAD_TIMEOUT_MS);
    fs.mkdirSync(mediaDir(), { recursive: true });
    const filePath = path.join(
      mediaDir(),
      `${safeFileName(normalized.messageId)}.${extensionFor(media.mimeType)}`,
    );
    fs.writeFileSync(filePath, data);
    updateMediaItem(normalized.messageId, { status: "pending", filePath });
    return true;
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    appLogger.warn("Media download failed", { messageId: normalized.messageId, error: error.message });
    updateMediaItem(normalized.messageId, { status: "unavailable", error: error.message });
    recordEvent("warn", "media.download_failed", "Failed to download WhatsApp media", {
      messageId: normalized.messageId,
      chatJid: normalized.chatJid,
      kind: media.kind,
      error: error.message,
    });
    return false;
  }
}

export type AttachmentRetryOptions = {
  maxAttempts?: number;
  stuckDownloadMs?: number;
  now?: Date;
};

export function canRetryAttachmentDownload(
  item: Pick<MediaItem, "status" | "attempts" | "updatedAt">,
  opts: AttachmentRetryOptions = {},
): boolean {
  const maxAttempts = opts.maxAttempts ?? MAX_ATTACHMENT_DOWNLOAD_ATTEMPTS;
  if (item.attempts >= maxAttempts) return false;
  if (item.status === "unavailable") return true;
  return isStuckDownload(item, opts.now, opts.stuckDownloadMs);
}

// Records and downloads a message attachment (image or PDF). Returns true when ready to process.
export async function ingestAttachment(
  input: {
    mediaId: string;
    parentMessageId: string;
    chatJid: string;
    fileName: string;
  },
  download: AttachmentDownloader,
  opts: { timeoutMs?: number; maxBytes?: number } & AttachmentRetryOptions = {},
): Promise<boolean> {
  if (!shouldDownloadAttachment(input.fileName)) return false;

  const provisionalKind =
    path.extname(input.fileName.trim()).toLowerCase() === ".pdf" ? "document" : "picture";
  const inserted = upsertMediaItem({
    messageId: input.mediaId,
    parentMessageId: input.parentMessageId,
    chatJid: input.chatJid,
    kind: provisionalKind,
    status: "downloading",
    mimeType: "",
    fileName: input.fileName,
    attempts: 1,
  });
  if (!inserted) {
    const existing = getMediaItem(input.mediaId);
    if (!existing) return false;
    if (!canRetryAttachmentDownload(existing, opts)) {
      if (isStuckDownload(existing, opts.now, opts.stuckDownloadMs)) {
        updateMediaItem(input.mediaId, {
          status: "unavailable",
          error: existing.error ?? "Download stuck after max attempts",
        });
      }
      return false;
    }
    updateMediaItem(input.mediaId, {
      status: "downloading",
      attempts: existing.attempts + 1,
      error: null,
    });
  }

  const maxBytes = opts.maxBytes ?? MAX_PICTURE_BYTES;
  try {
    const downloaded = await withTimeout(
      download(maxBytes),
      opts.timeoutMs ?? DOWNLOAD_TIMEOUT_MS,
    );
    if (downloaded.data.length > maxBytes) {
      updateMediaItem(input.mediaId, { status: "skipped_too_large", error: null });
      return false;
    }

    const classified = classifyAttachment(downloaded.mimeType, input.fileName);
    if (!classified) {
      updateMediaItem(input.mediaId, {
        kind: "document",
        mimeType: downloaded.mimeType,
        status: "done",
        resultText: null,
        error: null,
        attempts: 0,
      });
      return false;
    }

    fs.mkdirSync(mediaDir(), { recursive: true });
    const filePath = path.join(
      mediaDir(),
      `${safeFileName(input.mediaId)}.${extensionFor(classified.mimeType, input.fileName)}`,
    );
    fs.writeFileSync(filePath, downloaded.data);
    updateMediaItem(input.mediaId, {
      kind: classified.kind,
      mimeType: classified.mimeType,
      status: "pending",
      filePath,
      error: null,
      attempts: 0,
    });
    return true;
  } catch (err) {
    if (err instanceof AttachmentTooLargeError) {
      updateMediaItem(input.mediaId, { status: "skipped_too_large", error: err.message });
      return false;
    }
    const error = err instanceof Error ? err : new Error(String(err));
    appLogger.warn("Attachment download failed", {
      mediaId: input.mediaId,
      parentMessageId: input.parentMessageId,
      fileName: input.fileName,
      error: error.message,
    });
    updateMediaItem(input.mediaId, { status: "unavailable", error: error.message });
    recordEvent("warn", "media.download_failed", "Failed to download attachment", {
      messageId: input.mediaId,
      parentMessageId: input.parentMessageId,
      chatJid: input.chatJid,
      fileName: input.fileName,
      error: error.message,
    });
    return false;
  }
}

// Downloads run one at a time in the background so media never holds up saving messages.
export function scheduleMediaIngest(
  message: WAMessage,
  normalized: NormalizedMessage,
  download: MediaDownloader,
  onReady: (messageId: string) => void,
): void {
  downloads = downloads
    .then(async () => {
      if (await ingestMedia(message, normalized, download)) onReady(normalized.messageId);
    })
    .catch((err) => appLogger.error("Failed to ingest media", { err, messageId: normalized.messageId }));
}
