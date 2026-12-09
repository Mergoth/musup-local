import path from "path";

export type MediaKind = "picture" | "voice" | "document";

export type MediaStatus =
  | "downloading"
  | "pending"
  | "done"
  | "failed"
  | "unavailable"
  | "skipped_too_large"
  | "skipped_view_once"
  | "not_configured";

export type MediaItem = {
  messageId: string;
  parentMessageId?: string | null;
  chatJid: string;
  kind: MediaKind;
  status: MediaStatus;
  mimeType: string;
  fileName?: string | null;
  filePath: string | null;
  resultText: string | null;
  error: string | null;
  attempts: number;
  createdAt: string;
  updatedAt: string;
};

export const MAX_PICTURE_BYTES = 10 * 1024 * 1024;
export const MAX_VOICE_SECONDS = 600;
export const MAX_ATTACHMENT_DOWNLOAD_ATTEMPTS = 3;
export const STUCK_DOWNLOAD_MS = 5 * 60 * 1000;

export function isStuckDownload(
  item: Pick<MediaItem, "status" | "updatedAt">,
  now: Date = new Date(),
  stuckDownloadMs: number = STUCK_DOWNLOAD_MS,
): boolean {
  if (item.status !== "downloading") return false;
  const updatedAtMs = Date.parse(item.updatedAt);
  if (!Number.isFinite(updatedAtMs)) return true;
  return now.getTime() - updatedAtMs >= stuckDownloadMs;
}

export class AttachmentTooLargeError extends Error {
  readonly bytes: number;
  readonly limit: number;

  constructor(bytes: number, limit: number) {
    super(`Attachment exceeds size limit (${bytes} > ${limit} bytes)`);
    this.name = "AttachmentTooLargeError";
    this.bytes = bytes;
    this.limit = limit;
  }
}

const IMAGE_MIME_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
]);
const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif"]);
const PDF_MIME_TYPE = "application/pdf";
const PDF_EXTENSION = ".pdf";

export function attachmentMediaId(parentMessageId: string, index: number): string {
  return `${parentMessageId}#att:${index}`;
}

export function shouldDownloadAttachment(fileName: string): boolean {
  const ext = path.extname(fileName.trim()).toLowerCase();
  if (!ext) return true;
  return IMAGE_EXTENSIONS.has(ext) || ext === PDF_EXTENSION;
}

export function classifyAttachment(
  mimeType: string | undefined,
  fileName: string | undefined,
): { kind: "picture" | "document"; mimeType: string } | undefined {
  const normalizedMime = (mimeType || "").split(";")[0]?.trim().toLowerCase() || "";
  const ext = fileName ? path.extname(fileName.trim()).toLowerCase() : "";

  if (IMAGE_MIME_TYPES.has(normalizedMime)) {
    return {
      kind: "picture",
      mimeType: normalizedMime === "image/jpg" ? "image/jpeg" : normalizedMime,
    };
  }
  if (normalizedMime === PDF_MIME_TYPE) {
    return { kind: "document", mimeType: PDF_MIME_TYPE };
  }
  if (!normalizedMime || normalizedMime === "application/octet-stream") {
    if (IMAGE_EXTENSIONS.has(ext)) {
      const inferred =
        ext === ".png"
          ? "image/png"
          : ext === ".webp"
            ? "image/webp"
            : ext === ".gif"
              ? "image/gif"
              : "image/jpeg";
      return { kind: "picture", mimeType: inferred };
    }
    if (ext === PDF_EXTENSION) {
      return { kind: "document", mimeType: PDF_MIME_TYPE };
    }
  }
  return undefined;
}

export function isPdfMedia(item: Pick<MediaItem, "kind" | "mimeType" | "fileName">): boolean {
  if (item.kind !== "document") return false;
  return classifyAttachment(item.mimeType, item.fileName ?? undefined)?.kind === "document";
}
