import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { IdempotencyConflict, IdempotencyStore } from "../idempotency.js";
import { verifyRequestCompat, DEFAULT_ACCEPT_LEGACY_UNTIL } from "../http-signatures-compat.js";
import { ed25519SpkiPoint } from "../ed25519.js";
import { PAO_ERRORS, PAO_OPERATIONS, type Configuration, type AgentKey, type ErrorCode, type Error as PaoErrorBody, type PaoOperationKey, type PaoOperations } from "./types.js";
import { validatePao } from "./validate.js";
import { routePattern } from "./route.js";

/** Ключ агента в заглушке. `status` по умолчанию ACTIVE; ключ с наступившим `validTo` — EXPIRED на момент проверки (РП23 п. 4). */
export interface PaoStubKey {
  kid: string;
  alg: string;
  publicKey: string;
  status?: "ACTIVE" | "REVOKED" | "EXPIRED";
  /** ISO 8601 */
  validFrom?: string;
  /** ISO 8601 */
  validTo?: string;
}

/** Агент в заглушке; поля `operator`, `class`, `level`, `rateLimitPerMin` уходят в `GET /pao/v1/agent` как есть.
 *  Статус и ключи читаются на каждом обращении: тест может менять их между вызовами. `POST /pao/v1/agent/keys`
 *  без своего обработчика дописывает ключ в `keys` этого объекта и сокращает `validTo` прежних. */
export interface PaoStubAgent {
  agentCode: string;
  status?: "ACTIVE" | "SUSPENDED" | "EXCLUDED";
  operator?: string;
  class?: "BUYER" | "SELLER" | "SURFACE" | "SERVICE";
  level?: number;
  rateLimitPerMin?: number;
  keys: PaoStubKey[];
}

/** Методы, доступные агенту в статусе SUSPENDED и EXCLUDED: по ним он узнаёт свой статус (РП23 п. 6.3). */
const STATUS_EXEMPT: ReadonlySet<PaoOperationKey> = new Set(["GET /pao/v1/agent"]);
/** Строгое декодирование тела (К22 п. 4): недопустимые байты — исключение, BOM остаётся в строке (как у Платформы). */
const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Отказ, который заглушка вернёт вместо ответа. Статус и `retry` по умолчанию — из x-pao-errors спецификации (`PAO_ERRORS`).
 *  `retryAfterSec` — заголовок Retry-After; у 429 и 503 по умолчанию `PaoStubOptions.retryAfterSec` (РП16). */
export interface PaoStubError { code: ErrorCode; message?: string; status?: number; retry?: PaoErrorBody["retry"]; retryAfterSec?: number }

export type PaoStubReply<K extends PaoOperationKey> = { status?: number; body: PaoOperations[K]["response"] } | { error: PaoStubError };

export type PaoStubHandler<K extends PaoOperationKey> = (req: {
  agentCode: string;
  path: Record<string, string>;
  query: Record<string, string>;
  body: PaoOperations[K]["body"];
}) => PaoStubReply<K>;

export interface PaoStubOptions {
  agents: PaoStubAgent[];
  handlers?: { [K in PaoOperationKey]?: PaoStubHandler<K> };
  configuration?: Configuration;
  skewSec?: number;
  /** Срок нового ключа при `POST /pao/v1/agent/keys`, дней (`key_ttl_days`, РП23 п. 4). По умолчанию 90. */
  keyTtlDays?: number;
  /** Перекрытие: прежним действующим ключам `valid_to` сокращается до now + столько дней (`key_overlap_days`). По умолчанию 7. */
  keyOverlapDays?: number;
  /** Retry-After у отказов 429 и 503, если в отказе не задан свой; секунд. По умолчанию 1. */
  retryAfterSec?: number;
  /**
   * До какой даты (ISO 8601) заглушка принимает **прежний** профиль подписи (кирпич ПД5.1). По умолчанию —
   * `DEFAULT_ACCEPT_LEGACY_UNTIL`: заглушка нужна для испытаний, и в них прежний профиль обязан работать, пока
   * срок не назван явно. Негодная дата — отказ прежнему профилю, а не бессрочный приём (fail-closed).
   */
  acceptLegacyUntilIso?: string;
  now?: () => number;
  /** Локальный лог исключений обработчиков; по умолчанию console.error. В ответ клиенту подробности не попадают. */
  log?: (message: string, error: unknown) => void;
}

/** Журнал обращений: `code` — код отказа ПАО (у успешного ответа нет), `kid` — keyid из Signature-Input, если он есть. */
export interface PaoStubCall {
  op: PaoOperationKey | undefined;
  method: string;
  path: string;
  status: number;
  code?: ErrorCode;
  kid?: string;
  /** Код агента обращения — только после успешной проверки подписи (К24, #44): `x-agent-code`, по которому найден ключ.
   *  Нет у неподписанных операций, неизвестного агента, отказа подписи и обращения вне спецификации. */
  agentCode?: string;
  nonce?: string;
  idempotencyKey?: string;
  replayed: boolean;
}

/** Сервер-заглушка ПАО для контрактных тестов: проверяет подпись, окно времени, nonce, Idempotency-Key
 *  и тела по схемам спецификации; ответы — от обработчиков теста. Нарушения схем копятся в `violations`.
 *  Порядок проверки — РП23 п. 6: агент → подпись → статус агента. */
export class PaoStub {
  readonly calls: PaoStubCall[] = [];
  readonly violations: string[] = [];
  private server?: Server;
  private nonces = new Set<string>();
  private idem: IdempotencyStore<{ status: number; body: unknown }>;
  private failures = new Map<PaoOperationKey, PaoStubError[]>();
  private routes = Object.entries(PAO_OPERATIONS).map(([op, s]) => ({
    op: op as PaoOperationKey,
    spec: s,
    re: routePattern(s.path),
  }));

  constructor(private readonly opts: PaoStubOptions) {
    this.idem = new IdempotencyStore(24 * 3600 * 1000, opts.now);
  }

  /** Следующие `times` вызовов операции получат этот отказ (после проверки подписи). */
  fail(op: PaoOperationKey, error: PaoStubError, times = 1): this {
    const q = this.failures.get(op) ?? [];
    for (let i = 0; i < times; i++) q.push(error);
    this.failures.set(op, q);
    return this;
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((e: unknown) => {
        // Подробности — только в локальный лог; в ответе код ПАО и краткое сообщение.
        (this.opts.log ?? console.error)("PaoStub: исключение в обработке запроса", e);
        this.violations.push(`${req.method} ${req.url}: исключение в заглушке`);
        if (res.headersSent) return void res.end();
        const body: PaoErrorBody = { code: "UPSTREAM_UNAVAILABLE", message: "внутренняя ошибка заглушки", retry: "never" };
        this.send(res, 500, body);
      });
    });
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    if (this.server) await new Promise<void>((r, j) => this.server!.close((e) => (e ? j(e) : r())));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks); // подпись — по байтам, декодирование — после неё (К22 п. 4)
    const url = new URL(req.url ?? "/", "http://stub");
    const method = (req.method ?? "GET").toUpperCase();
    const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : (v ?? "")]));
    const nonce = headers["x-nonce"];
    const idempotencyKey = headers["idempotency-key"] || undefined;
    const kid = /;keyid="([^"]+)"/.exec(headers["signature-input"] ?? "")?.[1];
    const call: PaoStubCall = { op: undefined, method, path: url.pathname, status: 0, kid, nonce, idempotencyKey, replayed: false };
    this.calls.push(call);

    const route = this.routes.find((r) => r.spec.method === method && r.re.test(url.pathname));
    if (!route) {
      this.violations.push(`${method} ${url.pathname}: нет в спецификации`);
      return this.send(res, (call.status = 404), undefined);
    }
    const { op, spec } = route;
    call.op = op;
    const pathParams = Object.fromEntries(
      Object.entries(route.re.exec(url.pathname)!.groups ?? {}).map(([k, v]) => [k, decodeURIComponent(v)]),
    );
    const query = Object.fromEntries(url.searchParams);
    const reply = (status: number, body: unknown, extra?: Record<string, string>) => this.send(res, (call.status = status), body, extra);
    const fail = (e: PaoStubError) => {
      const { http, retry } = PAO_ERRORS[e.code];
      const status = e.status ?? http;
      const body: PaoErrorBody = { code: e.code, message: e.message ?? e.code, retry: e.retry ?? retry };
      call.code = e.code;
      const after = e.retryAfterSec ?? (status === 429 || status === 503 ? (this.opts.retryAfterSec ?? 1) : undefined);
      return reply(status, body, after !== undefined ? { "retry-after": String(after) } : undefined);
    };

    let agentCode = "";
    if (spec.signed) {
      agentCode = headers["x-agent-code"] ?? "";
      const agent = this.opts.agents.find((a) => a.agentCode === agentCode);
      if (!agent) return fail({ code: "AGENT_UNKNOWN" });
      const now = this.now();
      // Оба профиля подписи (кирпич ПД5.1): признак выбирает ядро (`looksLegacy`), а не заглушка. Прежний профиль
      // принимается до даты снятия, после неё — `LEGACY_PROFILE_EXPIRED`; негодная дата тоже отказ (fail-closed).
      const lookupKey = (k: string): { alg: string; publicKey: string; status: "ACTIVE" | "REVOKED" | "EXPIRED" } | undefined => {
        const key = agent.keys.find((x) => x.kid === k);
        return key && { alg: key.alg, publicKey: key.publicKey, status: keyStatus(key, now) };
      };
      const skewSec = this.opts.skewSec ?? 300;
      const seen = (n: string): boolean => !n || this.nonces.has(`${agentCode} ${n}`);
      const v = verifyRequestCompat(
        {
          method,
          // Узел — из заголовка `Host` обращения, а не из `url.host`: `url` построен против выдуманной базы
          // `http://stub` (строка выше), и в основу подписи ушёл бы узел `stub`, которого клиент не подписывал.
          // Заглушка слушает обычный HTTP, поэтому схема `http`.
          scheme: "http", authority: headers["host"] ?? "",
          path: url.pathname, query: url.search.replace(/^\?/, ""), headers,
        },
        {
          // Состав полного профиля — тот же, которым подписывает клиент ядра и которого ждёт Платформа.
          requiredComponents: ["@method", "@target-uri", "x-agent-code", "content-digest"],
          skewSec, requireNonce: true, body: raw,
        },
        // `seenNonce` обязателен и здесь: у полного профиля неповтор проверяет **он**, а `legacySeenNonce` ниже
        // относится только к прежнему профилю. Без него заглушка записывала бы nonce и не сверяла его — повтор
        // проходил бы (поймано своим же тестом повтора).
        { lookupKey, nowSec: Math.floor(now / 1000), seenNonce: seen },
        {
          acceptLegacyUntilIso: this.opts.acceptLegacyUntilIso ?? DEFAULT_ACCEPT_LEGACY_UNTIL,
          legacySkewSec: skewSec,
          legacySeenNonce: seen,
        },
      );
      if (!v.ok) {
        // `LEGACY_PROFILE_EXPIRED` — свой код ядра, агенту ПАО его не отдать: в x-pao-errors такого кода нет.
        // Обращение снятым профилем для агента неотличимо от негодной подписи, и это сознательно: новый код ПАО —
        // изменение публичного контракта. Нарушение записывается, чтобы причина была видна в прогоне.
        if (v.code === "LEGACY_PROFILE_EXPIRED") this.violations.push(`${method} ${url.pathname}: ${v.reason}`);
        return fail({ code: v.code === "KEY_REVOKED" ? "AGENT_KEY_REVOKED" : "SIGNATURE_INVALID" });
      }
      call.agentCode = agentCode; // подпись агента проверена — и у приостановленного (К24)
      // Неповтор записывается значением ПОДТВЕРЖДЁННОЙ подписи (оно подписано), а не прочитанным из заголовка:
      // иначе при нескольких подписях расходуется чужой nonce, а настоящий остаётся (дыра повтора, РП23 п. 6.2).
      if (v.nonce !== undefined && v.nonce !== "") this.nonces.add(`${agentCode} ${v.nonce}`);
      if ((agent.status ?? "ACTIVE") !== "ACTIVE" && !STATUS_EXEMPT.has(op)) return fail({ code: "AGENT_SUSPENDED" });
    }

    // Строгое UTF-8 после подписи и статуса, как у Платформы (РП62 п. 9): не UTF-8 — REQUEST_INVALID; BOM не снимается.
    let text: string;
    try { text = UTF8_STRICT.decode(raw); } catch {
      this.violations.push(`${method} ${url.pathname}: тело не UTF-8`);
      return fail({ code: "REQUEST_INVALID" });
    }

    const scripted = this.failures.get(op)?.shift();
    if (scripted) return fail(scripted);

    let body: unknown;
    if (spec.body !== undefined) {
      try { body = JSON.parse(text); } catch { this.violations.push(`${op}: тело не JSON`); }
      if (body !== undefined) this.violations.push(...validatePao(spec.body, body, "$").map((m) => `${op} запрос ${m}`));
    }
    for (const q of spec.query) if (q.required && query[q.name] === undefined) this.violations.push(`${op}: нет параметра ${q.name}`);

    const run = (): { status: number; body: unknown } | { error: PaoStubError } => {
      const handler = this.opts.handlers?.[op] as PaoStubHandler<PaoOperationKey> | undefined;
      const r = handler ? handler({ agentCode, path: pathParams, query, body: body as never }) : this.defaultReply(op, agentCode, body);
      if ("error" in r) return r;
      if (spec.response !== undefined) this.violations.push(...validatePao(spec.response, r.body, "$").map((m) => `${op} ответ ${m}`));
      return { status: r.status ?? spec.success, body: r.body };
    };

    if (!spec.idempotent) {
      const r = run();
      return "error" in r ? fail(r.error) : reply(r.status, r.body);
    }
    if (!idempotencyKey) return fail({ code: "IDEMPOTENCY_REQUIRED" });
    let failed: PaoStubError | undefined;
    try {
      const { result, replayed } = this.idem.run(`${agentCode} ${idempotencyKey}`, { op, path: pathParams, body: body ?? null }, () => {
        const r = run();
        if ("error" in r) throw (failed = r.error);
        return r;
      });
      call.replayed = replayed;
      return reply(result.status, result.body);
    } catch (e) {
      if (e instanceof IdempotencyConflict) return fail({ code: "IDEMPOTENCY_CONFLICT" });
      if (failed) return fail(failed);
      throw e;
    }
  }

  private defaultReply(op: PaoOperationKey, agentCode: string, body: unknown): PaoStubReply<PaoOperationKey> {
    if (op === "GET /.well-known/pao-configuration") {
      return { body: this.opts.configuration ?? { versions: ["v1"], algorithms: ["ed25519"], platform_keys: [], endpoints: {} } };
    }
    if (op === "GET /pao/v1/agent") {
      const a = this.opts.agents.find((x) => x.agentCode === agentCode)!;
      const now = this.now();
      // Как у Платформы: в ответе только действующие ключи; срок — на момент обращения.
      const keys = a.keys.filter((k) => keyStatus(k, now) === "ACTIVE").map((k) => this.keyBody(k, now));
      return {
        body: {
          agent_code: a.agentCode,
          ...(a.operator !== undefined && { operator: a.operator }),
          ...(a.class !== undefined && { class: a.class }),
          ...(a.level !== undefined && { level: a.level }),
          status: a.status ?? "ACTIVE",
          keys,
          ...(a.rateLimitPerMin !== undefined && { rate_limit_per_min: a.rateLimitPerMin }),
        },
      };
    }
    if (op === "POST /pao/v1/agent/keys") return this.registerKey(agentCode, body);
    this.violations.push(`${op}: нет обработчика в заглушке`);
    return { error: { code: "UPSTREAM_UNAVAILABLE", message: "нет обработчика в заглушке", status: 500, retry: "never" } };
  }

  /** Регистрация ключа по РП23 п. 2–4, доп. 1, 6, 7 и РП31 п. 2. Статус агента уже проверен: сюда доходит только ACTIVE —
   *  как у Платформы (`src/pao/routes.ts`: смена ключа приостановленным — через оператора, PS-31), хотя РП23 доп. 2
   *  допускает регистрацию приостановленному (расхождение передано в agentic-ps-platform). */
  private registerKey(agentCode: string, body: unknown): PaoStubReply<"POST /pao/v1/agent/keys"> {
    const b = (typeof body === "object" && body !== null ? body : {}) as { alg?: unknown; public_key?: unknown };
    if (typeof b.alg !== "string" || typeof b.public_key !== "string") return { error: { code: "REQUEST_INVALID" } };
    const algorithms = this.opts.configuration?.algorithms ?? ["ed25519"];
    // Разбор есть только для ed25519; прочий alg из конфигурации — тоже KEY_INVALID (ГОСТ — после точки расширения, РП5).
    const x = b.alg === "ed25519" && algorithms.includes(b.alg) ? ed25519SpkiPoint(b.public_key) : null;
    // Причина агенту не раскрывается: один код на alg, разбор, слабый ключ и повтор (РП31 п. 2).
    if (!x) return { error: { code: "KEY_INVALID" } };
    const kid = jwkThumbprint(x);
    const now = this.now();
    const same = (k: PaoStubKey) => k.kid === kid || k.publicKey === b.public_key;
    const me = this.opts.agents.find((a) => a.agentCode === agentCode)!;
    const own = me.keys.find(same);
    // Свой действующий ключ повторно — тот же Key, 201, без новой записи и без повторного сокращения сроков (РП23 доп. 7).
    if (own) return keyStatus(own, now) === "ACTIVE" ? { status: 201, body: this.keyBody(own, now) } : { error: { code: "KEY_INVALID" } };
    if (this.opts.agents.some((a) => a.keys.some(same))) return { error: { code: "KEY_INVALID" } };
    const day = 24 * 3600 * 1000;
    const overlapEnd = now + (this.opts.keyOverlapDays ?? 7) * day;
    for (const k of me.keys) {
      if (keyStatus(k, now) === "ACTIVE" && (k.validTo === undefined || Date.parse(k.validTo) > overlapEnd)) k.validTo = new Date(overlapEnd).toISOString();
    }
    const key: PaoStubKey = {
      kid, alg: b.alg, publicKey: b.public_key, status: "ACTIVE",
      validFrom: new Date(now).toISOString(), validTo: new Date(now + (this.opts.keyTtlDays ?? 90) * day).toISOString(),
    };
    me.keys.push(key);
    return { status: 201, body: this.keyBody(key, now) };
  }

  /** Ключ в ответе — только ACTIVE (отбор у вызывающего). Срок у ключа агента по контракту есть всегда (К37): тест его не
   *  задал — срок нового ключа от этого обращения. */
  private keyBody(k: PaoStubKey, now: number): AgentKey {
    return {
      kid: k.kid, alg: k.alg, public_key: k.publicKey, status: "ACTIVE",
      ...(k.validFrom !== undefined && { valid_from: k.validFrom }),
      valid_to: k.validTo ?? new Date(now + (this.opts.keyTtlDays ?? 90) * 24 * 3600 * 1000).toISOString(),
    };
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private send(res: ServerResponse, status: number, body: unknown, extra?: Record<string, string>): void {
    const text = body === undefined ? "" : JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", ...extra });
    res.end(text);
  }
}

function keyStatus(k: PaoStubKey, now: number): "ACTIVE" | "REVOKED" | "EXPIRED" {
  const s = k.status ?? "ACTIVE";
  if (s !== "ACTIVE") return s;
  return k.validTo !== undefined && Date.parse(k.validTo) <= now ? "EXPIRED" : "ACTIVE";
}

/** Отпечаток JWK по RFC 7638 для Ed25519 (RFC 8037): SHA-256 от {"crv","kty","x"}, base64url без дополнения (РП23 п. 3). */
function jwkThumbprint(x: Buffer): string {
  const jwk = `{"crv":"Ed25519","kty":"OKP","x":"${x.toString("base64url")}"}`;
  return createHash("sha256").update(jwk).digest("base64url");
}
