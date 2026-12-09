import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import type http from "http";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "musup-server-"));

const { getSettings, initDatabase } = await import("./db/database.js");
const { createServer } = await import("./server.js");

const FAKE_LLM_URL = "http://llm.test/v1/chat/completions";
const SECRET_KEYS = ["llmApiKey", "visionApiKey", "transcriptionApiKey", "telegramBotToken"] as const;

let server: http.Server;
let baseUrl: string;
let cookie = "";
const realFetch = globalThis.fetch;
const llmAuthHeaders: string[] = [];

async function reqJson(
  urlPath: string,
  options: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: any; rawText: string; setCookie?: string }> {
  const res = await realFetch(`${baseUrl}${urlPath}`, {
    method: options.method || "GET",
    headers: {
      "Content-Type": "application/json",
      ...(cookie ? { Cookie: cookie } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const rawText = await res.text();
  return {
    status: res.status,
    body: rawText ? JSON.parse(rawText) : {},
    rawText,
    setCookie: res.headers.get("set-cookie") || undefined,
  };
}

function putSettings(body: Record<string, unknown>) {
  return reqJson("/api/settings", { method: "PUT", body });
}

function assertNoSecrets(rawText: string, secrets: string[]): void {
  for (const secret of secrets) assert.equal(rawText.includes(secret), false, `leaked ${secret}`);
}

before(async () => {
  await initDatabase();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) !== FAKE_LLM_URL) return realFetch(input, init);
    llmAuthHeaders.push(new Headers(init?.headers).get("Authorization") || "");
    return new Response(JSON.stringify({ choices: [{ message: { content: "musup-local-ok" } }] }));
  }) as typeof fetch;

  server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Failed to start test server");
  baseUrl = `http://127.0.0.1:${address.port}`;

  const setup = await reqJson("/api/auth/setup", {
    method: "POST",
    body: { password: "admin-password-123" },
  });
  assert.equal(setup.status, 200);
  assert.ok(setup.setCookie);
  cookie = setup.setCookie.split(";")[0]!;
});

after(async () => {
  globalThis.fetch = realFetch;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test("settings responses never contain secret values, only <key>Set flags", async () => {
  const secrets = {
    llmApiKey: "sk-llm-secret-value",
    visionApiKey: "sk-vision-secret-value",
    transcriptionApiKey: "sk-transcription-secret-value",
    telegramBotToken: "123456:telegram-secret-value",
  };

  const put = await putSettings(secrets);
  assert.equal(put.status, 200);
  assertNoSecrets(put.rawText, Object.values(secrets));

  for (const res of [put, await reqJson("/api/settings"), await reqJson("/api/status")]) {
    assertNoSecrets(res.rawText, Object.values(secrets));
    for (const key of SECRET_KEYS) assert.equal(key in res.body, false);
  }
  const get = await reqJson("/api/settings");
  for (const key of SECRET_KEYS) {
    assert.equal(put.body[`${key}Set`], true);
    assert.equal(get.body[`${key}Set`], true);
  }
  assertNoSecrets((await reqJson("/api/events?limit=50")).rawText, Object.values(secrets));
  assert.equal(getSettings().llmApiKey, secrets.llmApiKey);
});

test("PUT keeps a secret when omitted or empty, replaces it when non-empty, clears it on null", async () => {
  await putSettings({ llmApiKey: "sk-original" });

  await putSettings({ summaryLanguage: "English" });
  assert.equal(getSettings().llmApiKey, "sk-original");

  const empty = await putSettings({ llmApiKey: "" });
  assert.equal(empty.body.llmApiKeySet, true);
  assert.equal(getSettings().llmApiKey, "sk-original");

  const replaced = await putSettings({ llmApiKey: "sk-replaced" });
  assert.equal(replaced.body.llmApiKeySet, true);
  assert.equal(getSettings().llmApiKey, "sk-replaced");
  assertNoSecrets(replaced.rawText, ["sk-replaced"]);

  const cleared = await putSettings({ llmApiKey: null });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.llmApiKeySet, false);
  assert.equal(getSettings().llmApiKey, "");
});

test("LLM test endpoint does not send the stored key to a different URL", async () => {
  await putSettings({ llmApiKey: "sk-stored-for-test", llmApiUrl: "http://127.0.0.1:9/v1/chat/completions" });
  llmAuthHeaders.length = 0;

  await reqJson("/api/settings/test-llm", {
    method: "POST",
    body: { target: "digest", llmApiUrl: FAKE_LLM_URL, llmModel: "fake-model", llmApiKey: "" },
  });
  assert.ok(!llmAuthHeaders.includes("Bearer sk-stored-for-test"));
});

test("LLM test endpoint falls back to the stored key when the form key is empty", async () => {
  await putSettings({ llmApiKey: "sk-stored-for-test", llmApiUrl: FAKE_LLM_URL });
  llmAuthHeaders.length = 0;

  const res = await reqJson("/api/settings/test-llm", {
    method: "POST",
    body: { target: "digest", llmApiUrl: FAKE_LLM_URL, llmModel: "fake-model", llmApiKey: "" },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.deepEqual(llmAuthHeaders, ["Bearer sk-stored-for-test"]);
  assertNoSecrets(res.rawText, ["sk-stored-for-test"]);

  await reqJson("/api/settings/test-llm", {
    method: "POST",
    body: { target: "digest", llmApiUrl: FAKE_LLM_URL, llmModel: "fake-model", llmApiKey: "sk-from-form" },
  });
  assert.equal(llmAuthHeaders[1], "Bearer sk-from-form");
});

test("changing a model target URL without a new key clears only that target's stored key", async () => {
  const targets = [
    { urlKey: "llmApiUrl", keyName: "llmApiKey", setFlag: "llmApiKeySet" },
    { urlKey: "visionApiUrl", keyName: "visionApiKey", setFlag: "visionApiKeySet" },
    { urlKey: "transcriptionApiUrl", keyName: "transcriptionApiKey", setFlag: "transcriptionApiKeySet" },
  ] as const;

  for (const { urlKey, keyName, setFlag } of targets) {
    const urlA = `https://${urlKey}.a.example/v1/chat/completions`;
    const urlB = `https://${urlKey}.b.example/v1/chat/completions`;
    const urlC = `https://${urlKey}.c.example/v1/chat/completions`;

    // Seed URL A with key
    const seeded = await putSettings({ [urlKey]: urlA, [keyName]: "sk-initial" });
    assert.equal(seeded.status, 200);
    assert.equal(seeded.body[setFlag], true);
    assert.equal(getSettings()[keyName], "sk-initial");

    // Same URL with empty key -> keeps the stored key
    const sameUrlEmpty = await putSettings({ [urlKey]: urlA, [keyName]: "" });
    assert.equal(sameUrlEmpty.body[setFlag], true);
    assert.equal(getSettings()[keyName], "sk-initial");

    // URL change with a new non-empty key -> stores the new key
    const changedWithKey = await putSettings({ [urlKey]: urlB, [keyName]: "sk-new-host" });
    assert.equal(changedWithKey.body[setFlag], true);
    assert.equal(getSettings()[keyName], "sk-new-host");

    // URL change without key (empty string) -> clears stored key
    const changedEmptyKey = await putSettings({ [urlKey]: urlC, [keyName]: "" });
    assert.equal(changedEmptyKey.body[setFlag], false);
    assert.equal(getSettings()[keyName], "");

    // Re-seed and test URL change with omitted key -> clears stored key
    await putSettings({ [urlKey]: urlA, [keyName]: "sk-again" });
    const changedOmittedKey = await putSettings({ [urlKey]: urlB });
    assert.equal(changedOmittedKey.body[setFlag], false);
    assert.equal(getSettings()[keyName], "");

    // Explicit null still clears the key without touching the URL
    await putSettings({ [urlKey]: urlB, [keyName]: "sk-to-clear" });
    const clearedNull = await putSettings({ [keyName]: null });
    assert.equal(clearedNull.body[setFlag], false);
    assert.equal(getSettings()[keyName], "");
    assert.equal(getSettings()[urlKey], urlB);
  }

  // Changing one target's URL does not affect another target's stored key, and null clears telegramBotToken
  await putSettings({
    llmApiUrl: "https://digest.example/v1",
    llmApiKey: "sk-digest",
    visionApiUrl: "https://vision.example/v1",
    visionApiKey: "sk-vision",
    telegramBotToken: "123:tg-secret",
  });
  const onlyDigestChanged = await putSettings({ llmApiUrl: "https://digest2.example/v1", llmApiKey: "" });
  assert.equal(onlyDigestChanged.body.llmApiKeySet, false);
  assert.equal(onlyDigestChanged.body.visionApiKeySet, true);
  assert.equal(getSettings().visionApiKey, "sk-vision");

  const clearedTg = await putSettings({ telegramBotToken: null });
  assert.equal(clearedTg.body.telegramBotTokenSet, false);
  assert.equal(getSettings().telegramBotToken, "");
});

test("settings API persists structured familyProfile and per-model maxTokens and reasoningEffort", async () => {
  const familyProfile = {
    members: [
      {
        name: "Luka",
        role: "child",
        age: 9,
        school: "CEIP Los Guindos",
        className: "4B",
        activities: [
          {
            name: "Taekwondo",
            club: "Invictus",
            group: "youngest kids, green belt",
            days: "Tue, Thu 18:00-19:00",
          },
        ],
      },
    ],
    notes: "Not in AMPA.",
  };

  const put = await putSettings({
    familyProfile,
    llmMaxTokens: 16000,
    llmReasoningEffort: "low",
    visionMaxTokens: 2048,
  });
  assert.equal(put.status, 200);
  assert.deepEqual(put.body.familyProfile, familyProfile);
  assert.equal(put.body.llmMaxTokens, 16000);
  assert.equal(put.body.llmReasoningEffort, "low");
  assert.equal(put.body.visionMaxTokens, 2048);

  const get = await reqJson("/api/settings");
  assert.deepEqual(get.body.familyProfile, familyProfile);
  assert.equal(get.body.llmMaxTokens, 16000);
  assert.equal(get.body.llmReasoningEffort, "low");
});
