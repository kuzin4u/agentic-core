// Состав подписи параметром (К30; передача agentic-ps-platform#39, решение владельца 19.12.2026 14:36,
// развилка 1 — решение чата (РП83) в agentic-core#62).
//
// Правило, которое здесь проверяется, НЕСИММЕТРИЧНО, и в этом весь смысл набора:
//   • состав передан явно  → сверка ТОЧНАЯ: ни лишнего, ни повтора, ни перестановки;
//   • состав не передан    → поведение v0.14.2 без изменений: каждый из DEFAULT_COMPONENTS обязан быть, лишние можно.
// Поэтому почти каждый случай идёт парой «явно / по умолчанию»: иначе набор проверял бы одну половину правила и
// молчал о второй — ровно тот способ ошибиться, из-за которого эта передача и появилась (порядок проверок в двух
// копиях, расхождение не краснеет).
import { describe, it, expect } from "vitest";
import {
  newEd25519Signer, signRequest, signatureBase, contentDigest, verifyRequest, verifyRequestAsync,
  DEFAULT_COMPONENTS,
} from "../src/index.js";

const SKEW = 300;
const T = Date.parse("2026-10-08T08:41:12Z");
const { signer, publicKey } = newEd25519Signer("k-1");

const keySync = () => ({ alg: "ed25519", publicKey, status: "ACTIVE" as const });
const keyAsync = async () => ({ alg: "ed25519", publicKey, status: "ACTIVE" as const });

const optsSync = (components?: readonly string[]) => ({
  now: T, skewSec: SKEW, seenNonce: () => false, ...(components ? { components } : {}),
});
const optsAsync = (components?: readonly string[]) => ({
  now: T, skewSec: SKEW, seenNonce: async () => false, ...(components ? { components } : {}),
});

/** Профиль участника по ПИ-8: тот же порядок, но `x-participant-code` вместо `x-agent-code`. */
const PARTICIPANT = ["@method", "@path", "@query", "content-digest", "x-participant-code", "x-timestamp", "x-nonce"];

const base = (headers: Record<string, string>, body = '{"a":1}') => ({
  method: "POST", path: "/v1/x", query: "", body, headers,
});

const agentHeaders = (extra: Record<string, string> = {}) => ({
  "x-agent-code": "agent-1", "x-timestamp": "2026-10-08T08:41:12Z", "x-nonce": "n-1", ...extra,
});
const participantHeaders = (extra: Record<string, string> = {}) => ({
  "x-participant-code": "bank-1", "x-timestamp": "2026-10-08T08:41:12Z", "x-nonce": "n-2", ...extra,
});

describe("состав подписи параметром: строго при явном составе, прежнее поведение при умолчании", () => {
  it("профиль УЧАСТНИКА принимается при явном составе — и отвергается без него", async () => {
    const s = signRequest(base(participantHeaders()), signer, PARTICIPANT);
    // Ради этого случая всё и делалось: сегодня (v0.14.2) обращение банка отвергается ядром, потому что
    // DEFAULT_COMPONENTS требует x-agent-code, которого у банка нет.
    expect(verifyRequest(s, keySync, optsSync(PARTICIPANT))).toEqual({ ok: true, kid: "k-1" });
    expect(await verifyRequestAsync(s, keyAsync, optsAsync(PARTICIPANT))).toEqual({ ok: true, kid: "k-1" });
    expect(verifyRequest(s, keySync, optsSync()).ok).toBe(false);
    expect((await verifyRequestAsync(s, keyAsync, optsAsync())).ok).toBe(false);
  });

  it("профиль АГЕНТА при умолчании — как был: поведение v0.14.2 не изменилось", async () => {
    const s = signRequest(base(agentHeaders()), signer);
    expect(verifyRequest(s, keySync, optsSync())).toEqual({ ok: true, kid: "k-1" });
    expect(await verifyRequestAsync(s, keyAsync, optsAsync())).toEqual({ ok: true, kid: "k-1" });
    // и он же проходит, если состав агента передан явно — значения совпадают
    expect(verifyRequest(s, keySync, optsSync([...DEFAULT_COMPONENTS]))).toEqual({ ok: true, kid: "k-1" });
  });

  it("ЛИШНИЙ компонент: при явном составе — отказ, при умолчании — принимается (прежнее поведение)", async () => {
    const withExtra = [...DEFAULT_COMPONENTS, "x-extra"];
    const s = signRequest(base(agentHeaders({ "x-extra": "v" })), signer, withExtra);
    // явный состав без x-extra — объявлено больше, чем требуется
    expect(verifyRequest(s, keySync, optsSync([...DEFAULT_COMPONENTS])).ok).toBe(false);
    expect((await verifyRequestAsync(s, keyAsync, optsAsync([...DEFAULT_COMPONENTS]))).ok).toBe(false);
    // умолчание: все DEFAULT_COMPONENTS объявлены, лишний допускается — так было в v0.14.2, и это НЕ дыра подделки:
    // основа считается по объявленному составу, обе стороны считают одно и то же
    expect(verifyRequest(s, keySync, optsSync())).toEqual({ ok: true, kid: "k-1" });
    expect(await verifyRequestAsync(s, keyAsync, optsAsync())).toEqual({ ok: true, kid: "k-1" });
    // а тот же состав, переданный явно, принимается — строгость про РАВЕНСТВО, а не про длину
    expect(verifyRequest(s, keySync, optsSync(withExtra))).toEqual({ ok: true, kid: "k-1" });
  });

  it("ПОВТОР компонента: при явном составе — отказ; при умолчании проходит, как и прежде", async () => {
    const dup = ["@method", ...DEFAULT_COMPONENTS];
    const s = signRequest(base(agentHeaders()), signer, dup);
    expect(verifyRequest(s, keySync, optsSync([...DEFAULT_COMPONENTS])).ok).toBe(false);
    expect((await verifyRequestAsync(s, keyAsync, optsAsync([...DEFAULT_COMPONENTS]))).ok).toBe(false);
    expect(verifyRequest(s, keySync, optsSync()).ok).toBe(true);
  });

  it("ПЕРЕСТАНОВКА: при явном составе — отказ, хотя множество то же", async () => {
    const swapped = ["@path", "@method", "@query", "content-digest", "x-agent-code", "x-timestamp", "x-nonce"];
    const s = signRequest(base(agentHeaders()), signer, swapped);
    expect(verifyRequest(s, keySync, optsSync([...DEFAULT_COMPONENTS])).ok).toBe(false);
    expect((await verifyRequestAsync(s, keyAsync, optsAsync([...DEFAULT_COMPONENTS]))).ok).toBe(false);
    // сам по себе порядок законен: с ним же в требовании — принимается
    expect(verifyRequest(s, keySync, optsSync(swapped))).toEqual({ ok: true, kid: "k-1" });
    // при умолчании перестановка проходила и в v0.14.2
    expect(verifyRequest(s, keySync, optsSync()).ok).toBe(true);
  });

  it("НЕДОСТАЧА компонента — отказ в обоих режимах (этого v0.14.2 уже не пропускал)", async () => {
    const short = ["@method", "@path", "@query", "content-digest", "x-timestamp", "x-nonce"];
    const s = signRequest(base(agentHeaders()), signer, short);
    expect(verifyRequest(s, keySync, optsSync([...DEFAULT_COMPONENTS])).ok).toBe(false);
    expect(verifyRequest(s, keySync, optsSync()).ok).toBe(false);
    expect((await verifyRequestAsync(s, keyAsync, optsAsync())).ok).toBe(false);
  });

  it("явный состав не отменяет остальных проверок: digest, окно времени и nonce", async () => {
    const s = signRequest(base(participantHeaders()), signer, PARTICIPANT);
    // тело подменено — digest не сойдётся
    expect(verifyRequest({ ...s, body: '{"a":2}' }, keySync, optsSync(PARTICIPANT)).ok).toBe(false);
    // метка времени вне окна
    expect(verifyRequest(s, keySync, { ...optsSync(PARTICIPANT), now: T + 3_600_000 }).ok).toBe(false);
    // nonce уже видели
    expect(verifyRequest(s, keySync, { ...optsSync(PARTICIPANT), seenNonce: () => true }).ok).toBe(false);
    expect(await verifyRequestAsync(s, keyAsync, { ...optsAsync(PARTICIPANT), seenNonce: async () => true }))
      .toEqual({ ok: false, code: "SIGNATURE_INVALID" });
  });

  it("компонент объявлен, но заголовка нет: основа не строится — отказ, а не исключение наружу", () => {
    const s = signRequest(base(agentHeaders()), signer);
    const headers = { ...s.headers };
    const broken = ["@method", "@path", "@query", "content-digest", "x-agent-code", "x-timestamp", "x-nonce", "x-absent"];
    headers["signature-input"] = `sig1=(${broken.map((c) => `"${c}"`).join(" ")});keyid="k-1";alg="ed25519"`;
    expect(() => verifyRequest({ ...s, headers }, keySync, optsSync(broken))).not.toThrow();
    expect(verifyRequest({ ...s, headers }, keySync, optsSync(broken)).ok).toBe(false);
  });

  it("подписанное одним составом не принимается требованием другого состава той же длины", async () => {
    // Профиль участника и профиль агента — одинаковой длины и различаются одним компонентом. Если бы сверка шла
    // по длине или по множеству имён «примерно», этот случай прошёл бы молча.
    const s = signRequest(base(participantHeaders()), signer, PARTICIPANT);
    expect(verifyRequest(s, keySync, optsSync([...DEFAULT_COMPONENTS])).ok).toBe(false);
    expect((await verifyRequestAsync(s, keyAsync, optsAsync([...DEFAULT_COMPONENTS]))).ok).toBe(false);
  });

  it("ПУСТОЙ состав: подпись над пустой основой не принимается (К39.2а, находка ревью чата)", async () => {
    // Случай подобран так, чтобы его держало ИМЕННО правило, а не побочный барьер. Обращение подписано пустым
    // составом: `Signature-Input` = `sig1=()`, основа подписи — пустая строка, то есть подпись не связана ни с
    // методом, ни с путём, ни с телом, ни с заголовками. Требование тоже пустое — значит сверка составов сошлась бы
    // («пустое равно пустому»), цифровая подпись сошлась бы тоже, и единственное, что отвергает обращение, —
    // явный запрет пустого состава. Снять его — случай краснеет; это проверено поломкой.
    const s = signRequest(base(agentHeaders()), signer, []);
    expect(s.headers["signature-input"]).toContain("sig1=()");
    expect(verifyRequest(s, keySync, optsSync([])).ok).toBe(false);
    expect((await verifyRequestAsync(s, keyAsync, optsAsync([]))).ok).toBe(false);
    // и подпись над пустой основой не годится ни под какое непустое требование
    expect(verifyRequest(s, keySync, optsSync([...DEFAULT_COMPONENTS])).ok).toBe(false);
    expect(verifyRequest(s, keySync, optsSync()).ok).toBe(false);
  });

  it("пустой требуемый состав против обычного обращения — отказ", async () => {
    const s = signRequest(base(agentHeaders()), signer);
    expect(verifyRequest(s, keySync, optsSync([])).ok).toBe(false);
    expect((await verifyRequestAsync(s, keyAsync, optsAsync([]))).ok).toBe(false);
  });

  it("ПУСТОЙ объявленный состав (`sig1=()`) — отказ, и не по форме разбора", () => {
    const s = signRequest(base(agentHeaders()), signer);
    const headers = { ...s.headers, "signature-input": 'sig1=();keyid="k-1";alg="ed25519"' };
    // Случай стоит ПАРОЙ к предыдущему: пустым может оказаться любая из двух сторон сверки.
    expect(verifyRequest({ ...s, headers }, keySync, optsSync()).ok).toBe(false);
    expect(verifyRequest({ ...s, headers }, keySync, optsSync([...DEFAULT_COMPONENTS])).ok).toBe(false);
    // и при пустом требовании тоже — иначе «пустое равно пустому» дало бы приём
    expect(verifyRequest({ ...s, headers }, keySync, optsSync([])).ok).toBe(false);
  });

  it("основа подписи у профиля участника строится по его составу — сверка с signatureBase", () => {
    const req = base(participantHeaders());
    const withDigest = { ...req, headers: { ...req.headers, "content-digest": contentDigest(req.body) } };
    const b = signatureBase(withDigest, PARTICIPANT);
    expect(b).toContain('"x-participant-code": bank-1');
    expect(b).not.toContain("x-agent-code");
    expect(b.split("\n").length).toBe(PARTICIPANT.length);
  });
});
