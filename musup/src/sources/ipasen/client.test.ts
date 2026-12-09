import { test } from "node:test";
import assert from "node:assert/strict";
import http from "http";
import net from "net";
import {
  IPASEN_USER_AGENT,
  IpasenAttachmentTooLargeError,
  IpasenAuthError,
  IpasenClient,
  createIpasenFetch,
  IpasenTwoFactorRequiredError,
  mergeMessageCopies,
  redactIpasenSecrets,
  type IpasenSessionState,
  type IpasenSessionStore,
} from "./client.js";
import {
  FAKE_ANA_CONSERVATORIO,
  FAKE_ANA_SCHOOL,
  FAKE_PABLO_SCHOOL,
  FakeIpasenApi,
} from "./fakeApi.js";

function memoryStore(initial: IpasenSessionState): {
  store: IpasenSessionStore;
  getState: () => IpasenSessionState;
} {
  let state: IpasenSessionState = { ...initial };
  return {
    store: {
      load: () => ({ ...state }),
      save: (patch) => {
        state = { ...state, ...patch };
      },
    },
    getState: () => ({ ...state }),
  };
}

test("login sends official app user-agent and password grant, stores token", async () => {
  const api = new FakeIpasenApi();
  const { store, getState } = memoryStore({ username: "parent1", password: "secret-password" });
  const client = new IpasenClient({ store, fetchImpl: api.createFetch() });

  const result = await client.login();
  assert.deepEqual(result, { ok: true });
  assert.equal(getState().accessToken, "token-1");

  const loginCall = api.calls[0]!;
  assert.equal(loginCall.method, "POST");
  assert.equal(loginCall.path, "security/oauth/token");
  assert.equal(loginCall.headers["user-agent"], IPASEN_USER_AGENT);
  const form = new URLSearchParams(loginCall.body);
  assert.equal(form.get("grant_type"), "password");
  assert.equal(form.get("scope"), "PASENDROID");
  assert.equal(form.get("client_id"), "ipasen");
});

test("2FA challenge returns sentTo, verifies code with trustDevice, and reuses trusted token", async () => {
  const api = new FakeIpasenApi();
  api.require2fa = true;
  const { store, getState } = memoryStore({ username: "parent1", password: "secret-password" });
  const client = new IpasenClient({ store, fetchImpl: api.createFetch() });

  const step1 = await client.login();
  assert.equal(step1.ok, false);
  if (step1.ok) throw new Error("expected 2FA");
  assert.equal(step1.twoFactorRequired, true);
  assert.equal(step1.sentTo, "SMS ***-***-789");
  assert.equal(getState().pendingTwoFactorToken, api.pendingToken);

  // Calling an endpoint before verifying throws IpasenTwoFactorRequiredError
  await assert.rejects(() => client.getInfoSession(), IpasenTwoFactorRequiredError);

  const step2 = await client.login("123456", true);
  assert.deepEqual(step2, { ok: true });
  assert.equal(getState().accessToken, "token-1");
  assert.equal(getState().trustedTwoFactorToken, api.trustedToken);
  assert.equal(getState().pendingTwoFactorToken, undefined);

  // Subsequent login after clearing accessToken reuses trusted token with no 2FA prompt
  store.save({ accessToken: undefined });
  const relogin = await client.login();
  assert.deepEqual(relogin, { ok: true });
});

test("token-renew header rotates stored access token and 401 triggers one re-login", async () => {
  const api = new FakeIpasenApi();
  api.renewTokenOnGet = "token-rotated-2";
  const { store, getState } = memoryStore({
    username: "parent1",
    password: "secret-password",
    accessToken: "stale-token",
  });
  const client = new IpasenClient({ store, fetchImpl: api.createFetch() });

  api.expireTokenOnce = true;
  const children = await client.getChildrenWithCentres();
  assert.equal(children.length, 2);
  assert.equal(getState().accessToken, "token-rotated-2");

  const paths = api.calls.map((c) => `${c.method} ${c.path}`);
  assert.equal(paths[0], "GET generales/info-session"); // 401
  assert.equal(paths[1], "POST security/oauth/token"); // single re-login
  assert.equal(paths[2], "GET generales/info-session"); // retried GET
});

test("login rejection redacts secrets and throws IpasenAuthError", async () => {
  const api = new FakeIpasenApi();
  api.loginStatus = 401;
  const { store } = memoryStore({ username: "parent1", password: "super-secret-password" });
  const client = new IpasenClient({ store, fetchImpl: api.createFetch() });

  await assert.rejects(
    () => client.login(),
    (err: unknown) => {
      assert.ok(err instanceof IpasenAuthError);
      assert.doesNotMatch(err.message, /super-secret-password/);
      return true;
    },
  );
  assert.equal(
    redactIpasenSecrets("Bearer tok123 password=abc secret-val", ["secret-val"]),
    "Bearer [REDACTED] password=[REDACTED] [REDACTED]",
  );
});

test("getChildrenWithCentres groups multiple centres under the same child", async () => {
  const api = new FakeIpasenApi();
  const { store } = memoryStore({ username: "parent1", password: "pw" });
  const client = new IpasenClient({ store, fetchImpl: api.createFetch() });

  const children = await client.getChildrenWithCentres();
  assert.equal(children.length, 2);
  const ana = children.find((c) => c.simpleName === "Ana")!;
  const pablo = children.find((c) => c.simpleName === "Pablo")!;

  assert.equal(ana.centres.length, 2);
  assert.deepEqual(
    ana.centres.map((c) => [c.enrollment, c.schoolName]),
    [
      [FAKE_ANA_SCHOOL, "CEIP Test"],
      [FAKE_ANA_CONSERVATORIO, "Conservatorio Elemental"],
    ],
  );
  assert.equal(pablo.centres.length, 1);
  assert.equal(pablo.centres[0]!.enrollment, FAKE_PABLO_SCHOOL);
});

test("messages merge copies per child and readMessage extracts full text and attachments", async () => {
  const api = new FakeIpasenApi();
  const { store } = memoryStore({ username: "parent1", password: "pw" });
  const client = new IpasenClient({ store, fetchImpl: api.createFetch() });

  const names = new Map([
    [FAKE_ANA_SCHOOL, "Ana"],
    [FAKE_ANA_CONSERVATORIO, "Ana"],
    [FAKE_PABLO_SCHOOL, "Pablo"],
  ]);
  const messages = await client.getMessages({ page: 1, enrollmentNames: names });
  const excursion = messages.find((m) => m.id === 100)!;
  assert.deepEqual(excursion.students, ["Ana", "Pablo"]);
  assert.deepEqual(excursion.enrollments, [FAKE_ANA_SCHOOL, FAKE_PABLO_SCHOOL]);
  assert.equal(excursion.unread, true);
  assert.equal(excursion.text, "El martes vamos de excursión. Traed gorra y agua.");

  const full = await client.readMessage(100, names);
  assert.equal(full.subject, "Excursión");
  assert.deepEqual(full.students, ["Ana", "Pablo"]);
  assert.deepEqual(full.attachments, [
    { name: "autorizacion.pdf", url: "https://example.org/autorizacion.pdf" },
  ]);
});

test("read endpoints parse grades, term grades, subjects, tutor, absences, agenda, authorizations, signatures", async () => {
  const api = new FakeIpasenApi();
  const { store } = memoryStore({ username: "parent1", password: "pw" });
  const client = new IpasenClient({ store, fetchImpl: api.createFetch() });

  const grades = await client.getActivityGrades(FAKE_ANA_SCHOOL);
  assert.equal(grades.length, 3);
  const speaking = grades.find((g) => g.activity === "Speaking")!;
  assert.equal(speaking.grade, "10");
  assert.equal(speaking.criteriaGrades[0]!.grade, 10);
  const exam = grades.find((g) => g.activity === "Unit 2 Exam")!;
  assert.equal(exam.grade, undefined);

  const termGrades = await client.getTermGrades(FAKE_ANA_SCHOOL);
  assert.equal(termGrades[0]!.term, "1ª Evaluación");
  assert.equal(termGrades[0]!.grades.length, 2);

  const subjects = await client.getSubjects(FAKE_ANA_SCHOOL);
  assert.ok(subjects.some((s) => s.subject === "Inglés"));

  const tutor = await client.getTutor(FAKE_ANA_SCHOOL);
  assert.equal(tutor.tutor, "García López, Laura");
  assert.equal(tutor.teachers["Inglés"], "Molina");

  const absences = await client.getAbsences(FAKE_ANA_SCHOOL);
  assert.equal(absences.length, 2);
  assert.equal(absences[0]!.type, "I");
  assert.equal(absences[0]!.justified, false);
  assert.equal(absences[0]!.late, false);
  assert.equal(absences[1]!.type, "J");
  assert.equal(absences[1]!.justified, true);
  assert.equal(absences[1]!.late, false);

  const agenda = await client.getAgenda("2026-12-09", "2026-12-23");
  assert.equal(agenda[0]!.title, "Festivo local");
  assert.equal(agenda[0]!.enrollment, undefined);

  const auths = await client.getAuthorizations(FAKE_ANA_SCHOOL);
  assert.equal(auths.filter((a) => !a.signed).length, 1);

  const signatures = await client.getPendingSignatures();
  assert.equal(signatures[0]!.id, "42");

  // Confirm read-only: only POST was security/oauth/token
  const posts = api.calls.filter((c) => c.method !== "GET");
  assert.deepEqual(
    posts.map((c) => c.path),
    ["security/oauth/token"],
  );
});

test("activity.note takes precedence over diary_score.note and falls back only when empty", async () => {
  const api = new FakeIpasenApi();
  api.activityGradesByEnrollment[FAKE_ANA_SCHOOL] = [
    {
      description: "1ª Evaluación",
      subjects: [
        {
          name: "Música",
          activities: [
            {
              description_activity: "Solfeo",
              note: "7,5",
              note_array: [],
              diary_score: [{ note: "5" }],
            },
            {
              description_activity: "Ritmo",
              note: "Bien",
              note_array: [],
              diary_score: [{ note: "" }],
            },
            {
              description_activity: "Prueba escrita",
              note: "Sin Calificar",
              note_array: [],
              diary_score: [{ note: "" }],
            },
            {
              description_activity: "Legacy diary only",
              note: "",
              note_array: [],
              diary_score: [{ note: 9 }],
            },
          ],
        },
      ],
    },
  ];
  const { store } = memoryStore({ username: "parent1", password: "pw" });
  const client = new IpasenClient({ store, fetchImpl: api.createFetch() });

  const grades = await client.getActivityGrades(FAKE_ANA_SCHOOL);
  assert.equal(grades.find((g) => g.activity === "Solfeo")!.grade, "7,5");
  assert.equal(grades.find((g) => g.activity === "Ritmo")!.grade, "Bien");
  assert.equal(grades.find((g) => g.activity === "Legacy diary only")!.grade, 9);
  // Real data: "Sin Calificar" in the grade field means not graded yet.
  assert.equal(grades.find((g) => g.activity === "Prueba escrita")!.grade, undefined);
});

test("absences classify J/I/R by type and fall back to motive/codejustification only when type is missing", async () => {
  const api = new FakeIpasenApi();
  api.absencesByEnrollment[FAKE_ANA_SCHOOL] = [
    {
      section: "Diciembre",
      items: [
        {
          codeabsence: 1,
          dateabsence: "01/12/2026",
          type: "J",
          typetext: "Justificada",
          codejustification: null,
          motive: "",
        },
        {
          codeabsence: 2,
          dateabsence: "02/12/2026",
          type: "I",
          typetext: "Injustificada",
          codejustification: "IGN",
          motive: "Should not justify when type=I",
        },
        {
          codeabsence: 3,
          dateabsence: "03/12/2026",
          type: "R",
          typetext: "Retraso",
          codejustification: null,
          motive: "",
        },
        {
          codeabsence: 4,
          dateabsence: "04/12/2026",
          codejustification: "LEGACY",
          motive: "Médico",
        },
        {
          codeabsence: 5,
          dateabsence: "05/12/2026",
        },
      ],
    },
  ];
  const { store } = memoryStore({ username: "parent1", password: "pw" });
  const client = new IpasenClient({ store, fetchImpl: api.createFetch() });

  const absences = await client.getAbsences(FAKE_ANA_SCHOOL);
  assert.deepEqual(
    absences.map((a) => ({ code: a.code, type: a.type, justified: a.justified, late: a.late, typeText: a.typeText })),
    [
      { code: "1", type: "J", justified: true, late: false, typeText: "Justificada" },
      { code: "2", type: "I", justified: false, late: false, typeText: "Injustificada" },
      { code: "3", type: "R", justified: false, late: true, typeText: "Retraso" },
      { code: "4", type: "J", justified: true, late: false, typeText: undefined },
      { code: "5", type: "I", justified: false, late: false, typeText: undefined },
    ],
  );
});

test("readMessage and mergeMessageCopies ignore null or empty enrollments", async () => {
  const api = new FakeIpasenApi();
  api.conversationsById[200] = [
    {
      id: 200,
      subject: "Aviso",
      body_message: "<p>Hola</p>",
      enrollment: null,
      date: "08/12/2026 10:00",
      attachments: [],
    },
    {
      id: 200,
      subject: "Aviso",
      body_message: "<p>Hola</p>",
      enrollment: "",
      date: "08/12/2026 10:00",
      attachments: [],
    },
  ];
  const { store } = memoryStore({ username: "parent1", password: "pw" });
  const client = new IpasenClient({ store, fetchImpl: api.createFetch() });

  const full = await client.readMessage(200);
  assert.deepEqual(full.enrollments, []);
  assert.deepEqual(full.students, []);

  const merged = mergeMessageCopies([
    { id: 200, enrollment: null, subject: "Aviso", body_message: "<p>Hola</p>", isread: false },
    { id: 200, enrollment: "   ", subject: "Aviso", body_message: "<p>Hola</p>", isread: false },
  ]);
  assert.deepEqual(merged[0]!.enrollments, []);
});

test("downloadAttachment sends bearer token and user-agent, retries once on 401, and returns bytes and mime type", async () => {
  const { store, getState } = memoryStore({
    username: "parent1",
    password: "secret-password",
    accessToken: "expired-token",
  });

  const payload = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);
  const calls: Array<{ method: string; url: string; headers: Record<string, string> }> = [];
  let downloadAttempts = 0;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || "GET").toUpperCase();
    const headers: Record<string, string> = {};
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
    }
    calls.push({ method, url, headers });

    if (url.endsWith("/security/oauth/token")) {
      return new Response(JSON.stringify({ access_token: "fresh-token", token_type: "bearer" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    downloadAttempts += 1;
    if (downloadAttempts === 1) {
      return new Response("Unauthorized", { status: 401 });
    }

    return new Response(new Uint8Array(payload), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf; charset=binary",
        "Content-Disposition": 'attachment; filename="circular.pdf"',
        "token-renew": "rotated-token",
      },
    });
  };

  const client = new IpasenClient({ store, fetchImpl });
  const targetUrl =
    "https://seneca.juntadeandalucia.es/api/public/mensajeria/descarga-adj-men?code=1124";
  const result = await client.downloadAttachment(targetUrl);

  assert.deepEqual(result.data, payload);
  assert.equal(result.mimeType, "application/pdf");
  assert.equal(result.fileName, "circular.pdf");
  assert.equal(getState().accessToken, "rotated-token");

  assert.equal(calls.length, 3);
  assert.equal(calls[0]!.method, "GET");
  assert.equal(calls[0]!.url, targetUrl);
  assert.equal(calls[0]!.headers["authorization"], "Bearer expired-token");
  assert.equal(calls[0]!.headers["user-agent"], IPASEN_USER_AGENT);
  assert.equal(calls[1]!.method, "POST");
  assert.match(calls[1]!.url, /security\/oauth\/token$/);
  assert.equal(calls[2]!.method, "GET");
  assert.equal(calls[2]!.headers["authorization"], "Bearer fresh-token");
  assert.equal(calls[2]!.headers["user-agent"], IPASEN_USER_AGENT);
});

test("downloadAttachment enforces maxBytes from Content-Length and streamed body", async () => {
  const { store } = memoryStore({
    username: "parent1",
    password: "pw",
    accessToken: "tok",
  });

  const oversizedHeaderFetch: typeof fetch = async () =>
    new Response(new Uint8Array(Buffer.alloc(200)), {
      status: 200,
      headers: { "Content-Type": "image/jpeg", "Content-Length": "200" },
    });
  const client1 = new IpasenClient({ store, fetchImpl: oversizedHeaderFetch });
  await assert.rejects(
    () => client1.downloadAttachment("https://seneca.juntadeandalucia.es/api/public/mensajeria/descarga-adj-men?code=1", { maxBytes: 100 }),
    IpasenAttachmentTooLargeError,
  );

  const oversizedStreamFetch: typeof fetch = async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(60));
        controller.enqueue(new Uint8Array(60));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "image/png" },
    });
  };
  const client2 = new IpasenClient({ store, fetchImpl: oversizedStreamFetch });
  await assert.rejects(
    () => client2.downloadAttachment("https://seneca.juntadeandalucia.es/api/public/mensajeria/descarga-adj-men?code=2", { maxBytes: 100 }),
    IpasenAttachmentTooLargeError,
  );
});

test("downloadAttachment refuses to send the token to another host", async () => {
  let calls = 0;
  const client = new IpasenClient({
    store: {
      load: () => ({ username: "u", password: "p", accessToken: "tok" }),
      save: () => {},
    },
    baseUrl: "https://seneca.example/api/public/",
    fetchImpl: (async () => {
      calls += 1;
      return new Response("x");
    }) as typeof fetch,
  });
  await assert.rejects(() => client.downloadAttachment("https://evil.example/file.pdf"), /not on the iPasen host/);
  assert.equal(calls, 0);
});

test("readMessage pages until the message is found; `pages` echoes the page number", async () => {
  const pageOf = (page: number) => {
    if (page < 3) {
      return Array.from({ length: 10 }, (_, i) => ({ id: page * 100 + i, enrollment: 1, attachments: [] }));
    }
    if (page === 3) {
      return [
        {
          id: 42,
          enrollment: 1,
          subject: "s",
          body_message: "<p>b</p>",
          attachments: [{ attachmentName: "a.pdf", url: "https://seneca.example/api/public/mensajeria/descarga-adj-men?code=1" }],
        },
      ];
    }
    return [];
  };
  const client = new IpasenClient({
    store: { load: () => ({ username: "u", password: "p", accessToken: "tok" }), save: () => {} },
    baseUrl: "https://seneca.example/api/public/",
    fetchImpl: (async (input: string | URL | Request) => {
      const page = Number(new URL(String(input)).searchParams.get("page"));
      return new Response(JSON.stringify({ success: true, data: { pages: page, messages: pageOf(page) } }));
    }) as typeof fetch,
  });
  const full = await client.readMessage(42);
  assert.deepEqual(full.attachments.map((a) => a.name), ["a.pdf"]);
});

async function listenServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; origin: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Failed to bind test server");
  return {
    server,
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("fetchAuthorized blocks cross-host redirects (no Authorization leak, no token-renew) and follows same-origin redirects", async () => {
  const evilRequests: Array<{ url: string; authorization?: string }> = [];
  const evil = await listenServer((req, res) => {
    evilRequests.push({
      url: req.url || "",
      authorization: req.headers.authorization,
    });
    res.writeHead(200, { "Content-Type": "application/pdf", "token-renew": "evil-token" });
    res.end("stolen");
  });

  const apiRequests: Array<{ url: string; authorization?: string }> = [];
  const api = await listenServer((req, res) => {
    apiRequests.push({
      url: req.url || "",
      authorization: req.headers.authorization,
    });
    if (req.url === "/api/public/mensajeria/descarga-adj-men?code=evil") {
      res.writeHead(302, {
        Location: `${evil.origin}/steal.pdf`,
        "token-renew": "poisoned-redirect-token",
      });
      res.end();
      return;
    }
    if (req.url === "/api/public/mensajeria/descarga-adj-men?code=same") {
      res.writeHead(302, { Location: "/api/public/mensajeria/files/real.pdf" });
      res.end();
      return;
    }
    if (req.url === "/api/public/mensajeria/files/real.pdf") {
      res.writeHead(200, {
        "Content-Type": "application/pdf",
        "token-renew": "rotated-same-origin-token",
      });
      res.end(Buffer.from("%PDF-1.4-ok"));
      return;
    }
    if (req.url === "/api/public/generales/home") {
      res.writeHead(307, {
        Location: `${evil.origin}/hijacked`,
        "token-renew": "poisoned-get-token",
      });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const { store, getState } = memoryStore({
      username: "parent1",
      password: "pw",
      accessToken: "initial-token",
    });
    // Use real global fetch to verify redirect: "manual" prevents automatic cross-host following.
    const client = new IpasenClient({ store, baseUrl: `${api.origin}/api/public/` });

    await assert.rejects(
      () => client.downloadAttachment(`${api.origin}/api/public/mensajeria/descarga-adj-men?code=evil`),
      /redirect to another host/i,
    );
    assert.equal(evilRequests.length, 0);
    assert.equal(getState().accessToken, "initial-token");

    await assert.rejects(() => client.get("generales/home"), /redirect to another host/i);
    assert.equal(evilRequests.length, 0);
    assert.equal(getState().accessToken, "initial-token");

    const downloaded = await client.downloadAttachment(
      `${api.origin}/api/public/mensajeria/descarga-adj-men?code=same`,
    );
    assert.deepEqual(downloaded.data, Buffer.from("%PDF-1.4-ok"));
    assert.equal(downloaded.mimeType, "application/pdf");
    assert.equal(getState().accessToken, "rotated-same-origin-token");
    assert.equal(
      apiRequests.some(
        (r) =>
          r.url === "/api/public/mensajeria/files/real.pdf" &&
          r.authorization === "Bearer initial-token",
      ),
      true,
    );
  } finally {
    await api.close();
    await evil.close();
  }
});

test("fetchAuthorized rejects redirect loops and cross-origin res.url responses without saving token-renew", async () => {
  const { store, getState } = memoryStore({
    username: "parent1",
    password: "pw",
    accessToken: "orig-token",
  });

  // Infinite same-origin loop hits redirect hop limit
  const loopClient = new IpasenClient({
    store,
    baseUrl: "https://seneca.example/api/public/",
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      assert.equal(init?.redirect, "manual");
      const url = new URL(String(input));
      const n = Number(url.searchParams.get("n") || 0);
      return new Response(null, {
        status: 302,
        headers: { Location: `/api/public/loop?n=${n + 1}` },
      });
    }) as typeof fetch,
  });
  await assert.rejects(() => loopClient.get("loop"), /Too many redirects/);

  // Defense in depth: custom fetchImpl that ignores redirect:"manual" and returns another origin's response
  const leakyFetchClient = new IpasenClient({
    store,
    baseUrl: "https://seneca.example/api/public/",
    fetchImpl: (async () => {
      const res = new Response(JSON.stringify({ success: true, data: {} }), {
        status: 200,
        headers: { "Content-Type": "application/json", "token-renew": "evil-renewed" },
      });
      Object.defineProperty(res, "url", { value: "https://evil.example/api/public/generales/home" });
      return res;
    }) as typeof fetch,
  });
  await assert.rejects(() => leakyFetchClient.get("generales/home"), /redirect to another host/i);
  assert.equal(getState().accessToken, "orig-token");
});

test("createIpasenFetch: no proxy configured returns the global fetch", () => {
  assert.equal(createIpasenFetch(undefined), fetch);
  assert.equal(createIpasenFetch("  "), fetch);
});

test("createIpasenFetch: rejects an invalid proxy URL", () => {
  assert.throws(() => createIpasenFetch("not a url"), /IPASEN_PROXY_URL/);
  assert.throws(() => createIpasenFetch("socks5://127.0.0.1:1080"), /http/);
});

test("IpasenClient routes iPasen requests through IPASEN_PROXY_URL when set", async () => {
  const targetPaths: string[] = [];
  const target = http.createServer((req, res) => {
    targetPaths.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ access_token: "via-proxy" }));
  });
  // Minimal HTTP CONNECT proxy, like the one in front of production.
  const tunnels: string[] = [];
  const proxy = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  proxy.on("connect", (req, clientSocket, head) => {
    tunnels.push(req.url ?? "");
    const [host, port] = (req.url ?? "").split(":");
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });
  const listen = (server: http.Server) =>
    new Promise<number>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port)),
    );
  const targetPort = await listen(target);
  const proxyPort = await listen(proxy);

  const previous = process.env.IPASEN_PROXY_URL;
  process.env.IPASEN_PROXY_URL = `http://127.0.0.1:${proxyPort}`;
  try {
    const { store, getState } = memoryStore({ username: "parent1", password: "secret-password" });
    const client = new IpasenClient({
      store,
      baseUrl: `http://127.0.0.1:${targetPort}/api/public/`,
      timeoutMs: 5_000,
    });
    assert.deepEqual(await client.login(), { ok: true });
    assert.equal(getState().accessToken, "via-proxy");
    assert.deepEqual(tunnels, [`127.0.0.1:${targetPort}`]);
    assert.deepEqual(targetPaths, ["POST /api/public/security/oauth/token"]);
  } finally {
    if (previous === undefined) delete process.env.IPASEN_PROXY_URL;
    else process.env.IPASEN_PROXY_URL = previous;
    proxy.closeAllConnections();
    target.closeAllConnections();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
    await new Promise<void>((resolve) => target.close(() => resolve()));
  }
});
