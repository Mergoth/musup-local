import path from "path";
import type { WhatsappMessage } from "./types.js";

export type SummaryPicture = {
  messageId: string;
  caption: string;
};

// One request aimed at a fitting family member: who asked, who it applies to, audience, action, and why.
export type ActionItem = {
  requestedBy: string;
  appliesTo: string[];
  audience: string;
  action: string;
  why?: string;
  deadline?: string;
};

export type NoteType = "info" | "news" | "date";

export type SummaryNote = {
  type: NoteType;
  text: string;
  date?: string;
};

export type StructuredSummaryChat = {
  chatJid?: string;
  chatName: string;
  actionItems: ActionItem[];
  // Facts, news, or upcoming dates that ask nothing directly of the reader.
  notes: SummaryNote[];
  pictures: SummaryPicture[];
  documents?: SummaryPicture[];
};

export type SelectedPicture = SummaryPicture & { filePath: string };

export type SelectedMedia =
  | {
      kind: "picture";
      messageId: string;
      caption: string;
      filePath: string;
    }
  | {
      kind: "document";
      messageId: string;
      caption: string;
      filePath: string;
      fileName: string;
      mimeType: string;
    };

export type StructuredSummary = {
  // The verb between the requester and the action, e.g. "asks" / "просит".
  askedText: string;
  emptySummaryText: string;
  chats: StructuredSummaryChat[];
};

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function extractJsonObject(raw: string): string {
  const trimmed = raw.trim();
  const withoutFence = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const start = withoutFence.indexOf("{");
  const end = withoutFence.lastIndexOf("}");

  if (start === -1 || end === -1 || end <= start) {
    throw new Error("LLM returned no JSON object");
  }

  return withoutFence.slice(start, end + 1);
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function readIsoDate(value: unknown): string | undefined {
  const raw = readString(value);
  return ISO_DATE_RE.test(raw) ? raw : undefined;
}

// Models tend to add their own colon or brackets around these; the renderer adds them itself.
function readLabel(value: unknown): string {
  return readString(value)
    .replace(/[\s:：,]+$/u, "")
    .replace(/^\(([^()]*)\)$/su, "$1")
    .replace(/[\s:：,]+$/u, "")
    .trim();
}

// Strip trailing institutional role in brackets from iPasen sender names, e.g. "Name (Dirección)".
function readRequester(value: unknown): string {
  const cleaned = readLabel(value);
  const withoutTrailingRole = cleaned.replace(/\s+\([^()]{2,60}\)$/u, "").trim();
  return withoutTrailingRole || cleaned;
}

function readAppliesTo(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map(readString).filter(Boolean);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  return [];
}

// Action items require a non-empty appliesTo; items with empty appliesTo are dropped.
function readActionItems(value: unknown): ActionItem[] {
  if (!Array.isArray(value)) return [];
  const items: ActionItem[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const action = readString(raw.action);
    if (!action) continue;
    const appliesTo = readAppliesTo(raw.appliesTo);
    if (appliesTo.length === 0) continue;
    const why = readString(raw.why) || undefined;
    const deadline = readIsoDate(raw.deadline);
    items.push({
      requestedBy: readRequester(raw.requestedBy),
      appliesTo,
      audience: readLabel(raw.audience),
      action,
      ...(why ? { why } : {}),
      ...(deadline ? { deadline } : {}),
    });
  }
  return items;
}

function readNoteType(value: unknown): NoteType {
  if (value === "news" || value === "date") return value;
  return "info";
}

function readNotes(value: unknown): SummaryNote[] {
  if (!Array.isArray(value)) return [];
  const notes: SummaryNote[] = [];
  for (const entry of value) {
    if (typeof entry === "string") {
      const text = entry.trim();
      if (text) notes.push({ type: "info", text });
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const raw = entry as Record<string, unknown>;
    const text = readString(raw.text);
    if (!text) continue;
    const date = readIsoDate(raw.date);
    notes.push({
      type: readNoteType(raw.type),
      text,
      ...(date ? { date } : {}),
    });
  }
  return notes;
}

function readPictures(value: unknown): SummaryPicture[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .map((item) => ({ messageId: readString(item.messageId), caption: readString(item.caption) }))
    .filter((picture) => picture.messageId);
}

export function escapeTelegramHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function hasChatContent(chat: StructuredSummaryChat): boolean {
  return (
    chat.actionItems.length > 0 ||
    chat.notes.length > 0 ||
    chat.pictures.length > 0 ||
    (chat.documents?.length ?? 0) > 0
  );
}

export function parseStructuredSummary(raw: string): StructuredSummary {
  let parsed: unknown;

  try {
    parsed = JSON.parse(extractJsonObject(raw));
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    throw new Error(`LLM returned invalid structured summary: ${error.message}`);
  }

  if (!parsed || typeof parsed !== "object") {
    throw new Error("LLM returned invalid structured summary: root must be an object");
  }

  const root = parsed as Record<string, unknown>;
  const rawChats = Array.isArray(root.chats) ? root.chats : [];
  const chats = rawChats
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .map((item) => {
      const documents = readPictures(item.documents);
      return {
        chatJid: readString(item.chatJid) || undefined,
        chatName: readString(item.chatName) || readString(item.chatLabel) || "Unknown chat",
        actionItems: readActionItems(item.actionItems),
        notes: readNotes(item.notes),
        pictures: readPictures(item.pictures),
        ...(documents.length > 0 ? { documents } : {}),
      };
    })
    // A chat with nothing for the reader is not posted at all.
    .filter(hasChatContent);

  return {
    askedText: readLabel(root.askedText) || "asks",
    emptySummaryText: readString(root.emptySummaryText) || "No meaningful updates",
    chats,
  };
}

const MONTH_NAME_TO_NUMBER: Record<string, number> = {
  // Russian (genitive & nominative & short)
  янв: 1, января: 1, январь: 1,
  фев: 2, февраля: 2, февраль: 2,
  мар: 3, марта: 3, март: 3,
  апр: 4, апреля: 4, апрель: 4,
  май: 5, мая: 5,
  июн: 6, июня: 6, июнь: 6,
  июл: 7, июля: 7, июль: 7,
  авг: 8, августа: 8, август: 8,
  сен: 9, сент: 9, сентября: 9, сентябрь: 9,
  окт: 10, октября: 10, октябрь: 10,
  ноя: 11, нояб: 11, ноября: 11, ноябрь: 11,
  дек: 12, декабря: 12, декабрь: 12,
  // English
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
  // Spanish
  enero: 1, ene: 1,
  febrero: 2,
  marzo: 3,
  abril: 4,
  mayo: 5,
  junio: 6,
  julio: 7,
  agosto: 8, ago: 8,
  septiembre: 9,
  octubre: 10,
  noviembre: 11,
  diciembre: 12, dic: 12,
};

function makeIsoDate(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function inferYearForMonth(month: number, refDate: Date): number {
  const refYear = refDate.getUTCFullYear();
  const refMonth = refDate.getUTCMonth() + 1;
  if (refMonth >= 10 && month <= 2) return refYear + 1;
  if (refMonth <= 2 && month >= 10) return refYear - 1;
  return refYear;
}

export function extractSortDate(
  explicitDate: string | undefined,
  text: string,
  referenceDate: Date = new Date(),
): string | null {
  if (explicitDate && ISO_DATE_RE.test(explicitDate)) return explicitDate;

  const candidates: string[] = [];

  // YYYY-MM-DD
  for (const match of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) {
    const iso = makeIsoDate(Number(match[1]), Number(match[2]), Number(match[3]));
    if (iso) candidates.push(iso);
  }

  // DD.MM.YYYY or DD/MM/YYYY
  for (const match of text.matchAll(/\b(\d{1,2})[./](\d{1,2})[./](\d{4})\b/g)) {
    const iso = makeIsoDate(Number(match[3]), Number(match[2]), Number(match[1]));
    if (iso) candidates.push(iso);
  }

  // DD.MM or DD/MM (not followed by .YYYY or /YYYY or :MM)
  for (const match of text.matchAll(/(?<!\d)(\d{1,2})[./](\d{1,2})(?![./:\d])/g)) {
    const day = Number(match[1]);
    const month = Number(match[2]);
    const iso = makeIsoDate(inferYearForMonth(month, referenceDate), month, day);
    if (iso) candidates.push(iso);
  }

  // "9 декабря 2026", "11 дек", "15 de diciembre", "18 December"
  for (const match of text.matchAll(
    /(?<!\d)(\d{1,2})\s+(?:de\s+)?([a-zа-яё]+)\.?(?:\s+(?:de\s+)?(\d{4}))?/giu,
  )) {
    const month = MONTH_NAME_TO_NUMBER[match[2]!.toLowerCase()];
    if (!month) continue;
    const day = Number(match[1]);
    const year = match[3] ? Number(match[3]) : inferYearForMonth(month, referenceDate);
    const iso = makeIsoDate(year, month, day);
    if (iso) candidates.push(iso);
  }

  if (candidates.length === 0) return null;
  candidates.sort();
  return candidates[0]!;
}

const NO_DATE_SENTINEL = "9999-99-99";

export function sortSummaryByDeadline(
  summary: StructuredSummary,
  referenceDate: Date = new Date(),
): StructuredSummary {
  const todayIso = makeIsoDate(
    referenceDate.getUTCFullYear(),
    referenceDate.getUTCMonth() + 1,
    referenceDate.getUTCDate(),
  );

  const chatsWithKeys = summary.chats.map((chat, chatIdx) => {
    const sortedActions = chat.actionItems
      .map((item, idx) => ({
        item,
        idx,
        key: extractSortDate(item.deadline, item.action, referenceDate) ?? NO_DATE_SENTINEL,
      }))
      .sort((a, b) => a.key.localeCompare(b.key) || a.idx - b.idx);

    const sortedNotes = chat.notes
      .map((note, idx) => ({
        note,
        idx,
        // Grade summary lines contain decimal scores (e.g. 8.6, 5.3), not DD.MM dates.
        key: note.text.startsWith("📊")
          ? NO_DATE_SENTINEL
          : extractSortDate(note.date, note.text, referenceDate) ?? NO_DATE_SENTINEL,
      }))
      .sort((a, b) => a.key.localeCompare(b.key) || a.idx - b.idx);

    // Ignore past informational note dates when ordering chats so today's deadlines always come first.
    const upcomingKeys = [
      ...sortedActions.map((x) => x.key),
      ...sortedNotes.map((x) => x.key),
    ].filter((k) => k !== NO_DATE_SENTINEL && (!todayIso || k >= todayIso));
    const earliest = upcomingKeys.sort()[0] ?? NO_DATE_SENTINEL;

    return {
      chat: {
        ...chat,
        actionItems: sortedActions.map((x) => x.item),
        notes: sortedNotes.map((x) => x.note),
      },
      chatIdx,
      earliest,
      hasActions: sortedActions.length > 0 ? 0 : 1,
    };
  });

  chatsWithKeys.sort(
    (a, b) =>
      a.earliest.localeCompare(b.earliest) ||
      a.hasActions - b.hasActions ||
      a.chatIdx - b.chatIdx,
  );

  return {
    ...summary,
    chats: chatsWithKeys.map((entry) => entry.chat),
  };
}

const DEDUPE_STOPWORDS = new Set([
  "разрешение", "подписать", "заполнить", "оформить", "оплатить", "отправить",
  "сообщение", "ipasen", "участие", "экскурсию", "экскурсия", "поездку", "поездка",
  "ребенка", "ребёнка", "школу", "школы", "бесплатно", "класс", "ученики",
  "autorizacion", "salida", "visita", "actividad", "clase", "alumnos", "familia",
  "familias", "permiso", "firmar", "pagar", "traer", "llevar",
]);

export function extractDistinctiveTokens(text: string): Set<string> {
  const folded = text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const tokens = folded.match(/[\p{L}\p{N}]{4,}/gu) ?? [];
  return new Set(tokens.filter((t) => !DEDUPE_STOPWORDS.has(t) && !/^\d+$/.test(t)));
}

function isIpasenChat(chat: StructuredSummaryChat): boolean {
  return Boolean(chat.chatJid?.startsWith("ipasen:") || chat.chatName.includes("(iPasen)"));
}

// Removes WhatsApp action items that duplicate an iPasen action item for the same event/deadline.
export function dedupeCrossSourceActions(
  summary: StructuredSummary,
  referenceDate: Date = new Date(),
): StructuredSummary {
  const ipasenActions = summary.chats
    .filter(isIpasenChat)
    .flatMap((chat) =>
      chat.actionItems.map((item) => ({
        date: extractSortDate(item.deadline, item.action, referenceDate),
        tokens: extractDistinctiveTokens(`${item.action} ${item.why ?? ""} ${item.audience}`),
      })),
    );

  if (ipasenActions.length === 0) return summary;

  const chats = summary.chats
    .map((chat) => {
      if (isIpasenChat(chat)) return chat;
      const actionItems = chat.actionItems.filter((item) => {
        const waDate = extractSortDate(item.deadline, item.action, referenceDate);
        const waTokens = extractDistinctiveTokens(`${item.action} ${item.why ?? ""} ${item.audience}`);
        if (waTokens.size === 0) return true;

        const isDuplicate = ipasenActions.some((ip) => {
          if (waDate && ip.date && waDate !== ip.date) return false;
          let shared = 0;
          for (const token of waTokens) {
            if (ip.tokens.has(token)) shared += 1;
          }
          return shared >= 2;
        });
        return !isDuplicate;
      });
      return { ...chat, actionItems };
    })
    .filter(hasChatContent);

  return { ...summary, chats };
}

function renderActionItem(item: ActionItem, askedText: string): string {
  const action = escapeTelegramHtml(item.action);
  const audience = escapeTelegramHtml(item.audience);
  const why =
    item.why && !item.action.toLowerCase().includes(item.why.toLowerCase())
      ? ` — ${escapeTelegramHtml(item.why)}`
      : "";
  if (!item.requestedBy) return `✅ ${audience ? `${audience}: ` : ""}${action}${why}`;
  const requester = `<b>${escapeTelegramHtml(item.requestedBy)}</b> ${escapeTelegramHtml(askedText)}`;
  return `✅ ${requester}${audience ? ` (${audience})` : ""}: ${action}${why}`;
}

const LEADING_ICON_RE = /^(?:📅|📋|✍️|⏰|🚫|📊|📰|ℹ️)/u;

function renderNote(note: SummaryNote): string {
  const escaped = escapeTelegramHtml(note.text);
  if (note.type === "news") return `📰 ${escaped}`;
  if (note.type === "date") {
    return LEADING_ICON_RE.test(note.text) ? escaped : `📅 ${escaped}`;
  }
  return `ℹ️ ${escaped}`;
}

export function renderChatBlock(chat: StructuredSummaryChat, askedText: string): string {
  return [
    `<b>${escapeTelegramHtml(chat.chatName)}</b>`,
    ...chat.actionItems.map((item) => renderActionItem(item, askedText)),
    ...chat.notes.map(renderNote),
  ].join("\n");
}

// Used for the summaries journal; with no chats nothing is delivered.
export function renderStructuredSummary(summary: StructuredSummary): string {
  if (summary.chats.length === 0) {
    return escapeTelegramHtml(summary.emptySummaryText);
  }

  return summary.chats
    .map((chat) => renderChatBlock(chat, summary.askedText))
    .join("\n\n");
}

function matchesChat(chat: StructuredSummaryChat, message: WhatsappMessage): boolean {
  if (chat.chatJid && message.chatJid === chat.chatJid) return true;
  if (!chat.chatJid || chat.chatJid === chat.chatName) {
    return message.chatLabel === chat.chatName;
  }
  return false;
}

// The model may only pick real, still-stored pictures or PDF documents from the chat it is summarising.
export function selectMedia(
  chat: StructuredSummaryChat,
  sendable: Map<string, WhatsappMessage>,
): SelectedMedia[] {
  const byMediaId = new Map<
    string,
    {
      kind: "picture" | "document";
      filePath: string;
      fileName?: string;
      mimeType?: string;
    }
  >();

  for (const message of sendable.values()) {
    if (!matchesChat(chat, message)) continue;
    if (message.sendablePicture && message.pictureFilePath) {
      byMediaId.set(message.messageId, {
        kind: "picture",
        filePath: message.pictureFilePath,
      });
    }
    for (const att of message.sendableAttachments ?? []) {
      byMediaId.set(att.mediaId, {
        kind: att.kind,
        filePath: att.filePath,
        fileName: att.fileName,
        mimeType: att.mimeType,
      });
    }
  }

  const selected: SelectedMedia[] = [];
  const seen = new Set<string>();
  const refs = [...chat.pictures, ...(chat.documents ?? [])];

  for (const ref of refs) {
    if (seen.has(ref.messageId)) continue;
    const entry = byMediaId.get(ref.messageId);
    if (!entry) continue;

    seen.add(ref.messageId);
    if (entry.kind === "document") {
      selected.push({
        kind: "document",
        messageId: ref.messageId,
        caption: ref.caption,
        filePath: entry.filePath,
        fileName: entry.fileName || path.basename(entry.filePath),
        mimeType: entry.mimeType || "application/pdf",
      });
    } else {
      selected.push({
        kind: "picture",
        messageId: ref.messageId,
        caption: ref.caption,
        filePath: entry.filePath,
      });
    }
  }

  return selected;
}

// The model may only pick real, still-stored pictures from the chat it is summarising.
export function selectPictures(
  chat: StructuredSummaryChat,
  sendable: Map<string, WhatsappMessage>,
): SelectedPicture[] {
  return selectMedia(chat, sendable)
    .filter((item): item is Extract<SelectedMedia, { kind: "picture" }> => item.kind === "picture")
    .map(({ messageId, caption, filePath }) => ({ messageId, caption, filePath }));
}
