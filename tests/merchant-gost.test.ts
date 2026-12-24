// К32: продавец проверяет подпись агента по ГОСТ и полный профиль RFC 9421. Криптографии ГОСТ в пакете нет: набор здесь —
// заменитель на отпечатках. Настоящие числа — `vectors/gost.json`: пример составлен службой подписи.
import { createHash, randomBytes, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  AsyncMemoryNonceStore, signMessage, signMessageAsync, signRequest, SuiteError,
  type AsyncSigner, type HttpLike, type SignatureSuite, type Signer,
} from "../src/index.js";
import {
  gostJwkSpki, MerchantAgentVerifier, parseAgentJwks, parseAgentJwksWithGost, type GostAgentJwk, type MerchantVerifierOptions,
} from "../src/merchant/index.js";
import { agentKey } from "./merchant-keys.js";

const T0 = 1_800_000_000_000;
const A = "nspk:agent:a:v1";
const B = "nspk:agent:b:v1";
const streebog = (d: Uint8Array): Buffer => createHash("sha512").update("стрибог").update(d).digest().subarray(0, 32);
const gostSign = (spki: string, d: Buffer): Buffer => createHash("sha512").update(spki).update(d).digest();

/** Служба проверки: считает обращения, умеет молчать. */
const service = () => {
  const s = {
    down: false, calls: 0,
    suite: {
      alg: "gost3410-2012-256", digestAlg: "gost3411-2012-256",
      hash: async (d) => (s.call(), streebog(d)),
      verify: async (spki, d, sig) => (s.call(), gostSign(spki, d).equals(sig)),
    } as SignatureSuite,
    call(): void {
      s.calls++;
      if (s.down) throw new Error("служба молчит");
    },
  };
  return s;
};

function gostKey(agent_code = A, nbf = 1_700_000_000, exp = 1_900_000_000) {
  const form = { kty: "EC", crv: "G01-256A", x: randomBytes(32).toString("base64url"), y: randomBytes(32).toString("base64url"), alg: "GS256", use: "sig", agent_code, nbf, exp } as const;
  const spki = gostJwkSpki({ ...form, kid: "" });
  const jwk: GostAgentJwk = { ...form, kid: streebog(Buffer.from(spki, "base64")).toString("base64url") };
  const signer: Signer = { kid: jwk.kid, alg: "gost3410-2012-256", sign: (d) => gostSign(spki, d) };
  return { jwk, spki, signer };
}
const edKey = (agent = A) => {
  const k = agentKey(agent);
  return { jwk: k.jwk, signer: { kid: k.jwk.kid, alg: "ed25519", sign: (d: Buffer) => sign(null, d, k.privateKey) } as Signer };
};
type Key = { jwk: { kid: string; agent_code: string }; signer: Signer };

const PACKAGE = JSON.stringify({
  credential_ref: "crd_1", kind: "SBP", payload: { account_link_ref: "aln_1" },
  aoi: { indicator: true, agent_code: A, mandate_id: "mnd_1" }, cart_mandate_id: "mnd_1", order_ref: "ORD-1",
});
let seq = 0;
interface CallOptions { agent?: string; body?: string; nonce?: string; suite?: SignatureSuite; label?: string }
/** Обращение полным профилем — так подписывают агенты с ПД5.1. */
async function call(k: Key, o: CallOptions = {}): Promise<HttpLike> {
  const body = o.body ?? PACKAGE;
  const message = { method: "POST", scheme: "https", authority: "shop.example", path: "/pay", headers: { host: "shop.example", "x-agent-code": o.agent ?? k.jwk.agent_code } };
  const options = {
    components: ["@method", "@target-uri", "x-agent-code", "content-digest"].map((name) => ({ name })), body,
    nonce: o.nonce ?? `n-${++seq}`, created: T0 / 1000, ...(o.label ? { label: o.label } : {}),
  };
  const headers = o.suite ? await signMessageAsync(message, k.signer as AsyncSigner, { ...options, suite: o.suite }) : signMessage(message, k.signer, options);
  return { method: "POST", path: "/pay", headers: { ...message.headers, ...headers }, body };
}
/** Обращение прежним профилем. */
const legacy = (k: Key): HttpLike => signRequest({
  method: "POST", path: "/pay", query: "", body: PACKAGE,
  headers: { "x-agent-code": k.jwk.agent_code, "x-timestamp": new Date(T0).toISOString(), "x-nonce": `n-${++seq}` },
}, k.signer);

function shop(keys: unknown[], o: Partial<MerchantVerifierOptions> = {}, now = () => T0) {
  return new MerchantAgentVerifier(async () => ({ body: { keys } }), {
    skewSec: 30, nonces: new AsyncMemoryNonceStore({ retainMs: 60_000, skewSec: 30, now }), now, ...o,
  });
}
const refused = (code: string) => ({ kind: "refused", code });

describe("продавец: полный профиль RFC 9421", () => {
  it("Ed25519 полным профилем принят, повтор и чужое тело — нет; прежний профиль принимается как раньше", async () => {
    const k = edKey();
    const v = shop([k.jwk]);
    const req = await call(k);
    expect(await v.verify(req)).toEqual({ kind: "agent", agentCode: A, kid: k.jwk.kid });
    expect(await v.verify(req)).toEqual(refused("SIGNATURE_INVALID"));
    expect(await v.verify({ ...(await call(k)), body: PACKAGE.replace("ORD-1", "ORD-2") })).toEqual(refused("SIGNATURE_INVALID"));
    expect(await v.verify(legacy(k))).toMatchObject({ kind: "agent" });
  });

  it("неизвестный ключ, чужой код агента, без keyid, неразбираемое поле — отказ своим кодом", async () => {
    const [k, other] = [edKey(), edKey(B)];
    const v = shop([k.jwk]);
    expect(await v.verify(await call(other))).toEqual(refused("KEY_UNKNOWN"));
    expect(await v.verify(await call(k, { agent: B }))).toEqual(refused("AGENT_MISMATCH"));
    const req = await call(k);
    const field = (x: string): HttpLike => ({ ...req, headers: { ...req.headers, "signature-input": x } });
    expect(await v.verify(field(req.headers["signature-input"]!.replace(/;keyid="[^"]+"/, "")))).toEqual(refused("SIGNATURE_INVALID"));
    expect(await v.verify(field("sig1=(((")) ).toEqual(refused("SIGNATURE_INVALID"));
  });

  it("подпись другой сети рядом не мешает и не решает; подписей больше восьми — отказ", async () => {
    const [k, foreign] = [edKey(), edKey(B)];
    const v = shop([k.jwk, foreign.jwk]);
    const both = async (first: Key, second: Key): Promise<HttpLike> => {
      const [one, two] = [await call(first, { agent: A, label: "one" }), await call(second, { agent: A, label: "two" })];
      const join = (n: string): string => `${one.headers[n]}, ${two.headers[n]}`;
      return { ...one, headers: { ...one.headers, "signature-input": join("signature-input"), signature: join("signature") } };
    };
    expect(await v.verify(await both(foreign, k))).toEqual({ kind: "agent", agentCode: A, kid: k.jwk.kid });
    // Обе подписи верны, но ключи — агента B, а назвался отправитель агентом A.
    expect(await v.verify(await both(foreign, foreign))).toEqual(refused("AGENT_MISMATCH"));
    const req = await call(k);
    const times = (n: string, count: number): string => Array.from({ length: count }, (_, i) => req.headers[n]!.replace(/^sig1/, `s${i}`)).join(", ");
    const many = (count: number): HttpLike => ({ ...req, headers: { ...req.headers, "signature-input": times("signature-input", count), signature: times("signature", count) } });
    expect(await v.verify(many(9))).toEqual(refused("SIGNATURE_INVALID"));
    expect(await v.verify(many(8))).toMatchObject({ kind: "agent" });
  });
});

describe("продавец: подпись агента по ГОСТ (К32)", () => {
  const joined = async (one: HttpLike, two: HttpLike): Promise<HttpLike> => {
    const join = (n: string): string => `${one.headers[n]}, ${two.headers[n]}`;
    return { ...one, headers: { ...one.headers, "signature-input": join("signature-input"), signature: join("signature") } };
  };

  it("двойная подпись одного агента: второй раз не проходит ни в другом порядке, ни одной из двух", async () => {
    const [g, e] = [gostKey(), edKey()];
    const v = shop([g.jwk, e.jwk], { gost: service().suite });
    const [one, two] = [await call(e, { label: "one" }), await call(g, { label: "two" })];
    expect(await v.verify(await joined(one, two))).toEqual({ kind: "agent", agentCode: A, kid: e.jwk.kid });
    for (const again of [await joined(one, two), await joined(two, one), one, two]) expect(await v.verify(again)).toEqual(refused("SIGNATURE_INVALID"));
  });

  it("вид подписи не отвечает виду ключа — отказ, служба не спрошена", async () => {
    const s = service();
    const [g, e] = [gostKey(), edKey(B)];
    const v = shop([g.jwk, e.jwk], { gost: s.suite });
    expect(await v.verify(await call({ jwk: e.jwk, signer: { ...g.signer, kid: e.jwk.kid } }))).toEqual(refused("SIGNATURE_INVALID"));
    expect(s.calls).toBe(0);
    expect(await v.verify(await call({ jwk: g.jwk, signer: { ...e.signer, kid: g.jwk.kid } }))).toEqual(refused("SIGNATURE_INVALID"));
    expect(s.calls, "только сверка kid").toBe(1);
  });

  it("смена ключа: истёкший рядом с действующим не мешает; новый ключ рядом с чужим — каталог перечитан", async () => {
    const [old, fresh, foreign] = [gostKey(A, 1_700_000_000, T0 / 1000), gostKey(), edKey(B)];
    const v = shop([old.jwk, fresh.jwk], { gost: service().suite });
    expect(await v.verify(await joined(await call(old, { label: "one" }), await call(fresh, { label: "two" })))).toMatchObject({ kid: fresh.jwk.kid });

    let t = T0;
    const keys: unknown[] = [foreign.jwk];
    const w = new MerchantAgentVerifier(async () => ({ body: { keys } }), {
      skewSec: 60, nonces: new AsyncMemoryNonceStore({ retainMs: 120_000, skewSec: 60, now: () => t }), now: () => t, gost: service().suite,
    });
    await w.verify(await call(foreign));
    keys.push(fresh.jwk);
    t += 31_000;
    const both = await joined(await call(foreign, { agent: A, label: "one" }), await call(fresh, { label: "two" }));
    expect(await w.verify(both)).toMatchObject({ kid: fresh.jwk.kid });
    expect(w.catalog().fetches).toBe(2);
  });

  it("пакет оплаты принят; изменённый пакет, чужой ключ и повтор — отказ", async () => {
    const s = service();
    const [k, other] = [gostKey(), gostKey(B)];
    const v = shop([k.jwk, other.jwk], { gost: s.suite });
    const req = await call(k);
    expect(await v.verifyPackage(req)).toMatchObject({ kind: "package", agentCode: A, kid: k.jwk.kid, package: { order_ref: "ORD-1" } });
    expect(await v.verifyPackage(req)).toEqual(refused("SIGNATURE_INVALID"));
    expect(await v.verifyPackage({ ...(await call(k)), body: PACKAGE.replace("ORD-1", "ORD-2") })).toEqual(refused("SIGNATURE_INVALID"));
    expect(await v.verifyPackage(await call(other, { agent: A }))).toEqual(refused("AGENT_MISMATCH"));
    // Подписал ключ B, а назван ключ A.
    const forged = await call({ jwk: k.jwk, signer: { ...other.signer, kid: k.jwk.kid } });
    expect(await v.verifyPackage(forged)).toEqual(refused("SIGNATURE_INVALID"));
    expect(await v.verify(legacy(k))).toMatchObject({ kind: "agent" });
  });

  it("без набора ГОСТ каталог читается как раньше: ключ пропущен, агент неизвестен; Ed25519 рядом работает в обоих случаях", async () => {
    const [g, e] = [gostKey(), edKey(B)];
    const plain = shop([g.jwk, e.jwk]);
    expect(await plain.verify(await call(g))).toEqual(refused("KEY_UNKNOWN"));
    expect(plain.catalog()).toMatchObject({ keys: 1, skipped: 1 });
    const s = service();
    const v = shop([g.jwk, e.jwk], { gost: s.suite });
    expect(await v.verify(await call(e))).toMatchObject({ kind: "agent", agentCode: B });
    expect(s.calls, "ключу Ed25519 служба не нужна").toBe(0);
    expect(v.catalog()).toMatchObject({ keys: 2, skipped: 0 });
  });

  it("хэш тела: по умолчанию SHA-256, как в протоколе; suite — только хэш набора, смешанный отклонён", async () => {
    const s = service();
    const k = gostKey();
    const e = edKey(B);
    const now = shop([k.jwk, e.jwk], { gost: s.suite });
    const later = shop([k.jwk, e.jwk], { gost: s.suite, gostDigest: "suite" });
    expect(await now.verify(await call(k, { suite: s.suite }))).toEqual(refused("SIGNATURE_INVALID"));
    expect(await later.verify(await call(k, { suite: s.suite }))).toMatchObject({ kind: "agent" });
    expect(await later.verify(await call(k))).toEqual(refused("SIGNATURE_INVALID"));
    expect(await later.verify(await call(e))).toMatchObject({ kind: "agent", agentCode: B });
  });

  it("служба молчит — исключение, а не отказ агенту; nonce цел: то же обращение потом принято", async () => {
    for (const warm of [false, true]) {
      const s = service();
      const k = gostKey();
      const v = shop([k.jwk], { gost: s.suite });
      if (warm) await v.verify(await call(k));
      const req = await call(k);
      s.down = true;
      await expect(v.verify(req)).rejects.toThrow("служба молчит");
      s.down = false;
      expect(await v.verify(req)).toMatchObject({ kind: "agent" });
    }
  });

  it("kid не от этого ключа — неизвестный ключ; верный сверяется один раз; негодный ответ хэша — ошибка набора", async () => {
    const s = service();
    const [k, other] = [gostKey(), gostKey()];
    const fake = { jwk: { ...k.jwk, kid: other.jwk.kid }, signer: { ...k.signer, kid: other.jwk.kid } };
    const deceived = shop([fake.jwk], { gost: s.suite });
    // Дважды: отвергнутый ключ не должен запомниться как сверенный.
    for (let i = 0; i < 2; i++) expect(await deceived.verify(await call(fake))).toEqual(refused("KEY_UNKNOWN"));
    const v = shop([k.jwk], { gost: s.suite });
    s.calls = 0;
    await v.verify(await call(k));
    expect(s.calls).toBe(2);
    await v.verify(await call(k));
    expect(s.calls).toBe(3);
    const broken = shop([k.jwk], { gost: { ...s.suite, hash: async () => Buffer.alloc(0) } });
    await expect(broken.verify(await call(k))).rejects.toThrow(SuiteError);
  });

  it("срок ключа ГОСТ проверяется до обращения к службе", async () => {
    const s = service();
    const k = gostKey(A, 1_700_000_000, T0 / 1000);
    expect(await shop([k.jwk], { gost: s.suite }).verify(await call(k))).toEqual(refused("KEY_EXPIRED"));
    expect(s.calls).toBe(0);
  });

  it("противоречивая настройка — ошибка сборки", () => {
    const { suite } = service();
    const ok = { verify: () => true };
    for (const o of [
      { gost: suite, verifier: ok }, { gost: { ...suite, alg: "ed25519" } }, { gostDigest: "suite" as const },
      { gost: suite, gostDigest: "gost" as never },
      { gost: { ...suite, digestAlg: "ГОСТ" }, gostDigest: "suite" as const },
    ]) expect(() => shop([], o)).toThrow(SuiteError);
  });
});

describe("каталог с ключами ГОСТ", () => {
  it("ключ не по форме пропускается; прежний разбор ключей ГОСТ не видит", () => {
    const { jwk } = gostKey();
    const bad: Record<string, unknown>[] = [
      { kty: "OKP" }, { crv: "G12-256A" }, { crv: "P-256" }, { alg: "ES256" }, { use: "enc" }, { x: undefined }, { y: undefined },
      { y: randomBytes(31).toString("base64url") }, { x: `${jwk.x}=` }, { kid: "x" }, { agent_code: "" }, { nbf: jwk.exp }, { exp: "1" },
    ].map((o) => ({ ...jwk, ...o }));
    const r = parseAgentJwksWithGost({ keys: [...bad, jwk] })!;
    expect([[...r.keys.values()], r.skipped]).toEqual([[jwk], bad.length]);
    expect(parseAgentJwks({ keys: [jwk] })).toEqual({ keys: new Map(), skipped: 1 });
    for (const body of [null, [], {}, { keys: {} }]) expect(parseAgentJwksWithGost(body)).toBeNull();
  });

  it("один kid у ключа ГОСТ и у ключа Ed25519 — пропущены оба", () => {
    const e = edKey();
    const { jwk } = gostKey();
    expect(parseAgentJwksWithGost({ keys: [e.jwk, { ...jwk, kid: e.jwk.kid }] })).toEqual({ keys: new Map(), skipped: 2 });
  });

  it("контрольный пример: координаты дают ровно открытый ключ службы", () => {
    const { key } = JSON.parse(readFileSync("vectors/gost.json", "utf8")) as { key: { kid: string; public_key: string } };
    const point = Buffer.from(key.public_key, "base64").subarray(-64);
    const { jwk } = gostKey();
    expect(gostJwkSpki({ ...jwk, x: point.subarray(0, 32).toString("base64url"), y: point.subarray(32).toString("base64url") })).toBe(key.public_key);
    // Младшим байтом вперёд и в порядке x, y: только так точка лежит на кривой КриптоПро-A (y² = x³ − 3x + 166).
    const number = (b: Buffer): bigint => BigInt(`0x${Buffer.from(b).reverse().toString("hex")}`);
    const [x, y, p] = [number(point.subarray(0, 32)), number(point.subarray(32)), 2n ** 256n - 617n];
    expect((x ** 3n - 3n * x + 166n) % p).toBe(y ** 2n % p);
  });
});
