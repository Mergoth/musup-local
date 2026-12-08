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
const { FakeIpasenApi, FAKE_ANA_CONSERVATORIO, FAKE_ANA_SCHOOL } = await import("./fakeApi.js");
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
