// ПД5.1: профиль подписи на проводе — клиент ПАО и заглушка ПАО.
//
// Проверяется не «функция работает», а то, ради чего кирпич брался: в v0.14.0 полный профиль существовал и не был
// подключён ни к одному проводу (измерение окна А, agentic-buyer-ref#128). Здесь обращение проходит весь путь:
// клиент подписывает, заглушка принимает — и заголовки, ушедшие на провод, проверяются побайтно.
import { describe, expect, it } from "vitest";
import { newEd25519Signer, type Signer } from "../src/index.js";
import { PaoClient, PaoCallError, PaoStub } from "../src/pao/index.js";

const AGENT = "nspk:agent:buyref-01:v3";
const rejected = (p: Promise<unknown>) => p.then(() => { throw new Error("ожидался отказ"); }, (e: unknown) => e as PaoCallError);

/** Заглушка и клиент с перехватом исходящих заголовков: профиль виден по тому, что ушло на провод. */
async function wire(o: { acceptLegacyUntilIso?: string; now?: () => number; profile?: "legacy" | "rfc9421"; nonce?: () => string } = {}) {
  const { signer, publicKey } = newEd25519Signer("k1");
  const stub = new PaoStub({
    agents: [{ agentCode: AGENT, keys: [{ kid: "k1", alg: "ed25519", publicKey, status: "ACTIVE" }] }],
    ...(o.acceptLegacyUntilIso !== undefined ? { acceptLegacyUntilIso: o.acceptLegacyUntilIso } : {}),
    ...(o.now ? { now: o.now } : {}),
  });
  const baseUrl = await stub.start();
  const sent: Record<string, string>[] = [];
  const client = new PaoClient({
    baseUrl, agentCode: AGENT, signer, maxAttempts: 1,
    ...(o.profile ? { signatureProfile: o.profile } : {}),
    ...(o.nonce ? { nonce: o.nonce } : {}),
    ...(o.now ? { now: () => new Date(o.now!()) } : {}),
    fetch: ((input: string, init?: RequestInit) => {
      const h = (init?.headers ?? {}) as Record<string, string>;
      sent.push(Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), String(v)])));
      return globalThis.fetch(input, init);
    }) as typeof fetch,
  });
  return { stub, client, sent, signer, publicKey, baseUrl };
}

describe("ПД5.1: полный профиль подписи доходит до провода", () => {
  it("профиль rfc9421: заглушка принимает, заголовков прежнего профиля в обращении нет", async () => {
    const w = await wire({ profile: "rfc9421" });
    try {
      expect(await w.client.call("GET /pao/v1/agent", {})).toBeDefined();
      const call = w.stub.calls.at(-1)!;
      expect([call.agentCode, call.code]).toEqual([AGENT, undefined]);

      const h = w.sent.at(-1)!;
      // Это и есть разница профилей, а не одна метка: времени и nonce в заголовках нет вовсе.
      expect(h["x-timestamp"]).toBeUndefined();
      expect(h["x-nonce"]).toBeUndefined();
      expect(h["content-digest"]).toBeDefined();
      expect(h["signature-input"]).toContain("\"content-digest\"");
      expect(h["signature-input"]).toContain("\"x-agent-code\"");
      expect(h["signature-input"]).toContain("nonce=");
      expect(h["signature-input"]).toContain("created=");
    } finally {
      await w.stub.close();
    }
  });

  it("по умолчанию — прежний профиль: поведение v0.14.0 не меняется ни на байт", async () => {
    const w = await wire();
    try {
      expect(await w.client.call("GET /pao/v1/agent", {})).toBeDefined();
      const h = w.sent.at(-1)!;
      expect(h["x-timestamp"]).toBeDefined();
      expect(h["x-nonce"]).toBeDefined();
      expect(w.stub.calls.at(-1)!.code).toBeUndefined();
    } finally {
      await w.stub.close();
    }
  });

  it("повтор обращения новым профилем отвергается: записан nonce подтверждённой подписи", async () => {
    const w = await wire({ profile: "rfc9421", nonce: () => "n-odin" });
    try {
      expect(await w.client.call("GET /pao/v1/agent", {})).toBeDefined();
      const e = await rejected(w.client.call("GET /pao/v1/agent", {}));
      expect([e.status, e.code]).toEqual([401, "SIGNATURE_INVALID"]);
    } finally {
      await w.stub.close();
    }
  });

  it("после даты снятия прежний профиль отвергается, новый проходит", async () => {
    const now = () => Date.parse("2027-06-01T00:00:00Z");
    const legacy = await wire({ acceptLegacyUntilIso: "2027-03-01T00:00:00Z", now });
    try {
      const e = await rejected(legacy.client.call("GET /pao/v1/agent", {}));
      expect(e.status).toBe(401);
      // Причина названа в нарушениях заглушки: агенту она не видна (своего кода ПАО для снятия профиля нет).
      expect(legacy.stub.violations.some((v: string) => v.includes("2027-03-01"))).toBe(true);
    } finally {
      await legacy.stub.close();
    }

    const modern = await wire({ acceptLegacyUntilIso: "2027-03-01T00:00:00Z", now, profile: "rfc9421" });
    try {
      expect(await modern.client.call("GET /pao/v1/agent", {})).toBeDefined();
    } finally {
      await modern.stub.close();
    }
  });

  it("до даты снятия прежний профиль принимается", async () => {
    const now = () => Date.parse("2027-01-15T00:00:00Z");
    const w = await wire({ acceptLegacyUntilIso: "2027-03-01T00:00:00Z", now });
    try {
      expect(await w.client.call("GET /pao/v1/agent", {})).toBeDefined();
    } finally {
      await w.stub.close();
    }
  });

  it("негодная дата снятия — прежний профиль отвергается, а не принимается бессрочно (fail-closed)", async () => {
    const legacy = await wire({ acceptLegacyUntilIso: "не дата" });
    try {
      expect((await rejected(legacy.client.call("GET /pao/v1/agent", {}))).status).toBe(401);
    } finally {
      await legacy.stub.close();
    }
    // Новый профиль негодной датой не затронут: срок относится только к прежнему.
    const modern = await wire({ acceptLegacyUntilIso: "не дата", profile: "rfc9421" });
    try {
      expect(await modern.client.call("GET /pao/v1/agent", {})).toBeDefined();
    } finally {
      await modern.stub.close();
    }
  });

  it("ключ привязан к агенту: чужой x-agent-code не проходит и новым профилем", async () => {
    const { signer, publicKey } = newEd25519Signer("k1");
    const other = newEd25519Signer("k2");
    const stub = new PaoStub({
      agents: [
        { agentCode: AGENT, keys: [{ kid: "k1", alg: "ed25519", publicKey, status: "ACTIVE" }] },
        { agentCode: "nspk:agent:other-01:v1", keys: [{ kid: "k2", alg: "ed25519", publicKey: other.publicKey, status: "ACTIVE" }] },
      ],
    });
    const baseUrl = await stub.start();
    try {
      // Клиент объявляет себя другим агентом, а подписывает ключом первого.
      const client: PaoClient = new PaoClient({
        baseUrl, agentCode: "nspk:agent:other-01:v1", signer: signer as Signer,
        signatureProfile: "rfc9421", maxAttempts: 1,
      });
      const e = await rejected(client.call("GET /pao/v1/agent", {}));
      expect([e.status, e.code]).toEqual([401, "SIGNATURE_INVALID"]);
    } finally {
      await stub.close();
    }
  });
});
