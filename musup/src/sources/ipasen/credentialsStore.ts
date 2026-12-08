import fs from "fs";
import path from "path";
import { config } from "../../config.js";
import type { IpasenSessionState, IpasenSessionStore } from "./client.js";

const ACCOUNT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export function validateAccountId(accountId: string): string {
  const trimmed = accountId.trim();
  if (!ACCOUNT_ID_PATTERN.test(trimmed)) {
    throw new Error("Invalid iPasen account id");
  }
  return trimmed;
}

function ipasenRootDir(): string {
  return path.join(config.dataDir, "sources", "ipasen");
}

export function getCredentialsDir(accountId: string): string {
  const safeId = validateAccountId(accountId);
  return path.join(ipasenRootDir(), safeId);
}

export function getCredentialsFilePath(accountId: string): string {
  return path.join(getCredentialsDir(accountId), "credentials.json");
}

export function readIpasenCredentials(accountId: string): IpasenSessionState | undefined {
  const filePath = getCredentialsFilePath(accountId);
  if (!fs.existsSync(filePath)) return undefined;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    return {
      username: typeof raw.username === "string" ? raw.username : "",
      password: typeof raw.password === "string" ? raw.password : "",
      accessToken: typeof raw.accessToken === "string" ? raw.accessToken : undefined,
      trustedTwoFactorToken:
        typeof raw.trustedTwoFactorToken === "string" ? raw.trustedTwoFactorToken : undefined,
      pendingTwoFactorToken:
        typeof raw.pendingTwoFactorToken === "string" ? raw.pendingTwoFactorToken : undefined,
      pendingTwoFactorSentTo:
        typeof raw.pendingTwoFactorSentTo === "string" ? raw.pendingTwoFactorSentTo : undefined,
    };
  } catch {
    return undefined;
  }
}

export function writeIpasenCredentials(
  accountId: string,
  patch: Partial<IpasenSessionState>,
): IpasenSessionState {
  const dir = getCredentialsDir(accountId);
  const filePath = getCredentialsFilePath(accountId);
  const existing = readIpasenCredentials(accountId) ?? { username: "", password: "" };

  const next: IpasenSessionState = {
    username: patch.username !== undefined ? patch.username : existing.username,
    password: patch.password !== undefined ? patch.password : existing.password,
    accessToken: "accessToken" in patch ? patch.accessToken : existing.accessToken,
    trustedTwoFactorToken:
      "trustedTwoFactorToken" in patch
        ? patch.trustedTwoFactorToken
        : existing.trustedTwoFactorToken,
    pendingTwoFactorToken:
      "pendingTwoFactorToken" in patch
        ? patch.pendingTwoFactorToken
        : existing.pendingTwoFactorToken,
    pendingTwoFactorSentTo:
      "pendingTwoFactorSentTo" in patch
        ? patch.pendingTwoFactorSentTo
        : existing.pendingTwoFactorSentTo,
  };

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  fs.writeFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
  return next;
}

export function hasIpasenPassword(accountId: string): boolean {
  const creds = readIpasenCredentials(accountId);
  return Boolean(creds?.password);
}

export function deleteIpasenCredentials(accountId: string): void {
  const dir = getCredentialsDir(accountId);
  fs.rmSync(dir, { recursive: true, force: true });
}

export function createFileSessionStore(accountId: string): IpasenSessionStore {
  return {
    load: () => readIpasenCredentials(accountId),
    save: (patch) => {
      writeIpasenCredentials(accountId, patch);
    },
  };
}
