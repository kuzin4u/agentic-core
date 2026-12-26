/** Переходный режим между профилями подписи (кирпич ПД4).
 *
 *  **Проверка** принимает оба профиля: новый по RFC 9421 (`created`/`expires`/`nonce` параметрами, любая метка)
 *  и прежний «упрощённый» (`sig1`, заголовки `x-timestamp` / `x-nonce`) — иначе на день выпуска отвалятся все
 *  уже выпущенные агенты и эмуляторы, подписывающие по-старому.
 *  **Подпись** — только новым профилем: `signMessage` из `http-signatures.ts`; функции подписи прежним профилем
 *  здесь намеренно нет, чтобы переходный режим не стал вечным.
 *
 *  Приём прежнего профиля **ограничен датой снятия** (`acceptLegacyUntilIso`): после неё прежняя подпись
 *  отвергается кодом `LEGACY_PROFILE_EXPIRED` — отказ со своим сообщением, а не молчаливое «подпись не сходится».
 *  Дата — настройка вызывающего, а не константа: сроком распоряжается владелец, а не этот модуль. */

import { contentDigest, verifyRequestSteps, type HttpLike } from "./signing.js";
import { runAsync, runSync, type SignatureSuite, type Steps } from "./suite.js";
import {
  verifyMessageSteps, parseSignatures, suitesOf, type AsyncVerifyDeps,
  type SignMessage, type VerifyPolicy, type VerifyDeps, type Verify9421Result, type Verify9421Code,
} from "./http-signatures.js";

export type CompatCode = Verify9421Code | "LEGACY_PROFILE_EXPIRED";

/**
 * Срок приёма прежнего профиля по умолчанию у сторон ядра — заглушки ПАО и верификатора продавца (кирпич ПД5.1).
 *
 * **Это не дата снятия профиля в Платформе:** её называет владелец, и живёт она в стендовых параметрах. Здесь —
 * значение для тех, кому нельзя перестать принимать обращения оттого, что дату не задали: заведомо далёкое, чтобы
 * прогоны и продавцы не падали от наступления календаря. Своя дата — полем `acceptLegacyUntilIso`.
 */
export const DEFAULT_ACCEPT_LEGACY_UNTIL = "2099-01-01T00:00:00Z";

/**
 * `nonce` и `created` **подтверждённой** подписи возвращаются наружу намеренно (кирпич ПД5.1).
 *
 * Без них потребитель вынужден разбирать заголовки сам, до проверки, — и тогда у него появляется дыра повтора:
 * проверка перебирает **все** подписи сообщения и подтверждает любую сошедшуюся, а записывается `nonce`,
 * прочитанный из текста. Негодная подпись со свежим `nonce` первой меткой, настоящая — второй: подтверждается
 * вторая, в хранилище уходит `nonce` первой, `nonce` настоящей не расходуется, и обращение с верной подписью
 * повторяется в пределах окна. Это не выдумка: ровно так и вышло в Платформе (её расхождение 112), потому что
 * `verifyRequestCompat` v0.14.0 отдавал только `label` и `keyid`. Значения из `@signature-params` подписаны, то
 * есть отправитель не может подменить их, не сломав подпись.
 */
export type CompatResult =
  | { ok: true; profile: "rfc9421"; label: string; keyid: string; nonce?: string; created?: number }
  | { ok: true; profile: "legacy"; keyid: string; nonce?: string }
  | { ok: false; code: CompatCode; reason: string };

export interface CompatOptions {
  /**
   * **Неповтор у двух профилей проверяют разные места, и это ловушка.** У прежнего профиля — `legacySeenNonce`
   * отсюда; у полного — `deps.seenNonce` проверки RFC 9421. Передать только одно из двух значит оставить второй
   * профиль без проверки повтора, **молча**: вызов не падает и ничего не сообщает. Так и вышло в заглушке ПАО при
   * этом самом кирпиче — `nonce` записывался, но не сверялся, и повтор проходил; поймал собственный тест повтора.
   * Для сторон с асинхронным хранилищем есть `verifyRequestCompatAsync`: там неповтор один на оба профиля.
   */
  /** До какой даты (ISO 8601) принимается прежний профиль. Прошла — прежний профиль отвергается. */
  acceptLegacyUntilIso: string;
  /** Окно времени прежнего профиля, секунды (у нового — своё, в `VerifyPolicy.skewSec`). */
  legacySkewSec: number;
  /** Проверка неповтора прежнего профиля (`x-nonce`). */
  legacySeenNonce: (nonce: string) => boolean;
}

/** Похоже ли сообщение на прежний профиль: метка ровно `sig1` и наши заголовки `x-timestamp` / `x-nonce`.
 *  Признак нужен, чтобы не гонять заведомо чужое сообщение через проверку другого профиля и не портить коды отказа. */
export function looksLegacy(headers: Record<string, string>): boolean {
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  if (h["x-timestamp"] === undefined || h["x-nonce"] === undefined) return false;
  return /^sig1=\(/.test(h["signature-input"] ?? "");
}

/** Проверка в переходном режиме. Сначала — новый профиль; прежний пробуется, только если новый не разобрался
 *  **как поле** (`SIGNATURE_MALFORMED`): если подпись RFC 9421 разобрана и не сошлась, это отказ, а не повод
 *  искать другой профиль — иначе подделку по новому профилю можно было бы «дотянуть» старым. */
export function verifyRequestCompat(
  msg: SignMessage,
  policy: VerifyPolicy,
  deps: VerifyDeps,
  o: CompatOptions,
): CompatResult {
  return runSync(compatSteps(msg, policy, deps, o), deps.verifier, contentDigest);
}

function* compatSteps(
  msg: SignMessage,
  policy: VerifyPolicy,
  deps: Pick<VerifyDeps, "lookupKey" | "seenNonce" | "nowSec">,
  o: CompatOptions,
  suites?: readonly SignatureSuite[],
): Steps<CompatResult> {
  const legacy = looksLegacy(msg.headers);
  if (!legacy) {
    const r: Verify9421Result = yield* verifyMessageSteps(msg, policy, deps, suites);
    return r.ok
      ? {
          ok: true, profile: "rfc9421", label: r.label, keyid: r.keyid,
          // Из подписанного материала (`@signature-params`), а не из текста заголовков.
          ...(r.params.nonce !== undefined ? { nonce: r.params.nonce } : {}),
          ...(r.params.created !== undefined ? { created: r.params.created } : {}),
        }
      : { ok: false, code: r.code, reason: r.reason };
  }

  const until = Date.parse(o.acceptLegacyUntilIso);
  if (!Number.isFinite(until)) {
    return { ok: false, code: "LEGACY_PROFILE_EXPIRED", reason: `acceptLegacyUntilIso is not a date: ${o.acceptLegacyUntilIso}` };
  }
  if (deps.nowSec * 1000 > until) {
    return {
      ok: false, code: "LEGACY_PROFILE_EXPIRED",
      reason: `the previous signature profile is not accepted after ${o.acceptLegacyUntilIso}`,
    };
  }

  const req: HttpLike = {
    method: msg.method ?? "",
    path: msg.path ?? "",
    query: msg.query,
    headers: msg.headers,
    ...(policy.body !== undefined ? { body: policy.body } : {}),
  };
  const r = yield* verifyRequestSteps(req, (kid) => deps.lookupKey(kid), {
    now: deps.nowSec * 1000,
    skewSec: o.legacySkewSec,
    seenNonce: o.legacySeenNonce,
    ...(suites ? { suites } : {}),
  });
  // У прежнего профиля `nonce` — заголовок, и он входит в подпись (РП16), поэтому отдаётся тем же полем: потребителю
  // не нужно знать, каким профилем пришло обращение, чтобы записать неповтор.
  if (r.ok) {
    const legacyNonce = msg.headers["x-nonce"] ?? msg.headers["X-Nonce"];
    return { ok: true, profile: "legacy", keyid: r.kid, ...(legacyNonce !== undefined ? { nonce: legacyNonce } : {}) };
  }
  return r.code === "AGENT_KEY_REVOKED"
    ? { ok: false, code: "KEY_REVOKED", reason: "key is revoked (previous profile)" }
    : { ok: false, code: "SIGNATURE_INVALID", reason: "signature does not verify (previous profile)" };
}

/**
 * То же, что `verifyRequestCompat`, но для сторон с **асинхронным** хранилищем неповтора (кирпич ПД5.1).
 *
 * Зачем в ядре. Проверка профиля синхронна, а у настоящих потребителей — верификатора продавца здесь, шлюза ПАО в
 * Платформе — `nonce` живёт в асинхронном хранилище. Каждый из них вынужден был писать **свою** обёртку вокруг
 * синхронной проверки, повторяя её порядок: ключ до проверки, `nonce` после. Платформа такую копию уже написала
 * (её расхождение 110), и в первой же редакции копии открылась дыра повтора (её расхождение 112). Порядок,
 * который легко воспроизвести неверно, обязан жить **в одном месте** — здесь.
 *
 * Порядок, который держится: подпись проверяется первой, и только у **подтверждённой** подписи берётся `nonce`;
 * значения из обращений с негодной подписью в хранилище не попадают (РП23 п. 6.2). Ключ сторона читает сама, до
 * вызова, и передаёт значением — асинхронного поиска ключа здесь нет намеренно: иначе понадобился бы второй
 * порядок («ключ во время проверки»), а он и есть источник ошибок.
 *
 * **Время после записи `nonce` обязан сверить вызывающий** — по свежим часам и в миллисекундах, по `created` или `x-timestamp`:
 * здесь есть только `nowSec`, взятое до проверки. Иначе обращение с края окна пройдёт второй раз, когда `nonce` уже стёрт.
 */
export async function verifyRequestCompatAsync(
  msg: SignMessage,
  policy: VerifyPolicy,
  deps: AsyncVerifyDeps,
  o: Omit<CompatOptions, "legacySeenNonce"> & {
    /** Проверка и запись неповтора одной командой: `true` — значение уже встречалось (РП30 п. 2). */
    seenNonce: (nonce: string) => Promise<boolean>;
  },
): Promise<CompatResult> {
  // Проверка без неповтора: сначала подпись. `legacySeenNonce` отвечает «не встречался» — проверку неповтора для
  // обоих профилей делает один код ниже, иначе у профилей разошёлся бы порядок.
  // Проверяющий может отвечать не сразу (К31): его исключение — «служба недоступна» — уходит вызывающему, `nonce` не расходуется.
  const r = await runAsync(compatSteps(msg, policy, deps, { ...o, legacySeenNonce: () => false }, suitesOf(deps)), deps.verifier, contentDigest);
  if (!r.ok) return r;

  const nonce = r.nonce;
  // Пустой `nonce` — отказ, а не «значение есть»: иначе одно пустое значение прошло бы сколько угодно раз.
  if (policy.requireNonce === true && (nonce === undefined || nonce === "")) {
    return { ok: false, code: "SIGNATURE_INVALID", reason: "nonce is required and empty" };
  }
  if (nonce !== undefined && nonce !== "" && (await o.seenNonce(nonce))) {
    return { ok: false, code: "SIGNATURE_REPLAY", reason: "nonce has already been used" };
  }
  return r;
}

/** Сколько осталось до снятия прежнего профиля, суток (отрицательное — срок прошёл). Для предупреждений в журнале. */
export function legacyDaysLeft(acceptLegacyUntilIso: string, nowSec: number): number {
  const until = Date.parse(acceptLegacyUntilIso);
  if (!Number.isFinite(until)) return Number.NaN;
  return Math.floor((until - nowSec * 1000) / 86_400_000);
}

/** Признак того, что сообщение подписано **новым** профилем: есть разбираемые поля подписи и это не прежний профиль. */
export function looksRfc9421(headers: Record<string, string>): boolean {
  if (looksLegacy(headers)) return false;
  try { return parseSignatures(headers).length > 0; } catch { return false; }
}
