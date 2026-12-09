import type http from "http";
import { recordEvent } from "../../db/database.js";
import { enqueueMedia } from "../../media/mediaWorker.js";
import { emitSourceItems } from "../registry.js";
import {
  collectIpasenAccountWithStats,
  connectIpasenAccount,
  getIpasenSourceHealth,
} from "./collector.js";
import {
  deleteIpasenAccount,
  getIpasenAccount,
  getIpasenSettings,
  listPublicIpasenAccounts,
  updateIpasenAccount,
  updateIpasenSettings,
  upsertIpasenAccount,
} from "./configStore.js";

export type RouteHelpers = {
  readJsonBody: (req: http.IncomingMessage) => Promise<unknown>;
  sendJson: (
    res: http.ServerResponse,
    statusCode: number,
    body: Record<string, unknown>,
    headers?: http.OutgoingHttpHeaders,
  ) => void;
};

export async function handleIpasenRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  helpers: RouteHelpers,
): Promise<boolean> {
  if (!url.pathname.startsWith("/api/sources/ipasen")) return false;
  const { readJsonBody, sendJson } = helpers;

  if (req.method === "GET" && url.pathname === "/api/sources/ipasen/accounts") {
    sendJson(res, 200, {
      accounts: listPublicIpasenAccounts(),
      settings: getIpasenSettings(),
      health: getIpasenSourceHealth(),
    });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/sources/ipasen/settings") {
    sendJson(res, 200, getIpasenSettings());
    return true;
  }

  if (req.method === "PUT" && url.pathname === "/api/sources/ipasen/settings") {
    try {
      const raw = (await readJsonBody(req)) as Record<string, unknown>;
      if (
        !Array.isArray(raw.ignoreTopics) ||
        !raw.ignoreTopics.every((t) => typeof t === "string")
      ) {
        sendJson(res, 400, { status: "error", error: "ignoreTopics must be an array of strings" });
        return true;
      }
      const settings = updateIpasenSettings({ ignoreTopics: raw.ignoreTopics });
      recordEvent("info", "ipasen.settings_updated", "iPasen settings updated", {
        ignoreTopics: settings.ignoreTopics,
      });
      sendJson(res, 200, settings);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      sendJson(res, 400, { status: "error", error: error.message });
    }
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/sources/ipasen/accounts") {
    try {
      const raw = (await readJsonBody(req)) as Record<string, unknown>;
      const account = upsertIpasenAccount({
        id: typeof raw.id === "string" ? raw.id : undefined,
        label: typeof raw.label === "string" ? raw.label : "",
        username: typeof raw.username === "string" ? raw.username : "",
        password: typeof raw.password === "string" ? raw.password : undefined,
        enabled: typeof raw.enabled === "boolean" ? raw.enabled : undefined,
      });
      recordEvent("info", "ipasen.account_saved", "iPasen account saved", {
        accountId: account.id,
        label: account.label,
      });
      sendJson(res, 200, { account, health: getIpasenSourceHealth() });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      sendJson(res, 400, { status: "error", error: error.message });
    }
    return true;
  }

  const accountMatch = url.pathname.match(/^\/api\/sources\/ipasen\/accounts\/([^/]+)$/);
  if (accountMatch) {
    const accountId = decodeURIComponent(accountMatch[1] || "");

    if (req.method === "PUT") {
      try {
        const raw = (await readJsonBody(req)) as Record<string, unknown>;
        const account = updateIpasenAccount(accountId, {
          label: typeof raw.label === "string" ? raw.label : undefined,
          username: typeof raw.username === "string" ? raw.username : undefined,
          password: typeof raw.password === "string" ? raw.password : undefined,
          enabled: typeof raw.enabled === "boolean" ? raw.enabled : undefined,
          children: Array.isArray(raw.children)
            ? (raw.children as Parameters<typeof updateIpasenAccount>[1]["children"])
            : undefined,
        });
        recordEvent("info", "ipasen.account_updated", "iPasen account updated", {
          accountId: account.id,
        });
        sendJson(res, 200, { account, health: getIpasenSourceHealth() });
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        const status = error.message === "iPasen account not found" ? 404 : 400;
        sendJson(res, status, { status: "error", error: error.message });
      }
      return true;
    }

    if (req.method === "DELETE") {
      try {
        const deleted = deleteIpasenAccount(accountId);
        if (!deleted) {
          sendJson(res, 404, { status: "not_found" });
          return true;
        }
        recordEvent("info", "ipasen.account_deleted", "iPasen account deleted", { accountId });
        sendJson(res, 200, { ok: true, health: getIpasenSourceHealth() });
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        sendJson(res, 400, { status: "error", error: error.message });
      }
      return true;
    }
  }

  const connectMatch = url.pathname.match(/^\/api\/sources\/ipasen\/accounts\/([^/]+)\/connect$/);
  if (req.method === "POST" && connectMatch) {
    const accountId = decodeURIComponent(connectMatch[1] || "");
    try {
      const raw = (await readJsonBody(req)) as Record<string, unknown>;
      if (
        (typeof raw.username === "string" && raw.username.trim()) ||
        (typeof raw.password === "string" && raw.password.length > 0)
      ) {
        updateIpasenAccount(accountId, {
          username: typeof raw.username === "string" ? raw.username : undefined,
          password: typeof raw.password === "string" ? raw.password : undefined,
        });
      }
      const result = await connectIpasenAccount(accountId);
      sendJson(res, 200, { ...result, health: getIpasenSourceHealth() });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      sendJson(res, 400, { ok: false, error: error.message, health: getIpasenSourceHealth() });
    }
    return true;
  }

  const verifyMatch = url.pathname.match(/^\/api\/sources\/ipasen\/accounts\/([^/]+)\/verify-2fa$/);
  if (req.method === "POST" && verifyMatch) {
    const accountId = decodeURIComponent(verifyMatch[1] || "");
    try {
      const raw = (await readJsonBody(req)) as Record<string, unknown>;
      const code = typeof raw.code === "string" ? raw.code.trim() : "";
      if (!code) {
        sendJson(res, 400, { ok: false, error: "2FA code is required" });
        return true;
      }
      const trustDevice = typeof raw.trustDevice === "boolean" ? raw.trustDevice : true;
      const result = await connectIpasenAccount(accountId, { code2fa: code, trustDevice });
      sendJson(res, 200, { ...result, health: getIpasenSourceHealth() });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      sendJson(res, 400, { ok: false, error: error.message, health: getIpasenSourceHealth() });
    }
    return true;
  }

  const syncMatch = url.pathname.match(/^\/api\/sources\/ipasen\/accounts\/([^/]+)\/sync$/);
  if (req.method === "POST" && syncMatch) {
    const accountId = decodeURIComponent(syncMatch[1] || "");
    try {
      const account = getIpasenAccount(accountId);
      if (!account) {
        sendJson(res, 404, { status: "not_found" });
        return true;
      }
      let saved = 0;
      const result = await collectIpasenAccountWithStats(account, {
        emit: (items) => {
          saved += emitSourceItems(items);
        },
        onMediaReady: enqueueMedia,
      });
      const stats = result?.stats;
      sendJson(res, 200, {
        ok: true,
        collected: result?.items.length ?? 0,
        saved,
        ignored: stats?.ignored ?? 0,
        ignoredByTopic: stats?.ignoredByTopic ?? {},
        merged: stats?.merged ?? 0,
        health: getIpasenSourceHealth(),
      });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      sendJson(res, 400, { ok: false, error: error.message, health: getIpasenSourceHealth() });
    }
    return true;
  }

  return false;
}
