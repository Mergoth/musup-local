import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeDeterministicItems } from "./deterministicItems.js";
import type { StructuredSummary } from "./structuredSummary.js";
import type { WhatsappMessage } from "./types.js";

const now = new Date("2026-12-09T18:00:00Z");

function detItem(overrides: Partial<WhatsappMessage>): WhatsappMessage {
  return {
    source: "ipasen",
    kind: "activity",
    messageId: "ipasen:test:1",
    chatJid: "ipasen:enrollment:55824187",
    chatLabel: "Agniia · I.E.S. - Fernando de los Ríos (iPasen)",
    fromMe: false,
    timestamp: Math.floor(now.getTime() / 1000),
    messageDateUtc: now.toISOString(),
    messageType: "activity",
    text: "",
    ...overrides,
  };
}

test("filters grades, past activities, expired/duplicate authorizations, and duplicate holidays; localises upcoming 14-day dates", () => {
  const baseSummary: StructuredSummary = {
    askedText: "просит",
    emptySummaryText: "Нет новых задач",
    chats: [
      {
        chatName: "Agniia · I.E.S. - Fernando de los Ríos (iPasen)",
        actionItems: [
          {
            requestedBy: "Jiménez de Cisneros Carreño, Belén",
            appliesTo: ["Agniia"],
            audience: "2°E",
            deadline: "2026-12-18",
            action: "До 18.12.2026 оформить разрешение на ориентирование в Parque del Oeste",
          },
        ],
        notes: [],
        pictures: [],
      },
      {
        chatName: "Luka · C.E.I.P. - Los Guindos (iPasen)",
        actionItems: [],
        notes: [{ type: "info", date: "2026-12-23", text: "Каникулы 23.12.2026 – 06.01.2027" }],
        pictures: [],
      },
    ],
  };

  const items: WhatsappMessage[] = [
    // Past activity (03/12) -> drop
    detItem({
      messageId: "past-1",
      kind: "activity",
      text: "📝 Situación de Aprendizaje Matemáticas: Comunica on 03/12/2026",
      facts: { subject: "Matemáticas", activity: "Comunica", date: "03/12/2026" },
    }),
    // Upcoming activity (10/12) -> keep & localise
    detItem({
      messageId: "up-1",
      kind: "activity",
      text: "📝 Situación de aprendizaje 2 Proyecto Interdisciplinar 2: Prueba escrita on 10/12/2026",
      facts: { subject: "Proyecto Interdisciplinar 2", activity: "Prueba escrita", date: "10/12/2026" },
    }),
    // Upcoming event on same date (10/12) -> merge onto 10.12 line
    detItem({
      messageId: "up-2",
      kind: "event",
      text: "📅 10/12/2026: Examen trim 1",
      facts: { date: "10/12/2026", title: "Examen trim 1" },
    }),
    // Upcoming exam (14/12) -> keep & localise
    detItem({
      messageId: "up-3",
      kind: "activity",
      text: "📝 Exámenes Matemáticas: Temas 4 y 5 on 14/12/2026",
      facts: { subject: "Matemáticas", activity: "Temas 4 y 5", date: "14/12/2026" },
    }),
    // Too far ahead (>14 days, 28/12) -> drop
    detItem({
      messageId: "far-1",
      kind: "event",
      text: "📅 28/12/2026: Future event",
      facts: { date: "28/12/2026", title: "Future event" },
    }),
    // Grade -> drop
    detItem({
      messageId: "grade-1",
      kind: "grade",
      text: "📊 Matemáticas: criteria: 10, 10, 10 (03/12/2026)",
      facts: { subject: "Matemáticas", grade: "criteria: 10", date: "03/12/2026" },
    }),
    // Expired authorization (ended 12/11) -> drop
    detItem({
      messageId: "auth-exp",
      kind: "authorization",
      text: '📋 Authorization pending (iPasen): "Autorización visita Parque de las ciencias" — 26/10/2026 - 12/11/2026',
      facts: { activity: "Autorización visita Parque de las ciencias", hasCost: false },
    }),
    // Duplicate authorization already covered by LLM action -> drop
    detItem({
      messageId: "auth-dup",
      kind: "authorization",
      text: '📋 Authorization pending (iPasen): "SALIDA ORIENTACIÓN PARQUE DEL OESTE" — 09/12/2026 - 18/12/2026 (has cost)',
      facts: { activity: "SALIDA ORIENTACIÓN PARQUE DEL OESTE", hasCost: true },
    }),
    // Bank holiday already covered by Guindos letter -> drop
    detItem({
      messageId: "festivo-1",
      kind: "event",
      chatJid: "ipasen:school",
      chatLabel: "School (iPasen)",
      text: "📅 23/12/2026 00:01–23:59: Festivo (Festivo)",
      facts: { date: "23/12/2026", title: "Festivo", category: "Festivo" },
    }),
  ];

  const merged = mergeDeterministicItems(baseSummary, items, { now, summaryLanguage: "Russian" });
  const iesChat = merged.chats.find((c) => c.chatName.includes("Fernando de los Ríos"));
  assert.ok(iesChat);
  assert.deepEqual(
    iesChat.notes.map((n) => n.text),
    [
      "📅 10.12 — Proyecto Interdisciplinar 2: письменная работа; Examen trim 1",
      "📅 14.12 — Matemáticas: экзамен, Temas 4 y 5",
    ],
  );
  assert.equal(merged.chats.some((c) => c.chatName === "School (iPasen)"), false);
});
