import crypto from "crypto";
import { getSourceConfig, setSourceConfig } from "../../db/database.js";
import type { SourceHealthState, SourceSyncStats } from "../types.js";
import { foldText, type IpasenChild } from "./client.js";
import {
  deleteIpasenCredentials,
  hasIpasenPassword,
  readIpasenCredentials,
  validateAccountId,
  writeIpasenCredentials,
} from "./credentialsStore.js";

const CONFIG_KEY = "ipasen";
const SETTINGS_KEY = "ipasen_settings";
const LAST_SYNC_KEY = "ipasen_last_sync";

export const DEFAULT_IPASEN_IGNORE_TOPICS = ["comedor", "canteen", "AMPA"] as const;

export type IpasenSettings = {
  ignoreTopics: string[];
};

export type IpasenCentreConfig = {
  enrollment: string;
  centerCode: string;
  schoolName: string;
  course: string;
  unit: string;
  tutor: string;
  enabled: boolean;
};

export type IpasenChildConfig = {
  key: string;
  fullname: string;
  simpleName: string;
  displayName: string;
  enabled: boolean;
  centres: IpasenCentreConfig[];
};

export type IpasenAccountConfig = {
  id: string;
  label: string;
  username: string;
  enabled: boolean;
  children: IpasenChildConfig[];
  status: SourceHealthState;
  statusDetail?: string;
  pendingTwoFactorSentTo?: string;
  lastConnectedAt?: string;
  lastSyncAt?: string;
};

export type PublicIpasenChild = IpasenChildConfig & {
  /** Labels of other enabled accounts that also track this child. */
  alsoTrackedBy: string[];
};

export type PublicIpasenAccount = Omit<IpasenAccountConfig, "children"> & {
  children: PublicIpasenChild[];
  passwordSet: boolean;
};

function loadRawAccounts(): IpasenAccountConfig[] {
  const raw = getSourceConfig(CONFIG_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as IpasenAccountConfig[]) : [];
  } catch {
    return [];
  }
}

function saveRawAccounts(accounts: IpasenAccountConfig[]): void {
  setSourceConfig(CONFIG_KEY, JSON.stringify(accounts));
}

function makeAccountId(label: string): string {
  const slug = label
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  const suffix = crypto.randomBytes(3).toString("hex");
  return slug ? `${slug}-${suffix}` : `account-${suffix}`;
}

export function listIpasenAccounts(): IpasenAccountConfig[] {
  return loadRawAccounts();
}

export function getIpasenAccount(id: string): IpasenAccountConfig | undefined {
  return loadRawAccounts().find((a) => a.id === id);
}

/** Same child across accounts: a shared enrollment first, else the same folded full name. */
export function findSameIpasenChild(
  children: IpasenChildConfig[],
  child: IpasenChildConfig,
): IpasenChildConfig | undefined {
  const enrollments = new Set(child.centres.map((c) => c.enrollment).filter(Boolean));
  const fullname = foldText(child.fullname);
  return (
    children.find((c) => c.centres.some((centre) => enrollments.has(centre.enrollment))) ??
    (fullname ? children.find((c) => foldText(c.fullname) === fullname) : undefined)
  );
}

function trackedChildren(account: IpasenAccountConfig): IpasenChildConfig[] {
  return account.enabled
    ? account.children.filter((c) => c.enabled && c.centres.some((centre) => centre.enabled))
    : [];
}

/** The child config used for labels: the first enabled account tracking the child wins. */
export function resolveIpasenChildDisplay(
  accounts: IpasenAccountConfig[],
  child: IpasenChildConfig,
): IpasenChildConfig {
  for (const account of accounts) {
    const match = findSameIpasenChild(trackedChildren(account), child);
    if (match) return match;
  }
  return child;
}

function toPublicIpasenAccount(
  account: IpasenAccountConfig,
  accounts: IpasenAccountConfig[],
): PublicIpasenAccount {
  const others = accounts.filter((a) => a.id !== account.id);
  return {
    id: account.id,
    label: account.label,
    username: account.username,
    enabled: account.enabled,
    children: account.children.map((child) => ({
      ...child,
      centres: child.centres.map((centre) => ({ ...centre })),
      alsoTrackedBy: others
        .filter((other) => findSameIpasenChild(trackedChildren(other), child))
        .map((other) => other.label),
    })),
    status: account.status,
    statusDetail: account.statusDetail,
    pendingTwoFactorSentTo: account.pendingTwoFactorSentTo,
    lastConnectedAt: account.lastConnectedAt,
    lastSyncAt: account.lastSyncAt,
    passwordSet: hasIpasenPassword(account.id),
  };
}

export function listPublicIpasenAccounts(): PublicIpasenAccount[] {
  const accounts = loadRawAccounts();
  return accounts.map((account) => toPublicIpasenAccount(account, accounts));
}

export function upsertIpasenAccount(input: {
  id?: string;
  label: string;
  username: string;
  password?: string;
  enabled?: boolean;
}): PublicIpasenAccount {
  const label = input.label.trim();
  const username = input.username.trim();
  if (!label) throw new Error("Account label is required");
  if (!username) throw new Error("iPasen username is required");

  const accounts = loadRawAccounts();
  const id = input.id ? validateAccountId(input.id) : makeAccountId(label);
  const existingIndex = accounts.findIndex((a) => a.id === id);
  const existing = existingIndex >= 0 ? accounts[existingIndex] : undefined;

  const existingCreds = readIpasenCredentials(id);
  const nextPassword =
    typeof input.password === "string" && input.password.length > 0
      ? input.password
      : existingCreds?.password;
  if (!nextPassword) {
    throw new Error("iPasen password is required");
  }

  const usernameChanged = existing && existing.username !== username;
  const passwordChanged =
    typeof input.password === "string" &&
    input.password.length > 0 &&
    input.password !== existingCreds?.password;

  writeIpasenCredentials(id, {
    username,
    password: nextPassword,
    ...(usernameChanged || passwordChanged
      ? { accessToken: undefined, pendingTwoFactorToken: undefined, pendingTwoFactorSentTo: undefined }
      : {}),
  });

  const next: IpasenAccountConfig = existing
    ? {
        ...existing,
        label,
        username,
        enabled: typeof input.enabled === "boolean" ? input.enabled : existing.enabled,
        ...(usernameChanged || passwordChanged
          ? { status: "needs_login", statusDetail: "Credentials updated; connect to verify" }
          : {}),
      }
    : {
        id,
        label,
        username,
        enabled: input.enabled ?? true,
        children: [],
        status: "needs_login",
        statusDetail: "Not connected yet",
      };

  if (existingIndex >= 0) {
    accounts[existingIndex] = next;
  } else {
    accounts.push(next);
  }
  saveRawAccounts(accounts);
  return toPublicIpasenAccount(next, accounts);
}

export function updateIpasenAccount(
  id: string,
  patch: {
    label?: string;
    username?: string;
    password?: string;
    enabled?: boolean;
    children?: Array<{
      key: string;
      displayName?: string;
      enabled?: boolean;
      centres?: Array<{ enrollment: string; enabled?: boolean }>;
    }>;
  },
): PublicIpasenAccount {
  const safeId = validateAccountId(id);
  const accounts = loadRawAccounts();
  const index = accounts.findIndex((a) => a.id === safeId);
  if (index < 0) throw new Error("iPasen account not found");

  const current = accounts[index]!;
  const nextLabel = typeof patch.label === "string" ? patch.label.trim() : current.label;
  const nextUsername = typeof patch.username === "string" ? patch.username.trim() : current.username;
  if (!nextLabel) throw new Error("Account label is required");
  if (!nextUsername) throw new Error("iPasen username is required");

  const credsPatch: Record<string, string | undefined> = {};
  let credsChanged = false;
  if (nextUsername !== current.username) {
    credsPatch.username = nextUsername;
    credsChanged = true;
  }
  if (typeof patch.password === "string" && patch.password.length > 0) {
    credsPatch.password = patch.password;
    credsChanged = true;
  }
  if (credsChanged) {
    credsPatch.accessToken = undefined;
    credsPatch.pendingTwoFactorToken = undefined;
    credsPatch.pendingTwoFactorSentTo = undefined;
    writeIpasenCredentials(safeId, credsPatch);
  }

  let nextChildren = current.children;
  if (Array.isArray(patch.children)) {
    const patchByKey = new Map(patch.children.map((c) => [c.key, c]));
    nextChildren = current.children.map((child) => {
      const childPatch = patchByKey.get(child.key);
      if (!childPatch) return child;
      const centrePatchByEnrollment = new Map(
        (childPatch.centres ?? []).map((c) => [c.enrollment, c]),
      );
      return {
        ...child,
        displayName:
          typeof childPatch.displayName === "string" && childPatch.displayName.trim()
            ? childPatch.displayName.trim()
            : child.displayName,
        enabled: typeof childPatch.enabled === "boolean" ? childPatch.enabled : child.enabled,
        centres: child.centres.map((centre) => {
          const centrePatch = centrePatchByEnrollment.get(centre.enrollment);
          if (!centrePatch) return centre;
          return {
            ...centre,
            enabled:
              typeof centrePatch.enabled === "boolean" ? centrePatch.enabled : centre.enabled,
          };
        }),
      };
    });
  }

  const next: IpasenAccountConfig = {
    ...current,
    label: nextLabel,
    username: nextUsername,
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : current.enabled,
    children: nextChildren,
    ...(credsChanged
      ? {
          status: "needs_login",
          statusDetail: "Credentials updated; connect to verify",
          pendingTwoFactorSentTo: undefined,
        }
      : {}),
  };

  accounts[index] = next;
  saveRawAccounts(accounts);
  return toPublicIpasenAccount(next, accounts);
}

export function mergeDiscoveredChildren(
  existing: IpasenChildConfig[],
  discovered: IpasenChild[],
): IpasenChildConfig[] {
  const existingByKey = new Map(existing.map((c) => [c.key, c]));
  return discovered.map((child) => {
    const prevChild = existingByKey.get(child.key);
    const prevCentres = new Map((prevChild?.centres ?? []).map((c) => [c.enrollment, c]));
    return {
      key: child.key,
      fullname: child.fullname,
      simpleName: child.simpleName,
      displayName: prevChild?.displayName || child.simpleName,
      enabled: prevChild ? prevChild.enabled : true,
      centres: child.centres.map((centre) => {
        const prevCentre = prevCentres.get(centre.enrollment);
        return {
          enrollment: centre.enrollment,
          centerCode: centre.centerCode,
          schoolName: centre.schoolName,
          course: centre.course,
          unit: centre.unit,
          tutor: centre.tutor,
          enabled: prevCentre ? prevCentre.enabled : true,
        };
      }),
    };
  });
}

export function updateIpasenAccountState(
  id: string,
  update: {
    status?: SourceHealthState;
    statusDetail?: string;
    pendingTwoFactorSentTo?: string;
    lastConnectedAt?: string;
    lastSyncAt?: string;
    discoveredChildren?: IpasenChild[];
  },
): PublicIpasenAccount {
  const accounts = loadRawAccounts();
  const index = accounts.findIndex((a) => a.id === id);
  if (index < 0) throw new Error("iPasen account not found");

  const current = accounts[index]!;
  const next: IpasenAccountConfig = {
    ...current,
    status: update.status ?? current.status,
    statusDetail: "statusDetail" in update ? update.statusDetail : current.statusDetail,
    pendingTwoFactorSentTo:
      "pendingTwoFactorSentTo" in update
        ? update.pendingTwoFactorSentTo
        : current.pendingTwoFactorSentTo,
    lastConnectedAt: update.lastConnectedAt ?? current.lastConnectedAt,
    lastSyncAt: update.lastSyncAt ?? current.lastSyncAt,
    children: update.discoveredChildren
      ? mergeDiscoveredChildren(current.children, update.discoveredChildren)
      : current.children,
  };

  accounts[index] = next;
  saveRawAccounts(accounts);
  return toPublicIpasenAccount(next, accounts);
}

export function deleteIpasenAccount(id: string): boolean {
  const safeId = validateAccountId(id);
  const accounts = loadRawAccounts();
  const filtered = accounts.filter((a) => a.id !== safeId);
  if (filtered.length === accounts.length) return false;
  saveRawAccounts(filtered);
  deleteIpasenCredentials(safeId);
  return true;
}

export function normalizeIgnoreTopics(topics: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of topics) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const folded = foldText(trimmed);
    if (!folded || seen.has(folded)) continue;
    seen.add(folded);
    result.push(trimmed);
  }
  return result;
}

export function getIpasenSettings(): IpasenSettings {
  const raw = getSourceConfig(SETTINGS_KEY);
  if (!raw) {
    return { ignoreTopics: [...DEFAULT_IPASEN_IGNORE_TOPICS] };
  }
  try {
    const parsed = JSON.parse(raw) as { ignoreTopics?: unknown };
    if (!Array.isArray(parsed.ignoreTopics)) {
      return { ignoreTopics: [...DEFAULT_IPASEN_IGNORE_TOPICS] };
    }
    return {
      ignoreTopics: parsed.ignoreTopics.filter((t): t is string => typeof t === "string"),
    };
  } catch {
    return { ignoreTopics: [...DEFAULT_IPASEN_IGNORE_TOPICS] };
  }
}

export function updateIpasenSettings(patch: { ignoreTopics?: string[] }): IpasenSettings {
  const current = getIpasenSettings();
  const next: IpasenSettings = {
    ignoreTopics:
      patch.ignoreTopics !== undefined
        ? normalizeIgnoreTopics(patch.ignoreTopics)
        : current.ignoreTopics,
  };
  setSourceConfig(SETTINGS_KEY, JSON.stringify(next));
  return next;
}

export function getLastIpasenSyncStats(): SourceSyncStats | undefined {
  const raw = getSourceConfig(LAST_SYNC_KEY);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<SourceSyncStats>;
    if (
      typeof parsed.at !== "string" ||
      typeof parsed.emitted !== "number" ||
      typeof parsed.ignored !== "number" ||
      typeof parsed.merged !== "number" ||
      !parsed.ignoredByTopic ||
      typeof parsed.ignoredByTopic !== "object"
    ) {
      return undefined;
    }
    return {
      at: parsed.at,
      emitted: parsed.emitted,
      ignored: parsed.ignored,
      ignoredByTopic: parsed.ignoredByTopic as Record<string, number>,
      merged: parsed.merged,
    };
  } catch {
    return undefined;
  }
}

export function saveLastIpasenSyncStats(stats: SourceSyncStats): void {
  setSourceConfig(LAST_SYNC_KEY, JSON.stringify(stats));
}
