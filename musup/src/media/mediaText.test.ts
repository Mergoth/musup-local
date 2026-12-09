import { test } from "node:test";
import assert from "node:assert/strict";
import { mediaMessageText } from "./mediaText.js";

test("done voice note becomes a labelled transcript", () => {
  assert.equal(
    mediaMessageText({ kind: "voice", status: "done", resultText: "Hola, mañana no hay clase", error: null }),
    "[voice note] Hola, mañana no hay clase",
  );
});

test("done picture keeps its caption", () => {
  assert.equal(
    mediaMessageText(
      { kind: "picture", status: "done", resultText: "Flyer: Fotos de Navidad", error: null },
      "mirad esto",
    ),
    "[picture] Flyer: Fotos de Navidad\nCaption: mirad esto",
  );
});

test("failed picture still carries its caption", () => {
  assert.equal(
    mediaMessageText({ kind: "picture", status: "failed", resultText: null, error: "boom" }, "pagar antes del jueves"),
    "[picture, not described]\nCaption: pagar antes del jueves",
  );
});

test("placeholders for every non-done status", () => {
  const cases: Array<[Parameters<typeof mediaMessageText>[0], string]> = [
    [{ kind: "picture", status: "skipped_view_once", resultText: null, error: null }, "[view-once picture]"],
    [{ kind: "voice", status: "skipped_view_once", resultText: null, error: null }, "[view-once voice note]"],
    [{ kind: "picture", status: "skipped_too_large", resultText: null, error: null }, "[picture too large, skipped]"],
    [{ kind: "voice", status: "skipped_too_large", resultText: null, error: null }, "[voice note too long, skipped]"],
    [{ kind: "picture", status: "unavailable", resultText: null, error: null }, "[picture, unavailable]"],
    [{ kind: "voice", status: "unavailable", resultText: null, error: null }, "[voice note, unavailable]"],
    [{ kind: "voice", status: "not_configured", resultText: null, error: null }, "[voice note, not transcribed]"],
    [{ kind: "voice", status: "pending", resultText: null, error: null }, "[voice note, not transcribed]"],
    [{ kind: "picture", status: "done", resultText: "  ", error: null }, "[picture, not described]"],
  ];
  for (const [item, expected] of cases) assert.equal(mediaMessageText(item), expected);
});

test("applyMediaText fills media messages and marks sendable pictures", async () => {
  const fs = await import("fs");
  const os = await import("os");
  const path = await import("path");
  const { applyMediaText } = await import("./mediaText.js");
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "musup-media-")), "p.jpg");
  fs.writeFileSync(file, "img");
  const base = { chatJid: "a@g.us", chatLabel: "2B", fromMe: false, timestamp: 1, messageDateUtc: "" };
  const item = (messageId: string, kind: "picture" | "voice", status: "done" | "failed", filePath: string | null) => ({
    messageId, chatJid: "a@g.us", kind, status, mimeType: "", filePath,
    resultText: status === "done" ? "Flyer" : null, error: null, attempts: 1, createdAt: "", updatedAt: "",
  });
  const out = applyMediaText(
    [
      { ...base, messageId: "ok", messageType: "imageMessage", text: "" },
      { ...base, messageId: "bad", messageType: "imageMessage", text: "ver" },
      { ...base, messageId: "none", messageType: "audioMessage", text: "" },
      { ...base, messageId: "txt", messageType: "conversation", text: "hola" },
    ],
    new Map([
      ["ok", item("ok", "picture", "done", file)],
      ["bad", item("bad", "picture", "failed", null)],
    ]),
  );
  assert.equal(out[0]?.text, "[picture] Flyer");
  assert.equal(out[0]?.sendablePicture, true);
  assert.equal(out[0]?.pictureFilePath, file);
  assert.equal(out[1]?.text, "[picture, not described]\nCaption: ver");
  assert.equal(out[1]?.sendablePicture, false);
  assert.equal(out[2]?.text, "[voice note, not transcribed]");
  assert.equal(out[3]?.text, "hola");
});

test("applyMediaText appends image descriptions and PDF excerpts, keeps attachment names, and keeps downloaded vision-off images sendable", async () => {
  const fs = await import("fs");
  const os = await import("os");
  const path = await import("path");
  const { applyMediaText } = await import("./mediaText.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "musup-att-media-"));
  const imgFile = path.join(dir, "flyer.jpg");
  const pdfFile = path.join(dir, "circular.pdf");
  fs.writeFileSync(imgFile, "jpg");
  fs.writeFileSync(pdfFile, "pdf");

  const base = {
    source: "ipasen" as const,
    kind: "message" as const,
    chatJid: "ipasen:enrollment:1001",
    chatLabel: "Ana · CEIP Test (iPasen)",
    fromMe: false,
    timestamp: 1,
    messageDateUtc: "",
    messageType: "message",
  };

  const out = applyMediaText(
    [
      {
        ...base,
        messageId: "ipasen:msg:1",
        text: "Os enviamos los documentos.\n📎 flyer.jpg, circular.pdf, notes.docx",
      },
      {
        ...base,
        messageId: "ipasen:msg:2",
        text: "Solo imagen sin vision.\n📎 photo.jpg",
      },
    ],
    new Map([
      [
        "ipasen:msg:1",
        [
          {
            messageId: "ipasen:msg:1#att:0",
            parentMessageId: "ipasen:msg:1",
            chatJid: base.chatJid,
            kind: "picture",
            status: "done",
            mimeType: "image/jpeg",
            fileName: "flyer.jpg",
            filePath: imgFile,
            resultText: "Festival poster: Friday 18:00",
            error: null,
            attempts: 0,
            createdAt: "",
            updatedAt: "",
          },
          {
            messageId: "ipasen:msg:1#att:1",
            parentMessageId: "ipasen:msg:1",
            chatJid: base.chatJid,
            kind: "document",
            status: "done",
            mimeType: "application/pdf",
            fileName: "circular.pdf",
            filePath: pdfFile,
            resultText: "Return signed slip by Thursday.",
            error: null,
            attempts: 0,
            createdAt: "",
            updatedAt: "",
          },
          {
            messageId: "ipasen:msg:1#att:2",
            parentMessageId: "ipasen:msg:1",
            chatJid: base.chatJid,
            kind: "document",
            status: "done",
            mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            fileName: "notes.docx",
            filePath: null,
            resultText: null,
            error: null,
            attempts: 0,
            createdAt: "",
            updatedAt: "",
          },
        ],
      ],
      [
        "ipasen:msg:2",
        [
          {
            messageId: "ipasen:msg:2#att:0",
            parentMessageId: "ipasen:msg:2",
            chatJid: base.chatJid,
            kind: "picture",
            status: "not_configured",
            mimeType: "image/jpeg",
            fileName: "photo.jpg",
            filePath: imgFile,
            resultText: null,
            error: null,
            attempts: 0,
            createdAt: "",
            updatedAt: "",
          },
        ],
      ],
    ]),
  );

  assert.equal(
    out[0]?.text,
    [
      "Os enviamos los documentos.",
      "📎 flyer.jpg, circular.pdf, notes.docx",
      "[picture: flyer.jpg] Festival poster: Friday 18:00",
      "[pdf: circular.pdf] Return signed slip by Thursday.",
    ].join("\n"),
  );
  assert.deepEqual(out[0]?.sendableAttachments, [
    {
      mediaId: "ipasen:msg:1#att:0",
      kind: "picture",
      filePath: imgFile,
      fileName: "flyer.jpg",
      mimeType: "image/jpeg",
    },
    {
      mediaId: "ipasen:msg:1#att:1",
      kind: "document",
      filePath: pdfFile,
      fileName: "circular.pdf",
      mimeType: "application/pdf",
    },
  ]);

  // Vision disabled -> original text keeps name only (no description), image stays sendable
  assert.equal(out[1]?.text, "Solo imagen sin vision.\n📎 photo.jpg");
  assert.deepEqual(out[1]?.sendableAttachments, [
    {
      mediaId: "ipasen:msg:2#att:0",
      kind: "picture",
      filePath: imgFile,
      fileName: "photo.jpg",
      mimeType: "image/jpeg",
    },
  ]);
});

test("downloaded image and PDF attachments stay sendable when vision is off, vision errors, or PDF has no text", async () => {
  const fs = await import("fs");
  const os = await import("os");
  const path = await import("path");
  const { applyMediaText } = await import("./mediaText.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "musup-att-forward-"));
  const imgOff = path.join(dir, "off.jpg");
  const imgErr = path.join(dir, "err.png");
  const pdfEmpty = path.join(dir, "empty.pdf");
  const pdfScanNoVision = path.join(dir, "scan.pdf");
  const pdfErr = path.join(dir, "corrupt.pdf");
  for (const file of [imgOff, imgErr, pdfEmpty, pdfScanNoVision, pdfErr]) {
    fs.writeFileSync(file, "bytes");
  }

  const base = {
    source: "ipasen" as const,
    kind: "message" as const,
    chatJid: "ipasen:enrollment:1001",
    chatLabel: "Ana · CEIP Test (iPasen)",
    fromMe: false,
    timestamp: 1,
    messageDateUtc: "",
    messageType: "message",
  };

  const out = applyMediaText(
    [
      { ...base, messageId: "ipasen:msg:20", text: "Vision off\n📎 off.jpg" },
      { ...base, messageId: "ipasen:msg:21", text: "Vision error\n📎 err.png" },
      { ...base, messageId: "ipasen:msg:22", text: "PDFs\n📎 empty.pdf, scan.pdf, corrupt.pdf" },
      { ...base, messageId: "ipasen:msg:23", text: "Not downloaded\n📎 missing.jpg, loading.pdf" },
    ],
    new Map([
      [
        "ipasen:msg:20",
        [
          {
            messageId: "ipasen:msg:20#att:0",
            parentMessageId: "ipasen:msg:20",
            chatJid: base.chatJid,
            kind: "picture",
            status: "not_configured",
            mimeType: "image/jpeg",
            fileName: "off.jpg",
            filePath: imgOff,
            resultText: null,
            error: null,
            attempts: 0,
            createdAt: "",
            updatedAt: "",
          },
        ],
      ],
      [
        "ipasen:msg:21",
        [
          {
            messageId: "ipasen:msg:21#att:0",
            parentMessageId: "ipasen:msg:21",
            chatJid: base.chatJid,
            kind: "picture",
            status: "failed",
            mimeType: "image/png",
            fileName: "err.png",
            filePath: imgErr,
            resultText: null,
            error: "vision 500",
            attempts: 2,
            createdAt: "",
            updatedAt: "",
          },
        ],
      ],
      [
        "ipasen:msg:22",
        [
          {
            messageId: "ipasen:msg:22#att:0",
            parentMessageId: "ipasen:msg:22",
            chatJid: base.chatJid,
            kind: "document",
            status: "done",
            mimeType: "application/pdf",
            fileName: "empty.pdf",
            filePath: pdfEmpty,
            resultText: null,
            error: null,
            attempts: 0,
            createdAt: "",
            updatedAt: "",
          },
          {
            messageId: "ipasen:msg:22#att:1",
            parentMessageId: "ipasen:msg:22",
            chatJid: base.chatJid,
            kind: "document",
            status: "not_configured",
            mimeType: "application/pdf",
            fileName: "scan.pdf",
            filePath: pdfScanNoVision,
            resultText: null,
            error: null,
            attempts: 0,
            createdAt: "",
            updatedAt: "",
          },
          {
            messageId: "ipasen:msg:22#att:2",
            parentMessageId: "ipasen:msg:22",
            chatJid: base.chatJid,
            kind: "document",
            status: "failed",
            mimeType: "application/pdf",
            fileName: "corrupt.pdf",
            filePath: pdfErr,
            resultText: null,
            error: "pdf parse failed",
            attempts: 1,
            createdAt: "",
            updatedAt: "",
          },
        ],
      ],
      [
        "ipasen:msg:23",
        [
          {
            messageId: "ipasen:msg:23#att:0",
            parentMessageId: "ipasen:msg:23",
            chatJid: base.chatJid,
            kind: "picture",
            status: "unavailable",
            mimeType: "image/jpeg",
            fileName: "missing.jpg",
            filePath: null,
            resultText: null,
            error: "timeout",
            attempts: 1,
            createdAt: "",
            updatedAt: "",
          },
          {
            messageId: "ipasen:msg:23#att:1",
            parentMessageId: "ipasen:msg:23",
            chatJid: base.chatJid,
            kind: "document",
            status: "downloading",
            mimeType: "application/pdf",
            fileName: "loading.pdf",
            filePath: pdfEmpty,
            resultText: null,
            error: null,
            attempts: 1,
            createdAt: "",
            updatedAt: "",
          },
        ],
      ],
    ]),
  );

  // Vision off -> name stays in text, no description added, image is sendable
  assert.equal(out[0]?.text, "Vision off\n📎 off.jpg");
  assert.deepEqual(out[0]?.sendableAttachments, [
    { mediaId: "ipasen:msg:20#att:0", kind: "picture", filePath: imgOff, fileName: "off.jpg", mimeType: "image/jpeg" },
  ]);

  // Vision error -> name stays in text, no description added, image is sendable
  assert.equal(out[1]?.text, "Vision error\n📎 err.png");
  assert.deepEqual(out[1]?.sendableAttachments, [
    { mediaId: "ipasen:msg:21#att:0", kind: "picture", filePath: imgErr, fileName: "err.png", mimeType: "image/png" },
  ]);

  // PDFs without text (done/empty, not_configured, failed) -> name stays in text, all sendable as documents
  assert.equal(out[2]?.text, "PDFs\n📎 empty.pdf, scan.pdf, corrupt.pdf");
  assert.deepEqual(out[2]?.sendableAttachments, [
    { mediaId: "ipasen:msg:22#att:0", kind: "document", filePath: pdfEmpty, fileName: "empty.pdf", mimeType: "application/pdf" },
    { mediaId: "ipasen:msg:22#att:1", kind: "document", filePath: pdfScanNoVision, fileName: "scan.pdf", mimeType: "application/pdf" },
    { mediaId: "ipasen:msg:22#att:2", kind: "document", filePath: pdfErr, fileName: "corrupt.pdf", mimeType: "application/pdf" },
  ]);

  // Unavailable or still downloading -> not sendable
  assert.equal(out[3]?.sendableAttachments, undefined);
});
