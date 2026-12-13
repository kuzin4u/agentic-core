import { describe, it, expect } from "vitest";
import { createPublicKey } from "node:crypto";
import {
  signatureBase9421, signMessage, verifyMessage, parseSignatures,
  type SignMessage, type ComponentId,
} from "../src/http-signatures.js";
import { newEd25519Signer } from "../src/signing.js";
import type { SfBare } from "../src/sf.js";

/** Эталоны RFC 9421, приложение B и § 2.4. Значения перенесены из текста RFC
 *  (www.rfc-editor.org/rfc/rfc9421.txt) с разворотом переносов по RFC 8792 (`\` на конце — склейка без пробела).
 *  Ничего не додумано: сверка побайтная, расхождение в один байт красит тест.
 *
 *  **Закрытого ключа эталона здесь нет намеренно.** RFC публикует и закрытый ключ `test-key-ed25519`, и им можно было бы
 *  воспроизвести саму подпись (ed25519 детерминирован), но запись закрытого ключа в репозиторий блокирует `guard.py`,
 *  и страж не ослабляется. Побайтность доказывается иначе и не слабее: **опубликованная подпись проверяется открытым
 *  ключом по основе, которую собрал наш код** — разойдись основа хоть на байт, проверка не прошла бы. */

// B.1.4, открытая часть test-key-ed25519 (закрытая часть не хранится — см. выше)
const ED25519_PUBLIC_PEM = [
  "-----BEGIN PUBLIC KEY-----",
  "MCowBQYDK2VwAyEAJrQLj5P/89iXES9+vFgrIy29clF9CC/oPPsw3c5D0bs=",
  "-----END PUBLIC KEY-----",
].join("\n");
const ED25519_PUBLIC_SPKI_B64 =
  createPublicKey(ED25519_PUBLIC_PEM).export({ type: "spki", format: "der" }).toString("base64");

const REQ_CONTENT_DIGEST =
  "sha-512=:WZDPaVn/7XgHaAy8pmojAkGWoRx2UFChF41A2svX+TaPm+AbwAgBWnrIiYllu7BNNyealdVLvRwEmTHWXvJwew==:";
const RES_503_CONTENT_DIGEST =
  "sha-512=:0Y6iCBzGg5rZtoXS95Ijz03mslf6KAMCloESHObfwnHJDbkkWWQz6PhhU9kxsTbARtY2PTBOzq24uJFpHsMuAg==:";

/** test-request из приложения B.2. */
const testRequest = (): SignMessage => ({
  method: "POST",
  scheme: "https",
  authority: "example.com",
  path: "/foo",
  query: "param=Value&Pet=dog",
  headers: {
    "host": "example.com",
    "date": "Tue, 20 Apr 2021 02:07:55 GMT",
    "content-type": "application/json",
    "content-digest": REQ_CONTENT_DIGEST,
    "content-length": "18",
  },
});

const CREATED_B2 = 1618884473;
const reqParam = new Map<string, SfBare>([["req", true]]);

const B26_COMPONENTS: ComponentId[] = [
  { name: "date" }, { name: "@method" }, { name: "@path" },
  { name: "@authority" }, { name: "content-type" }, { name: "content-length" },
];
const B26_SIGNATURE_INPUT =
  'sig-b26=("date" "@method" "@path" "@authority" "content-type" "content-length")'
  + ';created=1618884473;keyid="test-key-ed25519"';
const B26_SIGNATURE =
  "wqcAqbmYJ2ji2glfAMaRy4gruYYnx2nEFN2HN6jrnDnQCK1u02Gb04v9EDgwUPiu4A0w6vuQv5lIp5WPpBKRCw==";
const B26_BASE = [
  '"date": Tue, 20 Apr 2021 02:07:55 GMT',
  '"@method": POST',
  '"@path": /foo',
  '"@authority": example.com',
  '"content-type": application/json',
  '"content-length": 18',
  '"@signature-params": ("date" "@method" "@path" "@authority" "content-type" "content-length")'
    + ';created=1618884473;keyid="test-key-ed25519"',
].join("\n");

const vectorKey = (status: "ACTIVE" | "REVOKED" = "ACTIVE") => (kid: string) =>
  kid === "test-key-ed25519" ? { alg: "ed25519", publicKey: ED25519_PUBLIC_SPKI_B64, status } : undefined;

const withB26 = (over: Partial<SignMessage> = {}, headersOver: Record<string, string> = {}): SignMessage => {
  const m = testRequest();
  return {
    ...m, ...over,
    headers: { ...m.headers, "signature-input": B26_SIGNATURE_INPUT, "signature": `sig-b26=:${B26_SIGNATURE}:`, ...headersOver },
  };
};

describe("RFC 9421 B.2.6: запрос, подписанный ed25519", () => {
  it("основа подписи совпадает с эталоном побайтно", () => {
    const base = signatureBase9421(testRequest(), B26_COMPONENTS, { created: CREATED_B2, keyid: "test-key-ed25519" });
    expect(base).toBe(B26_BASE);
    expect(Buffer.from(base, "utf8")).toEqual(Buffer.from(B26_BASE, "utf8"));
  });

  it("опубликованная подпись проверяется по нашей основе — значит основа побайтна и на уровне подписи", () => {
    const r = verifyMessage(withB26(), { requiredComponents: ["@method", "@path"], skewSec: 10, requireCreated: false },
      { lookupKey: vectorKey(), nowSec: CREATED_B2 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.label).toBe("sig-b26");
      expect(r.keyid).toBe("test-key-ed25519");
      expect(r.params.alg).toBeUndefined(); // в эталоне alg не указан: берётся из записи ключа
    }
  });

  it("наша сборка Signature-Input для того же состава совпадает с эталонной строкой", () => {
    const { signer } = newEd25519Signer("test-key-ed25519");
    const headers = signMessage(testRequest(), signer, {
      components: B26_COMPONENTS, created: CREATED_B2, label: "sig-b26", omitAlg: true,
    });
    expect(headers["signature-input"]).toBe(B26_SIGNATURE_INPUT);
  });

  it("подмена любого подписанного поля ломает эталонную подпись", () => {
    const deps = { lookupKey: vectorKey(), nowSec: CREATED_B2 };
    const cases: Array<[string, SignMessage]> = [
      ["путь", withB26({ path: "/bar" })],
      ["метод", withB26({ method: "GET" })],
      ["узел", withB26({ authority: "evil.example" })],
      ["дата", withB26({}, { date: "Tue, 20 Apr 2021 02:07:56 GMT" })],
      ["тип содержимого", withB26({}, { "content-type": "text/plain" })],
      ["длина", withB26({}, { "content-length": "19" })],
    ];
    for (const [what, msg] of cases) {
      const r = verifyMessage(msg, { requiredComponents: [], skewSec: 10, requireCreated: false }, deps);
      expect(r.ok, `подмена: ${what}`).toBe(false);
      if (!r.ok) expect(r.code, `подмена: ${what}`).toBe("SIGNATURE_INVALID");
    }
  });

  it("лишний параметр подписи меняет основу — отказ", () => {
    const msg = withB26({}, { "signature-input": B26_SIGNATURE_INPUT + ';tag="forged"' });
    const r = verifyMessage(msg, { requiredComponents: [], skewSec: 10, requireCreated: false },
      { lookupKey: vectorKey(), nowSec: CREATED_B2 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("SIGNATURE_INVALID");
  });

  /** Найдено красным тестом, а не рассуждением: кириллица в значении параметра — не «подделка подписи»,
   *  а негодное структурированное поле (RFC 9651 § 3.3.3: строка — только ASCII 0x20–0x7E).
   *  Коды отличаются намеренно: SIGNATURE_MALFORMED разбирается как «отправитель прислал не то поле»,
   *  SIGNATURE_INVALID — как «поле то, но подпись не сходится», и это разные разговоры со стороной. */
  it("не-ASCII в значении параметра — SIGNATURE_MALFORMED, а не SIGNATURE_INVALID", () => {
    const msg = withB26({}, { "signature-input": B26_SIGNATURE_INPUT + ';tag="подделка"' });
    const r = verifyMessage(msg, { requiredComponents: [], skewSec: 10, requireCreated: false },
      { lookupKey: vectorKey(), nowSec: CREATED_B2 });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe("SIGNATURE_MALFORMED");
      expect(r.reason).toMatch(/SF_PARSE/);
    }
  });

  it("убранный из списка компонент меняет основу — отказ (подпись прикрывает свой же состав)", () => {
    const shortened = B26_SIGNATURE_INPUT.replace(' "content-length"', "");
    const r = verifyMessage(withB26({}, { "signature-input": shortened }),
      { requiredComponents: [], skewSec: 10, requireCreated: false },
      { lookupKey: vectorKey(), nowSec: CREATED_B2 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("SIGNATURE_INVALID");
  });

  it("отозванный ключ эталона — KEY_REVOKED, а не SIGNATURE_INVALID", () => {
    const r = verifyMessage(withB26(), { requiredComponents: [], skewSec: 10, requireCreated: false },
      { lookupKey: vectorKey("REVOKED"), nowSec: CREATED_B2 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("KEY_REVOKED");
  });

  it("просроченный expires и повтор nonce отвергаются на эталонном сообщении", () => {
    const { signer, publicKey } = newEd25519Signer("test-key-ed25519");
    const headers = signMessage(testRequest(), signer, {
      components: B26_COMPONENTS, created: CREATED_B2, expiresInSec: 60, nonce: "n-vector", omitAlg: true,
    });
    const msg = { ...testRequest(), headers: { ...testRequest().headers, ...headers } };
    const key = () => ({ alg: "ed25519", publicKey, status: "ACTIVE" as const });

    const late = verifyMessage(msg, { requiredComponents: [], skewSec: 10_000 },
      { lookupKey: key, nowSec: CREATED_B2 + 61 });
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.code).toBe("SIGNATURE_EXPIRED");

    const seen = new Set<string>();
    const deps = { lookupKey: key, nowSec: CREATED_B2, seenNonce: (n: string) => { const was = seen.has(n); seen.add(n); return was; } };
    expect(verifyMessage(msg, { requiredComponents: [], skewSec: 10, requireNonce: true }, deps).ok).toBe(true);
    const again = verifyMessage(msg, { requiredComponents: [], skewSec: 10, requireNonce: true }, deps);
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe("SIGNATURE_REPLAY");
  });
});

describe("RFC 9421 B.2.2: основа с @query-param и tag", () => {
  it("совпадает с эталоном побайтно, включая имя параметра запроса", () => {
    const base = signatureBase9421(
      testRequest(),
      [
        { name: "@authority" },
        { name: "content-digest" },
        { name: "@query-param", params: new Map<string, SfBare>([["name", "Pet"]]) },
      ],
      { created: CREATED_B2, keyid: "test-key-rsa-pss", tag: "header-example" },
    );
    expect(base).toBe([
      '"@authority": example.com',
      `"content-digest": ${REQ_CONTENT_DIGEST}`,
      '"@query-param";name="Pet": dog',
      '"@signature-params": ("@authority" "content-digest" "@query-param";name="Pet")'
        + ';created=1618884473;keyid="test-key-rsa-pss";tag="header-example"',
    ].join("\n"));
  });
});

describe("RFC 9421 § 2.4: основа подписи ответа с привязкой ;req", () => {
  const response = (): SignMessage => ({
    status: 503,
    headers: {
      "date": "Tue, 20 Apr 2021 02:07:56 GMT",
      "content-type": "application/json",
      "content-length": "62",
      "content-digest": RES_503_CONTENT_DIGEST,
    },
    related: testRequest(),
  });

  it("совпадает с эталоном побайтно", () => {
    const base = signatureBase9421(
      response(),
      [
        { name: "@status" }, { name: "content-digest" }, { name: "content-type" },
        { name: "@authority", params: reqParam }, { name: "@method", params: reqParam },
        { name: "@path", params: reqParam }, { name: "content-digest", params: reqParam },
      ],
      { created: 1618884479, keyid: "test-key-ecc-p256" },
    );
    expect(base).toBe([
      '"@status": 503',
      `"content-digest": ${RES_503_CONTENT_DIGEST}`,
      '"content-type": application/json',
      '"@authority";req: example.com',
      '"@method";req: POST',
      '"@path";req: /foo',
      `"content-digest";req: ${REQ_CONTENT_DIGEST}`,
      '"@signature-params": ("@status" "content-digest" "content-type" "@authority";req "@method";req'
        + ' "@path";req "content-digest";req);created=1618884479;keyid="test-key-ecc-p256"',
    ].join("\n"));
  });

  it("эталонный Signature-Input разбирается: метка reqres, семь компонентов, четыре с ;req", () => {
    const parsed = parseSignatures({
      "signature-input": 'reqres=("@status" "content-digest" "content-type" "@authority";req "@method";req'
        + ' "@path";req "content-digest";req);created=1618884479;keyid="test-key-ecc-p256"',
      "signature": "reqres=:dMT/A/76ehrdBTD/2Xx8QuKV6FoyzEP/I9hdzKN8LQJLNgzU4W767HK05rx1i8meNQQgQPgQp8wq2ive3tV5Ag==:",
    });
    expect(parsed).toHaveLength(1);
    const p = parsed[0]!;
    expect(p.label).toBe("reqres");
    expect(p.components).toHaveLength(7);
    expect(p.components.filter((c) => c.params?.get("req") === true)).toHaveLength(4);
    expect(p.params.keyid).toBe("test-key-ecc-p256");
    expect(p.params.created).toBe(1618884479);
    expect(p.signature).toHaveLength(64); // подпись P-256 — 64 байта
  });
});
