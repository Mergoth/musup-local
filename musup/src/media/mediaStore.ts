import fs from "fs";
import path from "path";
import type { SqlValue } from "sql.js";
import { config } from "../config.js";
import { appLogger } from "../appLogger.js";
import { allRows, firstRow, getDb, saveDb } from "../db/database.js";
import { isStuckDownload, type MediaItem, type MediaKind, type MediaStatus } from "./mediaTypes.js";

export type MediaItemInput = {
  messageId: string;
  parentMessageId?: string | null;
  chatJid: string;
  kind: MediaKind;
  status: MediaStatus;
  mimeType: string;
  fileName?: string | null;
  filePath?: string | null;
  attempts?: number;
};

type MediaItemPatch = Partial<
  Pick<MediaItem, "kind" | "status" | "mimeType" | "resultText" | "error" | "attempts" | "filePath">
>;

const columns: Record<keyof MediaItemPatch, string> = {
  kind: "kind",
  status: "status",
  mimeType: "mime_type",
  resultText: "result_text",
  error: "error",
  attempts: "attempts",
  filePath: "file_path",
};

export function mediaDir(): string {
  return path.join(config.dataDir, "media");
}

function toMediaItem(row: Record<string, SqlValue>): MediaItem {
  const rawKind = String(row.kind);
  const kind: MediaKind =
    rawKind === "voice" ? "voice" : rawKind === "document" ? "document" : "picture";
  return {
    messageId: String(row.message_id),
    ...(row.parent_message_id === null || row.parent_message_id === undefined
      ? {}
      : { parentMessageId: String(row.parent_message_id) }),
    chatJid: String(row.chat_jid),
    kind,
    status: String(row.status) as MediaStatus,
    mimeType: String(row.mime_type || ""),
    ...(row.file_name === null || row.file_name === undefined
      ? {}
      : { fileName: String(row.file_name) }),
    filePath: row.file_path === null || row.file_path === undefined ? null : String(row.file_path),
    resultText: row.result_text === null || row.result_text === undefined ? null : String(row.result_text),
    error: row.error === null || row.error === undefined ? null : String(row.error),
    attempts: Number(row.attempts || 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function removeFile(filePath: string | null): void {
  if (!filePath) return;
  try {
    fs.rmSync(filePath, { force: true });
  } catch (err) {
    appLogger.warn("Failed to delete media file", { filePath, err });
  }
}

// Insert-or-ignore: returns true only when this message had no media record yet.
export function upsertMediaItem(input: MediaItemInput): boolean {
  const now = new Date().toISOString();
  getDb().run(
    `insert or ignore into media_items
       (message_id, parent_message_id, chat_jid, kind, status, mime_type, file_name, file_path, attempts, created_at, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.messageId,
      input.parentMessageId ?? null,
      input.chatJid,
      input.kind,
      input.status,
      input.mimeType,
      input.fileName ?? null,
      input.filePath ?? null,
      input.attempts ?? 0,
      now,
      now,
    ],
  );
  const inserted = getDb().getRowsModified() > 0;
  if (inserted) saveDb();
  return inserted;
}

export function getMediaItem(messageId: string): MediaItem | undefined {
  const row = firstRow("select * from media_items where message_id = ?", [messageId]);
  return row ? toMediaItem(row) : undefined;
}

export function getMediaItems(messageIds: string[]): Map<string, MediaItem> {
  const items = new Map<string, MediaItem>();
  for (const messageId of messageIds) {
    const item = getMediaItem(messageId);
    if (item) items.set(messageId, item);
  }
  return items;
}

export function getMediaItemsByParent(parentMessageId: string): MediaItem[] {
  return allRows(
    "select * from media_items where parent_message_id = ? order by created_at asc, message_id asc",
    [parentMessageId],
  ).map(toMediaItem);
}

export function getMediaItemsForMessages(messageIds: string[]): Map<string, MediaItem[]> {
  const byOwner = new Map<string, MediaItem[]>();
  for (const messageId of messageIds) {
    const rows = allRows(
      `select * from media_items
       where message_id = ? or parent_message_id = ?
       order by created_at asc, message_id asc`,
      [messageId, messageId],
    ).map(toMediaItem);
    if (rows.length > 0) byOwner.set(messageId, rows);
  }
  return byOwner;
}

export function listMediaByStatus(statuses: MediaStatus[]): MediaItem[] {
  if (statuses.length === 0) return [];
  const placeholders = statuses.map(() => "?").join(", ");
  return allRows(
    `select * from media_items where status in (${placeholders}) order by created_at asc`,
    statuses,
  ).map(toMediaItem);
}

export function updateMediaItem(messageId: string, patch: MediaItemPatch): void {
  const entries = (Object.keys(patch) as Array<keyof MediaItemPatch>).filter((key) => patch[key] !== undefined);
  if (entries.length === 0) return;

  const assignments = entries.map((key) => `${columns[key]} = ?`).join(", ");
  const values = entries.map((key) => patch[key] as SqlValue);
  getDb().run(`update media_items set ${assignments}, updated_at = ? where message_id = ?`, [
    ...values,
    new Date().toISOString(),
    messageId,
  ]);
  saveDb();
}

export function deleteMediaFile(messageId: string): void {
  const item = getMediaItem(messageId);
  if (!item?.filePath) return;
  removeFile(item.filePath);
  updateMediaItem(messageId, { filePath: null });
}

const pinnedMediaOwners = new Map<string, number>();

export function pinMediaOwners(ownerIds: Iterable<string>): () => void {
  const pinned = [...new Set(ownerIds)];
  for (const id of pinned) {
    pinnedMediaOwners.set(id, (pinnedMediaOwners.get(id) ?? 0) + 1);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const id of pinned) {
      const next = (pinnedMediaOwners.get(id) ?? 0) - 1;
      if (next <= 0) pinnedMediaOwners.delete(id);
      else pinnedMediaOwners.set(id, next);
    }
  };
}

// Drops records (and files) whose message is no longer retained.
export function purgeMediaItems(keepMessageIds: Set<string>): number {
  const now = new Date();
  const rows = allRows(
    "select message_id, parent_message_id, file_path, status, updated_at from media_items",
  );
  // Keep in-flight downloads (and sibling attachments of the same message) until they settle.
  const activeDownloadingOwners = new Set<string>();
  for (const row of rows) {
    const status = String(row.status) as MediaStatus;
    const updatedAt = String(row.updated_at || "");
    if (status === "downloading" && !isStuckDownload({ status, updatedAt }, now)) {
      const ownerId =
        row.parent_message_id === null || row.parent_message_id === undefined
          ? String(row.message_id)
          : String(row.parent_message_id);
      activeDownloadingOwners.add(ownerId);
    }
  }
  const stale = rows.filter((row) => {
    const ownerId =
      row.parent_message_id === null || row.parent_message_id === undefined
        ? String(row.message_id)
        : String(row.parent_message_id);
    return (
      !keepMessageIds.has(ownerId) &&
      !activeDownloadingOwners.has(ownerId) &&
      !pinnedMediaOwners.has(ownerId)
    );
  });
  if (stale.length === 0) return 0;

  for (const row of stale) {
    removeFile(row.file_path === null || row.file_path === undefined ? null : String(row.file_path));
    getDb().run("delete from media_items where message_id = ?", [String(row.message_id)]);
  }
  saveDb();
  return stale.length;
}

// Files left behind by a crash between download and bookkeeping.
export function purgeOrphanMediaFiles(): number {
  if (!fs.existsSync(mediaDir())) return 0;
  const owned = new Set(
    allRows("select file_path from media_items where file_path is not null").map((row) =>
      path.resolve(String(row.file_path)),
    ),
  );
  let removed = 0;
  for (const file of fs.readdirSync(mediaDir())) {
    const filePath = path.resolve(mediaDir(), file);
    if (owned.has(filePath)) continue;
    removeFile(filePath);
    removed += 1;
  }
  return removed;
}
