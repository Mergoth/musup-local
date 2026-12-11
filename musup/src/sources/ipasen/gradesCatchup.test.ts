import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "musup-ipasen-catchup-"));

const { allRows, clearSourceSeen, initDatabase, saveDb, updateSettings } = await import(
  "../../db/database.js"
);
const { IpasenClient } = await import("./client.js");
const {
  FAKE_ANA_CONSERVATORIO,
  FAKE_ANA_SCHOOL,
  FakeIpasenApi,
  addUtcDays,
  formatSpanishDate,
} = await import("./fakeApi.js");
const {
  connectIpasenAccount,
  resetIpasenClientFactory,
  setIpasenClientFactory,
} = await import("./collector.js");
const {
  deleteIpasenAccount,
  listIpasenAccounts,
  upsertIpasenAccount,
} = await import("./configStore.js");
const { createFileSessionStore, getCredentialsFilePath } = await import("./credentialsStore.js");
const {
  filterCatchupGrades,
  formatGradesCatchupMessage,
  parseCatchupCliArgs,
  runGradesCatchup,
} = await import("./gradesCatchup.js");

const fakeApisByAccount = new Map<string, InstanceType<typeof FakeIpasenApi>>();

before(async () => {
  await initDatabase();
  updateSettings({ summaryLanguage: "Russian" });
  setIpasenClientFactory(
    (id) =>
      new IpasenClient({
        store: createFileSessionStore(id),
        fetchImpl: fakeApisByAccount.get(id)!.createFetch(),
      }),
  );
});

after(() => {
  resetIpasenClientFactory();
});

async function setupAccount(label: string, username: string, api: InstanceType<typeof FakeIpasenApi>): Promise<string> {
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

function resetAccounts(): void {
  for (const acc of listIpasenAccounts()) deleteIpasenAccount(acc.id);
  fakeApisByAccount.clear();
  clearSourceSeen("ipasen");
}

test("parseCatchupCliArgs parses flags and rejects invalid inputs", () => {
  assert.deepEqual(
    parseCatchupCliArgs([
      "--child",
      "Agniia",
      "--term",
      "1ª Evaluación,Ordinaria",
      "--label",
      "1ª Evaluación",
      "--language",
      "English",
      "--dry-run",
    ]),
    {
      child: "Agniia",
      terms: ["1ª Evaluación", "Ordinaria"],
      label: "1ª Evaluación",
      language: "English",
      dryRun: true,
      help: false,
    },
  );

  assert.throws(() => parseCatchupCliArgs(["--unknown"]), /Unknown argument/);
  assert.throws(() => parseCatchupCliArgs(["--child"]), /Missing value/);
});

test("filterCatchupGrades skips ungraded rows, averages criteria lists, and filters by term", () => {
  const rows = [
    {
      period: "1ª Evaluación",
      subject: "Inglés",
      activity: "Speaking",
      grade: "8,6",
      criteriaGrades: [],
    },
    {
      period: "1ª Evaluación",
      subject: "Matemáticas",
      activity: "Unit 1",
      criteriaGrades: [{ grade: 8.5 }, { grade: 8.5 }, { grade: 8.5 }],
    },
    {
      period: "1ª Evaluación",
      subject: "Matemáticas",
      activity: "Upcoming Exam",
      criteriaGrades: [],
    },
    {
      period: "Ordinaria",
      subject: "Educación Física",
      activity: "Circuito",
      grade: "7.5",
      criteriaGrades: [],
    },
  ];

  const all = filterCatchupGrades(rows, [], []);
  assert.deepEqual(all.periodCounts, { "1ª Evaluación": 2, Ordinaria: 1 });
  assert.deepEqual(
    all.activityGrades.map((g) => [g.subject, g.score]),
    [
      ["Inglés", "8.6"],
      ["Matemáticas", "8.5"],
      ["Educación Física", "7.5"],
    ],
  );

  const firstTerm = filterCatchupGrades(rows, [], ["1ª Evaluación"]);
  assert.deepEqual(firstTerm.periodCounts, { "1ª Evaluación": 2, Ordinaria: 1 });
  assert.deepEqual(
    firstTerm.activityGrades.map((g) => [g.subject, g.score]),
    [
      ["Inglés", "8.6"],
      ["Matemáticas", "8.5"],
    ],
  );
});

test("formatGradesCatchupMessage localises heading and computes per-subject averages when 2+ numeric grades exist", () => {
  const data = {
    childName: "Agniia",
    chatLabel: "Agniia · I.E.S. - Fernando de los Ríos (iPasen)",
    periodCounts: { "1ª Evaluación": 4 },
    activityGrades: [
      { period: "1ª Evaluación", subject: "Inglés", score: "8.6" },
      { period: "1ª Evaluación", subject: "Inglés", score: "9.0" },
      { period: "1ª Evaluación", subject: "Educación Física", score: "5.3" },
      { period: "1ª Evaluación", subject: "Música & Danza", score: "Bien" },
    ],
    termGrades: [],
  };

  const en = formatGradesCatchupMessage(data, {
    label: "1ª Evaluación",
    summaryLanguage: "English",
  });
  assert.equal(
    en,
    [
      "<b>Agniia · I.E.S. - Fernando de los Ríos (iPasen)</b>",
      "📊 Agniia — grades so far, 1ª Evaluación (4 grades):",
      "• Inglés: 8.6, 9.0 (avg 8.8)",
      "• Educación Física: 5.3",
      "• Música &amp; Danza: Bien",
    ].join("\n"),
  );

  const ru = formatGradesCatchupMessage(data, {
    label: "1ª Evaluación",
    summaryLanguage: "Russian",
  });
  assert.equal(
    ru,
    [
      "<b>Agniia · I.E.S. - Fernando de los Ríos (iPasen)</b>",
      "📊 Agniia — оценки на данный момент, 1ª Evaluación (4 оценки):",
      "• Inglés: 8.6, 9.0 (ср. 8.8)",
      "• Educación Física: 5.3",
      "• Música &amp; Danza: Bien",
    ].join("\n"),
  );
});

test("runGradesCatchup fetches live grades without modifying seen state or credentials, deduplicates accounts, and honours dryRun", async () => {
  resetAccounts();
  const api = new FakeIpasenApi();
  // Add an older graded row (>20 days ago) and a criteria-only row to verify ALL term grades are included.
  const subjects = api.activityGradesByEnrollment[FAKE_ANA_SCHOOL]![0]!.subjects as any[];
  subjects.push({
    name: "Matemáticas",
    activities: [
      {
        description_activity: "Criterios Tema 1",
        start_date: formatSpanishDate(addUtcDays(api.today, -15)),
        note_array: [
          { note: 8.5, description: "MAT.1" },
          { note: 8.5, description: "MAT.2" },
        ],
        diary_score: [],
      },
    ],
  });
  // Keep Conservatorio empty so Ana's single graded centre is CEIP Test.
  api.activityGradesByEnrollment[FAKE_ANA_CONSERVATORIO] = [];
  api.termGradesByEnrollment[FAKE_ANA_SCHOOL] = [];

  const mumId = await setupAccount("Mum", "parent1", api);
  const dadApi = new FakeIpasenApi(api.today);
  dadApi.activityGradesByEnrollment = api.activityGradesByEnrollment;
  dadApi.termGradesByEnrollment = api.termGradesByEnrollment;
  await setupAccount("Dad", "parent2", dadApi);

  const credsBefore = fs.readFileSync(getCredentialsFilePath(mumId), "utf8");
  const seenBefore = allRows("select * from source_seen");
  const sent: string[] = [];

  const makeReadOnlyClient = (id: string) =>
    new IpasenClient({
      store: {
        load: () => ({ username: "u", password: "p", accessToken: "token-1" }),
        save: () => {},
      },
      fetchImpl: fakeApisByAccount.get(id)!.createFetch(),
    });

  // Dry run sends nothing
  const dryResults = await runGradesCatchup({
    child: "Ana",
    terms: ["1ª Evaluación"],
    summaryLanguage: "English",
    dryRun: true,
    clientFactory: makeReadOnlyClient,
    sendText: async (html) => {
      sent.push(html);
    },
  });
  assert.equal(dryResults.length, 1);
  assert.equal(sent.length, 0);
  assert.equal(dryResults[0]!.totalGrades, 3);
  assert.match(dryResults[0]!.html, /grades so far, 1ª Evaluación \(3 grades\)/);
  assert.match(dryResults[0]!.html, /Inglés: 10, 8 \(avg 9\.0\)/);
  assert.match(dryResults[0]!.html, /Matemáticas: 8\.5/);

  // Real send delivers once even with two parent accounts
  const liveResults = await runGradesCatchup({
    child: "Ana",
    terms: ["1ª Evaluación"],
    summaryLanguage: "English",
    dryRun: false,
    clientFactory: makeReadOnlyClient,
    sendText: async (html) => {
      sent.push(html);
    },
  });
  assert.equal(liveResults.length, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0], dryResults[0]!.html);

  // Seen state and credentials file are completely untouched
  assert.deepEqual(allRows("select * from source_seen"), seenBefore);
  assert.equal(fs.readFileSync(getCredentialsFilePath(mumId), "utf8"), credsBefore);

  // Unknown child fails loudly
  await assert.rejects(
    () =>
      runGradesCatchup({
        child: "Nonexistent",
        dryRun: true,
        clientFactory: makeReadOnlyClient,
      }),
    /No enabled iPasen child matched/,
  );

  // Read-only DB mode prevents saveDb()
  await initDatabase({ readOnly: true });
  assert.throws(() => saveDb(), /read-only/);
  // Re-open writable for clean teardown if needed
  await initDatabase();
});
