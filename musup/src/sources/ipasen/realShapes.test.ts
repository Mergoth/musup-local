import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { IpasenClient, type IpasenSessionState, type IpasenSessionStore } from "./client.js";

const FIXTURES_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "real-shapes",
);

type FixtureFile = {
  params: Record<string, string>;
  body: {
    success: boolean;
    data: any;
    errors?: unknown[];
    meta?: unknown;
  };
};

const ENDPOINTS = [
  "generales/info-session",
  "generales/home",
  "mensajeria/get-comunicaciones",
  "mensajeria/get-conversaciones",
  "seguimiento/get-actividades-evaluables-criterios",
  "faltas/get-faltas",
  "generales/get-agenda",
  "seguimiento/get-aut-act",
  "firma/ipasen/bandeja-firma",
  "seguimiento/get-materias-matricula",
  "horarios/tutoria",
  "seguimiento/get-notas-convocatorias",
] as const;

type Endpoint = (typeof ENDPOINTS)[number];

function loadFixture(endpoint: Endpoint): FixtureFile {
  const filename = `${endpoint.replace(/\//g, "_")}.json`;
  return JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, filename), "utf8")) as FixtureFile;
}

function createFixtureClient(overrides: Partial<Record<Endpoint, unknown>> = {}): {
  client: IpasenClient;
  calls: Array<{ method: string; endpoint: string; params: Record<string, string> }>;
} {
  const fixtures = new Map<string, unknown>(
    ENDPOINTS.map((ep) => [ep, overrides[ep] ?? loadFixture(ep).body]),
  );
  const calls: Array<{ method: string; endpoint: string; params: Record<string, string> }> = [];
  let state: IpasenSessionState = {
    username: "fixture-user",
    password: "fixture-password",
    accessToken: "fixture-token",
  };
  const store: IpasenSessionStore = {
    load: () => ({ ...state }),
    save: (patch) => {
      state = { ...state, ...patch };
    },
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    const marker = "/api/public/";
    const idx = parsed.pathname.indexOf(marker);
    const endpoint =
      idx >= 0 ? parsed.pathname.slice(idx + marker.length) : parsed.pathname.replace(/^\/+/, "");
    const method = (init?.method || "GET").toUpperCase();
    calls.push({
      method,
      endpoint,
      params: Object.fromEntries(parsed.searchParams.entries()),
    });

    let body = fixtures.get(endpoint);
    if (endpoint === "mensajeria/get-conversaciones" && !overrides[endpoint]) {
      // Real paging: `pages` echoes the requested page; the fixture is the page it was captured on,
      // earlier pages hold other messages and later pages are empty.
      const fixture = loadFixture("mensajeria/get-conversaciones");
      const fixturePage = Number(fixture.params.page);
      const page = Number(parsed.searchParams.get("page") || 1);
      const messages = fixture.body.data.messages as Array<Record<string, any>>;
      body = {
        ...fixture.body,
        data: {
          pages: page,
          messages:
            page === fixturePage
              ? messages
              : page < fixturePage
                ? messages.map((m) => ({ ...m, id: Number(m.id) + 1_000_000 }))
                : [],
        },
      };
    }
    if (!body) {
      return new Response(
        JSON.stringify({ success: false, errors: [{ status: 404, detail: `No fixture for ${endpoint}` }] }),
        { status: 404, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  return { client: new IpasenClient({ store, fetchImpl }), calls };
}

test("real fixtures: children merge to the right count with each child's centres", async () => {
  const infoSession = loadFixture("generales/info-session");
  const home = loadFixture("generales/home");
  const { client } = createFixtureClient();

  const children = await client.getChildrenWithCentres();
  const rawHomeSons = home.body.data[0].session[0].sons as Array<Record<string, any>>;
  const rawInfoByEnrollment = new Map<string, Record<string, any>>(
    (infoSession.body.data.sons as Array<Record<string, any>>).map((s) => [String(s.enrollment), s]),
  );

  assert.equal(children.length, rawHomeSons.length);
  for (let i = 0; i < rawHomeSons.length; i += 1) {
    const expectedEnrollments = (rawHomeSons[i]!.enrollment as Array<Record<string, any>>).map((e) =>
      String(e.enrollment),
    );
    const child = children[i]!;
    assert.deepEqual(
      child.centres.map((c) => c.enrollment),
      expectedEnrollments,
    );
    for (const centre of child.centres) {
      assert.ok(centre.centerCode);
      assert.ok(centre.schoolName);
      assert.ok(centre.course);
      assert.ok(centre.unit);
      assert.ok(centre.tutor);
    }
    const expectedAge = rawInfoByEnrollment.get(expectedEnrollments[0]!)?.age;
    assert.equal(child.age, expectedAge);
  }
});

test("real fixtures: messages parse with attachments (name and url) and handle null enrollment", async () => {
  const comFixture = loadFixture("mensajeria/get-comunicaciones");
  const convFixture = loadFixture("mensajeria/get-conversaciones");
  const { client, calls } = createFixtureClient();

  const rawCom = comFixture.body.data as Array<Record<string, any>>;
  const messages = await client.getMessages({ page: 1 });
  const uniqueIds = new Set(rawCom.map((m) => Number(m.id)));
  assert.equal(messages.length, uniqueIds.size);
  assert.equal(
    messages.filter((m) => m.hasAttachments).length,
    new Set(rawCom.filter((m) => m.has_adj).map((m) => Number(m.id))).size,
  );
  for (const msg of messages) {
    assert.ok(msg.text.length > 0);
    assert.equal(msg.text.includes("<p>"), false);
    assert.ok(msg.from.length > 0);
    assert.ok(msg.enrollments.length > 0);
  }

  // Read every message in the conversations fixture that carries attachments
  const rawConvMsgs = convFixture.body.data.messages as Array<Record<string, any>>;
  const withAttachments = rawConvMsgs.filter(
    (m) => Array.isArray(m.attachments) && m.attachments.length > 0,
  );
  assert.ok(withAttachments.length > 0);

  for (const rawMsg of withAttachments) {
    const beforeCalls = calls.length;
    const full = await client.readMessage(Number(rawMsg.id));
    const convCalls = calls.slice(beforeCalls);
    assert.ok(convCalls.length <= Number(convFixture.params.page) + 1);
    assert.deepEqual(
      full.attachments,
      (rawMsg.attachments as Array<Record<string, any>>).map((a) => ({
        name: String(a.attachmentName),
        url: String(a.url),
      })),
    );
    for (const att of full.attachments) {
      assert.ok(att.name.length > 0);
      assert.ok(att.url && att.url.startsWith("https://"));
    }
  }

  // Copies with enrollment: null must not fail or record an empty/"null" enrollment
  const clonedConv = structuredClone(convFixture.body);
  const targetId = Number(clonedConv.data.messages[0].id);
  clonedConv.data.messages[0].enrollment = null;
  const { client: nullEnrollmentClient } = createFixtureClient({
    "mensajeria/get-conversaciones": clonedConv,
  });
  const nullFull = await nullEnrollmentClient.readMessage(targetId);
  assert.deepEqual(nullFull.enrollments, []);
});

test("real fixtures: activity grades include overall grade from activity.note and keep criteria grades", async () => {
  const actFixture = loadFixture("seguimiento/get-actividades-evaluables-criterios");
  const { client } = createFixtureClient();

  const rawActivities: Array<Record<string, any>> = [];
  for (const period of actFixture.body.data as Array<Record<string, any>>) {
    for (const subject of (period.subjects || []) as Array<Record<string, any>>) {
      for (const activity of (subject.activities || []) as Array<Record<string, any>>) {
        rawActivities.push(activity);
      }
    }
  }

  const parsed = await client.getActivityGrades(actFixture.params.enrollment!);
  assert.equal(parsed.length, rawActivities.length);

  const expectedWithOverall = rawActivities.filter(
    (a) => typeof a.note === "string" && a.note.trim().length > 0,
  );
  const expectedWithCriteria = rawActivities.filter((a) =>
    ((a.note_array || []) as Array<Record<string, any>>).some(
      (n) => n.note !== "" && n.note !== null && n.note !== undefined,
    ),
  );
  assert.ok(expectedWithOverall.length > 0);
  assert.ok(expectedWithCriteria.length > 0);

  const parsedWithOverall = parsed.filter((g) => g.grade !== undefined);
  assert.equal(parsedWithOverall.length, expectedWithOverall.length);
  assert.deepEqual(
    parsedWithOverall.map((g) => [g.activity, g.grade]),
    expectedWithOverall.map((a) => [String(a.description_activity), String(a.note)]),
  );

  const parsedWithCriteria = parsed.filter((g) => g.criteriaGrades.length > 0);
  assert.equal(parsedWithCriteria.length, expectedWithCriteria.length);
});

test("real fixtures: absences classify J / I / R correctly from type", async () => {
  const absFixture = loadFixture("faltas/get-faltas");
  const { client } = createFixtureClient();

  const rawItems = (absFixture.body.data as Array<Record<string, any>>).flatMap(
    (section) => (section.items || []) as Array<Record<string, any>>,
  );
  const countRawByType = (code: string) => rawItems.filter((item) => item.type === code).length;

  const parsed = await client.getAbsences(absFixture.params.enrollment!);
  assert.equal(parsed.length, rawItems.length);
  assert.equal(
    parsed.filter((a) => a.type === "J" && a.justified && !a.late).length,
    countRawByType("J"),
  );
  assert.equal(
    parsed.filter((a) => a.type === "I" && !a.justified && !a.late).length,
    countRawByType("I"),
  );
  assert.equal(
    parsed.filter((a) => a.type === "R" && !a.justified && a.late).length,
    countRawByType("R"),
  );

  // Also verify I alongside J and R using a cloned fixture payload
  const clonedAbs = structuredClone(absFixture.body);
  const templateItem = structuredClone(clonedAbs.data[0].items[0]);
  clonedAbs.data[0].items.push({
    ...templateItem,
    codeabsence: 99999,
    type: "I",
    typetext: "Injustificada",
    codejustification: null,
    motive: "",
  });
  const { client: allTypesClient } = createFixtureClient({ "faltas/get-faltas": clonedAbs });
  const allParsed = await allTypesClient.getAbsences(absFixture.params.enrollment!);
  assert.equal(
    allParsed.filter((a) => a.type === "J" && a.justified && !a.late).length,
    countRawByType("J"),
  );
  assert.equal(
    allParsed.filter((a) => a.type === "I" && !a.justified && !a.late).length,
    countRawByType("I") + 1,
  );
  assert.equal(
    allParsed.filter((a) => a.type === "R" && !a.justified && a.late).length,
    countRawByType("R"),
  );
});

test("real fixtures: agenda events, authorizations, signature inbox, subjects, tutor, and term grades parse", async () => {
  const agendaFixture = loadFixture("generales/get-agenda");
  const autFixture = loadFixture("seguimiento/get-aut-act");
  const sigFixture = loadFixture("firma/ipasen/bandeja-firma");
  const subjectsFixture = loadFixture("seguimiento/get-materias-matricula");
  const tutorFixture = loadFixture("horarios/tutoria");
  const termFixture = loadFixture("seguimiento/get-notas-convocatorias");
  const { client, calls } = createFixtureClient();

  // Agenda
  const rawAgenda = agendaFixture.body.data as Array<Record<string, any>>;
  const agenda = await client.getAgenda("2026-09-28", "2026-10-25");
  assert.equal(agenda.length, rawAgenda.length);
  assert.equal(
    agenda.filter((e) => Boolean(e.enrollment)).length,
    rawAgenda.filter((e) => typeof e.enrollment === "string" && e.enrollment.trim().length > 0).length,
  );
  assert.equal(
    agenda.filter((e) => e.category === "Festivo").length,
    rawAgenda.filter((e) => e.category === "Festivo").length,
  );

  // Authorizations
  const rawAuts = autFixture.body.data as Array<Record<string, any>>;
  const auts = await client.getAuthorizations(autFixture.params.enrollment!);
  assert.equal(auts.length, rawAuts.length);
  assert.equal(
    auts.filter((a) => a.signed).length,
    rawAuts.filter((a) => Boolean(a.signature)).length,
  );
  assert.equal(
    auts.filter((a) => a.hasCost).length,
    rawAuts.filter((a) => Boolean(a.hasAmount)).length,
  );
  for (let i = 0; i < rawAuts.length; i += 1) {
    assert.equal(auts[i]!.id, String(rawAuts[i]!.aluatprotut));
    assert.equal(auts[i]!.activity, String(rawAuts[i]!.motive));
  }

  // Signature inbox
  const rawSigDocs = (sigFixture.body.data as Array<Record<string, any>>).flatMap(
    (s) => (s.documents || []) as Array<Record<string, any>>,
  );
  const sigs = await client.getPendingSignatures();
  assert.equal(sigs.length, rawSigDocs.length);

  // Subjects
  const rawSubjects = subjectsFixture.body.data as Array<Record<string, any>>;
  const subjects = await client.getSubjects(subjectsFixture.params.enrollment!);
  assert.equal(subjects.length, rawSubjects.length);
  assert.equal(subjects[0]!.code, rawSubjects[0]!.codesubject);
  assert.equal(subjects[0]!.approved, rawSubjects[0]!.approved);

  // Tutor
  const rawTutor = tutorFixture.body.data as Record<string, any>;
  const tutor = await client.getTutor(tutorFixture.params.enrollment!);
  assert.equal(tutor.tutor, rawTutor.tutorName);
  assert.equal(tutor.group, rawTutor.unity);
  assert.equal(tutor.familyHours.length, (rawTutor.activitys as unknown[]).length);
  assert.equal(Object.keys(tutor.teachers).length, (rawTutor.teachingTeam as unknown[]).length);

  // Term grades
  const rawTerms = termFixture.body.data as Array<Record<string, any>>;
  const terms = await client.getTermGrades(termFixture.params.enrollment!);
  assert.equal(terms.length, rawTerms.length);
  assert.deepEqual(
    terms.map((t) => [t.term, t.dateStart, t.dateFinish]),
    rawTerms.map((r) => [String(r.course), r.dateStart, r.dateFinish]),
  );

  // All fixture requests were read-only GETs
  assert.ok(calls.every((c) => c.method === "GET"));
});
