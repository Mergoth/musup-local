import { test } from "node:test";
import assert from "node:assert/strict";
import { telegramPhotoCaption } from "./telegramClient.js";
import { renderChatBlock } from "./structuredSummary.js";
import {
  configureWhatsappDeliveryHandler,
  sendWhatsappDocument,
  type WhatsappDeliveryPayload,
} from "../whatsappDelivery.js";

test("long captions are cut to Telegram's 1024-character limit", () => {
  const caption = telegramPhotoCaption("a".repeat(2000));
  assert.ok(caption.length <= 1024);
  assert.ok(caption.endsWith("…"));
});

test("captions are HTML-escaped", () => {
  assert.equal(telegramPhotoCaption("Precio <16€> & más"), "Precio &lt;16€&gt; &amp; más");
});

test("truncation never leaves half an HTML entity", () => {
  const caption = telegramPhotoCaption("&".repeat(400));
  assert.ok(caption.length <= 1024);
  assert.match(caption, /^(&amp;)+…$/);
});

test("a chat block has its name, its requests and its notes", () => {
  const block = renderChatBlock(
    {
      chatName: "Clase 2B",
      actionItems: [
        {
          requestedBy: "Ana",
          appliesTo: ["Luka"],
          audience: "",
          action: "traer la autorización firmada",
          why: "excursión escolar",
        },
      ],
      notes: [
        { type: "info", text: "Excursión el viernes" },
        { type: "news", text: "Lista publicada hoy" },
      ],
      pictures: [],
    },
    "pide",
  );
  assert.match(block, /^<b>Clase 2B<\/b>/);
  assert.match(block, /✅ <b>Ana<\/b> pide: traer la autorización firmada — excursión escolar/);
  assert.match(block, /ℹ️ Excursión el viernes/);
  assert.match(block, /📰 Lista publicada hoy/);
  assert.doesNotMatch(block, /Discussed|Conclusions|No action/);
});

test("sendWhatsappDocument sends a Baileys document payload with mimetype, fileName, and caption", async () => {
  let received: { jid: string; payload: WhatsappDeliveryPayload } | undefined;
  configureWhatsappDeliveryHandler(async (jid, payload) => {
    received = { jid, payload };
    return { jid, messageId: "wa-doc-1" };
  });

  const pdf = Buffer.from("%PDF-1.4");
  const result = await sendWhatsappDocument("123@g.us", pdf, "circular.pdf", "application/pdf", "Permission slip");
  assert.equal(result.messageId, "wa-doc-1");
  assert.deepEqual(received, {
    jid: "123@g.us",
    payload: {
      document: pdf,
      mimetype: "application/pdf",
      fileName: "circular.pdf",
      caption: "Permission slip",
    },
  });
});
