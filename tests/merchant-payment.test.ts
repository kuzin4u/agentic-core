// К33: приём агентской оплаты одним вызовом — порядок отказов, один захват заказа, деньги только из заказа магазина.
import { sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AsyncMemoryNonceStore, signMessage, type HttpLike } from "../src/index.js";
import { checkDiagRegistry } from "../src/diag/index.js";
import { acceptPayment, MERCHANT_DIAG, MERCHANT_DIAG_CODES, MERCHANT_PAYMENT_DIAG, MerchantAgentVerifier, refusalReply, type MerchantPaymentCode, type PayableOrder } from "../src/merchant/index.js";
import { agentKey } from "./merchant-keys.js";

const T0 = 1_800_000_000_000;
const A = "nspk:agent:a:v1";
const B = "nspk:agent:b:v1";
const [a, b] = [agentKey(A), agentKey(B)];

const ORDER: PayableOrder = { order_ref: "ORD-1", agent_code: A, cart_mandate_id: "mnd_1", amount: 120_000, currency: "RUB" };
const PACKAGE = {
  credential_ref: "crd_1", kind: "CARD", payload: { token_ref: "tok_1", cryptogram: "cg_1" },
  aoi: { indicator: true, agent_code: A, mandate_id: "mnd_1" }, cart_mandate_id: "mnd_1", order_ref: "ORD-1",
};
let seq = 0;
function call(body: unknown = PACKAGE, key = a): HttpLike {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const msg = { method: "POST", scheme: "https", authority: "shop.example", path: "/orders/ORD-1/payment", headers: { host: "shop.example", "x-agent-code": key.jwk.agent_code } };
  const headers = signMessage(msg, { kid: key.jwk.kid, alg: "ed25519", sign: (d) => sign(null, d, key.privateKey) }, {
    components: ["@method", "@target-uri", "x-agent-code", "content-digest"].map((name) => ({ name })), body: text, nonce: `n-${++seq}`, created: T0 / 1000,
  });
  return { method: "POST", path: msg.path, headers: { ...msg.headers, ...headers }, body: text };
}

/** Магазин: заказ в памяти, захват — одной синхронной командой. */
function shop(order: PayableOrder | undefined = ORDER, catalog: () => unknown = () => ({ keys: [a.jwk, b.jwk] })) {
  const now = () => T0;
  const verifier = new MerchantAgentVerifier(async () => ({ body: catalog() }), { skewSec: 30, now, nonces: new AsyncMemoryNonceStore({ retainMs: 60_000, skewSec: 30, now }) });
  const s = { free: true, found: 0, claimed: 0, pay: (req: HttpLike) => acceptPayment(verifier, req, {
    find: async () => (s.found++, order),
    claim: async () => {
      s.claimed++;
      const was = s.free;
      s.free = false;
      return was;
    },
  }) };
  return s;
}
const refused = (code: MerchantPaymentCode) => ({ kind: "refused", code });

describe("приём агентской оплаты", () => {
  it("верный пакет: заказ занят, деньги — из заказа, реквизит и признак — из пакета", async () => {
    const s = shop();
    // Сумма в пакете — чужое поле: она никуда не переносится.
    const r = await s.pay(call({ ...PACKAGE, amount: 1, currency: "USD" }));
    expect(r).toEqual({
      kind: "authorize", order: ORDER, agentCode: A,
      task: { order_ref: "ORD-1", amount: 120_000, currency: "RUB", package: PACKAGE },
      metadata: { credential_ref: "crd_1", order_ref: "ORD-1", aoi: PACKAGE.aoi },
    });
    expect(s.claimed).toBe(1);
  });

  it("два обращения разом и повтор позже — задание эквайреру одно", async () => {
    const s = shop();
    const both = await Promise.all([s.pay(call()), s.pay(call())]);
    expect(both.map((r) => r.kind).sort()).toEqual(["authorize", "refused"]);
    expect(await s.pay(call())).toEqual(refused("ORDER_NOT_PAYABLE"));
  });

  it.each<[string, MerchantPaymentCode, () => HttpLike, (PayableOrder | null)?]>([
    ["обращение человека", "AGENT_UNIDENTIFIED", () => ({ method: "POST", path: "/", headers: {}, body: JSON.stringify(PACKAGE) })],
    ["испорченная подпись", "SIGNATURE_INVALID", () => ({ ...call(), body: "{}" })],
    ["заказа нет", "ORDER_NOT_FOUND", () => call(), null],
    ["заказ другого агента", "ORDER_NOT_FOUND", () => call(PACKAGE, b)],
    ["пакет не по форме", "PACKAGE_INVALID", () => call({ ...PACKAGE, payload: {} })],
    ["не JSON", "PACKAGE_INVALID", () => call("{")],
    ["реквизит другого агента", "PACKAGE_AGENT_MISMATCH", () => call({ ...PACKAGE, aoi: { ...PACKAGE.aoi, agent_code: B } })],
    ["другой заказ", "PACKAGE_MISMATCH", () => call({ ...PACKAGE, order_ref: "ORD-2" })],
    ["другая корзина", "PACKAGE_MISMATCH", () => call({ ...PACKAGE, cart_mandate_id: "mnd_2" })],
  ])("%s — %s, заказ не занят", async (_name, code, req, order) => {
    const s = shop(order === null ? undefined : ORDER);
    if (order === null) s.pay = shopWithout(s);
    expect(await s.pay(req())).toEqual(refused(code));
    expect(s.claimed).toBe(0);
  });

  it("неопознанному о заказе не говорится: хранилище не читается", async () => {
    const s = shop();
    await s.pay({ ...call(), body: "{}" });
    expect(s.found).toBe(0);
  });

  it("каталог недоступен — KEYS_UNAVAILABLE; сбой хранилища — исключение, а не отказ агенту", async () => {
    const s = shop(ORDER, () => {
      throw new Error("нет связи");
    });
    expect(await s.pay(call())).toEqual(refused("KEYS_UNAVAILABLE"));
    const v = { verify: async () => ({ kind: "agent" as const, agentCode: A, kid: "k" }) };
    const broken = async () => Promise.reject(new Error("база"));
    await expect(acceptPayment(v, call(), { find: broken, claim: async () => true })).rejects.toThrow("база");
    await expect(acceptPayment(v, call(), { find: async () => ORDER, claim: broken })).rejects.toThrow("база");
  });

  it("негодные деньги заказа — ошибка магазина, заказ не занят; сумма строкой из базы — тоже", async () => {
    for (const bad of [{ amount: 0 }, { amount: -1 }, { amount: 1.5 }, { amount: Number.NaN }, { amount: "120000" as unknown as number }, { currency: "" }, { currency: undefined as unknown as string }]) {
      const s = shop({ ...ORDER, ...bad });
      await expect(s.pay(call()), JSON.stringify(bad)).rejects.toThrow(RangeError);
      expect(s.claimed).toBe(0);
    }
  });

  const trusted = { verify: async () => ({ kind: "agent" as const, agentCode: A, kid: "k" }) };
  it("захват ответил числом строк — исключение, а не отказ: заказ уже занят", async () => {
    for (const answer of [1, "да", undefined]) {
      await expect(acceptPayment(trusted, call(), { find: async () => ORDER, claim: async () => answer as unknown as boolean })).rejects.toThrow(TypeError);
    }
  });

  it("деньги задания — прочитанные до захвата, даже если захват изменил заказ", async () => {
    const order = { ...ORDER };
    const r = await acceptPayment(trusted, call(), { find: async () => order, claim: async () => ((order.amount = 1), true) });
    expect(r).toMatchObject({ kind: "authorize", task: { amount: 120_000, currency: "RUB" } });
  });

  it("payable: об оплаченном заказе сказано раньше, чем о негодном пакете; без него — наоборот", async () => {
    const ports = { find: async () => ORDER, claim: async () => false };
    expect(await acceptPayment(trusted, call("{"), { ...ports, payable: () => false })).toEqual(refused("ORDER_NOT_PAYABLE"));
    expect(await acceptPayment(trusted, call("{"), ports)).toEqual(refused("PACKAGE_INVALID"));
    await expect(acceptPayment(trusted, call(), { ...ports, payable: (async () => true) as unknown as () => boolean })).rejects.toThrow(TypeError);
    // Чужому и payable не спрашивается: заказ не выдаёт себя.
    const other = { verify: async () => ({ kind: "agent" as const, agentCode: B, kid: "k" }) };
    expect(await acceptPayment(other, call(), { ...ports, payable: () => { throw new Error("спрошено"); } })).toEqual(refused("ORDER_NOT_FOUND"));
  });

  it("у каждого кода есть описание; прежний перечень не изменился", () => {
    const codes = [...MERCHANT_DIAG_CODES, "AGENT_UNIDENTIFIED", "ORDER_NOT_FOUND", "ORDER_NOT_PAYABLE", "PACKAGE_MISMATCH"];
    expect(checkDiagRegistry(codes, MERCHANT_PAYMENT_DIAG)).toEqual(checkDiagRegistry(MERCHANT_DIAG_CODES, MERCHANT_DIAG));
    expect(Object.keys(MERCHANT_PAYMENT_DIAG).sort()).toEqual([...codes].sort());
    expect(Object.keys(MERCHANT_DIAG).sort()).toEqual([...MERCHANT_DIAG_CODES].sort());
  });

  it("ответы на отказ — как у витрин платформы", () => {
    expect(refusalReply("SIGNATURE_INVALID")).toEqual({ status: 401, body: { code: "SIGNATURE_INVALID" } });
    expect(refusalReply("ORDER_NOT_PAYABLE")).toEqual({ status: 409, body: { code: "ORDER_NOT_PAYABLE" } });
    expect(refusalReply("KEYS_UNAVAILABLE")).toEqual({ status: 503, body: { code: "UPSTREAM_UNAVAILABLE" } });
  });
});

/** Тот же магазин, но без заказа. */
function shopWithout(s: ReturnType<typeof shop>): ReturnType<typeof shop>["pay"] {
  const v = { verify: async () => ({ kind: "agent" as const, agentCode: A, kid: "k" }) };
  return (req) => acceptPayment(v, req, { find: async () => undefined, claim: async () => (s.claimed++, true) });
}
