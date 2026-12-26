/** Подпись сообщений HTTP по RFC 9421 — полный профиль.
 *
 *  Отличия от прежнего `signing.ts` («упрощённый профиль»), ради которых кирпич и делается:
 *  1. в основу подписи входит строка `"@signature-params"` (§ 2.5) — без неё состав полей и параметры не подписаны;
 *  2. время, срок и неповтор — **параметры** подписи `created`, `expires`, `nonce`, а не заголовки `x-timestamp` / `x-nonce`;
 *  3. `Signature-Input` и `Signature` разбираются как структурированные поля (RFC 9651): **любая метка**, любой порядок
 *     параметров, несколько подписей в сообщении — а не одна регулярка под `sig1` со строгим порядком;
 *  4. компоненты запроса и ответа: `@method`, `@target-uri`, `@authority`, `@scheme`, `@path`, `@query`,
 *     `@query-param`, `@status`, и параметр `;req` — обращение к полю связанного **запроса** из подписи ответа (§ 2.4).
 *
 *  Состав обязательных компонентов и допустимые алгоритмы — **параметры проверки, а не константы** (условие чата):
 *  профиль НСПК «ДАР» до получения документации не придумываем, задаём его снаружи.
 *  Подпись и проверка — только `node:crypto` через интерфейсы `Signer` / `Verifier` прежнего модуля. */

import { createHash } from "node:crypto";
import {
  parseDictionary, serializeBare, serializeParams, isInnerList, SfParseError, SfToken,
  type SfBare, type SfParams,
} from "./sf.js";
import { contentDigest, type Signer, type Verifier } from "./signing.js";
import {
  checkSuites, digestOfSuite, digestStep, MAX_SUITE_SIGNATURES, refuseSuites, runAsync, runSync, suiteDigest, SuiteError, verifyStep,
  type AsyncSigner, type AsyncVerifier, type SignatureSuite, type Steps,
} from "./suite.js";

export { contentDigest };

/** Сообщение HTTP для подписи. Запрос: `method` + `path`; ответ: `status` + `related` (подписанный запрос) для `;req`. */
export interface SignMessage {
  method?: string;
  scheme?: string;
  authority?: string;
  targetUri?: string;
  path?: string;
  query?: string;
  status?: number;
  headers: Record<string, string>;
  /** Запрос, к которому относится этот ответ: источник значений для компонентов с параметром `;req`. */
  related?: SignMessage;
}

/** Идентификатор компонента: имя и его параметры (`;req`, `;name="q"`, `;key="k"`). */
export interface ComponentId { name: string; params?: SfParams }

/** Параметры подписи (§ 2.3). `created`/`expires` — секунды Unix. */
export interface SignatureParams {
  created?: number;
  expires?: number;
  nonce?: string;
  keyid?: string;
  alg?: string;
  tag?: string;
}

export class SignatureBaseError extends Error {}

const lower = (h: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));

function componentKey(c: ComponentId): string {
  return serializeBare(c.name) + (c.params ? serializeParams(c.params) : "");
}

/** Значение одного компонента (§ 2.1–2.2). Неизвестный компонент или отсутствующее поле — ошибка, а не пустая строка. */
function componentValue(msg: SignMessage, c: ComponentId): string {
  const req = c.params?.get("req") === true;
  const target = req ? msg.related : msg;
  if (req && !target) throw new SignatureBaseError("MISSING_RELATED_REQUEST");
  const m = target!;
  const name = c.name.toLowerCase();
  if (name.startsWith("@")) {
    switch (name) {
      case "@method": {
        if (m.method === undefined) throw new SignatureBaseError("MISSING_COMPONENT @method");
        return m.method.toUpperCase();
      }
      case "@target-uri": {
        if (m.targetUri !== undefined) return m.targetUri;
        if (m.scheme && m.authority && m.path !== undefined) {
          return `${m.scheme.toLowerCase()}://${m.authority.toLowerCase()}${m.path}${m.query ? "?" + m.query : ""}`;
        }
        throw new SignatureBaseError("MISSING_COMPONENT @target-uri");
      }
      case "@authority": {
        const a = m.authority ?? (m.targetUri ? safeUrl(m.targetUri)?.host : undefined);
        if (a === undefined) throw new SignatureBaseError("MISSING_COMPONENT @authority");
        return a.toLowerCase();
      }
      case "@scheme": {
        const s = m.scheme ?? (m.targetUri ? safeUrl(m.targetUri)?.protocol.replace(":", "") : undefined);
        if (s === undefined) throw new SignatureBaseError("MISSING_COMPONENT @scheme");
        return s.toLowerCase();
      }
      case "@path": {
        if (m.path === undefined) throw new SignatureBaseError("MISSING_COMPONENT @path");
        return m.path;
      }
      case "@query": return "?" + (m.query ?? "");
      case "@request-target": {
        if (m.path === undefined) throw new SignatureBaseError("MISSING_COMPONENT @request-target");
        return m.path + (m.query ? "?" + m.query : "");
      }
      case "@query-param": {
        const pname = c.params?.get("name");
        if (typeof pname !== "string") throw new SignatureBaseError("MISSING_PARAM name");
        const got = new URLSearchParams(m.query ?? "").getAll(pname);
        if (got.length === 0) throw new SignatureBaseError(`MISSING_COMPONENT @query-param ${pname}`);
        if (got.length > 1) throw new SignatureBaseError(`AMBIGUOUS_QUERY_PARAM ${pname}`);
        return encodeURIComponent(got[0]!);
      }
      case "@status": {
        if (m.status === undefined) throw new SignatureBaseError("MISSING_COMPONENT @status");
        return String(m.status);
      }
      default: throw new SignatureBaseError(`UNKNOWN_COMPONENT ${name}`);
    }
  }
  const v = lower(m.headers)[name];
  if (v === undefined) throw new SignatureBaseError(`MISSING_COMPONENT ${name}`);
  return v.trim().replace(/[ \t]*\r?\n[ \t]+/g, " ");
}

function safeUrl(u: string): URL | undefined { try { return new URL(u); } catch { return undefined; } }

/** Значение поля `@signature-params`: внутренний список компонентов со своими параметрами (§ 2.3). */
export function signatureParamsValue(components: readonly ComponentId[], params: SignatureParams): string {
  const list = components.map(componentKey).join(" ");
  const p: SfParams = new Map();
  if (params.created !== undefined) p.set("created", params.created);
  if (params.expires !== undefined) p.set("expires", params.expires);
  if (params.nonce !== undefined) p.set("nonce", params.nonce);
  if (params.keyid !== undefined) p.set("keyid", params.keyid);
  if (params.alg !== undefined) p.set("alg", params.alg);
  if (params.tag !== undefined) p.set("tag", params.tag);
  return `(${list})` + serializeParams(p);
}

/** Основа подписи (§ 2.5): по строке на компонент, последней — `"@signature-params"`. Без завершающего перевода строки. */
export function signatureBase9421(
  msg: SignMessage, components: readonly ComponentId[], params: SignatureParams,
): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const c of components) {
    const k = componentKey(c);
    if (seen.has(k)) throw new SignatureBaseError(`DUPLICATE_COMPONENT ${k}`);
    seen.add(k);
    lines.push(`${k}: ${componentValue(msg, c)}`);
  }
  lines.push(`"@signature-params": ${signatureParamsValue(components, params)}`);
  return lines.join("\n");
}

/** Разобранная подпись из сообщения: метка, состав, параметры и байты. */
export interface ParsedSignature {
  label: string;
  components: ComponentId[];
  params: SignatureParams;
  rawParams: SfParams;
  signature: Uint8Array;
  /** Значение `@signature-params` как оно пришло: подпись проверяется по нему, а не по пересобранному (§ 2.5). */
  paramsValue: string;
}

function bareToString(v: SfBare | undefined): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v === "string") return v;
  if (v instanceof SfToken) return v.token;
  return undefined;
}

/** Разбор пары `Signature-Input` / `Signature`. Метка любая, порядок параметров любой, подписей может быть несколько. */
export function parseSignatures(headers: Record<string, string>): ParsedSignature[] {
  const h = lower(headers);
  const si = h["signature-input"];
  const sg = h["signature"];
  if (si === undefined || sg === undefined) throw new SfParseError("SF_PARSE missing signature headers");
  const inputs = parseDictionary(si);
  const sigs = parseDictionary(sg);
  const out: ParsedSignature[] = [];
  for (const [label, member] of inputs) {
    if (!isInnerList(member)) throw new SfParseError(`SF_PARSE signature-input ${label} is not an inner list`);
    const sigMember = sigs.get(label);
    if (!sigMember || isInnerList(sigMember) || !(sigMember.value instanceof Uint8Array)) {
      throw new SfParseError(`SF_PARSE signature ${label} is not a byte sequence`);
    }
    const components: ComponentId[] = member.items.map((it) => {
      if (typeof it.value !== "string") throw new SfParseError("SF_PARSE component id is not a string");
      return { name: it.value, params: it.params };
    });
    const rp = member.params;
    const created = rp.get("created");
    const expires = rp.get("expires");
    out.push({
      label,
      components,
      rawParams: rp,
      params: {
        created: typeof created === "number" ? created : undefined,
        expires: typeof expires === "number" ? expires : undefined,
        nonce: bareToString(rp.get("nonce")),
        keyid: bareToString(rp.get("keyid")),
        alg: bareToString(rp.get("alg")),
        tag: bareToString(rp.get("tag")),
      },
      signature: sigMember.value,
      paramsValue: `(${member.items.map((it) => serializeBare(it.value) + serializeParams(it.params)).join(" ")})`
        + serializeParams(rp),
    });
  }
  return out;
}

/** Основа подписи по уже разобранной подписи: состав и параметры берутся **из сообщения**, не пересобираются. */
export function signatureBaseFromParsed(msg: SignMessage, p: ParsedSignature): string {
  const lines = p.components.map((c) => `${componentKey(c)}: ${componentValue(msg, c)}`);
  lines.push(`"@signature-params": ${p.paramsValue}`);
  return lines.join("\n");
}

/** Что подписывать: состав компонентов и параметры. `createdNow` — секунды Unix. */
export interface SignOptions {
  components: readonly ComponentId[];
  label?: string;
  created?: number;
  expiresInSec?: number;
  nonce?: string;
  tag?: string;
  /** Добавить `content-digest` по телу перед подписью (если тело задано и заголовка ещё нет). */
  body?: string | Uint8Array;
  /** Не ставить параметр `alg`: RFC 9421 § 2.3 разрешает его опускать, когда алгоритм известен из `keyid`
   *  (так сделано в эталонах приложения B). Проверяющая сторона тогда берёт алгоритм из записи ключа. */
  omitAlg?: boolean;
}

/** Подпись сообщения: возвращает заголовки `signature-input`, `signature` и (при теле) `content-digest`. */
export function signMessage(msg: SignMessage, signer: Signer, o: SignOptions): Record<string, string> {
  const headers: Record<string, string> = { ...msg.headers };
  if (o.body !== undefined && lower(headers)["content-digest"] === undefined) {
    headers["content-digest"] = contentDigest(o.body);
  }
  const p = prepare(msg, headers, signer, o);
  return finish(headers, p, o, signer.sign(p.base));
}

/** Как `signMessage`, но подписант может отвечать не сразу (служба подписи), а digest считается хэшем набора (К31).
 *  `suite` не задан — SHA-256, результат тот же, что у `signMessage`. Подписант не из этого набора или уже стоящий
 *  `content-digest` другого хэша — `SuiteError`: подписать смешанный набор значит получить отказ у проверяющего. */
export async function signMessageAsync(
  msg: SignMessage, signer: AsyncSigner, o: SignOptions & { suite?: SignatureSuite },
): Promise<Record<string, string>> {
  const headers: Record<string, string> = { ...msg.headers };
  const suite = o.suite;
  if (suite) {
    checkSuites([suite]);
    if (signer.alg !== suite.alg) throw new SuiteError(`подписант ${signer.alg} не из набора ${suite.alg}`);
  }
  const present = lower(headers)["content-digest"];
  if (suite && present !== undefined && !digestOfSuite(suite, present)) {
    throw new SuiteError(`content-digest не хэшем набора ${suite.alg}`);
  }
  if (o.body !== undefined && present === undefined) {
    headers["content-digest"] = suite ? await suiteDigest(suite, o.body) : contentDigest(o.body);
  }
  const p = prepare(msg, headers, signer, o);
  return finish(headers, p, o, await signer.sign(p.base));
}

interface Prepared { readonly base: Buffer; readonly params: SignatureParams }

function prepare(msg: SignMessage, headers: Record<string, string>, signer: { kid: string; alg: string }, o: SignOptions): Prepared {
  const created = o.created ?? Math.floor(Date.now() / 1000);
  const params: SignatureParams = {
    created,
    expires: o.expiresInSec === undefined ? undefined : created + o.expiresInSec,
    nonce: o.nonce,
    keyid: signer.kid,
    alg: o.omitAlg ? undefined : signer.alg,
    tag: o.tag,
  };
  return { base: Buffer.from(signatureBase9421({ ...msg, headers }, o.components, params), "utf8"), params };
}

function finish(headers: Record<string, string>, { params }: Prepared, o: SignOptions, sig: Buffer): Record<string, string> {
  const label = o.label ?? "sig1";
  headers["signature-input"] = `${label}=${signatureParamsValue(o.components, params)}`;
  headers["signature"] = `${label}=${serializeBare(new Uint8Array(sig))}`;
  return headers;
}

/** Подпись ответа (§ 2.4). Компоненты с параметром `;req` берут значение из **запроса**, к которому ответ относится:
 *  без такой привязки подписанный ответ можно переставить к другому запросу, и подпись останется верной. */
export function signResponse(
  res: SignMessage, request: SignMessage, signer: Signer, o: SignOptions,
): Record<string, string> {
  return signMessage({ ...res, related: request }, signer, o);
}

/** Как `signResponse`, для подписанта, который отвечает не сразу (К31). */
export async function signResponseAsync(
  res: SignMessage, request: SignMessage, signer: AsyncSigner, o: SignOptions & { suite?: SignatureSuite },
): Promise<Record<string, string>> {
  return signMessageAsync({ ...res, related: request }, signer, o);
}

/** Условия приёма — параметры, а не константы: профиль задаётся вызывающим (условие чата п. 1). */
export interface VerifyPolicy {
  /** Имена компонентов, без которых подпись не принимается (сравнение по имени, параметры компонента не учитываются). */
  requiredComponents: readonly string[];
  /** Имена компонентов, которые обязаны быть подписаны **с привязкой к запросу** (`;req`, § 2.4).
   *  Для ответа это и есть проверка «подпись относится к этому запросу, а не к любому». */
  requiredRequestBound?: readonly string[];
  /** Допустимые значения `alg`; пустой список — не проверять (алгоритм тогда решает сам `Verifier`). */
  allowedAlgs?: readonly string[];
  /** Допустимое расхождение `created` с текущим временем, секунды. */
  skewSec: number;
  /** Наибольший возраст подписи, секунды (если задан — проверяется вместе с `expires`). */
  maxAgeSec?: number;
  requireCreated?: boolean;
  requireExpires?: boolean;
  requireNonce?: boolean;
  /** Принимать только подпись с этой меткой; не задано — любая метка (условие чата п. 2). */
  label?: string;
  /** Требуемое значение `tag`. */
  tag?: string;
  /** Проверять `content-digest` по телу сообщения. */
  body?: string | Uint8Array;
}

export type Verify9421Result =
  | { ok: true; label: string; keyid: string; components: ComponentId[]; params: SignatureParams }
  | { ok: false; code: Verify9421Code; reason: string };

export type Verify9421Code =
  | "SIGNATURE_MALFORMED"
  | "SIGNATURE_INVALID"
  | "SIGNATURE_EXPIRED"
  | "SIGNATURE_REPLAY"
  | "COMPONENT_MISSING"
  | "REQUEST_BINDING_MISSING"
  | "ALG_NOT_ALLOWED"
  | "KEY_UNKNOWN"
  | "KEY_REVOKED";

export interface KeyRecord9421 { alg: string; publicKey: string; status: "ACTIVE" | "REVOKED" | "EXPIRED" }

export interface VerifyDeps {
  lookupKey: (keyid: string) => KeyRecord9421 | undefined;
  /** true, если `nonce` уже встречался (или пуст) — проверяется **после** подписи, чтобы хранилище не засорялось чужим. */
  seenNonce?: (nonce: string) => boolean;
  nowSec: number;
  verifier?: Verifier;
}

/** Зависимости асинхронной проверки (К31). Поиск ключа остаётся синхронным намеренно — см. `verifyRequestCompatAsync`. */
export interface AsyncVerifyDeps extends Omit<VerifyDeps, "verifier"> {
  /** Проверяющий, который может отвечать не сразу; недоступность — исключение, и оно уходит вызывающему. */
  verifier?: AsyncVerifier;
  /** Допустимые наборы «подпись + хэш». Заданы — подпись одного набора с digest другого отклоняется. Вместе с `verifier`
   *  не задаются: было бы непонятно, кто из них решает. */
  suites?: readonly SignatureSuite[];
}

/** Наборы проверены и не спорят с `verifier`. */
export function suitesOf(deps: { verifier?: AsyncVerifier; suites?: readonly SignatureSuite[] }): readonly SignatureSuite[] | undefined {
  if (deps.suites === undefined) return undefined;
  if (deps.verifier) throw new SuiteError("заданы и verifier, и suites: решать должен один");
  return checkSuites(deps.suites);
}

/** Проверка подписи сообщения. Принимает **любую** корректную подпись RFC 9421, а не только свою. */
export function verifyMessage(msg: SignMessage, policy: VerifyPolicy, deps: VerifyDeps): Verify9421Result {
  refuseSuites(deps, "verifyMessageAsync");
  return runSync(verifyMessageSteps(msg, policy, deps), deps.verifier, contentDigest);
}

/** Как `verifyMessage`, но хэш и проверка подписи могут отвечать не сразу (К31). Порядок проверок и коды — те же. */
export async function verifyMessageAsync(msg: SignMessage, policy: VerifyPolicy, deps: AsyncVerifyDeps): Promise<Verify9421Result> {
  return runAsync(verifyMessageSteps(msg, policy, deps, suitesOf(deps)), deps.verifier, contentDigest);
}

type StepDeps = Pick<VerifyDeps, "lookupKey" | "seenNonce" | "nowSec">;

/** Порядок проверок `verifyMessage` шагами: один на синхронный и асинхронный вызовы. */
export function* verifyMessageSteps(
  msg: SignMessage, policy: VerifyPolicy, deps: StepDeps, suites?: readonly SignatureSuite[],
): Steps<Verify9421Result> {
  let parsed: ParsedSignature[];
  try { parsed = parseSignatures(msg.headers); }
  catch (e) { return { ok: false, code: "SIGNATURE_MALFORMED", reason: (e as Error).message }; }

  const candidates = policy.label === undefined ? parsed : parsed.filter((p) => p.label === policy.label);
  if (candidates.length === 0) {
    return { ok: false, code: "SIGNATURE_MALFORMED", reason: policy.label ? `no signature labelled ${policy.label}` : "no signatures" };
  }

  if (suites && candidates.length > MAX_SUITE_SIGNATURES) {
    return { ok: false, code: "SIGNATURE_MALFORMED", reason: `more than ${MAX_SUITE_SIGNATURES} signatures` };
  }

  let last: Verify9421Result = { ok: false, code: "SIGNATURE_INVALID", reason: "no candidate verified" };
  // Тело одно на все подписи — и хэш его считается один раз на набор: у службы каждый счёт стоит обращения.
  const digests: Digests = new Map();
  for (const p of candidates) {
    last = yield* verifyOne(msg, p, policy, deps, suites, digests);
    if (last.ok) return last;
  }
  return last;
}

type Digests = Map<SignatureSuite | undefined, string>;

function* verifyOne(
  msg: SignMessage, p: ParsedSignature, policy: VerifyPolicy, deps: StepDeps, suites: readonly SignatureSuite[] | undefined, digests: Digests,
): Steps<Verify9421Result> {
  const names = new Set(p.components.map((c) => c.name.toLowerCase()));
  for (const need of policy.requiredComponents) {
    if (!names.has(need.toLowerCase())) {
      return { ok: false, code: "COMPONENT_MISSING", reason: `component ${need} is not signed` };
    }
  }
  for (const need of policy.requiredRequestBound ?? []) {
    const bound = p.components.some(
      (c) => c.name.toLowerCase() === need.toLowerCase() && c.params?.get("req") === true,
    );
    if (!bound) {
      return {
        ok: false, code: "REQUEST_BINDING_MISSING",
        reason: `component ${need} is not signed with ;req: the signature does not bind this response to its request`,
      };
    }
  }
  if (policy.tag !== undefined && p.params.tag !== policy.tag) {
    return { ok: false, code: "SIGNATURE_INVALID", reason: `tag ${String(p.params.tag)} is not ${policy.tag}` };
  }
  if (policy.requireCreated !== false && p.params.created === undefined) {
    return { ok: false, code: "SIGNATURE_MALFORMED", reason: "created is absent" };
  }
  // Срок не числом разбор отдаёт как отсутствующий: без отказа здесь просроченная подпись прошла бы.
  if (p.params.expires === undefined && p.rawParams.has("expires")) {
    return { ok: false, code: "SIGNATURE_MALFORMED", reason: "expires is not a number" };
  }
  if (policy.requireExpires && p.params.expires === undefined) {
    return { ok: false, code: "SIGNATURE_MALFORMED", reason: "expires is absent" };
  }
  if (policy.requireNonce && p.params.nonce === undefined) {
    return { ok: false, code: "SIGNATURE_MALFORMED", reason: "nonce is absent" };
  }
  if (p.params.created !== undefined && Math.abs(deps.nowSec - p.params.created) > policy.skewSec) {
    return { ok: false, code: "SIGNATURE_EXPIRED", reason: `created is outside the ${policy.skewSec}s window` };
  }
  if (p.params.expires !== undefined && deps.nowSec > p.params.expires) {
    return { ok: false, code: "SIGNATURE_EXPIRED", reason: "expires is in the past" };
  }
  if (policy.maxAgeSec !== undefined && p.params.created !== undefined
      && deps.nowSec - p.params.created > policy.maxAgeSec) {
    return { ok: false, code: "SIGNATURE_EXPIRED", reason: `older than ${policy.maxAgeSec}s` };
  }
  if (policy.allowedAlgs && policy.allowedAlgs.length > 0) {
    if (p.params.alg === undefined || !policy.allowedAlgs.includes(p.params.alg)) {
      return { ok: false, code: "ALG_NOT_ALLOWED", reason: `alg ${String(p.params.alg)} is not allowed` };
    }
  }
  // Набор определяет алгоритм подписи, а не заголовок digest: иначе отправитель выбирал бы хэш сам.
  const suiteAlg = suites && (p.params.alg ?? (p.params.keyid === undefined ? undefined : deps.lookupKey(p.params.keyid)?.alg));
  const suite = suites?.find((x) => x.alg === suiteAlg);
  const digest = lower(msg.headers)["content-digest"];
  if (suite && digest !== undefined && !digestOfSuite(suite, digest)) {
    return { ok: false, code: "ALG_NOT_ALLOWED", reason: `content-digest is not exactly one ${suite.digestAlg} value: mixed suite with ${suite.alg}` };
  }
  // Набора нет — digest считать нечем; отказ даст проверка ключа и алгоритма ниже, до обращения к проверяющему.
  if (policy.body !== undefined && (!suites || suite)) {
    const want = digests.get(suite) ?? (yield* digestStep(policy.body, suite));
    digests.set(suite, want);
    if (digest !== want) {
      return { ok: false, code: "SIGNATURE_INVALID", reason: "content-digest does not match the body" };
    }
  }
  if (p.params.keyid === undefined) {
    return { ok: false, code: "SIGNATURE_MALFORMED", reason: "keyid is absent" };
  }
  const key = deps.lookupKey(p.params.keyid);
  if (!key) return { ok: false, code: "KEY_UNKNOWN", reason: `key ${p.params.keyid} is unknown` };
  if (key.status !== "ACTIVE") return { ok: false, code: "KEY_REVOKED", reason: `key ${p.params.keyid} is ${key.status}` };

  // Набора нет в перечне, либо параметр подписи называет не алгоритм ключа: алгоритм — свойство ключа.
  if (suites && (!suite || key.alg !== suite.alg)) return { ok: false, code: "ALG_NOT_ALLOWED", reason: `alg ${String(suiteAlg)} is not in the suites or not the alg of the key` };

  let base: string;
  try { base = signatureBaseFromParsed(msg, p); }
  catch (e) { return { ok: false, code: "COMPONENT_MISSING", reason: (e as Error).message }; }

  const alg = p.params.alg ?? key.alg;
  const ok = yield* verifyStep(alg, key.publicKey, Buffer.from(base, "utf8"), Buffer.from(p.signature), suite);
  if (!ok) return { ok: false, code: "SIGNATURE_INVALID", reason: "signature does not verify" };

  if (deps.seenNonce && p.params.nonce !== undefined && deps.seenNonce(p.params.nonce)) {
    return { ok: false, code: "SIGNATURE_REPLAY", reason: "nonce has already been used" };
  }
  return { ok: true, label: p.label, keyid: p.params.keyid, components: p.components, params: p.params };
}

/** Проверка подписи ответа: связанный запрос передаётся явно, иначе компоненты с `;req` негде взять. */
export function verifyResponse(
  res: SignMessage, request: SignMessage, policy: VerifyPolicy, deps: VerifyDeps,
): Verify9421Result {
  return verifyMessage({ ...res, related: request }, policy, deps);
}

/** Как `verifyResponse`, для проверяющего, который отвечает не сразу (К31). */
export async function verifyResponseAsync(
  res: SignMessage, request: SignMessage, policy: VerifyPolicy, deps: AsyncVerifyDeps,
): Promise<Verify9421Result> {
  return verifyMessageAsync({ ...res, related: request }, policy, deps);
}

/** Состав полей по умолчанию для обращений агента к Платформе — **не** константа профиля, а наш выбор по умолчанию. */
export const DEFAULT_REQUEST_COMPONENTS: readonly ComponentId[] = [
  { name: "@method" }, { name: "@target-uri" }, { name: "content-digest" },
];

/** Состав по умолчанию для подписи ответа: статус, тело и привязка к запросу (`;req`) — тоже наш выбор, не константа. */
export const DEFAULT_RESPONSE_COMPONENTS: readonly ComponentId[] = [
  { name: "@status" },
  { name: "content-digest" },
  { name: "@method", params: new Map<string, SfBare>([["req", true]]) },
  { name: "@target-uri", params: new Map<string, SfBare>([["req", true]]) },
];
