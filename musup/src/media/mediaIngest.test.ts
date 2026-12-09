import { before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import type { WAMessage } from "@whiskeysockets/baileys";
import type { NormalizedMessage } from "../normalize.js";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "musup-test-"));
const { initDatabase } = await import("../db/database.js");
const { ingestAttachment, ingestMedia } = await import("./mediaIngest.js");
const { getMediaItem, upsertMediaItem } = await import("./mediaStore.js");
const { AttachmentTooLargeError, STUCK_DOWNLOAD_MS } = await import("./mediaTypes.js");

before(async () => {
  await initDatabase();
});

const raw = {} as WAMessage;
function normalized(messageId: string, media: NormalizedMessage["media"]): NormalizedMessage {
  return { messageId, chatJid: "a@g.us", fromMe: false, timestamp: 1, messageType: "imageMessage", media };
}
const picture = { kind: "picture" as const, mimeType: "image/png", viewOnce: false, fileLength: 10 };

test("downloads a picture once and stores it with its extension", async () => {
  let downloads = 0;
  const download = async () => {
    downloads += 1;
    return Buffer.from("png");
  };
  assert.equal(await ingestMedia(raw, normalized("p1", picture), download), true);
  assert.equal(await ingestMedia(raw, normalized("p1", picture), download), false);
  assert.equal(downloads, 1);
  const item = getMediaItem("p1");
  assert.equal(item?.status, "pending");
  assert.ok(item?.filePath?.endsWith("p1.png"));
  assert.equal(fs.readFileSync(item!.filePath!, "utf-8"), "png");
});

test("view-once media is never downloaded", async () => {
  const download = async () => assert.fail("must not download");
  assert.equal(await ingestMedia(raw, normalized("v1", { ...picture, viewOnce: true }), download), false);
  assert.equal(getMediaItem("v1")?.status, "skipped_view_once");
});

test("oversized pictures and long voice notes are skipped", async () => {
  const download = async () => assert.fail("must not download");
  await ingestMedia(raw, normalized("big", { ...picture, fileLength: 11 * 1024 * 1024 }), download);
  await ingestMedia(
    raw,
    normalized("long", { kind: "voice", mimeType: "audio/ogg", viewOnce: false, seconds: 601 }),
    download,
  );
  assert.equal(getMediaItem("big")?.status, "skipped_too_large");
  assert.equal(getMediaItem("long")?.status, "skipped_too_large");
});

test("a failed download marks the media unavailable", async () => {
  const download = async (): Promise<Buffer> => {
    throw new Error("expired");
  };
  assert.equal(await ingestMedia(raw, normalized("x1", picture), download), false);
  assert.equal(getMediaItem("x1")?.status, "unavailable");
});

test("a hung download gives up and marks the media unavailable", async () => {
  const hung = () => new Promise<Buffer>(() => {});
  await ingestMedia(raw, normalized("hang", picture), hung, { timeoutMs: 50 });
  assert.equal(getMediaItem("hang")?.status, "unavailable");
});

test("media is 'downloading' until its file is written", async () => {
  let release!: (b: Buffer) => void;
  const slow = () => new Promise<Buffer>((resolve) => (release = resolve));
  const running = ingestMedia(raw, normalized("slow", picture), slow);
  await new Promise((r) => setImmediate(r));
  assert.equal(getMediaItem("slow")?.status, "downloading");
  release(Buffer.from("img"));
  await running;
  assert.equal(getMediaItem("slow")?.status, "pending");
});

test("a crafted message id cannot write outside the media folder", async () => {
  const { mediaDir } = await import("./mediaStore.js");
  await ingestMedia(raw, normalized("../../escape", picture), async () => Buffer.from("x"));
  const filePath = getMediaItem("../../escape")?.filePath;
  assert.ok(filePath);
  assert.equal(path.dirname(path.resolve(filePath!)), path.resolve(mediaDir()));
});

test("ingestAttachment stores images and PDFs, skips docx, and marks oversized attachments skipped_too_large", async () => {
  const readyPdf = await ingestAttachment(
    { mediaId: "ipasen:msg:1#att:0", parentMessageId: "ipasen:msg:1", chatJid: "ipasen:1", fileName: "circular.pdf" },
    async () => ({ data: Buffer.from("%PDF-1.4"), mimeType: "application/pdf" }),
  );
  assert.equal(readyPdf, true);
  const pdfItem = getMediaItem("ipasen:msg:1#att:0");
  assert.equal(pdfItem?.kind, "document");
  assert.equal(pdfItem?.parentMessageId, "ipasen:msg:1");
  assert.equal(pdfItem?.fileName, "circular.pdf");
  assert.equal(pdfItem?.status, "pending");
  assert.ok(pdfItem?.filePath?.endsWith(".pdf"));

  const readyDocx = await ingestAttachment(
    { mediaId: "ipasen:msg:1#att:1", parentMessageId: "ipasen:msg:1", chatJid: "ipasen:1", fileName: "notes.docx" },
    async () => assert.fail("docx must not be downloaded"),
  );
  assert.equal(readyDocx, false);
  assert.equal(getMediaItem("ipasen:msg:1#att:1"), undefined);

  const readyBig = await ingestAttachment(
    { mediaId: "ipasen:msg:1#att:2", parentMessageId: "ipasen:msg:1", chatJid: "ipasen:1", fileName: "huge.jpg" },
    async (maxBytes) => {
      throw new AttachmentTooLargeError(maxBytes + 1, maxBytes);
    },
    { maxBytes: 100 },
  );
  assert.equal(readyBig, false);
  assert.equal(getMediaItem("ipasen:msg:1#att:2")?.status, "skipped_too_large");
});

test("ingestAttachment retries failed downloads up to the limit, then stops", async () => {
  const input = {
    mediaId: "ipasen:msg:retry-ok#att:0",
    parentMessageId: "ipasen:msg:retry-ok",
    chatJid: "ipasen:1",
    fileName: "flyer.jpg",
  };

  let calls = 0;
  const flakyDownload = async () => {
    calls += 1;
    if (calls === 1) throw new Error("temporary 503");
    return { data: Buffer.from("jpg-data"), mimeType: "image/jpeg" };
  };

  assert.equal(await ingestAttachment(input, flakyDownload), false);
  assert.equal(getMediaItem(input.mediaId)?.status, "unavailable");
  assert.equal(getMediaItem(input.mediaId)?.attempts, 1);

  assert.equal(await ingestAttachment(input, flakyDownload), true);
  assert.equal(calls, 2);
  const succeeded = getMediaItem(input.mediaId);
  assert.equal(succeeded?.status, "pending");
  assert.equal(succeeded?.attempts, 0);
  assert.ok(succeeded?.filePath && fs.existsSync(succeeded.filePath));

  // Once downloaded, subsequent calls do not re-download
  assert.equal(await ingestAttachment(input, flakyDownload), false);
  assert.equal(calls, 2);

  // Exhaust retry limit (3 attempts total)
  const limitedInput = {
    mediaId: "ipasen:msg:retry-limit#att:0",
    parentMessageId: "ipasen:msg:retry-limit",
    chatJid: "ipasen:1",
    fileName: "broken.pdf",
  };
  let failCalls = 0;
  const alwaysFail = async () => {
    failCalls += 1;
    throw new Error("500 server error");
  };

  assert.equal(await ingestAttachment(limitedInput, alwaysFail), false);
  assert.equal(await ingestAttachment(limitedInput, alwaysFail), false);
  assert.equal(await ingestAttachment(limitedInput, alwaysFail), false);
  assert.equal(failCalls, 3);
  assert.equal(getMediaItem(limitedInput.mediaId)?.attempts, 3);
  assert.equal(getMediaItem(limitedInput.mediaId)?.status, "unavailable");

  // 4th attempt is skipped once the limit is reached
  assert.equal(await ingestAttachment(limitedInput, alwaysFail), false);
  assert.equal(failCalls, 3);
});

test("ingestAttachment skips a fresh downloading row and retries a stuck downloading row", async () => {
  const freshInput = {
    mediaId: "ipasen:msg:fresh-dl#att:0",
    parentMessageId: "ipasen:msg:fresh-dl",
    chatJid: "ipasen:1",
    fileName: "in-flight.jpg",
  };
  let release!: (val: { data: Buffer; mimeType: string }) => void;
  let calls = 0;
  const slowDownload = () => {
    calls += 1;
    return new Promise<{ data: Buffer; mimeType: string }>((resolve) => {
      release = resolve;
    });
  };

  const firstRun = ingestAttachment(freshInput, slowDownload);
  await new Promise((r) => setImmediate(r));
  assert.equal(getMediaItem(freshInput.mediaId)?.status, "downloading");

  // Concurrent call while downloading row is fresh must NOT double the download
  const secondRun = await ingestAttachment(freshInput, async () => {
    calls += 1;
    return { data: Buffer.from("duplicate"), mimeType: "image/jpeg" };
  });
  assert.equal(secondRun, false);
  assert.equal(calls, 1);

  release({ data: Buffer.from("real-jpg"), mimeType: "image/jpeg" });
  assert.equal(await firstRun, true);
  assert.equal(getMediaItem(freshInput.mediaId)?.status, "pending");

  // A stuck downloading row older than STUCK_DOWNLOAD_MS is retried
  const stuckInput = {
    mediaId: "ipasen:msg:stuck-dl#att:0",
    parentMessageId: "ipasen:msg:stuck-dl",
    chatJid: "ipasen:1",
    fileName: "crashed.pdf",
  };
  upsertMediaItem({
    messageId: stuckInput.mediaId,
    parentMessageId: stuckInput.parentMessageId,
    chatJid: stuckInput.chatJid,
    kind: "document",
    status: "downloading",
    mimeType: "",
    fileName: stuckInput.fileName,
    attempts: 1,
  });

  // Still fresh right now -> not retried
  let stuckCalls = 0;
  assert.equal(
    await ingestAttachment(stuckInput, async () => {
      stuckCalls += 1;
      return { data: Buffer.from("%PDF-1.4"), mimeType: "application/pdf" };
    }),
    false,
  );
  assert.equal(stuckCalls, 0);

  // Older than STUCK_DOWNLOAD_MS -> retried and succeeds
  const afterStuckWindow = new Date(Date.now() + STUCK_DOWNLOAD_MS + 1_000);
  assert.equal(
    await ingestAttachment(
      stuckInput,
      async () => {
        stuckCalls += 1;
        return { data: Buffer.from("%PDF-1.4"), mimeType: "application/pdf" };
      },
      { now: afterStuckWindow },
    ),
    true,
  );
  assert.equal(stuckCalls, 1);
  assert.equal(getMediaItem(stuckInput.mediaId)?.status, "pending");
});
