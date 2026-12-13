import { describe, it, expect } from "vitest";
import {
  signatureBase9421, signatureParamsValue, parseSignatures, signMessage, verifyMessage,
  type SignMessage, type ComponentId,
} from "../src/http-signatures.js";
import { parseDictionary, serializeBare, SfParseError, SfToken, isInnerList } from "../src/sf.js";
import { newEd25519Signer, contentDigest } from "../src/signing.js";

const NOW = 1_765_000_000; // секунды Unix, фиксированные: время в тестах — параметр, а не часы машины

function reqMsg(body = '{"a":1}'): SignMessage {
  return {
    method: "post",
    scheme: "https",
    authority: "Platform.Example",
    path: "/pao/v1/orders",
    query: "trace=1",
    headers: { "content-type": "application/json", "content-digest": contentDigest(body) },
  };
}

describe("RFC 9651: разбор структурированных полей", () => {
  it("словарь с внутренними списками и параметрами, порядок ключей сохранён", () => {
    const d = parseDictionary('sig-b=("@method" "@path");created=1;keyid="k", other=("x");alg="ed25519"');
    expect([...d.keys()]).toEqual(["sig-b", "other"]);
    const m = d.get("sig-b")!;
    expect(isInnerList(m)).toBe(true);
    if (!isInnerList(m)) return;
    expect(m.items.map((i) => i.value)).toEqual(["@method", "@path"]);
    expect(m.params.get("created")).toBe(1);
    expect(m.params.get("keyid")).toBe("k");
  });

  it("параметры компонента разбираются (;req, ;name)", () => {
    const d = parseDictionary('s=("@status" "content-digest";req "@query-param";name="q")');
    const m = d.get("s")!;
    if (!isInnerList(m)) throw new Error("ожидался внутренний список");
    expect(m.items[1]!.params.get("req")).toBe(true);
    expect(m.items[2]!.params.get("name")).toBe("q");
  });

  it("последовательность байтов и метка разбираются по-разному", () => {
    const d = parseDictionary("a=:AQID:, b=ed25519");
    const a = d.get("a")!;
    const b = d.get("b")!;
    if (isInnerList(a) || isInnerList(b)) throw new Error("ожидались элементы");
    expect(Buffer.from(a.value as Uint8Array)).toEqual(Buffer.from([1, 2, 3]));
    expect(b.value).toBeInstanceOf(SfToken);
    expect(String(b.value)).toBe("ed25519");
  });

  it("мусор в конце и незакрытые скобки — ошибка, а не молчаливый разбор", () => {
    expect(() => parseDictionary('a=("x") мусор')).toThrow(SfParseError);
    expect(() => parseDictionary('a=("x"')).toThrow(SfParseError);
    expect(() => parseDictionary("a=:не-base64:")).toThrow(SfParseError);
  });

  it("сериализация строки экранирует кавычку и обратную косую", () => {
    expect(serializeBare('a"b\\c')).toBe('"a\\"b\\\\c"');
  });
});

describe("RFC 9421 § 2.5: основа подписи", () => {
  it("последняя строка — @signature-params, и она включает параметры", () => {
    const comps: ComponentId[] = [{ name: "@method" }, { name: "@path" }];
    const base = signatureBase9421(reqMsg(), comps, { created: NOW, keyid: "k1", alg: "ed25519" });
    const lines = base.split("\n");
    expect(lines[0]).toBe('"@method": POST');
    expect(lines[1]).toBe('"@path": /pao/v1/orders');
    expect(lines[2]).toBe('"@signature-params": ("@method" "@path");created=1765000000;keyid="k1";alg="ed25519"');
    expect(base.endsWith("\n")).toBe(false);
  });

  it("@target-uri, @authority и @query собираются по правилам § 2.2", () => {
    const base = signatureBase9421(
      reqMsg(), [{ name: "@target-uri" }, { name: "@authority" }, { name: "@query" }], { created: NOW },
    );
    expect(base.split("\n")[0]).toBe('"@target-uri": https://platform.example/pao/v1/orders?trace=1');
    expect(base.split("\n")[1]).toBe('"@authority": platform.example');
    expect(base.split("\n")[2]).toBe('"@query": ?trace=1');
  });

  it("повтор компонента и неизвестный компонент — отказ", () => {
    expect(() => signatureBase9421(reqMsg(), [{ name: "@method" }, { name: "@method" }], { created: NOW }))
      .toThrow(/DUPLICATE_COMPONENT/);
    expect(() => signatureBase9421(reqMsg(), [{ name: "@nope" }], { created: NOW }))
      .toThrow(/UNKNOWN_COMPONENT/);
    expect(() => signatureBase9421(reqMsg(), [{ name: "x-absent" }], { created: NOW }))
      .toThrow(/MISSING_COMPONENT x-absent/);
  });

  it("значение @signature-params собирается в порядке RFC, а не в порядке объекта", () => {
    const v = signatureParamsValue([{ name: "@method" }], { alg: "ed25519", keyid: "k", created: NOW, nonce: "n1" });
    expect(v).toBe('("@method");created=1765000000;nonce="n1";keyid="k";alg="ed25519"');
  });
});

describe("RFC 9421: подпись и проверка обращения", () => {
  const comps: ComponentId[] = [{ name: "@method" }, { name: "@target-uri" }, { name: "content-digest" }];

  function signed(body = '{"a":1}', over: Partial<Parameters<typeof signMessage>[2]> = {}) {
    const { signer, publicKey } = newEd25519Signer("agent-key-1");
    const msg = reqMsg(body);
    const headers = signMessage(msg, signer, { components: comps, created: NOW, nonce: "n-1", body, ...over });
    return { msg: { ...msg, headers }, publicKey, signer };
  }

  const keyOf = (publicKey: string, status: "ACTIVE" | "REVOKED" = "ACTIVE") =>
    (keyid: string) => (keyid === "agent-key-1" ? { alg: "ed25519", publicKey, status } : undefined);

  it("своя подпись проверяется, keyid и состав возвращаются", () => {
    const { msg, publicKey } = signed();
    const r = verifyMessage(msg, { requiredComponents: ["@method", "content-digest"], skewSec: 300, allowedAlgs: ["ed25519"] },
      { lookupKey: keyOf(publicKey), nowSec: NOW });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.keyid).toBe("agent-key-1");
    expect(r.label).toBe("sig1");
    expect(r.params.nonce).toBe("n-1");
  });

  it("метка может быть любой и параметры в любом порядке — чужая корректная подпись принимается", () => {
    const { msg, publicKey } = signed('{"a":1}', { label: "nspk-dar" });
    // переставляем параметры в Signature-Input так, как их может прислать чужая реализация
    const si = msg.headers["signature-input"]!;
    const reordered = si.replace(/;created=(\d+);nonce="([^"]+)";keyid="([^"]+)";alg="([^"]+)"/,
      ';alg="$4";keyid="$3";created=$1;nonce="$2"');
    expect(reordered).not.toBe(si);
    const r = verifyMessage({ ...msg, headers: { ...msg.headers, "signature-input": reordered } },
      { requiredComponents: ["@method"], skewSec: 300 }, { lookupKey: keyOf(publicKey), nowSec: NOW });
    // порядок параметров меняет основу подписи — проверка обязана отказать, но по подписи, а не по метке
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("SIGNATURE_INVALID");

    // а та же подпись с нетронутым полем и меткой `nspk-dar` принимается
    const ok = verifyMessage(msg, { requiredComponents: ["@method"], skewSec: 300 },
      { lookupKey: keyOf(publicKey), nowSec: NOW });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.label).toBe("nspk-dar");
  });

  it("подмена подписанного поля — отказ SIGNATURE_INVALID", () => {
    const { msg, publicKey } = signed();
    const tampered = { ...msg, path: "/pao/v1/orders-evil" };
    const r = verifyMessage(tampered, { requiredComponents: ["@method"], skewSec: 300 },
      { lookupKey: keyOf(publicKey), nowSec: NOW });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("SIGNATURE_INVALID");
  });

  it("тело не сходится с content-digest — отказ", () => {
    const { msg, publicKey } = signed();
    const r = verifyMessage(msg, { requiredComponents: ["@method"], skewSec: 300, body: '{"a":2}' },
      { lookupKey: keyOf(publicKey), nowSec: NOW });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/content-digest/);
  });

  it("обязательный компонент не подписан — COMPONENT_MISSING", () => {
    const { msg, publicKey } = signed();
    const r = verifyMessage(msg, { requiredComponents: ["x-agent-code"], skewSec: 300 },
      { lookupKey: keyOf(publicKey), nowSec: NOW });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("COMPONENT_MISSING");
  });

  it("просроченный expires и устаревший created — SIGNATURE_EXPIRED", () => {
    const { msg, publicKey } = signed('{"a":1}', { expiresInSec: 60 });
    const late = verifyMessage(msg, { requiredComponents: [], skewSec: 10_000 },
      { lookupKey: keyOf(publicKey), nowSec: NOW + 61 });
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.code).toBe("SIGNATURE_EXPIRED");

    const skew = verifyMessage(msg, { requiredComponents: [], skewSec: 5 },
      { lookupKey: keyOf(publicKey), nowSec: NOW + 600 });
    expect(skew.ok).toBe(false);
    if (!skew.ok) expect(skew.code).toBe("SIGNATURE_EXPIRED");
  });

  it("повтор nonce — SIGNATURE_REPLAY, и только после проверки подписи", () => {
    const { msg, publicKey } = signed();
    const seen = new Set<string>();
    const deps = { lookupKey: keyOf(publicKey), nowSec: NOW, seenNonce: (n: string) => { const was = seen.has(n); seen.add(n); return was; } };
    const first = verifyMessage(msg, { requiredComponents: [], skewSec: 300, requireNonce: true }, deps);
    expect(first.ok).toBe(true);
    const second = verifyMessage(msg, { requiredComponents: [], skewSec: 300, requireNonce: true }, deps);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.code).toBe("SIGNATURE_REPLAY");

    // чужая подпись с неизвестным ключом nonce в хранилище не кладёт
    const sizeBefore = seen.size;
    verifyMessage(msg, { requiredComponents: [], skewSec: 300 }, { ...deps, lookupKey: () => undefined });
    expect(seen.size).toBe(sizeBefore);
  });

  it("алгоритм вне списка, неизвестный и отозванный ключ — разные коды", () => {
    const { msg, publicKey } = signed();
    const alg = verifyMessage(msg, { requiredComponents: [], skewSec: 300, allowedAlgs: ["rsa-pss-sha512"] },
      { lookupKey: keyOf(publicKey), nowSec: NOW });
    expect(alg.ok).toBe(false);
    if (!alg.ok) expect(alg.code).toBe("ALG_NOT_ALLOWED");

    const unknown = verifyMessage(msg, { requiredComponents: [], skewSec: 300 },
      { lookupKey: () => undefined, nowSec: NOW });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.code).toBe("KEY_UNKNOWN");

    const revoked = verifyMessage(msg, { requiredComponents: [], skewSec: 300 },
      { lookupKey: keyOf(publicKey, "REVOKED"), nowSec: NOW });
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) expect(revoked.code).toBe("KEY_REVOKED");
  });

  it("несколько подписей в сообщении: принимается та, что подходит под условия", () => {
    const { signer: s1, publicKey: p1 } = newEd25519Signer("agent-key-1");
    const body = '{"a":1}';
    const base = reqMsg(body);
    const h1 = signMessage(base, s1, { components: comps, created: NOW, body, label: "theirs" });
    const h2 = signMessage(base, s1, { components: comps, created: NOW, body, label: "ours", tag: "pao" });
    const headers = {
      ...base.headers,
      "signature-input": `${h1["signature-input"]}, ${h2["signature-input"]}`,
      "signature": `${h1["signature"]}, ${h2["signature"]}`,
    };
    const parsed = parseSignatures(headers);
    expect(parsed.map((p) => p.label)).toEqual(["theirs", "ours"]);
    const r = verifyMessage({ ...base, headers }, { requiredComponents: [], skewSec: 300, tag: "pao" },
      { lookupKey: (k) => (k === "agent-key-1" ? { alg: "ed25519", publicKey: p1, status: "ACTIVE" } : undefined), nowSec: NOW });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.label).toBe("ours");
  });

  it("сообщение без заголовков подписи — SIGNATURE_MALFORMED, а не исключение", () => {
    const r = verifyMessage(reqMsg(), { requiredComponents: [], skewSec: 300 },
      { lookupKey: () => undefined, nowSec: NOW });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("SIGNATURE_MALFORMED");
  });
});
