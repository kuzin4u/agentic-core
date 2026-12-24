// К31: контрольные примеры ГОСТ. Криптографии ГОСТ в пакете нет, поэтому набор здесь отвечает **по таблице примеров**: на
// незнакомые данные — ошибка, а не «не сошлось». Так проверяется всё, за что отвечает ядро: что именно хэшируется и
// подписывается, какими байтами и в каком порядке. Сами числа проверяет служба подписи: `node vectors/gost.mjs`.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  AsyncHashChainJournal, AsyncMemoryJournalStore, chainGenesisWith, ED25519_SHA256, signMessageAsync, suiteContentDigest,
  suiteJournalHash, verifyMessageAsync,
  type AsyncSigner, type JournalEntry, type KeyRecord9421, type SignatureSuite, type SignMessage, type VerifyPolicy,
} from "../src/index.js";

const V = JSON.parse(readFileSync("vectors/gost.json", "utf8")) as {
  suite: { alg: string; digest_alg: string };
  key: { kid: string; public_key: string };
  hashes: { input: string; hash: string }[];
  journal: { chain: string; genesis: string; entries: JournalEntry[] };
  http_message: {
    request: { method: string; scheme: string; authority: string; path: string; agent_code: string; body: string };
    created: number; nonce: string; content_digest: string; signature_base: string; signature_input: string; signature: string;
  };
};
const M = V.http_message;
const signature = Buffer.from(/^sig1=:(.+):$/.exec(M.signature)![1]!, "base64");

const table = new Map<string, string>(V.hashes.map((h) => [h.input, h.hash]));
table.set("core_journal:" + V.journal.chain, V.journal.genesis);
table.set(M.request.body, Buffer.from(/=:(.+):$/.exec(M.content_digest)![1]!, "base64").toString("hex"));
const seen: string[] = [];
const suite: SignatureSuite = {
  alg: V.suite.alg, digestAlg: V.suite.digest_alg,
  hash: async (d) => {
    const hex = table.get(d.toString("utf8"));
    if (hex === undefined) throw new Error(`нет в примерах: ${d.toString("utf8")}`);
    return Buffer.from(hex, "hex");
  },
  verify: async (publicKey, data, sig) => {
    seen.push(data.toString("utf8"));
    return publicKey === V.key.public_key && data.toString("utf8") === M.signature_base && sig.equals(signature);
  },
};
const msg = (headers: Record<string, string>): SignMessage => ({
  method: M.request.method, scheme: M.request.scheme, authority: M.request.authority, path: M.request.path,
  headers: { "x-agent-code": M.request.agent_code, ...headers },
});
const policy: VerifyPolicy = { requiredComponents: ["@method", "@target-uri", "x-agent-code", "content-digest"], skewSec: 60, requireNonce: true, body: M.request.body };
const key: KeyRecord9421 = { alg: V.suite.alg, publicKey: V.key.public_key, status: "ACTIVE" };
const deps = { lookupKey: (k: string) => (k === V.key.kid ? key : undefined), nowSec: M.created, suites: [ED25519_SHA256, suite] };
const received = { "content-digest": M.content_digest, "signature-input": M.signature_input, signature: M.signature };

describe("контрольные примеры ГОСТ", () => {
  it("форма: подпись 64 байта, хэш 32 байта, kid 43 знака; закрытого ключа в файле нет", () => {
    expect(signature).toHaveLength(64);
    for (const h of table.values()) expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(V.key.kid).toMatch(/^[\w-]{43}$/);
    expect(Object.keys(V.key).sort()).toEqual(["kid", "public_key"]);
  });

  it("подпись сообщения: ядро даёт подписанту ровно основу из примера и собирает те же заголовки", async () => {
    const bases: string[] = [];
    const signer: AsyncSigner = { kid: V.key.kid, alg: V.suite.alg, sign: async (d) => (bases.push(d.toString("utf8")), signature) };
    const h = await signMessageAsync(msg({}), signer, {
      components: [{ name: "@method" }, { name: "@target-uri" }, { name: "x-agent-code" }, { name: "content-digest" }],
      created: M.created, nonce: M.nonce, body: M.request.body, suite,
    });
    expect(bases).toEqual([M.signature_base]);
    expect(h).toMatchObject(received);
    expect(await suiteContentDigest(suite, M.request.body)).toBe(M.content_digest);
  });

  it("проверка сообщения: пример принят; чужой хэш тела и чужой ключ — отказ", async () => {
    seen.length = 0;
    expect(await verifyMessageAsync(msg(received), policy, deps)).toMatchObject({ ok: true, keyid: V.key.kid });
    expect(seen).toEqual([M.signature_base]);
    const mixed = { ...received, "content-digest": await suiteContentDigest(ED25519_SHA256, M.request.body) };
    expect(await verifyMessageAsync(msg(mixed), policy, deps)).toMatchObject({ ok: false, code: "ALG_NOT_ALLOWED" });
    expect(await verifyMessageAsync(msg(received), policy, { ...deps, lookupKey: () => ({ ...key, publicKey: "чужой" }) })).toMatchObject({ ok: false, code: "SIGNATURE_INVALID" });
  });

  it("журнал: те же записи и начало цепочки, что в примере", async () => {
    const hash = suiteJournalHash(suite);
    expect(await chainGenesisWith(hash, V.journal.chain)).toBe(V.journal.genesis);
    // Хэш записи считается от её канонического текста: таблица пополняется им из самих примеров.
    const { canonicalJson } = await import("../src/index.js");
    for (const { hash: h, ...rest } of V.journal.entries) table.set(canonicalJson(rest), h);
    const j = new AsyncHashChainJournal(new AsyncMemoryJournalStore(V.journal.genesis, hash.alg), () => V.journal.entries[0]!.at, 5, hash);
    for (const e of V.journal.entries) expect(await j.append(e.kind, e.ref, e.payload, e.parent_ref)).toEqual(e);
    expect(await j.verify()).toEqual({ ok: true });
  });
});
