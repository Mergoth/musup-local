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
const { loadMessages, markExistingMessagesUnprocessed } = await import("../../digest/messageStore.js");
const { IpasenClient, IPASEN_USER_AGENT } = await import("./client.js");
const { getMediaItem, getMediaItemsByParent } = await import("../../media/mediaStore.js");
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
  listIpasenAccounts,
  listPublicIpasenAccounts,
  updateIpasenAccount,
  upsertIpasenAccount,
} = await import("./configStore.js");
const { createFileSessionStore, writeIpasenCredentials } = await import("./credentialsStore.js");

let fakeApi: InstanceType<typeof FakeIpasenApi>;
let accountId = "";
const fakeApisByAccount = new Map<string, InstanceType<typeof FakeIpasenApi>>();

before(async () => {
  await initDatabase();
  initStore();
  updateSettings({ summarizationEnabled: true });
  setIpasenClientFactory(
    (id) =>
      new IpasenClient({
        store: createFileSessionStore(id),
        fetchImpl: fakeApisByAccount.get(id)!.createFetch(),
      }),
  );
  registerSources([ipasenSource]);
});

after(() => {
  resetIpasenClientFactory();
});

async function addConnectedAccount(
  label: string,
  username: string,
  api: InstanceType<typeof FakeIpasenApi>,
): Promise<string> {
  const created = upsertIpasenAccount({
    label,
    username,
    password: "secret-password",
    enabled: true,
  });
  fakeApisByAccount.set(created.id, api);
  const connected = await connectIpasenAccount(created.id);
  assert.equal(connected.ok, true);
  return created.id;
}

async function setupFreshAccount(): Promise<string> {
  for (const account of listIpasenAccounts()) deleteIpasenAccount(account.id);
  fakeApisByAccount.clear();
  clearSourceSeen("ipasen");
  markExistingMessagesUnprocessed();
  fs.rmSync(path.join(process.env.DATA_DIR!, "messages"), { recursive: true, force: true });
  initStore();
  resetSourceAlertStateForTests();
  fakeApi = new FakeIpasenApi();
  accountId = await addConnectedAccount("Mum", "parent1", fakeApi);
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
  englishActivities[0].note = "8";
  englishActivities[0].note_array = [{ note: 8, description: "ING.1" }];
  (fakeApi.termGradesByEnrollment[FAKE_ANA_SCHOOL]![0]!.subjects as any[])[1].grade = "9";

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
  englishActivities[0].note = "7";
  englishActivities[0].note_array = [{ note: 7, description: "ING.1" }];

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

async function setupSecondAccount(
  configure: (api: InstanceType<typeof FakeIpasenApi>) => void = () => {},
): Promise<{ dadId: string; dadApi: InstanceType<typeof FakeIpasenApi> }> {
  const dadApi = new FakeIpasenApi(fakeApi.today);
  configure(dadApi);
  const dadId = await addConnectedAccount("Dad", "parent2", dadApi);
  return { dadId, dadApi };
}

function addRecentGrade(api: InstanceType<typeof FakeIpasenApi>, activity: string): void {
  const englishActivities = (
    api.activityGradesByEnrollment[FAKE_ANA_SCHOOL]![0]!.subjects as any[]
  )[0].activities;
  englishActivities.push({
    description_activity: activity,
    start_date: formatSpanishDate(api.today),
    professor: "Molina",
    note: "6",
    note_array: [],
    diary_score: [{ delivery_date: formatSpanishDate(api.today), note: "" }],
  });
}

for (const order of ["Mum first", "Dad first"] as const) {
  test(`two accounts sharing children emit each school item once (${order})`, async () => {
    const mumId = await setupFreshAccount();
    // Reverse Dad's child order to ensure shared-child labels are order-independent too.
    const { dadId } = await setupSecondAccount((api) => {
      api.infoSessionSons.reverse();
    });
    // Dad's own name for Ana must not leak: Mum's account is the first enabled one.
    const dadAna = getIpasenAccount(dadId)!.children.find((c) => c.simpleName === "Ana")!;
    updateIpasenAccount(dadId, { children: [{ key: dadAna.key, displayName: "Annie" }] });

    const [firstId, secondId] = order === "Mum first" ? [mumId, dadId] : [dadId, mumId];
    const first = await collectIpasenAccount(getIpasenAccount(firstId)!, { now: fakeApi.today });
    const second = await collectIpasenAccount(getIpasenAccount(secondId)!, { now: fakeApi.today });
    const all = [...first, ...second];

    assert.equal(
      all.filter((i) => i.kind === "message" && i.text.includes("Repasad la unidad 1")).length,
      1,
    );
    const sharedExcursion = all.filter(
      (i) => i.kind === "message" && i.text.includes("vamos de excursión"),
    );
    assert.equal(sharedExcursion.length, 1);
    assert.equal(sharedExcursion[0]!.threadId, "ipasen:shared:ana prueba+pablo prueba");
    assert.equal(sharedExcursion[0]!.threadLabel, "Ana & Pablo (iPasen)");

    assert.equal(all.filter((i) => i.kind === "grade" && i.text.includes("Speaking")).length, 1);
    assert.equal(all.filter((i) => i.kind === "activity" && i.text.includes("Unit 2 Exam")).length, 1);
    assert.equal(all.filter((i) => i.kind === "term_grade" && i.text.includes("1ª Evaluación")).length, 1);
    assert.equal(all.filter((i) => i.kind === "absence").length, 2);
    assert.equal(all.filter((i) => i.kind === "authorization").length, 1);
    assert.equal(all.filter((i) => i.kind === "notice").length, 1);
    assert.equal(all.filter((i) => i.kind === "event").length, 1);
    assert.equal(new Set(all.map((i) => i.id)).size, all.length);

    // The second account only adds its own signature.
    assert.deepEqual(
      second.map((i) => i.kind),
      ["signature"],
    );

    const anaSchoolLabels = new Set(
      all
        .filter((i) => i.threadId === `ipasen:enrollment:${FAKE_ANA_SCHOOL}`)
        .map((i) => i.threadLabel),
    );
    assert.deepEqual([...anaSchoolLabels], ["Ana · CEIP Test (iPasen)"]);
  });
}

test("digest with two parent accounts delivers each shared item once and each parent's signature separately", async () => {
  await setupFreshAccount();
  await setupSecondAccount();

  const promptsSent: string[] = [];
  const deliveredBlocks: string[] = [];
  const result = await runDigest({
    summarize: async (prompt) => {
      promptsSent.push(prompt);
      return JSON.stringify({ askedText: "asks", emptySummaryText: "Nothing new", chats: [] });
    },
    targets: [
      {
        name: "test-target",
        sendText: async (html) => {
          deliveredBlocks.push(html);
        },
        sendPhoto: async () => {},
      },
    ],
  });

  assert.equal(result.status, "ok");
  assert.equal(promptsSent.length, 1);
  assert.equal((promptsSent[0]!.match(/Repasad la unidad 1/g) ?? []).length, 1);
  assert.equal((promptsSent[0]!.match(/Elecciones Consejo Escolar/g) ?? []).length, 1);

  const delivered = deliveredBlocks.join("\n\n");
  assert.equal((delivered.match(/Speaking: 10/g) ?? []).length, 1);
  assert.equal((delivered.match(/Unit 2 Exam/g) ?? []).length, 1);
  assert.equal((delivered.match(/Festivo local/g) ?? []).length, 1);
  assert.equal((delivered.match(/Excursión al museo/g) ?? []).length, 1);
  assert.ok(delivered.includes("School · Mum (iPasen)"));
  assert.ok(delivered.includes("School · Dad (iPasen)"));
  assert.equal((delivered.match(/Autorización fotos escolares/g) ?? []).length, 2);
});

test("account added after another has run emits only new items, without a baseline flood", async () => {
  const mumId = await setupFreshAccount();
  const oldDate = formatSpanishDate(addUtcDays(fakeApi.today, -30));
  const olderStart = formatSpanishDate(addUtcDays(fakeApi.today, -60));
  const addHistoricalItems = (api: InstanceType<typeof FakeIpasenApi>) => {
    api.termGradesByEnrollment[FAKE_ANA_SCHOOL]!.push({
      course: "Evaluación Inicial",
      dateStart: olderStart,
      dateFinish: oldDate,
      grades: [{ subject: "Lengua", grade: "7" }],
    });
    api.homeProcesses.push(
      { id: "N_OLD", title: "Old notice", date: oldDate, detail: "Old detail" },
      { id: "N_UNDATED", title: "Undated legacy notice", detail: "Legacy detail" },
    );
    api.authorizationsByEnrollment[FAKE_ANA_SCHOOL]!.push({
      aluatprotut: "AUT_OLD",
      motive: "Past October trip",
      signature: false,
      signaturePeriod: `${olderStart} - ${oldDate}`,
      hasAmount: false,
    });
    api.pendingSignatures.push({
      id: 99,
      description: "Old September form",
      sendBy: "Secretaría",
      date: oldDate,
    });
  };
  addHistoricalItems(fakeApi);

  const mumFirst = await collectIpasenAccount(getIpasenAccount(mumId)!, { now: fakeApi.today });
  assert.ok(mumFirst.length > 0);

  addRecentGrade(fakeApi, "Listening");
  const { dadId } = await setupSecondAccount((api) => {
    addHistoricalItems(api);
    addRecentGrade(api, "Listening");
  });

  const dadFirst = await collectIpasenAccount(getIpasenAccount(dadId)!, { now: fakeApi.today });
  const mumIds = new Set(mumFirst.map((i) => i.id));
  assert.equal(
    dadFirst.some((i) => mumIds.has(i.id)),
    false,
  );
  assert.deepEqual(dadFirst.map((i) => i.kind).sort(), ["grade", "signature"]);
  assert.match(dadFirst.find((i) => i.kind === "grade")!.text, /Listening: 6/);
  assert.match(dadFirst.find((i) => i.kind === "signature")!.text, /Autorización fotos escolares/);

  const mumSecond = await collectIpasenAccount(getIpasenAccount(mumId)!, { now: fakeApi.today });
  assert.equal(mumSecond.length, 0);
});

test("a child only on the second account is still collected and flagged as not shared", async () => {
  const mumId = await setupFreshAccount();
  const { dadId } = await setupSecondAccount((api) => {
    api.infoSessionSons.push({
      fullname: "Lucía Otra",
      simpleName: "Lucía",
      enrollment: "2001",
      course: "1º ESO",
      unity: "1ºB",
      tutor: "Pérez, Juan",
      description: "IES Test",
      centerCode: "C3",
    });
    api.activityGradesByEnrollment["2001"] = [
      {
        description: "1ª Evaluación",
        subjects: [
          {
            name: "Historia",
            activities: [
              {
                description_activity: "Roma",
                start_date: formatSpanishDate(api.today),
                professor: "Pérez, Juan",
                note: "7",
                note_array: [],
                diary_score: [{ delivery_date: formatSpanishDate(api.today), note: "" }],
              },
              {
                description_activity: "Prehistoria antigua",
                start_date: formatSpanishDate(addUtcDays(api.today, -30)),
                professor: "Pérez, Juan",
                note: "8",
                note_array: [],
                diary_score: [{ note: "" }],
              },
            ],
          },
        ],
      },
    ];
  });

  await collectIpasenAccount(getIpasenAccount(mumId)!, { now: fakeApi.today });
  const dadItems = await collectIpasenAccount(getIpasenAccount(dadId)!, { now: fakeApi.today });
  const lucia = dadItems.find((i) => i.kind === "grade" && i.text.includes("Roma"));
  assert.ok(lucia);
  assert.equal(lucia.threadId, "ipasen:enrollment:2001");
  assert.equal(lucia.threadLabel, "Lucía · 1ºB (iPasen)");
  assert.equal(
    dadItems.some((i) => i.text.includes("Prehistoria antigua")),
    false,
  );

  const dadPublic = listPublicIpasenAccounts().find((a) => a.id === dadId)!;
  const childTracking = Object.fromEntries(
    dadPublic.children.map((c) => [c.simpleName, c.alsoTrackedBy]),
  );
  assert.deepEqual(childTracking, { Ana: ["Mum"], Pablo: ["Mum"], Lucía: [] });
});

test("children match across accounts by enrollment first, then folded full name", async () => {
  await setupFreshAccount();
  const { dadId } = await setupSecondAccount((api) => {
    api.infoSessionSons = [
      // Same enrollment as Mum's Ana, different full name -> matched by enrollment first.
      {
        fullname: "Ana Prueba López",
        simpleName: "Ana",
        enrollment: FAKE_ANA_SCHOOL,
        course: "3º Primaria",
        unity: "3ºA",
        description: "CEIP Test",
        centerCode: "C1",
      },
      // Different enrollment from Mum's Pablo (1002), same folded full name -> matched by name.
      {
        fullname: "PABLO PRUEBA",
        simpleName: "Pablo",
        enrollment: "3001",
        description: "Escuela de Música",
        centerCode: "C4",
      },
    ];
  });

  const mumPublic = listPublicIpasenAccounts().find((a) => a.id === accountId)!;
  const mumAna = mumPublic.children.find((c) => c.simpleName === "Ana")!;
  const mumPablo = mumPublic.children.find((c) => c.simpleName === "Pablo")!;
  assert.deepEqual(mumAna.alsoTrackedBy, ["Dad"]);
  assert.deepEqual(mumPablo.alsoTrackedBy, ["Dad"]);

  // Disabling all centres under Dad's Pablo (or disabling Dad's Ana) stops reporting Dad as tracking them.
  const dadAccount = getIpasenAccount(dadId)!;
  const dadAna = dadAccount.children.find((c) => c.simpleName === "Ana")!;
  const dadPablo = dadAccount.children.find((c) => c.simpleName === "Pablo")!;
  updateIpasenAccount(dadId, {
    children: [
      { key: dadAna.key, enabled: false },
      { key: dadPablo.key, enabled: true, centres: [{ enrollment: "3001", enabled: false }] },
    ],
  });
  const refreshed = listPublicIpasenAccounts().find((a) => a.id === accountId)!;
  assert.deepEqual(refreshed.children.find((c) => c.simpleName === "Ana")!.alsoTrackedBy, []);
  assert.deepEqual(refreshed.children.find((c) => c.simpleName === "Pablo")!.alsoTrackedBy, []);
});

test("signatures and the pending-signature fallback stay per account", async () => {
  const mumId = await setupFreshAccount();
  const { dadId, dadApi } = await setupSecondAccount();

  const mumItems = await collectIpasenAccount(getIpasenAccount(mumId)!, { now: fakeApi.today });
  const dadItems = await collectIpasenAccount(getIpasenAccount(dadId)!, { now: fakeApi.today });
  const signatures = [...mumItems, ...dadItems].filter((i) => i.kind === "signature");
  assert.deepEqual(
    signatures.map((i) => i.threadLabel),
    ["School · Mum (iPasen)", "School · Dad (iPasen)"],
  );
  assert.notEqual(signatures[0]!.id, signatures[1]!.id);

  fakeApi.timeoutSignatures = true;
  dadApi.timeoutSignatures = true;
  fakeApi.signatureHomeCount = 3;
  dadApi.signatureHomeCount = 3;
  const mumFallback = await collectIpasenAccount(getIpasenAccount(mumId)!, { now: fakeApi.today });
  const dadFallback = await collectIpasenAccount(getIpasenAccount(dadId)!, { now: fakeApi.today });
  const mumFb = mumFallback.find((i) => i.facts?.fallback);
  const dadFb = dadFallback.find((i) => i.facts?.fallback);
  assert.ok(mumFb);
  assert.ok(dadFb);
  assert.equal(mumFb.threadLabel, "School · Mum (iPasen)");
  assert.equal(dadFb.threadLabel, "School · Dad (iPasen)");
  assert.notEqual(mumFb.id, dadFb.id);
});

test("one account failing (needs login or timeout) does not stop the other account's items", async () => {
  const mumId = await setupFreshAccount();
  const { dadId } = await setupSecondAccount();
  fakeApi.alwaysRejectGet401 = true;

  const emittedOn401: string[] = [];
  await ipasenSource.collect((items) => {
    for (const item of items) emittedOn401.push(item.text);
  });

  assert.equal(getIpasenAccount(mumId)!.status, "needs_login");
  assert.equal(getIpasenAccount(dadId)!.status, "ok");
  assert.ok(emittedOn401.some((text) => text.includes("Speaking: 10")));
  assert.ok(emittedOn401.some((text) => text.includes("Repasad la unidad 1")));

  // Also verify request timeouts on one account do not block the other.
  const mumId2 = await setupFreshAccount();
  const { dadId: dadId2 } = await setupSecondAccount();
  fakeApi.timeoutRequests = true;

  const emittedOnTimeout: string[] = [];
  await ipasenSource.collect((items) => {
    for (const item of items) emittedOnTimeout.push(item.text);
  });

  assert.equal(getIpasenAccount(mumId2)!.status, "error");
  assert.equal(getIpasenAccount(dadId2)!.status, "ok");
  assert.ok(emittedOnTimeout.some((text) => text.includes("Speaking: 10")));
  assert.ok(emittedOnTimeout.some((text) => text.includes("Repasad la unidad 1")));
});

test("collector shows overall activity.note, renders late arrivals as late arrivals, re-reports absence justification once, and routes child agenda events", async () => {
  await setupFreshAccount();
  const todayStr = formatSpanishDate(fakeApi.today);
  const threeDaysAheadStr = formatSpanishDate(addUtcDays(fakeApi.today, 3));

  const englishActivities = (
    fakeApi.activityGradesByEnrollment[FAKE_ANA_SCHOOL]![0]!.subjects as any[]
  )[0].activities;
  englishActivities.push(
    {
      description_activity: "Redacción",
      start_date: todayStr,
      professor: "Molina",
      note: "7,5",
      note_array: [],
      diary_score: [{ note: "" }],
    },
    {
      description_activity: "Proyecto oral",
      start_date: todayStr,
      professor: "Molina",
      note: "Bien",
      note_array: [],
      diary_score: [{ note: "" }],
    },
  );

  // Add a late arrival (type "R")
  const absenceItems = (fakeApi.absencesByEnrollment[FAKE_ANA_SCHOOL]![0]!.items as any[]);
  absenceItems.push({
    codeabsence: 1003,
    dateabsence: todayStr,
    type: "R",
    typetext: "Retraso",
    canjustified: true,
    codejustification: null,
    motive: "",
    section: "8:30 - 9:00",
    subject: "Ciencias",
  });

  // Add a child-specific agenda event and an untracked-enrollment agenda event
  fakeApi.agendaEvents.push(
    {
      initdate: threeDaysAheadStr,
      endDate: threeDaysAheadStr,
      title: "Reunión tutoría Ana",
      enrollment: FAKE_ANA_SCHOOL,
      category: null,
    },
    {
      initdate: threeDaysAheadStr,
      endDate: threeDaysAheadStr,
      title: "Evento centro externo",
      enrollment: "9999",
      category: null,
    },
  );

  const account = getIpasenAccount(accountId)!;
  const firstRun = await collectIpasenAccount(account, { now: fakeApi.today });

  // Overall activity.note grades appear in digest lines
  const redaccion = firstRun.find((i) => i.kind === "grade" && i.text.includes("Redacción"));
  assert.ok(redaccion);
  assert.match(redaccion.text, /Redacción: 7,5/);
  const proyecto = firstRun.find((i) => i.kind === "grade" && i.text.includes("Proyecto oral"));
  assert.ok(proyecto);
  assert.match(proyecto.text, /Proyecto oral: Bien/);

  // Late arrival is shown as a late arrival, NOT as an absence
  const late = firstRun.find((i) => i.kind === "absence" && i.text.includes("Ciencias"));
  assert.ok(late);
  assert.match(late.text, /Late arrival/);
  assert.doesNotMatch(late.text, /Absence/i);
  assert.equal(late.facts?.type, "R");
  assert.equal(late.facts?.late, true);

  // Agenda event with tracked enrollment routes to Ana's centre thread; empty & untracked stay account-wide
  const childEvent = firstRun.find((i) => i.kind === "event" && i.text.includes("Reunión tutoría Ana"));
  assert.ok(childEvent);
  assert.equal(childEvent.threadId, `ipasen:enrollment:${FAKE_ANA_SCHOOL}`);
  assert.equal(childEvent.threadLabel, "Ana · CEIP Test (iPasen)");
  assert.equal(childEvent.facts?.enrollment, FAKE_ANA_SCHOOL);

  const holidayEvent = firstRun.find((i) => i.kind === "event" && i.text.includes("Festivo local"));
  assert.ok(holidayEvent);
  assert.equal(holidayEvent.threadId, "ipasen:school");
  assert.equal(holidayEvent.threadLabel, "School (iPasen)");

  const untrackedEvent = firstRun.find(
    (i) => i.kind === "event" && i.text.includes("Evento centro externo"),
  );
  assert.ok(untrackedEvent);
  assert.equal(untrackedEvent.threadId, "ipasen:school");

  // Justify the previously unjustified absence (code 1001, Lengua): seen key changes so justification is reported once
  absenceItems[0].type = "J";
  absenceItems[0].typetext = "Justificada";
  absenceItems[0].motive = "Cita médica";

  const secondRun = await collectIpasenAccount(account, { now: fakeApi.today });
  assert.equal(secondRun.length, 1);
  assert.equal(secondRun[0]!.kind, "absence");
  assert.match(secondRun[0]!.text, /Absence .*Lengua — justified \(Cita médica\)/);

  // Third run emits nothing new
  const thirdRun = await collectIpasenAccount(account, { now: fakeApi.today });
  assert.equal(thirdRun.length, 0);
});

function buildMinimalTextPdf(text: string): Buffer {
  const stream = `BT /F1 14 Tf 20 80 Td (${text}) Tj ET`;
  const objs = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];
  let out = "%PDF-1.4\n";
  const offsets = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(out));
    out += obj;
  }
  const xrefPos = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, "binary");
}

test("message with jpg, pdf, and docx attachments creates linked media entries and keeps all names in text", async () => {
  await setupFreshAccount();
  const todayStr = formatSpanishDate(fakeApi.today);
  const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const pdfBytes = buildMinimalTextPdf("Excursion al museo 12 EUR");
  const baseDownload = "https://seneca.juntadeandalucia.es/api/public/mensajeria/descarga-adj-men";

  fakeApi.attachmentsByCode["5501"] = { data: jpgBytes, mimeType: "image/jpeg", fileName: "flyer.jpg" };
  fakeApi.attachmentsByCode["5502"] = { data: pdfBytes, mimeType: "application/pdf", fileName: "circular.pdf" };
  fakeApi.attachmentsByCode["5503"] = {
    data: Buffer.from("PK-docx"),
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    fileName: "notes.docx",
  };

  fakeApi.messagesPages[1]!.push({
    id: 550,
    id_message: 5500,
    enrollment: Number(FAKE_ANA_SCHOOL),
    isread: false,
    sender: "Dirección",
    subject: "Excursión y circular",
    body_message: "<p>Adjuntamos cartel, circular y notas.</p>",
    date: `${todayStr} 11:00`,
    has_adj: true,
  });
  fakeApi.conversationsById[550] = [
    {
      id: 550,
      subject: "Excursión y circular",
      body_message: "<p>Adjuntamos cartel, circular y notas.</p>",
      enrollment: Number(FAKE_ANA_SCHOOL),
      date: `${todayStr} 11:00`,
      hasAttachment: true,
      attachments: [
        { id: 5501, attachmentName: "flyer.jpg", url: `${baseDownload}?code=5501`, type: "jpg" },
        { id: 5502, attachmentName: "circular.pdf", url: `${baseDownload}?code=5502`, type: "pdf" },
        { id: 5503, attachmentName: "notes.docx", url: `${baseDownload}?code=5503`, type: "docx" },
      ],
    },
  ];

  const account = getIpasenAccount(accountId)!;
  const items = await collectIpasenAccount(account, { now: fakeApi.today });
  const msg = items.find((item) => item.id === "ipasen:msg:550");
  assert.ok(msg);
  assert.match(msg.text, /📎 flyer\.jpg, circular\.pdf, notes\.docx/);

  const media = getMediaItemsByParent("ipasen:msg:550");
  assert.equal(media.length, 2);

  const imgEntry = media.find((m) => m.fileName === "flyer.jpg");
  const pdfEntry = media.find((m) => m.fileName === "circular.pdf");
  assert.ok(imgEntry);
  assert.ok(pdfEntry);
  assert.equal(imgEntry.parentMessageId, "ipasen:msg:550");
  assert.equal(imgEntry.kind, "picture");
  assert.equal(imgEntry.mimeType, "image/jpeg");
  assert.equal(imgEntry.status, "pending");
  assert.ok(imgEntry.filePath && fs.existsSync(imgEntry.filePath));
  assert.deepEqual(fs.readFileSync(imgEntry.filePath!), jpgBytes);

  assert.equal(pdfEntry.parentMessageId, "ipasen:msg:550");
  assert.equal(pdfEntry.kind, "document");
  assert.equal(pdfEntry.mimeType, "application/pdf");
  assert.equal(pdfEntry.status, "pending");
  assert.ok(pdfEntry.filePath && fs.existsSync(pdfEntry.filePath));
  assert.deepEqual(fs.readFileSync(pdfEntry.filePath!), pdfBytes);

  // docx is name-only and was not downloaded
  const downloadCalls = fakeApi.calls.filter((c) => c.path === "mensajeria/descarga-adj-men");
  assert.deepEqual(
    downloadCalls.map((c) => c.params.code),
    ["5501", "5502"],
  );
  for (const call of downloadCalls) {
    assert.equal(call.method, "GET");
    assert.match(call.headers["authorization"] || "", /^Bearer /);
    assert.equal(call.headers["user-agent"], IPASEN_USER_AGENT);
  }
});

test("digest with PDF text layer and vision off includes PDF excerpt in prompt and forwards PDF as document", async () => {
  await setupFreshAccount();
  updateSettings({ visionApiUrl: "", visionModel: "", visionApiKey: "" });

  const todayStr = formatSpanishDate(fakeApi.today);
  const pdfBytes = buildMinimalTextPdf("Autorizacion museo viernes 12 EUR");
  const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
  const baseDownload = "https://seneca.juntadeandalucia.es/api/public/mensajeria/descarga-adj-men";

  fakeApi.attachmentsByCode["5601"] = { data: jpgBytes, mimeType: "image/jpeg", fileName: "cartel.jpg" };
  fakeApi.attachmentsByCode["5602"] = { data: pdfBytes, mimeType: "application/pdf", fileName: "autorizacion.pdf" };
  fakeApi.messagesPages[1]!.push({
    id: 560,
    id_message: 5600,
    enrollment: Number(FAKE_ANA_SCHOOL),
    isread: false,
    sender: "Tutora",
    subject: "Museo",
    body_message: "<p>Os envío la autorización.</p>",
    date: `${todayStr} 12:00`,
    has_adj: true,
  });
  fakeApi.conversationsById[560] = [
    {
      id: 560,
      subject: "Museo",
      body_message: "<p>Os envío la autorización.</p>",
      enrollment: Number(FAKE_ANA_SCHOOL),
      date: `${todayStr} 12:00`,
      hasAttachment: true,
      attachments: [
        { id: 5601, attachmentName: "cartel.jpg", url: `${baseDownload}?code=5601`, type: "jpg" },
        { id: 5602, attachmentName: "autorizacion.pdf", url: `${baseDownload}?code=5602`, type: "pdf" },
      ],
    },
  ];

  const prompts: string[] = [];
  const sentPhotos: Array<{ caption: string; bytes: Buffer }> = [];
  const sentDocs: Array<{ fileName: string; mimeType: string; caption: string; bytes: Buffer }> = [];
  const result = await runDigest({
    summarize: async (prompt) => {
      prompts.push(prompt);
      return JSON.stringify({
        askedText: "asks",
        emptySummaryText: "Nothing new",
        chats: [
          {
            chatJid: `ipasen:enrollment:${FAKE_ANA_SCHOOL}`,
            chatName: "Ana · CEIP Test (iPasen)",
            actionItems: [{ requestedBy: "Tutora", audience: "", action: "Sign museum permission (12 EUR)" }],
            notes: [],
            pictures: [{ messageId: "ipasen:msg:560#att:0", caption: "Museum poster" }],
            documents: [{ messageId: "ipasen:msg:560#att:1", caption: "Museum permission form" }],
          },
        ],
      });
    },
    targets: [
      {
        name: "test-target",
        sendText: async () => {},
        sendPhoto: async (bytes, caption) => {
          sentPhotos.push({ bytes, caption });
        },
        sendDocument: async (bytes, fileName, mimeType, caption) => {
          sentDocs.push({ bytes, fileName, mimeType, caption });
        },
      },
    ],
  });

  assert.equal(result.status, "ok");
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /📎 cartel\.jpg, autorizacion\.pdf/);
  assert.match(prompts[0]!, /\[pdf: autorizacion\.pdf\] Autorizacion museo viernes 12 EUR/);
  assert.doesNotMatch(prompts[0]!, /\[picture: cartel\.jpg\]/);
  assert.match(prompts[0]!, /ipasen:msg:560#att:1/);
  assert.match(prompts[0]!, /ipasen:msg:560#att:0/);

  assert.equal(sentPhotos.length, 1);
  assert.equal(sentPhotos[0]!.caption, "Museum poster");
  assert.deepEqual(sentPhotos[0]!.bytes, jpgBytes);

  assert.equal(sentDocs.length, 1);
  assert.equal(sentDocs[0]!.fileName, "autorizacion.pdf");
  assert.equal(sentDocs[0]!.mimeType, "application/pdf");
  assert.equal(sentDocs[0]!.caption, "Museum permission form");
  assert.deepEqual(sentDocs[0]!.bytes, pdfBytes);
});

test("message with a slow attachment is not emitted or stored until its attachment is settled", async () => {
  await setupFreshAccount();
  const todayStr = formatSpanishDate(fakeApi.today);
  const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const baseDownload = "https://seneca.juntadeandalucia.es/api/public/mensajeria/descarga-adj-men";

  fakeApi.attachmentsByCode["5701"] = { data: jpgBytes, mimeType: "image/jpeg", fileName: "slow-flyer.jpg" };
  fakeApi.messagesPages[1]!.push({
    id: 570,
    id_message: 5700,
    enrollment: Number(FAKE_ANA_SCHOOL),
    isread: false,
    sender: "Dirección",
    subject: "Slow attachment",
    body_message: "<p>Adjuntamos cartel lento.</p>",
    date: `${todayStr} 12:00`,
    has_adj: true,
  });
  fakeApi.conversationsById[570] = [
    {
      id: 570,
      subject: "Slow attachment",
      body_message: "<p>Adjuntamos cartel lento.</p>",
      enrollment: Number(FAKE_ANA_SCHOOL),
      date: `${todayStr} 12:00`,
      hasAttachment: true,
      attachments: [
        { id: 5701, attachmentName: "slow-flyer.jpg", url: `${baseDownload}?code=5701`, type: "jpg" },
      ],
    },
  ];

  // Gate the attachment download so we can inspect state while it is pending.
  let releaseDownload!: () => void;
  let downloadStarted!: () => void;
  const downloadStartedPromise = new Promise<void>((resolve) => {
    downloadStarted = resolve;
  });
  const downloadGate = new Promise<void>((resolve) => {
    releaseDownload = resolve;
  });
  const baseFetch = fakeApi.createFetch();
  const gatedFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("code=5701")) {
      downloadStarted();
      await downloadGate;
    }
    return baseFetch(input, init);
  };

  const originalFactory = (id: string) =>
    new IpasenClient({
      store: createFileSessionStore(id),
      fetchImpl: fakeApisByAccount.get(id)!.createFetch(),
    });
  setIpasenClientFactory(
    (id) =>
      new IpasenClient({
        store: createFileSessionStore(id),
        fetchImpl: id === accountId ? gatedFetch : fakeApisByAccount.get(id)!.createFetch(),
      }),
  );

  try {
    const account = getIpasenAccount(accountId)!;
    let emittedStatusOfAttachment: string | undefined;
    const emittedIds: string[] = [];

    const { emitSourceItems } = await import("../registry.js");
    const collectPromise = collectIpasenAccount(account, {
      now: fakeApi.today,
      emit: (items) => {
        for (const item of items) emittedIds.push(item.id);
        emittedStatusOfAttachment = getMediaItem("ipasen:msg:570#att:0")?.status;
        emitSourceItems(items);
      },
    });

    await downloadStartedPromise;
    await new Promise((r) => setImmediate(r));

    // Attachment is still downloading -> message MUST NOT be emitted or stored yet!
    assert.equal(getMediaItem("ipasen:msg:570#att:0")?.status, "downloading");
    assert.equal(emittedIds.includes("ipasen:msg:570"), false);
    const storedMidDownload = loadMessages(0, Number.MAX_SAFE_INTEGER);
    assert.equal(
      storedMidDownload.some((m) => m.messageId === "ipasen:msg:570"),
      false,
    );

    // Even a concurrent digest running in between cannot send the message or purge the downloading row.
    const midDigest = await runDigest({
      skipCollect: true,
      summarize: async () =>
        JSON.stringify({ askedText: "asks", emptySummaryText: "Nothing new", chats: [] }),
      targets: [{ name: "t", sendText: async () => {}, sendPhoto: async () => {} }],
    });
    assert.equal(midDigest.status, "no_messages");
    assert.equal(getMediaItem("ipasen:msg:570#att:0")?.status, "downloading");

    // Release the download -> attachment settles to pending BEFORE emit runs.
    releaseDownload();
    await collectPromise;

    assert.equal(emittedStatusOfAttachment, "pending");
    assert.equal(emittedIds.includes("ipasen:msg:570"), true);
    const storedAfter = loadMessages(0, Number.MAX_SAFE_INTEGER);
    assert.equal(
      storedAfter.some((m) => m.messageId === "ipasen:msg:570"),
      true,
    );
    const settledMedia = getMediaItem("ipasen:msg:570#att:0");
    assert.equal(settledMedia?.status, "pending");
    assert.ok(settledMedia?.filePath && fs.existsSync(settledMedia.filePath));
  } finally {
    setIpasenClientFactory(originalFactory);
  }
});

test("failed attachment download does not block the message and is retried on the next collect up to the limit", async () => {
  await setupFreshAccount();
  const todayStr = formatSpanishDate(fakeApi.today);
  const pdfBytes = buildMinimalTextPdf("Circular recuperada");
  const baseDownload = "https://seneca.juntadeandalucia.es/api/public/mensajeria/descarga-adj-men";

  fakeApi.attachmentsByCode["5801"] = { data: pdfBytes, mimeType: "application/pdf", fileName: "retry.pdf" };
  fakeApi.messagesPages[1]!.push({
    id: 580,
    id_message: 5800,
    enrollment: Number(FAKE_ANA_SCHOOL),
    isread: false,
    sender: "Secretaría",
    subject: "Circular con reintento",
    body_message: "<p>Adjuntamos circular.</p>",
    date: `${todayStr} 12:00`,
    has_adj: true,
  });
  fakeApi.conversationsById[580] = [
    {
      id: 580,
      subject: "Circular con reintento",
      body_message: "<p>Adjuntamos circular.</p>",
      enrollment: Number(FAKE_ANA_SCHOOL),
      date: `${todayStr} 12:00`,
      hasAttachment: true,
      attachments: [
        { id: 5801, attachmentName: "retry.pdf", url: `${baseDownload}?code=5801`, type: "pdf" },
      ],
    },
  ];

  // Collect #1: attachment download fails with 500
  fakeApi.failEndpoints["mensajeria/descarga-adj-men"] = 500;
  const account = getIpasenAccount(accountId)!;
  const { emitSourceItems } = await import("../registry.js");
  const firstItems = await collectIpasenAccount(account, {
    now: fakeApi.today,
    emit: (items) => {
      emitSourceItems(items);
    },
  });

  // Message is STILL emitted (with attachment name) so it is not blocked from digest
  const emittedMsg = firstItems.find((i) => i.id === "ipasen:msg:580");
  assert.ok(emittedMsg);
  assert.match(emittedMsg.text, /📎 retry\.pdf/);
  assert.equal(getMediaItem("ipasen:msg:580#att:0")?.status, "unavailable");
  assert.equal(getMediaItem("ipasen:msg:580#att:0")?.attempts, 1);

  // Collect #2 (before digest): server recovers -> attachment is retried and succeeds!
  delete fakeApi.failEndpoints["mensajeria/descarga-adj-men"];
  const readyOnRetry: string[] = [];
  const secondItems = await collectIpasenAccount(account, {
    now: fakeApi.today,
    emit: (items) => {
      emitSourceItems(items);
    },
    onMediaReady: (mediaId) => readyOnRetry.push(mediaId),
  });

  // Message is not re-emitted, while its media row is now downloaded and ready
  assert.equal(secondItems.some((i) => i.id === "ipasen:msg:580"), false);
  assert.deepEqual(readyOnRetry, ["ipasen:msg:580#att:0"]);
  const recovered = getMediaItem("ipasen:msg:580#att:0");
  assert.equal(recovered?.status, "pending");
  assert.ok(recovered?.filePath && fs.existsSync(recovered.filePath));
  assert.deepEqual(fs.readFileSync(recovered.filePath!), pdfBytes);

  // Also verify permanent failure stops retrying after 3 attempts and still allows the message into the digest
  fakeApi.messagesPages[1]!.push({
    id: 581,
    id_message: 5810,
    enrollment: Number(FAKE_ANA_SCHOOL),
    isread: false,
    sender: "Secretaría",
    subject: "Circular rota",
    body_message: "<p>Adjunto que falla siempre.</p>",
    date: `${todayStr} 12:05`,
    has_adj: true,
  });
  fakeApi.conversationsById[581] = [
    {
      id: 581,
      subject: "Circular rota",
      body_message: "<p>Adjunto que falla siempre.</p>",
      enrollment: Number(FAKE_ANA_SCHOOL),
      date: `${todayStr} 12:05`,
      hasAttachment: true,
      attachments: [
        { id: 5802, attachmentName: "broken.pdf", url: `${baseDownload}?code=5802`, type: "pdf" },
      ],
    },
  ];
  fakeApi.failEndpoints["mensajeria/descarga-adj-men"] = 500;

  for (let i = 0; i < 4; i += 1) {
    await collectIpasenAccount(account, {
      now: fakeApi.today,
      emit: (items) => {
        emitSourceItems(items);
      },
    });
  }
  const downloadCallsFor5802 = fakeApi.calls.filter(
    (c) => c.path === "mensajeria/descarga-adj-men" && c.params.code === "5802",
  );
  assert.equal(downloadCallsFor5802.length, 3);
  assert.equal(getMediaItem("ipasen:msg:581#att:0")?.status, "unavailable");
  assert.equal(getMediaItem("ipasen:msg:581#att:0")?.attempts, 3);

  // Message 581 still reaches the digest with its attachment name in text
  const prompts: string[] = [];
  await runDigest({
    skipCollect: true,
    summarize: async (prompt) => {
      prompts.push(prompt);
      return JSON.stringify({ askedText: "asks", emptySummaryText: "None", chats: [] });
    },
    targets: [{ name: "t", sendText: async () => {}, sendPhoto: async () => {} }],
  });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /📎 broken\.pdf/);
});
