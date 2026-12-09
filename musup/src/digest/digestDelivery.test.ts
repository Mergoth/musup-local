import { before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import type { DeliveryTarget } from "./digestDelivery.js";
import type { StructuredSummary } from "./structuredSummary.js";
import type { WhatsappMessage } from "./types.js";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "musup-test-"));
const { initDatabase, listEvents, updateSettings } = await import("../db/database.js");
const { deliverDigest } = await import("./digestDelivery.js");
const { sendTelegramDocument } = await import("./telegramClient.js");

before(async () => {
  await initDatabase();
});

function recorder(name: string, failText?: (text: string) => boolean, failPhoto = false) {
  const log: string[] = [];
  const target: DeliveryTarget = {
    name,
    sendText: async (text) => {
      if (failText?.(text)) throw new Error("text failed");
      log.push(`text:${text.split("\n")[0]}`);
    },
    sendPhoto: async (_photo, caption) => {
      if (failPhoto) throw new Error("photo failed");
      log.push(`photo:${caption}`);
    },
  };
  return { target, log };
}

const message = (messageId: string, chatJid: string, chatLabel: string, sendable = false): WhatsappMessage => ({
  messageId,
  chatJid,
  chatLabel,
  fromMe: false,
  timestamp: 1,
  messageDateUtc: "",
  messageType: sendable ? "imageMessage" : "conversation",
  text: "x",
  sendablePicture: sendable,
  pictureFilePath: sendable ? `/m/${messageId}.jpg` : undefined,
});

const summary: StructuredSummary = {
  askedText: "asks",
  emptySummaryText: "Nothing new",
  chats: [
    {
      chatJid: "a@g.us",
      chatName: "2B",
      actionItems: [
        { requestedBy: "Ana", appliesTo: ["family"], audience: "", action: "pay for the trip" },
      ],
      notes: [],
      pictures: [{ messageId: "p1", caption: "Flyer" }],
    },
    {
      chatJid: "b@g.us",
      chatName: "Family",
      actionItems: [],
      notes: [{ type: "info", text: "dinner moved to 8pm" }],
      pictures: [],
    },
  ],
};
const messages = [message("p1", "a@g.us", "2B", true), message("t1", "b@g.us", "Family")];
const readFile = () => Buffer.from("img");

test("each chat's text is followed by its pictures", async () => {
  const { target, log } = recorder("telegram");
  const result = await deliverDigest(summary, messages, [target], readFile);
  assert.deepEqual(log, ["text:<b>2B</b>", "photo:Flyer", "text:<b>Family</b>"]);
  assert.equal(result.deliveredChats, 2);
  assert.deepEqual(result.sentPictures, [{ messageId: "p1", caption: "Flyer" }]);
  assert.equal(result.failedChatJids.size, 0);
});

test("a failed chat does not stop the others and is reported for retry", async () => {
  const { target, log } = recorder("telegram", (text) => text.startsWith("<b>2B</b>"));
  const result = await deliverDigest(summary, messages, [target], readFile);
  assert.deepEqual(log, ["text:<b>Family</b>"]);
  assert.deepEqual([...result.failedChatJids], ["a@g.us"]);
  assert.equal(result.deliveredChats, 1);
});

test("a failed picture is skipped without failing the chat", async () => {
  const { target, log } = recorder("telegram", undefined, true);
  const result = await deliverDigest(summary, messages, [target], readFile);
  assert.deepEqual(log, ["text:<b>2B</b>", "text:<b>Family</b>"]);
  assert.equal(result.failedChatJids.size, 0);
  assert.deepEqual(result.sentPictures, []);
});

test("a chat without chatJid fails by its name", async () => {
  const noJid = { ...summary, chats: [{ ...summary.chats[0]!, chatJid: undefined }] };
  const { target } = recorder("telegram", () => true);
  const result = await deliverDigest(noJid, messages, [target], readFile);
  assert.deepEqual([...result.failedChatJids], ["a@g.us"]);
});

test("an empty summary posts nothing and records an event", async () => {
  const { target, log } = recorder("telegram");
  await deliverDigest({ ...summary, chats: [] }, messages, [target], readFile);
  assert.deepEqual(log, []);
  const event = listEvents(10).find((e) => e.type === "digest.nothing_for_reader");
  assert.ok(event);
  assert.equal(event.level, "info");
});

test("picture-only chat delivers its picture", async () => {
  const pictureOnlySummary: StructuredSummary = {
    askedText: "asks",
    emptySummaryText: "Nothing new",
    chats: [
      {
        chatJid: "a@g.us",
        chatName: "2B",
        actionItems: [],
        notes: [],
        pictures: [{ messageId: "p1", caption: "Flyer" }],
      },
    ],
  };
  const { target, log } = recorder("telegram");
  const result = await deliverDigest(pictureOnlySummary, messages, [target], readFile);
  assert.deepEqual(log, ["text:<b>2B</b>", "photo:Flyer"]);
  assert.equal(result.deliveredChats, 1);
  assert.equal(result.skippedChats, 0);
  assert.deepEqual(result.sentPictures, [{ messageId: "p1", caption: "Flyer" }]);
  assert.equal(result.failedChatJids.size, 0);
});

test("picture-only chat with an unknown messageId posts nothing and is not in failedChatJids", async () => {
  const unsendableSummary: StructuredSummary = {
    askedText: "asks",
    emptySummaryText: "Nothing new",
    chats: [
      {
        chatJid: "a@g.us",
        chatName: "2B",
        actionItems: [],
        notes: [],
        pictures: [{ messageId: "made-up", caption: "Flyer" }],
      },
    ],
  };
  const { target, log } = recorder("telegram");
  const result = await deliverDigest(unsendableSummary, messages, [target], readFile);
  assert.deepEqual(log, []);
  assert.equal(result.deliveredChats, 0);
  assert.equal(result.skippedChats, 1);
  assert.equal(result.failedChatJids.size, 0);
});

test("a summary whose only chat is skipped records digest.nothing_for_reader", async () => {
  const unsendableSummary: StructuredSummary = {
    askedText: "asks",
    emptySummaryText: "Nothing new",
    chats: [
      {
        chatJid: "a@g.us",
        chatName: "2B",
        actionItems: [],
        notes: [],
        pictures: [{ messageId: "made-up", caption: "Flyer" }],
      },
    ],
  };
  const { target } = recorder("telegram");
  await deliverDigest(unsendableSummary, messages, [target], readFile);
  const event = listEvents(1)[0];
  assert.equal(event?.type, "digest.nothing_for_reader");
  assert.equal(event?.level, "info");
});

test("a failed chat the model mislabelled blocks marking anything processed", async () => {
  const bogus = { ...summary, chats: [{ ...summary.chats[0]!, chatJid: "typo@g.us", chatName: "Clase 2B" }] };
  const { target } = recorder("telegram", () => true);
  const result = await deliverDigest(bogus, messages, [target], readFile);
  assert.equal(result.unresolvedFailure, true);
});

test("a failed chat with a valid jid is resolved normally", async () => {
  const { target } = recorder("telegram", (text) => text.startsWith("<b>2B</b>"));
  const result = await deliverDigest(summary, messages, [target], readFile);
  assert.equal(result.unresolvedFailure, false);
});

test("images are sent as photos and PDFs as documents", async () => {
  const log: string[] = [];
  const target: DeliveryTarget = {
    name: "telegram",
    sendText: async (text) => {
      log.push(`text:${text.split("\n")[0]}`);
    },
    sendPhoto: async (_photo, caption) => {
      log.push(`photo:${caption}`);
    },
    sendDocument: async (_doc, fileName, mimeType, caption) => {
      log.push(`doc:${fileName}:${mimeType}:${caption}`);
    },
  };

  const ipasenMsg: WhatsappMessage = {
    source: "ipasen",
    kind: "message",
    messageId: "ipasen:msg:10",
    chatJid: "ipasen:enrollment:1001",
    chatLabel: "Ana · CEIP Test (iPasen)",
    fromMe: false,
    timestamp: 1,
    messageDateUtc: "",
    messageType: "message",
    text: "Excursión\n📎 flyer.jpg, circular.pdf",
    sendableAttachments: [
      {
        mediaId: "ipasen:msg:10#att:0",
        kind: "picture",
        filePath: "/m/flyer.jpg",
        fileName: "flyer.jpg",
        mimeType: "image/jpeg",
      },
      {
        mediaId: "ipasen:msg:10#att:1",
        kind: "document",
        filePath: "/m/circular.pdf",
        fileName: "circular.pdf",
        mimeType: "application/pdf",
      },
    ],
  };

  const attSummary: StructuredSummary = {
    askedText: "asks",
    emptySummaryText: "Nothing new",
    chats: [
      {
        chatJid: "ipasen:enrollment:1001",
        chatName: "Ana · CEIP Test (iPasen)",
        actionItems: [
          { requestedBy: "School", appliesTo: ["Ana"], audience: "", action: "Sign excursion slip" },
        ],
        notes: [],
        pictures: [{ messageId: "ipasen:msg:10#att:0", caption: "Trip flyer" }],
        documents: [{ messageId: "ipasen:msg:10#att:1", caption: "Permission slip" }],
      },
    ],
  };

  const result = await deliverDigest(attSummary, [ipasenMsg], [target], readFile);
  assert.deepEqual(log, [
    "text:<b>Ana · CEIP Test (iPasen)</b>",
    "photo:Trip flyer",
    "doc:circular.pdf:application/pdf:Permission slip",
  ]);
  assert.equal(result.deliveredChats, 1);
  assert.equal(result.failedChatJids.size, 0);
  assert.deepEqual(result.sentPictures, [{ messageId: "ipasen:msg:10#att:0", caption: "Trip flyer" }]);
  assert.deepEqual(result.sentDocuments, [{ messageId: "ipasen:msg:10#att:1", caption: "Permission slip" }]);
});

test("a failed document send is logged without failing the digest, and targets without sendDocument fall back to name only", async () => {
  const log: string[] = [];
  const failingDocTarget: DeliveryTarget = {
    name: "telegram",
    sendText: async (text) => {
      log.push(`tg-text:${text.split("\n")[0]}`);
    },
    sendPhoto: async () => {},
    sendDocument: async () => {
      throw new Error("telegram doc rejected");
    },
  };
  const textOnlyDocTarget: DeliveryTarget = {
    name: "no-doc-target",
    sendText: async (text) => {
      log.push(`nodoc-text:${text.split("\n")[0]}`);
    },
    sendPhoto: async () => {},
  };

  const ipasenMsg: WhatsappMessage = {
    source: "ipasen",
    kind: "message",
    messageId: "ipasen:msg:11",
    chatJid: "ipasen:enrollment:1001",
    chatLabel: "Ana · CEIP Test (iPasen)",
    fromMe: false,
    timestamp: 1,
    messageDateUtc: "",
    messageType: "message",
    text: "Circular\n📎 circular.pdf",
    sendableAttachments: [
      {
        mediaId: "ipasen:msg:11#att:0",
        kind: "document",
        filePath: "/m/circular.pdf",
        fileName: "circular.pdf",
        mimeType: "application/pdf",
      },
    ],
  };

  const docSummary: StructuredSummary = {
    askedText: "asks",
    emptySummaryText: "Nothing new",
    chats: [
      {
        chatJid: "ipasen:enrollment:1001",
        chatName: "Ana · CEIP Test (iPasen)",
        actionItems: [],
        notes: [{ type: "info", text: "Circular attached (circular.pdf)" }],
        pictures: [],
        documents: [{ messageId: "ipasen:msg:11#att:0", caption: "Circular" }],
      },
    ],
  };

  const result = await deliverDigest(
    docSummary,
    [ipasenMsg],
    [failingDocTarget, textOnlyDocTarget],
    readFile,
  );
  assert.deepEqual(log, [
    "tg-text:<b>Ana · CEIP Test (iPasen)</b>",
    "nodoc-text:<b>Ana · CEIP Test (iPasen)</b>",
  ]);
  assert.equal(result.deliveredChats, 1);
  assert.equal(result.failedChatJids.size, 0);
  assert.deepEqual(result.sentDocuments, []);
  const event = listEvents(10).find((e) => e.type === "digest.document_delivery_failed");
  assert.ok(event);
  assert.equal(event.level, "warn");
});

test("sendTelegramDocument posts multipart document and HTML caption to Telegram sendDocument", async () => {
  updateSettings({ telegramBotToken: "bot-token-1", telegramChatIds: ["chat-42"] });
  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  let capturedForm: FormData | undefined;
  globalThis.fetch = (async (input, init) => {
    capturedUrl = String(input);
    capturedForm = init?.body as FormData;
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  try {
    await sendTelegramDocument(
      Buffer.from("%PDF-1.4"),
      "autorizacion.pdf",
      "application/pdf",
      "Firmar <antes> del viernes",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(capturedUrl, "https://api.telegram.org/botbot-token-1/sendDocument");
  assert.ok(capturedForm);
  assert.equal(capturedForm.get("chat_id"), "chat-42");
  assert.equal(capturedForm.get("caption"), "Firmar &lt;antes&gt; del viernes");
  assert.equal(capturedForm.get("parse_mode"), "HTML");
  const file = capturedForm.get("document") as File;
  assert.equal(file.name, "autorizacion.pdf");
  assert.equal(file.type, "application/pdf");
  assert.equal(await file.text(), "%PDF-1.4");
});
