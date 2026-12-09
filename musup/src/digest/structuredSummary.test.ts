import { test } from "node:test";
import assert from "node:assert/strict";
import {
  dedupeCrossSourceActions,
  parseStructuredSummary,
  renderStructuredSummary,
  selectMedia,
  selectPictures,
  sortSummaryByDeadline,
} from "./structuredSummary.js";
import type { WhatsappMessage } from "./types.js";

test("parses pictures and drops entries without a messageId", () => {
  const parsed = parseStructuredSummary(
    '{"chats":[{"chatJid":"a@g.us","chatName":"2B","actionItems":[],"notes":["x"],"pictures":[{"messageId":"m1","caption":"Flyer"},{"caption":"no id"}]}]}',
  );
  assert.deepEqual(parsed.chats[0]?.pictures, [{ messageId: "m1", caption: "Flyer" }]);
});

test("missing pictures field parses as an empty list", () => {
  const parsed = parseStructuredSummary('{"chats":[{"chatJid":"a@g.us","chatName":"2B","notes":["x"]}]}');
  assert.deepEqual(parsed.chats[0]?.pictures, []);
});

test("picture-only chat survives parsing", () => {
  const parsed = parseStructuredSummary(
    '{"chats":[{"chatJid":"a@g.us","chatName":"2B","actionItems":[],"notes":[],"pictures":[{"messageId":"m1","caption":"Flyer"}]}]}',
  );
  assert.equal(parsed.chats.length, 1);
  assert.deepEqual(parsed.chats[0]?.pictures, [{ messageId: "m1", caption: "Flyer" }]);
});

function msg(messageId: string, chatJid: string, sendablePicture: boolean): WhatsappMessage {
  return {
    messageId,
    chatJid,
    chatLabel: chatJid === "a@g.us" ? "2B" : "Family",
    fromMe: false,
    timestamp: 1,
    messageDateUtc: "",
    messageType: sendablePicture ? "imageMessage" : "audioMessage",
    text: "",
    sendablePicture,
    pictureFilePath: sendablePicture ? `/media/${messageId}.jpg` : undefined,
  };
}

test("only sendable pictures from the same chat are selected, once", () => {
  const sendable = new Map(
    [msg("m1", "a@g.us", true), msg("m2", "b@g.us", true), msg("m3", "a@g.us", false)].map((m) => [m.messageId, m]),
  );
  const chat = {
    chatJid: "a@g.us",
    chatName: "2B",
    actionItems: [],
    notes: [],
    pictures: [
      { messageId: "m1", caption: "Flyer" },
      { messageId: "m2", caption: "other chat" },
      { messageId: "m3", caption: "voice" },
      { messageId: "m4", caption: "made up" },
      { messageId: "m1", caption: "again" },
    ],
  };
  assert.deepEqual(selectPictures(chat, sendable), [
    { messageId: "m1", caption: "Flyer", filePath: "/media/m1.jpg" },
  ]);
});

test("chat without chatJid matches pictures by chat name", () => {
  const sendable = new Map([["m1", msg("m1", "a@g.us", true)]]);
  const chat = { chatName: "2B", actionItems: [], notes: [], pictures: [{ messageId: "m1", caption: "x" }] };
  assert.equal(selectPictures(chat, sendable).length, 1);
});

test("chats with nothing for the reader are dropped", () => {
  const parsed = parseStructuredSummary(
    '{"chats":[{"chatName":"Kickboxing","actionItems":[],"notes":[]},{"chatName":"4B","notes":["Trip cancelled"]}]}',
  );
  assert.deepEqual(parsed.chats.map((chat) => chat.chatName), ["4B"]);
});

test("action items require non-empty appliesTo; empty appliesTo items are dropped", () => {
  const parsed = parseStructuredSummary(
    JSON.stringify({
      askedText: "просит",
      chats: [
        {
          chatName: "TAEKWON-DO INVICTUS",
          actionItems: [
            { requestedBy: "Artur", appliesTo: [], audience: "юниоры", action: "остаться после 21:00" },
            { requestedBy: "Artur", audience: "юниоры", action: "missing appliesTo" },
            "legacy string without appliesTo",
          ],
          notes: [
            {
              type: "news",
              date: "2026-12-09",
              text: "Сегодня вечером опубликуют список на экзамен 19.12; собрание в 21:00 только для юниоров и взрослых (соревнования, организация клуба, уважение).",
            },
          ],
        },
      ],
    }),
  );

  assert.equal(parsed.chats.length, 1);
  assert.equal(parsed.chats[0]?.actionItems.length, 0);
  assert.equal(parsed.chats[0]?.notes[0]?.type, "news");
  assert.match(renderStructuredSummary(parsed), /^<b>TAEKWON-DO INVICTUS<\/b>\n📰 Сегодня вечером/);
});

test("action items render with requester, audience, why, and news/info notes", () => {
  const parsed = parseStructuredSummary(JSON.stringify({
    askedText: "просит",
    chats: [{
      chatName: "TKD",
      actionItems: [
        {
          requestedBy: "Артур (Тренер)",
          appliesTo: ["Luka"],
          audience: "только чёрные пояса",
          action: "прийти на взвешивание 27.11",
          why: "подготовка к турниру",
        },
        { requestedBy: "", appliesTo: ["family"], audience: "", action: "оплатить взнос" },
      ],
      notes: [
        { type: "news", text: "Опубликовано расписание" },
        { type: "info", text: "Старт в 08:30" },
      ],
    }],
  }));
  assert.equal(
    renderStructuredSummary(parsed),
    [
      "<b>TKD</b>",
      "✅ <b>Артур</b> просит (только чёрные пояса): прийти на взвешивание 27.11 — подготовка к турниру",
      "✅ оплатить взнос",
      "📰 Опубликовано расписание",
      "ℹ️ Старт в 08:30",
    ].join("\n"),
  );
});

test("stray colons and brackets from the model are trimmed", () => {
  const parsed = parseStructuredSummary(JSON.stringify({
    askedText: "просит:",
    chats: [{
      chatName: "4B",
      actionItems: [{ requestedBy: "Lucía:", appliesTo: ["Luka"], audience: "(только 4B)", action: "фото стр. 31" }],
    }],
  }));
  assert.match(renderStructuredSummary(parsed), /✅ <b>Lucía<\/b> просит \(только 4B\): фото стр\. 31$/);
});

test("readLabel rules via parseStructuredSummary", () => {
  const parsed = parseStructuredSummary(JSON.stringify({
    askedText: "просит:",
    chats: [{
      chatName: "4B",
      actionItems: [
        { requestedBy: "Jr.", appliesTo: ["Luka"], audience: "(A) or (B)", action: "read" },
        { requestedBy: "Lucía:", appliesTo: ["Luka"], audience: "(только 4B)", action: "write" },
        { requestedBy: "Doctor, ", appliesTo: ["Luka"], audience: "group A,  ", action: "bring test" },
      ],
    }],
  }));
  assert.equal(parsed.askedText, "просит");
  assert.equal(parsed.chats[0]?.actionItems[0]?.requestedBy, "Jr.");
  assert.equal(parsed.chats[0]?.actionItems[0]?.audience, "(A) or (B)");
  assert.equal(parsed.chats[0]?.actionItems[1]?.requestedBy, "Lucía");
  assert.equal(parsed.chats[0]?.actionItems[1]?.audience, "только 4B");
  assert.equal(parsed.chats[0]?.actionItems[2]?.requestedBy, "Doctor");
  assert.equal(parsed.chats[0]?.actionItems[2]?.audience, "group A");
});

test("sortSummaryByDeadline orders action items, notes, and chats soonest first", () => {
  const ref = new Date("2026-12-09T18:00:00Z");
  const parsed = parseStructuredSummary(
    JSON.stringify({
      askedText: "просит",
      chats: [
        {
          chatName: "Luka · Guindos (iPasen)",
          actionItems: [],
          notes: [
            { type: "info", date: "2026-12-23", text: "23.12 каникулы" },
            { type: "info", date: "2026-12-15", text: "15.12 Reyes Magos" },
          ],
        },
        {
          chatName: "Agniia · IES (iPasen)",
          actionItems: [
            { requestedBy: "Manuel", appliesTo: ["Agniia"], deadline: "2026-12-22", action: "22.12 кино 12 €" },
            { requestedBy: "Dolores", appliesTo: ["Agniia"], action: "Вернуть книги (без даты)" },
            { requestedBy: "Manuel", appliesTo: ["Agniia"], deadline: "2026-12-11", action: "11.12 Gala 10 €" },
          ],
        },
        {
          chatName: "Club Andaluz de Wushu",
          actionItems: [
            { requestedBy: "Wushu", appliesTo: ["Agniia"], deadline: "2026-12-09", action: "09.12 заказ формы" },
          ],
        },
      ],
    }),
  );

  const sorted = sortSummaryByDeadline(parsed, ref);
  assert.deepEqual(
    sorted.chats.map((c) => c.chatName),
    ["Club Andaluz de Wushu", "Agniia · IES (iPasen)", "Luka · Guindos (iPasen)"],
  );
  assert.deepEqual(
    sorted.chats[1]?.actionItems.map((a) => a.action),
    ["11.12 Gala 10 €", "22.12 кино 12 €", "Вернуть книги (без даты)"],
  );
  assert.deepEqual(
    sorted.chats[2]?.notes.map((n) => n.text),
    ["15.12 Reyes Magos", "23.12 каникулы"],
  );
});

test("dedupeCrossSourceActions drops WhatsApp action duplicating an iPasen action", () => {
  const ref = new Date("2026-12-09T18:00:00Z");
  const parsed = parseStructuredSummary(
    JSON.stringify({
      askedText: "просит",
      chats: [
        {
          chatName: "2°E. IES. Fernando de los Rios",
          actionItems: [
            {
              requestedBy: "Pepi A.",
              appliesTo: ["Agniia"],
              deadline: "2026-12-18",
              action: "До 18.12.2026 подписать разрешение на ориентирование в Parque del Oeste (8:30–11:30)",
            },
          ],
        },
        {
          chatName: "Agniia · I.E.S. - Fernando de los Ríos (iPasen)",
          actionItems: [
            {
              requestedBy: "Belén",
              appliesTo: ["Agniia"],
              deadline: "2026-12-18",
              action: "До 18.12.2026 заполнить в iPasen разрешение на ориентирование в Parque del Oeste (8:30–11:30)",
            },
          ],
        },
      ],
    }),
  );

  const deduped = dedupeCrossSourceActions(parsed, ref);
  assert.deepEqual(
    deduped.chats.map((c) => c.chatName),
    ["Agniia · I.E.S. - Fernando de los Ríos (iPasen)"],
  );
});

test("parseStructuredSummary parses documents and selectMedia routes images and PDFs by stored kind", () => {
  const parsed = parseStructuredSummary(
    JSON.stringify({
      chats: [
        {
          chatJid: "ipasen:enrollment:1001",
          chatName: "Ana · CEIP Test (iPasen)",
          actionItems: [],
          notes: [],
          pictures: [{ messageId: "ipasen:msg:1#att:0", caption: "Poster" }],
          documents: [
            { messageId: "ipasen:msg:1#att:1", caption: "Slip" },
            { messageId: "ipasen:msg:1#att:0", caption: "Duplicate ignored" },
          ],
        },
      ],
    }),
  );
  assert.equal(parsed.chats.length, 1);
  assert.deepEqual(parsed.chats[0]?.documents, [
    { messageId: "ipasen:msg:1#att:1", caption: "Slip" },
    { messageId: "ipasen:msg:1#att:0", caption: "Duplicate ignored" },
  ]);

  const sendable = new Map<string, WhatsappMessage>([
    [
      "ipasen:msg:1",
      {
        messageId: "ipasen:msg:1",
        chatJid: "ipasen:enrollment:1001",
        chatLabel: "Ana · CEIP Test (iPasen)",
        fromMe: false,
        timestamp: 1,
        messageDateUtc: "",
        messageType: "message",
        text: "",
        sendableAttachments: [
          {
            mediaId: "ipasen:msg:1#att:0",
            kind: "picture",
            filePath: "/media/p.jpg",
            fileName: "poster.jpg",
            mimeType: "image/jpeg",
          },
          {
            mediaId: "ipasen:msg:1#att:1",
            kind: "document",
            filePath: "/media/s.pdf",
            fileName: "slip.pdf",
            mimeType: "application/pdf",
          },
        ],
      },
    ],
  ]);

  assert.deepEqual(selectMedia(parsed.chats[0]!, sendable), [
    { kind: "picture", messageId: "ipasen:msg:1#att:0", caption: "Poster", filePath: "/media/p.jpg" },
    {
      kind: "document",
      messageId: "ipasen:msg:1#att:1",
      caption: "Slip",
      filePath: "/media/s.pdf",
      fileName: "slip.pdf",
      mimeType: "application/pdf",
    },
  ]);
});
