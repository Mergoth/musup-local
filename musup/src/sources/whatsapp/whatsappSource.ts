import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  type WAMessage,
  fetchLatestBaileysVersion,
  proto,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";
import fs from "fs";
import P from "pino";
import { config } from "../../config.js";
import { normalizeMessage, type NormalizedMessage } from "../../normalize.js";
import { appLogger } from "../../appLogger.js";
import { getLatestMessageForChat, markProcessed } from "../../digest/messageStore.js";
import {
  getChatName,
  getMessageAnchor,
  getSubscribedChatJids,
  recordEvent,
  upsertChat,
  upsertMessageAnchor,
} from "../../db/database.js";
import {
  incrementCounter,
  getRuntimeState,
  setWhatsappState,
} from "../../runtimeState.js";
import { configureBackfillHandler, recordBackfillHistory } from "../../whatsappBackfill.js";
import { configureWhatsappDeliveryHandler } from "../../whatsappDelivery.js";
import { scheduleMediaIngest, type MediaDownloader } from "../../media/mediaIngest.js";
import { enqueueMedia } from "../../media/mediaWorker.js";
import type { Source, SourceEmit, SourceHealth, SourceItem, SourceItemKind } from "../types.js";

type MessageSource = "live" | "history";

function shouldStoreMessageText(chatJid: string): boolean {
  const subscribedChatJids = getSubscribedChatJids();
  return subscribedChatJids.includes(chatJid);
}

function isGroupChat(chatJid: string): boolean {
  return chatJid.endsWith("@g.us");
}

function jidToReadableId(jid: string): string {
  return jid
    .replace("@s.whatsapp.net", "")
    .replace("@g.us", "")
    .replace("@lid", "");
}

function clearWhatsappAuth(): void {
  fs.rmSync(config.authDir, { recursive: true, force: true });
}

function whatsappItemKind(normalized: NormalizedMessage): SourceItemKind {
  if (normalized.media?.kind === "picture") return "picture";
  if (normalized.media?.kind === "voice") return "voice";
  if (normalized.messageType === "imageMessage") return "picture";
  if (normalized.messageType === "audioMessage") return "voice";
  return "message";
}

export function normalizedToSourceItem(
  normalized: NormalizedMessage,
  chatName: string,
): SourceItem {
  return {
    source: "whatsapp",
    id: normalized.messageId,
    threadId: normalized.chatJid,
    threadLabel: chatName,
    timestamp: normalized.timestamp,
    sender: normalized.senderName,
    kind: whatsappItemKind(normalized),
    text: normalized.text ?? "",
    senderJid: normalized.senderJid,
    fromMe: normalized.fromMe,
    messageType: normalized.messageType,
  };
}

async function resolveChatName(
  sock: any,
  chatJid: string,
  pushName?: string,
): Promise<string> {
  const cached = getChatName(chatJid);
  if (cached) return cached;

  if (isGroupChat(chatJid)) {
    try {
      const metadata = await sock.groupMetadata(chatJid);
      const groupName = metadata?.subject;
      if (groupName) return groupName;
    } catch (err) {
      appLogger.warn("Failed to resolve group name", { chatJid, err });
    }
  }

  const contact = sock.contacts?.[chatJid];
  return (
    contact?.name ||
    contact?.notify ||
    contact?.verifiedName ||
    pushName ||
    jidToReadableId(chatJid)
  );
}

const FIRST_SYNC_CUTOFF_SECONDS = 3 * 24 * 60 * 60;

async function saveNormalizedMessage(
  message: WAMessage,
  normalized: NormalizedMessage,
  chatName: string,
  source: MessageSource,
  download: MediaDownloader,
  emit: SourceEmit,
  options: { markOlderThanFirstSyncProcessed?: boolean } = {},
): Promise<boolean> {
  upsertChat({
    jid: normalized.chatJid,
    name: chatName,
    type: isGroupChat(normalized.chatJid) ? "group" : "contact",
    messageTimestamp: normalized.timestamp,
  });
  upsertMessageAnchor({
    chatJid: normalized.chatJid,
    messageId: normalized.messageId,
    timestamp: normalized.timestamp,
    fromMe: normalized.fromMe,
    senderJid: normalized.senderJid,
  });
  incrementCounter("detectedChats");

  const skipReason = !shouldStoreMessageText(normalized.chatJid)
    ? "not_subscribed"
    : !normalized.text && !normalized.media
      ? "no_text"
      : normalized.timestamp < Date.now() / 1000 - config.messageRetentionHours * 60 * 60
        ? "too_old"
        : null;
  if (skipReason) {
    incrementCounter("skippedMessages");
    if (skipReason !== "not_subscribed") {
      appLogger.info("Message skipped", {
        reason: skipReason,
        source,
        chatName,
        messageType: normalized.messageType,
        timestamp: normalized.timestamp,
      });
    }
    return false;
  }

  try {
    const savedCount = emit([normalizedToSourceItem(normalized, chatName)]);
    if (savedCount === 0) return false;

    if (
      options.markOlderThanFirstSyncProcessed &&
      normalized.timestamp < Math.floor(Date.now() / 1000) - FIRST_SYNC_CUTOFF_SECONDS
    ) {
      markProcessed([normalized.messageId]);
      return true;
    }

    if (normalized.media) scheduleMediaIngest(message, normalized, download, enqueueMedia);

    appLogger.debug("Message saved", {
      source,
      chatName,
      chatJid: normalized.chatJid,
      senderJid: normalized.senderJid,
      fromMe: normalized.fromMe,
      messageType: normalized.messageType,
      text: normalized.text,
    });
    return true;
  } catch (err) {
    appLogger.error("Failed to save message", {
      err,
      chatJid: normalized.chatJid,
    });
    recordEvent("error", "message.save_failed", "Failed to save message", {
      chatJid: normalized.chatJid,
      source,
    });
    return false;
  }
}

async function startWhatsappCollector(emit: SourceEmit): Promise<void> {
  const logger = P({ level: config.logLevel });

  appLogger.info("Starting WhatsApp collector", {
    authDir: config.authDir,
  });

  const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    printQRInTerminal: false,
    syncFullHistory: config.whatsappSyncFullHistory,
    shouldSyncHistoryMessage: (message) =>
      message.syncType === proto.HistorySync.HistorySyncType.ON_DEMAND ||
      config.whatsappSyncFullHistory,
  });

  configureBackfillHandler(async (jid, count) => {
    if (getRuntimeState().whatsapp.connection !== "open") {
      throw new Error("WhatsApp must be connected before requesting backfill");
    }

    const anchor = getMessageAnchor(jid) || getLatestMessageForChat(jid);
    if (!anchor) {
      throw new Error(
        "Backfill needs at least one detected message from this chat as an anchor. Wait for any new message in the chat, then try again.",
      );
    }

    const requestId = await sock.fetchMessageHistory(
      count,
      {
        remoteJid: anchor.chatJid,
        id: anchor.messageId,
        fromMe: anchor.fromMe,
        participant: anchor.senderJid,
      },
      anchor.timestamp,
    );

    recordEvent("info", "backfill.requested", "WhatsApp chat backfill requested", {
      jid,
      count,
      requestId,
      anchorMessageId: anchor.messageId,
      anchorTimestamp: anchor.timestamp,
    });

    return {
      status: "requested",
      jid,
      count,
      requestId,
      anchorMessageId: anchor.messageId,
      anchorTimestamp: anchor.timestamp,
      requestedAt: new Date().toISOString(),
    };
  });

  const downloadMedia: MediaDownloader = (message) =>
    downloadMediaMessage(message, "buffer", {}, { logger, reuploadRequest: sock.updateMediaMessage });

  configureWhatsappDeliveryHandler(async (jid, payload) => {
    const result = await sock.sendMessage(jid, payload);
    return {
      jid,
      messageId: result?.key?.id || undefined,
    };
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      setWhatsappState("qr", { qr });
      recordEvent("info", "whatsapp.qr", "WhatsApp QR code refreshed");
      appLogger.info("WhatsApp QR code refreshed — open the web UI to scan");
    }

    if (connection === "open") {
      setWhatsappState("open", { qr: null, statusCode: null });
      recordEvent("info", "whatsapp.open", "WhatsApp connected");
      appLogger.info("WhatsApp connected");
    }

    if (connection === "close") {
      const statusCode = (lastDisconnect?.error as any)?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      setWhatsappState(shouldReconnect ? "close" : "logged_out", { statusCode });
      recordEvent("warn", "whatsapp.close", "WhatsApp disconnected", {
        statusCode,
        shouldReconnect,
      });

      appLogger.warn("WhatsApp disconnected", { statusCode, shouldReconnect });

      if (shouldReconnect) {
        setTimeout(() => {
          startWhatsappCollector(emit).catch((err) => {
            appLogger.error("Reconnect failed", err);
          });
        }, 5000);
      } else {
        appLogger.error("Logged out. Clearing WhatsApp auth and requesting a new QR.");
        recordEvent("error", "whatsapp.logged_out", "WhatsApp logged out");
        clearWhatsappAuth();
        setWhatsappState("starting", { qr: null, statusCode });
        setTimeout(() => {
          startWhatsappCollector(emit).catch((err) => {
            appLogger.error("Failed to restart collector after logout", err);
          });
        }, 1000);
      }
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify" && type !== "append") return;

    for (const message of messages) {
      const normalized = normalizeMessage(message);
      if (!normalized) continue;
      if (normalized.chatJid === "status@broadcast") continue;

      const chatName = await resolveChatName(
        sock,
        normalized.chatJid,
        normalized.fromMe ? undefined : (message.pushName ?? undefined),
      );
      await saveNormalizedMessage(
        message,
        normalized,
        chatName,
        type === "append" ? "history" : "live",
        downloadMedia,
        emit,
      );
    }
  });

  sock.ev.on("messaging-history.set", async ({ messages, syncType, peerDataRequestSessionId }) => {
    let saved = 0;

    for (const message of messages) {
      const normalized = normalizeMessage(message);
      if (!normalized) continue;
      if (normalized.chatJid === "status@broadcast") continue;

      const chatName = await resolveChatName(
        sock,
        normalized.chatJid,
        normalized.fromMe ? undefined : (message.pushName ?? undefined),
      );
      if (
        await saveNormalizedMessage(message, normalized, chatName, "history", downloadMedia, emit, {
          markOlderThanFirstSyncProcessed: !peerDataRequestSessionId,
        })
      ) {
        saved += 1;
      }
    }

    const backfill = recordBackfillHistory(peerDataRequestSessionId, messages.length, saved);
    if (messages.length > 0 || backfill) {
      recordEvent("info", "backfill.history_received", "WhatsApp history messages received", {
        received: messages.length,
        saved,
        syncType,
        requestId: peerDataRequestSessionId,
        jid: backfill?.jid,
      });
    }
  });
}

export function getWhatsappSourceHealth(): SourceHealth {
  const { whatsapp, activity } = getRuntimeState();
  switch (whatsapp.connection) {
    case "open":
      return {
        state: "ok",
        detail: "Connected",
        lastSuccessAt: activity.lastSavedMessageAt || whatsapp.lastChangeAt,
      };
    case "qr":
      return { state: "needs_login", detail: "QR code waiting" };
    case "logged_out":
      return { state: "needs_login", detail: "Logged out" };
    case "error":
      return { state: "error", detail: "Connection error" };
    case "close":
      return { state: "error", detail: "Disconnected" };
    case "starting":
    default:
      return { state: "needs_setup", detail: "Starting" };
  }
}

export const whatsappSource: Source = {
  id: "whatsapp",
  async start(emit) {
    if (process.env.DISABLE_WHATSAPP === "true") {
      appLogger.info("WhatsApp collector disabled via DISABLE_WHATSAPP=true");
      setWhatsappState("close");
      return;
    }
    await startWhatsappCollector(emit);
  },
  health: getWhatsappSourceHealth,
};
