import { before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "musup-test-"));
const { initDatabase } = await import("../db/database.js");
const store = await import("./mediaStore.js");

before(async () => {
  await initDatabase();
});

const base = { chatJid: "a@g.us", kind: "picture" as const, status: "pending" as const, mimeType: "image/jpeg" };

test("the same message is recorded once", () => {
  assert.equal(store.upsertMediaItem({ ...base, messageId: "dup" }), true);
  assert.equal(store.upsertMediaItem({ ...base, messageId: "dup", status: "unavailable" }), false);
  assert.equal(store.getMediaItem("dup")?.status, "pending");
});

test("updateMediaItem changes status and result", () => {
  store.upsertMediaItem({ ...base, messageId: "upd" });
  store.updateMediaItem("upd", { status: "done", resultText: "x", attempts: 1 });
  const item = store.getMediaItem("upd");
  assert.equal(item?.status, "done");
  assert.equal(item?.resultText, "x");
  assert.equal(item?.attempts, 1);
  assert.equal(store.getMediaItems(["upd", "missing"]).size, 1);
});

test("deleteMediaFile removes the file and clears the path", () => {
  fs.mkdirSync(store.mediaDir(), { recursive: true });
  const filePath = path.join(store.mediaDir(), "del.jpg");
  fs.writeFileSync(filePath, "img");
  store.upsertMediaItem({ ...base, messageId: "del", filePath });
  store.deleteMediaFile("del");
  assert.equal(fs.existsSync(filePath), false);
  assert.equal(store.getMediaItem("del")?.filePath, null);
});

test("listMediaByStatus filters by status", () => {
  store.upsertMediaItem({ ...base, messageId: "fail1", status: "failed" });
  assert.ok(store.listMediaByStatus(["failed"]).some((item) => item.messageId === "fail1"));
  assert.ok(!store.listMediaByStatus(["failed"]).some((item) => item.messageId === "dup"));
});

test("purgeMediaItems keeps only retained messages", () => {
  const filePath = path.join(store.mediaDir(), "gone.jpg");
  fs.writeFileSync(filePath, "img");
  store.upsertMediaItem({ ...base, messageId: "gone", filePath });
  store.upsertMediaItem({ ...base, messageId: "keep" });
  const removed = store.purgeMediaItems(new Set(["keep"]));
  assert.ok(removed >= 1);
  assert.equal(store.getMediaItem("gone"), undefined);
  assert.equal(fs.existsSync(filePath), false);
  assert.ok(store.getMediaItem("keep"));
});

test("orphan media files without a record are removed", () => {
  fs.mkdirSync(store.mediaDir(), { recursive: true });
  const orphan = path.join(store.mediaDir(), "orphan.jpg");
  const owned = path.join(store.mediaDir(), "owned.jpg");
  fs.writeFileSync(orphan, "x");
  fs.writeFileSync(owned, "x");
  store.upsertMediaItem({ ...base, messageId: "owned", filePath: owned });
  assert.equal(store.purgeOrphanMediaFiles(), 1);
  assert.equal(fs.existsSync(orphan), false);
  assert.equal(fs.existsSync(owned), true);
});

test("attachment media items link via parentMessageId and purge with their parent message", () => {
  fs.mkdirSync(store.mediaDir(), { recursive: true });
  const keepFile = path.join(store.mediaDir(), "att-keep.pdf");
  const dropFile = path.join(store.mediaDir(), "att-drop.jpg");
  fs.writeFileSync(keepFile, "pdf");
  fs.writeFileSync(dropFile, "jpg");

  store.upsertMediaItem({
    messageId: "ipasen:msg:1#att:0",
    parentMessageId: "ipasen:msg:1",
    chatJid: "ipasen:enrollment:1001",
    kind: "document",
    status: "pending",
    mimeType: "application/pdf",
    fileName: "circular.pdf",
    filePath: keepFile,
  });
  store.upsertMediaItem({
    messageId: "ipasen:msg:2#att:0",
    parentMessageId: "ipasen:msg:2",
    chatJid: "ipasen:enrollment:1001",
    kind: "picture",
    status: "pending",
    mimeType: "image/jpeg",
    fileName: "flyer.jpg",
    filePath: dropFile,
  });

  const children = store.getMediaItemsByParent("ipasen:msg:1");
  assert.equal(children.length, 1);
  assert.equal(children[0]?.kind, "document");
  assert.equal(children[0]?.fileName, "circular.pdf");

  const forMsgs = store.getMediaItemsForMessages(["ipasen:msg:1", "ipasen:msg:2"]);
  assert.equal(forMsgs.get("ipasen:msg:1")?.length, 1);
  assert.equal(forMsgs.get("ipasen:msg:2")?.length, 1);

  store.purgeMediaItems(new Set(["ipasen:msg:1"]));
  assert.ok(store.getMediaItem("ipasen:msg:1#att:0"));
  assert.equal(fs.existsSync(keepFile), true);
  assert.equal(store.getMediaItem("ipasen:msg:2#att:0"), undefined);
  assert.equal(fs.existsSync(dropFile), false);
});
