import { randomUUID } from "node:crypto";
import { canonicalJson } from "../canonical.js";
import { contentDigest, signRequest, type Signer } from "../signing.js";
import { signMessage, type SignMessage } from "../http-signatures.js";
import type { PaoClientCode } from "./client-diag.js";
import { PAO_ERRORS, PAO_OPERATIONS, type PaoOperations, type PaoOperationKey, type PaoUnsignedOperationKey, type Error as PaoErrorBody, type ErrorCode } from "./types.js";

export type RetryAdvice = PaoErrorBody["retry"];

type Field<T, F extends string> = [T] extends [never] ? { [P in F]?: never } : {} extends T ? { [P in F]?: T } : { [P in F]: T };

/** Аргументы вызова операции: параметры пути, запроса и тело — по спецификации. */
export type PaoCallArgs<K extends PaoOperationKey> =
  Field<PaoOperations[K]["path"], "path"> & Field<PaoOperations[K]["query"], "query"> & Field<PaoOperations[K]["body"], "body"> &
  { idempotencyKey?: string };

/** Отказ Платформы или транспорта после всех попыток. `status` 0 — ответа не было.
 *  `clientCode` — отказ самого клиента (К18, реестр `PAO_CLIENT_DIAG`); `code` — только коды ПАО. */
export class PaoCallError extends Error {
  readonly clientCode?: PaoClientCode;
  constructor(
    readonly status: number,
    readonly body: PaoErrorBody | undefined,
    readonly attempts: number,
    readonly idempotencyKey?: string,
    options?: { cause?: unknown; clientCode?: PaoClientCode },
  ) {
    super(options?.clientCode ?? (body ? `${body.code}: ${body.message}` : `PAO_HTTP_${status}`), options);
    if (options?.clientCode) this.clientCode = options.clientCode;
  }
  get code(): ErrorCode | undefined { return this.body?.code; }
  /** Что делать вызывающему (AGENT-PROTOCOL.md §6, РП16): по x-pao-errors, если код и HTTP-статус совпали с таблицей, иначе из тела.
   *  `new_key` — нужен новый ключ подписи агента, не ключ идемпотентности. */
  get retry(): RetryAdvice { return retryAdvice(this.status, this.body); }
}

export interface PaoClientOptions {
  baseUrl: string;
  agentCode: string;
  /** Нужен для подписанных операций; без него клиент допускает только `PaoUnsignedOperationKey` (К18 п. 4). */
  signer?: Signer;
  /** Всего попыток на вызов, включая первую. */
  maxAttempts?: number;
  /** Пауза перед попыткой n+1, если Платформа не прислала Retry-After. */
  backoffMs?: (attempt: number) => number;
  /** Потолок ожидания по Retry-After, секунд. Больше — отказ вызывающему. */
  maxRetryAfterSec?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  nonce?: () => string;
  idempotencyKey?: () => string;
  /** Точка расширения: проверка ответа (Platform-Signature — позже, SEC-1/PS-05). Исключение отклоняет ответ. */
  inspectResponse?: (r: { op: PaoOperationKey; status: number; headers: Headers; body: string }) => void;
  /**
   * Профиль подписи обращений (кирпич ПД5.1).
   *
   * `legacy` — **по умолчанию**: `x-timestamp`, `x-nonce`, метка `sig1` (РП16). Поведение v0.14.0 не меняется ни на
   * байт, и ни один существующий вызывающий не замечает этой опции.
   *
   * `rfc9421` — полный профиль: `nonce` и `created` уходят **параметрами подписи**, а не заголовками; компоненты
   * `@method`, `@target-uri`, `x-agent-code`, `content-digest`. Заголовков `x-timestamp` и `x-nonce` в обращении
   * нет вовсе — в этом и разница профилей, а не в одной метке.
   *
   * Почему точка замены, а не переключение по умолчанию: профиль выбирает **владелец обращения** — агент знает,
   * какой контур его принимает. Переход рельсов целиком — отдельное решение с датой снятия прежнего профиля.
   */
  signatureProfile?: "legacy" | "rfc9421";
}

/** Операции, которые клиент допускает по типам: собран без подписанта — только неподписанные (К18 п. 4).
 *  Переменная типа `PaoClientOptions` (подписант может быть) — все операции, как в v0.8.0. */
export type PaoAllowedOperationKey<O extends PaoClientOptions> =
  "signer" extends keyof O ? (Signer extends O["signer"] ? PaoOperationKey : PaoUnsignedOperationKey) : PaoUnsignedOperationKey;

/** Клиент ПАО: подпись каждого обращения, Idempotency-Key для изменяющих методов, повторы (РП16).
 *  Повтор с тем же Idempotency-Key, новыми nonce и подписью — при `retry: same_key` по x-pao-errors, сбое сети,
 *  429/503 с Retry-After без тела ПАО. Ожидание — не меньше Retry-After; Retry-After больше `maxRetryAfterSec`
 *  или исчерпаны попытки — отказ вызывающему. Остальные отказы — вызывающему как PaoCallError. */
export class PaoClient<O extends PaoClientOptions = PaoClientOptions> {
  private readonly o: Required<Omit<PaoClientOptions, "inspectResponse" | "signer">> & Pick<PaoClientOptions, "inspectResponse" | "signer">;

  constructor(opts: O) {
    this.o = {
      // Прежний профиль по умолчанию: поведение v0.14.0 не меняется (ПД5.1 п. 1).
      signatureProfile: "legacy",
      maxAttempts: 3,
      backoffMs: (n) => 200 * 2 ** (n - 1),
      maxRetryAfterSec: 30,
      fetch: globalThis.fetch,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now: () => new Date(),
      nonce: () => randomUUID(),
      idempotencyKey: () => randomUUID(),
      ...opts,
      baseUrl: trimTrailingSlashes(opts.baseUrl),
    };
  }

  async call<K extends PaoAllowedOperationKey<O>>(op: K, args: PaoCallArgs<K>): Promise<PaoOperations[K]["response"]> {
    const spec = PAO_OPERATIONS[op];
    const signer = this.o.signer;
    // Для JS и приведения типов: подписанная операция без подписанта — отказ до запроса в сеть (К18 п. 4).
    if (spec.signed && !signer) throw new PaoCallError(0, undefined, 0, undefined, { clientCode: "PAO_CLIENT_SIGNER_MISSING" });
    const a = args as { path?: Record<string, string>; query?: Record<string, string | undefined>; body?: unknown; idempotencyKey?: string };
    const path = spec.path.replace(/\{([^}]+)\}/g, (_, name: string) => {
      const v = a.path?.[name];
      if (v === undefined) throw new Error(`PAO_PATH_PARAM ${name}`);
      return encodeURIComponent(v);
    });
    const qs = new URLSearchParams();
    for (const q of spec.query) {
      const v = a.query?.[q.name];
      if (v !== undefined) qs.append(q.name, v);
      else if (q.required) throw new Error(`PAO_QUERY_PARAM ${q.name}`);
    }
    const query = qs.toString();
    // У GET тела нет: content-digest — от пустой строки, чтобы состав подписи был одинаков для всех методов.
    const body = spec.body !== undefined ? canonicalJson(a.body) : "";
    const key = spec.idempotent ? (a.idempotencyKey ?? this.o.idempotencyKey()) : undefined;

    for (let attempt = 1; ; attempt++) {
      // Без подписи (`GET /.well-known/pao-configuration`) заголовков агента нет: запрос не раскрывает, кто спрашивает (CO-1 агента).
      const rfc9421 = this.o.signatureProfile === "rfc9421";
      const nonce = this.o.nonce();
      // У полного профиля `nonce` и время — параметры подписи, а не заголовки: отдельных `x-nonce` и `x-timestamp`
      // в обращении нет (ПД5.1). `x-agent-code` остаётся — им Платформа находит запись агента до проверки подписи.
      const headers: Record<string, string> = spec.signed
        ? (rfc9421
            ? { "x-agent-code": this.o.agentCode }
            : {
                "x-agent-code": this.o.agentCode,
                "x-timestamp": this.o.now().toISOString().slice(0, 19) + "Z",
                "x-nonce": nonce,
              })
        : {};
      if (key) headers["idempotency-key"] = key;
      if (spec.body !== undefined) headers["content-type"] = "application/json";
      const signed = spec.signed && signer
        ? (rfc9421
            ? signFullProfile({ method: spec.method, path, query, headers, body }, signer, {
                baseUrl: this.o.baseUrl, nonce, created: Math.floor(this.o.now().getTime() / 1000),
              })
            : signRequest({ method: spec.method, path, query, headers, body }, signer).headers)
        : headers;
      const last = attempt >= this.o.maxAttempts;

      let res: Response;
      try {
        res = await this.o.fetch(this.o.baseUrl + path + (query ? `?${query}` : ""), {
          method: spec.method,
          headers: signed,
          body: spec.method === "GET" ? undefined : body,
          // Перенаправлениям не следуем (К18 п. 1): подпись, заголовки агента и тело не уходят на другой хост.
          redirect: "manual",
        });
      } catch (cause) {
        if (last) throw new PaoCallError(0, undefined, attempt, key, { cause });
        await this.o.sleep(this.o.backoffMs(attempt));
        continue;
      }

      // 3xx; `opaqueredirect` — так `manual` выглядит в браузере; `redirected` — `fetch` потребителя уже прошёл по перенаправлению.
      if (res.redirected || res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
        await res.body?.cancel().catch(() => {});
        throw new PaoCallError(res.status, undefined, attempt, key, { clientCode: "PAO_CLIENT_REDIRECT" });
      }

      const text = await res.text();
      if (res.ok) {
        this.o.inspectResponse?.({ op, status: res.status, headers: res.headers, body: text });
        return (text ? JSON.parse(text) : undefined) as PaoOperations[K]["response"];
      }

      const err = parseError(text);
      const retryAfter = res.status === 429 || res.status === 503 ? parseRetryAfter(res.headers.get("retry-after"), this.o.now()) : undefined;
      // Без тела ПАО (прокси, балансировщик) 429/503 с Retry-After — временный отказ, повтор безопасен благодаря ключу.
      const sameKey = err ? retryAdvice(res.status, err) === "same_key" : retryAfter !== undefined;
      const tooLong = retryAfter !== undefined && retryAfter > this.o.maxRetryAfterSec;
      if (last || !sameKey || tooLong) throw new PaoCallError(res.status, err, attempt, key);
      await this.o.sleep(retryAfter !== undefined ? retryAfter * 1000 : this.o.backoffMs(attempt));
    }
  }
}

/** `retry` по x-pao-errors (РП16), если пара «код, HTTP-статус» есть в таблице. Иначе — как прислала Платформа:
 *  код новее этой версии ПАО или отказ вне таблицы (например, 500 с кодом UPSTREAM_UNAVAILABLE). */
/**
 * Подпись обращения полным профилем RFC 9421 (ПД5.1). Отдельной функцией, а не веткой внутри вызова: состав
 * компонентов — часть профиля, и он должен читаться одним куском, рядом с объяснением.
 *
 * `content-digest` ставится и у обращения без тела (digest пустой строки, РП16): состав подписи одинаков у всех
 * методов, и принимающая сторона не угадывает, какой набор пришёл.
 */
function signFullProfile(
  req: { method: string; path: string; query: string; headers: Record<string, string>; body: string },
  signer: Signer,
  o: { baseUrl: string; nonce: string; created: number },
): Record<string, string> {
  const url = new URL(o.baseUrl);
  const headers: Record<string, string> = { ...req.headers, "content-digest": contentDigest(req.body) };
  const msg: SignMessage = {
    method: req.method,
    scheme: url.protocol === "http:" ? "http" : "https",
    authority: url.host,
    path: req.path,
    ...(req.query !== "" ? { query: req.query } : {}),
    headers,
  };
  const sig = signMessage(msg, signer, {
    components: [{ name: "@method" }, { name: "@target-uri" }, { name: "x-agent-code" }, { name: "content-digest" }],
    created: o.created,
    nonce: o.nonce,
    body: req.body,
  });
  return { ...headers, ...sig };
}

function retryAdvice(status: number, body: PaoErrorBody | undefined): RetryAdvice {
  if (!body) return "never";
  const row = Object.hasOwn(PAO_ERRORS, body.code) ? PAO_ERRORS[body.code] : undefined;
  return row && row.http === status ? row.retry : body.retry;
}

function parseError(text: string): PaoErrorBody | undefined {
  try {
    const v = JSON.parse(text) as Partial<PaoErrorBody>;
    return typeof v?.code === "string" && typeof v.retry === "string" ? (v as PaoErrorBody) : undefined;
  } catch {
    return undefined;
  }
}

/** Retry-After: секунды или HTTP-дата. */
function parseRetryAfter(v: string | null, now: Date): number | undefined {
  if (v === null) return undefined;
  const s = v.trim();
  if (s === "") return undefined;
  if (isDigits(s)) return Number(s);
  const t = Date.parse(s);
  return Number.isFinite(t) ? Math.max(0, Math.ceil((t - now.getTime()) / 1000)) : undefined;
}

const isDigits = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) < 48 || s.charCodeAt(i) > 57) return false;
  return true;
};

/** Без регулярного выражения: `/\/+$/` на длинной строке из «/» перебирает за квадратичное время (CodeQL js/polynomial-redos). */
function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return s.slice(0, end);
}
