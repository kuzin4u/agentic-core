// Контрольные примеры ГОСТ (К31): ГОСТ Р 34.10-2012 (256 бит) и «Стрибог-256» по ГОСТ Р 34.11-2012.
//
// Сам пакет ГОСТ не считает, поэтому примеры делает и проверяет служба подписи `agentic-crypto`:
//   AGENTIC_CRYPTO_URL=http://127.0.0.1:<порт> node vectors/gost.mjs          — проверить готовый vectors/gost.json
//   AGENTIC_CRYPTO_URL=http://127.0.0.1:<порт> node vectors/gost.mjs --write  — составить заново
// Подпись ГОСТ каждый раз новая, поэтому заново составленный файл отличается, оставаясь верным. Закрытого ключа в примерах
// нет: он живёт в памяти службы и исчезает вместе с ней.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { canonicalJson } from "../dist/src/index.js";

const FILE = fileURLToPath(new URL("./gost.json", import.meta.url));
const SIG = "gost3410-2012-256";
const HASH = "gost3411-2012-256";
const url = process.env.AGENTIC_CRYPTO_URL;
if (!url) throw new Error("AGENTIC_CRYPTO_URL не задан");

const call = async (path, body) => {
  const r = await fetch(new URL(path, url), body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return r.json();
};
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
const hash = async (text) => Buffer.from((await call("/v1/hash", { alg: HASH, data: b64(text) })).hash, "base64");
const verify = async (public_key, text, signature) => (await call("/v1/verify", { alg: SIG, public_key, data: b64(text), signature })).valid;

async function build() {
  const { kid, public_key } = (await call("/v1/keys")).keys[0];
  const at = "2026-12-24T00:00:00.000Z";
  // Первые две строки — сообщения контрольных примеров RFC 6986 (10.1); третья — не ASCII.
  const texts = ["", "012345678901234567890123456789012345678901234567890123456789012", canonicalJson(["я", { z: null, "ю": [1, 2] }])];
  const hashes = [];
  for (const input of texts) hashes.push({ input, hash: (await hash(input)).toString("hex") });

  const chain = "mandates:client-42";
  const genesis = (await hash("core_journal:" + chain)).toString("hex");
  const entries = [];
  for (const e of [
    { kind: "mandate", ref: "MND-1", parent_ref: null, payload: { amount_limit: 500000 } },
    { kind: "mandate", ref: "MND-2", parent_ref: "MND-1", payload: { amount_limit: 189000 } },
  ]) {
    const base = { seq: entries.length + 1, at, ...e, prev_hash: entries.at(-1)?.hash ?? genesis };
    entries.push({ ...base, hash: (await hash(canonicalJson(base))).toString("hex") });
  }

  const body = canonicalJson({ amount: 189000, currency: "RUB" });
  const digest = `${HASH}=:${(await hash(body)).toString("base64")}:`;
  const created = Date.parse(at) / 1000;
  const params = `("@method" "@target-uri" "x-agent-code" "content-digest");created=${created};nonce="n-gost-1";keyid="${kid}";alg="${SIG}"`;
  const base = [
    '"@method": POST', '"@target-uri": https://platform.example/pao/v1/orders', '"x-agent-code": nspk:agent:buyref-01:v3',
    `"content-digest": ${digest}`, `"@signature-params": ${params}`,
  ].join("\n");
  const { signature } = await call("/v1/sign", { kid, alg: SIG, data: b64(base) });
  return {
    why: "ГОСТ Р 34.10-2012 (256), набор параметров CryptoPro-A; подпись s‖r, 64 байта; хэш — порядок байтов RFC 6986. Закрытого ключа в файле нет.",
    suite: { alg: SIG, digest_alg: HASH },
    key: { kid, public_key },
    hashes,
    journal: { chain, genesis, entries },
    http_message: {
      request: { method: "POST", scheme: "https", authority: "platform.example", path: "/pao/v1/orders", agent_code: "nspk:agent:buyref-01:v3", body },
      created, nonce: "n-gost-1", content_digest: digest, signature_base: base,
      signature_input: `sig1=${params}`, signature: `sig1=:${signature}:`,
    },
  };
}

/** Каждое число файла пересчитано службой; подпись проверена, а испорченная — отвергнута. */
async function check(v) {
  const same = (what, a, b) => { if (a !== b) throw new Error(`${what}: ${a} ≠ ${b}`); };
  const { hash: kidHash } = await call("/v1/hash", { alg: HASH, data: v.key.public_key });
  same("kid", v.key.kid, Buffer.from(kidHash, "base64").toString("base64url"));
  for (const h of v.hashes) same(`хэш «${h.input}»`, h.hash, (await hash(h.input)).toString("hex"));
  let prev = (await hash("core_journal:" + v.journal.chain)).toString("hex");
  same("начало цепочки", v.journal.genesis, prev);
  for (const { hash: h, ...rest } of v.journal.entries) {
    same(`prev_hash ${rest.seq}`, rest.prev_hash, prev);
    same(`запись ${rest.seq}`, h, (await hash(canonicalJson(rest))).toString("hex"));
    prev = h;
  }
  const m = v.http_message;
  same("content-digest", m.content_digest, `${HASH}=:${(await hash(m.request.body)).toString("base64")}:`);
  const sig = /^sig1=:(.+):$/.exec(m.signature)[1];
  same("подпись", await verify(v.key.public_key, m.signature_base, sig), true);
  same("испорченная подпись", await verify(v.key.public_key, m.signature_base + " ", sig), false);
}

const write = process.argv.includes("--write");
const vectors = write ? await build() : JSON.parse(readFileSync(FILE, "utf8"));
await check(vectors);
if (write) writeFileSync(FILE, JSON.stringify(vectors, null, 2) + "\n");
console.log(`vectors/gost.json: ${write ? "составлен и " : ""}проверен службой, хэшей ${vectors.hashes.length}, записей журнала ${vectors.journal.entries.length}, подписей 1`);
