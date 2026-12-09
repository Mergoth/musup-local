import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "musup-ipasen-collect-"));

const { clearSourceSeen, initDatabase, listEvents, updateSettings } = await import(
  "../../db/database.js"
);
const { initStore } = await import("../../store.js");
const { collectPolledSources, registerSources, resetSourceAlertStateForTests } = await import(
  "../registry.js"
);
const { runDigest } = await import("../../digest/digestService.js");
const { IpasenClient } = await import("./client.js");
const {
  FAKE_ANA_CONSERVATORIO,
  FAKE_ANA_SCHOOL,
  FAKE_PABLO_SCHOOL,
  FakeIpasenApi,
  addUtcDays,
  formatSpanishDate,
} = await import("./fakeApi.js");
const {
  collectIpasenAccount,
  connectIpasenAccount,
  ipasenSource,
  resetIpasenClientFactory,
  setIpasenClientFactory,
} = await import("./collector.js");
const {
  deleteIpasenAccount,
  getIpasenAccount,
  updateIpasenAccount,
  upsertIpasenAccount,
} = await import("./configStore.js");
const { createFileSessionStore, writeIpasenCredentials } = await import("./credentialsStore.js");

let fakeApi: InstanceType<typeof FakeIpasenApi>;
let accountId = "";

before(async () => {
  await initDatabase();
  initStore();
  updateSettings({ summarizationEnabled: true });
  fakeApi = new FakeIpasenApi();
  setIpasenClientFactory(
    (id) =>
      new IpasenClient({
        store: createFileSessionStore(id),
        fetchImpl: fakeApi.createFetch(),
      }),
  );
  registerSources([ipasenSource]);
});

after(() => {
  resetIpasenClientFactory();
});

async function setupFreshAccount(): Promise<string> {
  if (accountId) deleteIpasenAccount(accountId);
  clearSourceSeen("ipasen");
  resetSourceAlertStateForTests();
  fakeApi = new FakeIpasenApi();
  const created = upsertIpasenAccount({
    label: "Mum",
    username: "parent1",
    password: "secret-password",
    enabled: true,
  });
  accountId = created.id;
  const connected = await connectIpasenAccount(accountId);
  assert.equal(connected.ok, true);
  return accountId;
}

test("first run covers only last 14 days, emits all item types, and second run emits nothing new", async () => {
  await setupFreshAccount();
  const account = getIpasenAccount(accountId)!;

  const firstItems = await collectIpasenAccount(account, { now: fakeApi.today });
  const kinds = new Set(firstItems.map((i) => i.kind));

  assert.ok(kinds.has("message"));
  assert.ok(kinds.has("notice"));
  assert.ok(kinds.has("grade"));
  assert.ok(kinds.has("term_grade"));
  assert.ok(kinds.has("activity"));
  assert.ok(kinds.has("absence"));
  assert.ok(kinds.has("event"));
  assert.ok(kinds.has("authorization"));
  assert.ok(kinds.has("signature"));

  // Old (>14 days) message #90 and old grade "Old Baseline Quiz" must NOT be emitted
  assert.equal(
    firstItems.some((i) => i.text.includes("Circular antigua")),
    false,
  );
  assert.equal(
    firstItems.some((i) => i.text.includes("Old Baseline Quiz")),
    false,
  );

  // Recent items from both of Ana's centres are present
  assert.ok(firstItems.some((i) => i.kind === "grade" && i.text.includes("Speaking")));
  assert.ok(firstItems.some((i) => i.kind === "grade" && i.text.includes("Audición de otoño")));
  assert.ok(firstItems.some((i) => i.kind === "activity" && i.text.includes("Unit 2 Exam")));
  assert.ok(firstItems.some((i) => i.kind === "term_grade" && i.text.includes("1ª Evaluación")));
  assert.ok(firstItems.some((i) => i.kind === "absence" && i.text.includes("Lengua")));
  assert.ok(firstItems.some((i) => i.kind === "event" && i.text.includes("Festivo local")));
  assert.ok(
    firstItems.some((i) => i.kind === "authorization" && i.text.includes("Excursión al museo")),
  );
  assert.ok(
    firstItems.some((i) => i.kind === "signature" && i.text.includes("Autorización fotos")),
  );

  // Signed authorization AUT2 is NOT emitted
  assert.equal(
    firstItems.some((i) => i.text.includes("Salida parque")),
    false,
  );

  // Second run with unchanged data emits NOTHING new
  const secondItems = await collectIpasenAccount(account, { now: fakeApi.today });
  assert.equal(secondItems.length, 0);
});

test("disabling a centre within a child drops only that centre's items", async () => {
  await setupFreshAccount();
  const account = getIpasenAccount(accountId)!;
  const ana = account.children.find((c) => c.simpleName === "Ana")!;
  const pablo = account.children.find((c) => c.simpleName === "Pablo")!;

  updateIpasenAccount(accountId, {
    children: [
      {
        key: ana.key,
        enabled: true,
        centres: [
          { enrollment: FAKE_ANA_SCHOOL, enabled: true },
          { enrollment: FAKE_ANA_CONSERVATORIO, enabled: false },
        ],
      },
      {
        key: pablo.key,
        enabled: false,
        centres: [{ enrollment: FAKE_PABLO_SCHOOL, enabled: true }],
      },
    ],
  });

  const updated = getIpasenAccount(accountId)!;
  const items = await collectIpasenAccount(updated, { now: fakeApi.today });

  // School items for Ana are present
  assert.ok(items.some((i) => i.text.includes("Speaking")));
  // Conservatorio items for Ana are excluded
  assert.equal(
    items.some((i) => i.text.includes("Audición de otoño")),
    false,
  );
  assert.equal(
    items.some((i) => i.text.includes("Concierto de Navidad")),
    false,
  );
});

test("grade and term grade changes emit exact old and new values", async () => {
  await setupFreshAccount();
  const account = getIpasenAccount(accountId)!;

  await collectIpasenAccount(account, { now: fakeApi.today });

  // Mutate Ana's Speaking grade 10 -> 8 and Matemáticas term grade 8 -> 9
  const englishActivities = (
    fakeApi.activityGradesByEnrollment[FAKE_ANA_SCHOOL]![0]!.subjects as any[]
  )[0].activities;
  englishActivities[0].diary_score = [
    {
      delivery_date: formatSpanishDate(fakeApi.today),
      note: 8,
      note_array: [{ note: 8, description: "ING.1" }],
    },
  ];
  (fakeApi.termGradesByEnrollment[FAKE_ANA_SCHOOL]![0]!.grades as any[])[1].grade = "9";

  const changedItems = await collectIpasenAccount(account, { now: fakeApi.today });
  const gradeChange = changedItems.find((i) => i.kind === "grade");
  assert.ok(gradeChange);
  assert.match(gradeChange.text, /changed 10 \(criteria: 10\) → 8 \(criteria: 8\)/);

  const termChange = changedItems.find((i) => i.kind === "term_grade");
  assert.ok(termChange);
  assert.match(termChange.text, /Matemáticas changed 8 → 9/);
});

test("signature inbox timeout falls back to home counter", async () => {
  await setupFreshAccount();
  fakeApi.timeoutSignatures = true;
  fakeApi.signatureHomeCount = 2;

  const account = getIpasenAccount(accountId)!;
  const items = await collectIpasenAccount(account, { now: fakeApi.today });
  const sig = items.find((i) => i.kind === "signature");
  assert.ok(sig);
  assert.match(sig.text, /2 document\(s\) pending signature in iPasen/);
});

test("digest sends only messages/notices to LLM, renders deterministic items exactly, and skips LLM on grades-only runs", async () => {
  await setupFreshAccount();

  const promptsSent: string[] = [];
  const deliveredBlocks: string[] = [];
  const mockTarget = {
    name: "test-target",
    sendText: async (html: string) => {
      deliveredBlocks.push(html);
    },
    sendPhoto: async () => {},
  };

  const firstDigest = await runDigest({
    summarize: async (prompt) => {
      promptsSent.push(prompt);
      return JSON.stringify({
        askedText: "asks",
        emptySummaryText: "Nothing new",
        chats: [
          {
            chatJid: `ipasen:enrollment:${FAKE_ANA_SCHOOL}`,
            chatName: "Ana · CEIP Test (iPasen)",
            actionItems: [
              { requestedBy: "Molina", audience: "", action: "Review unit 1 for Friday" },
            ],
            notes: [],
            pictures: [],
          },
        ],
      });
    },
    targets: [mockTarget],
  });

  assert.equal(firstDigest.status, "ok");
  assert.equal(promptsSent.length, 1);

  // LLM prompt contains message/notice text...
  assert.match(promptsSent[0]!, /Repasad la unidad 1/);
  assert.match(promptsSent[0]!, /Elecciones Consejo Escolar/);

  // ...and NEVER receives grades, term grades, exams, absences, agenda, authorizations, or signatures!
  assert.doesNotMatch(promptsSent[0]!, /Speaking/);
  assert.doesNotMatch(promptsSent[0]!, /Unit 2 Exam/);
  assert.doesNotMatch(promptsSent[0]!, /1ª Evaluación/);
  assert.doesNotMatch(promptsSent[0]!, /Lengua/);
  assert.doesNotMatch(promptsSent[0]!, /Festivo local/);
  assert.doesNotMatch(promptsSent[0]!, /Excursión al museo/);
  assert.doesNotMatch(promptsSent[0]!, /Autorización fotos/);

  // Delivered blocks include both LLM output and exact deterministic notes
  const allDelivered = deliveredBlocks.join("\n\n");
  assert.match(allDelivered, /Review unit 1 for Friday/);
  assert.match(allDelivered, /Speaking: 10/);
  assert.match(allDelivered, /Unit 2 Exam/);
  assert.match(allDelivered, /1ª Evaluación: Inglés 9, Matemáticas 8/);
  assert.match(allDelivered, /Absence .*Lengua/);
  assert.match(allDelivered, /Festivo local/);
  assert.match(allDelivered, /Authorization pending \(iPasen\): "Excursión al museo"/);
  assert.match(allDelivered, /Document to sign \(iPasen\): "Autorización fotos escolares"/);

  // Second run with nothing new returns no_messages and calls LLM 0 times
  promptsSent.length = 0;
  deliveredBlocks.length = 0;
  const secondDigest = await runDigest({
    summarize: async (prompt) => {
      promptsSent.push(prompt);
      return "{}";
    },
    targets: [mockTarget],
  });
  assert.equal(secondDigest.status, "no_messages");
  assert.equal(promptsSent.length, 0);

  // Now change ONLY a grade -> grades-only digest makes ZERO LLM calls!
  const englishActivities = (
    fakeApi.activityGradesByEnrollment[FAKE_ANA_SCHOOL]![0]!.subjects as any[]
  )[0].activities;
  englishActivities[0].diary_score = [
    {
      delivery_date: formatSpanishDate(fakeApi.today),
      note: 7,
      note_array: [{ note: 7, description: "ING.1" }],
    },
  ];

  const gradesOnly = await runDigest({
    summarize: async (prompt) => {
      promptsSent.push(prompt);
      return "{}";
    },
    targets: [mockTarget],
  });
  assert.equal(gradesOnly.status, "ok");
  assert.equal(promptsSent.length, 0);
  assert.match(deliveredBlocks.join("\n"), /changed 10 \(criteria: 10\) → 7 \(criteria: 7\)/);
});

test("failed delivery leaves iPasen items unprocessed for retry on next digest", async () => {
  await setupFreshAccount();

  // First digest fails delivery
  let shouldFail = true;
  const delivered: string[] = [];
  const flakyTarget = {
    name: "flaky",
    sendText: async (html: string) => {
      if (shouldFail) throw new Error("network down");
      delivered.push(html);
    },
    sendPhoto: async () => {},
  };

  await assert.rejects(() =>
    runDigest({
      summarize: async () =>
        JSON.stringify({ askedText: "asks", emptySummaryText: "None", chats: [] }),
      targets: [flakyTarget],
    }),
  );

  // Second digest succeeds and delivers the previously collected (unprocessed) items!
  shouldFail = false;
  const retryResult = await runDigest({
    summarize: async () =>
      JSON.stringify({ askedText: "asks", emptySummaryText: "None", chats: [] }),
    targets: [flakyTarget],
  });
  assert.equal(retryResult.status, "ok");
  assert.ok(delivered.some((block) => block.includes("Speaking: 10")));
});

test("loss of 2FA trust during collect sets needs_login and emits alert once", async () => {
  await setupFreshAccount();
  fakeApi.require2fa = true;
  writeIpasenCredentials(accountId, {
    accessToken: undefined,
    trustedTwoFactorToken: undefined,
  });

  await collectPolledSources();
  assert.equal(ipasenSource.health().state, "needs_login");

  const firstAlertCount = listEvents(50).filter((e) => e.type === "source.ipasen.needs_login").length;
  assert.equal(firstAlertCount, 1);

  // Repeating collect while still needs_login does NOT spam duplicate alerts
  await collectPolledSources();
  const secondAlertCount = listEvents(50).filter(
    (e) => e.type === "source.ipasen.needs_login",
  ).length;
  assert.equal(secondAlertCount, 1);
});

test("mid-collection 500 on faltas/get-faltas or emit failure does not mark earlier items seen", async () => {
  await setupFreshAccount();
  const account = getIpasenAccount(accountId)!;

  // Simulate 500 on faltas/get-faltas after notices, signatures, messages, activities and term grades were fetched
  fakeApi.failEndpoints["faltas/get-faltas"] = 500;
  const failedRun = await collectIpasenAccount(account, { now: fakeApi.today });
  assert.equal(failedRun.length, 0);

  // Also simulate emit / appendSourceItem throwing on a clean fetch
  delete fakeApi.failEndpoints["faltas/get-faltas"];
  const emitFailedRun = await collectIpasenAccount(account, {
    now: fakeApi.today,
    emit: () => {
      throw new Error("disk full");
    },
  });
  assert.equal(emitFailedRun.length, 0);

  // Retry succeeds and emits ALL previously fetched notices, signatures, messages, activities, term grades, and absences!
  const persisted: string[] = [];
  const retryItems = await collectIpasenAccount(account, {
    now: fakeApi.today,
    emit: (items) => {
      for (const item of items) persisted.push(item.id);
    },
  });
  const kinds = new Set(retryItems.map((i) => i.kind));
  assert.ok(kinds.has("notice"));
  assert.ok(kinds.has("signature"));
  assert.ok(kinds.has("message"));
  assert.ok(kinds.has("grade"));
  assert.ok(kinds.has("activity"));
  assert.ok(kinds.has("term_grade"));
  assert.ok(kinds.has("absence"));
  assert.equal(persisted.length, retryItems.length);

  // Following run emits nothing because items are now marked seen after persistence
  const afterRetry = await collectIpasenAccount(account, { now: fakeApi.today });
  assert.equal(afterRetry.length, 0);
});

test("first run baselines past term grades, old/undated notices, expired authorizations, and old signatures", async () => {
  await setupFreshAccount();
  const oldDate = formatSpanishDate(addUtcDays(fakeApi.today, -30));
  const olderStart = formatSpanishDate(addUtcDays(fakeApi.today, -60));

  // Add past (>14 days) term grade, old & undated notices, expired authorization, and old signature
  fakeApi.termGradesByEnrollment[FAKE_ANA_SCHOOL]!.push({
    course: "Evaluación Inicial",
    dateStart: olderStart,
    dateFinish: oldDate,
    grades: [{ subject: "Lengua", grade: "7" }],
  });
  fakeApi.homeProcesses.push(
    { id: "N_OLD", title: "Old notice", date: oldDate, detail: "Old detail" },
    { id: "N_UNDATED", title: "Undated legacy notice", detail: "Legacy detail" },
  );
  fakeApi.authorizationsByEnrollment[FAKE_ANA_SCHOOL]!.push({
    aluatprotut: "AUT_OLD",
    motive: "Past October trip",
    signature: false,
    signaturePeriod: `${olderStart} - ${oldDate}`,
    hasAmount: false,
  });
  fakeApi.pendingSignatures.push({
    id: 99,
    description: "Old September form",
    sendBy: "Secretaría",
    date: oldDate,
  });

  const account = getIpasenAccount(accountId)!;
  const firstRun = await collectIpasenAccount(account, { now: fakeApi.today });

  // Past/undated historical items are baselined silently on the first run
  assert.equal(
    firstRun.some((i) => i.text.includes("Evaluación Inicial")),
    false,
  );
  assert.equal(
    firstRun.some((i) => i.text.includes("Old notice")),
    false,
  );
  assert.equal(
    firstRun.some((i) => i.text.includes("Undated legacy notice")),
    false,
  );
  assert.equal(
    firstRun.some((i) => i.text.includes("Past October trip")),
    false,
  );
  assert.equal(
    firstRun.some((i) => i.text.includes("Old September form")),
    false,
  );

  // Recent/active items within 14 days ARE emitted
  assert.ok(firstRun.some((i) => i.kind === "term_grade" && i.text.includes("1ª Evaluación")));
  assert.ok(firstRun.some((i) => i.kind === "notice" && i.text.includes("Elecciones Consejo Escolar")));
  assert.ok(firstRun.some((i) => i.kind === "authorization" && i.text.includes("Excursión al museo")));
  assert.ok(firstRun.some((i) => i.kind === "signature" && i.text.includes("Autorización fotos")));

  // Second run emits nothing new (baselined items stay seen)
  const secondRun = await collectIpasenAccount(account, { now: fakeApi.today });
  assert.equal(secondRun.length, 0);

  // A new undated notice appearing AFTER the first run IS emitted
  fakeApi.homeProcesses.push({
    id: "N_NEW",
    title: "Fresh notice after baseline",
    detail: "New detail",
  });
  const thirdRun = await collectIpasenAccount(account, { now: fakeApi.today });
  assert.ok(thirdRun.some((i) => i.kind === "notice" && i.text.includes("Fresh notice after baseline")));
});

test("post-retry 401 and non-401 bad-password login both transition to needs_login and fire alert", async () => {
  // Case A: expired token that still returns 401 after the single retry
  await setupFreshAccount();
  fakeApi.alwaysRejectGet401 = true;

  const alertsBeforeA = listEvents(50).filter((e) => e.type === "source.ipasen.needs_login").length;
  await collectPolledSources();
  assert.equal(ipasenSource.health().state, "needs_login");
  assert.equal(
    listEvents(50).filter((e) => e.type === "source.ipasen.needs_login").length,
    alertsBeforeA + 1,
  );

  // Case B: bad-password login returning HTTP 400 (non-401 status)
  await setupFreshAccount();
  fakeApi.loginStatus = 400;
  writeIpasenCredentials(accountId, { accessToken: undefined });

  const alertsBefore = listEvents(50).filter((e) => e.type === "source.ipasen.needs_login").length;
  await collectPolledSources();
  assert.equal(ipasenSource.health().state, "needs_login");
  assert.equal(
    listEvents(50).filter((e) => e.type === "source.ipasen.needs_login").length,
    alertsBefore + 1,
  );
});
