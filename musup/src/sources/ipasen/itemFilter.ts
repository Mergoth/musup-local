import crypto from "crypto";
import type {
  SourceAttachment,
  SourceItem,
  SourceItemFacts,
  SourceItemKind,
  SourceSyncStats,
} from "../types.js";
import { foldText, formatIsoDate, parseSpanishDate, stripHtmlToText } from "./client.js";
import type { IpasenCentreConfig, IpasenChildConfig } from "./configStore.js";

/** Free-text iPasen kinds eligible for topic filtering and content deduplication. */
export const FILTERABLE_IPASEN_KINDS = new Set<SourceItemKind>([
  "message",
  "notice",
  "event",
  "authorization",
]);

/** Window during which an already-emitted content key drops repeated copies on later syncs. */
export const CONTENT_DEDUPE_WINDOW_DAYS = 14;
export const CONTENT_DEDUPE_WINDOW_MS = CONTENT_DEDUPE_WINDOW_DAYS * 24 * 60 * 60 * 1000;

/**
 * Dedupe rule:
 * - Normalise text by stripping HTML, folding case & accents, dropping punctuation, and collapsing whitespace.
 * - If the normalised body (without "[date] subject" headers or attachment lines) has at least
 *   MIN_BODY_DEDUPE_CHARS characters, key by that normalised body so identical circulars collapse across
 *   messages, notices, children, centres, and parent accounts.
 * - Otherwise (short/empty bodies, agenda events, authorizations), key by kind group + normalised title +
 *   date + normalised body so short generic bodies like "Ver adjunto" do not collide across unrelated items.
 */
export const MIN_BODY_DEDUPE_CHARS = 20;

export type IpasenCentreMatch = {
  child: IpasenChildConfig;
  centre: IpasenCentreConfig;
};

export type IpasenFilterCandidate = {
  item: SourceItem;
  subject?: string;
  title?: string;
  bodyText: string;
  date?: string;
  baseText?: string;
  hasAttachmentsFlag?: boolean;
  centres: IpasenCentreMatch[];
};

export type IpasenCollectedEntry =
  | { kind: "structured"; item: SourceItem }
  | { kind: "candidate"; candidate: IpasenFilterCandidate };

export type IgnoreTopicMatcher = {
  topic: string;
  regex: RegExp;
};

function sha1Short(input: unknown): string {
  return crypto.createHash("sha1").update(JSON.stringify(input)).digest("hex").slice(0, 16);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function threadForCentre(
  child: IpasenChildConfig,
  centre: IpasenCentreConfig,
): { threadId: string; threadLabel: string } {
  const hasMultipleCentres = child.centres.length > 1;
  const suffix = hasMultipleCentres
    ? centre.schoolName || centre.unit || centre.course
    : centre.unit || centre.schoolName || centre.course;
  const labelCore = suffix ? `${child.displayName} · ${suffix}` : child.displayName;
  return {
    threadId: `ipasen:enrollment:${centre.enrollment}`,
    threadLabel: `${labelCore} (iPasen)`,
  };
}

export function threadForMatches(
  matches: readonly IpasenCentreMatch[],
): { threadId: string; threadLabel: string } {
  const uniqueMatches = [...new Map(matches.map((m) => [m.centre.enrollment, m])).values()];
  if (uniqueMatches.length === 0) {
    return { threadId: "ipasen:school", threadLabel: "School (iPasen)" };
  }
  if (uniqueMatches.length === 1) {
    return threadForCentre(uniqueMatches[0]!.child, uniqueMatches[0]!.centre);
  }
  const uniqueChildren = [...new Map(uniqueMatches.map((m) => [m.child.key, m.child])).values()];
  if (uniqueChildren.length === 1) {
    const onlyChild = uniqueChildren[0]!;
    return {
      threadId: `ipasen:child:${onlyChild.key}`,
      threadLabel: `${onlyChild.displayName} (iPasen)`,
    };
  }
  uniqueChildren.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const childKeys = uniqueChildren.map((c) => c.key).join("+");
  return {
    threadId: `ipasen:shared:${childKeys}`,
    threadLabel: `${uniqueChildren.map((c) => c.displayName).join(" & ")} (iPasen)`,
  };
}

export function formatMessageText(
  baseText: string,
  attachments: readonly SourceAttachment[] | undefined,
  hasAttachmentsFlag = false,
): string {
  const attachmentLine =
    attachments && attachments.length > 0
      ? `\n📎 ${attachments.map((a) => a.name).join(", ")}`
      : hasAttachmentsFlag
        ? "\n📎 (has attachments)"
        : "";
  return `${baseText}${attachmentLine}`.trim();
}

export function compileIgnoreTopicMatchers(topics: readonly string[]): IgnoreTopicMatcher[] {
  const matchers: IgnoreTopicMatcher[] = [];
  const seenFolded = new Set<string>();
  for (const raw of topics) {
    const topic = raw.trim();
    const folded = foldText(topic);
    if (!folded || seenFolded.has(folded)) continue;
    seenFolded.add(folded);

    const parts = folded.split(/\s+/).filter(Boolean).map(escapeRegExp);
    if (parts.length === 0) continue;
    // Unicode letter/digit lookarounds match whole words/phrases across accents and scripts.
    const pattern = `(?<![\\p{L}\\p{N}])${parts.join("\\s+")}(?![\\p{L}\\p{N}])`;
    matchers.push({ topic, regex: new RegExp(pattern, "u") });
  }
  return matchers;
}

export function findMatchingIgnoreTopic(
  candidate: IpasenFilterCandidate,
  matchers: readonly IgnoreTopicMatcher[],
): string | undefined {
  if (matchers.length === 0 || !FILTERABLE_IPASEN_KINDS.has(candidate.item.kind)) {
    return undefined;
  }

  const fields = [
    candidate.subject,
    candidate.title,
    candidate.item.sender,
    candidate.bodyText,
    candidate.item.text,
  ]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => foldText(v));

  for (const matcher of matchers) {
    if (fields.some((field) => matcher.regex.test(field))) {
      return matcher.topic;
    }
  }
  return undefined;
}

export function normalizeDedupeText(value: string): string {
  return foldText(stripHtmlToText(value))
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function normalizeDateKey(date: string): string {
  const parsed = parseSpanishDate(date);
  if (parsed) return formatIsoDate(parsed);
  return normalizeDedupeText(date);
}

export function buildContentDedupeKey(candidate: IpasenFilterCandidate): string | undefined {
  if (!FILTERABLE_IPASEN_KINDS.has(candidate.item.kind)) return undefined;

  const body = normalizeDedupeText(candidate.bodyText);
  if (body.length >= MIN_BODY_DEDUPE_CHARS) {
    return `content:text:${sha1Short(body)}`;
  }

  const title = normalizeDedupeText(candidate.title ?? candidate.subject ?? "");
  if (!title && !body) return undefined;

  const group =
    candidate.item.kind === "message" || candidate.item.kind === "notice"
      ? "circular"
      : candidate.item.kind;
  const dateKey = candidate.date ? normalizeDateKey(candidate.date) : "";
  return `content:short:${sha1Short([group, title, dateKey, body])}`;
}

function mergeAttachments(
  first: readonly SourceAttachment[] | undefined,
  second: readonly SourceAttachment[] | undefined,
): SourceAttachment[] | undefined {
  const byName = new Map<string, SourceAttachment>();
  for (const att of [...(first ?? []), ...(second ?? [])]) {
    const key = foldText(att.name);
    if (!key) continue;
    const prev = byName.get(key);
    if (!prev) {
      byName.set(key, { ...att });
    } else if (!prev.url && att.url) {
      byName.set(key, { ...prev, url: att.url });
    }
  }
  return byName.size > 0 ? [...byName.values()] : undefined;
}

function mergeCandidates(
  existing: IpasenFilterCandidate,
  incoming: IpasenFilterCandidate,
): IpasenFilterCandidate {
  const preferIncoming =
    (existing.item.kind === "notice" && incoming.item.kind === "message") ||
    (existing.item.kind === "message" &&
      incoming.item.kind === "message" &&
      (existing.item.attachments?.length ?? 0) === 0 &&
      (incoming.item.attachments?.length ?? 0) > 0);

  const primary = preferIncoming ? incoming : existing;
  const secondary = preferIncoming ? existing : incoming;

  const mergedCentres = [
    ...new Map(
      [...primary.centres, ...secondary.centres].map((m) => [m.centre.enrollment, m]),
    ).values(),
  ];
  const { threadId, threadLabel } = threadForMatches(mergedCentres);
  const mergedAttachments = mergeAttachments(primary.item.attachments, secondary.item.attachments);
  const hasAttachmentsFlag = Boolean(primary.hasAttachmentsFlag || secondary.hasAttachmentsFlag);

  let nextText = primary.item.text;
  if (primary.item.kind === "message") {
    const baseText = primary.baseText ?? primary.item.text;
    nextText = formatMessageText(baseText, mergedAttachments, hasAttachmentsFlag);
  }

  let nextFacts: SourceItemFacts | undefined = primary.item.facts
    ? { ...primary.item.facts }
    : undefined;
  if (mergedCentres.length > 0 && nextFacts) {
    if (primary.item.kind === "message") {
      nextFacts.enrollments = mergedCentres.map((m) => m.centre.enrollment).join(",");
    } else if (mergedCentres.length > 1) {
      delete nextFacts.enrollment;
      nextFacts.enrollments = mergedCentres.map((m) => m.centre.enrollment).join(",");
    }
  }

  return {
    ...primary,
    centres: mergedCentres,
    hasAttachmentsFlag,
    item: {
      ...primary.item,
      threadId,
      threadLabel,
      text: nextText,
      attachments: mergedAttachments,
      ...(nextFacts ? { facts: nextFacts } : {}),
    },
  };
}

export type FilterAndDedupeResult = {
  items: SourceItem[];
  newContentKeys: string[];
  ignored: number;
  ignoredByTopic: Record<string, number>;
  merged: number;
};

export function filterAndDedupeEntries(
  entries: readonly IpasenCollectedEntry[],
  options: {
    ignoreTopics: readonly string[];
    isContentKeyRecent: (contentKey: string) => boolean;
  },
): FilterAndDedupeResult {
  const matchers = compileIgnoreTopicMatchers(options.ignoreTopics);
  const output: Array<{ item: SourceItem; candidate?: IpasenFilterCandidate }> = [];
  const withinSyncIndex = new Map<string, number>();
  const newContentKeys: string[] = [];
  let ignored = 0;
  const ignoredByTopic: Record<string, number> = {};
  let merged = 0;

  for (const entry of entries) {
    if (entry.kind === "structured") {
      output.push({ item: entry.item });
      continue;
    }

    const { candidate } = entry;
    const matchedTopic = findMatchingIgnoreTopic(candidate, matchers);
    if (matchedTopic) {
      ignored += 1;
      ignoredByTopic[matchedTopic] = (ignoredByTopic[matchedTopic] ?? 0) + 1;
      continue;
    }

    const contentKey = buildContentDedupeKey(candidate);
    if (!contentKey) {
      output.push({ item: candidate.item, candidate });
      continue;
    }

    if (options.isContentKeyRecent(contentKey)) {
      merged += 1;
      continue;
    }

    const existingIdx = withinSyncIndex.get(contentKey);
    if (existingIdx !== undefined) {
      merged += 1;
      const mergedCandidate = mergeCandidates(output[existingIdx]!.candidate!, candidate);
      output[existingIdx] = { item: mergedCandidate.item, candidate: mergedCandidate };
      continue;
    }

    withinSyncIndex.set(contentKey, output.length);
    newContentKeys.push(contentKey);
    output.push({ item: candidate.item, candidate });
  }

  return {
    items: output.map((slot) => slot.item),
    newContentKeys,
    ignored,
    ignoredByTopic,
    merged,
  };
}

export function formatIpasenSyncCounts(
  stats: Pick<SourceSyncStats, "ignored" | "ignoredByTopic" | "merged">,
): string {
  const breakdown = Object.entries(stats.ignoredByTopic)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([topic, count]) => `${topic} ${count}`)
    .join(", ");
  const ignoredLabel = `${stats.ignored} ${stats.ignored === 1 ? "item" : "items"} ignored${
    breakdown ? ` (${breakdown})` : ""
  }`;
  return `${ignoredLabel}, ${stats.merged} merged`;
}
