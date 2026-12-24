// Показ примера: `node demo.mjs` поднимает магазин на 127.0.0.1 и проводит две покупки — обычную и с подтверждением человеком.
// Агент и эквайрер здесь ненастоящие; ключ агента создаётся на месте и нигде не сохраняется.
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { pathToFileURL } from "node:url";
import { signMessage } from "@kuzin4u/agentic-core";
import { okpThumbprint } from "@kuzin4u/agentic-core/merchant";
import { createShop } from "./shop.mjs";

const AGENT = "nspk:agent:demo:v1";
/** Выше этой суммы эквайрер ждёт подтверждения человеком. */
const CONFIRM_ABOVE = 300_000;

/** Агент: ключ, его запись в каталоге и подписанное обращение к магазину. */
export function demoAgent(agent_code = AGENT) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const { x } = publicKey.export({ format: "jwk" });
  const at = Math.floor(Date.now() / 1000);
  const jwk = { kty: "OKP", crv: "Ed25519", x, alg: "EdDSA", use: "sig", kid: okpThumbprint(x), agent_code, nbf: at - 60, exp: at + 3600 };
  const signer = { kid: jwk.kid, alg: "ed25519", sign: (data) => sign(null, data, privateKey) };
  const call = async (host, method, path, value) => {
    const body = value === undefined ? "" : JSON.stringify(value);
    const headers = { "x-agent-code": agent_code };
    // Магазин за TLS, поэтому подписывается https; в показе TLS нет.
    const [bare, query] = path.split("?");
    const signed = signMessage({ method, scheme: "https", authority: host, path: bare, ...(query === undefined ? {} : { query }), headers: { ...headers, host } }, signer, {
      components: ["@method", "@target-uri", "x-agent-code", "content-digest"].map((name) => ({ name })), body, nonce: randomUUID(), created: Math.floor(Date.now() / 1000),
    });
    const res = await fetch(`http://${host}${path}`, { method, headers: { ...headers, ...signed }, ...(value === undefined ? {} : { body }) });
    const text = await res.text();
    return { status: res.status, body: text === "" ? undefined : JSON.parse(text) };
  };
  return { agent_code, jwk, call };
}

/** Пакет оплаты, который агент получил бы от платформы. */
export const demoPackage = (agent_code, cart_mandate_id, order_ref) => ({
  credential_ref: `crd_${randomUUID()}`, kind: "SBP", payload: { account_link_ref: "aln_demo" },
  aoi: { indicator: true, agent_code, mandate_id: cart_mandate_id }, cart_mandate_id, order_ref,
});

async function main() {
  const agent = demoAgent();
  const tasks = [];
  const acquirer = {
    async authorize(task) {
      tasks.push(task);
      return task.amount > CONFIRM_ABOVE && task.confirmation_ref === undefined ? { approved: false, reason: "CONFIRMATION_REQUIRED" } : { approved: true, reason: null };
    },
  };
  let host = "";
  const goods = { milk: { price: 9_900, currency: "RUB" }, phone: { price: 4_500_000, currency: "RUB" } };
  // Имя магазина известно только после выбора порта, поэтому сервер создаётся дважды: первый лишь занимает номер.
  const probe = createShop({ keys: async () => ({ body: { keys: [] } }), acquirer, host, goods });
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  host = `127.0.0.1:${probe.address().port}`;
  await new Promise((r) => probe.close(r));
  const shop = createShop({ keys: async () => ({ body: { keys: [agent.jwk] } }), acquirer, host, goods });
  await new Promise((r) => shop.listen(Number(host.split(":")[1]), "127.0.0.1", r));
  try {
    for (const sku of ["milk", "phone"]) {
      const { body: order } = await agent.call(host, "POST", "/orders", { sku, qty: 1, cart_mandate_id: `mnd_${sku}` });
      let paid = await agent.call(host, "POST", `/orders/${order.id}/payment`, demoPackage(agent.agent_code, `mnd_${sku}`, order.id));
      const steps = [paid.body.status];
      if (paid.body.confirmation_required) {
        paid = await agent.call(host, "POST", `/orders/${order.id}/confirmation`, { confirmation_ref: "cr_demo" });
        steps.push(paid.body.status);
      }
      console.log(`${sku}: ${order.amount} ${order.currency} — ${steps.join(" → ")}`);
    }
    console.log(`заданий эквайреру: ${tasks.length}`);
  } finally {
    shop.closeAllConnections();
    await new Promise((r) => shop.close(r));
  }
}
// Запущен сам, а не подключён тестом.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
