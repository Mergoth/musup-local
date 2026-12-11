import path from "path";
import { fileURLToPath } from "url";
import { getSettings, initDatabase } from "../../db/database.js";
import {
  detectGradeLanguage,
  formatAverageOneDecimal,
  formatGradeScore,
  parseNumericGrade,
  pluralRu,
  type GradeLanguage,
} from "../../digest/deterministicItems.js";
import { escapeTelegramHtml } from "../../digest/structuredSummary.js";
import { sendTelegramMessageWithConfig } from "../../digest/telegramClient.js";
import {
  foldText,
  IpasenClient,
  type IpasenActivityGrade,
  type IpasenSessionState,
  type IpasenSessionStore,
  type IpasenTermGradePeriod,
} from "./client.js";
import { formatGradeValue } from "./collector.js";
import {
  listIpasenAccounts,
  resolveIpasenChildDisplay,
  type IpasenCentreConfig,
  type IpasenChildConfig,
} from "./configStore.js";
import { readIpasenCredentials } from "./credentialsStore.js";
import { threadForCentre } from "./itemFilter.js";

export type CatchupGradeEntry = {
  period: string;
  subject: string;
  score: string;
  date?: string;
};

export type CatchupChildGrades = {
  childName: string;
  chatLabel: string;
  periodCounts: Record<string, number>;
  activityGrades: CatchupGradeEntry[];
  termGrades: IpasenTermGradePeriod[];
};

export type CatchupCliOptions = {
  child?: string;
  terms: string[];
  label?: string;
  language?: string;
  dryRun: boolean;
  help: boolean;
};

export type RunGradesCatchupOptions = {
  child?: string;
  terms?: string[];
  label?: string;
  summaryLanguage?: string;
  dryRun?: boolean;
  clientFactory?: (accountId: string) => IpasenClient;
  sendText?: (html: string) => Promise<void>;
};

export type CatchupChildResult = {
  childName: string;
  chatLabel: string;
  totalGrades: number;
  periodCounts: Record<string, number>;
  html: string;
};

function createReadOnlySessionStore(accountId: string): IpasenSessionStore {
  const initial = readIpasenCredentials(accountId);
  let state: IpasenSessionState | undefined = initial ? { ...initial } : undefined;
  return {
    load: () => (state ? { ...state } : undefined),
    save: (patch) => {
      if (!state) return;
      state = { ...state, ...patch };
    },
  };
}

export function createReadOnlyIpasenClient(accountId: string): IpasenClient {
  return new IpasenClient({ store: createReadOnlySessionStore(accountId) });
}

export function parseCatchupCliArgs(argv: readonly string[]): CatchupCliOptions {
  const options: CatchupCliOptions = {
    terms: [],
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    if (arg === "--child" || arg === "--term" || arg === "--label" || arg === "--language") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw new Error(`Missing value for ${arg}`);
      }
      i += 1;
      if (arg === "--child") {
        options.child = value.trim();
      } else if (arg === "--term") {
        const parts = value
          .split(",")
          .map((p) => p.trim())
          .filter(Boolean);
        options.terms.push(...parts);
      } else if (arg === "--label") {
        options.label = value.trim();
      } else if (arg === "--language") {
        options.language = value.trim();
      }
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  return options;
}

export function filterCatchupGrades(
  activityRows: readonly IpasenActivityGrade[],
  termPeriods: readonly IpasenTermGradePeriod[],
  terms: readonly string[] = [],
): {
  periodCounts: Record<string, number>;
  activityGrades: CatchupGradeEntry[];
  termGrades: IpasenTermGradePeriod[];
} {
  const periodCounts: Record<string, number> = {};
  const foldedTerms = new Set(terms.map(foldText).filter(Boolean));
  const activityGrades: CatchupGradeEntry[] = [];

  for (const row of activityRows) {
    const raw = formatGradeValue(row);
    if (!raw) continue;
    const score = formatGradeScore(raw);
    const subject = row.subject.trim();
    if (!score || !subject) continue;

    const period = row.period.trim();
    const periodKey = period || "(unspecified)";
    periodCounts[periodKey] = (periodCounts[periodKey] ?? 0) + 1;

    if (foldedTerms.size > 0 && !foldedTerms.has(foldText(period))) continue;

    activityGrades.push({
      period,
      subject,
      score,
      ...(row.date ? { date: row.date } : {}),
    });
  }

  const termGrades = termPeriods.filter((period) => {
    if (period.grades.length === 0) return false;
    if (foldedTerms.size === 0) return true;
    return foldedTerms.has(foldText(period.term));
  });

  return { periodCounts, activityGrades, termGrades };
}

function formatCatchupHeading(
  childName: string,
  totalCount: number,
  label: string | undefined,
  lang: GradeLanguage,
): string {
  const labelPart = label ? `, ${label}` : "";
  if (lang === "ru") {
    const countText = `${totalCount} ${pluralRu(totalCount, "оценка", "оценки", "оценок")}`;
    return `📊 ${childName} — оценки на данный момент${labelPart} (${countText}):`;
  }
  if (lang === "es") {
    const countText = `${totalCount} ${totalCount === 1 ? "nota" : "notas"}`;
    return `📊 ${childName} — notas hasta ahora${labelPart} (${countText}):`;
  }
  const countText = `${totalCount} ${totalCount === 1 ? "grade" : "grades"}`;
  return `📊 ${childName} — grades so far${labelPart} (${countText}):`;
}

function formatSubjectAverageSuffix(scores: readonly string[], lang: GradeLanguage): string {
  if (scores.length < 2) return "";
  const nums = scores.map(parseNumericGrade);
  if (!nums.every((n): n is number => n !== null)) return "";
  const avg = formatAverageOneDecimal(nums);
  if (lang === "ru") return ` (ср. ${avg})`;
  if (lang === "es") return ` (media ${avg})`;
  return ` (avg ${avg})`;
}

export function formatGradesCatchupMessage(
  data: CatchupChildGrades,
  options: { label?: string; summaryLanguage: string },
): string | null {
  const termCount = data.termGrades.reduce((sum, p) => sum + p.grades.length, 0);
  const totalCount = data.activityGrades.length + termCount;
  if (totalCount === 0) return null;

  const lang = detectGradeLanguage(options.summaryLanguage);
  const bySubject = new Map<string, string[]>();
  for (const entry of data.activityGrades) {
    const list = bySubject.get(entry.subject);
    if (list) list.push(entry.score);
    else bySubject.set(entry.subject, [entry.score]);
  }

  const lines: string[] = [
    `<b>${escapeTelegramHtml(data.chatLabel)}</b>`,
    escapeTelegramHtml(formatCatchupHeading(data.childName, totalCount, options.label, lang)),
  ];

  for (const [subject, scores] of bySubject.entries()) {
    const avgSuffix = formatSubjectAverageSuffix(scores, lang);
    lines.push(escapeTelegramHtml(`• ${subject}: ${scores.join(", ")}${avgSuffix}`));
  }

  for (const period of data.termGrades) {
    const entries = period.grades.map((g) => `${g.subject} ${formatGradeScore(g.grade) || g.grade}`);
    const prefix = period.term ? `${period.term}: ` : "";
    lines.push(escapeTelegramHtml(`• ${prefix}${entries.join(", ")}`));
  }

  return lines.join("\n");
}

function matchesChildFilter(child: IpasenChildConfig, filter: string): boolean {
  const needle = foldText(filter);
  return (
    foldText(child.displayName) === needle ||
    foldText(child.simpleName) === needle ||
    foldText(child.fullname) === needle
  );
}

export async function runGradesCatchup(
  options: RunGradesCatchupOptions = {},
): Promise<CatchupChildResult[]> {
  const accounts = listIpasenAccounts().filter((a) => a.enabled);
  if (accounts.length === 0) {
    throw new Error("No enabled iPasen accounts found");
  }

  // Deduplicate active centres by enrollment across parent accounts, preserving display config.
  const seenEnrollments = new Set<string>();
  const childTargets = new Map<
    string,
    {
      child: IpasenChildConfig;
      centres: Array<{ accountId: string; centre: IpasenCentreConfig }>;
    }
  >();

  for (const account of accounts) {
    for (const rawChild of account.children) {
      if (!rawChild.enabled) continue;
      const displayChild = resolveIpasenChildDisplay(accounts, rawChild);
      for (const centre of rawChild.centres) {
        if (!centre.enabled || seenEnrollments.has(centre.enrollment)) continue;
        seenEnrollments.add(centre.enrollment);
        let entry = childTargets.get(displayChild.key);
        if (!entry) {
          entry = { child: displayChild, centres: [] };
          childTargets.set(displayChild.key, entry);
        }
        entry.centres.push({ accountId: account.id, centre });
      }
    }
  }

  const matchedTargets = options.child
    ? [...childTargets.values()].filter((t) => matchesChildFilter(t.child, options.child!))
    : [...childTargets.values()];

  if (options.child && matchedTargets.length === 0) {
    const available = [...childTargets.values()].map((t) => t.child.displayName).join(", ");
    throw new Error(
      `No enabled iPasen child matched "${options.child}" (available: ${available || "none"})`,
    );
  }

  const settings = getSettings();
  const summaryLanguage = options.summaryLanguage || settings.summaryLanguage;
  const terms = options.terms ?? [];
  const label = options.label ?? (terms.length === 1 ? terms[0] : undefined);
  const clientFactory = options.clientFactory ?? createReadOnlyIpasenClient;
  const clients = new Map<string, IpasenClient>();
  const getClient = (accountId: string): IpasenClient => {
    let client = clients.get(accountId);
    if (!client) {
      client = clientFactory(accountId);
      clients.set(accountId, client);
    }
    return client;
  };

  if (!options.dryRun && !options.sendText) {
    if (!settings.telegramEnabled) {
      throw new Error("Telegram delivery is disabled in settings");
    }
    if (!settings.telegramBotToken || settings.telegramChatIds.length === 0) {
      throw new Error("Telegram bot token or chat IDs are not configured");
    }
  }

  const results: CatchupChildResult[] = [];
  for (const { child, centres } of matchedTargets) {
    const combinedPeriodCounts: Record<string, number> = {};
    const combinedActivities: CatchupGradeEntry[] = [];
    const combinedTermGrades: IpasenTermGradePeriod[] = [];
    const gradedCentres: IpasenCentreConfig[] = [];

    for (const { accountId, centre } of centres) {
      const client = getClient(accountId);
      const activityRows = await client.getActivityGrades(centre.enrollment);
      const termPeriods = await client.getTermGrades(centre.enrollment);
      const filtered = filterCatchupGrades(activityRows, termPeriods, terms);
      for (const [period, count] of Object.entries(filtered.periodCounts)) {
        combinedPeriodCounts[period] = (combinedPeriodCounts[period] ?? 0) + count;
      }
      if (filtered.activityGrades.length > 0 || filtered.termGrades.length > 0) {
        gradedCentres.push(centre);
        combinedActivities.push(...filtered.activityGrades);
        combinedTermGrades.push(...filtered.termGrades);
      }
    }

    const chatLabel =
      gradedCentres.length === 1
        ? threadForCentre(child, gradedCentres[0]!).threadLabel
        : `${child.displayName} (iPasen)`;

    const html = formatGradesCatchupMessage(
      {
        childName: child.displayName,
        chatLabel,
        periodCounts: combinedPeriodCounts,
        activityGrades: combinedActivities,
        termGrades: combinedTermGrades,
      },
      { label, summaryLanguage },
    );

    if (!html) continue;

    const totalGrades =
      combinedActivities.length +
      combinedTermGrades.reduce((sum, p) => sum + p.grades.length, 0);

    results.push({
      childName: child.displayName,
      chatLabel,
      totalGrades,
      periodCounts: combinedPeriodCounts,
      html,
    });
  }

  if (!options.dryRun) {
    const deliver =
      options.sendText ?? ((html: string) => sendTelegramMessageWithConfig(html, settings));
    for (const result of results) {
      await deliver(result.html);
    }
  }

  return results;
}

const USAGE = `Usage: node dist/sources/ipasen/gradesCatchup.js [options]

Send a one-off read-only iPasen grades catch-up summary to Telegram without
modifying seen state, processed state, musup.db, or stored credentials.

Options:
  --child <name>      Filter to one child (displayName, simpleName, or fullname)
  --term <name>       Filter to period(s) (repeatable or comma-separated, e.g. "1ª Evaluación")
  --label <text>      Period label in heading (defaults to --term when a single term is given)
  --language <lang>   Override summary language (defaults to DB summaryLanguage)
  --dry-run           Print the rendered message without sending to Telegram
  -h, --help          Show this help message`;

async function main(): Promise<void> {
  const cli = parseCatchupCliArgs(process.argv.slice(2));
  if (cli.help) {
    console.log(USAGE);
    return;
  }

  await initDatabase({ readOnly: true });
  const results = await runGradesCatchup({
    child: cli.child,
    terms: cli.terms,
    label: cli.label,
    summaryLanguage: cli.language,
    dryRun: cli.dryRun,
  });

  if (results.length === 0) {
    console.error("No graded rows matched; nothing sent.");
    return;
  }

  for (const r of results) {
    const breakdown = Object.entries(r.periodCounts)
      .map(([period, count]) => `${period}: ${count}`)
      .join(", ");
    console.error(
      `${r.chatLabel} — ${r.totalGrades} grades selected (all graded rows by period: ${breakdown})`,
    );
    console.log(r.html);
  }

  if (cli.dryRun) {
    console.error("Dry run complete; nothing sent.");
  } else {
    console.error(`Sent ${results.length} catch-up summary message(s) to Telegram.`);
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]!) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
