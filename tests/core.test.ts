import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import {
  canonicalJson, sha256Hex, HashChainJournal, MemoryJournalStore, HoldLedger, HoldError,
  IdempotencyStore, IdempotencyConflict, newEd25519Signer, signRequest, verifyRequest, verifyRequestAsync, contentDigest, ed25519Verifier,
  Outbox, Inbox, splitMoney, AsyncMemoryIdempotencyStore,
} from "../src/index.js";
import { decodePoint, timesEight, isIdentity, isWeakEd25519 } from "../src/ed25519.js";
import { VECTOR_SECTIONS } from "./holds-vectors.js";

const V = JSON.parse(readFileSync("vectors/vectors.json", "utf8"));

describe("canonical", () => {
  it("совпадает с тестовыми векторами", () => {
    for (const v of V.canonical) {
      expect(canonicalJson(v.input)).toBe(v.canonical);
      expect(sha256Hex(canonicalJson(v.input))).toBe(v.sha256);
    }
  });

  // К12: значения вне JSON — TypeError с кодом, а не молчаливое {} или неверный JSON.
  class Point { constructor(readonly x = 1) {} }
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const cyclicArr: unknown[] = [];
  cyclicArr.push({ back: cyclicArr });
  it.each<[string, unknown, string]>([
    ["NaN", NaN, "NON_FINITE_NUMBER"],
    ["Infinity", Infinity, "NON_FINITE_NUMBER"],
    ["-Infinity в поле", { a: -Infinity }, "NON_FINITE_NUMBER"],
    ["Date", new Date(0), "NON_PLAIN_OBJECT"],
    ["Map", new Map([["a", 1]]), "NON_PLAIN_OBJECT"],
    ["Set в массиве", [new Set([1])], "NON_PLAIN_OBJECT"],
    ["экземпляр класса в поле", { p: new Point() }, "NON_PLAIN_OBJECT"],
    ["Buffer", Buffer.from("a"), "NON_PLAIN_OBJECT"],
    ["Uint8Array", new Uint8Array(1), "NON_PLAIN_OBJECT"],
    ["RegExp", /a/, "NON_PLAIN_OBJECT"],
    ["обёртка String", new String("a"), "NON_PLAIN_OBJECT"],
    ["Error", new Error("e"), "NON_PLAIN_OBJECT"],
    ["undefined", undefined, "NON_JSON_VALUE"],
    ["undefined в массиве", [undefined], "NON_JSON_VALUE"],
    ["дыра в массиве", [, 1], "NON_JSON_VALUE"],
    ["функция в поле", { f: () => 1 }, "NON_JSON_VALUE"],
    ["функция в массиве", [() => 1], "NON_JSON_VALUE"],
    ["symbol в поле", { s: Symbol("s") }, "NON_JSON_VALUE"],
    ["bigint", 1n, "NON_JSON_VALUE"],
    ["объект ссылается на себя", cyclic, "NON_JSON_VALUE"],
    ["цикл через массив", cyclicArr, "NON_JSON_VALUE"],
  ])("%s — TypeError", (_name, value, code) => {
    expect(() => canonicalJson(value)).toThrow(TypeError);
    expect(() => canonicalJson(value)).toThrow(code);
  });

  it("допускает: поле undefined пропускается, объект без прототипа, общая ссылка в разных ветвях, -0 как 0", () => {
    expect(canonicalJson({ b: undefined, a: 1 })).toBe('{"a":1}');
    const bare = Object.assign(Object.create(null) as Record<string, unknown>, { z: 1, a: [true, null, "x"] });
    expect(canonicalJson(bare)).toBe('{"a":[true,null,"x"],"z":1}');
    const shared = { v: 1 };
    expect(canonicalJson({ a: shared, b: [shared, shared] })).toBe('{"a":{"v":1},"b":[{"v":1},{"v":1}]}');
    expect(canonicalJson(JSON.parse('{"d":"2026-10-16T00:00:00.000Z"}'))).toBe('{"d":"2026-10-16T00:00:00.000Z"}');
    expect(canonicalJson(-0)).toBe("0");
  });

  it("журнал и идемпотентность отказывают на Date в payload, теле и результате (К12)", async () => {
    const j = new HashChainJournal(new MemoryJournalStore(), () => "2026-10-16T00:00:00.000Z");
    expect(() => j.append("k", "R-1", { at: new Date(0) })).toThrow("NON_PLAIN_OBJECT");
    expect(j.verify()).toEqual({ ok: true });
    expect(() => new IdempotencyStore<unknown>().run("key-1", { at: new Date(0) }, () => 1)).toThrow("NON_PLAIN_OBJECT");
    const idem = new AsyncMemoryIdempotencyStore<unknown>();
    await expect(idem.run("key-1", { a: 1 }, async () => ({ at: new Date(0) }))).rejects.toThrow("NON_PLAIN_OBJECT");
  });
});

describe("журнал с хэш-цепочкой", () => {
  const fixed = () => "2026-10-08T00:00:00.000Z";
  it("цепочка совпадает с векторами и проверяется", () => {
    const j = new HashChainJournal(new MemoryJournalStore(), fixed);
    const e1 = j.append("mandate", "MND-1", { amount_limit: 500000 });
    const e2 = j.append("mandate", "MND-2", { amount_limit: 189000 }, "MND-1");
    expect(e1.hash).toBe(V.journal[0].hash);
    expect(e2.hash).toBe(V.journal[1].hash);
    expect(j.verify()).toEqual({ ok: true });
    expect(j.extract("MND-1").map((e) => e.ref)).toEqual(["MND-1", "MND-2"]);
  });
  it("подмена задним числом обнаруживается", () => {
    const store = new MemoryJournalStore();
    const j = new HashChainJournal(store, fixed);
    j.append("mandate", "MND-1", { amount_limit: 500000 });
    j.append("mandate", "MND-2", { amount_limit: 189000 });
    (store.all() as any)[0] = { ...store.all()[0], payload: { amount_limit: 9999999 } };
    expect(j.verify()).toEqual({ ok: false, brokenAt: 1 });
  });
});

describe("векторы: разделы", () => {
  it("каждый раздел vectors.json прогоняется — неизвестный раздел красный (К20 п. 3)", () => {
    expect(Object.keys(V)).toEqual(VECTOR_SECTIONS);
  });

  // Карточка #64 (находка окна Б Платформы): README перечислял разделы вручную и ни с чем не сверялся, поэтому
  // `http_signature`, добавленный в v0.15.1, в перечень не попал. Потребитель читает именно README, и расхождение
  // обходилось ему молчаливой дырой в прогоне. Сверяется **перечень целиком**, а не наличие одного имени: проверка
  // «в тексте есть http_signature» прошла бы и тогда, когда следующий раздел снова забудут.
  it("перечень разделов в README совпадает с файлом векторов (#64)", () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    const line = readme.split("\n").find((l) => l.includes("vectors/vectors.json") && l.includes("Разделы:"));
    expect(line, "в README нет строки с перечнем разделов").toBeDefined();
    // имена разделов в строке — в обратных кавычках, в порядке перечисления
    const listed = [...line!.matchAll(/`([a-z0-9_]+)`/g)].map((m) => m[1]).filter((n) => n !== "vectors.json");
    // `version` — служебный ключ файла, а не раздел: в перечне README его нет и быть не должно
    expect(listed).toEqual(VECTOR_SECTIONS.filter((s) => s !== "version"));
  });
});

describe("удержания: резерв → закрепление → освобождение", () => {
  it("сценарий из векторов", () => {
    const L = new HoldLedger();
    const ids: Record<string, string> = {};
    for (const step of V.holds) {
      const [op, ...args] = step.op;
      try {
        if (op === "open") L.openAccount(args[0], args[1]);
        if (op === "reserve") ids[args[2]] = L.reserve(args[0], args[1], args[2], args[3] ?? null).id;
        if (op === "commit") L.commit(ids[args[0]]!, args[1], args[2] ?? false);
        if (op === "release") L.release(ids[args[0]]!);
        else if (op === "expire") L.expire(args[0]);
        else if (!["open", "reserve", "commit", "release"].includes(op)) throw new Error(`векторы holds: неизвестный шаг ${op}`);
        expect(step.error ?? null, JSON.stringify(step.op)).toBeNull();
      } catch (e) {
        expect((e as HoldError).code, JSON.stringify(step.op)).toBe(step.error);
      }
      expect(L.available("MND-1")).toEqual(step.available);
    }
  });
  const R = (amount: number) => ({ amount, currency: "RUB" });
  it("конкурентные резервы не превышают лимит ни на единицу", () => {
    const L = new HoldLedger(); L.openAccount("A", R(300000));
    let ok = 0;
    for (let i = 0; i < 20; i++) { try { L.reserve("A", R(100000), `op-${i}`); ok++; } catch { /* INSUFFICIENT */ } }
    expect(ok).toBe(3);
    expect(L.available("A")).toEqual(R(0));
  });
  it("повтор резерва с тем же ref идемпотентен, с другой суммой — конфликт", () => {
    const L = new HoldLedger(); L.openAccount("A", R(1000));
    const h1 = L.reserve("A", R(400), "r1"); const h2 = L.reserve("A", R(400), "r1");
    expect(h2.id).toBe(h1.id); expect(L.available("A")).toEqual(R(600));
    expect(() => L.reserve("A", R(500), "r1")).toThrowError(/REF_CONFLICT/);
  });
  it("повторное открытие не теряет резерв; неверная сумма — BAD_AMOUNT, код валюты — BAD_CURRENCY (К9 п. 6)", () => {
    const L = new HoldLedger(); L.openAccount("A", R(1000)); L.reserve("A", R(400), "r1");
    expect(L.openAccount("A", R(1000))).toMatchObject({ reserved: 400, currency: "RUB" });
    expect(L.available("A")).toEqual(R(600));
    for (const bad of [{ amount: -1, currency: "RUB" }, { amount: 1.5, currency: "RUB" }])
      expect(() => L.openAccount("B", bad)).toThrowError(/BAD_AMOUNT/);
    for (const cur of ["rub", "RU", "1AB"]) expect(() => L.openAccount("B", { amount: 10, currency: cur })).toThrowError(/BAD_CURRENCY/);
    expect(() => L.commit(L.get(L.reserve("A", R(1), "r3").id).id, { amount: 1, currency: "rub" })).toThrowError(/BAD_CURRENCY/);
    expect(() => L.reserve("A", { amount: 0, currency: "RUB" }, "r0")).toThrowError(/BAD_AMOUNT/);
    expect(L.get(L.reserve("A", { amount: 1, currency: "RUB" }, "r2").id).currency).toBe("RUB");
    // срок и момент — безопасные целые мс (/audit № 4): иначе RangeError, как на PG
    expect(() => L.reserve("A", R(1), "r4", 1.5)).toThrow(RangeError);
    expect(() => L.expire(NaN)).toThrow(RangeError);
  });
});

describe("идемпотентность", () => {
  it("тот же ключ и тело — повтор; другое тело — конфликт", () => {
    const S = new IdempotencyStore<number>(); let calls = 0;
    expect(S.run("k", { a: 1 }, () => ++calls)).toEqual({ result: 1, replayed: false });
    expect(S.run("k", { a: 1 }, () => ++calls)).toEqual({ result: 1, replayed: true });
    expect(() => S.run("k", { a: 2 }, () => ++calls)).toThrow(IdempotencyConflict);
    expect(calls).toBe(1);
  });
});

describe("подпись обращений", () => {
  const { signer, publicKey } = newEd25519Signer("k-1");
  const now = Date.parse("2026-10-08T08:41:12Z");
  const req = { method: "POST", path: "/pao/v1/credentials", query: "", body: '{"a":1}',
    headers: { "x-agent-code": "nspk:agent:buyref-01:v3", "x-timestamp": "2026-10-08T08:41:12Z", "x-nonce": "n1" } };
  const nonces = new Set<string>();
  const seen = (n: string) => { const s = nonces.has(n); nonces.add(n); return s; };
  const key = (status: "ACTIVE" | "REVOKED") => () => ({ alg: "ed25519", publicKey, status });
  it("подписанное проходит, повтор nonce — нет", () => {
    const s = signRequest(req, signer);
    expect(verifyRequest(s, key("ACTIVE"), { now, skewSec: 300, seenNonce: seen })).toEqual({ ok: true, kid: "k-1" });
    expect(verifyRequest(s, key("ACTIVE"), { now, skewSec: 300, seenNonce: seen }).ok).toBe(false);
  });
  it("подмена тела, просрочка и отозванный ключ отклоняются", () => {
    const s = signRequest({ ...req, headers: { ...req.headers, "x-nonce": "n2" } }, signer);
    expect(verifyRequest({ ...s, body: '{"a":2}' }, key("ACTIVE"), { now, skewSec: 300, seenNonce: () => false }).ok).toBe(false);
    expect(verifyRequest(s, key("ACTIVE"), { now: now + 3600_000, skewSec: 300, seenNonce: () => false }).ok).toBe(false);
    expect(verifyRequest(s, key("REVOKED"), { now, skewSec: 300, seenNonce: () => false })).toEqual({ ok: false, code: "AGENT_KEY_REVOKED" });
  });

  describe("тело байтами (К22)", () => {
    const sha = (b: Uint8Array) => "sha-256=:" + createHash("sha256").update(b).digest("base64") + ":";
    const opts = { now, skewSec: 300, seenNonce: () => false };
    it("строка и те же байты UTF-8 — один digest", () => {
      expect(contentDigest(new TextEncoder().encode('{"a":"ё"}'))).toBe(contentDigest('{"a":"ё"}'));
    });
    it("не UTF-8: digest от байтов, а не от строки с U+FFFD; подпись по байтам проходит, по строке — нет", () => {
      const bytes = Uint8Array.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0xff, 0xfe, 0x7d]); // {"a":<ff fe>}
      expect(contentDigest(bytes)).toBe(sha(bytes));
      expect(contentDigest(bytes)).not.toBe(contentDigest(Buffer.from(bytes).toString("utf8")));
      const s = signRequest({ ...req, body: bytes }, signer);
      expect(verifyRequest(s, key("ACTIVE"), opts)).toEqual({ ok: true, kid: "k-1" });
      expect(verifyRequest({ ...s, body: Buffer.from(bytes).toString("utf8") }, key("ACTIVE"), opts)).toEqual({ ok: false, code: "SIGNATURE_INVALID" });
    });
    it("срез subarray — digest только своих байтов, не всего .buffer", () => {
      const whole = Buffer.from('xx{"a":1}yy');
      const view = whole.subarray(2, 9);
      expect(contentDigest(view)).toBe(contentDigest('{"a":1}'));
      const u8 = new Uint8Array(whole.buffer, whole.byteOffset + 2, 7);
      expect(contentDigest(u8)).toBe(contentDigest('{"a":1}'));
      const s = signRequest({ ...req, body: view }, signer);
      expect(verifyRequest({ ...s, body: '{"a":1}' }, key("ACTIVE"), opts).ok).toBe(true);
    });
    it("BOM — часть тела: digest с BOM ≠ без BOM", () => {
      const bom = Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('{"a":1}')]);
      expect(contentDigest(bom)).toBe(sha(bom));
      expect(contentDigest(bom)).not.toBe(contentDigest('{"a":1}'));
    });
    it("verifyRequestAsync — тоже по байтам", async () => {
      const bytes = Uint8Array.from([0xc3, 0x28]);
      const s = signRequest({ ...req, body: bytes }, signer);
      await expect(verifyRequestAsync(s, key("ACTIVE"), { now, skewSec: 300, seenNonce: async () => false })).resolves.toEqual({ ok: true, kid: "k-1" });
      await expect(verifyRequestAsync({ ...s, body: Uint8Array.from([0xc3, 0x29]) }, key("ACTIVE"), { now, skewSec: 300, seenNonce: async () => false }))
        .resolves.toEqual({ ok: false, code: "SIGNATURE_INVALID" });
    });
    it("signRequest сохраняет тип запроса: строковое тело остаётся string", () => {
      const s = signRequest(req, signer);
      const body: string = s.body; // проверка типов (npm run check)
      expect(body).toBe('{"a":1}');
    });
  });
});

describe("слабые открытые ключи Ed25519 (A2 п. 5.1, расхождение 12)", () => {
  const spkiOf = (hex: string) => Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(hex, "hex")]).toString("base64");
  // Подпись «R = точка ключа, S = 0»: для нейтрали верна для любого сообщения.
  const forgedFor = (hex: string) => Buffer.concat([Buffer.from(hex, "hex"), Buffer.alloc(32)]);
  const MSG = Buffer.from("любое обращение");
  // Восемь точек малого порядка — независимый список (как блок-лист libsodium), не из кода ядра.
  const SMALL_ORDER = [
    "0100000000000000000000000000000000000000000000000000000000000000",
    "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "0000000000000000000000000000000000000000000000000000000000000000",
    "0000000000000000000000000000000000000000000000000000000000000080",
    "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
    "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
    "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
    "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
  ];
  // y = p + 3 — запись точки большого порядка (y = 3), её ловит только проверка y < p.
  const Y_P_PLUS_3 = "f0ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f";
  const NON_CANONICAL = [
    "0100000000000000000000000000000000000000000000000000000000000080", // нейтраль, x = 0 со знаковым битом
    "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff", // y = −1, x = 0 со знаковым битом
    "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", // y = p + 1
    "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", // y = p
    Y_P_PLUS_3,
  ];
  const OFF_CURVE = `02${"00".repeat(31)}`; // y = 2: у (y² − 1)/(d·y² + 1) нет квадратного корня

  it("почему: голый crypto.verify принимает подделку с ключом-нейтралью, ed25519Verifier — нет", () => {
    const pub = createPublicKey({ key: Buffer.from(spkiOf(SMALL_ORDER[0]!), "base64"), format: "der", type: "spki" });
    expect(cryptoVerify(null, MSG, pub, forgedFor(SMALL_ORDER[0]!))).toBe(true);
    expect(ed25519Verifier.verify("ed25519", spkiOf(SMALL_ORDER[0]!), MSG, forgedFor(SMALL_ORDER[0]!))).toBe(false);
  });
  it.each(SMALL_ORDER)("точка малого порядка %s — отказ", (hex) => {
    expect(ed25519Verifier.verify("ed25519", spkiOf(hex), MSG, forgedFor(hex))).toBe(false);
    expect(ed25519Verifier.verify("ed25519", spkiOf(hex), MSG, forgedFor(SMALL_ORDER[0]!))).toBe(false);
  });
  it.each(NON_CANONICAL)("неканоническая запись %s — отказ", (hex) => {
    expect(ed25519Verifier.verify("ed25519", spkiOf(hex), MSG, forgedFor(SMALL_ORDER[0]!))).toBe(false);
  });
  it("y = p + 3 отвергается, а каноническая запись той же точки (y = 3) — обычный ключ", () => {
    const y3 = `03${"00".repeat(31)}`;
    const k3 = createPublicKey({ key: Buffer.from(spkiOf(y3), "base64"), format: "der", type: "spki" });
    expect(k3.asymmetricKeyType).toBe("ed25519");
    expect(ed25519Verifier.verify("ed25519", spkiOf(Y_P_PLUS_3), MSG, forgedFor(SMALL_ORDER[0]!))).toBe(false);
    // y = 3 не слабая: отказ подделке даёт сама проверка подписи, а не разбор ключа — подпись верна только с закрытым ключом.
    expect(ed25519Verifier.verify("ed25519", spkiOf(y3), MSG, forgedFor(SMALL_ORDER[0]!))).toBe(false);
  });
  it("арифметика: [8]·B ≠ нейтраль для базовой точки, [8]·T = нейтраль для каждой точки малого порядка", () => {
    // Базовая точка B (RFC 8032 §5.1): y = 4/5, x чётный — запись 0x5866…66.
    const B = Buffer.from(`58${"66".repeat(31)}`, "hex");
    const b = decodePoint(B)!;
    expect(b[0]).toBe(15112221349535400772501151409588531511454012693041857206046113283949847762202n);
    expect(isIdentity(timesEight(b))).toBe(false);
    expect(isWeakEd25519(B)).toBe(false);
    for (const hex of SMALL_ORDER) {
      const t = decodePoint(Buffer.from(hex, "hex"));
      expect(t).not.toBeNull();
      expect(isIdentity(timesEight(t!))).toBe(true);
    }
    expect(decodePoint(Buffer.from(OFF_CURVE, "hex"))).toBeNull();
  });
  it("точка не на кривой — отказ, без исключения", () => {
    expect(ed25519Verifier.verify("ed25519", spkiOf(OFF_CURVE), MSG, forgedFor(SMALL_ORDER[0]!))).toBe(false);
  });
  it("битый DER, чужой заголовок, неканонический base64 — отказ, без исключения", () => {
    const { signer, publicKey } = newEd25519Signer("k-w");
    const sig = signer.sign(MSG);
    expect(ed25519Verifier.verify("ed25519", publicKey, MSG, sig)).toBe(true);
    const der = Buffer.from(publicKey, "base64");
    expect(ed25519Verifier.verify("ed25519", der.subarray(0, 40).toString("base64"), MSG, sig)).toBe(false);
    expect(ed25519Verifier.verify("ed25519", Buffer.concat([der, Buffer.alloc(1)]).toString("base64"), MSG, sig)).toBe(false);
    const x25519 = Buffer.from(der); x25519[8] = 0x6e; // OID 1.3.101.110 (X25519) вместо 1.3.101.112
    expect(ed25519Verifier.verify("ed25519", x25519.toString("base64"), MSG, sig)).toBe(false);
    expect(ed25519Verifier.verify("ed25519", der.toString("base64url"), MSG, sig)).toBe(false);
    expect(ed25519Verifier.verify("ed25519", publicKey.slice(0, 30) + "\n" + publicKey.slice(30), MSG, sig)).toBe(false);
    expect(ed25519Verifier.verify("ed25519", "не base64", MSG, sig)).toBe(false);
  });
  it("через verifyRequest: обращение, «подписанное» ключом-нейтралью, — SIGNATURE_INVALID", () => {
    const forger = { kid: "k-0", alg: "ed25519", sign: () => forgedFor(SMALL_ORDER[0]!) };
    const s = signRequest({ method: "GET", path: "/pao/v1/agent", query: "", body: "",
      headers: { "x-agent-code": "nspk:agent:x:v1", "x-timestamp": "2026-10-08T08:41:12Z", "x-nonce": "w1" } }, forger);
    const lookup = () => ({ alg: "ed25519", publicKey: spkiOf(SMALL_ORDER[0]!), status: "ACTIVE" as const });
    expect(verifyRequest(s, lookup, { now: Date.parse("2026-10-08T08:41:12Z"), skewSec: 300, seenNonce: () => false }))
      .toEqual({ ok: false, code: "SIGNATURE_INVALID" });
  });
});

describe("события", () => {
  it("повтор доставки до успеха; получатель обрабатывает один раз", async () => {
    const O = new Outbox(8); const I = new Inbox(); let fails = 2, handled = 0;
    O.enqueue({ event_id: "e1", type: "operation.settled", at: "", data: {} }, 0);
    const send = async (e: any) => { if (fails-- > 0) return false; I.handle(e, () => handled++); return true; };
    let t = 0;
    for (let i = 0; i < 5 && O.pending(); i++) { await O.flush(t, send); t += 60_000; }
    expect(O.pending()).toBe(0);
    expect(I.handle({ event_id: "e1", type: "", at: "", data: {} }, () => handled++)).toBe(false);
    expect(handled).toBe(1);
  });
});

describe("деньги", () => {
  it("распределение без потери единицы", () => {
    const parts = splitMoney({ amount: 100001, currency: "RUB" }, [1, 1, 1]);
    expect(parts.reduce((a, b) => a + b.amount, 0)).toBe(100001);
  });
});
