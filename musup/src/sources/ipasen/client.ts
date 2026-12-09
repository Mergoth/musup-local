/**
 * Read-only TypeScript port of the iPasen (Séneca, Junta de Andalucía) HTTP client.
 * Ported from boraita/ipasen_mcp (commit b16298df85657fc1abff980fce3e4924ddf7281b).
 *
 * MIT License
 *
 * Copyright (c) 2026 boraita
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import { ProxyAgent, fetch as undiciFetch } from "undici";

export const IPASEN_DEFAULT_BASE_URL = "https://seneca.juntadeandalucia.es/api/public/";
export const IPASEN_APP_VERSION = "12.10.1";
export const IPASEN_USER_AGENT = `iPasen/${IPASEN_APP_VERSION}(Google Pixel 7;ANDROID 14;Scale/2.625)`;
const IPASEN_MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Fetch used for iPasen traffic only (login, API, attachment downloads).
 * When IPASEN_PROXY_URL is set (e.g. http://host.docker.internal:3128), requests
 * go through that HTTP proxy (CONNECT for https); everything else in musup keeps
 * using the plain global fetch.
 */
export function createIpasenFetch(proxyUrl = process.env.IPASEN_PROXY_URL): typeof fetch {
  const configured = proxyUrl?.trim();
  if (!configured) return fetch;
  let parsed: URL;
  try {
    parsed = new URL(configured);
  } catch {
    throw new Error("IPASEN_PROXY_URL is not a valid URL (expected e.g. http://host:3128)");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("IPASEN_PROXY_URL must start with http:// or https://");
  }
  const dispatcher = getProxyAgent(parsed.toString());
  return ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    undiciFetch(input as Parameters<typeof undiciFetch>[0], {
      ...(init as Parameters<typeof undiciFetch>[1]),
      dispatcher,
    })) as unknown as typeof fetch;
}

const proxyAgents = new Map<string, ProxyAgent>();
function getProxyAgent(url: string): ProxyAgent {
  let agent = proxyAgents.get(url);
  if (!agent) {
    agent = new ProxyAgent(url);
    proxyAgents.set(url, agent);
  }
  return agent;
}

export function getDefaultIpasenBaseUrl(): string {
  const configured = process.env.IPASEN_BASE_URL?.trim();
  if (!configured) return IPASEN_DEFAULT_BASE_URL;
  return configured.endsWith("/") ? configured : `${configured}/`;
}

export type IpasenSessionState = {
  username: string;
  password: string;
  accessToken?: string;
  trustedTwoFactorToken?: string;
  pendingTwoFactorToken?: string;
  pendingTwoFactorSentTo?: string;
};

export type IpasenSessionStore = {
  load(): IpasenSessionState | undefined;
  save(patch: Partial<IpasenSessionState>): void;
};

export type IpasenLoginResult =
  | { ok: true }
  | {
      ok: false;
      twoFactorRequired: true;
      sentTo?: string;
      message?: string;
    };

export type IpasenCentre = {
  enrollment: string;
  centerCode: string;
  schoolName: string;
  course: string;
  unit: string;
  tutor: string;
};

export type IpasenChild = {
  key: string;
  fullname: string;
  simpleName: string;
  age?: number;
  centres: IpasenCentre[];
};

export type IpasenMergedMessage = {
  id: number;
  date: string;
  from: string;
  subject: string;
  unread: boolean;
  hasAttachments: boolean;
  text: string;
  enrollments: string[];
  students: string[];
};

export type IpasenFullMessage = {
  id: number;
  date: string;
  from: string;
  subject: string;
  text: string;
  enrollments: string[];
  students: string[];
  attachments: { name: string; url?: string }[];
};

export type IpasenCriteriaGrade = {
  grade: string | number;
  criterion?: string;
};

export type IpasenActivityGrade = {
  period: string;
  subject: string;
  teacher?: string;
  activity: string;
  type?: string;
  date?: string;
  delivered?: string;
  grade?: string | number;
  criteriaGrades: IpasenCriteriaGrade[];
  comment?: string;
};

export type IpasenTermSubjectGrade = {
  subject: string;
  grade: string;
};

export type IpasenTermGradePeriod = {
  term: string;
  dateStart?: string;
  dateFinish?: string;
  grades: IpasenTermSubjectGrade[];
};

export type IpasenSubject = {
  subject: string;
  code?: string | number;
  group?: string;
  unit?: string;
  state?: string;
  approved?: boolean;
};

export type IpasenTutorInfo = {
  tutor?: string;
  group?: string;
  familyHours: string[];
  teachers: Record<string, string>;
};

export type IpasenAbsenceType = "J" | "I" | "R";

export type IpasenAbsence = {
  code: string;
  date: string;
  type: IpasenAbsenceType;
  typeText?: string;
  section?: string;
  subject?: string;
  canJustify: boolean;
  justified: boolean;
  late: boolean;
  motive?: string;
};

export type IpasenAgendaEvent = {
  initDate: string;
  endDate?: string;
  initHour?: string;
  endHour?: string;
  title: string;
  description?: string;
  category?: string;
  enrollment?: string;
};

export type IpasenAuthorization = {
  id: string;
  activity: string;
  signed: boolean;
  signedOn?: string;
  period?: string;
  hasCost: boolean;
};

export type IpasenPendingSignature = {
  id: string;
  document: string;
  sentBy?: string;
  date?: string;
};

export type IpasenHomeNotice = {
  id: string;
  title: string;
  message?: string;
  text: string;
  date?: string;
  endDate?: string;
};

export type IpasenHomeData = {
  raw: Record<string, unknown>;
  processes: IpasenHomeNotice[];
  pendingSignaturesCount: number;
  sons: Array<{
    simpleName?: string;
    fullname?: string;
    enrollments: Array<Record<string, unknown>>;
  }>;
};

export class IpasenTwoFactorRequiredError extends Error {
  readonly sentTo?: string;

  constructor(sentTo?: string, detail?: string) {
    super(
      detail ||
        (sentTo ? `2FA code required (sent to ${sentTo})` : "2FA code required"),
    );
    this.name = "IpasenTwoFactorRequiredError";
    this.sentTo = sentTo;
  }
}

export class IpasenAuthError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "IpasenAuthError";
    this.status = status;
  }
}

export type IpasenDownloadedAttachment = {
  data: Buffer;
  mimeType: string;
  fileName?: string;
};

export class IpasenAttachmentTooLargeError extends Error {
  readonly bytes: number;
  readonly limit: number;

  constructor(bytes: number, limit: number) {
    super(`Attachment exceeds size limit (${bytes} > ${limit} bytes)`);
    this.name = "IpasenAttachmentTooLargeError";
    this.bytes = bytes;
    this.limit = limit;
  }
}

function parseContentDispositionFileName(header: string | null): string | undefined {
  if (!header) return undefined;
  const utf8Match = header.match(/filename\*\s*=\s*UTF-8''([^;\r\n]+)/i);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim());
    } catch {
      return utf8Match[1].trim();
    }
  }
  const plainMatch = header.match(/filename\s*=\s*(?:"([^"]+)"|([^;\r\n]+))/i);
  const name = (plainMatch?.[1] || plainMatch?.[2] || "").trim();
  return name || undefined;
}

async function readResponseBytes(res: Response, maxBytes?: number): Promise<Buffer> {
  if (!res.body) {
    const data = Buffer.from(await res.arrayBuffer());
    if (maxBytes !== undefined && data.length > maxBytes) {
      throw new IpasenAttachmentTooLargeError(data.length, maxBytes);
    }
    return data;
  }

  const chunks: Buffer[] = [];
  let total = 0;
  const reader = res.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (maxBytes !== undefined && total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new IpasenAttachmentTooLargeError(total, maxBytes);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export function redactIpasenSecrets(input: string, secrets: Array<string | undefined> = []): string {
  let out = input;
  for (const secret of secrets) {
    if (secret && secret.length >= 3) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  out = out.replace(
    /(password|access_token|2FactorAuthToken|2FactorAuthCode|twoFactorAuthToken|Authorization)\s*[:=]\s*([^\s&,"']+)/gi,
    "$1=[REDACTED]",
  );
  out = out.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]");
  return out;
}

export function stripHtmlToText(markup: string | undefined | null): string {
  if (!markup) return "";
  const withBreaks = markup.replace(/<br\s*\/?>|<\/p>/gi, "\n");
  const stripped = withBreaks.replace(/<[^>]+>/g, "");
  const decoded = stripped
    .replaceAll("&nbsp;", " ")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&#039;", "'")
    .replace(/&#(\d+);/g, (_m, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)));
  return decoded
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
}

export function foldText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

export function cleanIpasenPayload<T>(obj: T): T {
  if (Array.isArray(obj)) {
    return obj.map((item) => cleanIpasenPayload(item)) as unknown as T;
  }
  if (obj && typeof obj === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
      if (key === "@class") continue;
      if (value === null || value === undefined || value === "") continue;
      if (Array.isArray(value) && value.length === 0) continue;
      out[key] = cleanIpasenPayload(value);
    }
    return out as T;
  }
  return obj;
}

export function parseSpanishDate(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const datePart = value.trim().slice(0, 10);
  const match = datePart.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!match) return undefined;
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    return undefined;
  }
  return parsed;
}

export function spanishDateToIso(value: string): string {
  const match = value.trim().slice(0, 10).match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!match) return value;
  return `${match[3]}-${match[2]}-${match[1]}`;
}

export function formatIsoDate(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function normalizeEnrollment(value: unknown): string | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  return undefined;
}

// Real data marks an ungraded activity with the text "Sin Calificar" in the grade field.
const UNGRADED_MARKERS = new Set(["sin calificar", "sin calificacion", "no calificado"]);

function normalizeGradeValue(value: unknown): string | number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (UNGRADED_MARKERS.has(foldText(trimmed))) return undefined;
    return trimmed || undefined;
  }
  return undefined;
}

export type IpasenClientOptions = {
  store: IpasenSessionStore;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

export class IpasenClient {
  private readonly store: IpasenSessionStore;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: IpasenClientOptions) {
    this.store = options.store;
    const rawBase = options.baseUrl ?? getDefaultIpasenBaseUrl();
    this.baseUrl = rawBase.endsWith("/") ? rawBase : `${rawBase}/`;
    this.fetchImpl = options.fetchImpl ?? createIpasenFetch();
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  private getSecretsForRedaction(): Array<string | undefined> {
    const state = this.store.load();
    return [
      state?.password,
      state?.accessToken,
      state?.trustedTwoFactorToken,
      state?.pendingTwoFactorToken,
    ];
  }

  private requireCredentials(): IpasenSessionState {
    const state = this.store.load();
    if (!state?.username || !state?.password) {
      throw new IpasenAuthError(400, "Missing iPasen username or password");
    }
    return state;
  }

  async login(code2fa = "", trustDevice = true): Promise<IpasenLoginResult> {
    const state = this.requireCredentials();
    const form = new URLSearchParams({
      username: state.username,
      password: state.password,
      grant_type: "password",
      scope: "PASENDROID",
      client_id: "ipasen",
    });

    if (code2fa) {
      if (!state.pendingTwoFactorToken) {
        throw new IpasenAuthError(400, "No pending 2FA challenge: start login first");
      }
      form.set("2FactorAuthToken", state.pendingTwoFactorToken);
      form.set("2FactorAuthCode", code2fa.trim());
      form.set("trustDevice", String(trustDevice));
    } else if (state.trustedTwoFactorToken) {
      form.set("2FactorAuthToken", state.trustedTwoFactorToken);
    }

    const url = new URL("security/oauth/token", this.baseUrl).toString();
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        "Accept-Charset": "utf-8",
        "User-Agent": IPASEN_USER_AGENT,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.ok && typeof body.access_token === "string" && body.access_token) {
      const trustedToken =
        typeof body.twoFactorAuthToken === "string" && body.twoFactorAuthToken
          ? body.twoFactorAuthToken
          : state.trustedTwoFactorToken;
      this.store.save({
        accessToken: body.access_token,
        pendingTwoFactorToken: undefined,
        pendingTwoFactorSentTo: undefined,
        trustedTwoFactorToken: trustedToken,
      });
      return { ok: true };
    }

    const errors = Array.isArray(body.errors) ? (body.errors as Record<string, unknown>[]) : [];
    const firstError = errors[0] ?? {};
    const challenge =
      body.data && typeof body.data === "object"
        ? (body.data as Record<string, unknown>)
        : {};

    if (typeof challenge.twoFactorAuthToken === "string" && challenge.twoFactorAuthToken) {
      const sentTo = typeof challenge.sendTo === "string" ? challenge.sendTo : undefined;
      this.store.save({
        pendingTwoFactorToken: challenge.twoFactorAuthToken,
        pendingTwoFactorSentTo: sentTo,
      });
      return {
        ok: false,
        twoFactorRequired: true,
        sentTo,
        message:
          typeof firstError.detail === "string"
            ? firstError.detail
            : typeof body.message === "string"
              ? body.message
              : undefined,
      };
    }

    const detail = redactIpasenSecrets(
      String(firstError.detail || body.message || `HTTP ${res.status}`),
      this.getSecretsForRedaction(),
    );
    const status = typeof firstError.status === "number" ? firstError.status : res.status;
    throw new IpasenAuthError(status, `Login rejected (${status}): ${detail}`);
  }

  private async fetchAuthorized(url: string, retry = true): Promise<Response> {
    let token = this.store.load()?.accessToken;
    if (!token) {
      const result = await this.login();
      if (!result.ok) {
        throw new IpasenTwoFactorRequiredError(result.sentTo, result.message);
      }
      token = this.store.load()?.accessToken;
      if (!token) {
        throw new IpasenAuthError(401, "Login did not yield an access token");
      }
    }

    const baseOrigin = new URL(this.baseUrl).origin;
    let currentUrl = new URL(url, this.baseUrl);
    if (currentUrl.origin !== baseOrigin) {
      throw new Error(`Refusing to send iPasen token to another host: ${currentUrl.host}`);
    }

    let res: Response | undefined;
    for (let hop = 0; hop <= IPASEN_MAX_REDIRECTS; hop += 1) {
      res = await this.fetchImpl(currentUrl.toString(), {
        method: "GET",
        headers: {
          "Accept-Charset": "utf-8",
          "User-Agent": IPASEN_USER_AGENT,
          Authorization: `Bearer ${token}`,
        },
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      // Defense in depth: reject if a custom fetchImpl followed a cross-origin redirect anyway.
      if (res.url) {
        const finalUrl = new URL(res.url, currentUrl);
        if (finalUrl.origin !== baseOrigin) {
          await res.body?.cancel().catch(() => {});
          throw new Error(`Refusing redirect to another host: ${finalUrl.host}`);
        }
      }

      if (!REDIRECT_STATUSES.has(res.status)) {
        break;
      }

      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!location) {
        throw new Error(`Redirect response (${res.status}) missing Location header`);
      }

      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.origin !== baseOrigin) {
        throw new Error(`Refusing redirect to another host: ${nextUrl.host}`);
      }
      if (hop === IPASEN_MAX_REDIRECTS) {
        throw new Error(`Too many redirects (max ${IPASEN_MAX_REDIRECTS})`);
      }

      const hopRenewed = res.headers.get("token-renew");
      if (hopRenewed) {
        token = hopRenewed;
        this.store.save({ accessToken: hopRenewed });
      }
      currentUrl = nextUrl;
    }

    if (!res) {
      throw new Error("No HTTP response received");
    }

    if (res.status === 401 && retry) {
      await res.body?.cancel().catch(() => {});
      this.store.save({ accessToken: undefined });
      return this.fetchAuthorized(url, false);
    }

    const renewed = res.headers.get("token-renew");
    if (renewed && res.status !== 401) {
      this.store.save({ accessToken: renewed });
    }

    return res;
  }

  async get<T = unknown>(
    endpoint: string,
    params?: Record<string, string | number | boolean | undefined | null>,
    retry = true,
  ): Promise<T> {
    const url = new URL(endpoint.replace(/^\/+/, ""), this.baseUrl);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === null || value === "") continue;
        url.searchParams.set(key, String(value));
      }
    }

    const res = await this.fetchAuthorized(url.toString(), retry);

    const text = await res.text();
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      if (!res.ok) {
        const message = redactIpasenSecrets(
          `${endpoint}: HTTP ${res.status}`,
          this.getSecretsForRedaction(),
        );
        if (res.status === 401) {
          this.store.save({ accessToken: undefined });
          throw new IpasenAuthError(401, message);
        }
        throw new Error(message);
      }
      return text as unknown as T;
    }

    if (!res.ok || body.success === false) {
      const errors = Array.isArray(body.errors) ? (body.errors as Record<string, unknown>[]) : [];
      const firstError = errors[0] ?? {};
      const detail = redactIpasenSecrets(
        String(firstError.detail || body.message || res.status),
        this.getSecretsForRedaction(),
      );
      if (res.status === 401) {
        this.store.save({ accessToken: undefined });
        throw new IpasenAuthError(401, `${endpoint}: ${detail}`);
      }
      throw new Error(`${endpoint}: ${detail}`);
    }

    const payload = "data" in body ? body.data : body;
    return cleanIpasenPayload(payload) as T;
  }

  async downloadAttachment(
    attachmentUrl: string,
    options: { maxBytes?: number } = {},
  ): Promise<IpasenDownloadedAttachment> {
    const url = new URL(attachmentUrl, this.baseUrl);
    // The bearer token only ever goes to the iPasen API origin.
    if (url.origin !== new URL(this.baseUrl).origin) {
      throw new Error(`Attachment URL is not on the iPasen host: ${url.host}`);
    }

    const res = await this.fetchAuthorized(url.toString(), true);
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      const message = redactIpasenSecrets(
        `attachment download: HTTP ${res.status}`,
        this.getSecretsForRedaction(),
      );
      if (res.status === 401) {
        this.store.save({ accessToken: undefined });
        throw new IpasenAuthError(401, message);
      }
      throw new Error(message);
    }

    const maxBytes = options.maxBytes;
    const rawLength = res.headers.get("content-length");
    if (maxBytes !== undefined && rawLength !== null) {
      const contentLength = Number(rawLength);
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await res.body?.cancel().catch(() => {});
        throw new IpasenAttachmentTooLargeError(contentLength, maxBytes);
      }
    }

    const data = await readResponseBytes(res, maxBytes);
    const mimeType = (res.headers.get("content-type") || "").split(";")[0]?.trim().toLowerCase() || "";
    const fileName = parseContentDispositionFileName(res.headers.get("content-disposition"));

    return {
      data,
      mimeType,
      ...(fileName ? { fileName } : {}),
    };
  }

  async getInfoSession(): Promise<{ sons: Array<Record<string, unknown>> }> {
    const data = await this.get<Record<string, unknown>>("generales/info-session");
    const sons = Array.isArray(data?.sons) ? (data.sons as Array<Record<string, unknown>>) : [];
    return { sons };
  }

  async getHome(): Promise<IpasenHomeData> {
    const rawList = await this.get<unknown>("generales/home");
    const first =
      Array.isArray(rawList) && rawList[0] && typeof rawList[0] === "object"
        ? (rawList[0] as Record<string, unknown>)
        : rawList && typeof rawList === "object"
          ? (rawList as Record<string, unknown>)
          : {};

    const processesRaw = Array.isArray(first.processes)
      ? (first.processes as Array<Record<string, unknown>>)
      : [];
    const processes: IpasenHomeNotice[] = processesRaw
      .filter((p) => p.id !== undefined && p.id !== null)
      .map((p) => ({
        id: String(p.id),
        title: String(p.title || ""),
        message: typeof p.message === "string" ? p.message : undefined,
        text: stripHtmlToText(typeof p.detail === "string" ? p.detail : "").slice(0, 1500),
        date:
          typeof p.date === "string"
            ? p.date
            : typeof p.initDate === "string"
              ? p.initDate
              : undefined,
        endDate: typeof p.endDate === "string" ? p.endDate : undefined,
      }));

    const notifications = Array.isArray(first.notifications)
      ? (first.notifications as Array<Record<string, unknown>>)
      : [];
    const firmas = notifications.find((n) => n.type === "FIRMAS");
    const pendingSignaturesCount = Number(firmas?.count || 0);

    const sessionList = Array.isArray(first.session)
      ? (first.session as Array<Record<string, unknown>>)
      : [];
    const homeSonsRaw =
      sessionList[0] && Array.isArray(sessionList[0].sons)
        ? (sessionList[0].sons as Array<Record<string, unknown>>)
        : [];
    const sons = homeSonsRaw.map((s) => ({
      simpleName: typeof s.simpleName === "string" ? s.simpleName : undefined,
      fullname: typeof s.fullname === "string" ? s.fullname : undefined,
      enrollments: Array.isArray(s.enrollment)
        ? (s.enrollment as Array<Record<string, unknown>>)
        : [],
    }));

    return { raw: first, processes, pendingSignaturesCount, sons };
  }

  async getChildrenWithCentres(): Promise<IpasenChild[]> {
    const { sons: sessionSons } = await this.getInfoSession();
    let home: IpasenHomeData | undefined;
    try {
      home = await this.getHome();
    } catch {
      // info-session alone is enough if home fails transiently.
    }

    const sessionByEnrollment = new Map<string, Record<string, unknown>>();
    for (const son of sessionSons) {
      const enrollment = normalizeEnrollment(son.enrollment);
      if (enrollment && !sessionByEnrollment.has(enrollment)) {
        sessionByEnrollment.set(enrollment, son);
      }
    }

    const childrenByKey = new Map<string, IpasenChild>();
    const childKeyBySimpleName = new Map<string, string>();
    const childKeyByEnrollment = new Map<string, string>();
    const seenEnrollmentByChild = new Map<string, Set<string>>();

    const upsertChildCentre = (
      childInfo: { fullname?: string; simpleName?: string; age?: number },
      centre: IpasenCentre,
      forcedKey?: string,
    ): string | undefined => {
      if (!centre.enrollment) return undefined;
      const simple = (childInfo.simpleName || "").trim();
      const full = (childInfo.fullname || simple || centre.enrollment).trim();
      const existingByEnrollment = childKeyByEnrollment.get(centre.enrollment);
      const existingBySimple = simple ? childKeyBySimpleName.get(foldText(simple)) : undefined;
      const key =
        forcedKey ||
        existingByEnrollment ||
        (childInfo.fullname ? foldText(childInfo.fullname) : undefined) ||
        existingBySimple ||
        foldText(full);

      let child = childrenByKey.get(key);
      if (!child) {
        child = {
          key,
          fullname: full,
          simpleName: simple || full.split(/\s+/)[0] || centre.enrollment,
          age: childInfo.age,
          centres: [],
        };
        childrenByKey.set(key, child);
        if (simple) childKeyBySimpleName.set(foldText(simple), key);
        seenEnrollmentByChild.set(key, new Set());
      } else if (child.age === undefined && childInfo.age !== undefined) {
        child.age = childInfo.age;
      }

      childKeyByEnrollment.set(centre.enrollment, key);

      const seen = seenEnrollmentByChild.get(key)!;
      if (seen.has(centre.enrollment)) {
        // Enrich missing fields if the other endpoint omitted them.
        const existing = child.centres.find((c) => c.enrollment === centre.enrollment);
        if (existing) {
          if (!existing.schoolName && centre.schoolName) existing.schoolName = centre.schoolName;
          if (!existing.centerCode && centre.centerCode) existing.centerCode = centre.centerCode;
          if (!existing.course && centre.course) existing.course = centre.course;
          if (!existing.unit && centre.unit) existing.unit = centre.unit;
          if (!existing.tutor && centre.tutor) existing.tutor = centre.tutor;
        }
        return key;
      }

      seen.add(centre.enrollment);
      child.centres.push(centre);
      return key;
    };

    // home groups all centres under one entry per child; process it first so enrollments merge even if names differ.
    if (home) {
      for (const son of home.sons) {
        const matchingSessions = son.enrollments
          .map((e) => normalizeEnrollment(e.enrollment))
          .filter((id): id is string => Boolean(id))
          .map((id) => sessionByEnrollment.get(id))
          .filter((s): s is Record<string, unknown> => Boolean(s));
        const firstSession = matchingSessions[0];
        const fullname =
          son.fullname ||
          (typeof firstSession?.fullname === "string" ? firstSession.fullname : undefined);
        const simpleName =
          son.simpleName ||
          (typeof firstSession?.simpleName === "string" ? firstSession.simpleName : undefined);
        const age = matchingSessions.find((s) => typeof s.age === "number")?.age as
          | number
          | undefined;

        let groupKey: string | undefined;
        for (const e of son.enrollments) {
          const enrollment = normalizeEnrollment(e.enrollment);
          if (!enrollment) continue;
          const session = sessionByEnrollment.get(enrollment);
          groupKey = upsertChildCentre(
            { fullname, simpleName, age },
            {
              enrollment,
              centerCode: String(e.center || e.centerCode || session?.centerCode || ""),
              schoolName: String(e.denomination || e.description || session?.description || ""),
              course: String(e.course || session?.course || ""),
              unit: String(e.unit || e.unity || session?.unity || ""),
              tutor: String(e.tutor || session?.tutor || ""),
            },
            groupKey,
          );
        }
      }
    }

    for (const son of sessionSons) {
      const enrollment = normalizeEnrollment(son.enrollment);
      if (!enrollment) continue;
      upsertChildCentre(
        {
          fullname: typeof son.fullname === "string" ? son.fullname : undefined,
          simpleName: typeof son.simpleName === "string" ? son.simpleName : undefined,
          age: typeof son.age === "number" ? son.age : undefined,
        },
        {
          enrollment,
          centerCode: String(son.centerCode || ""),
          schoolName: String(son.description || ""),
          course: String(son.course || ""),
          unit: String(son.unity || ""),
          tutor: String(son.tutor || ""),
        },
      );
    }

    return [...childrenByKey.values()];
  }

  async getMessagesPage(
    page = 1,
    enrollments?: string[],
  ): Promise<Array<Record<string, unknown>>> {
    const raw = await this.get<unknown>("mensajeria/get-comunicaciones", {
      page,
      enrollments: enrollments && enrollments.length > 0 ? enrollments.join(",") : undefined,
    });
    return Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
  }

  async getMessages(options: {
    page?: number;
    enrollments?: string[];
    enrollmentNames?: Map<string, string>;
    unreadOnly?: boolean;
  } = {}): Promise<IpasenMergedMessage[]> {
    const batch = await this.getMessagesPage(options.page ?? 1, options.enrollments);
    return mergeMessageCopies(batch, options.enrollmentNames, options.unreadOnly);
  }

  async readMessage(
    messageId: number,
    enrollmentNames?: Map<string, string>,
  ): Promise<IpasenFullMessage> {
    const found: Array<Record<string, unknown>> = [];
    for (let page = 1; page <= 60; page += 1) {
      const res = await this.get<Record<string, unknown>>("mensajeria/get-conversaciones", {
        id: messageId,
        page,
      });
      const batch = Array.isArray(res?.messages)
        ? (res.messages as Array<Record<string, unknown>>)
        : [];
      for (const msg of batch) {
        if (Number(msg.id) === messageId) found.push(msg);
      }
      // `pages` in the real response echoes the requested page, not a total: page until empty.
      if (batch.length === 0 || (found.length > 0 && batch.every((m) => Number(m.id) !== messageId))) {
        break;
      }
    }

    if (found.length === 0) {
      throw new Error(`Message ${messageId} not found in its conversation`);
    }

    const first = found[0]!;
    const enrollments: string[] = [];
    const students: string[] = [];
    const attachments: { name: string; url?: string }[] = [];
    const seenAttachments = new Set<string>();

    for (const copy of found) {
      const enrollment = normalizeEnrollment(copy.enrollment);
      if (enrollment && !enrollments.includes(enrollment)) {
        enrollments.push(enrollment);
      }
      const student = enrollment ? enrollmentNames?.get(enrollment) : undefined;
      if (student && !students.includes(student)) {
        students.push(student);
      }
      const rawAttachments = Array.isArray(copy.attachments)
        ? (copy.attachments as Array<Record<string, unknown>>)
        : [];
      for (const a of rawAttachments) {
        const name = String(a.attachmentName || a.name || "").trim();
        if (!name) continue;
        const url = typeof a.url === "string" ? a.url : undefined;
        const key = `${name}\0${url ?? ""}`;
        if (seenAttachments.has(key)) continue;
        seenAttachments.add(key);
        attachments.push({ name, url });
      }
    }

    return {
      id: messageId,
      date: String(first.date || ""),
      from: String(first.sender || ""),
      subject: String(first.subject || ""),
      text: stripHtmlToText(typeof first.body_message === "string" ? first.body_message : ""),
      enrollments,
      students,
      attachments,
    };
  }

  async getActivityGrades(enrollment: string): Promise<IpasenActivityGrade[]> {
    const raw = await this.get<unknown>("seguimiento/get-actividades-evaluables-criterios", {
      enrollment,
    });
    const periods = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
    const rows: IpasenActivityGrade[] = [];

    for (const period of periods) {
      const periodName = String(period.description || "");
      const subjects = Array.isArray(period.subjects)
        ? (period.subjects as Array<Record<string, unknown>>)
        : [];
      for (const subject of subjects) {
        const subjectName = String(subject.name || "").trim();
        const activities = Array.isArray(subject.activities)
          ? (subject.activities as Array<Record<string, unknown>>)
          : [];
        for (const activity of activities) {
          const diaryScores = Array.isArray(activity.diary_score)
            ? (activity.diary_score as Array<Record<string, unknown>>)
            : [];
          const directNotes = Array.isArray(activity.note_array)
            ? (activity.note_array as Array<Record<string, unknown>>)
            : [];

          const scores: IpasenCriteriaGrade[] = [];
          for (const diary of diaryScores) {
            const noteArray = Array.isArray(diary.note_array)
              ? (diary.note_array as Array<Record<string, unknown>>)
              : [];
            for (const note of noteArray) {
              const grade = normalizeGradeValue(note.note);
              if (grade !== undefined) {
                scores.push({
                  grade,
                  criterion: typeof note.description === "string" ? note.description : undefined,
                });
              }
            }
          }
          for (const note of directNotes) {
            const grade = normalizeGradeValue(note.note);
            if (grade !== undefined) {
              scores.push({
                grade,
                criterion: typeof note.description === "string" ? note.description : undefined,
              });
            }
          }

          const activityGrade = normalizeGradeValue(activity.note);
          const diaryGrade = diaryScores
            .map((d) => normalizeGradeValue(d.note))
            .find((n) => n !== undefined);
          const comments = diaryScores
            .map((d) => d.comment)
            .filter((c): c is string => typeof c === "string" && Boolean(c.trim()));
          const delivered = diaryScores.find(
            (d) => typeof d.delivery_date === "string" && d.delivery_date,
          )?.delivery_date as string | undefined;

          rows.push({
            period: periodName,
            subject: subjectName,
            teacher: typeof activity.professor === "string" ? activity.professor : undefined,
            activity: String(activity.description_activity || ""),
            type:
              typeof activity.descriptionCatacteva === "string"
                ? activity.descriptionCatacteva
                : typeof activity.type_activity === "string"
                  ? activity.type_activity
                  : undefined,
            date: typeof activity.start_date === "string" ? activity.start_date : undefined,
            delivered,
            grade: activityGrade ?? diaryGrade,
            criteriaGrades: scores,
            comment: comments[0],
          });
        }
      }
    }

    return rows;
  }

  async getTermGrades(enrollment: string): Promise<IpasenTermGradePeriod[]> {
    const raw = await this.get<unknown>("seguimiento/get-notas-convocatorias", { enrollment });
    const rows = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
    return rows.map((row) => {
      const grades: IpasenTermSubjectGrade[] = [];
      const candidates = [row.grades, row.notas, row.subjects, row.items];
      for (const candidate of candidates) {
        if (!Array.isArray(candidate)) continue;
        for (const item of candidate as Array<Record<string, unknown>>) {
          const subject = String(
            item.subject || item.materia || item.name || item.description || "",
          ).trim();
          const gradeVal = item.grade ?? item.note ?? item.nota ?? item.calificacion;
          if (subject && gradeVal !== undefined && gradeVal !== null && String(gradeVal).trim()) {
            grades.push({ subject, grade: String(gradeVal).trim() });
          }
        }
      }
      return {
        term: String(row.course || row.description || row.convocatoria || ""),
        dateStart: typeof row.dateStart === "string" ? row.dateStart : undefined,
        dateFinish: typeof row.dateFinish === "string" ? row.dateFinish : undefined,
        grades,
      };
    });
  }

  async getSubjects(enrollment: string): Promise<IpasenSubject[]> {
    const raw = await this.get<unknown>("seguimiento/get-materias-matricula", { enrollment });
    const rows = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
    return rows.map((s) => ({
      subject: String(s.subject || ""),
      code:
        typeof s.codesubject === "string" || typeof s.codesubject === "number"
          ? s.codesubject
          : undefined,
      group: typeof s.subjectgroup === "string" ? s.subjectgroup : undefined,
      unit: typeof s.unit === "string" ? s.unit : undefined,
      state: typeof s.state === "string" ? s.state : undefined,
      approved: typeof s.approved === "boolean" ? s.approved : undefined,
    }));
  }

  async getTutor(enrollment: string): Promise<IpasenTutorInfo> {
    const t = await this.get<Record<string, unknown>>("horarios/tutoria", { enrollment });
    const activities = Array.isArray(t?.activitys)
      ? (t.activitys as Array<Record<string, unknown>>)
      : [];
    const team = Array.isArray(t?.teachingTeam)
      ? (t.teachingTeam as Array<Record<string, unknown>>)
      : [];
    const teachers: Record<string, string> = {};
    for (const entry of team) {
      const desc = String(entry.description || "").trim();
      if (desc && typeof entry.teachers === "string") {
        teachers[desc] = entry.teachers;
      }
    }
    return {
      tutor: typeof t?.tutorName === "string" ? t.tutorName : undefined,
      group: typeof t?.unity === "string" ? t.unity : undefined,
      familyHours: activities.map(
        (a) => `${a.day || ""} ${a.time_started || ""}-${a.time_end || ""}: ${a.activity || ""}`.trim(),
      ),
      teachers,
    };
  }

  async getAbsences(enrollment: string): Promise<IpasenAbsence[]> {
    const raw = await this.get<unknown>("faltas/get-faltas", { enrollment });
    const rows = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
    const flat: Array<Record<string, unknown>> = [];
    for (const row of rows) {
      if (Array.isArray(row.items)) {
        for (const item of row.items as Array<Record<string, unknown>>) {
          flat.push(item);
        }
      } else if (row.codeabsence !== undefined) {
        flat.push(row);
      }
    }
    return flat.map((item) => {
      const rawType = typeof item.type === "string" ? item.type.trim().toUpperCase() : "";
      let type: IpasenAbsenceType;
      let justified: boolean;
      let late: boolean;
      if (rawType === "J") {
        type = "J";
        justified = true;
        late = false;
      } else if (rawType === "I") {
        type = "I";
        justified = false;
        late = false;
      } else if (rawType === "R") {
        type = "R";
        justified = false;
        late = true;
      } else {
        justified = Boolean(item.codejustification || item.motive);
        type = justified ? "J" : "I";
        late = false;
      }
      return {
        code:
          item.codeabsence !== undefined && item.codeabsence !== null
            ? String(item.codeabsence)
            : "",
        date: String(item.dateabsence || ""),
        type,
        typeText: typeof item.typetext === "string" ? item.typetext : undefined,
        section: typeof item.section === "string" ? item.section : undefined,
        subject: typeof item.subject === "string" ? item.subject : undefined,
        canJustify: Boolean(item.canjustified),
        justified,
        late,
        motive: typeof item.motive === "string" ? item.motive : undefined,
      };
    });
  }

  async getAgenda(initDate: string, endDate: string): Promise<IpasenAgendaEvent[]> {
    const raw = await this.get<unknown>("generales/get-agenda", {
      initdate: initDate,
      enddate: endDate,
    });
    const rows = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
    return rows
      .filter((e) => typeof e.initdate === "string" && typeof e.title === "string")
      .map((e) => ({
        initDate: String(e.initdate),
        endDate: typeof e.endDate === "string" ? e.endDate : undefined,
        initHour: typeof e.initHour === "string" ? e.initHour : undefined,
        endHour: typeof e.endHour === "string" ? e.endHour : undefined,
        title: String(e.title),
        description: typeof e.description === "string" ? e.description : undefined,
        category: typeof e.category === "string" ? e.category : undefined,
        enrollment: normalizeEnrollment(e.enrollment),
      }))
      .sort((a, b) => spanishDateToIso(a.initDate).localeCompare(spanishDateToIso(b.initDate)));
  }

  async getAuthorizations(enrollment: string): Promise<IpasenAuthorization[]> {
    const raw = await this.get<unknown>("seguimiento/get-aut-act", { enrollment });
    const rows = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
    return rows.map((a) => ({
      id: String(a.aluatprotut || a.id || ""),
      activity: String(a.motive || ""),
      signed: Boolean(a.signature),
      signedOn: typeof a.signatureDate === "string" ? a.signatureDate : undefined,
      period: typeof a.signaturePeriod === "string" ? a.signaturePeriod : undefined,
      hasCost: Boolean(a.hasAmount),
    }));
  }

  async getPendingSignatures(): Promise<IpasenPendingSignature[]> {
    const raw = await this.get<unknown>("firma/ipasen/bandeja-firma", {
      typeState: "P",
      page: 1,
    });
    const sections = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
    const docs: IpasenPendingSignature[] = [];
    for (const section of sections) {
      const items = Array.isArray(section.documents)
        ? (section.documents as Array<Record<string, unknown>>)
        : [];
      for (const doc of items) {
        if (doc.id === undefined || doc.id === null) continue;
        docs.push({
          id: String(doc.id),
          document: String(doc.description || ""),
          sentBy: typeof doc.sendBy === "string" ? doc.sendBy : undefined,
          date: typeof doc.date === "string" ? doc.date : undefined,
        });
      }
    }
    return docs;
  }
}

export function mergeMessageCopies(
  batch: Array<Record<string, unknown>>,
  enrollmentNames?: Map<string, string>,
  unreadOnly = false,
): IpasenMergedMessage[] {
  const merged = new Map<number, IpasenMergedMessage>();

  for (const m of batch) {
    if (unreadOnly && m.isread) continue;
    const id = Number(m.id);
    if (!Number.isFinite(id)) continue;

    let item = merged.get(id);
    if (!item) {
      item = {
        id,
        date: String(m.date || ""),
        from: String(m.sender || ""),
        subject: String(m.subject || ""),
        unread: !m.isread,
        hasAttachments: Boolean(m.has_adj),
        text: stripHtmlToText(typeof m.body_message === "string" ? m.body_message : ""),
        enrollments: [],
        students: [],
      };
      merged.set(id, item);
    } else {
      item.unread = item.unread || !m.isread;
      item.hasAttachments = item.hasAttachments || Boolean(m.has_adj);
    }

    const enrollment = normalizeEnrollment(m.enrollment);
    if (enrollment && !item.enrollments.includes(enrollment)) {
      item.enrollments.push(enrollment);
    }
    const student = enrollment ? enrollmentNames?.get(enrollment) : undefined;
    if (student && !item.students.includes(student)) {
      item.students.push(student);
    }
  }

  return [...merged.values()];
}
