import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import type { WhatsappMessage } from "./types.js";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "musup-test-"));
const { initDatabase, updateSettings } = await import("../db/database.js");
await initDatabase();
const { buildCompactTranscript, buildDigestPrompt, buildPrompt, senderLabel } = await import(
  "./promptBuilder.js"
);

const base = {
  chatJid: "a@g.us",
  chatLabel: "2B",
  fromMe: false,
  timestamp: 1796815621,
  messageDateUtc: "2026-12-09T11:27:01.000Z",
};

test("compact transcript drops ids/jids, decodes HTML entities, and strips decorative picture text", () => {
  const messages: WhatsappMessage[] = [
    {
      ...base,
      messageId: "msg-secret-123",
      senderJid: "34600111222@s.whatsapp.net",
      senderName: "Profesora",
      messageType: "conversation",
      text: "&iexcl;Ma&ntilde;ana hay excursi&oacute;n! Coste: 10 &euro;.\n[picture: poster.png] Purple graphic\nKey facts: None",
    },
    {
      ...base,
      messageId: "dec-pic-1",
      senderName: "Parent",
      messageType: "imageMessage",
      text: "[picture] Sticker\nDates: None\nTimes: None\nPrices: None\nPlaces: None\nPeople: None",
    },
  ];
  const transcript = buildCompactTranscript(messages, "Europe/Madrid");
  assert.match(transcript, /^### 2B/m);
  assert.match(transcript, /¡Mañana hay excursión! Coste: 10 €\./);
  assert.doesNotMatch(transcript, /msg-secret-123/);
  assert.doesNotMatch(transcript, /34600111222@s\.whatsapp\.net/);
  assert.doesNotMatch(transcript, /a@g\.us/);
  assert.doesNotMatch(transcript, /Key facts: None/);
  assert.doesNotMatch(transcript, /Purple graphic/);
  assert.doesNotMatch(transcript, /Sticker/);
});

test("sendable pictures and attachments are tagged compactly while voice notes are not", () => {
  const messages: WhatsappMessage[] = [
    {
      ...base,
      messageId: "p1",
      senderName: "Ana",
      messageType: "imageMessage",
      text: "[picture] Flyer for trip on 18/12",
      sendablePicture: true,
    },
    {
      ...base,
      messageId: "v1",
      senderName: "Ana",
      messageType: "audioMessage",
      text: "[voice note] Hola",
    },
    {
      ...base,
      source: "ipasen",
      kind: "message",
      messageId: "ipasen:msg:10",
      senderName: "School",
      messageType: "message",
      text: "Excursión\n[pdf: form.pdf] Bring 10 EUR",
      sendableAttachments: [
        { mediaId: "ipasen:msg:10#att:0", kind: "picture", filePath: "/m/flyer.jpg", fileName: "flyer.jpg" },
        { mediaId: "ipasen:msg:10#att:1", kind: "document", filePath: "/m/form.pdf", fileName: "form.pdf" },
      ],
    },
  ];
  const transcript = buildCompactTranscript(messages, "Europe/Madrid");
  assert.match(transcript, /\[sendable picture id=p1\]/);
  assert.doesNotMatch(transcript, /id=v1/);
  assert.match(transcript, /\[voice note\] Hola/);
  assert.match(transcript, /\[sendable picture id=ipasen:msg:10#att:0 name=flyer\.jpg\]/);
  assert.match(transcript, /\[sendable document id=ipasen:msg:10#att:1 name=form\.pdf\]/);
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

test("buildPrompt includes configured familyProfile, today's date, and default when empty", () => {
  updateSettings({
    digestTimezone: "Europe/Madrid",
    familyProfile: {
      members: [
        {
          name: "Luka",
          role: "child",
          age: 9,
          school: "CEIP Los Guindos",
          className: "4B",
          activities: [
            {
              name: "Taekwondo",
              club: "Invictus",
              group: "youngest kids",
              days: "Tue, Thu 18:00-19:00",
            },
          ],
        },
      ],
      notes: "Not in AMPA.",
    },
  });
  const now = new Date("2026-12-09T18:00:00.000Z");
  const digestPrompt = buildDigestPrompt([], new Date(0), now);
  assert.match(digestPrompt.system, /2026-12-09 \(Wednesday\), Europe\/Madrid/);
  assert.match(digestPrompt.user, /Luka \(child, age 9\), class 4B at CEIP Los Guindos/);
  assert.match(digestPrompt.user, /Taekwondo at Invictus \(group: youngest kids; days: Tue, Thu 18:00-19:00\)/);
  assert.match(digestPrompt.user, /Household notes: Not in AMPA\./);
  assert.match(digestPrompt.user, /"Luka", "family"/);

  updateSettings({ familyProfile: { members: [], notes: "" } });
  const defaultPrompt = buildPrompt([], new Date(0), now);
  assert.match(defaultPrompt, /Not described\./);
});
