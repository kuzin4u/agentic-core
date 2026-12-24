/** Набор «подпись + хэш» и асинхронная пара к `Signer` / `Verifier` (К31, задача Г2).
 *
 *  **Порядок проверок безопасности записан один раз — шагами** (генератором), а синхронный и асинхронный вызовы только
 *  исполняют эти шаги. Две копии порядка расходятся молча: ни один тест одной копии не краснеет от правки другой (К30).
 *
 *  Реализаций ГОСТ в ядре нет: внешних зависимостей у пакета нет, а `node:crypto` ГОСТ не умеет. Набор передаёт потребитель,
 *  обычно — поверх службы подписи, то есть по сети. Поэтому ответы здесь бывают обещаниями. */
import { createHash } from "node:crypto";
import type { JournalHash } from "./journal.js";
import { ed25519Verifier, type Verifier } from "./signing.js";

/** Подписант, который может отвечать не сразу. Обычный `Signer` подходит без изменений. */
export interface AsyncSigner { kid: string; alg: string; sign(data: Buffer): Buffer | Promise<Buffer>; }

/** Проверяющий, который может отвечать не сразу. Обычный `Verifier` подходит без изменений.
 *  `false` — только «подпись не сошлась». Недоступность — исключение: оно уходит вызывающему как есть, чтобы лежащая служба
 *  не выглядела неверной подписью. */
export interface AsyncVerifier { verify(alg: string, publicKey: string, data: Buffer, sig: Buffer): boolean | Promise<boolean>; }

/** Согласованный набор: подпись и хэш тела — одного стандарта. Смешанный (подпись одного набора, хэш другого) не проходит. */
export interface SignatureSuite {
  /** Имя алгоритма подписи — значение `alg` ключа и параметра подписи. */
  readonly alg: string;
  /** Имя хэша в `content-digest`. */
  readonly digestAlg: string;
  hash(data: Buffer): Buffer | Promise<Buffer>;
  /** Как у `AsyncVerifier`: недоступность — исключение, а не `false`. */
  verify(publicKey: string, data: Buffer, sig: Buffer): boolean | Promise<boolean>;
}

/** Набор по умолчанию — то, что ядро делает и без параметра. */
export const ED25519_SHA256: SignatureSuite = Object.freeze({
  alg: "ed25519",
  digestAlg: "sha-256",
  hash: (data: Buffer) => createHash("sha256").update(data).digest(),
  verify: (publicKey: string, data: Buffer, sig: Buffer) => ed25519Verifier.verify("ed25519", publicKey, data, sig),
});

/** Набор и подписант не сходятся, либо наборы заданы противоречиво: ошибка сборки, а не отказ обратившемуся. */
export class SuiteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SuiteError";
  }
}

/** Имя хэша — ключ словаря `Content-Digest` (RFC 9530, RFC 9651 § 3.1.2): строчные буквы, цифры, `_-.*`. */
const DIGEST_NAME = /^[a-z*][a-z0-9_\-.*]*$/;

/** Перечень наборов проверяющей стороны: непустой, имена не повторяются. Возвращает его же. */
export function checkSuites(suites: readonly SignatureSuite[]): readonly SignatureSuite[] {
  if (suites.length === 0) throw new SuiteError("перечень наборов пуст");
  if (new Set(suites.map((s) => s.alg)).size !== suites.length) throw new SuiteError("алгоритм подписи повторён в перечне наборов");
  for (const s of suites) if (!DIGEST_NAME.test(s.digestAlg)) throw new SuiteError(`имя хэша «${s.digestAlg}» не годится для content-digest`);
  return suites;
}

export const bodyBytes = (body: string | Uint8Array): Buffer =>
  typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body.buffer, body.byteOffset, body.byteLength);

/** Хэш набора — поле `content-digest`. Ответ не байтами или короче 32 байт — сбой набора, а не «тело не то»: пустой хэш у обеих
 *  сторон сошёлся бы для любого тела. */
export async function suiteDigest(suite: SignatureSuite, body: string | Uint8Array): Promise<string> {
  const hash = await suite.hash(bodyBytes(body));
  if (!Buffer.isBuffer(hash) || hash.length < 32) throw new SuiteError(`набор ${suite.alg}: ответ хэша не годен`);
  return `${suite.digestAlg}=:${hash.toString("base64")}:`;
}

/** Поле — ровно одно значение и ровно хэшем набора. Второе значение рядом прошло бы мимо сверки, а читатель, сверяющий тело сам,
 *  мог бы взять его. */
export const digestOfSuite = (suite: SignatureSuite, field: string): boolean =>
  field.startsWith(`${suite.digestAlg}=:`) && /^[A-Za-z0-9+/]+={0,2}:$/.test(field.slice(suite.digestAlg.length + 2));

/** Наборы в вызове, который их не исполняет, — ошибка: молча пропущенная настройка выглядела бы включённой защитой. */
export function refuseSuites(o: object, instead: string): void {
  if ((o as { suites?: unknown }).suites !== undefined) throw new SuiteError(`suites здесь не действует — ${instead}`);
}

/** Сколько подписей сообщения проверяется при заданных наборах: каждая может стоить обращения к службе. */
export const MAX_SUITE_SIGNATURES = 8;

/** Хэш набора — для журнала (`AsyncHashChainJournal`): документы и журнал одного контура считаются одним хэшем. */
export const suiteJournalHash = (suite: SignatureSuite): JournalHash => ({ alg: suite.digestAlg, hash: (d) => suite.hash(d) });

/** `content-digest` тела хэшем набора. У набора по умолчанию равен `contentDigest`. */
export async function suiteContentDigest(suite: SignatureSuite, body: string | Uint8Array): Promise<string> {
  checkSuites([suite]);
  return suiteDigest(suite, body);
}

// ── Внутреннее: шаги проверки. Из `index.ts` не экспортируется. ─────────────────────────────────────────────────────

/** То, что порядок проверок просит посчитать. `suite` нет — набор по умолчанию. */
export type Step =
  | { readonly op: "digest"; readonly body: string | Uint8Array; readonly suite?: SignatureSuite }
  | { readonly op: "verify"; readonly alg: string; readonly publicKey: string; readonly data: Buffer; readonly sig: Buffer; readonly suite?: SignatureSuite };

export type Steps<R> = Generator<Step, R, string | boolean>;

export function* digestStep(body: string | Uint8Array, suite?: SignatureSuite): Steps<string> {
  return (yield { op: "digest", body, ...(suite ? { suite } : {}) }) as string;
}

export function* verifyStep(alg: string, publicKey: string, data: Buffer, sig: Buffer, suite?: SignatureSuite): Steps<boolean> {
  // Ровно `true`: реализация потребителя, ответившая чем-то иным, не должна открыть вход.
  return (yield { op: "verify", alg, publicKey, data, sig, ...(suite ? { suite } : {}) }) === true;
}

/** Исполнить шаги на месте. Наборы сюда не попадают: синхронные вызовы их не принимают. */
export function runSync<R>(steps: Steps<R>, verifier: Verifier | undefined, digest: (body: string | Uint8Array) => string): R {
  let next = steps.next();
  while (!next.done) {
    const s = next.value;
    next = steps.next(s.op === "digest" ? digest(s.body) : (verifier ?? ed25519Verifier).verify(s.alg, s.publicKey, s.data, s.sig));
  }
  return next.value;
}

/** Исполнить шаги, ожидая каждый ответ. Исключение хэша или проверяющего уходит вызывающему. */
export async function runAsync<R>(steps: Steps<R>, verifier: AsyncVerifier | undefined, digest: (body: string | Uint8Array) => string): Promise<R> {
  let next = steps.next();
  while (!next.done) {
    const s = next.value;
    let answer: string | boolean;
    if (s.op === "digest") answer = s.suite ? await suiteDigest(s.suite, s.body) : digest(s.body);
    else if (s.suite) answer = await s.suite.verify(s.publicKey, s.data, s.sig);
    else answer = await (verifier ?? ed25519Verifier).verify(s.alg, s.publicKey, s.data, s.sig);
    next = steps.next(answer);
  }
  return next.value;
}
