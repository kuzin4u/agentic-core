// К31 (Г2): набор «подпись + хэш» и асинхронная пара. Второй набор здесь — условный: Ed25519 с SHA-512 под своими именами.
// Проверяется согласование набора и порядок проверок, а не криптография ГОСТ: её в ядре нет.
import { createHash, generateKeyPairSync, sign, verify, createPublicKey, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  contentDigest, ED25519_SHA256, ed25519Verifier, newEd25519Signer, signMessage, signMessageAsync, signRequest, signResponse,
  signResponseAsync, SuiteError, suiteContentDigest, verifyMessage, verifyMessageAsync, verifyRequest, verifyRequestAsync,
  verifyRequestCompat, verifyRequestCompatAsync, verifyResponseAsync,
  type AsyncSigner, type CompatOptions, type KeyRecord9421, type SignatureSuite, type SignMessage, type SignOptions, type VerifyPolicy,
} from "../src/index.js";

const NOW = 1_770_000_000;
const later = <T>(v: T): Promise<T> => new Promise((r) => setTimeout(() => r(v), 1));

const other = (): { suite: SignatureSuite; signer: AsyncSigner; key: KeyRecord9421; privateKey: KeyObject } => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pub = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  return {
    privateKey,
    suite: {
      alg: "test-sig", digestAlg: "test-hash",
      hash: (d) => later(createHash("sha512").update(d).digest()),
      verify: (k, d, s) => later(verify(null, d, createPublicKey({ key: Buffer.from(k, "base64"), format: "der", type: "spki" }), s)),
    },
    signer: { kid: "k2", alg: "test-sig", sign: (d) => later(sign(null, d, privateKey)) },
    key: { alg: "test-sig", publicKey: pub, status: "ACTIVE" },
  };
};
const body = JSON.stringify({ amount: 189000 });
const msg: SignMessage = { method: "POST", scheme: "https", authority: "pay.example", path: "/pao/v1/x", headers: { "x-agent-code": "a:1" } };
const so = (nonce = "n1"): SignOptions => ({ components: [{ name: "@method" }, { name: "@target-uri" }, { name: "content-digest" }], created: NOW, nonce, body });
const policy: VerifyPolicy = { requiredComponents: ["@method", "@target-uri", "content-digest"], skewSec: 60, requireNonce: true, body };
const ed = newEd25519Signer("k1");
const edKey: KeyRecord9421 = { alg: "ed25519", publicKey: ed.publicKey, status: "ACTIVE" };

describe("асинхронная проверка — тот же порядок, что у синхронной", () => {
  const headers = signMessage(msg, ed.signer, so());
  const cases: [string, Record<string, string>, VerifyPolicy, KeyRecord9421 | undefined, number][] = [
    ["верная", headers, policy, edKey, NOW],
    ["чужое тело", headers, { ...policy, body: "{}" }, edKey, NOW],
    ["ключ неизвестен", headers, policy, undefined, NOW],
    ["ключ отозван", headers, policy, { ...edKey, status: "REVOKED" }, NOW],
    ["чужой ключ", headers, policy, { ...edKey, publicKey: newEd25519Signer("x").publicKey }, NOW],
    ["просрочена", headers, policy, edKey, NOW + 61],
    ["алгоритм не из списка", headers, { ...policy, allowedAlgs: ["gost"] }, edKey, NOW],
    ["нет компонента", headers, { ...policy, requiredComponents: ["x-agent-code"] }, edKey, NOW],
    ["не поле подписи", { ...headers, signature: "мусор" }, policy, edKey, NOW],
    ["подписи нет", msg.headers, policy, edKey, NOW],
  ];
  it.each(cases)("%s: результат и код совпадают — и с набором по умолчанию тоже", async (_n, h, p, key, nowSec) => {
    const deps = { lookupKey: () => key, nowSec };
    const expected = verifyMessage({ ...msg, headers: h }, p, deps);
    expect(await verifyMessageAsync({ ...msg, headers: h }, p, deps)).toEqual(expected);
    const suited = await verifyMessageAsync({ ...msg, headers: h }, p, { ...deps, suites: [ED25519_SHA256] });
    expect(suited).toEqual(expected);
  });

  it("подпись без набора и с набором по умолчанию — побайтно та же, что у signMessage", async () => {
    expect(await signMessageAsync(msg, ed.signer, so())).toEqual(headers);
    expect(await signMessageAsync(msg, ed.signer, { ...so(), suite: ED25519_SHA256 })).toEqual(headers);
    expect(await suiteContentDigest(ED25519_SHA256, body)).toBe(contentDigest(body));
    expect(await suiteContentDigest(ED25519_SHA256, new Uint8Array(Buffer.from("xx" + body)).subarray(2))).toBe(contentDigest(body));
  });

  it("обещание, попавшее в синхронную проверку, — отказ, а не «истина»", () => {
    const verifier = { verify: () => Promise.resolve(true) } as unknown as typeof ed25519Verifier;
    expect(verifyMessage({ ...msg, headers }, policy, { lookupKey: () => edKey, nowSec: NOW, verifier })).toMatchObject({ ok: false, code: "SIGNATURE_INVALID" });
    const at = new Date(NOW * 1000).toISOString();
    const r = signRequest({ method: "GET", path: "/", body: "", headers: { "x-agent-code": "a", "x-timestamp": at, "x-nonce": "1" } }, ed.signer);
    expect(verifyRequest(r, () => edKey, { now: NOW * 1000, skewSec: 60, seenNonce: () => false, verifier })).toMatchObject({ ok: false });
  });
});

describe("набор «подпись + хэш»", () => {
  const o = other();
  const suites = [ED25519_SHA256, o.suite];
  const deps = (over: object = {}) => ({ lookupKey: (k: string) => (k === "k2" ? o.key : k === "k1" ? edKey : undefined), nowSec: NOW, suites, ...over });
  const check = (h: Record<string, string>, over: object = {}, p = policy) => verifyMessageAsync({ ...msg, headers: h }, p, deps(over));

  it("оба набора принимаются одной настройкой; изменённое тело — отказ", async () => {
    const h = await signMessageAsync(msg, o.signer, { ...so(), suite: o.suite });
    expect(h["content-digest"]).toMatch(/^test-hash=:/);
    expect(await check(h)).toMatchObject({ ok: true, keyid: "k2" });
    expect(await check(signMessage(msg, ed.signer, so()))).toMatchObject({ ok: true, keyid: "k1" });
    expect(await check(h, {}, { ...policy, body: "{}" })).toMatchObject({ ok: false, code: "SIGNATURE_INVALID" });
  });

  it("смешанный набор — отказ в обе стороны, и без сверки тела тоже", async () => {
    // Подпись верная, digest верный — но одного стандарта подпись, другого хэш.
    const gostSha = await signMessageAsync(msg, o.signer, so());
    expect(gostSha["content-digest"]).toMatch(/^sha-256=:/);
    const edOther = signMessage({ ...msg, headers: { ...msg.headers, "content-digest": await suiteContentDigest(o.suite, body) } }, ed.signer, so());
    const { body: _b, ...noBody } = policy;
    for (const h of [gostSha, edOther]) {
      for (const p of [policy, noBody]) expect(await check(h, {}, p)).toMatchObject({ ok: false, code: "ALG_NOT_ALLOWED" });
    }
  });

  it("второе значение в content-digest — тоже смешанный набор: ни принять, ни подписать", async () => {
    const { body: _b, ...noBody } = policy;
    const two = `${await suiteContentDigest(o.suite, body)}, ${contentDigest(body)}`;
    const m2 = { ...msg, headers: { ...msg.headers, "content-digest": two } };
    const h = await signMessageAsync(m2, o.signer, so());
    for (const p of [policy, noBody]) expect(await check(h, {}, p)).toMatchObject({ ok: false, code: "ALG_NOT_ALLOWED" });
    await expect(signMessageAsync(m2, o.signer, { ...so(), suite: o.suite })).rejects.toThrow(SuiteError);
  });

  it("наборы в вызове, который их не исполняет, — ошибка, а не молчаливый пропуск", async () => {
    const h = signMessage(msg, ed.signer, so());
    expect(() => verifyMessage({ ...msg, headers: h }, policy, deps())).toThrow(SuiteError);
    const o1 = { now: 0, skewSec: 1, suites };
    expect(() => verifyRequest({ method: "GET", path: "/", headers: {} }, () => undefined, { ...o1, seenNonce: () => false })).toThrow(SuiteError);
    await expect(verifyRequestAsync({ method: "GET", path: "/", headers: {} }, () => undefined, { ...o1, seenNonce: async () => false })).rejects.toThrow(SuiteError);
  });

  it("хэш набора пустой или не байтами — сбой набора, а не «тело не то»", async () => {
    const h = signMessage(msg, ed.signer, so());
    for (const bad of [Buffer.alloc(0), new Uint8Array(32) as Buffer]) {
      const suite: SignatureSuite = { ...ED25519_SHA256, hash: () => bad };
      await expect(check(h, { suites: [suite] })).rejects.toThrow(SuiteError);
      await expect(signMessageAsync(msg, ed.signer, { ...so(), suite })).rejects.toThrow(SuiteError);
    }
  });

  it("много подписей в сообщении: хэш тела считается один раз, а больше восьми подписей не разбираются", async () => {
    let hashed = 0;
    let verified = 0;
    const counting: SignatureSuite = { ...ED25519_SHA256, hash: (d) => (hashed++, ED25519_SHA256.hash(d)), verify: () => (verified++, false) };
    const many = (count: number): Record<string, string> => {
      const h = signMessage(msg, ed.signer, so());
      const field = (k: string) => Array.from({ length: count }, (_, i) => h[k]!.replace(/^sig1/, `s${i}`)).join(", ");
      return { ...h, "signature-input": field("signature-input"), signature: field("signature") };
    };
    expect(await check(many(8), { suites: [counting] })).toMatchObject({ ok: false, code: "SIGNATURE_INVALID" });
    expect([hashed, verified]).toEqual([1, 8]);
    expect(await check(many(9), { suites: [counting] })).toMatchObject({ ok: false, code: "SIGNATURE_MALFORMED" });
    expect([hashed, verified]).toEqual([1, 8]);
  });

  it("параметр alg не переназначает алгоритм ключа; без параметра набор берётся по ключу", async () => {
    const lying: AsyncSigner = { ...o.signer, alg: "ed25519" };
    const h = await signMessageAsync(msg, lying, so());
    expect(await check(h)).toMatchObject({ ok: false, code: "ALG_NOT_ALLOWED" });
    const omitted = await signMessageAsync(msg, o.signer, { ...so(), suite: o.suite, omitAlg: true });
    expect(await check(omitted)).toMatchObject({ ok: true });
    expect(await check(omitted, { lookupKey: () => undefined })).toMatchObject({ ok: false, code: "KEY_UNKNOWN" });
  });

  it("набора нет в перечне — отказ до обращения к проверяющему", async () => {
    const h = await signMessageAsync(msg, o.signer, { ...so(), suite: o.suite });
    let called = 0;
    const only: SignatureSuite = { ...ED25519_SHA256, verify: () => (called++, true) };
    expect(await check(h, { suites: [only] })).toMatchObject({ ok: false, code: "ALG_NOT_ALLOWED" });
    expect(called).toBe(0);
  });

  it("подписать смешанным нельзя; противоречивая настройка — ошибка сборки", async () => {
    await expect(signMessageAsync(msg, ed.signer, { ...so(), suite: o.suite })).rejects.toThrow(SuiteError);
    const withSha = { ...msg, headers: { ...msg.headers, "Content-Digest": contentDigest(body) } };
    await expect(signMessageAsync(withSha, o.signer, { ...so(), suite: o.suite })).rejects.toThrow(SuiteError);
    const h = signMessage(msg, ed.signer, so());
    for (const bad of [{ suites: [] }, { suites: [o.suite, o.suite] }, { verifier: ed25519Verifier }, { suites: [{ ...o.suite, digestAlg: "Плохо" }] }]) {
      await expect(check(h, bad)).rejects.toThrow(SuiteError);
    }
  });

  it("ответ сервера — тем же набором, с привязкой к запросу", async () => {
    const res: SignMessage = { status: 200, headers: {} };
    const ro: SignOptions = { components: [{ name: "@status" }, { name: "content-digest" }, { name: "@method", params: new Map([["req", true]]) }], created: NOW, body };
    const p: VerifyPolicy = { requiredComponents: ["@status", "content-digest"], requiredRequestBound: ["@method"], skewSec: 60, body };
    const h = await signResponseAsync(res, msg, o.signer, { ...ro, suite: o.suite });
    expect(await verifyResponseAsync({ ...res, headers: h }, msg, p, deps())).toMatchObject({ ok: true });
    expect(await verifyResponseAsync({ ...res, headers: h }, { ...msg, method: "GET" }, p, deps())).toMatchObject({ ok: false, code: "SIGNATURE_INVALID" });
    expect(await signResponseAsync(res, msg, ed.signer, ro)).toEqual(signResponse(res, msg, ed.signer, ro));
  });
});

describe("служба подписи молчит", () => {
  const down = new Error("служба недоступна");
  const failing: SignatureSuite = { ...ED25519_SHA256, verify: () => Promise.reject(down) };
  const compat: Omit<CompatOptions, "legacySeenNonce"> = { acceptLegacyUntilIso: "2099-01-01T00:00:00Z", legacySkewSec: 60 };

  it("исключение уходит вызывающему, а не превращается в «подпись неверна»; nonce не израсходован", async () => {
    const h = signMessage(msg, ed.signer, so());
    const used: string[] = [];
    const seenNonce = async (n: string): Promise<boolean> => (used.push(n), false);
    const lookupKey = () => edKey;
    await expect(verifyRequestCompatAsync({ ...msg, headers: h }, policy, { lookupKey, nowSec: NOW, suites: [failing] }, { ...compat, seenNonce })).rejects.toBe(down);
    await expect(verifyRequestCompatAsync({ ...msg, headers: h }, policy, { lookupKey, nowSec: NOW, verifier: { verify: () => Promise.reject(down) } }, { ...compat, seenNonce })).rejects.toBe(down);
    const hashDown: SignatureSuite = { ...ED25519_SHA256, hash: () => Promise.reject(down) };
    await expect(verifyMessageAsync({ ...msg, headers: h }, policy, { lookupKey, nowSec: NOW, suites: [hashDown] })).rejects.toBe(down);
    expect(used).toEqual([]);
    // Служба поднялась — то же обращение проходит.
    expect(await verifyRequestCompatAsync({ ...msg, headers: h }, policy, { lookupKey, nowSec: NOW, suites: [ED25519_SHA256] }, { ...compat, seenNonce })).toMatchObject({ ok: true, nonce: "n1" });
    expect(used).toEqual(["n1"]);
  });

  it("прежний профиль: асинхронный проверяющий, свой набор и отказ смешанному", async () => {
    const o = other();
    const at = new Date(NOW * 1000).toISOString();
    const req = { method: "POST", path: "/pao/v1/x", query: "", headers: { "x-agent-code": "a", "x-timestamp": at, "x-nonce": "7" }, body };
    const signed = signRequest(req, ed.signer);
    const m = (headers: Record<string, string>): SignMessage => ({ method: "POST", scheme: "https", authority: "h", path: req.path, query: "", headers });
    const seenNonce = async () => false;
    const run = (headers: Record<string, string>, key: KeyRecord9421, suites: SignatureSuite[]) =>
      verifyRequestCompatAsync(m(headers), { ...policy, requiredComponents: [] }, { lookupKey: () => key, nowSec: NOW, suites }, { ...compat, seenNonce });
    const sync = verifyRequestCompat(m(signed.headers), policy, { lookupKey: () => edKey, nowSec: NOW }, { ...compat, legacySeenNonce: () => false });
    expect(sync).toMatchObject({ ok: true, profile: "legacy" });
    expect(await run(signed.headers, edKey, [ED25519_SHA256])).toEqual(sync);
    const mixed = signRequest(req, { kid: "k2", alg: "test-sig", sign: (d) => sign(null, d, o.privateKey) });
    expect(await run(mixed.headers, o.key, [ED25519_SHA256, o.suite])).toMatchObject({ ok: false, code: "SIGNATURE_INVALID" });
    // Тело не передано — digest всё равно подписан, и чужой хэш отклоняется.
    const { body: _p, ...bodyless } = policy;
    expect(await verifyRequestCompatAsync(m(mixed.headers), { ...bodyless, requiredComponents: [] }, { lookupKey: () => o.key, nowSec: NOW, suites: [ED25519_SHA256, o.suite] }, { ...compat, seenNonce }))
      .toMatchObject({ ok: false, code: "SIGNATURE_INVALID" });
    expect(await verifyRequestCompatAsync(m(signed.headers), { ...bodyless, requiredComponents: [] }, { lookupKey: () => edKey, nowSec: NOW, suites: [ED25519_SHA256, o.suite] }, { ...compat, seenNonce }))
      .toMatchObject({ ok: true, profile: "legacy" });
    // Верное обращение чужим набором прежним профилем: digest поставлен заранее, signRequest его только подписывает.
    const { body: _b, ...noBody } = req;
    const suited = signRequest(
      { ...noBody, headers: { ...req.headers, "content-digest": await suiteContentDigest(o.suite, body) } },
      { kid: "k2", alg: "test-sig", sign: (d) => sign(null, d, o.privateKey) },
    );
    expect(await run(suited.headers, o.key, [ED25519_SHA256, o.suite])).toMatchObject({ ok: true, profile: "legacy" });
    expect(await run(suited.headers, o.key, [ED25519_SHA256])).toMatchObject({ ok: false, code: "SIGNATURE_INVALID" });
    // Ed25519 в перечне нет — встроенная проверка не подставляется вместо отсутствующего набора.
    expect(await run(signed.headers, edKey, [o.suite])).toMatchObject({ ok: false, code: "SIGNATURE_INVALID" });
    expect(await run(suited.headers, { ...o.key, alg: "ed25519" }, [ED25519_SHA256, o.suite])).toMatchObject({ ok: false, code: "SIGNATURE_INVALID" });
    expect(await verifyRequestAsync(signed, () => edKey, {
      now: NOW * 1000, skewSec: 60, seenNonce, verifier: { verify: (...a) => later(ed25519Verifier.verify(...a)) },
    })).toEqual({ ok: true, kid: "k1" });
    await expect(verifyRequestAsync(signed, () => edKey, { now: NOW * 1000, skewSec: 60, seenNonce, verifier: { verify: () => Promise.reject(down) } })).rejects.toBe(down);
  });
});
