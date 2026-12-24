import { generateKeyPairSync, sign as cSign, verify as cVerify, createPublicKey, KeyObject } from "node:crypto";
import { createHash } from "node:crypto";
import { ed25519SpkiPoint } from "./ed25519.js";
import { nonceStoreOptions } from "./nonce-options.js";
import { digestOfSuite, digestStep, refuseSuites, runSync, verifyStep, type AsyncVerifier, type SignatureSuite, type Steps } from "./suite.js";

/** Подпись HTTP-обращений (схема HTTP Message Signatures, упрощённый профиль).
 *  Алгоритм — атрибут ключа: ed25519 в песочнице; ГОСТ — точка расширения через интерфейс Signer. */
export const DEFAULT_COMPONENTS = ["@method", "@path", "@query", "content-digest", "x-agent-code", "x-timestamp", "x-nonce"] as const;

/** Разбор объявленного состава из `Signature-Input`. Пустой список даёт ПУСТОЙ массив, а не `[""]` (К39.2а): прежде
 *  `"".split(" ")` возвращал `[""]`, и `sig1=()` отвергался несовпадением длин — то есть формой соседнего кода, а не
 *  правилом. Теперь разбор честен, а отказ даёт названное правило в `componentsAccepted`, и его снятие краснеет. */
function parseComponents(list: string): string[] {
  const t = list.trim();
  return t === "" ? [] : t.split(" ").map((x) => x.replace(/"/g, ""));
}

/** Состав подписи (К30, передача agentic-ps-platform#39). Профиль участника по ПИ-8 отличается от профиля агента ровно
 *  одним компонентом (`x-participant-code` вместо `x-agent-code`), поэтому состав стал ПАРАМЕТРОМ, а не вторым перечнем:
 *  иначе порядок проверок безопасности пришлось бы держать в двух местах — у ядра и у Платформы, — а расхождение двух
 *  копий такого кода не краснеет (тот же класс, что расхождения Платформы № 105–143).
 *
 *  Строгость — ТОЛЬКО при явно переданном составе (решение чата (РП83) 19.12.2026, развилка 1 канала `agentic-core#62`):
 *    • `opts.components` ПЕРЕДАН  → объявленная последовательность обязана совпасть с требуемой: ни лишних, ни повторов,
 *      ни перестановки. Так Платформа получает «ровно профиль участника»;
 *    • `opts.components` НЕ передан → поведение v0.14.2 без изменений: каждый из `DEFAULT_COMPONENTS` обязан быть
 *      объявлен, лишние допускаются.
 *  Почему умолчание не ужесточено, хотя соблазн был (и я предлагал обратное): смену умолчания не проверяет ни один вызов
 *  внутри ядра — ни `src/pao/client.ts`, ни `src/http-signatures-compat.ts` состав явно не передают, — поэтому краснеть
 *  она начала бы у потребителей, которых из этого канала не видно. Это ломающее изменение, ему место в своём решении с
 *  разделом «Переход», а не в выпуске «добавили API».
 *
 *  Чем лишний компонент НЕ является: дырой подделки. Основа подписи считается ПО ОБЪЯВЛЕННОМУ составу (`signatureBase`),
 *  поэтому обе стороны считают одно и то же, а компонент, которого нет в заголовках, роняет построение основы и даёт
 *  `SIGNATURE_INVALID`. Строгость нужна не против подделки, а чтобы проверяющий знал, что именно подписано: при профиле
 *  участника «ровно» — это условие самой Платформы. */
function componentsMatch(declared: readonly string[], required: readonly string[]): boolean {
  if (declared.length !== required.length) return false;
  for (let i = 0; i < required.length; i++) if (declared[i] !== required[i]) return false;
  return true;
}

/** Проверка состава по правилу выше: строгая при явном составе, прежняя — при умолчании.
 *
 *  Пустой состав — отказ НАЗВАННЫМ правилом, а не побочным следствием разбора (находка ревью чата 19.12, К39.2а).
 *  До этой строки пустой состав тоже не проходил, но держалось это на форме соседнего кода: `"".split(" ")` даёт `[""]`,
 *  то есть у `sig1=()` объявленный состав получался длины 1 и не сходился с требуемым длины 0. Защита, стоящая не там,
 *  где правило, исчезает от правки, которая выглядит как исправление: «пустой список → `[]`» в разборе `signature-input`
 *  открыло бы дыру, не покрасив ни одного теста (класс Р-1730).
 *  Чем именно опасен пустой состав: `signatureBase(req, [])` возвращает ПУСТУЮ строку, и подпись над ней не связана ни с
 *  методом, ни с путём, ни с телом, ни с заголовками — принятая однажды, она годилась бы для любого обращения в пределах
 *  окна времени и свежего nonce. Поэтому fail-closed с обеих сторон: и пустое требование, и пустое объявление. */
function componentsAccepted(declared: readonly string[], required: readonly string[] | undefined): boolean {
  if (declared.length === 0 || declared.some((c) => c === "")) return false;
  if (required !== undefined) {
    if (required.length === 0) return false;
    return componentsMatch(declared, required);
  }
  for (const need of DEFAULT_COMPONENTS) if (!declared.includes(need)) return false;
  return true;
}

/** Тело — строка (digest от её UTF-8) или байты как пришли (К22): тело не в UTF-8 проверяется только по байтам. */
export interface HttpLike { method: string; path: string; query?: string; headers: Record<string, string>; body?: string | Uint8Array; }

/** `content-digest` тела: строка — SHA-256 от UTF-8; `Uint8Array` / `Buffer` — от байтов самого представления
 *  (`byteOffset`, `byteLength`), не от `.buffer` целиком: у среза и у малого `Buffer` из пула он общий с чужими байтами (К22 п. 1). */
export function contentDigest(body: string | Uint8Array): string {
  const data = typeof body === "string" ? body : Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  return "sha-256=:" + createHash("sha256").update(data).digest("base64") + ":";
}

export function signatureBase(req: HttpLike, components: readonly string[] = DEFAULT_COMPONENTS): string {
  const h = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v]));
  return components.map((c) => {
    if (c === "@method") return `"@method": ${req.method.toUpperCase()}`;
    if (c === "@path") return `"@path": ${req.path}`;
    if (c === "@query") return `"@query": ?${req.query ?? ""}`;
    const v = h[c];
    if (v === undefined) throw new Error(`MISSING_COMPONENT ${c}`);
    return `"${c}": ${v}`;
  }).join("\n");
}

export interface Signer { kid: string; alg: string; sign(data: Buffer): Buffer; }
export interface Verifier { verify(alg: string, publicKey: string, data: Buffer, sig: Buffer): boolean; }

export function newEd25519Signer(kid: string): { signer: Signer; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pub = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  return { signer: { kid, alg: "ed25519", sign: (d) => cSign(null, d, privateKey) }, publicKey: pub };
}

/** Строгий разбор открытого ключа (`ed25519SpkiPoint`) и ключ node:crypto. Иначе null. */
function parseEd25519PublicKey(publicKey: string): KeyObject | null {
  if (!ed25519SpkiPoint(publicKey)) return null;
  try { return createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" }); } catch { return null; }
}

export const ed25519Verifier: Verifier = {
  verify(alg, publicKey, data, sig) {
    if (alg !== "ed25519") return false;
    const key = parseEd25519PublicKey(publicKey);
    if (!key) return false;
    try { return cVerify(null, data, key, sig); } catch { return false; }
  },
};

/** Обобщённая (К22 п. 3): тип результата — тип запроса, строковое тело остаётся строковым у вызывающего. */
export function signRequest<T extends HttpLike>(
  req: T, signer: Signer, components: readonly string[] = DEFAULT_COMPONENTS,
): T & { headers: Record<string, string> } {
  const headers = { ...req.headers };
  if (req.body !== undefined) headers["content-digest"] = contentDigest(req.body);
  const withDigest = { ...req, headers };
  const base = signatureBase(withDigest, components);
  const list = components.map((c) => `"${c}"`).join(" ");
  headers["signature-input"] = `sig1=(${list});keyid="${signer.kid}";alg="${signer.alg}"`;
  headers["signature"] = `sig1=:${signer.sign(Buffer.from(base)).toString("base64")}:`;
  return { ...req, headers };
}

export type VerifyResult = { ok: true; kid: string } | { ok: false; code: "SIGNATURE_INVALID" | "AGENT_KEY_REVOKED" };

/** Проверка: состав полей, digest тела, окно времени, неповтор nonce, статус ключа. */
export function verifyRequest(
  req: HttpLike,
  lookupKey: (kid: string) => { alg: string; publicKey: string; status: "ACTIVE" | "REVOKED" | "EXPIRED" } | undefined,
  opts: { now: number; skewSec: number; seenNonce: (n: string) => boolean; verifier?: Verifier; components?: readonly string[] },
): VerifyResult {
  refuseSuites(opts, "verifyRequestCompatAsync");
  return runSync(verifyRequestSteps(req, lookupKey, opts), opts.verifier, contentDigest);
}

/** Порядок проверок `verifyRequest` шагами (К31) — для синхронного вызова и для переходного режима со службой подписи.
 *  С `suites` алгоритм обязан быть из перечня и совпадать с алгоритмом ключа, а digest — считаться хэшем того же набора. */
export function* verifyRequestSteps(
  req: HttpLike,
  lookupKey: (kid: string) => { alg: string; publicKey: string; status: "ACTIVE" | "REVOKED" | "EXPIRED" } | undefined,
  opts: { now: number; skewSec: number; seenNonce: (n: string) => boolean; components?: readonly string[]; suites?: readonly SignatureSuite[] },
): Steps<VerifyResult> {
  const h = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v]));
  const m = /^sig1=\(([^)]*)\);keyid="([^"]+)";alg="([^"]+)"$/.exec(h["signature-input"] ?? "");
  const s = /^sig1=:([^:]+):$/.exec(h["signature"] ?? "");
  if (!m || !s) return { ok: false, code: "SIGNATURE_INVALID" };
  const components = parseComponents(m[1]!);
  if (!componentsAccepted(components, opts.components)) return { ok: false, code: "SIGNATURE_INVALID" };
  const suite = opts.suites?.find((x) => x.alg === m[3]);
  if (opts.suites && !suite) return { ok: false, code: "SIGNATURE_INVALID" };
  // Digest входит в обязательный состав и без тела: чужой хэш отклоняется, даже когда сверять его не с чем.
  if (suite && !digestOfSuite(suite, h["content-digest"] ?? "")) return { ok: false, code: "SIGNATURE_INVALID" };
  if (req.body !== undefined && h["content-digest"] !== (yield* digestStep(req.body, suite))) return { ok: false, code: "SIGNATURE_INVALID" };
  const ts = Date.parse(h["x-timestamp"] ?? "");
  if (!Number.isFinite(ts) || Math.abs(opts.now - ts) > opts.skewSec * 1000) return { ok: false, code: "SIGNATURE_INVALID" };
  if (opts.seenNonce(h["x-nonce"] ?? "")) return { ok: false, code: "SIGNATURE_INVALID" };
  const key = lookupKey(m[2]!);
  if (!key) return { ok: false, code: "SIGNATURE_INVALID" };
  if (key.status !== "ACTIVE") return { ok: false, code: "AGENT_KEY_REVOKED" };
  if (suite && key.alg !== suite.alg) return { ok: false, code: "SIGNATURE_INVALID" };
  let base: string;
  try { base = signatureBase(req, components); } catch { return { ok: false, code: "SIGNATURE_INVALID" }; }
  const v = yield* verifyStep(m[3]!, key.publicKey, Buffer.from(base), Buffer.from(s[1]!, "base64"), suite);
  return v ? { ok: true, kid: m[2]! } : { ok: false, code: "SIGNATURE_INVALID" };
}

type KeyRecord = { alg: string; publicKey: string; status: "ACTIVE" | "REVOKED" | "EXPIRED" };

/** Как verifyRequest, но nonce и ключ — из асинхронных хранилищ (К6 п. 13). `opts.components` — требуемый состав
 *  подписи, ТОЧНО (К30); умолчание `DEFAULT_COMPONENTS` — профиль агента, для него поведение не меняется.
 *  nonce проверяется последним, после подписи:
 *  в хранилище попадают только nonce подписанных обращений. Отличие кодов от verifyRequest: повтор nonce с отозванным
 *  ключом — AGENT_KEY_REVOKED, а не SIGNATURE_INVALID. */
export async function verifyRequestAsync(
  req: HttpLike,
  lookupKey: (kid: string) => KeyRecord | undefined | Promise<KeyRecord | undefined>,
  opts: { now: number; skewSec: number; seenNonce: (n: string) => Promise<boolean>; verifier?: AsyncVerifier; components?: readonly string[] },
): Promise<VerifyResult> {
  refuseSuites(opts, "verifyRequestCompatAsync");
  const h = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v]));
  const m = /^sig1=\(([^)]*)\);keyid="([^"]+)";alg="([^"]+)"$/.exec(h["signature-input"] ?? "");
  const s = /^sig1=:([^:]+):$/.exec(h["signature"] ?? "");
  if (!m || !s) return { ok: false, code: "SIGNATURE_INVALID" };
  const components = parseComponents(m[1]!);
  if (!componentsAccepted(components, opts.components)) return { ok: false, code: "SIGNATURE_INVALID" };
  if (req.body !== undefined && h["content-digest"] !== contentDigest(req.body)) return { ok: false, code: "SIGNATURE_INVALID" };
  const ts = Date.parse(h["x-timestamp"] ?? "");
  if (!Number.isFinite(ts) || Math.abs(opts.now - ts) > opts.skewSec * 1000) return { ok: false, code: "SIGNATURE_INVALID" };
  const key = await lookupKey(m[2]!);
  if (!key) return { ok: false, code: "SIGNATURE_INVALID" };
  if (key.status !== "ACTIVE") return { ok: false, code: "AGENT_KEY_REVOKED" };
  let base: string;
  try { base = signatureBase(req, components); } catch { return { ok: false, code: "SIGNATURE_INVALID" }; }
  const v = await (opts.verifier ?? ed25519Verifier).verify(m[3]!, key.publicKey, Buffer.from(base), Buffer.from(s[1]!, "base64"));
  // Ровно `true`: ответ проверяющего потребителя, отличный от него, входа не открывает.
  if (v !== true) return { ok: false, code: "SIGNATURE_INVALID" };
  if (await opts.seenNonce(h["x-nonce"] ?? "")) return { ok: false, code: "SIGNATURE_INVALID" };
  return { ok: true, kid: m[2]! };
}

/** Использованные nonce (К6 п. 12). seen — проверка и запись одной операцией: true, если nonce уже был (или пуст).
 *  purge — удалить старше retainMs; retainMs ≥ 2 × окна времени проверки: обращение с меткой на краю окна
 *  принимается ещё skewSec после записи nonce, и его повтор должен быть отвергнут. */
export interface AsyncNonceStore {
  seen(nonce: string): Promise<boolean>;
  purge(): Promise<number>;
}

export interface NonceStoreOptions {
  /** Сколько хранить nonce, мс; не меньше 2 × skewSec × 1000. */
  retainMs: number;
  /** Окно времени проверки (skewSec у verifyRequest/verifyRequestAsync): если передано — retainMs проверяется. */
  skewSec?: number;
  now?: () => number;
}

export class AsyncMemoryNonceStore implements AsyncNonceStore {
  private rows = new Map<string, number>();
  private o: { retainMs: number; now: () => number };
  constructor(opts: NonceStoreOptions) { this.o = nonceStoreOptions(opts); }
  async seen(nonce: string): Promise<boolean> {
    if (!nonce || this.rows.has(nonce)) return true;
    this.rows.set(nonce, this.o.now());
    return false;
  }
  async purge(): Promise<number> {
    const before = this.o.now() - this.o.retainMs;
    let n = 0;
    for (const [k, at] of this.rows) if (at < before) { this.rows.delete(k); n++; }
    return n;
  }
}
