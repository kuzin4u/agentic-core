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

import { verifyRequest, type HttpLike } from "./signing.js";
import {
  verifyMessage, parseSignatures,
  type SignMessage, type VerifyPolicy, type VerifyDeps, type Verify9421Result, type Verify9421Code,
} from "./http-signatures.js";

export type CompatCode = Verify9421Code | "LEGACY_PROFILE_EXPIRED";

export type CompatResult =
  | { ok: true; profile: "rfc9421"; label: string; keyid: string }
  | { ok: true; profile: "legacy"; keyid: string }
  | { ok: false; code: CompatCode; reason: string };

export interface CompatOptions {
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
  const legacy = looksLegacy(msg.headers);
  if (!legacy) {
    const r: Verify9421Result = verifyMessage(msg, policy, deps);
    return r.ok
      ? { ok: true, profile: "rfc9421", label: r.label, keyid: r.keyid }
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
  const r = verifyRequest(req, (kid) => deps.lookupKey(kid), {
    now: deps.nowSec * 1000,
    skewSec: o.legacySkewSec,
    seenNonce: o.legacySeenNonce,
    ...(deps.verifier ? { verifier: deps.verifier } : {}),
  });
  if (r.ok) return { ok: true, profile: "legacy", keyid: r.kid };
  return r.code === "AGENT_KEY_REVOKED"
    ? { ok: false, code: "KEY_REVOKED", reason: "key is revoked (previous profile)" }
    : { ok: false, code: "SIGNATURE_INVALID", reason: "signature does not verify (previous profile)" };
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
