// Прогон раздела `http_signature` векторов (К30, кирпич К39.4).
//
// Назначение раздела — внешнее: потребителю (платформе с профилем участника по ПИ-8) нечем было сверить СВОЮ проверку
// подписи с ядром. Векторы RFC 9421 в ядре есть, но они внутренние: они проверяют ядро против RFC, а не чужую
// реализацию против ядра.
//
// Этот тест — сторона ядра той же сверки: он читает вектор как чужой потребитель и прогоняет его через публичный API.
// По правилу векторов прогон ПАДАЕТ на неизвестном поле случая, а не пропускает его молча: иначе добавленный
// впоследствии случай оказался бы «пройденным», ни разу не выполнившись, — то же самое, что пропущенный шаг CI,
// засчитанный за успех.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { verifyRequest, verifyRequestAsync, signatureBase, contentDigest, DEFAULT_COMPONENTS } from "../src/index.js";

type SigCase = {
  name: string;
  why?: string;
  request: { method: string; path: string; query: string; body: string; headers: Record<string, string> };
  sign_components: string[];
  verify_components: string[] | null;
  signature_base: string;
  signature: string;
  signature_input: string;
  now_ms: number;
  skew_sec: number;
  seen_nonce: boolean;
  body_override?: string;
  expect: { ok: true; kid: string } | { ok: false; code: string };
};

const V = JSON.parse(readFileSync(new URL("../vectors/vectors.json", import.meta.url), "utf8")) as {
  version: number;
  http_signature: { key: { kid: string; public_key_hex: string; alg: string }; default_components: string[]; cases: SigCase[] };
};

/** Поля, которые этот прогон умеет исполнять. Неизвестное поле — отказ прогона. */
const KNOWN_FIELDS = new Set([
  "name", "why", "request", "sign_components", "verify_components", "signature_base", "signature",
  "signature_input", "now_ms", "skew_sec", "seen_nonce", "body_override", "expect",
]);

/** Открытый ключ вектора — сырые 32 байта, ядру нужен SPKI в base64 (как в реестре ключей). */
const spkiBase64 = (hex: string) =>
  Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(hex, "hex")]).toString("base64");

describe("векторы http_signature: сторона ядра (К39.4)", () => {
  const { key, cases, default_components } = V.http_signature;
  const publicKey = spkiBase64(key.public_key_hex);
  const lookup = () => ({ alg: key.alg, publicKey, status: "ACTIVE" as const });

  it("версия векторов поднята, раздел на месте, случаи не пусты", () => {
    expect(V.version).toBe(3);
    expect(cases.length).toBeGreaterThanOrEqual(12);
    // Умолчание в векторе обязано совпадать с умолчанием кода, иначе вектор проверяет не тот профиль.
    expect(default_components).toEqual([...DEFAULT_COMPONENTS]);
  });

  it("неизвестное поле случая — отказ прогона, а не пропуск", () => {
    const alien = { ...cases[0]!, hithero_unknown: 1 } as unknown as Record<string, unknown>;
    const unknown = Object.keys(alien).filter((k) => !KNOWN_FIELDS.has(k));
    expect(unknown).toEqual(["hithero_unknown"]);
  });

  for (const c of cases) {
    it(`${c.name}: ${c.why ?? ""}`, async () => {
      const unknown = Object.keys(c).filter((k) => !KNOWN_FIELDS.has(k));
      if (unknown.length > 0) throw new Error(`вектор http_signature: неизвестные поля случая ${c.name}: ${unknown.join(", ")}`);

      // Основа подписи — сверка побайтная: вектор посчитан генератором независимо от src.
      if (c.sign_components.length > 0) {
        expect(signatureBase(c.request, c.sign_components)).toBe(c.signature_base);
      }
      // content-digest в векторе обязан отвечать телу, которым подписывали.
      expect(c.request.headers["content-digest"]).toBe(contentDigest(c.request.body));

      const headers = { ...c.request.headers, "signature-input": c.signature_input, signature: `sig1=:${c.signature}:` };
      const body = c.body_override ?? c.request.body;
      const req = { method: c.request.method, path: c.request.path, query: c.request.query, headers, body };
      const opts = {
        now: c.now_ms, skewSec: c.skew_sec,
        ...(c.verify_components !== null ? { components: c.verify_components } : {}),
      };

      const sync = verifyRequest(req, lookup, { ...opts, seenNonce: () => c.seen_nonce });
      const async_ = await verifyRequestAsync(req, async () => lookup(), { ...opts, seenNonce: async () => c.seen_nonce });

      if (c.expect.ok) {
        expect(sync).toEqual({ ok: true, kid: c.expect.kid });
        expect(async_).toEqual({ ok: true, kid: c.expect.kid });
      } else {
        expect(sync).toEqual({ ok: false, code: c.expect.code });
        expect(async_).toEqual({ ok: false, code: c.expect.code });
      }
    });
  }
});
