import type { WhatsappMessage } from "./types.js";
import type { DigestPrompt } from "./llmClient.js";
import { getPromptTemplate } from "./promptTemplates.js";
import { getChatName, getSettings } from "../db/database.js";
import { config } from "../config.js";
import {
  formatFamilyProfileForPrompt,
  getFamilyMemberNames,
  type FamilyProfile,
} from "../familyProfile.js";
import { decodeHtmlEntities, stripDecorativePictureText } from "../textClean.js";

function buildStructuredOutputContract(memberNames: string[]): string {
  const appliesToHint =
    memberNames.length > 0
      ? `non-empty array chosen from ${[...memberNames, "family"].map((n) => `"${n}"`).join(", ")} — ONLY members the Family profile says it fits; never empty for an action item`
      : 'non-empty array of family member names or ["family"] — never empty for an action item';

  return `
Return only valid JSON. Do not wrap it in Markdown or code fences.

Use exactly this JSON shape:
{
  "emptySummaryText": "short no-updates sentence in the requested language",
  "askedText": "one word for 'asks' in the requested language, present tense, gender-neutral if possible, no punctuation (Russian: просит)",
  "chats": [
    {
      "chatName": "exact chat name from the ### header",
      "actionItems": [
        {
          "requestedBy": "sender name as written, without role in brackets (e.g. 'Martín Muñoz, Manuel', not '(Dirección)'), or empty if unknown",
          "appliesTo": ["${appliesToHint}"],
          "audience": "who exactly if narrower than the whole chat (e.g. '2°E, 8:30–11:30' or 'only black belts'), no outer brackets, else empty",
          "deadline": "YYYY-MM-DD of the soonest deadline or event date, or empty string if none",
          "action": "deadline/date first in natural format (e.g. 'До 11.12.2026'), then verb-first concrete action: time, place, address, amount, what to bring/do",
          "why": "short reason or purpose in one clause if the message gives one, else empty"
        }
      ],
      "notes": [
        {
          "type": "news or info",
          "date": "YYYY-MM-DD if tied to a date, else empty",
          "text": "one concise line in the requested language; for news/announcements (including partly relevant ones like a meeting for another group), state who it is for AND its reason/topic in one short clause"
        }
      ],
      "pictures": [{ "messageId": "id from [sendable picture id=...] in this chat", "caption": "short label in the requested language" }],
      "documents": [{ "messageId": "id from [sendable document id=...] in this chat", "caption": "short label in the requested language" }]
    }
  ]
}

Rules:
- All text values must be written in the requested summary language except proper names, sender names, chat names, and quoted titles.
- NEVER put a request in actionItems if it targets a group, day, age or class that does not fit anyone in the Family profile. If an action item has no fitting member, do not emit it in actionItems (if the message still has relevant club/school news or a partly-relevant announcement, put that in notes with type "news" and keep the reason/topic in one short clause).
- Each fact appears ONCE across ALL chats: if the same trip, payment, authorization or deadline appears in both a WhatsApp group and an iPasen chat, put it ONLY in the iPasen chat (merging any extra details) and omit it from the WhatsApp chat.
- "notes" type "news" is for club/school announcements, published lists, schedule changes, or partly-relevant notices (always keeping who it is for and why). "notes" type "info" is for dated school events, holiday dates, and grade release dates. Merge notes of one school into at most 3–4 short lines.
- Check [pdf] and [picture] attachment text carefully: key dates and events are often only inside PDF attachments.
- "pictures" and "documents" may ONLY reference IDs explicitly tagged with [sendable picture id=...] or [sendable document id=...] in that chat. Use empty arrays when none are needed.
- Omit chats that have no actionItems, no notes, and no media.
`.trim();
}

// Bare numbers are what a chat name falls back to when WhatsApp gave nothing better.
function isReadableName(name: string | undefined): name is string {
  return Boolean(name && name.trim() && !/^\+?\d+$/.test(name.trim()));
}

function phoneNumber(jid: string | undefined): string | undefined {
  const match = jid?.match(/^(\d+)(?::\d+)?@s\.whatsapp\.net$/);
  return match ? `+${match[1]}` : undefined;
}

export function senderLabel(
  message: WhatsappMessage,
  lookupContactName: (jid: string) => string | undefined = () => undefined,
): string {
  if (message.fromMe) return "Me";
  if (isReadableName(message.senderName)) return message.senderName;
  const contactName = message.senderJid ? lookupContactName(message.senderJid) : undefined;
  if (isReadableName(contactName)) return contactName;
  return phoneNumber(message.senderJid) || "Unknown sender";
}

export function formatTodayLabel(date: Date, timeZone: string): string {
  try {
    const dateParts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(date);
    const weekday = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "long",
    }).format(date);
    return `${dateParts} (${weekday}), ${timeZone}`;
  } catch {
    const isoDate = date.toISOString().slice(0, 10);
    const weekday = new Intl.DateTimeFormat("en-US", {
      timeZone: "UTC",
      weekday: "long",
    }).format(date);
    return `${isoDate} (${weekday}), UTC`;
  }
}

function formatMessageTimestamp(timestampSeconds: number, timeZone: string): string {
  const date = new Date(timestampSeconds * 1000);
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      })
        .formatToParts(date)
        .map((p) => [p.type, p.value]),
    );
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
  } catch {
    return date.toISOString().slice(0, 16).replace("T", " ");
  }
}

function formatSendableTags(message: WhatsappMessage): string[] {
  const tags: string[] = [];
  if (message.sendablePicture) {
    tags.push(`[sendable picture id=${message.messageId}]`);
  }
  if (message.sendableAttachments && message.sendableAttachments.length > 0) {
    for (const att of message.sendableAttachments) {
      const namePart = att.fileName ? ` name=${att.fileName}` : "";
      tags.push(`[sendable ${att.kind} id=${att.mediaId}${namePart}]`);
    }
  }
  return tags;
}

export function cleanMessageText(text: string): string {
  return stripDecorativePictureText(decodeHtmlEntities(text));
}

// Compact transcript: no messageIds/senderJids/chatJids (except sendable media tags when needed),
// HTML entities decoded, decorative picture OCR dropped, timestamps formatted in the user's timezone.
export function buildCompactTranscript(
  messages: WhatsappMessage[],
  timeZone: string,
  lookupContactName: (jid: string) => string | undefined = () => undefined,
): string {
  const grouped = new Map<string, WhatsappMessage[]>();

  for (const message of messages) {
    const existing = grouped.get(message.chatJid) || [];
    existing.push(message);
    grouped.set(message.chatJid, existing);
  }

  const chatBlocks: string[] = [];

  for (const chatMessages of grouped.values()) {
    const first = chatMessages[0];
    if (!first) continue;
    const chatLabel = first.chatLabel || "Unknown chat";
    const lines: string[] = [];

    for (const message of chatMessages) {
      const cleaned = cleanMessageText(message.text);
      const sendableTags = formatSendableTags(message);
      if (!cleaned && sendableTags.length === 0) continue;

      const ts = formatMessageTimestamp(message.timestamp, timeZone);
      const sender = senderLabel(message, lookupContactName);
      const bodyParts = [cleaned, ...sendableTags].filter(Boolean);
      lines.push(`[${ts}] ${sender}: ${bodyParts.join("\n")}`);
    }

    if (lines.length > 0) {
      chatBlocks.push(`### ${chatLabel}\n${lines.join("\n\n")}`);
    }
  }

  return chatBlocks.join("\n\n");
}

export type BuildPromptOptions = {
  familyProfile?: FamilyProfile;
  summaryLanguage?: string;
  timeZone?: string;
  lookupContactName?: (jid: string) => string | undefined;
};

export function buildDigestPrompt(
  messages: WhatsappMessage[],
  _from: Date,
  to: Date,
  options: BuildPromptOptions = {},
): DigestPrompt {
  const { sections } = getPromptTemplate();
  const settings = getSettings();
  const summaryLanguage = options.summaryLanguage ?? (settings.summaryLanguage || "Russian");
  const timeZone = options.timeZone ?? (settings.digestTimezone || config.digestTimezone);
  const familyProfile = options.familyProfile ?? settings.familyProfile;
  const lookupContact = options.lookupContactName ?? getChatName;

  const today = formatTodayLabel(to, timeZone);
  const renderSection = (value: string): string =>
    value.replaceAll("{{summaryLanguage}}", summaryLanguage).replaceAll("{{today}}", today);

  const systemParts = [
    renderSection(sections.instructions),
    renderSection(sections.outputFormat),
    renderSection(sections.perChatTemplate),
  ].filter((part) => part.trim().length > 0);

  if (!systemParts.join("\n").includes(today)) {
    systemParts.push(`Today is ${today}.`);
  }

  const profileBlock = formatFamilyProfileForPrompt(familyProfile);
  const transcript = buildCompactTranscript(messages, timeZone, lookupContact);
  const contract = buildStructuredOutputContract(getFamilyMemberNames(familyProfile));

  const user = [
    profileBlock,
    "iPasen chat names start with the child's name.",
    `Today is ${today}. Summary language: ${summaryLanguage}.`,
    `${renderSection(sections.transcriptIntro)} (times in ${timeZone}):`,
    transcript,
    "Internal structured response contract:",
    contract,
  ]
    .filter((part) => part.trim().length > 0)
    .join("\n\n");

  return {
    system: systemParts.join("\n\n"),
    user,
  };
}

export function buildPrompt(
  messages: WhatsappMessage[],
  from: Date,
  to: Date,
  options: BuildPromptOptions = {},
): string {
  const { system, user } = buildDigestPrompt(messages, from, to, options);
  return `${system}\n\n${user}`.trim();
}
