import { before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "musup-seam-test-"));

const { initDatabase, setChatSubscribed, upsertChat } = await import("../db/database.js");
const { appendSourceItem, initStore } = await import("../store.js");
const { loadMessages } = await import("../digest/messageStore.js");

before(async () => {
  await initDatabase();
  initStore();
});

test("legacy NDJSON lines without source or kind load as WhatsApp and obey subscription filter", () => {
  const ts = Math.floor(Date.now() / 1000) - 60;
  const dateStr = new Date(ts * 1000).toISOString().slice(0, 10);
  const hourStr = new Date(ts * 1000).toISOString().slice(11, 13);
  const dir = path.join(process.env.DATA_DIR!, "messages", dateStr);
  fs.mkdirSync(dir, { recursive: true });

  upsertChat({ jid: "sub@g.us", name: "Subscribed Group", type: "group" });
  setChatSubscribed("sub@g.us", true);
  upsertChat({ jid: "unsub@g.us", name: "Unsubscribed Group", type: "group" });

  const legacySubscribed = {
    messageId: "legacy-1",
    chatJid: "sub@g.us",
    chatName: "Subscribed Group",
    senderJid: "111@s.whatsapp.net",
    senderName: "Maria",
    fromMe: false,
    timestamp: ts,
    messageType: "conversation",
    text: "Bring snacks tomorrow",
  };
  const legacyUnsubscribed = {
    messageId: "legacy-2",
    chatJid: "unsub@g.us",
    chatName: "Unsubscribed Group",
    senderJid: "222@s.whatsapp.net",
    fromMe: false,
    timestamp: ts,
    messageType: "conversation",
    text: "Should be filtered out",
  };
  const legacyImage = {
    messageId: "legacy-img",
    chatJid: "sub@g.us",
    chatName: "Subscribed Group",
    fromMe: false,
    timestamp: ts,
    messageType: "imageMessage",
    text: "",
  };

  fs.appendFileSync(
    path.join(dir, `${hourStr}.ndjson`),
    [legacySubscribed, legacyUnsubscribed, legacyImage].map((r) => JSON.stringify(r)).join("\n") +
      "\n",
  );

  const loaded = loadMessages(ts - 10, ts + 10);
  assert.deepEqual(
    loaded.map((m) => [m.messageId, m.source, m.kind]),
    [
      ["legacy-1", "whatsapp", "message"],
      ["legacy-img", "whatsapp", "picture"],
    ],
  );
});

test("non-WhatsApp SourceItems bypass WhatsApp chat subscription filter", () => {
  const ts = Math.floor(Date.now() / 1000) - 30;
  appendSourceItem({
    source: "ipasen",
    id: "ipasen:test:grade:1",
    threadId: "ipasen:enrollment:1001",
    threadLabel: "Ana · CEIP Test (iPasen)",
    timestamp: ts,
    kind: "grade",
    text: "📊 Inglés — Speaking: 10",
    facts: { subject: "Inglés", grade: "10" },
  });

  const loaded = loadMessages(ts - 5, ts + 5);
  const ipasenItem = loaded.find((m) => m.messageId === "ipasen:test:grade:1");
  assert.ok(ipasenItem);
  assert.equal(ipasenItem.source, "ipasen");
  assert.equal(ipasenItem.kind, "grade");
  assert.equal(ipasenItem.facts?.subject, "Inglés");
});
