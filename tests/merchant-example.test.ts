// К35: пример магазина. Здесь он работает на исходниках (псевдонимы в vitest.config.ts); из настоящего пакета — в сборке GitHub.
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AuthorizationTask } from "../src/merchant/index.js";

interface Reply { status: number; body?: { id: string; status: string; amount: number; currency: string; confirmation_required: boolean; code?: string } }
interface Agent { agent_code: string; jwk: object; call(host: string, method: string, path: string, value?: unknown): Promise<Reply> }
type Outcome = { approved: boolean; reason?: string | null };
interface Example {
  createShop(o: { keys: () => Promise<{ body: unknown }>; acquirer: { authorize(t: AuthorizationTask): Promise<Outcome> }; host: string; goods: object; holdMs?: number; acquirerTimeoutMs?: number; log?: (...a: unknown[]) => void; now?: () => number }): Server;
}
interface Demo { demoAgent(code?: string): Agent; demoPackage(agent: string, mandate: string, order: string): object }
const folder = join(import.meta.dirname, "..", "examples", "merchant");
const [{ createShop }, { demoAgent, demoPackage }] = (await Promise.all([import(join(folder, "shop.mjs")), import(join(folder, "demo.mjs"))])) as [Example, Demo];

const open: Server[] = [];
afterEach(() => {
  for (const s of open.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});

/** Магазин на своём порту: имя магазина включает порт, поэтому он сначала занимается, потом магазин создаётся. */
async function shop(answers: unknown[], holdMs = 60_000) {
  const [a, b] = [demoAgent("nspk:agent:a:v1"), demoAgent("nspk:agent:b:v1")];
  const tasks: AuthorizationTask[] = [];
  const s = { a, b, tasks, host: "", shift: 0, logs: [] as unknown[][] };
  const options = {
    keys: async () => ({ body: { keys: [a.jwk, b.jwk] } }),
    acquirer: {
      authorize: async (t: AuthorizationTask) => {
        tasks.push(t);
        const next = answers.length > 0 ? answers.shift() : { approved: true };
        if (next instanceof Error) throw next;
        return next as Outcome;
      },
    },
    goods: { milk: { price: 9_900, currency: "RUB" } }, holdMs, acquirerTimeoutMs: 300, now: () => Date.now() + s.shift,
    log: (...a: unknown[]) => void s.logs.push(a),
    get host() { return s.host; },
  };
  const probe = createShop(options);
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address() as AddressInfo;
  await new Promise((r) => probe.close(r));
  s.host = `127.0.0.1:${port}`;
  const server = createShop(options);
  open.push(server);
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  const order = async (): Promise<string> => (await a.call(s.host, "POST", "/orders", { sku: "milk", qty: 2, cart_mandate_id: "mnd_1", price: 1 })).body!.id;
  const pay = (id: string, over: object = {}, who = a) => who.call(s.host, "POST", `/orders/${id}/payment`, { ...demoPackage(who.agent_code, "mnd_1", id), ...over });
  const confirm = (id: string, ref = "cr_1") => a.call(s.host, "POST", `/orders/${id}/confirmation`, { confirmation_ref: ref });
  const read = (id: string, who = a) => who.call(s.host, "GET", `/orders/${id}`);
  return Object.assign(s, { order, pay, confirm, read });
}
const NEEDS_HUMAN = { approved: false, reason: "CONFIRMATION_REQUIRED" };

describe("пример магазина", () => {
  it("заказ и оплата: цена — магазина, задание одно, второй пакет не проходит", async () => {
    const s = await shop([]);
    const id = await s.order();
    expect((await s.read(id)).body).toEqual({ id, status: "CREATED", amount: 19_800, currency: "RUB", confirmation_required: false });
    const replies = await Promise.all([s.pay(id), s.pay(id)]);
    expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await s.pay(id)).body).toEqual({ code: "ORDER_NOT_PAYABLE" });
    expect((await s.read(id)).body?.status).toBe("PAID");
    expect(s.tasks).toMatchObject([{ order_ref: id, amount: 19_800, currency: "RUB" }]);
  });

  it("подтверждение человеком: заказ ждёт, пакет тем временем не проходит, ссылка — один раз, реквизита в ответах нет", async () => {
    const s = await shop([NEEDS_HUMAN]);
    const id = await s.order();
    const waiting = await s.pay(id);
    expect(waiting.body).toMatchObject({ status: "AWAITING_CONFIRMATION", confirmation_required: true });
    const both = await Promise.all([s.confirm(id), s.pay(id)]);
    expect(both.map((r) => r.status)).toEqual([200, 409]);
    // Ответ потерялся, агент повторил: тот же заказ, второго задания нет.
    const again = await s.confirm(id);
    expect(again.body).toMatchObject({ status: "PAID" });
    expect((await s.confirm(id, "cr_2")).status).toBe(409);
    expect(s.tasks.map((t) => t.confirmation_ref)).toEqual([undefined, "cr_1"]);
    expect(JSON.stringify([waiting, again, await s.read(id)])).not.toMatch(/aln_demo|crd_|cr_1/);
  });

  it("не подтвердили в срок — отказ; второе «нужно подтверждение» — тоже отказ", async () => {
    const s = await shop([NEEDS_HUMAN, NEEDS_HUMAN, NEEDS_HUMAN], 1000);
    const late = await s.order();
    await s.pay(late);
    s.shift = 2000;
    expect((await s.confirm(late)).status).toBe(409);
    expect((await s.read(late)).body).toMatchObject({ status: "DECLINED", confirmation_required: false });
    s.shift = 0;
    const twice = await s.order();
    await s.pay(twice);
    expect((await s.confirm(twice)).body).toMatchObject({ status: "DECLINED" });
  });

  it("эквайрер не ответил — 502 без тела, заказ занят: ни пакет, ни ссылка второй оплаты не дают", async () => {
    const s = await shop([new Error("обрыв"), NEEDS_HUMAN, new Error("обрыв")]);
    const first = await s.order();
    expect(await s.pay(first)).toEqual({ status: 502, body: undefined });
    expect((await s.pay(first)).status).toBe(409);
    const second = await s.order();
    await s.pay(second);
    expect((await s.confirm(second)).status).toBe(502);
    expect((await s.confirm(second)).status).toBe(409);
    expect((await s.pay(second)).status).toBe(409);
    expect(s.tasks).toHaveLength(3);
    expect((await s.read(first)).body?.status).toBe("PAYING");
  });

  it("непонятный ответ эквайрера, молчание и сбой записи — исход неизвестен, а не «оплачено» и не «отклонено»", async () => {
    const strange = [{}, { error: "timeout" }, { approved: "false" }, { approved: 1 }, null, undefined, new Promise(() => {}), Object.assign(new Error("tok_secret"), { name: "PspError" })];
    const s = await shop([...strange]);
    for (const [i] of strange.entries()) {
      const id = await s.order();
      expect(await s.pay(id), `случай ${i}`).toEqual({ status: 502, body: undefined });
      expect((await s.read(id)).body?.status).toBe("PAYING");
      expect((await s.pay(id)).status).toBe(409);
    }
    expect(s.logs).toHaveLength(strange.length);
    expect(JSON.stringify(s.logs)).toContain("PspError");
    expect(JSON.stringify(s.logs)).not.toContain("tok_secret");
  });

  it("ответ на создание заказа потерялся: агент находит свой заказ по мандату корзины, чужой — нет", async () => {
    const s = await shop([]);
    const id = await s.order();
    const find = (who: Agent, query = "?cart_mandate_id=mnd_1") => who.call(s.host, "GET", `/orders${query}`) as Promise<{ status: number; body?: { orders?: { id: string }[] } }>;
    expect((await find(s.a)).body?.orders?.map((o) => o.id)).toEqual([id]);
    expect((await find(s.b)).body).toEqual({ orders: [] });
    expect((await find(s.a, "")).status).toBe(422);
  });

  it("чужой агент заказа не видит и не оплатит; человек без подписи, чужое имя магазина и большое тело — отказ", async () => {
    const s = await shop([]);
    const id = await s.order();
    for (const r of [await s.read(id, s.b), await s.pay(id, {}, s.b), await s.read("ORD-none")]) expect([r.status, r.body]).toEqual([404, { code: "ORDER_NOT_FOUND" }]);
    expect((await s.pay(id, { order_ref: "ORD-2" })).body).toEqual({ code: "PACKAGE_MISMATCH" });
    const url = `http://${s.host}/orders/${id}`;
    expect((await fetch(url)).status).toBe(403);
    // Обращение к другому магазину, пересланное этому: имя в запросе чужое.
    const foreign = await new Promise((resolve, reject) => {
      request(url, { headers: { host: "other.example" } }, (res) => resolve(res.resume().statusCode)).on("error", reject).end();
    });
    expect(foreign).toBe(421);
    for (const size of [70_000, 5_000_000]) expect((await fetch(`http://${s.host}/orders`, { method: "POST", body: "x".repeat(size) })).status, `${size}`).toBe(413);
    expect(s.tasks).toEqual([]);
  });

  it("заказ не по форме — 422", async () => {
    const s = await shop([]);
    for (const v of [null, {}, { sku: "toString", qty: 1, cart_mandate_id: "m" }, { sku: "milk", qty: 0, cart_mandate_id: "m" }, { sku: "milk", qty: 1.5, cart_mandate_id: "m" }, { sku: "milk", qty: 1 }]) {
      expect((await s.a.call(s.host, "POST", "/orders", v)).status, JSON.stringify(v)).toBe(422);
    }
  });
});

// Пакет собирается и ставится — это делает только сборка GitHub. Там пропуск невозможен: CI задан всегда.
describe.runIf(process.env["CI"])("пример магазина из настоящего пакета", () => {
  it("npm pack, установка в пустую папку, две покупки", () => {
    const dir = mkdtempSync(join(tmpdir(), "shop-"));
    const npm = (args: string[], cwd: string): void => void execFileSync("npm", args, { cwd, stdio: "pipe" });
    try {
      npm(["pack", "--ignore-scripts", "--pack-destination", dir], join(import.meta.dirname, ".."));
      const archive = readdirSync(dir).find((f) => f.endsWith(".tgz"))!;
      writeFileSync(join(dir, "package.json"), JSON.stringify({ private: true, type: "module" }));
      npm(["install", "--ignore-scripts", "--no-audit", "--no-fund", "--omit=dev", join(dir, archive)], dir);
      // Кроме самого пакета, магазину ничего не ставится.
      expect(readdirSync(join(dir, "node_modules")).filter((f) => !f.startsWith("."))).toEqual(["@kuzin4u"]);
      // Из установленного пакета, а не из репозитория: пример обязан в него входить.
      cpSync(join(dir, "node_modules/@kuzin4u/agentic-core/examples/merchant"), dir, { recursive: true });
      const out = execFileSync(process.execPath, ["demo.mjs"], { cwd: dir, encoding: "utf8", timeout: 30_000 });
      expect(out.trim().split("\n")).toEqual(["milk: 9900 RUB — PAID", "phone: 4500000 RUB — AWAITING_CONFIRMATION → PAID", "заданий эквайреру: 3"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
