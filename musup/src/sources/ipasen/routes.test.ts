import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import type http from "http";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "musup-ipasen-routes-"));

const { initDatabase } = await import("../../db/database.js");
const { createServer } = await import("../../server.js");
const { registerSources } = await import("../registry.js");
const { whatsappSource } = await import("../whatsapp/whatsappSource.js");
const { IpasenClient } = await import("./client.js");
const {
  FakeIpasenApi,
  FAKE_ANA_CONSERVATORIO,
  FAKE_ANA_SCHOOL,
  FAKE_PABLO_SCHOOL,
  formatSpanishDate,
} = await import("./fakeApi.js");
const { ipasenSource, resetIpasenClientFactory, setIpasenClientFactory } = await import(
  "./collector.js"
);
const { createFileSessionStore, getCredentialsDir, getCredentialsFilePath } = await import(
  "./credentialsStore.js"
);

let server: http.Server;
let baseUrl: string;
let cookie = "";
let fakeApi: InstanceType<typeof FakeIpasenApi>;

async function reqJson(
  urlPath: string,
  options: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: any; rawText: string; setCookie?: string }> {
  const res = await fetch(`${baseUrl}${urlPath}`, {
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

before(async () => {
  await initDatabase();
  fakeApi = new FakeIpasenApi();
  fakeApi.require2fa = true;

  setIpasenClientFactory(
    (accountId) =>
      new IpasenClient({
        store: createFileSessionStore(accountId),
        fetchImpl: fakeApi.createFetch(),
      }),
  );
  registerSources([whatsappSource, ipasenSource]);

  server = createServer();
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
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
  resetIpasenClientFactory();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test("write-only password is stored mode 600 under /data and never returned by /api/settings, /api/status or accounts API", async () => {
  const secretPassword = "my-ultra-secret-ipasen-pass";

  const created = await reqJson("/api/sources/ipasen/accounts", {
    method: "POST",
    body: {
      label: "Mum",
      username: "mum_user",
      password: secretPassword,
      enabled: true,
    },
  });
  assert.equal(created.status, 200);
  const accountId = created.body.account.id as string;
  assert.equal(created.body.account.passwordSet, true);
  assert.equal(created.rawText.includes(secretPassword), false);

  // Verify credentials file permissions: file 0600, dir 0700
  const credPath = getCredentialsFilePath(accountId);
  const credDir = getCredentialsDir(accountId);
  assert.ok(credPath.startsWith(process.env.DATA_DIR!));
  assert.equal(fs.statSync(credPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(credDir).mode & 0o777, 0o700);

  // Connect triggers 2FA -> needs_login
  const connect = await reqJson(`/api/sources/ipasen/accounts/${accountId}/connect`, {
    method: "POST",
    body: {},
  });
  assert.equal(connect.status, 200);
  assert.equal(connect.body.ok, false);
  assert.equal(connect.body.twoFactorRequired, true);
  assert.equal(connect.body.sentTo, fakeApi.twoFactorSentTo);
  assert.equal(connect.body.account.status, "needs_login");

  // /api/status reports needs_login and never leaks password or tokens
  const statusBefore = await reqJson("/api/status");
  assert.equal(statusBefore.status, 200);
  assert.equal(statusBefore.body.sources.ipasen.state, "needs_login");
  assert.equal(statusBefore.rawText.includes(secretPassword), false);
  assert.equal(statusBefore.rawText.includes(fakeApi.pendingToken), false);

  // /api/settings never leaks password or tokens
  const settings = await reqJson("/api/settings");
  assert.equal(settings.status, 200);
  assert.equal(settings.rawText.includes(secretPassword), false);
  assert.equal(settings.rawText.includes("mum_user"), false);

  // Verify 2FA completes login and loads children + centres
  const verified = await reqJson(`/api/sources/ipasen/accounts/${accountId}/verify-2fa`, {
    method: "POST",
    body: { code: "123456", trustDevice: true },
  });
  assert.equal(verified.status, 200);
  assert.equal(verified.body.ok, true);
  assert.equal(verified.body.account.status, "ok");
  assert.equal(verified.body.account.children.length, 2);

  const ana = verified.body.account.children.find((c: any) => c.simpleName === "Ana");
  assert.equal(ana.centres.length, 2);
  assert.deepEqual(
    ana.centres.map((c: any) => c.enrollment),
    [FAKE_ANA_SCHOOL, FAKE_ANA_CONSERVATORIO],
  );

  // /api/status now reports ok and still leaks nothing
  const statusAfter = await reqJson("/api/status");
  assert.equal(statusAfter.body.sources.ipasen.state, "ok");
  assert.equal(statusAfter.rawText.includes(secretPassword), false);
  assert.equal(statusAfter.rawText.includes(fakeApi.trustedToken), false);
  assert.equal(statusAfter.rawText.includes(fakeApi.currentToken), false);

  // Toggle one centre off (Conservatorio) and one child off (Pablo)
  const pablo = verified.body.account.children.find((c: any) => c.simpleName === "Pablo");
  const updated = await reqJson(`/api/sources/ipasen/accounts/${accountId}`, {
    method: "PUT",
    body: {
      children: [
        {
          key: ana.key,
          displayName: "Anita",
          enabled: true,
          centres: [
            { enrollment: FAKE_ANA_SCHOOL, enabled: true },
            { enrollment: FAKE_ANA_CONSERVATORIO, enabled: false },
          ],
        },
        {
          key: pablo.key,
          enabled: false,
          centres: [{ enrollment: pablo.centres[0].enrollment, enabled: true }],
        },
      ],
    },
  });
  assert.equal(updated.status, 200);
  const updatedAna = updated.body.account.children.find((c: any) => c.simpleName === "Ana");
  assert.equal(updatedAna.displayName, "Anita");
  assert.equal(
    updatedAna.centres.find((c: any) => c.enrollment === FAKE_ANA_CONSERVATORIO).enabled,
    false,
  );
  assert.equal(
    updated.body.account.children.find((c: any) => c.simpleName === "Pablo").enabled,
    false,
  );

  // Accounts listing never exposes secrets
  const listed = await reqJson("/api/sources/ipasen/accounts");
  assert.equal(listed.status, 200);
  assert.equal(listed.rawText.includes(secretPassword), false);
  assert.equal(listed.rawText.includes(fakeApi.trustedToken), false);
  assert.equal(listed.rawText.includes(fakeApi.currentToken), false);
});

test("ignore topics route edits filter behavior and /api/status exposes last sync ignored and merged counts", async () => {
  // Default ignore topics when never set
  const defaultSettings = await reqJson("/api/sources/ipasen/settings");
  assert.equal(defaultSettings.status, 200);
  assert.deepEqual(defaultSettings.body.ignoreTopics, ["comedor", "canteen", "AMPA"]);

  const badPut = await reqJson("/api/sources/ipasen/settings", {
    method: "PUT",
    body: { ignoreTopics: "not-an-array" },
  });
  assert.equal(badPut.status, 400);

  // Re-enable Pablo so both children are tracked for dedupe check
  const accountsRes = await reqJson("/api/sources/ipasen/accounts");
  const account = accountsRes.body.accounts[0];
  const ana = account.children.find((c: any) => c.simpleName === "Ana");
  const pablo = account.children.find((c: any) => c.simpleName === "Pablo");
  await reqJson(`/api/sources/ipasen/accounts/${account.id}`, {
    method: "PUT",
    body: {
      children: [
        { key: ana.key, enabled: true, centres: [{ enrollment: FAKE_ANA_SCHOOL, enabled: true }] },
        {
          key: pablo.key,
          enabled: true,
          centres: [{ enrollment: FAKE_PABLO_SCHOOL, enabled: true }],
        },
      ],
    },
  });

  const todayStr = formatSpanishDate(fakeApi.today);
  fakeApi.messagesPages[1]!.push(
    {
      id: 901,
      id_message: 9010,
      enrollment: Number(FAKE_ANA_SCHOOL),
      isread: false,
      sender: "Secretaría",
      subject: "Comedor mayo",
      body_message: "<p>Menú del mes disponible.</p>",
      date: `${todayStr} 09:00`,
      has_adj: false,
    },
    {
      id: 902,
      id_message: 9020,
      enrollment: Number(FAKE_ANA_SCHOOL),
      isread: false,
      sender: "Dirección",
      subject: "Jornada cultural",
      body_message: "<p>El viernes celebraremos la jornada cultural en el patio central.</p>",
      date: `${todayStr} 09:10`,
      has_adj: false,
    },
    {
      id: 903,
      id_message: 9030,
      enrollment: Number(FAKE_PABLO_SCHOOL),
      isread: false,
      sender: "Dirección",
      subject: "Jornada cultural infantil",
      body_message: "<p>El viernes celebraremos la jornada cultural en el patio central!</p>",
      date: `${todayStr} 09:12`,
      has_adj: false,
    },
  );

  const sync1 = await reqJson(`/api/sources/ipasen/accounts/${account.id}/sync`, {
    method: "POST",
    body: {},
  });
  assert.equal(sync1.status, 200);
  assert.equal(sync1.body.ignored, 1);
  assert.deepEqual(sync1.body.ignoredByTopic, { comedor: 1 });
  assert.equal(sync1.body.merged, 1);

  // /api/status exposes the last run's ignored and merged counts for Monitor
  const status1 = await reqJson("/api/status");
  assert.equal(status1.status, 200);
  assert.equal(status1.body.sources.ipasen.lastSync.ignored, 1);
  assert.deepEqual(status1.body.sources.ipasen.lastSync.ignoredByTopic, { comedor: 1 });
  assert.equal(status1.body.sources.ipasen.lastSync.merged, 1);

  // Edit ignore topics via the route: replace defaults with ["uniforme"]
  const edited = await reqJson("/api/sources/ipasen/settings", {
    method: "PUT",
    body: { ignoreTopics: ["  uniforme ", "Uniforme", ""] },
  });
  assert.equal(edited.status, 200);
  assert.deepEqual(edited.body.ignoreTopics, ["uniforme"]);

  // Add one comedor message (now kept) and one uniforme message (now dropped)
  fakeApi.messagesPages[1]!.push(
    {
      id: 904,
      id_message: 9040,
      enrollment: Number(FAKE_ANA_SCHOOL),
      isread: false,
      sender: "Secretaría",
      subject: "Comedor junio",
      body_message: "<p>Aviso especial de horarios del servicio en junio.</p>",
      date: `${todayStr} 10:00`,
      has_adj: false,
    },
    {
      id: 905,
      id_message: 9050,
      enrollment: Number(FAKE_ANA_SCHOOL),
      isread: false,
      sender: "Secretaría",
      subject: "Pedido de uniforme",
      body_message: "<p>Plazo abierto para reservar chándal escolar.</p>",
      date: `${todayStr} 10:05`,
      has_adj: false,
    },
  );

  const sync2 = await reqJson(`/api/sources/ipasen/accounts/${account.id}/sync`, {
    method: "POST",
    body: {},
  });
  assert.equal(sync2.status, 200);
  assert.equal(sync2.body.collected, 1);
  assert.equal(sync2.body.ignored, 1);
  assert.deepEqual(sync2.body.ignoredByTopic, { uniforme: 1 });
  assert.equal(sync2.body.merged, 0);

  const status2 = await reqJson("/api/status");
  assert.equal(status2.body.sources.ipasen.lastSync.ignored, 1);
  assert.deepEqual(status2.body.sources.ipasen.lastSync.ignoredByTopic, { uniforme: 1 });
  assert.equal(status2.body.sources.ipasen.lastSync.merged, 0);

  // Clearing ignore topics persists empty list rather than reverting to defaults
  const cleared = await reqJson("/api/sources/ipasen/settings", {
    method: "PUT",
    body: { ignoreTopics: [] },
  });
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.body.ignoreTopics, []);
  const afterClear = await reqJson("/api/sources/ipasen/settings");
  assert.deepEqual(afterClear.body.ignoreTopics, []);
});
