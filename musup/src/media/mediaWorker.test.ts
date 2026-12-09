import { before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "musup-test-"));
const { initDatabase, updateSettings } = await import("../db/database.js");
const store = await import("./mediaStore.js");
const { applyMediaText } = await import("./mediaText.js");
const { processMediaItem, ensureMediaProcessed } = await import("./mediaWorker.js");

before(async () => {
  await initDatabase();
  fs.mkdirSync(store.mediaDir(), { recursive: true });
});

function addItem(messageId: string, kind: "picture" | "voice"): string {
  const filePath = path.join(store.mediaDir(), `${messageId}.${kind === "picture" ? "jpg" : "ogg"}`);
  fs.writeFileSync(filePath, "data");
  store.upsertMediaItem({
    messageId,
    chatJid: "a@g.us",
    kind,
    status: "pending",
    mimeType: kind === "picture" ? "image/jpeg" : "audio/ogg",
    filePath,
  });
  return filePath;
}

const unused = {
  describeImage: async () => assert.fail("describeImage must not be called"),
  transcribeAudio: async () => assert.fail("transcribeAudio must not be called"),
  transcodeToMp3: async () => assert.fail("transcodeToMp3 must not be called"),
};

test("vision not configured leaves the picture not_configured", async () => {
  addItem("nc1", "picture");
  await processMediaItem("nc1", unused);
  assert.equal(store.getMediaItem("nc1")?.status, "not_configured");
});

test("picture is described and its file kept", async () => {
  updateSettings({ visionApiUrl: "http://v", visionModel: "m", visionApiKey: "k" });
  const filePath = addItem("pic1", "picture");
  await processMediaItem("pic1", { ...unused, describeImage: async () => "Flyer" });
  const item = store.getMediaItem("pic1");
  assert.equal(item?.status, "done");
  assert.equal(item?.resultText, "Flyer");
  assert.ok(fs.existsSync(filePath));
});

test("voice note is transcribed and its file deleted", async () => {
  updateSettings({ transcriptionApiUrl: "http://t", transcriptionModel: "m", transcriptionApiKey: "k" });
  const filePath = addItem("voice1", "voice");
  await processMediaItem("voice1", {
    ...unused,
    transcodeToMp3: async () => Buffer.from("mp3"),
    transcribeAudio: async () => "Hola",
  });
  assert.equal(store.getMediaItem("voice1")?.status, "done");
  assert.equal(store.getMediaItem("voice1")?.resultText, "Hola");
  assert.equal(fs.existsSync(filePath), false);
});

test("failures are retried once at digest time, then left alone", async () => {
  addItem("fail1", "picture");
  let calls = 0;
  const failing = {
    ...unused,
    describeImage: async (): Promise<string> => {
      calls += 1;
      throw new Error("model down");
    },
  };
  await processMediaItem("fail1", failing);
  assert.equal(store.getMediaItem("fail1")?.status, "failed");
  assert.equal(store.getMediaItem("fail1")?.attempts, 1);

  await ensureMediaProcessed(["fail1"], 1000, failing);
  assert.equal(store.getMediaItem("fail1")?.attempts, 2);

  await ensureMediaProcessed(["fail1"], 1000, failing);
  assert.equal(calls, 2);
});

test("a hung model call times out without blocking the digest", async () => {
  addItem("hang1", "picture");
  const hung = { ...unused, describeImage: () => new Promise<string>(() => {}) };
  await ensureMediaProcessed(["hang1"], 50, hung);
  assert.equal(store.getMediaItem("hang1")?.status, "failed");
});

test("missing file marks the media unavailable", async () => {
  const filePath = addItem("gone1", "picture");
  fs.rmSync(filePath);
  await processMediaItem("gone1", unused);
  assert.equal(store.getMediaItem("gone1")?.status, "unavailable");
});

test("a picture still downloading is left alone at digest time", async () => {
  store.upsertMediaItem({ messageId: "dl1", chatJid: "a@g.us", kind: "picture", status: "downloading", mimeType: "image/jpeg" });
  await ensureMediaProcessed(["dl1"], 1000, unused);
  assert.equal(store.getMediaItem("dl1")?.status, "downloading");
});

test("digest-time catch-up stops at its overall budget", async () => {
  for (const id of ["b1", "b2", "b3"]) addItem(id, "picture");
  let calls = 0;
  const hung = { ...unused, describeImage: () => { calls += 1; return new Promise<string>(() => {}); } };
  await ensureMediaProcessed(["b1", "b2", "b3"], 50, hung, 80);
  assert.ok(calls <= 2, `expected at most 2 attempts, got ${calls}`);
  assert.equal(store.getMediaItem("b3")?.status, "pending");
});

test("leftover downloads from a crash become unavailable on start", async () => {
  const { startMediaWorker } = await import("./mediaWorker.js");
  store.upsertMediaItem({ messageId: "crash1", chatJid: "a@g.us", kind: "voice", status: "downloading", mimeType: "audio/ogg" });
  startMediaWorker();
  assert.equal(store.getMediaItem("crash1")?.status, "unavailable");
});

function makeTextPdf(text: string): Buffer {
  const stream = `BT /F1 16 Tf 20 80 Td (${text}) Tj ET`;
  const objs = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];
  let out = "%PDF-1.4\n";
  const offsets = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(out));
    out += obj;
  }
  const xrefPos = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, "binary");
}

function makeScannedImagePdf(w = 40, h = 40): Buffer {
  const rgb = Buffer.alloc(w * h * 3, 180);
  const content = `q ${w} 0 0 ${h} 0 0 cm /Im1 Do Q`;
  const parts: Buffer[] = [];
  const offsets = [0];
  let len = 0;
  const push = (buf: Buffer) => {
    parts.push(buf);
    len += buf.length;
  };
  push(Buffer.from("%PDF-1.4\n", "binary"));
  const addObj = (id: number, header: string, stream?: Buffer) => {
    offsets.push(len);
    push(Buffer.from(`${id} 0 obj\n${header}\n`, "binary"));
    if (stream) {
      push(Buffer.from("stream\n", "binary"));
      push(stream);
      push(Buffer.from("\nendstream\n", "binary"));
    }
    push(Buffer.from("endobj\n", "binary"));
  };
  addObj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  addObj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  addObj(
    3,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Contents 4 0 R /Resources << /XObject << /Im1 5 0 R >> >> >>`,
  );
  addObj(4, `<< /Length ${Buffer.byteLength(content)} >>`, Buffer.from(content, "binary"));
  addObj(
    5,
    `<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${rgb.length} >>`,
    rgb,
  );
  const xrefPos = len;
  let trailer = `xref\n0 6\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    trailer += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  trailer += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  push(Buffer.from(trailer, "binary"));
  return Buffer.concat(parts);
}

function makeEmptyPdf(): Buffer {
  const objs = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>\nendobj\n",
  ];
  let out = "%PDF-1.4\n";
  const offsets = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(out));
    out += obj;
  }
  const xrefPos = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, "binary");
}

test("image attachment goes through describeImage and keeps its file", async () => {
  updateSettings({ visionApiUrl: "http://v", visionModel: "m", visionApiKey: "k" });
  const filePath = path.join(store.mediaDir(), "att_img.png");
  fs.writeFileSync(filePath, "png-bytes");
  store.upsertMediaItem({
    messageId: "ipasen:msg:10#att:0",
    parentMessageId: "ipasen:msg:10",
    chatJid: "ipasen:enrollment:1001",
    kind: "picture",
    status: "pending",
    mimeType: "image/png",
    fileName: "flyer.png",
    filePath,
  });

  let receivedMime = "";
  await processMediaItem("ipasen:msg:10#att:0", {
    ...unused,
    describeImage: async (_buf, mime) => {
      receivedMime = mime;
      return "School festival on Friday at 18:00";
    },
  });

  const item = store.getMediaItem("ipasen:msg:10#att:0");
  assert.equal(receivedMime, "image/png");
  assert.equal(item?.status, "done");
  assert.equal(item?.resultText, "School festival on Friday at 18:00");
  assert.equal(fs.existsSync(filePath), true);
});

test("PDF with text layer extracts excerpt without calling describeImage, even with vision off", async () => {
  updateSettings({ visionApiUrl: "", visionModel: "", visionApiKey: "" });
  const filePath = path.join(store.mediaDir(), "att_text.pdf");
  fs.writeFileSync(filePath, makeTextPdf("Excursion al museo el jueves - precio 12 EUR"));
  store.upsertMediaItem({
    messageId: "ipasen:msg:11#att:0",
    parentMessageId: "ipasen:msg:11",
    chatJid: "ipasen:enrollment:1001",
    kind: "document",
    status: "pending",
    mimeType: "application/pdf",
    fileName: "circular.pdf",
    filePath,
  });

  await processMediaItem("ipasen:msg:11#att:0", unused);

  const item = store.getMediaItem("ipasen:msg:11#att:0");
  assert.equal(item?.status, "done");
  assert.equal(item?.resultText, "Excursion al museo el jueves - precio 12 EUR");
  assert.equal(fs.existsSync(filePath), true);
});

test("scanned PDF without text layer sends page 1 PNG to vision when configured, or stays not_configured when off", async () => {
  const filePath = path.join(store.mediaDir(), "att_scan.pdf");
  fs.writeFileSync(filePath, makeScannedImagePdf());
  store.upsertMediaItem({
    messageId: "ipasen:msg:12#att:0",
    parentMessageId: "ipasen:msg:12",
    chatJid: "ipasen:enrollment:1001",
    kind: "document",
    status: "pending",
    mimeType: "application/pdf",
    fileName: "scan.pdf",
    filePath,
  });

  // With vision off -> not_configured, nothing breaks
  updateSettings({ visionApiUrl: "", visionModel: "", visionApiKey: "" });
  await processMediaItem("ipasen:msg:12#att:0", unused);
  assert.equal(store.getMediaItem("ipasen:msg:12#att:0")?.status, "not_configured");
  assert.equal(fs.existsSync(filePath), true);

  // With vision enabled -> renders page 1 PNG and sends it to describeImage
  updateSettings({ visionApiUrl: "http://v", visionModel: "m", visionApiKey: "k" });
  let sentPngHeader = "";
  let sentMime = "";
  await processMediaItem("ipasen:msg:12#att:0", {
    ...unused,
    describeImage: async (buf, mime) => {
      sentPngHeader = buf.subarray(0, 8).toString("hex");
      sentMime = mime;
      return "Scanned permission slip";
    },
  });

  const item = store.getMediaItem("ipasen:msg:12#att:0");
  assert.equal(sentMime, "image/png");
  assert.equal(sentPngHeader, "89504e470d0a1a0a");
  assert.equal(item?.status, "done");
  assert.equal(item?.resultText, "Scanned permission slip");
  assert.equal(fs.existsSync(filePath), true);
});

test("PDF with neither text layer nor embedded image keeps name only, and docx is name only", async () => {
  updateSettings({ visionApiUrl: "http://v", visionModel: "m", visionApiKey: "k" });

  const emptyPdfPath = path.join(store.mediaDir(), "att_empty.pdf");
  fs.writeFileSync(emptyPdfPath, makeEmptyPdf());
  store.upsertMediaItem({
    messageId: "ipasen:msg:13#att:0",
    parentMessageId: "ipasen:msg:13",
    chatJid: "ipasen:enrollment:1001",
    kind: "document",
    status: "pending",
    mimeType: "application/pdf",
    fileName: "drawing.pdf",
    filePath: emptyPdfPath,
  });
  await processMediaItem("ipasen:msg:13#att:0", unused);
  const emptyItem = store.getMediaItem("ipasen:msg:13#att:0");
  assert.equal(emptyItem?.status, "done");
  assert.equal(emptyItem?.resultText, null);

  const docxPath = path.join(store.mediaDir(), "att_doc.docx");
  fs.writeFileSync(docxPath, "docx-bytes");
  store.upsertMediaItem({
    messageId: "ipasen:msg:14#att:0",
    parentMessageId: "ipasen:msg:14",
    chatJid: "ipasen:enrollment:1001",
    kind: "document",
    status: "pending",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    fileName: "notes.docx",
    filePath: docxPath,
  });
  await processMediaItem("ipasen:msg:14#att:0", unused);
  const docxItem = store.getMediaItem("ipasen:msg:14#att:0");
  assert.equal(docxItem?.status, "done");
  assert.equal(docxItem?.resultText, null);
  assert.equal(fs.existsSync(docxPath), false);
});

test("mediaWorker keeps downloaded image and textless PDF attachments sendable across vision off, vision error, and PDF extraction error", async () => {
  const msg = {
    source: "ipasen" as const,
    kind: "message" as const,
    messageId: "ipasen:msg:30",
    chatJid: "ipasen:enrollment:1001",
    chatLabel: "Ana · CEIP Test (iPasen)",
    fromMe: false,
    timestamp: 1,
    messageDateUtc: "",
    messageType: "message",
    text: "Adjuntos\n📎 img_off.jpg, img_err.jpg, empty.pdf, bad.pdf",
  };

  const mkAtt = (id: string, kind: "picture" | "document", mimeType: string, fileName: string, content: Buffer | string) => {
    const filePath = path.join(store.mediaDir(), fileName);
    fs.writeFileSync(filePath, content);
    store.upsertMediaItem({
      messageId: id,
      parentMessageId: msg.messageId,
      chatJid: msg.chatJid,
      kind,
      status: "pending",
      mimeType,
      fileName,
      filePath,
    });
  };

  mkAtt("ipasen:msg:30#att:0", "picture", "image/jpeg", "img_off.jpg", "jpg");
  mkAtt("ipasen:msg:30#att:1", "picture", "image/jpeg", "img_err.jpg", "jpg");
  mkAtt("ipasen:msg:30#att:2", "document", "application/pdf", "empty.pdf", makeEmptyPdf());
  mkAtt("ipasen:msg:30#att:3", "document", "application/pdf", "bad.pdf", "not-a-pdf");

  // 1) Vision off -> img_off becomes not_configured, still sendable
  updateSettings({ visionApiUrl: "", visionModel: "", visionApiKey: "" });
  await processMediaItem("ipasen:msg:30#att:0", unused);

  // 2) Vision error -> img_err becomes failed, still sendable
  updateSettings({ visionApiUrl: "http://v", visionModel: "m", visionApiKey: "k" });
  await processMediaItem("ipasen:msg:30#att:1", {
    ...unused,
    describeImage: async () => {
      throw new Error("vision unavailable");
    },
  });

  // 3) PDF with no text and no embedded image -> done with null resultText, still sendable as document
  await processMediaItem("ipasen:msg:30#att:2", unused);

  // 4) PDF where extraction fails -> failed, still sendable as document
  await processMediaItem("ipasen:msg:30#att:3", {
    ...unused,
    extractPdfText: async () => {
      throw new Error("corrupt pdf");
    },
  });

  const media = store.getMediaItemsByParent(msg.messageId);
  const [enriched] = applyMediaText([msg], new Map([[msg.messageId, media]]));
  assert.equal(enriched?.text, msg.text);
  assert.deepEqual(
    enriched?.sendableAttachments?.map((a) => ({ id: a.mediaId, kind: a.kind })),
    [
      { id: "ipasen:msg:30#att:0", kind: "picture" },
      { id: "ipasen:msg:30#att:1", kind: "picture" },
      { id: "ipasen:msg:30#att:2", kind: "document" },
      { id: "ipasen:msg:30#att:3", kind: "document" },
    ],
  );
});
