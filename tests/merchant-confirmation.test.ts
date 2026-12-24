// К34: подтверждение человеком через магазин — одна ссылка, один раз, срок; авторизация с пакетом первой оплаты.
import { describe, expect, it } from "vitest";
import type { HttpLike } from "../src/index.js";
import { acceptConfirmation, acceptPayment, holdPayment, type ConfirmableOrder, type HeldPayment, type MerchantPaymentCode, type PaymentPackage } from "../src/merchant/index.js";

const A = "nspk:agent:a:v1";
const T0 = 1_800_000_000_000;
const PACKAGE: PaymentPackage = {
  credential_ref: "crd_1", kind: "CARD", payload: { token_ref: "tok_1", cryptogram: "cg_1" },
  aoi: { indicator: true, agent_code: A, mandate_id: "mnd_1" }, cart_mandate_id: "mnd_1", order_ref: "ORD-1",
};
const HELD: HeldPayment = { package: PACKAGE, amount: 340_000, currency: "RUB", expires_at_ms: T0 + 1000, applied_ref: null, state: "WAITING" };
const ORDER: ConfirmableOrder = { order_ref: "ORD-1", agent_code: A, cart_mandate_id: "mnd_1", amount: 340_000, currency: "RUB", held: HELD };
const REF = "cr_0123456789abcdefghijklmnopqrs";

const agent = (agentCode = A) => ({ verify: async () => ({ kind: "agent" as const, agentCode, kid: "k" }) });
const call = (body: unknown = { confirmation_ref: REF }): HttpLike => ({ method: "POST", path: "/", headers: {}, body: typeof body === "string" ? body : JSON.stringify(body) });
/** Магазин с одним заказом: захват меняет запись одной синхронной командой. */
function shop(order: ConfirmableOrder | undefined = ORDER) {
  const s = {
    order: order as ConfirmableOrder | undefined, claimed: [] as string[], now: T0,
    accept: (req = call(), who: Parameters<typeof acceptConfirmation>[0] = agent()) => acceptConfirmation(who, req, {
      find: async () => s.order,
      now: () => s.now,
      claim: async (o, ref) => {
        s.claimed.push(ref);
        if (s.order?.held?.state !== "WAITING" || s.order.held.expires_at_ms <= s.now) return false;
        s.order = { ...o, held: { ...o.held!, state: "PAYING", applied_ref: ref } };
        return true;
      },
    }),
  };
  return s;
}
const refused = (code: MerchantPaymentCode) => ({ kind: "refused", code });

describe("подтверждение человеком через магазин", () => {
  it("ссылка принята: задание с пакетом первой оплаты, деньгами заказа и ссылкой", async () => {
    const s = shop();
    expect(await s.accept()).toMatchObject({
      kind: "authorize", agentCode: A,
      task: { order_ref: "ORD-1", amount: 340_000, currency: "RUB", package: PACKAGE, confirmation_ref: REF },
      metadata: { credential_ref: "crd_1", order_ref: "ORD-1", aoi: PACKAGE.aoi },
    });
    expect(s.claimed).toEqual([REF]);
  });

  it("две ссылки разом — одно задание; пока авторизация идёт — отказ и той же ссылке", async () => {
    const s = shop();
    const both = await Promise.all([s.accept(), s.accept(call({ confirmation_ref: "cr_other" }))]);
    expect(both.map((r) => r.kind).sort()).toEqual(["authorize", "refused"]);
    expect(await s.accept()).toEqual(refused("ORDER_NOT_PAYABLE"));
  });

  it("решение уже есть: та же ссылка — нынешний заказ без нового задания, другая — отказ", async () => {
    const order = { ...ORDER, held: { ...HELD, package: null, state: "SETTLED" as const, applied_ref: REF } };
    const s = shop(order);
    // Срок давно вышел: на ответ о состоявшемся решении он не влияет.
    s.now = T0 + 10 ** 9;
    const { held: _held, ...shown } = order;
    // Реквизит из ответа вынут; стёртый после решения пакет не мешает.
    expect(await s.accept()).toEqual({ kind: "settled", order: shown });
    expect(await s.accept(call({ confirmation_ref: "cr_other" }))).toEqual(refused("ORDER_NOT_PAYABLE"));
    expect(s.claimed).toEqual([]);
  });

  it("срок: за миг до конца — принята, ровно в срок и при негодном сроке — отказ", async () => {
    for (const [now, expires_at_ms, kind] of [[T0 + 999, T0 + 1000, "authorize"], [T0 + 1000, T0 + 1000, "refused"], [T0, Number.NaN, "refused"], [T0, undefined, "refused"]] as const) {
      const s = shop({ ...ORDER, held: { ...HELD, expires_at_ms: expires_at_ms as number } });
      s.now = now;
      expect((await s.accept()).kind, `${now} из ${expires_at_ms}`).toBe(kind);
      // Отказ — до захвата: хранилище магазина могло бы и пропустить.
      expect(s.claimed).toHaveLength(kind === "authorize" ? 1 : 0);
    }
  });

  it("заказ не ждал подтверждения, решён без ссылки или ссылка уже записана — отказ", async () => {
    for (const held of [undefined, null, { ...HELD, state: "SETTLED" as const }, { ...HELD, applied_ref: REF }, { ...HELD, state: "PAYING" as const, applied_ref: REF }]) {
      const s = shop({ ...ORDER, held: held as HeldPayment | null });
      expect(await s.accept(), JSON.stringify(held)).toEqual(refused("ORDER_NOT_PAYABLE"));
      expect(s.claimed).toEqual([]);
    }
  });

  it("человек, чужой агент, чужая подпись — отказ своим кодом; о заказе чужому не говорится", async () => {
    const s = shop();
    expect(await s.accept(call(), { verify: async () => ({ kind: "unsigned" }) })).toEqual(refused("AGENT_UNIDENTIFIED"));
    expect(await s.accept(call(), { verify: async () => ({ kind: "refused", code: "KEY_EXPIRED" }) })).toEqual(refused("KEY_EXPIRED"));
    expect(await s.accept(call("{"), agent("nspk:agent:b:v1"))).toEqual(refused("ORDER_NOT_FOUND"));
    s.order = undefined;
    expect(await s.accept(call("{"))).toEqual(refused("ORDER_NOT_FOUND"));
  });

  it("тело не по форме — PACKAGE_INVALID", async () => {
    for (const body of ["", "{", "null", "[]", "{}", { confirmation_ref: "" }, { confirmation_ref: 1 }, { confirmation_ref: "x".repeat(33) }]) {
      const s = shop();
      expect(await s.accept(call(body)), JSON.stringify(body)).toEqual(refused("PACKAGE_INVALID"));
      expect(s.claimed).toEqual([]);
    }
    expect((await shop().accept(call({ confirmation_ref: "x".repeat(32) }))).kind).toBe("authorize");
  });

  it("запись об ожидании негодна — исключение до захвата, реквизита в тексте нет", async () => {
    const other = (over: object): PaymentPackage => ({ ...PACKAGE, ...over });
    for (const stored of [undefined, null, JSON.stringify(PACKAGE), other({ order_ref: "ORD-2" }), other({ cart_mandate_id: "mnd_2" }), other({ aoi: { ...PACKAGE.aoi, agent_code: "nspk:agent:b:v1" } })]) {
      const s = shop({ ...ORDER, held: { ...HELD, package: stored as PaymentPackage } });
      const e = await s.accept().then(() => undefined, (x: Error) => x);
      expect(e?.message, JSON.stringify(stored)).toContain("сохранённый пакет");
      expect(e?.message).not.toContain("cg_1");
      expect(s.claimed).toEqual([]);
    }
  });

  it("заказ подорожал или сменил валюту за время ожидания — отказ: человек подтверждал другую сумму", async () => {
    for (const over of [{ amount: 999_000 }, { amount: 1 }, { currency: "USD" }]) {
      const s = shop({ ...ORDER, ...over });
      expect(await s.accept()).toEqual(refused("ORDER_NOT_PAYABLE"));
      expect(s.claimed).toEqual([]);
    }
  });

  it("срок вышел между чтением и захватом — отказ", async () => {
    let now = T0 + 999;
    const r = await acceptConfirmation(agent(), call(), {
      find: async () => ORDER,
      now: () => now++,
      claim: async () => HELD.expires_at_ms > now,
    });
    expect(r).toEqual(refused("ORDER_NOT_PAYABLE"));
  });

  it("одно состояние на обе оплаты: ссылка и новый пакет разом — одно задание", async () => {
    let status = "AWAITING_CONFIRMATION";
    const take = (from: string) => async (): Promise<boolean> => {
      if (status !== from) return false;
      status = "PAYING";
      return true;
    };
    const both = await Promise.all([
      acceptConfirmation(agent(), call(), { find: async () => ORDER, now: () => T0, claim: take("AWAITING_CONFIRMATION") }),
      acceptPayment(agent(), call(PACKAGE), { find: async () => ORDER, claim: take("CREATED") }),
    ]);
    expect(both.map((r) => r.kind)).toEqual(["authorize", "refused"]);
  });

  it("запись об ожидании: из первой оплаты — да, из повтора со ссылкой или с негодным сроком — исключение", () => {
    const task = { order_ref: "ORD-1", amount: 340_000, currency: "RUB", package: PACKAGE };
    expect(holdPayment(task, T0 + 1000)).toEqual(HELD);
    expect(() => holdPayment({ ...task, confirmation_ref: REF }, T0)).toThrow("второй раз");
    for (const bad of [Number.NaN, Infinity, 1.5]) expect(() => holdPayment(task, bad)).toThrow(RangeError);
  });

  it("негодные деньги заказа и негодный ответ захвата — исключение", async () => {
    await expect(shop({ ...ORDER, held: { ...HELD, amount: "340000" as unknown as number } }).accept()).rejects.toThrow(RangeError);
    await expect(shop({ ...ORDER, amount: 0, held: { ...HELD, amount: 0 } }).accept()).rejects.toThrow(RangeError);
    await expect(acceptConfirmation(agent(), call(), { find: async () => ORDER, now: () => T0, claim: async () => 1 as unknown as boolean })).rejects.toThrow(TypeError);
  });
});
