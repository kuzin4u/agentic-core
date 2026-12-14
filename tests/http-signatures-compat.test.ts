import { describe, it, expect } from "vitest";
import {
  verifyRequestCompat, looksLegacy, looksRfc9421, legacyDaysLeft,
} from "../src/http-signatures-compat.js";
import { signMessage, DEFAULT_REQUEST_COMPONENTS, type SignMessage } from "../src/http-signatures.js";
import { signRequest, newEd25519Signer, contentDigest, type HttpLike } from "../src/signing.js";

const NOW_SEC = 1_765_000_000;
const NOW_ISO = new Date(NOW_SEC * 1000).toISOString();
const UNTIL = "2027-03-01T00:00:00Z"; // дата снятия прежнего профиля — настройка, а не константа

const body = '{"a":1}';

/** Сообщение прежнего профиля: заголовки x-timestamp / x-nonce, метка sig1, состав DEFAULT_COMPONENTS. */
function legacyMsg(signer: ReturnType<typeof newEd25519Signer>["signer"]): HttpLike & SignMessage {
  const req: HttpLike = {
    method: "POST",
    path: "/pao/v1/orders",
    query: "trace=1",
    headers: {
      "x-agent-code": "AG-1",
      "x-timestamp": NOW_ISO.slice(0, 19) + "Z",
      "x-nonce": "legacy-nonce-1",
    },
    body,
  };
  const signed = signRequest(req, signer);
  return { ...signed, headers: signed.headers } as HttpLike & SignMessage;
}

/** Сообщение нового профиля. */
function modernMsg(signer: ReturnType<typeof newEd25519Signer>["signer"]): SignMessage {
  const msg: SignMessage = {
    method: "POST", scheme: "https", authority: "platform.example",
    path: "/pao/v1/orders", query: "trace=1",
    headers: { "content-digest": contentDigest(body) },
  };
  const headers = signMessage(msg, signer, {
    components: DEFAULT_REQUEST_COMPONENTS, created: NOW_SEC, nonce: "modern-nonce-1", body,
  });
  return { ...msg, headers };
}

describe("ПД4: переходный режим проверки подписи", () => {
  const { signer, publicKey } = newEd25519Signer("agent-key-1");
  const key = () => ({ alg: "ed25519", publicKey, status: "ACTIVE" as const });
  const opts = (overrides: Partial<Parameters<typeof verifyRequestCompat>[3]> = {}) => ({
    acceptLegacyUntilIso: UNTIL,
    legacySkewSec: 300,
    legacySeenNonce: () => false,
    ...overrides,
  });

  it("признаки профилей различают сообщения, а не угадывают", () => {
    expect(looksLegacy(legacyMsg(signer).headers)).toBe(true);
    expect(looksRfc9421(legacyMsg(signer).headers)).toBe(false);
    expect(looksLegacy(modernMsg(signer).headers)).toBe(false);
    expect(looksRfc9421(modernMsg(signer).headers)).toBe(true);
    expect(looksLegacy({})).toBe(false);
    expect(looksRfc9421({})).toBe(false);
  });

  it("новый профиль принимается и помечается rfc9421", () => {
    const r = verifyRequestCompat(modernMsg(signer),
      { requiredComponents: ["@method", "content-digest"], skewSec: 300, body },
      { lookupKey: key, nowSec: NOW_SEC }, opts());
    expect(r.ok).toBe(true);
    if (r.ok) { expect(r.profile).toBe("rfc9421"); expect(r.keyid).toBe("agent-key-1"); }
  });

  it("прежний профиль принимается до даты снятия и помечается legacy", () => {
    const r = verifyRequestCompat(legacyMsg(signer),
      { requiredComponents: [], skewSec: 300, body },
      { lookupKey: key, nowSec: NOW_SEC }, opts());
    expect(r.ok).toBe(true);
    if (r.ok) { expect(r.profile).toBe("legacy"); expect(r.keyid).toBe("agent-key-1"); }
  });

  it("после даты снятия прежний профиль отвергается своим кодом, а не «подпись не сходится»", () => {
    const after = Math.floor(Date.parse(UNTIL) / 1000) + 1;
    const r = verifyRequestCompat(legacyMsg(signer),
      { requiredComponents: [], skewSec: 300, body },
      { lookupKey: key, nowSec: after }, opts());
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe("LEGACY_PROFILE_EXPIRED");
      expect(r.reason).toContain(UNTIL);
    }
  });

  it("негодная дата снятия — отказ, а не бессрочный приём прежнего профиля (fail-closed)", () => {
    const r = verifyRequestCompat(legacyMsg(signer),
      { requiredComponents: [], skewSec: 300, body },
      { lookupKey: key, nowSec: NOW_SEC }, opts({ acceptLegacyUntilIso: "не дата" }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("LEGACY_PROFILE_EXPIRED");
  });

  it("подделка по новому профилю не «дотягивается» прежним: разобранная подпись, которая не сошлась, — отказ", () => {
    const msg = modernMsg(signer);
    const tampered = { ...msg, path: "/pao/v1/evil" };
    const r = verifyRequestCompat(tampered, { requiredComponents: [], skewSec: 300 },
      { lookupKey: key, nowSec: NOW_SEC }, opts());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("SIGNATURE_INVALID");
  });

  it("подмена поля в прежнем профиле тоже отвергается", () => {
    const m = legacyMsg(signer);
    const r = verifyRequestCompat({ ...m, path: "/pao/v1/evil" },
      { requiredComponents: [], skewSec: 300, body },
      { lookupKey: key, nowSec: NOW_SEC }, opts());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("SIGNATURE_INVALID");
  });

  it("повтор nonce прежнего профиля отвергается своим хранилищем", () => {
    const seen = new Set<string>();
    const legacySeenNonce = (n: string) => { const was = seen.has(n); seen.add(n); return was; };
    const m = legacyMsg(signer);
    const first = verifyRequestCompat(m, { requiredComponents: [], skewSec: 300, body },
      { lookupKey: key, nowSec: NOW_SEC }, opts({ legacySeenNonce }));
    expect(first.ok).toBe(true);
    const second = verifyRequestCompat(m, { requiredComponents: [], skewSec: 300, body },
      { lookupKey: key, nowSec: NOW_SEC }, opts({ legacySeenNonce }));
    expect(second.ok).toBe(false);
  });

  it("отозванный ключ в прежнем профиле даёт KEY_REVOKED, а не SIGNATURE_INVALID", () => {
    const r = verifyRequestCompat(legacyMsg(signer), { requiredComponents: [], skewSec: 300, body },
      { lookupKey: () => ({ alg: "ed25519", publicKey, status: "REVOKED" }), nowSec: NOW_SEC }, opts());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("KEY_REVOKED");
  });

  it("срок до снятия считается в сутках и отрицателен после даты", () => {
    expect(legacyDaysLeft(UNTIL, NOW_SEC)).toBeGreaterThan(0);
    expect(legacyDaysLeft(UNTIL, Math.floor(Date.parse(UNTIL) / 1000) + 86_400)).toBeLessThan(0);
    expect(Number.isNaN(legacyDaysLeft("не дата", NOW_SEC))).toBe(true);
  });

  it("подписывать прежним профилем модуль не умеет — наружу выходит только проверка", async () => {
    const mod = await import("../src/http-signatures-compat.js");
    const names = Object.keys(mod).sort();
    // Смысл проверки — не точный перечень, а то, что переходный модуль **не даёт подписывать** прежним профилем:
    // иначе он продлевал бы жизнь профилю, который снимается. Перечень сверяется на отсутствие всего, что
    // подписывает; новые имена проверки и настройки добавляться могут (ПД5.1 добавил два), подписывающие — нет.
    expect(names.filter((n) => /^sign/i.test(n))).toEqual([]);
    expect(names).toEqual([
      "DEFAULT_ACCEPT_LEGACY_UNTIL", "legacyDaysLeft", "looksLegacy", "looksRfc9421",
      "verifyRequestCompat", "verifyRequestCompatAsync",
    ]);
    // И каждое имя — либо проверка, либо признак профиля, либо значение настройки.
    for (const n of names) expect(n).toMatch(/^(verify|looks|legacy|DEFAULT_)/);
  });
});
