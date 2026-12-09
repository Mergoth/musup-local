import http from "http";
import fs from "fs";
import path from "path";
import {
  AUTH_COOKIE_NAME,
  createSessionToken,
  deleteSessionToken,
  getClearSessionCookie,
  getCookieValue,
  getSessionCookie,
  hashPassword,
  isValidSessionToken,
  verifyPassword,
} from "./auth.js";
import { config } from "./config.js";
import { appLogger } from "./appLogger.js";
import { runDigest } from "./digest/digestService.js";
import { markExistingMessagesUnprocessed, purgeOldMessages } from "./digest/messageStore.js";
import {
  getDefaultPromptTemplate,
  getPromptTemplate,
  getPromptTemplateVersion,
  listPromptVersions,
  prunePromptVersions,
  resetPromptTemplate,
  updatePromptTemplate,
} from "./digest/promptTemplates.js";
import { listSummaries, purgeOldSummaries } from "./digest/summaryStore.js";
import { listBackfillRequests, requestChatBackfill } from "./whatsappBackfill.js";
import { testWhatsappDelivery } from "./whatsappDelivery.js";
import { refreshDigestScheduler } from "./digest/scheduler.js";
import {
  getModelConfig,
  normalizeReasoningEffort,
  type LlmConnectionConfig,
  type ModelTarget,
} from "./digest/llmClient.js";
import { normalizeFamilyProfile } from "./familyProfile.js";
import { testModel } from "./media/mediaModels.js";
import {
  testTelegramConnection,
  type TelegramConnectionConfig,
} from "./digest/telegramClient.js";
import {
  getSettings,
  getAdminPasswordHash,
  getPublicSettings,
  hasAdminPassword,
  listChats,
  listEvents,
  recordEvent,
  setAdminPasswordHash,
  setChatSubscribed,
  updateSettings,
  validateWhatsappDeliveryTarget,
  SECRET_SETTING_KEYS,
  type AppSettings,
} from "./db/database.js";
import { getLatestQr, getRuntimeState } from "./runtimeState.js";
import { getSourcesHealth } from "./sources/registry.js";
import { handleIpasenRoute } from "./sources/ipasen/routes.js";
import QRCode from "qrcode";

const publicDir = path.join(process.cwd(), "public");
const contentTypes: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: Record<string, unknown>,
  headers: http.OutgoingHttpHeaders = {}
): void {
  const json = JSON.stringify(body);
  res.writeHead(statusCode, {
    ...headers,
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(json),
  });
  res.end(json);
}

function sendSvg(res: http.ServerResponse, statusCode: number, svg: string): void {
  res.writeHead(statusCode, {
    "Content-Type": "image/svg+xml",
    "Content-Length": Buffer.byteLength(svg),
    "Cache-Control": "no-store",
  });
  res.end(svg);
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let body = "";

    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1024 * 1024) {
        req.destroy(new Error("Request body is too large"));
      }
    });
    req.on("end", () => {
      if (!body.trim()) {
        resolve({});
        return;
      }

      try {
        resolve(JSON.parse(body));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

const MODEL_URL_KEY_PAIRS = [
  ["llmApiUrl", "llmApiKey"],
  ["visionApiUrl", "visionApiKey"],
  ["transcriptionApiUrl", "transcriptionApiKey"],
] as const;

function cleanSettingsPatch(input: unknown, current: AppSettings = getSettings()): Partial<AppSettings> {
  if (!input || typeof input !== "object") return {};
  const raw = input as Record<string, unknown>;
  const patch: Partial<AppSettings> = {};

  if (typeof raw.summarizationEnabled === "boolean") {
    patch.summarizationEnabled = raw.summarizationEnabled;
  }
  if (typeof raw.summaryLanguage === "string") patch.summaryLanguage = raw.summaryLanguage;
  if (raw.familyProfile && typeof raw.familyProfile === "object") {
    patch.familyProfile = normalizeFamilyProfile(raw.familyProfile);
  }
  if (typeof raw.whatsappDeliveryEnabled === "boolean") {
    patch.whatsappDeliveryEnabled = raw.whatsappDeliveryEnabled;
  }
  if (typeof raw.whatsappDeliveryChatJid === "string") {
    patch.whatsappDeliveryChatJid = raw.whatsappDeliveryChatJid;
  }
  if (typeof raw.telegramEnabled === "boolean") patch.telegramEnabled = raw.telegramEnabled;
  if (typeof raw.digestCron === "string") patch.digestCron = raw.digestCron;
  if (Array.isArray(raw.digestTimes)) {
    patch.digestTimes = raw.digestTimes.filter(
      (value): value is string => typeof value === "string"
    );
  }
  if (typeof raw.digestTimezone === "string") patch.digestTimezone = raw.digestTimezone;
  if (typeof raw.llmApiUrl === "string") patch.llmApiUrl = raw.llmApiUrl;
  if (typeof raw.llmModel === "string") patch.llmModel = raw.llmModel;
  if (raw.llmMaxTokens !== undefined && raw.llmMaxTokens !== "") {
    patch.llmMaxTokens = Number(raw.llmMaxTokens);
  }
  if (typeof raw.llmReasoningEffort === "string") {
    patch.llmReasoningEffort = normalizeReasoningEffort(raw.llmReasoningEffort);
  }
  if (typeof raw.visionApiUrl === "string") patch.visionApiUrl = raw.visionApiUrl;
  if (typeof raw.visionModel === "string") patch.visionModel = raw.visionModel;
  if (raw.visionMaxTokens !== undefined && raw.visionMaxTokens !== "") {
    patch.visionMaxTokens = Number(raw.visionMaxTokens);
  }
  if (typeof raw.visionReasoningEffort === "string") {
    patch.visionReasoningEffort = normalizeReasoningEffort(raw.visionReasoningEffort);
  }
  if (typeof raw.transcriptionApiUrl === "string") patch.transcriptionApiUrl = raw.transcriptionApiUrl;
  if (typeof raw.transcriptionModel === "string") patch.transcriptionModel = raw.transcriptionModel;
  if (raw.transcriptionMaxTokens !== undefined && raw.transcriptionMaxTokens !== "") {
    patch.transcriptionMaxTokens = Number(raw.transcriptionMaxTokens);
  }
  if (typeof raw.transcriptionReasoningEffort === "string") {
    patch.transcriptionReasoningEffort = normalizeReasoningEffort(raw.transcriptionReasoningEffort);
  }
  // Secrets are write-only: omitted or "" keeps the stored value, a non-empty string replaces it,
  // and an explicit null clears it (e.g. {"llmApiKey": null}).
  for (const key of SECRET_SETTING_KEYS) {
    const value = raw[key];
    if (value === null) patch[key] = "";
    else if (typeof value === "string" && value) patch[key] = value;
  }
  // Changing a target's API URL without a new key clears its stored key so it is never sent to a new endpoint.
  for (const [urlKey, keyName] of MODEL_URL_KEY_PAIRS) {
    const nextUrl = patch[urlKey];
    if (nextUrl !== undefined && nextUrl.trim() !== current[urlKey].trim() && !patch[keyName]) {
      patch[keyName] = "";
    }
  }
  if (Array.isArray(raw.telegramChatIds)) {
    patch.telegramChatIds = raw.telegramChatIds.filter(
      (value): value is string => typeof value === "string"
    );
  }

  return patch;
}

function cleanModelTarget(input: unknown): ModelTarget {
  const target = input && typeof input === "object" ? (input as Record<string, unknown>).target : undefined;
  return target === "vision" || target === "transcription" ? target : "digest";
}

// An empty key in a test request means "use the stored key", since the UI never receives it.
// The stored key is only sent to the stored URL, so the test cannot be used to read it out.
function cleanLlmTestConfig(input: unknown, target: ModelTarget): LlmConnectionConfig {
  if (!input || typeof input !== "object") {
    throw new Error("Expected LLM test settings");
  }

  const raw = input as Record<string, unknown>;
  const llmApiUrl = typeof raw.llmApiUrl === "string" ? raw.llmApiUrl.trim() : "";
  const stored = getModelConfig(getSettings(), target);
  const rawMaxTokens = raw.maxTokens !== undefined && raw.maxTokens !== "" ? Number(raw.maxTokens) : undefined;
  return {
    llmApiUrl,
    llmModel: typeof raw.llmModel === "string" ? raw.llmModel.trim() : "",
    llmApiKey:
      typeof raw.llmApiKey === "string" && raw.llmApiKey
        ? raw.llmApiKey
        : llmApiUrl && llmApiUrl === stored.llmApiUrl.trim()
          ? stored.llmApiKey
          : "",
    maxTokens:
      typeof rawMaxTokens === "number" && Number.isFinite(rawMaxTokens) && rawMaxTokens >= 1
        ? Math.floor(rawMaxTokens)
        : stored.maxTokens,
    reasoningEffort:
      typeof raw.reasoningEffort === "string"
        ? normalizeReasoningEffort(raw.reasoningEffort)
        : stored.reasoningEffort,
  };
}

function cleanTelegramTestConfig(input: unknown): TelegramConnectionConfig {
  if (!input || typeof input !== "object") {
    throw new Error("Expected Telegram test settings");
  }

  const raw = input as Record<string, unknown>;
  const telegramBotToken =
    typeof raw.telegramBotToken === "string" ? raw.telegramBotToken.trim() : "";
  return {
    telegramBotToken: telegramBotToken || getSettings().telegramBotToken,
    telegramChatIds: Array.isArray(raw.telegramChatIds)
      ? raw.telegramChatIds.filter((value): value is string => typeof value === "string")
      : [],
  };
}

function redactSecret(message: string, secret: string): string {
  return secret ? message.split(secret).join("[REDACTED]") : message;
}

function cleanPassword(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const password = (input as { password?: unknown }).password;
  return typeof password === "string" ? password : "";
}

function getUrl(req: http.IncomingMessage): URL {
  return new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
}

function getRequestSessionToken(req: http.IncomingMessage): string | undefined {
  return getCookieValue(req.headers.cookie, AUTH_COOKIE_NAME);
}

function isAuthenticated(req: http.IncomingMessage): boolean {
  return isValidSessionToken(getRequestSessionToken(req));
}

function isProtectedPath(pathname: string): boolean {
  return pathname.startsWith("/api/") || pathname.startsWith("/jobs/");
}

function sendFile(res: http.ServerResponse, filePath: string): void {
  const ext = path.extname(filePath);
  const body = fs.readFileSync(filePath);
  res.writeHead(200, {
    "Content-Type": contentTypes[ext] || "application/octet-stream",
    "Content-Length": body.length,
    "Cache-Control": ext === ".html" ? "no-store" : "public, max-age=60",
  });
  res.end(body);
}

function tryServeStatic(url: URL, res: http.ServerResponse): boolean {
  const routePath = url.pathname === "/" ? "/index.html" : url.pathname;
  const relativePath = decodeURIComponent(routePath).replace(/^\/+/, "");
  const filePath = path.resolve(publicDir, relativePath);

  if (!filePath.startsWith(publicDir) || !fs.existsSync(filePath)) return false;
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) return false;

  sendFile(res, filePath);
  return true;
}

export function createServer(): http.Server {
  return http.createServer(async (req, res) => {
    const url = getUrl(req);

    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { status: "ok" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/auth/status") {
      sendJson(res, 200, {
        configured: hasAdminPassword(),
        authenticated: isAuthenticated(req),
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/auth/setup") {
      if (hasAdminPassword()) {
        sendJson(res, 409, { status: "error", error: "Admin password is already set" });
        return;
      }

      const password = cleanPassword(await readJsonBody(req));
      if (password.length < 8) {
        sendJson(res, 400, {
          status: "error",
          error: "Password must be at least 8 characters",
        });
        return;
      }

      setAdminPasswordHash(await hashPassword(password));
      const session = createSessionToken();
      recordEvent("info", "auth.setup", "Admin password configured");
      sendJson(
        res,
        200,
        { status: "ok" },
        { "Set-Cookie": getSessionCookie(session.token, session.expiresAt) }
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/auth/login") {
      const storedHash = getAdminPasswordHash();
      const password = cleanPassword(await readJsonBody(req));
      if (!storedHash || !(await verifyPassword(password, storedHash))) {
        sendJson(res, 401, { status: "unauthorized", error: "Invalid password" });
        return;
      }

      const session = createSessionToken();
      recordEvent("info", "auth.login", "Admin logged in");
      sendJson(
        res,
        200,
        { status: "ok" },
        { "Set-Cookie": getSessionCookie(session.token, session.expiresAt) }
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/auth/logout") {
      deleteSessionToken(getRequestSessionToken(req));
      sendJson(
        res,
        200,
        { status: "ok" },
        { "Set-Cookie": getClearSessionCookie() }
      );
      return;
    }

    if (isProtectedPath(url.pathname) && !isAuthenticated(req)) {
      sendJson(res, 401, { status: "unauthorized", error: "Authentication required" });
      return;
    }

    if (req.method === "POST" && url.pathname === "/jobs/whatsapp-summary") {
      appLogger.info("Manual digest trigger via HTTP");

      try {
        const result = await runDigest();
        recordEvent("info", "digest.manual", "Manual digest requested", result);
        sendJson(res, 200, result);
      } catch (err) {
        appLogger.error("Manual digest failed", err);
        const error = err instanceof Error ? err : new Error(String(err));
        sendJson(res, 500, {
          status: "error",
          error: error.message,
        });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/messages/mark-unprocessed") {
      try {
        const result = markExistingMessagesUnprocessed();
        recordEvent(
          "info",
          "messages.marked_unprocessed",
          "Existing messages marked as unprocessed",
          result,
        );
        sendJson(res, 200, { status: "ok", ...result });
      } catch (err) {
        appLogger.error("Failed to mark messages as unprocessed", err);
        const error = err instanceof Error ? err : new Error(String(err));
        sendJson(res, 500, { status: "error", error: error.message });
      }
      return;
    }

    if (
      await handleIpasenRoute(req, res, url, {
        readJsonBody,
        sendJson,
      })
    ) {
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/status") {
      const settings = getSettings();
      const runtime = getRuntimeState();
      const chats = listChats();
      sendJson(res, 200, {
        status: "ok",
        runtime,
        sources: getSourcesHealth(),
        qrAvailable: Boolean(getLatestQr()),
        summarizationEnabled: settings.summarizationEnabled,
        uptimeSeconds: Math.floor(
          (Date.now() - new Date(runtime.startedAt).getTime()) / 1000
        ),
        chatStats: {
          total: chats.length,
          subscribed: chats.filter((chat) => chat.subscribed).length,
          groups: chats.filter((chat) => chat.type === "group").length,
          contacts: chats.filter((chat) => chat.type === "contact").length,
        },
        backfills: listBackfillRequests().slice(0, 10),
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/settings") {
      sendJson(res, 200, getPublicSettings());
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/prompts/summary") {
      const version = Number(url.searchParams.get("version") || 0);
      sendJson(res, 200, {
        template: Number.isInteger(version) && version > 0
          ? getPromptTemplateVersion(version)
          : getPromptTemplate(),
        defaults: getDefaultPromptTemplate(),
        versions: listPromptVersions(),
      });
      return;
    }

    if (req.method === "PUT" && url.pathname === "/api/prompts/summary") {
      try {
        const template = updatePromptTemplate(await readJsonBody(req));
        recordEvent("info", "prompt.updated", "Summary prompt template updated", {
          version: template.version,
        });
        sendJson(res, 200, { template, versions: listPromptVersions() });
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        sendJson(res, 400, { status: "error", error: error.message });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/prompts/summary/reset") {
      try {
        const template = resetPromptTemplate();
        recordEvent("info", "prompt.reset", "Summary prompt template reset", {
          version: template.version,
        });
        sendJson(res, 200, { template, versions: listPromptVersions() });
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        sendJson(res, 400, { status: "error", error: error.message });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/prompts/summary/prune") {
      try {
        const result = prunePromptVersions(10);
        recordEvent("info", "prompt.pruned", "Summary prompt versions pruned", {
          deleted: result.deleted,
        });
        sendJson(res, 200, { ...result, template: getPromptTemplate() });
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        sendJson(res, 400, { status: "error", error: error.message });
      }
      return;
    }

    if (req.method === "PUT" && url.pathname === "/api/settings") {
      try {
        const patch = cleanSettingsPatch(await readJsonBody(req), getSettings());
        updateSettings(patch);
        if ("digestCron" in patch || "digestTimes" in patch || "digestTimezone" in patch) {
          refreshDigestScheduler("settings.saved");
        }
        recordEvent("info", "settings.updated", "Settings updated", Object.keys(patch));
        sendJson(res, 200, getPublicSettings());
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        sendJson(res, 400, { status: "error", error: error.message });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/settings/test-llm") {
      let target: ModelTarget = "digest";
      let apiKey = "";
      try {
        const body = await readJsonBody(req);
        target = cleanModelTarget(body);
        const testConfig = cleanLlmTestConfig(body, target);
        apiKey = testConfig.llmApiKey;
        const result = await testModel(target, testConfig);
        recordEvent("info", "settings.llm_test", "LLM test succeeded", {
          target,
          model: result.model,
          latencyMs: result.latencyMs,
        });
        sendJson(res, 200, result);
      } catch (err) {
        const message = redactSecret(err instanceof Error ? err.message : String(err), apiKey);
        recordEvent("warn", "settings.llm_test_failed", "LLM test failed", {
          target,
          error: message,
        });
        sendJson(res, 400, {
          ok: false,
          error: message,
        });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/settings/test-telegram") {
      try {
        const result = await testTelegramConnection(
          cleanTelegramTestConfig(await readJsonBody(req))
        );
        recordEvent("info", "settings.telegram_test", "Telegram test succeeded", {
          recipients: result.recipients,
        });
        sendJson(res, 200, result);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        recordEvent("warn", "settings.telegram_test_failed", "Telegram test failed", {
          error: error.message,
        });
        sendJson(res, 400, {
          ok: false,
          error: error.message,
        });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/settings/test-whatsapp") {
      try {
        const body = await readJsonBody(req);
        const jid =
          body && typeof body === "object" && typeof (body as { jid?: unknown }).jid === "string"
            ? (body as { jid: string }).jid.trim()
            : "";
        validateWhatsappDeliveryTarget(jid);
        const result = await testWhatsappDelivery(jid);
        recordEvent("info", "settings.whatsapp_test", "WhatsApp delivery test succeeded", {
          jid: result.jid,
          messageId: result.messageId,
        });
        sendJson(res, 200, result);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        recordEvent("warn", "settings.whatsapp_test_failed", "WhatsApp delivery test failed", {
          error: error.message,
        });
        sendJson(res, 400, {
          ok: false,
          error: error.message,
        });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/chats") {
      sendJson(res, 200, { chats: listChats() });
      return;
    }

    const subscriptionMatch = url.pathname.match(/^\/api\/chats\/([^/]+)\/subscription$/);
    if (req.method === "PUT" && subscriptionMatch) {
      try {
        const jid = decodeURIComponent(subscriptionMatch[1] || "");
        const body = await readJsonBody(req);
        const subscribed =
          body && typeof body === "object" && "subscribed" in body
            ? Boolean((body as { subscribed: unknown }).subscribed)
            : false;
        const chat = setChatSubscribed(jid, subscribed);

        if (!chat) {
          sendJson(res, 404, { status: "not_found" });
          return;
        }

        recordEvent("info", "chat.subscription", "Chat subscription updated", {
          jid,
          subscribed,
        });
        sendJson(res, 200, chat);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        sendJson(res, 400, { status: "error", error: error.message });
      }
      return;
    }

    const backfillMatch = url.pathname.match(/^\/api\/chats\/([^/]+)\/backfill$/);
    if (req.method === "POST" && backfillMatch) {
      try {
        const jid = decodeURIComponent(backfillMatch[1] || "");
        const body = await readJsonBody(req);
        const count =
          body && typeof body === "object" && typeof (body as { count?: unknown }).count === "number"
            ? Number((body as { count: number }).count)
            : 50;
        const result = await requestChatBackfill(jid, count);
        sendJson(res, 200, result);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        recordEvent("error", "backfill.request_failed", "Backfill request failed", {
          message: error.message,
        });
        sendJson(res, 400, { status: "error", error: error.message });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/events") {
      const limit = Number(url.searchParams.get("limit") || 50);
      sendJson(res, 200, { events: listEvents(limit) });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/summaries") {
      const limit = Number(url.searchParams.get("limit") || 50);
      sendJson(res, 200, { summaries: listSummaries(limit) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/messages/purge") {
      const result = purgeOldMessages();
      recordEvent("info", "messages.purged", "Old message files purged", result);
      sendJson(res, 200, { status: "ok", ...result });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/summaries/purge") {
      const result = purgeOldSummaries();
      recordEvent("info", "summaries.purged", "Old summary files purged", result);
      sendJson(res, 200, { status: "ok", ...result });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/qr") {
      const qr = getLatestQr();
      if (!qr) {
        sendJson(res, 404, { status: "not_available" });
        return;
      }

      sendSvg(res, 200, await QRCode.toString(qr, { type: "svg", margin: 2 }));
      return;
    }

    if (req.method === "GET" && tryServeStatic(url, res)) {
      return;
    }

    sendJson(res, 404, { status: "not_found" });
  });
}

export function startServer(port = config.port, host = config.host): http.Server {
  const server = createServer();
  const onListening = () => {
    appLogger.info("HTTP server listening", { port, host: host || "all interfaces" });
  };
  if (host) {
    server.listen(port, host, onListening);
  } else {
    server.listen(port, onListening);
  }

  return server;
}
