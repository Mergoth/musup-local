/**
 * In-memory fake of the iPasen REST API for tests and local UI demos.
 * Ported and extended from boraita/ipasen_mcp/tests/fake_api.py (MIT License, Copyright (c) 2026 boraita).
 * No network calls, invented data only.
 */

import http from "http";

export const FAKE_ANA_SCHOOL = "1001";
export const FAKE_ANA_CONSERVATORIO = "1003";
export const FAKE_PABLO_SCHOOL = "1002";

export type FakeApiCall = {
  method: string;
  path: string;
  params: Record<string, string>;
  headers: Record<string, string>;
  body: string;
};

export type FakeAttachmentPayload = {
  data: Buffer;
  mimeType: string;
  fileName?: string;
};

export function formatSpanishDate(date: Date): string {
  const d = String(date.getUTCDate()).padStart(2, "0");
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const y = date.getUTCFullYear();
  return `${d}/${m}/${y}`;
}

export function addUtcDays(date: Date, days: number): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + days));
}

export class FakeIpasenApi {
  readonly calls: FakeApiCall[] = [];
  today: Date;
  loginStatus = 200;
  require2fa = false;
  expected2faCode = "123456";
  twoFactorSentTo = "SMS ***-***-789";
  trustedToken = "trusted-2fa-token-1";
  pendingToken = "pending-2fa-token-1";
  currentToken = "token-1";
  renewTokenOnGet?: string;
  expireTokenOnce = false;
  alwaysRejectGet401 = false;
  failEndpoints: Record<string, number> = {};
  timeoutSignatures = false;
  timeoutRequests = false;
  signatureHomeCount = 1;

  // Mutable fixtures so tests can simulate grade changes, old messages, etc.
  activityGradesByEnrollment: Record<string, Array<Record<string, unknown>>>;
  termGradesByEnrollment: Record<string, Array<Record<string, unknown>>>;
  absencesByEnrollment: Record<string, Array<Record<string, unknown>>>;
  authorizationsByEnrollment: Record<string, Array<Record<string, unknown>>>;
  messagesPages: Record<number, Array<Record<string, unknown>>>;
  conversationsById: Record<number, Array<Record<string, unknown>>>;
  homeProcesses: Array<Record<string, unknown>>;
  pendingSignatures: Array<Record<string, unknown>>;
  agendaEvents: Array<Record<string, unknown>>;
  infoSessionSons: Array<Record<string, unknown>>;
  attachmentsByCode: Record<string, FakeAttachmentPayload> = {};
  attachmentsByUrl: Record<string, FakeAttachmentPayload> = {};

  constructor(today = new Date()) {
    this.today = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));

    const todayStr = formatSpanishDate(this.today);
    const yesterdayStr = formatSpanishDate(addUtcDays(this.today, -1));
    const twoDaysAgoStr = formatSpanishDate(addUtcDays(this.today, -2));
    const twentyDaysAgoStr = formatSpanishDate(addUtcDays(this.today, -20));
    const threeDaysAheadStr = formatSpanishDate(addUtcDays(this.today, 3));
    const fiveDaysAheadStr = formatSpanishDate(addUtcDays(this.today, 5));

    this.activityGradesByEnrollment = {
      [FAKE_ANA_SCHOOL]: [
        {
          description: "1ª Evaluación",
          subjects: [
            {
              name: "Inglés",
              activities: [
                {
                  description_activity: "Speaking",
                  start_date: yesterdayStr,
                  professor: "Molina",
                  descriptionCatacteva: "SPEAKING",
                  note: "10",
                  note_array: [{ note: 10, description: "ING.1" }],
                  diary_score: [{ delivery_date: todayStr, note: "" }],
                },
                {
                  description_activity: "Unit 2 Exam",
                  start_date: fiveDaysAheadStr,
                  professor: "Molina",
                  descriptionCatacteva: "EXAM",
                  note_array: [],
                  diary_score: [{ note: "" }],
                },
                {
                  description_activity: "Old Baseline Quiz",
                  start_date: twentyDaysAgoStr,
                  professor: "Molina",
                  note: "8",
                  note_array: [],
                  diary_score: [{ note: "" }],
                },
              ],
            },
          ],
        },
      ],
      [FAKE_ANA_CONSERVATORIO]: [
        {
          description: "1ª Evaluación",
          subjects: [
            {
              name: "Piano",
              activities: [
                {
                  description_activity: "Audición de otoño",
                  start_date: yesterdayStr,
                  professor: "Sánchez, Pedro",
                  descriptionCatacteva: "AUDICIÓN",
                  note: "9",
                  note_array: [],
                  diary_score: [{ delivery_date: todayStr, note: "" }],
                },
              ],
            },
          ],
        },
      ],
      [FAKE_PABLO_SCHOOL]: [],
    };

    const termStartStr = formatSpanishDate(addUtcDays(this.today, -30));
    const termFinishStr = formatSpanishDate(addUtcDays(this.today, 13));
    const authPeriodStr = `${formatSpanishDate(addUtcDays(this.today, -5))} - ${formatSpanishDate(addUtcDays(this.today, 10))}`;

    this.termGradesByEnrollment = {
      [FAKE_ANA_SCHOOL]: [
        {
          course: "1ª Evaluación",
          dateStart: termStartStr,
          dateFinish: termFinishStr,
          isFinished: false,
          isActive: true,
          subjects: [
            { subject: "Inglés", grade: "9" },
            { subject: "Matemáticas", grade: "8" },
          ],
        },
      ],
      [FAKE_ANA_CONSERVATORIO]: [],
      [FAKE_PABLO_SCHOOL]: [
        {
          course: "1ª Evaluación",
          dateStart: termStartStr,
          dateFinish: termFinishStr,
          isFinished: false,
          isActive: true,
          subjects: [],
        },
      ],
    };

    this.absencesByEnrollment = {
      [FAKE_ANA_SCHOOL]: [
        {
          section: "Diciembre",
          items: [
            {
              codeabsence: 1001,
              dateabsence: yesterdayStr,
              type: "I",
              typetext: "Injustificada",
              canjustified: true,
              codejustification: null,
              motive: "",
              section: "9:00 - 9:30",
              subject: "Lengua",
            },
            {
              codeabsence: 1002,
              dateabsence: twoDaysAgoStr,
              type: "J",
              typetext: "Justificada",
              canjustified: true,
              codejustification: "J2",
              motive: "Enfermedad",
              section: "10:00 - 11:00",
              subject: "Matemáticas",
            },
          ],
        },
      ],
      [FAKE_ANA_CONSERVATORIO]: [],
      [FAKE_PABLO_SCHOOL]: [],
    };

    this.authorizationsByEnrollment = {
      [FAKE_ANA_SCHOOL]: [
        {
          aluatprotut: "AUT1",
          aluatpro: "PRO1",
          motive: "Excursión al museo",
          signature: false,
          signaturePeriod: authPeriodStr,
          hasAmount: true,
        },
        {
          aluatprotut: "AUT2",
          aluatpro: "PRO2",
          motive: "Salida parque",
          signature: true,
          signatureDate: twoDaysAgoStr,
        },
      ],
      [FAKE_ANA_CONSERVATORIO]: [],
      [FAKE_PABLO_SCHOOL]: [],
    };

    this.messagesPages = {
      1: [
        {
          id: 100,
          id_message: 1100,
          enrollment: Number(FAKE_ANA_SCHOOL),
          isread: false,
          sender: "García López, Laura",
          subject: "Excursión",
          body_message: "<p>El martes vamos de excursión. Traed gorra y agua.</p>",
          date: `${todayStr} 10:00`,
          has_adj: false,
        },
        {
          id: 100,
          id_message: 1200,
          enrollment: Number(FAKE_PABLO_SCHOOL),
          isread: true,
          sender: "García López, Laura",
          subject: "Excursión",
          body_message: "<p>El martes vamos de excursión. Traed gorra y agua.</p>",
          date: `${todayStr} 10:00`,
          has_adj: false,
        },
        {
          id: 101,
          id_message: 1101,
          enrollment: Number(FAKE_ANA_SCHOOL),
          isread: true,
          sender: "Molina",
          subject: "Inglés",
          body_message: "Repasad la unidad 1 para el viernes.",
          date: `${yesterdayStr} 14:30`,
          has_adj: true,
        },
        {
          id: 102,
          id_message: 1302,
          enrollment: Number(FAKE_ANA_CONSERVATORIO),
          isread: false,
          sender: "Sánchez, Pedro",
          subject: "Concierto de Navidad",
          body_message: "<p>El concierto de piano será el 18/12 a las 18:00 en el auditorio.</p>",
          date: `${yesterdayStr} 17:00`,
          has_adj: false,
        },
        {
          id: 90,
          id_message: 1090,
          enrollment: Number(FAKE_ANA_SCHOOL),
          isread: true,
          sender: "Dirección",
          subject: "Circular antigua",
          body_message: "Mensaje de hace más de 14 días.",
          date: `${twentyDaysAgoStr} 09:00`,
          has_adj: false,
        },
      ],
    };

    this.conversationsById = {
      100: [
        {
          id: 99,
          subject: "Mensaje antiguo",
          body_message: "viejo",
          enrollment: Number(FAKE_ANA_SCHOOL),
          hasAttachment: false,
          attachments: [],
        },
        {
          id: 100,
          subject: "Excursión",
          body_message: "<p>El martes vamos de excursión. Traed gorra y agua.</p>",
          enrollment: Number(FAKE_ANA_SCHOOL),
          date: `${todayStr} 10:00`,
          hasAttachment: true,
          attachments: [
            {
              id: 501,
              attachmentName: "autorizacion.pdf",
              url: "https://example.org/autorizacion.pdf",
              type: "pdf",
            },
          ],
        },
        {
          id: 100,
          subject: "Excursión",
          body_message: "<p>El martes vamos de excursión. Traed gorra y agua.</p>",
          enrollment: Number(FAKE_PABLO_SCHOOL),
          date: `${todayStr} 10:00`,
          hasAttachment: false,
          attachments: [],
        },
      ],
      101: [
        {
          id: 101,
          subject: "Inglés",
          body_message: "Repasad la unidad 1 para el viernes.",
          enrollment: Number(FAKE_ANA_SCHOOL),
          date: `${yesterdayStr} 14:30`,
          hasAttachment: true,
          attachments: [
            {
              id: 502,
              attachmentName: "unit1.pdf",
              url: "https://example.org/unit1.pdf",
              type: "pdf",
            },
          ],
        },
      ],
      102: [
        {
          id: 102,
          subject: "Concierto de Navidad",
          body_message: "<p>El concierto de piano será el 18/12 a las 18:00 en el auditorio.</p>",
          enrollment: Number(FAKE_ANA_CONSERVATORIO),
          date: `${yesterdayStr} 17:00`,
          hasAttachment: false,
          attachments: [],
        },
      ],
    };

    this.homeProcesses = [
      {
        id: "N1",
        title: "Elecciones Consejo Escolar",
        message: "Votación abierta esta semana",
        date: todayStr,
        detail: "<p>Las familias pueden votar hasta el viernes a las 14:00 en secretaría.</p>",
      },
    ];

    this.pendingSignatures = [
      {
        id: 42,
        idUser: 7,
        description: "Autorización fotos escolares",
        sendBy: "Dirección",
        date: todayStr,
        isSignable: true,
        isRejectable: true,
      },
    ];

    this.infoSessionSons = [
      {
        fullname: "Ana Prueba",
        simpleName: "Ana",
        enrollment: FAKE_ANA_SCHOOL,
        course: "3º Primaria",
        unity: "3ºA",
        tutor: "García López, Laura",
        description: "CEIP Test",
        centerCode: "C1",
        age: 8,
      },
      {
        fullname: "Ana Prueba",
        simpleName: "Ana",
        enrollment: FAKE_ANA_CONSERVATORIO,
        course: "2º Elemental",
        unity: "Piano",
        tutor: "Sánchez, Pedro",
        description: "Conservatorio Elemental",
        centerCode: "C2",
        age: 8,
      },
      {
        fullname: "Pablo Prueba",
        simpleName: "Pablo",
        enrollment: FAKE_PABLO_SCHOOL,
        course: "5 años",
        unity: "5B",
        tutor: "Ruiz, Marta",
        description: "CEIP Test",
        centerCode: "C1",
        age: 5,
      },
    ];

    this.agendaEvents = [
      {
        initdate: threeDaysAheadStr,
        endDate: threeDaysAheadStr,
        title: "Festivo local",
        enrollment: "",
        category: "Festivo",
      },
    ];
  }

  handleRequest(
    method: string,
    rawUrl: string,
    headers: Record<string, string>,
    body: string,
  ): { status: number; headers?: Record<string, string>; body: unknown; rawBody?: Buffer } {
    const parsed = new URL(rawUrl);
    const marker = "/api/public/";
    const markerIndex = parsed.pathname.indexOf(marker);
    const apiPath =
      markerIndex >= 0
        ? parsed.pathname.slice(markerIndex + marker.length)
        : parsed.pathname.replace(/^\/+/, "");
    const params = Object.fromEntries(parsed.searchParams.entries());
    this.calls.push({ method, path: apiPath, params, headers, body });

    if (apiPath === "security/oauth/token" && method === "POST") {
      if (this.loginStatus !== 200) {
        return {
          status: this.loginStatus,
          body: {
            success: false,
            data: null,
            errors: [
              {
                status: this.loginStatus,
                detail: "Las credenciales proporcionadas no son correctas.",
              },
            ],
          },
        };
      }

      const form = new URLSearchParams(body);
      const token2fa = form.get("2FactorAuthToken");
      const code2fa = form.get("2FactorAuthCode");

      if (this.require2fa) {
        if (token2fa === this.trustedToken) {
          return {
            status: 200,
            body: {
              access_token: this.currentToken,
              token_type: "bearer",
              twoFactorAuthToken: this.trustedToken,
            },
          };
        }
        if (code2fa) {
          if (token2fa === this.pendingToken && code2fa === this.expected2faCode) {
            return {
              status: 200,
              body: {
                access_token: this.currentToken,
                token_type: "bearer",
                twoFactorAuthToken: form.get("trustDevice") === "true" ? this.trustedToken : undefined,
              },
            };
          }
          return {
            status: 401,
            body: {
              success: false,
              errors: [{ status: 401, detail: "Código de verificación incorrecto." }],
            },
          };
        }
        return {
          status: 401,
          body: {
            success: false,
            data: {
              twoFactorAuthToken: this.pendingToken,
              sendTo: this.twoFactorSentTo,
            },
            errors: [{ status: 401, detail: "Se requiere verificación en dos pasos." }],
          },
        };
      }

      return {
        status: 200,
        body: { access_token: this.currentToken, token_type: "bearer" },
      };
    }

    if (method !== "GET") {
      return {
        status: 405,
        body: { success: false, errors: [{ status: 405, detail: "Read-only fake API" }] },
      };
    }

    if (this.alwaysRejectGet401) {
      return {
        status: 401,
        body: { success: false, errors: [{ status: 401, detail: "Token still invalid" }] },
      };
    }

    if (this.expireTokenOnce) {
      this.expireTokenOnce = false;
      return {
        status: 401,
        body: { success: false, errors: [{ status: 401, detail: "Token expired" }] },
      };
    }

    const forcedStatus = this.failEndpoints[apiPath];
    if (forcedStatus) {
      return {
        status: forcedStatus,
        body: {
          success: false,
          errors: [{ status: forcedStatus, detail: `Simulated ${forcedStatus} on ${apiPath}` }],
        },
      };
    }

    const extraHeaders: Record<string, string> = {};
    if (this.renewTokenOnGet) {
      extraHeaders["token-renew"] = this.renewTokenOnGet;
    }

    const attachment =
      this.attachmentsByUrl[rawUrl] ??
      (apiPath === "mensajeria/descarga-adj-men" && params.code
        ? this.attachmentsByCode[params.code]
        : undefined);
    if (attachment) {
      return {
        status: 200,
        headers: {
          ...extraHeaders,
          "Content-Type": attachment.mimeType,
          "Content-Length": String(attachment.data.length),
          ...(attachment.fileName
            ? { "Content-Disposition": `attachment; filename="${attachment.fileName}"` }
            : {}),
        },
        body: undefined,
        rawBody: attachment.data,
      };
    }

    const data = this.routeGet(apiPath, params);
    if (data === undefined) {
      return {
        status: 404,
        headers: extraHeaders,
        body: { success: false, errors: [{ status: 404, detail: `unknown ${apiPath}` }] },
      };
    }

    return {
      status: 200,
      headers: extraHeaders,
      body: { success: true, data },
    };
  }

  private routeGet(apiPath: string, params: Record<string, string>): unknown {
    switch (apiPath) {
      case "generales/info-session":
        return {
          "@class": "x",
          simpleName: "Tutor",
          sons: this.infoSessionSons,
        };

      case "generales/home": {
        const sonsByName = new Map<
          string,
          { fullname: string; simpleName: string; enrollment: Array<Record<string, unknown>> }
        >();
        for (const son of this.infoSessionSons) {
          const simpleName = String(son.simpleName || son.fullname || "");
          const fullname = String(son.fullname || simpleName);
          const group = sonsByName.get(simpleName) ?? { fullname, simpleName, enrollment: [] };
          group.enrollment.push({
            enrollment: son.enrollment,
            denomination: son.description,
            center: son.centerCode,
            course: son.course,
            unit: son.unity,
            tutor: son.tutor,
          });
          sonsByName.set(simpleName, group);
        }
        return [
          {
            processes: this.homeProcesses,
            notifications: [{ type: "FIRMAS", count: this.signatureHomeCount }],
            session: [
              {
                sons: [...sonsByName.values()],
              },
            ],
          },
        ];
      }

      case "mensajeria/get-comunicaciones": {
        const page = Number(params.page || 1);
        const list = this.messagesPages[page] || [];
        if (!params.enrollments) return list;
        const wanted = new Set(params.enrollments.split(",").map((s) => s.trim()));
        return list.filter((m) => wanted.has(String(m.enrollment)));
      }

      case "mensajeria/get-conversaciones": {
        const page = Number(params.page || 1);
        if (page > 1) return { pages: page, messages: [] };
        const id = Number(params.id || 0);
        return { pages: 1, messages: this.conversationsById[id] || [] };
      }

      case "seguimiento/get-actividades-evaluables-criterios":
        return this.activityGradesByEnrollment[params.enrollment || ""] || [];

      case "seguimiento/get-notas-convocatorias":
        return this.termGradesByEnrollment[params.enrollment || ""] || [];

      case "seguimiento/get-materias-matricula":
        if (params.enrollment === FAKE_ANA_CONSERVATORIO) {
          return [{ subject: "Piano", codesubject: 20, subjectgroup: "Instrumento", unit: "2º", state: "Matriculada", approved: false }];
        }
        return [
          { subject: "Inglés", codesubject: 7, subjectgroup: "Obligatorias", unit: "3º", state: "Pendiente", approved: false },
          { subject: "Matemáticas", codesubject: 8, subjectgroup: "Obligatorias", unit: "3º", state: "Pendiente", approved: false },
        ];

      case "horarios/tutoria":
        return {
          tutorName: "García López, Laura",
          unity: "3ºA",
          activitys: [{ day: "lunes", time_started: "18:00", time_end: "19:00", activity: "Tutoría" }],
          teachingTeam: [{ description: "Inglés", teachers: "Molina" }],
        };

      case "faltas/get-faltas":
        return this.absencesByEnrollment[params.enrollment || ""] || [];

      case "generales/get-agenda":
        return this.agendaEvents;

      case "seguimiento/get-aut-act":
        return this.authorizationsByEnrollment[params.enrollment || ""] || [];

      case "firma/ipasen/bandeja-firma":
        if (params.typeState === "P") {
          return [{ section: "Pendientes", documents: this.pendingSignatures }];
        }
        return [{ section: "Otros", documents: [] }];

      default:
        return undefined;
    }
  }

  createFetch(): typeof fetch {
    return async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || "GET").toUpperCase();
      const headers: Record<string, string> = {};
      if (init?.headers) {
        const h = new Headers(init.headers);
        h.forEach((value, key) => {
          headers[key.toLowerCase()] = value;
        });
      }
      const body = typeof init?.body === "string" ? init.body : "";

      if (this.timeoutRequests) {
        this.calls.push({ method, path: new URL(url).pathname, params: {}, headers, body });
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }

      if (url.includes("firma/ipasen/bandeja-firma") && this.timeoutSignatures) {
        this.calls.push({ method, path: "firma/ipasen/bandeja-firma", params: {}, headers, body });
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }

      const result = this.handleRequest(method, url, headers, body);
      if (result.rawBody !== undefined) {
        return new Response(new Uint8Array(result.rawBody), {
          status: result.status,
          headers: result.headers,
        });
      }
      return new Response(JSON.stringify(result.body), {
        status: result.status,
        headers: {
          "Content-Type": "application/json",
          ...(result.headers || {}),
        },
      });
    };
  }

  startHttpServer(port = 0): Promise<{ server: http.Server; baseUrl: string }> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        req.on("end", () => {
          const url = `http://127.0.0.1${req.url || "/"}`;
          const method = (req.method || "GET").toUpperCase();
          if (this.timeoutRequests || (url.includes("firma/ipasen/bandeja-firma") && this.timeoutSignatures)) {
            res.writeHead(504, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ success: false, errors: [{ status: 504, detail: "Timeout" }] }));
            return;
          }
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(req.headers)) {
            if (typeof v === "string") headers[k.toLowerCase()] = v;
          }
          const body = Buffer.concat(chunks).toString("utf8");
          const result = this.handleRequest(method, url, headers, body);
          if (result.rawBody !== undefined) {
            res.writeHead(result.status, result.headers);
            res.end(result.rawBody);
            return;
          }
          const json = JSON.stringify(result.body);
          res.writeHead(result.status, {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(json),
            ...(result.headers || {}),
          });
          res.end(json);
        });
      });

      server.on("error", reject);
      server.listen(port, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") {
          reject(new Error("Failed to bind fake iPasen server"));
          return;
        }
        resolve({
          server,
          baseUrl: `http://127.0.0.1:${address.port}/api/public/`,
        });
      });
    });
  }
}
