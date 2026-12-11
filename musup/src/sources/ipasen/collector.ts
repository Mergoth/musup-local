import crypto from "crypto";
import { appLogger } from "../../appLogger.js";
import {
  getSourceSeenEntry,
  getSourceSeenPayload,
  hasSourceSeen,
  markManySourceSeen,
  recordEvent,
} from "../../db/database.js";
import type { Source, SourceEmit, SourceHealth, SourceItem, SourceSyncStats } from "../types.js";
import {
  IpasenAttachmentTooLargeError,
  IpasenAuthError,
  IpasenClient,
  IpasenTwoFactorRequiredError,
  formatIsoDate,
  mergeMessageCopies,
  parseSpanishDate,
  redactIpasenSecrets,
  type IpasenActivityGrade,
  type IpasenTermGradePeriod,
} from "./client.js";
import { isMessageProcessed, markProcessed } from "../../digest/messageStore.js";
import { canRetryAttachmentDownload, ingestAttachment } from "../../media/mediaIngest.js";
import { getMediaItemsByParent, pinMediaOwners } from "../../media/mediaStore.js";
import {
  AttachmentTooLargeError,
  MAX_PICTURE_BYTES,
  attachmentMediaId,
} from "../../media/mediaTypes.js";
import { enqueueMedia } from "../../media/mediaWorker.js";
import {
  getIpasenAccount,
  getIpasenSettings,
  getLastIpasenSyncStats,
  listIpasenAccounts,
  resolveIpasenChildDisplay,
  saveLastIpasenSyncStats,
  updateIpasenAccountState,
  type IpasenAccountConfig,
  type IpasenCentreConfig,
  type IpasenChildConfig,
  type PublicIpasenAccount,
} from "./configStore.js";
import { createFileSessionStore, readIpasenCredentials } from "./credentialsStore.js";
import {
  CONTENT_DEDUPE_WINDOW_MS,
  filterAndDedupeEntries,
  formatIpasenSyncCounts,
  formatMessageText,
  threadForCentre,
  threadForMatches,
  type IpasenCollectedEntry,
} from "./itemFilter.js";

const SOURCE_ID = "ipasen" as const;
const FIRST_RUN_DAYS = 3;
const MESSAGE_LOOKBACK_DAYS = 14;
const AGENDA_DAYS_AHEAD = 14;

export type IpasenClientFactory = (accountId: string) => IpasenClient;

let clientFactory: IpasenClientFactory = (accountId) =>
  new IpasenClient({ store: createFileSessionStore(accountId) });

export function setIpasenClientFactory(factory: IpasenClientFactory): void {
  clientFactory = factory;
}

export function resetIpasenClientFactory(): void {
  clientFactory = (accountId) =>
    new IpasenClient({ store: createFileSessionStore(accountId) });
}

function sha1Short(input: unknown): string {
  return crypto.createHash("sha1").update(JSON.stringify(input)).digest("hex").slice(0, 16);
}

function addUtcDays(date: Date, days: number): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + days));
}

function utcDayStart(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function parseAuthorizationPeriodDate(period: string | undefined): Date | undefined {
  if (!period) return undefined;
  const matches = period.match(/\d{2}\/\d{2}\/\d{4}/g);
  if (!matches || matches.length === 0) return undefined;
  return parseSpanishDate(matches[matches.length - 1]);
}

function recordIpasenSyncRun(stats: SourceSyncStats, accountId?: string): void {
  saveLastIpasenSyncStats(stats);
  recordEvent(
    "info",
    "ipasen.sync",
    `iPasen sync: ${stats.emitted} collected, ${formatIpasenSyncCounts(stats)}`,
    {
      ...(accountId ? { accountId } : {}),
      emitted: stats.emitted,
      ignored: stats.ignored,
      ignoredByTopic: stats.ignoredByTopic,
      merged: stats.merged,
    },
  );
}

export function formatGradeValue(row: IpasenActivityGrade): string {
  const criteriaValues = row.criteriaGrades.map((c) => String(c.grade));
  if (row.grade !== undefined && row.grade !== null && String(row.grade) !== "") {
    if (criteriaValues.length > 0) {
      return `${row.grade} (criteria: ${criteriaValues.join(", ")})`;
    }
    return String(row.grade);
  }
  if (criteriaValues.length > 0) {
    return `criteria: ${criteriaValues.join(", ")}`;
  }
  return "";
}

function formatTermGradesDiff(
  period: IpasenTermGradePeriod,
  previous: Record<string, string> | undefined,
): string {
  if (!previous) {
    const list = period.grades.map((g) => `${g.subject} ${g.grade}`).join(", ");
    return `📘 ${period.term}: ${list}`;
  }

  const parts: string[] = [];
  for (const g of period.grades) {
    const oldVal = previous[g.subject];
    if (oldVal === undefined) {
      parts.push(`${g.subject} ${g.grade}`);
    } else if (oldVal !== g.grade) {
      parts.push(`${g.subject} changed ${oldVal} → ${g.grade}`);
    }
  }
  if (parts.length === 0) {
    const list = period.grades.map((g) => `${g.subject} ${g.grade}`).join(", ");
    return `📘 ${period.term}: ${list}`;
  }
  return `📘 ${period.term}: ${parts.join(", ")}`;
}

function formatErrorForEvent(accountId: string, err: unknown): string {
  const creds = readIpasenCredentials(accountId);
  const raw = err instanceof Error ? err.message : String(err);
  return redactIpasenSecrets(raw, [
    creds?.password,
    creds?.accessToken,
    creds?.trustedTwoFactorToken,
    creds?.pendingTwoFactorToken,
  ]);
}

export async function connectIpasenAccount(
  accountId: string,
  options: { code2fa?: string; trustDevice?: boolean } = {},
): Promise<
  | { ok: true; account: PublicIpasenAccount }
  | { ok: false; twoFactorRequired: true; sentTo?: string; message?: string; account: PublicIpasenAccount }
> {
  const existing = getIpasenAccount(accountId);
  if (!existing) throw new Error("iPasen account not found");

  const client = clientFactory(accountId);
  try {
    const loginResult = await client.login(options.code2fa ?? "", options.trustDevice ?? true);
    if (!loginResult.ok) {
      const updated = updateIpasenAccountState(accountId, {
        status: "needs_login",
        statusDetail: loginResult.sentTo
          ? `2FA code required (sent to ${loginResult.sentTo})`
          : "2FA code required",
        pendingTwoFactorSentTo: loginResult.sentTo ?? "phone/email",
      });
      recordEvent("info", "ipasen.2fa_required", "iPasen 2FA verification required", {
        accountId,
        sentTo: loginResult.sentTo,
      });
      return {
        ok: false,
        twoFactorRequired: true,
        sentTo: loginResult.sentTo,
        message: loginResult.message,
        account: updated,
      };
    }

    const discovered = await client.getChildrenWithCentres();
    const updated = updateIpasenAccountState(accountId, {
      status: "ok",
      statusDetail: "Connected",
      pendingTwoFactorSentTo: undefined,
      lastConnectedAt: new Date().toISOString(),
      discoveredChildren: discovered,
    });
    recordEvent("info", "ipasen.connected", "iPasen account connected", {
      accountId,
      children: updated.children.length,
    });
    return { ok: true, account: updated };
  } catch (err) {
    const message = formatErrorForEvent(accountId, err);
    const isAuth =
      err instanceof IpasenTwoFactorRequiredError || err instanceof IpasenAuthError;
    updateIpasenAccountState(accountId, {
      status: isAuth ? "needs_login" : "error",
      statusDetail: message,
      ...(err instanceof IpasenTwoFactorRequiredError
        ? { pendingTwoFactorSentTo: err.sentTo }
        : {}),
    });
    recordEvent("error", "ipasen.connect_failed", "iPasen connection failed", {
      accountId,
      error: message,
    });
    throw new Error(message);
  }
}

async function downloadMessageAttachments(
  client: IpasenClient,
  item: Pick<SourceItem, "id" | "threadId" | "attachments">,
): Promise<string[]> {
  const attachments = item.attachments;
  if (!attachments || attachments.length === 0) return [];

  const readyMediaIds: string[] = [];
  for (let i = 0; i < attachments.length; i += 1) {
    const attachment = attachments[i]!;
    if (!attachment.url) continue;
    const mediaId = attachmentMediaId(item.id, i);
    const ready = await ingestAttachment(
      {
        mediaId,
        parentMessageId: item.id,
        chatJid: item.threadId,
        fileName: attachment.name,
      },
      async (maxBytes) => {
        try {
          return await client.downloadAttachment(attachment.url!, { maxBytes });
        } catch (err) {
          if (err instanceof IpasenAttachmentTooLargeError) {
            throw new AttachmentTooLargeError(err.bytes, err.limit);
          }
          throw err;
        }
      },
      { maxBytes: MAX_PICTURE_BYTES },
    );
    if (ready) readyMediaIds.push(mediaId);
  }
  return readyMediaIds;
}

export type CollectIpasenOptions = {
  now?: Date;
  emit?: SourceEmit;
  onMediaReady?: (mediaId: string) => void;
  recordRunSummary?: boolean;
};

export type CollectIpasenResult = {
  items: SourceItem[];
  stats: SourceSyncStats;
};

export async function collectIpasenAccountWithStats(
  account: IpasenAccountConfig,
  options: CollectIpasenOptions = {},
): Promise<CollectIpasenResult | undefined> {
  if (!account.enabled) return undefined;

  // `child` is the display config (first enabled account tracking it) so labels match across accounts.
  const activeCentres: Array<{ child: IpasenChildConfig; centre: IpasenCentreConfig }> = [];
  const enrollmentNames = new Map<string, string>();
  const allAccounts = listIpasenAccounts();
  for (const child of account.children) {
    const displayChild = resolveIpasenChildDisplay(allAccounts, child);
    for (const centre of child.centres) {
      enrollmentNames.set(centre.enrollment, displayChild.displayName);
      if (child.enabled && centre.enabled) {
        activeCentres.push({ child: displayChild, centre });
      }
    }
  }

  if (activeCentres.length === 0) return undefined;

  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const today = utcDayStart(now);
  const firstRunCutoffDate = addUtcDays(today, -FIRST_RUN_DAYS);
  const messageLookbackCutoff = addUtcDays(today, -MESSAGE_LOOKBACK_DAYS);
  const baseTs = Math.floor(now.getTime() / 1000);
  let seq = 0;
  const nextTs = () => baseTs + Math.floor(seq++ / 1000);

  const entries: IpasenCollectedEntry[] = [];
  const retryAttachmentItems: Array<Pick<SourceItem, "id" | "threadId" | "attachments">> = [];
  const pendingSeen: Array<{ itemId: string; payload?: string; seenAt?: string }> = [];
  const firstRunProcessedIds: string[] = [];
  const pendingSeenKeys = new Set<string>();
  const pendingPayloads = new Map<string, string>();

  const isSeen = (key: string): boolean =>
    pendingSeenKeys.has(key) || hasSourceSeen(SOURCE_ID, key);
  const getSeenPayload = (key: string): string | undefined =>
    pendingPayloads.has(key) ? pendingPayloads.get(key) : getSourceSeenPayload(SOURCE_ID, key);
  const queueSeen = (itemId: string, payload?: string): void => {
    pendingSeenKeys.add(itemId);
    if (payload !== undefined) pendingPayloads.set(itemId, payload);
    pendingSeen.push({ itemId, payload, seenAt: nowIso });
  };
  const isContentKeyRecent = (contentKey: string): boolean => {
    const entry = getSourceSeenEntry(SOURCE_ID, contentKey);
    if (!entry) return false;
    const seenMs = Date.parse(entry.seenAt);
    return Number.isFinite(seenMs) && now.getTime() - seenMs <= CONTENT_DEDUPE_WINDOW_MS;
  };

  // Seen keys: school content is keyed by its own id (shared across accounts);
  // signatures and the account baseline are per guardian account.
  const accountKey = `account:${account.id}`;
  const schoolThreadId = "ipasen:school";
  const schoolThreadLabel = "School (iPasen)";
  const signatureThreadId = `ipasen:account:${account.id}:school`;
  const signatureThreadLabel = `School · ${account.label} (iPasen)`;
  const accountBaselineKey = `${accountKey}:baseline`;
  const isAccountFirstRun = !isSeen(accountBaselineKey);

  try {
    const client = clientFactory(account.id);
    // 1. Home screen: notices + signature inbox counter
    const home = await client.getHome();
    for (const notice of home.processes) {
      const seenKey = `notice:${notice.id}`;
      if (isSeen(seenKey)) continue;
      queueSeen(seenKey);

      const noticeDate =
        parseSpanishDate(notice.endDate) ?? parseSpanishDate(notice.date);
      if (isAccountFirstRun && (!noticeDate || noticeDate.getTime() < firstRunCutoffDate.getTime())) {
        firstRunProcessedIds.push(`ipasen:${seenKey}`);
        continue;
      }

      const textParts = [notice.title, notice.message, notice.text].filter(Boolean);
      entries.push({
        kind: "candidate",
        candidate: {
          item: {
            source: SOURCE_ID,
            id: `ipasen:${seenKey}`,
            threadId: schoolThreadId,
            threadLabel: schoolThreadLabel,
            timestamp: nextTs(),
            sender: "iPasen",
            kind: "notice",
            text: textParts.join("\n"),
            facts: { noticeId: notice.id, title: notice.title },
          },
          title: notice.title,
          bodyText: notice.text || notice.message || "",
          date: notice.date ?? notice.endDate,
          centres: [],
        },
      });
    }

    // 2. Pending signatures (info only; fallback to home counter on timeout/error)
    if (home.pendingSignaturesCount > 0) {
      try {
        const docs = await client.getPendingSignatures();
        for (const doc of docs) {
          const seenKey = `${accountKey}:sign:${doc.id}`;
          if (isSeen(seenKey)) continue;
          queueSeen(seenKey);

          const docDate = parseSpanishDate(doc.date);
          if (isAccountFirstRun && (!docDate || docDate.getTime() < firstRunCutoffDate.getTime())) {
            firstRunProcessedIds.push(`ipasen:${seenKey}`);
            continue;
          }

          entries.push({
            kind: "structured",
            item: {
              source: SOURCE_ID,
              id: `ipasen:${seenKey}`,
              threadId: signatureThreadId,
              threadLabel: signatureThreadLabel,
              timestamp: nextTs(),
              sender: doc.sentBy || "School",
              kind: "signature",
              text: `✍️ Document to sign (iPasen): "${doc.document}"${doc.sentBy ? ` from ${doc.sentBy}` : ""}`,
              facts: {
                signatureId: doc.id,
                document: doc.document,
                ...(doc.sentBy ? { sentBy: doc.sentBy } : {}),
              },
            },
          });
        }
      } catch (sigErr) {
        appLogger.warn("iPasen signature inbox failed, falling back to home counter", {
          accountId: account.id,
          error: formatErrorForEvent(account.id, sigErr),
        });
        const fallbackKey = `${accountKey}:signatures:${formatIsoDate(today)}:${home.pendingSignaturesCount}`;
        if (!isSeen(fallbackKey)) {
          queueSeen(fallbackKey);
          entries.push({
            kind: "structured",
            item: {
              source: SOURCE_ID,
              id: `ipasen:${fallbackKey}`,
              threadId: signatureThreadId,
              threadLabel: signatureThreadLabel,
              timestamp: nextTs(),
              sender: "iPasen",
              kind: "signature",
              text: `✍️ ${home.pendingSignaturesCount} document(s) pending signature in iPasen (inbox unavailable; check the app)`,
              facts: { pendingCount: home.pendingSignaturesCount, fallback: true },
            },
          });
        }
      }
    }

    // 3. Messages (merged per child, filtered to enabled children & centres, last 14 days on first run)
    const activeEnrollments = new Set(activeCentres.map((ac) => ac.centre.enrollment));
    const rawCopies: Array<Record<string, unknown>> = [];
    for (let page = 1; page <= 40; page += 1) {
      const batch = await client.getMessagesPage(page);
      if (batch.length === 0) break;
      rawCopies.push(...batch);

      const dated = batch
        .map((m) => parseSpanishDate(typeof m.date === "string" ? m.date : undefined))
        .filter((d): d is Date => Boolean(d));
      if (dated.length > 0 && dated.every((d) => d.getTime() < messageLookbackCutoff.getTime())) {
        break;
      }
    }

    const mergedMessages = mergeMessageCopies(rawCopies, enrollmentNames);
    for (const msg of mergedMessages) {
      const msgDate = parseSpanishDate(msg.date);
      if (msgDate && msgDate.getTime() < messageLookbackCutoff.getTime()) continue;

      const matching = activeCentres.filter((ac) =>
        msg.enrollments.includes(ac.centre.enrollment),
      );
      if (matching.length === 0) continue;

      const seenKey = `msg:${msg.id}`;
      const messageId = `ipasen:${seenKey}`;
      if (isSeen(seenKey)) {
        if (!isMessageProcessed(messageId)) {
          const existingMedia = getMediaItemsByParent(messageId);
          if (existingMedia.some((m) => canRetryAttachmentDownload(m))) {
            try {
              const full = await client.readMessage(msg.id, enrollmentNames);
              if (full.attachments.length > 0) {
                retryAttachmentItems.push({
                  id: messageId,
                  threadId: existingMedia[0]!.chatJid,
                  attachments: full.attachments,
                });
              }
            } catch (attErr) {
              appLogger.warn("iPasen attachment retry lookup failed", {
                accountId: account.id,
                messageId,
                error: formatErrorForEvent(account.id, attErr),
              });
            }
          }
        }
        continue;
      }

      if (isAccountFirstRun && msgDate && msgDate.getTime() < firstRunCutoffDate.getTime()) {
        queueSeen(seenKey);
        firstRunProcessedIds.push(messageId);
        continue;
      }

      let fullText = msg.text;
      let attachments: { name: string; url?: string }[] = [];
      if (msg.hasAttachments || !fullText) {
        try {
          const full = await client.readMessage(msg.id, enrollmentNames);
          if (full.text) fullText = full.text;
          attachments = full.attachments;
        } catch {
          // Keep preview text from comunicaciones if conversation lookup fails.
        }
      }

      const { threadId, threadLabel } = threadForMatches(matching);

      queueSeen(seenKey);
      const header = [msg.date ? `[${msg.date}]` : "", msg.subject].filter(Boolean).join(" ");
      const baseText = `${header ? `${header}\n` : ""}${fullText}`.trim();
      entries.push({
        kind: "candidate",
        candidate: {
          item: {
            source: SOURCE_ID,
            id: `ipasen:${seenKey}`,
            threadId,
            threadLabel,
            timestamp: nextTs(),
            sender: msg.from || "School",
            kind: "message",
            text: formatMessageText(baseText, attachments, msg.hasAttachments),
            attachments: attachments.length > 0 ? attachments : undefined,
            facts: {
              messageId: msg.id,
              ...(msg.date ? { date: msg.date } : {}),
              ...(msg.subject ? { subject: msg.subject } : {}),
              enrollments: msg.enrollments.filter((e) => activeEnrollments.has(e)).join(","),
            },
          },
          subject: msg.subject,
          title: msg.subject,
          bodyText: fullText,
          date: msg.date,
          baseText,
          hasAttachmentsFlag: msg.hasAttachments,
          centres: matching,
        },
      });
    }

    // 4. Per active centre: grades, new exams/activities, term grades, absences, authorizations
    for (const { child, centre } of activeCentres) {
      const { threadId, threadLabel } = threadForCentre(child, centre);
      const enrollmentKey = `enrollment:${centre.enrollment}`;
      const baselineKey = `${enrollmentKey}:baseline`;
      const isFirstRun = !isSeen(baselineKey);

      // 4a. Activity grades & ungraded exams/activities
      const activityGrades = await client.getActivityGrades(centre.enrollment);
      for (const row of activityGrades) {
        const isGraded =
          (row.grade !== undefined && row.grade !== null && String(row.grade) !== "") ||
          row.criteriaGrades.length > 0;
        const rowDate = parseSpanishDate(row.date);

        if (isGraded) {
          const entityKey = `${enrollmentKey}:grade_entity:${sha1Short([
            centre.enrollment,
            row.period,
            row.subject,
            row.activity,
            row.date ?? "",
          ])}`;
          const stateKey = `${enrollmentKey}:grade:${sha1Short([
            centre.enrollment,
            row.period,
            row.subject,
            row.activity,
            row.date ?? "",
            row.grade ?? null,
            row.criteriaGrades.map((c) => c.grade),
          ])}`;
          if (isSeen(stateKey)) continue;

          const currentVal = formatGradeValue(row);
          const prevVal = getSeenPayload(entityKey);
          queueSeen(stateKey);
          queueSeen(entityKey, currentVal);

          if (isFirstRun && !prevVal && rowDate && rowDate.getTime() < firstRunCutoffDate.getTime()) {
            firstRunProcessedIds.push(`ipasen:${stateKey}`);
            continue;
          }

          const changed = Boolean(prevVal && prevVal !== currentVal);
          const text = changed
            ? `📊 ${row.subject} — ${row.activity}: changed ${prevVal} → ${currentVal}${row.date ? ` (${row.date})` : ""}`
            : `📊 ${row.subject} — ${row.activity}: ${currentVal}${row.date ? ` (${row.date})` : ""}${row.comment ? ` — ${row.comment}` : ""}`;

          entries.push({
            kind: "structured",
            item: {
              source: SOURCE_ID,
              id: `ipasen:${stateKey}`,
              threadId,
              threadLabel,
              timestamp: nextTs(),
              sender: row.teacher,
              kind: "grade",
              text,
              facts: {
                enrollment: centre.enrollment,
                period: row.period,
                subject: row.subject,
                activity: row.activity,
                grade: currentVal,
                ...(changed && prevVal ? { previousGrade: prevVal } : {}),
                ...(row.date ? { date: row.date } : {}),
              },
            },
          });
        } else {
          const actKey = `${enrollmentKey}:activity:${sha1Short([
            centre.enrollment,
            row.period,
            row.subject,
            row.activity,
            row.date ?? "",
          ])}`;
          if (isSeen(actKey)) continue;
          queueSeen(actKey);

          if (isFirstRun && rowDate && rowDate.getTime() < firstRunCutoffDate.getTime()) {
            firstRunProcessedIds.push(`ipasen:${actKey}`);
            continue;
          }

          const label = row.type || "Assessed activity";
          entries.push({
            kind: "structured",
            item: {
              source: SOURCE_ID,
              id: `ipasen:${actKey}`,
              threadId,
              threadLabel,
              timestamp: nextTs(),
              sender: row.teacher,
              kind: "activity",
              text: `📝 ${label} ${row.subject}: ${row.activity}${row.date ? ` on ${row.date}` : ""}${row.teacher ? ` (${row.teacher})` : ""}`,
              facts: {
                enrollment: centre.enrollment,
                period: row.period,
                subject: row.subject,
                activity: row.activity,
                ...(row.date ? { date: row.date } : {}),
              },
            },
          });
        }
      }

      // 4b. Term grades
      const termPeriods = await client.getTermGrades(centre.enrollment);
      for (const period of termPeriods) {
        if (period.grades.length === 0) continue;
        const termEntityKey = `${enrollmentKey}:term_entity:${sha1Short([
          centre.enrollment,
          period.term,
        ])}`;
        const termStateKey = `${enrollmentKey}:term_grade:${sha1Short([
          centre.enrollment,
          period.term,
          period.grades,
        ])}`;
        if (isSeen(termStateKey)) continue;

        let previousMap: Record<string, string> | undefined;
        const rawPrev = getSeenPayload(termEntityKey);
        if (rawPrev) {
          try {
            previousMap = JSON.parse(rawPrev) as Record<string, string>;
          } catch {
            previousMap = undefined;
          }
        }

        const currentMap = Object.fromEntries(period.grades.map((g) => [g.subject, g.grade]));
        queueSeen(termStateKey);
        queueSeen(termEntityKey, JSON.stringify(currentMap));

        const periodDate =
          parseSpanishDate(period.dateFinish) ?? parseSpanishDate(period.dateStart);
        if (
          isFirstRun &&
          !previousMap &&
          (!periodDate || periodDate.getTime() < firstRunCutoffDate.getTime())
        ) {
          firstRunProcessedIds.push(`ipasen:${termStateKey}`);
          continue;
        }

        entries.push({
          kind: "structured",
          item: {
            source: SOURCE_ID,
            id: `ipasen:${termStateKey}`,
            threadId,
            threadLabel,
            timestamp: nextTs(),
            kind: "term_grade",
            text: formatTermGradesDiff(period, previousMap),
            facts: {
              enrollment: centre.enrollment,
              term: period.term,
              count: period.grades.length,
            },
          },
        });
      }

      // 4c. Absences & late arrivals
      const absences = await client.getAbsences(centre.enrollment);
      for (const abs of absences) {
        const absState = abs.late ? "R" : abs.justified ? "J" : "U";
        const absKey = `${enrollmentKey}:absence:${abs.code}:${absState}`;
        if (isSeen(absKey)) continue;
        queueSeen(absKey);

        const absDate = parseSpanishDate(abs.date);
        if (isFirstRun && absDate && absDate.getTime() < firstRunCutoffDate.getTime()) {
          firstRunProcessedIds.push(`ipasen:${absKey}`);
          continue;
        }

        const details = `${abs.date}${abs.section ? ` ${abs.section}` : ""}${abs.subject ? ` · ${abs.subject}` : ""}`;
        const statusText = abs.justified
          ? `justified${abs.motive ? ` (${abs.motive})` : ""}`
          : "not justified";
        const text = abs.late
          ? `⏰ Late arrival ${details}${abs.motive ? ` (${abs.motive})` : ""}`
          : `🚫 Absence ${details} — ${statusText}`;
        entries.push({
          kind: "structured",
          item: {
            source: SOURCE_ID,
            id: `ipasen:${absKey}`,
            threadId,
            threadLabel,
            timestamp: nextTs(),
            kind: "absence",
            text,
            facts: {
              enrollment: centre.enrollment,
              code: abs.code,
              date: abs.date,
              type: abs.type,
              justified: abs.justified,
              late: abs.late,
              ...(abs.subject ? { subject: abs.subject } : {}),
            },
          },
        });
      }

      // 4d. Pending authorizations (info only)
      const authorizations = await client.getAuthorizations(centre.enrollment);
      for (const auth of authorizations) {
        if (auth.signed) continue;
        const authKey = `${enrollmentKey}:auth:${auth.id}`;
        if (isSeen(authKey)) continue;
        queueSeen(authKey);

        const authDate = parseAuthorizationPeriodDate(auth.period);
        if (authDate && authDate.getTime() < today.getTime()) {
          firstRunProcessedIds.push(`ipasen:${authKey}`);
          continue;
        }
        if (isFirstRun && (!authDate || authDate.getTime() < firstRunCutoffDate.getTime())) {
          firstRunProcessedIds.push(`ipasen:${authKey}`);
          continue;
        }

        entries.push({
          kind: "candidate",
          candidate: {
            item: {
              source: SOURCE_ID,
              id: `ipasen:${authKey}`,
              threadId,
              threadLabel,
              timestamp: nextTs(),
              kind: "authorization",
              text: `📋 Authorization pending (iPasen): "${auth.activity}"${auth.period ? ` — ${auth.period}` : ""}${auth.hasCost ? " (has cost)" : ""}`,
              facts: {
                enrollment: centre.enrollment,
                authorizationId: auth.id,
                activity: auth.activity,
                hasCost: auth.hasCost,
              },
            },
            title: auth.activity,
            bodyText: "",
            date: auth.period,
            centres: [{ child, centre }],
          },
        });
      }

      if (isFirstRun) {
        queueSeen(baselineKey);
      }
    }

    // 5. Agenda events (next 14 days)
    const activeCentreByEnrollment = new Map(
      activeCentres.map((ac) => [ac.centre.enrollment, ac]),
    );
    try {
      const agendaEvents = await client.getAgenda(
        formatIsoDate(today),
        formatIsoDate(addUtcDays(today, AGENDA_DAYS_AHEAD)),
      );
      for (const ev of agendaEvents) {
        const matchedCentre = ev.enrollment
          ? activeCentreByEnrollment.get(ev.enrollment)
          : undefined;
        const { threadId, threadLabel } = matchedCentre
          ? threadForCentre(matchedCentre.child, matchedCentre.centre)
          : { threadId: schoolThreadId, threadLabel: schoolThreadLabel };
        const evHash = sha1Short([
          ev.initDate,
          ev.endDate ?? "",
          ev.initHour ?? "",
          ev.title,
        ]);
        const evKey = matchedCentre
          ? `enrollment:${matchedCentre.centre.enrollment}:event:${evHash}`
          : `event:${evHash}`;
        if (isSeen(evKey)) continue;
        queueSeen(evKey);

        const dateRange =
          ev.endDate && ev.endDate !== ev.initDate ? `${ev.initDate}–${ev.endDate}` : ev.initDate;
        const hours = ev.initHour
          ? ` ${ev.initHour}${ev.endHour ? `–${ev.endHour}` : ""}`
          : "";
        entries.push({
          kind: "candidate",
          candidate: {
            item: {
              source: SOURCE_ID,
              id: `ipasen:${evKey}`,
              threadId,
              threadLabel,
              timestamp: nextTs(),
              kind: "event",
              text: `📅 ${dateRange}${hours}: ${ev.title}${ev.category ? ` (${ev.category})` : ""}`,
              facts: {
                ...(matchedCentre ? { enrollment: matchedCentre.centre.enrollment } : {}),
                date: ev.initDate,
                title: ev.title,
                ...(ev.category ? { category: ev.category } : {}),
              },
            },
            title: ev.title,
            bodyText: "",
            date: ev.initDate,
            centres: matchedCentre ? [matchedCentre] : [],
          },
        });
      }
    } catch (agendaErr) {
      appLogger.warn("iPasen agenda fetch failed", {
        accountId: account.id,
        error: formatErrorForEvent(account.id, agendaErr),
      });
    }

    if (isAccountFirstRun) {
      queueSeen(accountBaselineKey);
    }

    const { ignoreTopics } = getIpasenSettings();
    const filtered = filterAndDedupeEntries(entries, {
      ignoreTopics,
      isContentKeyRecent,
    });
    const items = filtered.items;
    for (const contentKey of filtered.newContentKeys) {
      queueSeen(contentKey);
    }

    // Download new message attachments before emitting so a digest running in between
    // cannot send a message before its attachments are settled.
    const messageItemsWithAttachments = items.filter(
      (item) => item.kind === "message" && item.attachments && item.attachments.length > 0,
    );
    const readyMediaIds: string[] = [];
    const releasePinnedOwners = pinMediaOwners(messageItemsWithAttachments.map((item) => item.id));
    try {
      for (const item of messageItemsWithAttachments) {
        readyMediaIds.push(...(await downloadMessageAttachments(client, item)));
      }

      // Emit and persist items first; only mark seen keys once storage has succeeded.
      if (options.emit && items.length > 0) {
        options.emit(items);
      }
      if (firstRunProcessedIds.length > 0) {
        markProcessed(firstRunProcessedIds);
      }
      markManySourceSeen(SOURCE_ID, pendingSeen);
    } finally {
      releasePinnedOwners();
    }

    // Retry failed or stuck attachments for already-seen, not-yet-digested messages.
    for (const retryItem of retryAttachmentItems) {
      readyMediaIds.push(...(await downloadMessageAttachments(client, retryItem)));
    }

    if (options.onMediaReady) {
      for (const mediaId of readyMediaIds) options.onMediaReady(mediaId);
    }

    updateIpasenAccountState(account.id, {
      status: "ok",
      statusDetail: "Connected",
      pendingTwoFactorSentTo: undefined,
      lastSyncAt: nowIso,
    });

    const stats: SourceSyncStats = {
      at: nowIso,
      emitted: items.length,
      ignored: filtered.ignored,
      ignoredByTopic: filtered.ignoredByTopic,
      merged: filtered.merged,
    };
    if (options.recordRunSummary !== false) {
      recordIpasenSyncRun(stats, account.id);
    }
    return { items, stats };
  } catch (err) {
    const message = formatErrorForEvent(account.id, err);
    const isNeedsLogin =
      err instanceof IpasenTwoFactorRequiredError || err instanceof IpasenAuthError;
    updateIpasenAccountState(account.id, {
      status: isNeedsLogin ? "needs_login" : "error",
      statusDetail: message,
      ...(err instanceof IpasenTwoFactorRequiredError
        ? { pendingTwoFactorSentTo: err.sentTo }
        : {}),
    });
    recordEvent("error", "ipasen.collect_failed", "iPasen collection failed", {
      accountId: account.id,
      status: isNeedsLogin ? "needs_login" : "error",
      error: message,
    });
    return undefined;
  }
}

export async function collectIpasenAccount(
  account: IpasenAccountConfig,
  options: CollectIpasenOptions = {},
): Promise<SourceItem[]> {
  const result = await collectIpasenAccountWithStats(account, options);
  return result?.items ?? [];
}

export function getIpasenSourceHealth(): SourceHealth {
  const lastSync = getLastIpasenSyncStats();
  const extra = lastSync ? { lastSync } : {};
  const accounts = listIpasenAccounts().filter((a) => a.enabled);
  if (accounts.length === 0) {
    return { state: "needs_setup", detail: "No enabled iPasen accounts", ...extra };
  }

  const needsLogin = accounts.find((a) => a.status === "needs_login");
  if (needsLogin) {
    return {
      state: "needs_login",
      detail: `${needsLogin.label}: ${needsLogin.statusDetail || "Login or 2FA required"}`,
      ...extra,
    };
  }

  const errored = accounts.find((a) => a.status === "error");
  if (errored) {
    return {
      state: "error",
      detail: `${errored.label}: ${errored.statusDetail || "Error"}`,
      ...extra,
    };
  }

  const needsSetup = accounts.find((a) => a.status === "needs_setup");
  if (needsSetup) {
    return { state: "needs_setup", detail: `${needsSetup.label}: Not configured`, ...extra };
  }

  const lastSuccessAt = accounts
    .map((a) => a.lastSyncAt || a.lastConnectedAt)
    .filter((v): v is string => Boolean(v))
    .sort()
    .pop();

  return {
    state: "ok",
    detail: `${accounts.length} account(s) connected`,
    lastSuccessAt,
    ...extra,
  };
}

export const ipasenSource: Source = {
  id: SOURCE_ID,
  async start() {
    // Polled source: collection happens before each digest (or via manual sync).
  },
  async collect(emit) {
    const accounts = listIpasenAccounts().filter((a) => a.enabled);
    if (accounts.length === 0) return;

    let anyRan = false;
    const total: SourceSyncStats = {
      at: new Date().toISOString(),
      emitted: 0,
      ignored: 0,
      ignoredByTopic: {},
      merged: 0,
    };

    for (const account of accounts) {
      const result = await collectIpasenAccountWithStats(account, {
        emit,
        onMediaReady: enqueueMedia,
        recordRunSummary: false,
      });
      if (!result) continue;
      anyRan = true;
      total.at = result.stats.at;
      total.emitted += result.stats.emitted;
      total.ignored += result.stats.ignored;
      total.merged += result.stats.merged;
      for (const [topic, count] of Object.entries(result.stats.ignoredByTopic)) {
        total.ignoredByTopic[topic] = (total.ignoredByTopic[topic] ?? 0) + count;
      }
    }

    if (anyRan) {
      recordIpasenSyncRun(total);
    }
  },
  health: getIpasenSourceHealth,
};
