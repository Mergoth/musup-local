import type { WhatsappMessage } from "./types.js";
import {
  extractDistinctiveTokens,
  type StructuredSummary,
  type StructuredSummaryChat,
  type SummaryNote,
} from "./structuredSummary.js";
import { decodeHtmlEntities } from "../textClean.js";

const UPCOMING_WINDOW_DAYS = 14;
const ABSENCE_LOOKBACK_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

function utcDayStart(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function parseDateString(raw: string | undefined): Date | null {
  if (!raw) return null;
  const es = raw.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (es) {
    const d = Number(es[1]);
    const m = Number(es[2]);
    const y = Number(es[3]);
    const date = new Date(Date.UTC(y, m - 1, d));
    return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d
      ? date
      : null;
  }
  const iso = raw.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (iso) {
    const y = Number(iso[1]);
    const m = Number(iso[2]);
    const d = Number(iso[3]);
    const date = new Date(Date.UTC(y, m - 1, d));
    return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d
      ? date
      : null;
  }
  return null;
}

function parseAllSpanishDates(text: string): Date[] {
  const dates: Date[] = [];
  for (const match of text.matchAll(/(\d{1,2})\/(\d{1,2})\/(\d{4})/g)) {
    const parsed = parseDateString(match[0]);
    if (parsed) dates.push(parsed);
  }
  return dates;
}

function toIsoDate(date: Date): string {
  const y = String(date.getUTCFullYear()).padStart(4, "0");
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function formatShortDate(date: Date, referenceDate: Date): string {
  const d = String(date.getUTCDate()).padStart(2, "0");
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  if (date.getUTCFullYear() !== referenceDate.getUTCFullYear()) {
    return `${d}.${m}.${date.getUTCFullYear()}`;
  }
  return `${d}.${m}`;
}

export type GradeLanguage = "ru" | "es" | "en";

export function detectGradeLanguage(language: string): GradeLanguage {
  const lower = language.trim().toLowerCase();
  if (lower.startsWith("ru") || lower.includes("рус")) return "ru";
  if (lower.startsWith("es") || lower.includes("span") || lower.includes("españ") || lower.includes("espan")) {
    return "es";
  }
  return "en";
}

function isRussianLanguage(language: string): boolean {
  return detectGradeLanguage(language) === "ru";
}

export function pluralRu(count: number, one: string, few: string, many: string): string {
  const mod100 = Math.abs(count) % 100;
  const mod10 = mod100 % 10;
  if (mod100 >= 11 && mod100 <= 19) return many;
  if (mod10 === 1) return one;
  if (mod10 >= 2 && mod10 <= 4) return few;
  return many;
}

export function parseNumericGrade(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+(?:[.,]\d+)?$/.test(trimmed)) return null;
  const parsed = Number(trimmed.replace(",", "."));
  return Number.isFinite(parsed) ? parsed : null;
}

function splitCriteriaValues(list: string): string[] {
  const byCommaSpace = list
    .split(/,\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (byCommaSpace.length > 1) return byCommaSpace;
  const single = byCommaSpace[0] ?? "";
  // Handle unspaced comma-separated criteria like "8,8,8" without splitting a single decimal like "7,5".
  if (single && (single.match(/,/g)?.length ?? 0) > 1) {
    return single
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
  }
  return byCommaSpace;
}

export function formatAverageOneDecimal(values: readonly number[]): string {
  const avg = values.reduce((sum, n) => sum + n, 0) / values.length;
  return (Math.round((avg + Number.EPSILON) * 10) / 10).toFixed(1);
}

/**
 * Formats an iPasen grade value for compact digest display:
 * - "criteria: 8.5, 8.5, 8.5" -> average ("8.5")
 * - "10 (criteria: 10)" -> "10"
 * - "7,5" -> "7.5"
 * - qualitative values ("Bien") -> preserved as-is
 */
export function formatGradeScore(raw: string): string {
  const trimmed = decodeHtmlEntities(raw).trim();
  if (!trimmed) return "";

  const criteriaOnly = trimmed.match(/^criteria:\s*(.+)$/i);
  if (criteriaOnly?.[1]) {
    const parts = splitCriteriaValues(criteriaOnly[1]);
    if (parts.length === 0) return "";
    const nums = parts.map(parseNumericGrade);
    if (nums.every((n): n is number => n !== null)) {
      return formatAverageOneDecimal(nums);
    }
    return [...new Set(parts)].join("/");
  }

  const withoutCriteria = trimmed.replace(/\s*\(criteria:[^)]*\)\s*$/i, "").trim();
  if (parseNumericGrade(withoutCriteria) !== null) {
    return withoutCriteria.replace(",", ".");
  }
  return withoutCriteria;
}

function extractChildName(chatLabel: string): string {
  const withoutSource = decodeHtmlEntities(chatLabel).replace(/\s*\(iPasen\)\s*$/i, "").trim();
  const [first] = withoutSource.split(/\s*·\s*/);
  return (first ?? withoutSource).trim();
}

function parseTermGradeItem(item: WhatsappMessage): { term: string; entries: string[] } | null {
  const cleanedText = decodeHtmlEntities(item.text).replace(/^📘\s*/, "").trim();
  const factTerm = readFactString(item, "term");
  let term = factTerm;
  let body = cleanedText;

  if (factTerm) {
    const prefix = `${factTerm}:`;
    if (body.startsWith(prefix)) {
      body = body.slice(prefix.length).trim();
    } else {
      const colonIdx = body.indexOf(":");
      if (colonIdx >= 0) body = body.slice(colonIdx + 1).trim();
    }
  } else {
    const colonIdx = body.indexOf(":");
    if (colonIdx >= 0) {
      term = body.slice(0, colonIdx).trim();
      body = body.slice(colonIdx + 1).trim();
    }
  }

  if (!body) return null;

  const entries = body
    .split(/,\s+/)
    .map((entry) =>
      entry
        .trim()
        .replace(/\s+changed\s+(\S+)\s*→\s*(\S+)$/i, (_match, prev: string, curr: string) => {
          const prevClean = formatGradeScore(prev);
          const currClean = formatGradeScore(curr);
          return prevClean && currClean && prevClean !== currClean
            ? ` ${prevClean}→${currClean}`
            : ` ${currClean || curr}`;
        })
        .replace(/\s+(\d+),(\d+)$/, " $1.$2"),
    )
    .filter(Boolean);

  if (entries.length === 0) return null;
  return { term, entries };
}

function formatNewGradesCount(count: number, lang: GradeLanguage): string {
  if (lang === "ru") {
    return `${count} ${pluralRu(count, "новая оценка", "новые оценки", "новых оценок")}`;
  }
  if (lang === "es") {
    return `${count} ${count === 1 ? "nota nueva" : "notas nuevas"}`;
  }
  return `${count} ${count === 1 ? "new grade" : "new grades"}`;
}

type ChildGradeBucket = {
  childName: string;
  chats: Map<string, string>;
  activityGrades: Array<{
    entityKey?: string;
    subject: string;
    score: string;
    previousScore?: string;
  }>;
  termGrades: Array<{ term: string; entries: string[] }>;
};

function formatChildGradesSummaryLine(bucket: ChildGradeBucket, lang: GradeLanguage): string | null {
  // Collapse multiple updates to the same activity within one digest window (keep latest score).
  const dedupedActivities: Array<{ subject: string; displayScore: string }> = [];
  const entityIndex = new Map<string, number>();
  const entityInitialPrevious = new Map<string, string | undefined>();

  for (const entry of bucket.activityGrades) {
    if (entry.entityKey) {
      const existingIdx = entityIndex.get(entry.entityKey);
      if (existingIdx !== undefined) {
        const initialPrev = entityInitialPrevious.get(entry.entityKey);
        const displayScore =
          initialPrev && initialPrev !== entry.score ? `${initialPrev}→${entry.score}` : entry.score;
        dedupedActivities[existingIdx] = { subject: entry.subject, displayScore };
        continue;
      }
      entityIndex.set(entry.entityKey, dedupedActivities.length);
      entityInitialPrevious.set(entry.entityKey, entry.previousScore);
    }
    const displayScore =
      entry.previousScore && entry.previousScore !== entry.score
        ? `${entry.previousScore}→${entry.score}`
        : entry.score;
    dedupedActivities.push({ subject: entry.subject, displayScore });
  }

  const bySubject = new Map<string, string[]>();
  for (const { subject, displayScore } of dedupedActivities) {
    const scores = bySubject.get(subject);
    if (scores) scores.push(displayScore);
    else bySubject.set(subject, [displayScore]);
  }

  // Merge term grade items that share the same term name.
  const mergedTerms: Array<{ term: string; entries: string[] }> = [];
  const termMap = new Map<string, { term: string; entries: string[] }>();
  for (const tg of bucket.termGrades) {
    const key = tg.term.toLowerCase();
    const existing = termMap.get(key);
    if (existing) {
      for (const e of tg.entries) {
        if (!existing.entries.includes(e)) existing.entries.push(e);
      }
    } else {
      const copy = { term: tg.term, entries: [...tg.entries] };
      termMap.set(key, copy);
      mergedTerms.push(copy);
    }
  }

  const termCount = mergedTerms.reduce((sum, tg) => sum + tg.entries.length, 0);
  const totalCount = dedupedActivities.length + termCount;
  if (totalCount === 0) return null;

  const countLabel = formatNewGradesCount(totalCount, lang);
  const activityParts = [...bySubject.entries()].map(
    ([subject, scores]) => `${subject} ${scores.join(" / ")}`,
  );

  if (activityParts.length === 0 && mergedTerms.length === 1 && mergedTerms[0]!.term) {
    const onlyTerm = mergedTerms[0]!;
    return `📊 ${bucket.childName}: ${countLabel} (${onlyTerm.term}): ${onlyTerm.entries.join(", ")}`;
  }

  const segments: string[] = [];
  if (activityParts.length > 0) {
    segments.push(activityParts.join(", "));
  }
  for (const tg of mergedTerms) {
    segments.push(tg.term ? `${tg.term} — ${tg.entries.join(", ")}` : tg.entries.join(", "));
  }

  return `📊 ${bucket.childName}: ${countLabel}: ${segments.join("; ")}`;
}

function readFactString(item: WhatsappMessage, key: string): string {
  const val = item.facts?.[key];
  return typeof val === "string" ? decodeHtmlEntities(val).trim() : "";
}

function collectSummarySearchCorpus(summary: StructuredSummary): {
  fullText: string;
  tokens: Set<string>;
} {
  const parts: string[] = [];
  for (const chat of summary.chats) {
    for (const a of chat.actionItems) {
      parts.push(a.action, a.why ?? "", a.audience);
    }
    for (const n of chat.notes) {
      parts.push(n.text);
    }
  }
  const fullText = parts.join(" ");
  return { fullText, tokens: extractDistinctiveTokens(fullText) };
}

function isCoveredBySummary(title: string, corpus: { tokens: Set<string> }): boolean {
  const titleTokens = extractDistinctiveTokens(title);
  if (titleTokens.size === 0) return false;
  let matches = 0;
  for (const token of titleTokens) {
    if (corpus.tokens.has(token)) matches += 1;
  }
  const threshold = titleTokens.size === 1 ? 1 : 2;
  return matches >= threshold;
}

function isHolidayCoveredBySummary(date: Date, corpus: { fullText: string }): boolean {
  const d = String(date.getUTCDate()).padStart(2, "0");
  const dNoPad = String(date.getUTCDate());
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const text = corpus.fullText.toLowerCase();
  const mentionsDate =
    text.includes(`${d}.${m}`) ||
    text.includes(`${d}/${m}`) ||
    new RegExp(`\\b${dNoPad}\\s+(?:дек|янв|фев|мар|апр|май|мая|июн|июл|авг|сен|окт|ноя|dec|jan|dic)`, "i").test(
      text,
    );
  const mentionsHoliday = /каникул|выходн|праздн|holiday|vacacion|festivo/i.test(text);
  return mentionsDate && mentionsHoliday;
}

function localizeActivityPhrase(
  item: WhatsappMessage,
  russian: boolean,
): string {
  const subject = readFactString(item, "subject");
  const activity = readFactString(item, "activity");
  const rawText = decodeHtmlEntities(item.text);
  const isExam = /ex[áa]men|\bexam\b/i.test(rawText) && !/ex[áa]men|\bexam\b/i.test(activity);

  let detail = activity;
  if (russian) {
    if (/^prueba escrita$/i.test(activity)) {
      detail = "письменная работа";
    } else if (/^control$/i.test(activity)) {
      detail = "контрольная";
    } else if (isExam) {
      detail = activity ? `экзамен, ${activity}` : "экзамен";
    }
  } else {
    if (/^prueba escrita$/i.test(activity)) {
      detail = "written test";
    } else if (isExam) {
      detail = activity ? `exam, ${activity}` : "exam";
    }
  }

  if (subject && detail) return `${subject}: ${detail}`;
  return subject || detail || rawText.replace(/^📝\s*/, "").trim();
}

function localizeEventPhrase(item: WhatsappMessage, russian: boolean): string {
  const title = readFactString(item, "title");
  const category = readFactString(item, "category");
  if (!title) {
    return decodeHtmlEntities(item.text).replace(/^📅\s*/, "").trim();
  }
  if (category && category.toLowerCase() !== title.toLowerCase()) {
    if (russian && /^festivo$/i.test(category)) return `${title} (выходной)`;
    return `${title} (${category})`;
  }
  return title;
}

export type MergeDeterministicOptions = {
  now?: Date;
  summaryLanguage?: string;
};

// Filters and localises structured iPasen items:
// - summarises grades & term grades into one localised line per child per digest
// - keeps only upcoming items in the next 14 days (no past activities/events)
// - drops expired authorizations and authorizations already covered by a message action
// - drops bank holidays already stated in a school notice
// - groups same-day exams/activities/events into concise localised lines
export function mergeDeterministicItems(
  summary: StructuredSummary,
  deterministicItems: WhatsappMessage[],
  options: MergeDeterministicOptions = {},
): StructuredSummary {
  if (deterministicItems.length === 0) return summary;

  const now = options.now ?? new Date();
  const todayStart = utcDayStart(now);
  const windowEnd = new Date(todayStart.getTime() + UPCOMING_WINDOW_DAYS * DAY_MS);
  const absenceCutoff = new Date(todayStart.getTime() - ABSENCE_LOOKBACK_DAYS * DAY_MS);
  const summaryLanguage = options.summaryLanguage ?? "Russian";
  const gradeLanguage = detectGradeLanguage(summaryLanguage);
  const russian = isRussianLanguage(summaryLanguage);
  const corpus = collectSummarySearchCorpus(summary);

  const chats: StructuredSummaryChat[] = summary.chats.map((chat) => ({
    ...chat,
    actionItems: [...chat.actionItems],
    notes: [...chat.notes],
    pictures: [...chat.pictures],
    ...(chat.documents ? { documents: [...chat.documents] } : {}),
  }));

  const findOrCreateChat = (chatJid: string | undefined, chatLabel: string): StructuredSummaryChat => {
    let chat = chats.find(
      (c) => (chatJid && c.chatJid === chatJid) || c.chatName === chatLabel,
    );
    if (!chat) {
      chat = {
        ...(chatJid ? { chatJid } : {}),
        chatName: chatLabel,
        actionItems: [],
        notes: [],
        pictures: [],
      };
      chats.push(chat);
    } else if (!chat.chatJid && chatJid) {
      chat.chatJid = chatJid;
    }
    return chat;
  };

  // Group dated upcoming events/activities per chat+date so same-day items merge cleanly.
  const datedEntries = new Map<
    string,
    { chatJid: string; chatLabel: string; date: Date; phrases: string[] }
  >();
  const extraNotes: Array<{ chatJid: string; chatLabel: string; note: SummaryNote }> = [];
  const gradesByChild = new Map<string, ChildGradeBucket>();

  const getGradeBucket = (item: WhatsappMessage): ChildGradeBucket => {
    const childName = extractChildName(item.chatLabel) || item.chatLabel;
    const key = childName.toLowerCase() || item.chatJid;
    let bucket = gradesByChild.get(key);
    if (!bucket) {
      bucket = {
        childName,
        chats: new Map(),
        activityGrades: [],
        termGrades: [],
      };
      gradesByChild.set(key, bucket);
    }
    bucket.chats.set(item.chatJid, item.chatLabel);
    return bucket;
  };

  for (const item of deterministicItems) {
    const kind = item.kind;

    if (kind === "grade") {
      const score = formatGradeScore(readFactString(item, "grade"));
      const subject = readFactString(item, "subject") || readFactString(item, "activity");
      if (!score || !subject) continue;

      const prevRaw = readFactString(item, "previousGrade");
      const previousScore = prevRaw ? formatGradeScore(prevRaw) : undefined;
      const activity = readFactString(item, "activity");
      const period = readFactString(item, "period");
      const date = readFactString(item, "date");
      const entityKey = activity
        ? `${item.chatJid}\0${period}\0${subject}\0${activity}\0${date}`
        : undefined;

      const bucket = getGradeBucket(item);
      bucket.activityGrades.push({
        entityKey,
        subject,
        score,
        ...(previousScore ? { previousScore } : {}),
      });
      continue;
    }

    if (kind === "term_grade") {
      const parsed = parseTermGradeItem(item);
      if (!parsed) continue;
      const bucket = getGradeBucket(item);
      bucket.termGrades.push(parsed);
      continue;
    }

    if (kind === "activity" || kind === "event") {
      const dateStr = readFactString(item, "date");
      const parsedDate =
        parseDateString(dateStr) ?? parseAllSpanishDates(item.text)[0] ?? null;
      if (!parsedDate) continue;
      if (parsedDate.getTime() < todayStart.getTime()) continue;
      if (parsedDate.getTime() > windowEnd.getTime()) continue;

      if (kind === "event") {
        const title = readFactString(item, "title");
        const category = readFactString(item, "category");
        if (
          /festivo|vacaciones|no lectivo/i.test(`${title} ${category}`) &&
          isHolidayCoveredBySummary(parsedDate, corpus)
        ) {
          continue;
        }
      }

      const phrase =
        kind === "activity"
          ? localizeActivityPhrase(item, russian)
          : localizeEventPhrase(item, russian);
      if (!phrase) continue;

      const iso = toIsoDate(parsedDate);
      const groupKey = `${item.chatJid}\0${iso}`;
      let group = datedEntries.get(groupKey);
      if (!group) {
        group = { chatJid: item.chatJid, chatLabel: item.chatLabel, date: parsedDate, phrases: [] };
        datedEntries.set(groupKey, group);
      }
      if (!group.phrases.some((p) => p.toLowerCase() === phrase.toLowerCase())) {
        group.phrases.push(phrase);
      }
      continue;
    }

    if (kind === "authorization") {
      const dates = parseAllSpanishDates(item.text);
      const startDate = dates[0] ?? null;
      const endDate = dates.length > 0 ? dates[dates.length - 1]! : null;
      if (endDate && endDate.getTime() < todayStart.getTime()) continue;
      if (startDate && startDate.getTime() > windowEnd.getTime()) continue;

      const activity =
        readFactString(item, "activity") ||
        decodeHtmlEntities(item.text).match(/"([^"]+)"/)?.[1] ||
        "";
      if (activity && isCoveredBySummary(activity, corpus)) continue;

      const hasCost = Boolean(item.facts?.hasCost);
      const untilStr = endDate ? formatShortDate(endDate, now) : "";
      const text = russian
        ? `📋 Разрешение в iPasen: «${activity}»${untilStr ? ` (до ${untilStr})` : ""}${hasCost ? " — платно" : ""}`
        : `📋 Authorization pending (iPasen): "${activity}"${untilStr ? ` (until ${untilStr})` : ""}${hasCost ? " (has cost)" : ""}`;
      extraNotes.push({
        chatJid: item.chatJid,
        chatLabel: item.chatLabel,
        note: {
          type: "date",
          text,
          ...(endDate ? { date: toIsoDate(endDate) } : {}),
        },
      });
      continue;
    }

    if (kind === "signature") {
      const doc = readFactString(item, "document");
      if (doc && isCoveredBySummary(doc, corpus)) continue;
      const sentBy = readFactString(item, "sentBy");
      const pendingCount =
        typeof item.facts?.pendingCount === "number" ? item.facts.pendingCount : undefined;
      const text = doc
        ? russian
          ? `✍️ Документ на подпись в iPasen: «${doc}»${sentBy ? ` (${sentBy})` : ""}`
          : `✍️ Document to sign (iPasen): "${doc}"${sentBy ? ` from ${sentBy}` : ""}`
        : russian
          ? `✍️ В iPasen есть документы на подпись${pendingCount ? ` (${pendingCount})` : ""}`
          : `✍️ ${pendingCount ?? 1} document(s) pending signature in iPasen`;
      extraNotes.push({
        chatJid: item.chatJid,
        chatLabel: item.chatLabel,
        note: { type: "date", text },
      });
      continue;
    }

    if (kind === "absence") {
      const parsedDate = parseDateString(readFactString(item, "date"));
      if (parsedDate && parsedDate.getTime() < absenceCutoff.getTime()) continue;
      if (parsedDate && parsedDate.getTime() > windowEnd.getTime()) continue;

      const late = Boolean(item.facts?.late);
      const justified = Boolean(item.facts?.justified);
      const subject = readFactString(item, "subject");
      const dateStr = parsedDate ? formatShortDate(parsedDate, now) : readFactString(item, "date");
      const text = late
        ? russian
          ? `⏰ Опоздание ${dateStr}${subject ? ` · ${subject}` : ""}`
          : `⏰ Late arrival ${dateStr}${subject ? ` · ${subject}` : ""}`
        : russian
          ? `🚫 Пропуск ${dateStr}${subject ? ` · ${subject}` : ""} — ${justified ? "уважительный" : "неуважительный"}`
          : `🚫 Absence ${dateStr}${subject ? ` · ${subject}` : ""} — ${justified ? "justified" : "not justified"}`;
      extraNotes.push({
        chatJid: item.chatJid,
        chatLabel: item.chatLabel,
        note: {
          type: "date",
          text,
          ...(parsedDate ? { date: toIsoDate(parsedDate) } : {}),
        },
      });
    }
  }

  for (const group of datedEntries.values()) {
    const chat = findOrCreateChat(group.chatJid, group.chatLabel);
    const shortDate = formatShortDate(group.date, now);
    chat.notes.push({
      type: "date",
      date: toIsoDate(group.date),
      text: `📅 ${shortDate} — ${group.phrases.join("; ")}`,
    });
  }

  for (const entry of extraNotes) {
    const chat = findOrCreateChat(entry.chatJid, entry.chatLabel);
    chat.notes.push(entry.note);
  }

  for (const bucket of gradesByChild.values()) {
    const line = formatChildGradesSummaryLine(bucket, gradeLanguage);
    if (!line) continue;
    const chatEntries = [...bucket.chats.entries()];
    const chat =
      chatEntries.length === 1
        ? findOrCreateChat(chatEntries[0]![0], chatEntries[0]![1])
        : findOrCreateChat(undefined, `${bucket.childName} (iPasen)`);
    chat.notes.push({ type: "date", text: line });
  }

  return { ...summary, chats };
}
