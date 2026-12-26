// Повтор обращения на краю окна времени у продавца: `nonce` хранится 2 × skew и ни мигом дольше, поэтому и обращение обязано
// перестать быть годным не позже. Хранилище — настоящее, с самым коротким разрешённым сроком; профили — оба.
import { describe, expect, it } from "vitest";
import { sign } from "node:crypto";
import { AsyncMemoryNonceStore, contentDigest, signMessage, signRequest, type HttpLike, type Signer } from "../src/index.js";
import { MerchantAgentVerifier } from "../src/merchant/index.js";
import { agentKey } from "./merchant-keys.js";

const T0 = 1_800_000_000_000;
const SKEW = 30;
const RETAIN = 2 * SKEW * 1000;
const A = "nspk:agent:a:v1";
const REFUSED = { kind: "refused", code: "SIGNATURE_INVALID" };

type Key = ReturnType<typeof agentKey>;
const signerOf = (k: Key): Signer => ({ kid: k.jwk.kid, alg: "ed25519", sign: (d) => sign(null, d, k.privateKey) });
const keyFor = (): Key => agentKey(A, T0 / 1000 - 3600, T0 / 1000 + 3600);

const legacy = (k: Key, at: number): HttpLike =>
  signRequest({ method: "POST", path: "/pay", query: "", headers: { "x-agent-code": A, "x-timestamp": new Date(at).toISOString(), "x-nonce": "n" }, body: "{}" }, signerOf(k));

const full = (k: Key, at: number, extra = ""): HttpLike => {
  const headers: Record<string, string> = { host: "shop.example", "x-agent-code": A, "content-digest": contentDigest("{}") };
  const signer = signerOf(k);
  const msg = { method: "POST", scheme: "https", authority: "shop.example", path: "/pay", headers };
  const signed = signMessage(msg, signer, {
    components: ["@method", "@target-uri", "x-agent-code", "content-digest"].map((name) => ({ name })), created: at / 1000, nonce: "n",
  });
  if (extra === "") return { method: "POST", path: "/pay", headers: { ...headers, ...signed }, body: "{}" };
  // Параметр, которого подпись ядра не ставит: основа собирается руками, подпись верная.
  const input = `${signed["signature-input"]}${extra}`;
  const base = `"@method": POST\n"@target-uri": https://shop.example/pay\n"x-agent-code": ${A}\n"content-digest": ${headers["content-digest"]}\n"@signature-params": ${input.replace(/^[^=]+=/, "")}`;
  const label = input.slice(0, input.indexOf("="));
  return { method: "POST", path: "/pay", headers: { ...headers, "signature-input": input, signature: `${label}=:${sign(null, Buffer.from(base), k.privateKey).toString("base64")}:` }, body: "{}" };
};

function shop(k: Key) {
  let t = T0;
  /** Вызывается во время чтения каталога: столько оно длится и что за это время происходит. */
  let reading: () => Promise<void> = async () => {};
  const nonces = new AsyncMemoryNonceStore({ retainMs: RETAIN, skewSec: SKEW, now: () => t });
  const v = new MerchantAgentVerifier(async () => (await reading(), { body: { keys: [k.jwk] }, maxAgeSec: 1 }), {
    skewSec: SKEW, nonces, defaultMaxAgeSec: 1, refetchMinSec: 1, now: () => t,
  });
  return { v, nonces, set: (ms: number) => void (t = ms), whileReading: (f: () => Promise<void>) => void (reading = f) };
}

describe.each([["прежний профиль", legacy], ["полный профиль", full]] as const)("край окна у продавца: %s", (_name, make) => {
  it("после очистки nonce то же обращение не проходит, какой бы ни была доля секунды", async () => {
    for (const fraction of [0, 1, 500, 999]) {
      for (const step of [RETAIN - 1, RETAIN, RETAIN + 1, RETAIN + 999]) {
        const k = keyFor(), s = shop(k);
        const req = make(k, T0 + SKEW * 1000);
        s.set(T0 + fraction);
        expect((await s.v.verify(req)).kind, `первое, +${fraction}`).toBe("agent");
        s.set(T0 + fraction + step);
        await s.nonces.purge();
        expect(await s.v.verify(req), `+${fraction}, через ${step} мс`).toEqual(REFUSED);
      }
    }
  });

  it("каталог читается долго, nonce за это время стёрт — отказ", async () => {
    const k = keyFor(), s = shop(k);
    const req = make(k, T0 + SKEW * 1000);
    expect((await s.v.verify(req)).kind).toBe("agent");
    s.set(T0 + RETAIN);
    s.whileReading(async () => {
      s.set(T0 + RETAIN + 5000);
      await s.nonces.purge();
    });
    expect(await s.v.verify(req)).toEqual(REFUSED);
  });

  it("окно включительно с обеих сторон, на миллисекунду дальше — отказ", async () => {
    for (const [shift, ok] of [[-SKEW * 1000 - 1, false], [-SKEW * 1000, true], [SKEW * 1000, true], [SKEW * 1000 + 1, false]] as const) {
      const k = keyFor(), s = shop(k);
      s.set(T0 + shift);
      expect((await s.v.verify(make(k, T0))).kind, String(shift)).toBe(ok ? "agent" : "refused");
    }
  });
});

describe("срок подписи expires", () => {
  it("не числом — отказ, а не «срока нет»; числом — по часам", async () => {
    for (const [extra, ok] of [[`;expires="${T0 / 1000 + 60}"`, false], [";expires=soon", false], [`;expires=${T0 / 1000 - 1}`, false], [`;expires=${T0 / 1000 + 60}`, true]] as const) {
      const k = keyFor(), s = shop(k);
      expect((await s.v.verify(full(k, T0, extra))).kind, extra).toBe(ok ? "agent" : "refused");
    }
  });
});
