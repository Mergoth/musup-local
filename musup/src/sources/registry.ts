import { appLogger } from "../appLogger.js";
import { getSettings, recordEvent } from "../db/database.js";
import { sendTelegramMessage } from "../digest/telegramClient.js";
import { incrementCounter } from "../runtimeState.js";
import { appendSourceItem } from "../store.js";
import type { Source, SourceHealth, SourceHealthState, SourceId, SourceItem } from "./types.js";

let registeredSources: Source[] = [];
const lastHealthStates = new Map<SourceId, SourceHealthState>();

export function registerSources(sources: Source[]): void {
  registeredSources = [...sources];
}

export function getRegisteredSources(): Source[] {
  return [...registeredSources];
}

export function emitSourceItems(items: SourceItem[]): number {
  let saved = 0;
  for (const item of items) {
    if (appendSourceItem(item)) {
      incrementCounter("savedMessages");
      saved += 1;
    }
  }
  return saved;
}

async function notifyNeedsLoginTransition(source: Source, health: SourceHealth): Promise<void> {
  const previous = lastHealthStates.get(source.id);
  lastHealthStates.set(source.id, health.state);

  if (health.state !== "needs_login" || previous === "needs_login") return;

  const detail = health.detail ? ` (${health.detail})` : "";
  const message =
    source.id === "ipasen"
      ? `⚠️ iPasen needs login${detail}: open Musup`
      : `⚠️ ${source.id} needs login${detail}: open Musup`;

  recordEvent("warn", `source.${source.id}.needs_login`, message, {
    source: source.id,
    detail: health.detail,
  });

  const settings = getSettings();
  if (!settings.telegramEnabled || !settings.telegramBotToken || settings.telegramChatIds.length === 0) {
    return;
  }

  try {
    await sendTelegramMessage(message);
  } catch (err) {
    appLogger.warn("Failed to send needs_login Telegram alert", {
      source: source.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export function getSourcesHealth(): Record<string, SourceHealth> {
  const result: Record<string, SourceHealth> = {};
  for (const source of registeredSources) {
    result[source.id] = source.health();
  }
  return result;
}

export async function startAllSources(): Promise<void> {
  for (const source of registeredSources) {
    await source.start((items) => emitSourceItems(items));
    await notifyNeedsLoginTransition(source, source.health());
  }
}

export async function collectPolledSources(): Promise<{ collected: number }> {
  let collected = 0;
  for (const source of registeredSources) {
    if (!source.collect) continue;
    try {
      await source.collect((items) => {
        collected += emitSourceItems(items);
      });
    } catch (err) {
      appLogger.error("Source collect failed", {
        source: source.id,
        error: err instanceof Error ? err.message : String(err),
      });
      recordEvent("error", `source.${source.id}.collect_failed`, "Source collection failed", {
        source: source.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    await notifyNeedsLoginTransition(source, source.health());
  }
  return { collected };
}

export function resetSourceAlertStateForTests(): void {
  lastHealthStates.clear();
}
