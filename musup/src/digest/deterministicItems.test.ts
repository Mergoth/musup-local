import { test } from "node:test";
import assert from "node:assert/strict";
import { formatGradeScore, mergeDeterministicItems } from "./deterministicItems.js";
import {
  renderStructuredSummary,
  sortSummaryByDeadline,
  type StructuredSummary,
} from "./structuredSummary.js";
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

test("summarises grades per child, filters past activities, expired/duplicate authorizations, and duplicate holidays; localises upcoming 14-day dates", () => {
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
    // Grade -> summarised per child (criteria list averaged)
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
      "📊 Agniia: 1 новая оценка: Matemáticas 10.0",
    ],
  );
  assert.equal(merged.chats.some((c) => c.chatName === "School (iPasen)"), false);
});

test("formatGradeScore averages criteria lists, normalises decimal commas, and preserves qualitative grades", () => {
  assert.equal(formatGradeScore("8.6"), "8.6");
  assert.equal(formatGradeScore("7,5"), "7.5");
  assert.equal(formatGradeScore("10 (criteria: 10)"), "10");
  assert.equal(formatGradeScore("7,5 (criteria: 7, 8)"), "7.5");
  assert.equal(formatGradeScore("criteria: 8.5, 8.5, 8.5"), "8.5");
  assert.equal(formatGradeScore("criteria: 5, 5.5, 5.5"), "5.3");
  assert.equal(formatGradeScore("criteria: 7, 7, 7"), "7.0");
  assert.equal(formatGradeScore("criteria: 7,5, 8,5"), "8.0");
  assert.equal(formatGradeScore("criteria: 8,8,8"), "8.0");
  assert.equal(formatGradeScore("Bien"), "Bien");
  assert.equal(formatGradeScore("criteria: Bien, Bien"), "Bien");
  assert.equal(formatGradeScore("criteria: Bien, Notable"), "Bien/Notable");
});

test("summarises activity grades and term grades into one localised line per child", () => {
  const emptySummary: StructuredSummary = {
    askedText: "asks",
    emptySummaryText: "No updates",
    chats: [],
  };

  const items: WhatsappMessage[] = [
    detItem({
      messageId: "g1",
      kind: "grade",
      text: "📊 Inglés — Reading: 8.6",
      facts: { subject: "Inglés", activity: "Reading", grade: "8.6", date: "10/12/2026" },
    }),
    detItem({
      messageId: "g2",
      kind: "grade",
      text: "📊 Educación Física — Test: criteria: 5, 5.5, 5.5",
      facts: {
        subject: "Educación Física",
        activity: "Test",
        grade: "criteria: 5, 5.5, 5.5",
        date: "11/12/2026",
      },
    }),
    detItem({
      messageId: "g3",
      kind: "grade",
      text: "📊 Matemáticas — Ejercicios: criteria: 7, 7, 7",
      facts: {
        subject: "Matemáticas",
        activity: "Ejercicios",
        grade: "criteria: 7, 7, 7",
        date: "11/12/2026",
      },
    }),
  ];

  const en = mergeDeterministicItems(emptySummary, items, { now, summaryLanguage: "English" });
  assert.equal(en.chats.length, 1);
  assert.equal(
    en.chats[0]?.notes[0]?.text,
    "📊 Agniia: 3 new grades: Inglés 8.6, Educación Física 5.3, Matemáticas 7.0",
  );

  const ru = mergeDeterministicItems(emptySummary, items, { now, summaryLanguage: "Russian" });
  assert.equal(
    ru.chats[0]?.notes[0]?.text,
    "📊 Agniia: 3 новые оценки: Inglés 8.6, Educación Física 5.3, Matemáticas 7.0",
  );

  const es = mergeDeterministicItems(emptySummary, items, { now, summaryLanguage: "Spanish" });
  assert.equal(
    es.chats[0]?.notes[0]?.text,
    "📊 Agniia: 3 notas nuevas: Inglés 8.6, Educación Física 5.3, Matemáticas 7.0",
  );

  // Term grades go in the same line marked with the term name
  const withTerm = [
    ...items,
    detItem({
      messageId: "tg1",
      kind: "term_grade",
      text: "📘 1ª Evaluación: Inglés 9, Matemáticas changed 7 → 8",
      facts: { term: "1ª Evaluación", count: 2 },
    }),
  ];
  const mixedEn = mergeDeterministicItems(emptySummary, withTerm, {
    now,
    summaryLanguage: "English",
  });
  assert.equal(mixedEn.chats[0]?.notes.length, 1);
  assert.equal(
    mixedEn.chats[0]?.notes[0]?.text,
    "📊 Agniia: 5 new grades: Inglés 8.6, Educación Física 5.3, Matemáticas 7.0; 1ª Evaluación — Inglés 9, Matemáticas 7→8",
  );

  // Russian 5+ pluralization ("новых оценок")
  const mixedRu = mergeDeterministicItems(emptySummary, withTerm, {
    now,
    summaryLanguage: "Russian",
  });
  assert.equal(
    mixedRu.chats[0]?.notes[0]?.text,
    "📊 Agniia: 5 новых оценок: Inglés 8.6, Educación Física 5.3, Matemáticas 7.0; 1ª Evaluación — Inglés 9, Matemáticas 7→8",
  );

  // Term-only digest
  const termOnly = mergeDeterministicItems(emptySummary, [withTerm[3]!], {
    now,
    summaryLanguage: "English",
  });
  assert.equal(
    termOnly.chats[0]?.notes[0]?.text,
    "📊 Agniia: 2 new grades (1ª Evaluación): Inglés 9, Matemáticas 7→8",
  );
});

test("combines multiple grades per subject, deduplicates same-activity updates, and keeps one line per child across centres", () => {
  const emptySummary: StructuredSummary = {
    askedText: "asks",
    emptySummaryText: "No updates",
    chats: [],
  };

  const items: WhatsappMessage[] = [
    detItem({
      messageId: "g-a1",
      kind: "grade",
      chatJid: "ipasen:enrollment:1001",
      chatLabel: "Agniia · IES (iPasen)",
      facts: { subject: "Inglés", activity: "Quiz 1", grade: "8.0", date: "10/12/2026" },
    }),
    // Updated grade for same activity in same digest -> replaces 8.0 with 8.5
    detItem({
      messageId: "g-a2",
      kind: "grade",
      chatJid: "ipasen:enrollment:1001",
      chatLabel: "Agniia · IES (iPasen)",
      facts: {
        subject: "Inglés",
        activity: "Quiz 1",
        grade: "8.5",
        previousGrade: "8.0",
        date: "10/12/2026",
      },
    }),
    detItem({
      messageId: "g-a3",
      kind: "grade",
      chatJid: "ipasen:enrollment:1001",
      chatLabel: "Agniia · IES (iPasen)",
      facts: { subject: "Inglés", activity: "Quiz 2", grade: "9.0", date: "11/12/2026" },
    }),
    // Second centre for the same child -> still one summary line for Agniia
    detItem({
      messageId: "g-a4",
      kind: "grade",
      chatJid: "ipasen:enrollment:1003",
      chatLabel: "Agniia · Conservatorio (iPasen)",
      facts: { subject: "Piano", activity: "Audición", grade: "9", date: "11/12/2026" },
    }),
  ];

  const merged = mergeDeterministicItems(emptySummary, items, { now, summaryLanguage: "English" });
  assert.equal(merged.chats.length, 1);
  assert.equal(merged.chats[0]?.chatName, "Agniia (iPasen)");
  assert.equal(
    merged.chats[0]?.notes[0]?.text,
    "📊 Agniia: 3 new grades: Inglés 8.5 / 9.0, Piano 9",
  );
});

test("grade summary renders without calendar icon, decimal scores do not skew deadline sort, and absence window stays 3 days", () => {
  const baseSummary: StructuredSummary = {
    askedText: "asks",
    emptySummaryText: "No updates",
    chats: [],
  };

  const items: WhatsappMessage[] = [
    // Grade with decimal "9.12" (must NOT be parsed as 9 December by sortSummaryByDeadline)
    detItem({
      messageId: "g-dec",
      kind: "grade",
      facts: { subject: "Inglés", activity: "Exam", grade: "9.12", date: "09/12/2026" },
    }),
    // Upcoming event on 15/12
    detItem({
      messageId: "ev-1",
      kind: "event",
      facts: { date: "15/12/2026", title: "Excursión" },
    }),
    // Absence 3 days ago (06/12) -> kept
    detItem({
      messageId: "abs-3d",
      kind: "absence",
      facts: { date: "06/12/2026", subject: "Lengua", justified: false, late: false },
    }),
    // Absence 4 days ago (05/12) -> dropped (window stays 3 days)
    detItem({
      messageId: "abs-4d",
      kind: "absence",
      facts: { date: "05/12/2026", subject: "Historia", justified: false, late: false },
    }),
  ];

  const merged = mergeDeterministicItems(baseSummary, items, { now, summaryLanguage: "English" });
  const sorted = sortSummaryByDeadline(merged, now);
  const rendered = renderStructuredSummary(sorted);

  assert.equal(
    rendered,
    [
      "<b>Agniia · I.E.S. - Fernando de los Ríos (iPasen)</b>",
      "🚫 Absence 06.12 · Lengua — not justified",
      "📅 15.12 — Excursión",
      "📊 Agniia: 1 new grade: Inglés 9.12",
    ].join("\n"),
  );
  assert.doesNotMatch(rendered, /Historia/);
  assert.doesNotMatch(rendered, /📅 📊/);
});
