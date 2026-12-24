// Пример магазина, который принимает оплату от агентов покупателя (К35). Один файл, без сторонних библиотек.
//
// Своё у магазина — товары, заказы и связь с эквайрером. Проверку агента, пакета и подтверждения делает набор `/merchant`.
// **В бою замените:**
//   * заказы в памяти — базой: захват и запись решения — одной командой UPDATE каждая (README «Набор продавца»);
//   * `AsyncMemoryNonceStore` — `PgNonceStore`; `keys` — `httpAgentKeys("https://<платформа>/.well-known/agent-keys")`;
//   * `log` — своим журналом; `skewSec` — значением `signature_skew_sec` платформы.
// **Добавьте:**
//   * сверку с эквайрером для заказов, застрявших в PAYING: сами они не освободятся;
//   * TLS перед магазином; прокси обязан передавать `host` без изменений — он входит в подпись.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { AsyncMemoryNonceStore } from "@kuzin4u/agentic-core";
import { acceptConfirmation, acceptPayment, holdPayment, MerchantAgentVerifier, refusalReply } from "@kuzin4u/agentic-core/merchant";

const MAX_BODY = 64 * 1024;

/**
 * @param {object} o
 * @param {import("@kuzin4u/agentic-core/merchant").AgentKeySource} o.keys каталог ключей агентов
 * @param {{ authorize(task: import("@kuzin4u/agentic-core/merchant").AuthorizationTask): Promise<{ approved: boolean, reason?: string | null }> }} o.acquirer
 * @param {string} o.host имя магазина, как его видит агент: чужое имя — чужое обращение
 * @param {Record<string, { price: number, currency: string }>} o.goods цены в минимальных единицах
 * @param {number} [o.holdMs] сколько заказ ждёт подтверждения человеком
 * @param {number} [o.acquirerTimeoutMs] сколько ждать эквайрера; дольше — исход неизвестен
 * @param {(event: string, order_ref: string | undefined, error: string) => void} [o.log] сбои; реквизита в них нет
 * @param {number} [o.skewSec]
 * @param {() => number} [o.now]
 */
export function createShop({ keys, acquirer, host, goods, holdMs = 15 * 60_000, acquirerTimeoutMs = 20_000, log = (...a) => console.error(...a), skewSec = 60, now = Date.now }) {
  for (const [name, ms] of Object.entries({ holdMs, acquirerTimeoutMs })) if (!Number.isSafeInteger(ms) || ms < 1) throw new RangeError(`${name} — целое число ≥ 1`);
  const verifier = new MerchantAgentVerifier(keys, { skewSec, now, nonces: new AsyncMemoryNonceStore({ retainMs: 2 * skewSec * 1000, skewSec, now }) });
  /** Состояние заказа одно: CREATED → PAYING → AWAITING_CONFIRMATION → PAYING → PAID / DECLINED. */
  const orders = new Map();

  /** Заказ с учётом срока: не дождались подтверждения — отказ, реквизит стёрт. */
  const load = (id) => {
    const order = orders.get(id);
    if (order?.status === "AWAITING_CONFIRMATION" && now() >= order.held.expires_at_ms) Object.assign(order, { status: "DECLINED", held: { ...order.held, package: null } });
    return order;
  };
  /** Заказ для набора. Состояние ожидания выводится из состояния заказа, а не хранится рядом. */
  const forKit = (id) => {
    const order = load(id);
    if (!order) return undefined;
    const state = order.status === "AWAITING_CONFIRMATION" ? "WAITING" : order.status === "PAYING" ? "PAYING" : "SETTLED";
    return { ...order, held: order.held && { ...order.held, applied_ref: order.applied_ref, state } };
  };
  /** Захват — без единого await внутри. В базе это один UPDATE … WHERE status = … AND amount = …. */
  const take = (id, from, ref) => {
    const order = load(id);
    if (!order || order.status !== from) return false;
    order.status = "PAYING";
    if (ref !== undefined) order.applied_ref = ref;
    return true;
  };
  /** Вид для агента: реквизита и ссылки подтверждения в нём нет. */
  const view = ({ order_ref, status, amount, currency }) => ({ id: order_ref, status, amount, currency, confirmation_required: status === "AWAITING_CONFIRMATION" });

  /**
   * Задание эквайреру и запись решения. С этого мгновения **любой** сбой — «исход неизвестен», а не «операции не было»: деньги могли
   * уйти. Агенту — 502 без тела, заказ остаётся PAYING до сверки с эквайрером.
   */
  async function authorize(id, task) {
    let timer;
    try {
      const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("эквайрер не ответил в срок")), acquirerTimeoutMs); });
      const outcome = await Promise.race([acquirer.authorize(task), late]);
      // Ответ не по форме — не отказ и тем более не одобрение.
      if (typeof outcome?.approved !== "boolean") throw new TypeError("ответ эквайрера не по форме");
      const order = orders.get(id);
      if (outcome.approved) order.status = "PAID";
      else if (outcome.reason === "CONFIRMATION_REQUIRED" && task.confirmation_ref === undefined) {
        Object.assign(order, { held: holdPayment(task, now() + holdMs), status: "AWAITING_CONFIRMATION" });
      } else order.status = "DECLINED";
      if (order.status !== "AWAITING_CONFIRMATION" && order.held) order.held = { ...order.held, package: null };
      return { status: 200, body: view(order) };
    } catch (e) {
      // Только вид ошибки: в её тексте может оказаться реквизит.
      log("исход оплаты неизвестен", id, e?.name ?? typeof e);
      return { status: 502 };
    } finally {
      clearTimeout(timer);
    }
  }

  async function handle(req) {
    const [path] = req.url.split("?", 1);
    const call = { method: req.method, path, query: req.url.slice(path.length + 1), headers: req.headers, body: req.body };
    const [, id, action] = /^\/orders(?:\/([\w-]+)(?:\/(payment|confirmation))?)?$/.exec(path) ?? [];
    if (!path.startsWith("/orders")) return { status: 404 };

    if (req.method === "POST" && action === "payment") {
      const r = await acceptPayment(verifier, call, { find: async () => forKit(id), payable: (o) => o.status === "CREATED", claim: async () => take(id, "CREATED") });
      return r.kind === "authorize" ? authorize(id, r.task) : refusalReply(r.code);
    }
    if (req.method === "POST" && action === "confirmation") {
      const r = await acceptConfirmation(verifier, call, { find: async () => forKit(id), now, claim: async (_o, ref) => take(id, "AWAITING_CONFIRMATION", ref) });
      if (r.kind === "settled") return { status: 200, body: view(r.order) };
      return r.kind === "authorize" ? authorize(id, r.task) : refusalReply(r.code);
    }

    const who = await verifier.verify(call);
    if (who.kind === "unsigned") return refusalReply("AGENT_UNIDENTIFIED");
    if (who.kind === "refused") return refusalReply(who.code);
    if (req.method === "GET" && id && !action) {
      const order = load(id);
      return order?.agent_code === who.agentCode ? { status: 200, body: view(order) } : refusalReply("ORDER_NOT_FOUND");
    }
    // Ответ на создание заказа потерялся — агент находит свой заказ по мандату корзины, а не создаёт второй.
    if (req.method === "GET" && path === "/orders") {
      const mandate = new URLSearchParams(call.query).get("cart_mandate_id");
      if (!mandate) return { status: 422, body: { code: "QUERY_INVALID" } };
      const mine = [...orders.values()].filter((o) => o.agent_code === who.agentCode && o.cart_mandate_id === mandate);
      return { status: 200, body: { orders: mine.map((o) => view(load(o.order_ref))) } };
    }
    if (req.method === "POST" && path === "/orders") {
      let wanted;
      try {
        wanted = JSON.parse(req.body.toString("utf8"));
      } catch {
        return { status: 422, body: { code: "ITEM_INVALID" } };
      }
      const item = typeof wanted?.sku === "string" && Object.hasOwn(goods, wanted.sku) ? goods[wanted.sku] : undefined;
      const { qty, cart_mandate_id } = wanted ?? {};
      if (!item || !Number.isSafeInteger(qty) || qty < 1 || qty > 99 || typeof cart_mandate_id !== "string" || cart_mandate_id === "") return { status: 422, body: { code: "ITEM_INVALID" } };
      // Цена — магазина: что бы ни прислал агент.
      const order = { order_ref: `ORD-${randomUUID()}`, agent_code: who.agentCode, cart_mandate_id, amount: item.price * qty, currency: item.currency, status: "CREATED", held: null, applied_ref: null };
      orders.set(order.order_ref, order);
      return { status: 201, body: view(order) };
    }
    return { status: 404 };
  }

  // Предел времени на весь запрос: лишнее тело читается впустую, но не бесконечно.
  return createServer({ requestTimeout: 30_000 }, (req, res) => {
    const reply = ({ status, body }) => {
      if (res.headersSent) return;
      res.writeHead(status, { ...(body ? { "content-type": "application/json" } : {}), ...(status === 413 ? { connection: "close" } : {}) });
      res.end(body ? JSON.stringify(body) : undefined);
    };
    if (req.headers.host !== host) return reply({ status: 421 });
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= MAX_BODY) return void chunks.push(chunk);
      // Ответ — сразу, остаток отбрасывается: оборвать соединение значило бы отнять у агента ответ.
      chunks.length = 0;
      reply({ status: 413 });
    });
    req.on("end", () => {
      if (size > MAX_BODY) return;
      handle({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) }).then(reply, (e) => {
        // Сбой до задания эквайреру — хранилища или криптографии: операции не было, агент повторит с новой подписью.
        log("сбой магазина", undefined, e?.name ?? typeof e);
        reply({ status: 503, body: { code: "UPSTREAM_UNAVAILABLE" } });
      });
    });
  });
}
