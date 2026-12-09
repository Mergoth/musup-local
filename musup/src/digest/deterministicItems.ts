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

function isRussianLanguage(language: string): boolean {
  const lower = language.trim().toLowerCase();
  return lower.startsWith("ru") || lower.includes("рус");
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
// - drops grades & term grades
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
  const russian = isRussianLanguage(options.summaryLanguage ?? "Russian");
  const corpus = collectSummarySearchCorpus(summary);

  const chats: StructuredSummaryChat[] = summary.chats.map((chat) => ({
    ...chat,
    actionItems: [...chat.actionItems],
    notes: [...chat.notes],
    pictures: [...chat.pictures],
    ...(chat.documents ? { documents: [...chat.documents] } : {}),
  }));

  const findOrCreateChat = (chatJid: string, chatLabel: string): StructuredSummaryChat => {
    let chat = chats.find((c) => c.chatJid === chatJid || c.chatName === chatLabel);
    if (!chat) {
      chat = {
        chatJid,
        chatName: chatLabel,
        actionItems: [],
        notes: [],
        pictures: [],
      };
      chats.push(chat);
    } else if (!chat.chatJid) {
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

  for (const item of deterministicItems) {
    const kind = item.kind;
    // Drop raw grades and term grades from the digest.
    if (kind === "grade" || kind === "term_grade") continue;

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

  return { ...summary, chats };
}
