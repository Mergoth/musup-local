import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import type { WhatsappMessage } from "./types.js";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "musup-test-"));
const { initDatabase, updateSettings } = await import("../db/database.js");
await initDatabase();
const { buildPrompt, buildStructuredInput, senderLabel } = await import("./promptBuilder.js");

const base = { chatJid: "a@g.us", chatLabel: "2B", fromMe: false, timestamp: 1, messageDateUtc: "" };

test("sendable pictures are marked, voice notes are not", () => {
  const messages: WhatsappMessage[] = [
    { ...base, messageId: "p1", messageType: "imageMessage", text: "[picture] Flyer", sendablePicture: true },
    { ...base, messageId: "v1", messageType: "audioMessage", text: "[voice note] Hola" },
  ];
  const input = JSON.parse(buildStructuredInput(messages, new Date(0), new Date(1000), "English"));
  const [picture, voice] = input.chats[0].messages;
  assert.deepEqual(picture.picture, { sendable: true });
  assert.equal(voice.picture, undefined);
  assert.equal(voice.text, "[voice note] Hola");
});

test("senders are named: message senderName, then saved contact, then number", () => {
  const contacts = new Map([["111@s.whatsapp.net", "Vlad"], ["222@s.whatsapp.net", "222"]]);
  const lookup = (jid: string) => contacts.get(jid);
  const from = (senderJid: string, senderName?: string): WhatsappMessage => ({
    ...base, messageId: senderJid, messageType: "conversation", text: "hi", senderJid, senderName,
  });

  assert.equal(senderLabel(from("111@s.whatsapp.net", "Arthur"), lookup), "Arthur");
  assert.equal(senderLabel(from("111@s.whatsapp.net"), lookup), "Vlad");
  assert.equal(senderLabel(from("222@s.whatsapp.net", "Arseniy's mum"), lookup), "Arseniy's mum");
  assert.equal(senderLabel(from("333@s.whatsapp.net"), lookup), "+333");
  assert.equal(senderLabel(from("444@lid"), lookup), "Unknown sender");
  assert.equal(senderLabel({ ...from("555@s.whatsapp.net", "Vlad"), fromMe: true }, lookup), "Me");
});

test("the prompt input carries sender names", () => {
  const messages: WhatsappMessage[] = [
    { ...base, messageId: "m1", messageType: "conversation", text: "Send page 31", senderJid: "1@s.whatsapp.net", senderName: "Arseniy" },
  ];
  const input = JSON.parse(buildStructuredInput(messages, new Date(0), new Date(1000), "English"));
  assert.equal(input.chats[0].messages[0].sender, "Arseniy");
});

test("buildPrompt contains configured ownerProfile and default when empty", () => {
  updateSettings({ ownerProfile: "Parent of 2B student" });
  const configuredPrompt = buildPrompt([], new Date(0), new Date(1000));
  assert.match(configuredPrompt, /Parent of 2B student/);

  updateSettings({ ownerProfile: "" });
  const defaultPrompt = buildPrompt([], new Date(0), new Date(1000));
  assert.match(defaultPrompt, /Not described\./);
});

test("sendable image and PDF attachments are exposed in structured input", () => {
  const messages: WhatsappMessage[] = [
    {
      ...base,
      source: "ipasen",
      kind: "message",
      messageId: "ipasen:msg:10",
      messageType: "message",
      text: "Excursión\n📎 flyer.jpg, form.pdf\n[picture: flyer.jpg] Poster\n[pdf: form.pdf] Bring 10 EUR",
      sendableAttachments: [
        { mediaId: "ipasen:msg:10#att:0", kind: "picture", filePath: "/m/flyer.jpg", fileName: "flyer.jpg" },
        { mediaId: "ipasen:msg:10#att:1", kind: "document", filePath: "/m/form.pdf", fileName: "form.pdf" },
      ],
    },
  ];
  const input = JSON.parse(buildStructuredInput(messages, new Date(0), new Date(1000), "English"));
  assert.deepEqual(input.chats[0].messages[0].attachments, [
    { id: "ipasen:msg:10#att:0", name: "flyer.jpg", kind: "picture", sendable: true },
    { id: "ipasen:msg:10#att:1", name: "form.pdf", kind: "document", sendable: true },
  ]);
});
