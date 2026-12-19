// Генератор тестовых векторов. Запускать после изменения алгоритмов: node vectors/gen.mjs
import { createHash, createPrivateKey, createPublicKey, sign as cSign } from "node:crypto";
import { writeFileSync } from "node:fs";
const canon = (v) => v === null || typeof v !== "object" ? JSON.stringify(v) : Array.isArray(v) ? "[" + v.map(canon).join(",") + "]" : "{" + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}";
const sha = (s) => createHash("sha256").update(s).digest("hex");
const canonical = [
  { input: { b: 2, a: 1 } },
  { input: { aoi: { mandate_id: "MND-8f31c0", agent_code: "nspk:agent:buyref-01:v3", indicator: true }, amount: 189000, currency: "RUB" } },
  { input: ["я", { z: null, "ю": [1, 2] }] },
].map((x) => ({ ...x, canonical: canon(x.input), sha256: sha(canon(x.input)) }));
const at = "2026-10-08T00:00:00.000Z";
const e1b = { seq: 1, at, kind: "mandate", ref: "MND-1", parent_ref: null, payload: { amount_limit: 500000 }, prev_hash: "0".repeat(64) };
const h1 = sha(canon(e1b));
const e2b = { seq: 2, at, kind: "mandate", ref: "MND-2", parent_ref: "MND-1", payload: { amount_limit: 189000 }, prev_hash: h1 };
const journal = [{ ...e1b, hash: h1 }, { ...e2b, hash: sha(canon(e2b)) }];
// Начало именованной цепочки (К6 п. 8): sha256("core_journal:" + chain), UTF-8 без нормализации Unicode.
// «й» одним кодом (NFC) и «и» + краткая (NFD) дают разные начала — правило закреплено вектором.
const journal_chain_genesis = ["mandates:client-42", "журнал-сделок", "\u0439", "\u0438\u0306"].map((chain) => ({
  chain, chain_utf8_hex: Buffer.from(chain, "utf8").toString("hex"), genesis: sha("core_journal:" + chain),
}));
// Суммы (К9): целые минимальные единицы + код валюты; ожидания считаются здесь отдельно от src, через BigInt.
const M = Number.MAX_SAFE_INTEGER;
const CUR = /^[A-Z][A-Z0-9]{2,11}$/;
const m = (amount, currency) => ({ amount, currency });
const valid = (x) => Number.isSafeInteger(x.amount) && x.amount >= 0 && CUR.test(x.currency);
const err = (x) => !Number.isSafeInteger(x.amount) || x.amount < 0 ? "BAD_AMOUNT" : "BAD_CURRENCY";
const vMoney = (a) => valid(a) ? { result: a } : { error: err(a) };
const vAdd = (a, b) => {
  for (const x of [a, b]) if (!valid(x)) return { error: err(x) };
  if (a.currency !== b.currency) return { error: "CURRENCY_MISMATCH" };
  const s = a.amount + b.amount;
  return Number.isSafeInteger(s) ? { result: m(s, a.currency) } : { error: "BAD_AMOUNT" };
};
const vSplit = (t, w) => {
  if (!valid(t)) return { error: err(t) };
  if (w.length === 0 || !w.every((x) => Number.isSafeInteger(x) && x >= 0)) return { error: "BAD_WEIGHTS" };
  const sum = w.reduce((a, x) => a + BigInt(x), 0n);
  if (sum === 0n) return { error: "BAD_WEIGHTS" };
  const parts = w.map((x) => (BigInt(t.amount) * BigInt(x)) / sum);
  let last = w.length - 1; while (w[last] === 0) last--;
  parts[last] += BigInt(t.amount) - parts.reduce((a, b) => a + b, 0n);
  return { result: parts.map((p) => m(Number(p), t.currency)) };
};
const money = [
  ...[m(189000, "RUB"), m(1500, "JPY"), m(12345, "KWD"), m(2500000, "USDC"), m(0, "RUB"), m(M, "USDC"),
    m(M + 1, "RUB"), m(-1, "RUB"), m(1.5, "RUB"), m(1, "rub"), m(1, "RU"), m(1, "1AB")].map((a) => ({ op: "money", args: [a], ...vMoney(a) })),
  ...[[m(150, "JPY"), m(50, "JPY")], [m(M - 2, "USDC"), m(2, "USDC")], [m(M, "RUB"), m(1, "RUB")], [m(100, "RUB"), m(100, "USD")],
    [m(1, "KWD"), m(1, "kwd")]].map((args) => ({ op: "add", args, ...vAdd(...args) })),
  ...[[m(100001, "RUB"), [1, 1, 1]], [m(5, "RUB"), [1, 1, 0]], [m(7, "KWD"), [0, 3, 0, 0]], [m(1000000, "USDC"), [2500, 7500]],
    [m(M, "USDC"), [3, 1]], [m(10, "RUB"), [0, 0]], [m(10, "RUB"), [0.5, 0.5]], [m(10, "RUB"), []]]
    .map((args) => ({ op: "split", args, ...vSplit(...args) })),
];
// Удержания (К9 пп. 5–6): суммы с валютой; available — Money.
const R = (n) => m(n, "RUB");
const holds = [
  { op: ["open", "MND-1", R(500000)], available: R(500000) },
  { op: ["reserve", "MND-1", R(189000), "OP-1"], available: R(311000) },
  { op: ["reserve", "MND-1", R(340000), "OP-2"], error: "INSUFFICIENT", available: R(311000) },
  { op: ["reserve", "MND-1", m(1000, "USD"), "OP-USD"], error: "CURRENCY_MISMATCH", available: R(311000) },
  { op: ["reserve", "MND-1", m(189000, "USD"), "OP-1"], error: "REF_CONFLICT", available: R(311000) },
  { op: ["reserve", "MND-1", R(189000), "OP-1"], available: R(311000) },
  { op: ["open", "MND-1", R(500000)], available: R(311000) },
  { op: ["open", "MND-1", R(600000)], error: "ACCOUNT_CONFLICT", available: R(311000) },
  { op: ["open", "MND-1", m(500000, "USD")], error: "ACCOUNT_CONFLICT", available: R(311000) },
  { op: ["open", "MND-2", m(500000, "rub")], error: "BAD_CURRENCY", available: R(311000) },
  { op: ["reserve", "MND-1", m(1000, "rub"), "OP-rub"], error: "BAD_CURRENCY", available: R(311000) },
  { op: ["commit", "OP-1", m(150000, "USD"), true], error: "CURRENCY_MISMATCH", available: R(311000) },
  { op: ["commit", "OP-1", R(150000), true], available: R(350000) },
  { op: ["reserve", "MND-1", R(100000), "OP-3", 1000], available: R(250000) },
  { op: ["expire", 2000], available: R(350000) },
  { op: ["reserve", "MND-1", R(50000), "OP-4"], available: R(300000) },
  { op: ["release", "OP-4"], available: R(350000) },
  { op: ["release", "OP-4"], available: R(350000) },
  { op: ["commit", "OP-4", R(1000)], error: "BAD_STATE", available: R(350000) },
];
// setLimit (К20 п. 3): отдельный сценарий на своём счёте, раздел holds не меняется; шаг проверяет available и account.
const A = (limit, committed, reserved, version) => ({ limit, committed, reserved, version });
/** То же со сверкой версии записи источника (К38.4): поле проверяется отдельно от `version` счёта — они не связаны. */
const AV = (limit, committed, reserved, version, source_version) => ({ limit, committed, reserved, version, source_version });
const holds_set_limit = [
  { op: ["open", "LIM-1", R(100000)], available: R(100000), account: A(100000, 0, 0, 0) },
  { op: ["reserve", "LIM-1", R(60000), "L-1"], available: R(40000), account: A(100000, 0, 60000, 1) },
  { op: ["commit", "L-1", R(20000)], available: R(40000), account: A(100000, 20000, 40000, 2) },
  { op: ["setLimit", "LIM-1", R(150000)], available: R(90000), account: A(150000, 20000, 40000, 3) },
  { op: ["setLimit", "LIM-1", R(150000)], available: R(90000), account: A(150000, 20000, 40000, 3) },
  { op: ["setLimit", "LIM-1", R(59999)], error: "LIMIT_BELOW_USED", available: R(90000), account: A(150000, 20000, 40000, 3) },
  { op: ["setLimit", "LIM-1", R(60000)], available: R(0), account: A(60000, 20000, 40000, 4) },
  { op: ["reserve", "LIM-1", R(1), "L-2"], error: "INSUFFICIENT", available: R(0), account: A(60000, 20000, 40000, 4) },
  { op: ["open", "LIM-1", R(100000)], error: "ACCOUNT_CONFLICT", available: R(0), account: A(60000, 20000, 40000, 4) },
  { op: ["open", "LIM-1", R(60000)], available: R(0), account: A(60000, 20000, 40000, 4) },
  { op: ["setLimit", "LIM-1", m(60000, "USD")], error: "CURRENCY_MISMATCH", available: R(0), account: A(60000, 20000, 40000, 4) },
  { op: ["setLimit", "LIM-1", m(60000, "rub")], error: "BAD_CURRENCY", available: R(0), account: A(60000, 20000, 40000, 4) },
  { op: ["setLimit", "LIM-1", R(-1)], error: "BAD_AMOUNT", available: R(0), account: A(60000, 20000, 40000, 4) },
  { op: ["setLimit", "LIM-1", R(1.5)], error: "BAD_AMOUNT", available: R(0), account: A(60000, 20000, 40000, 4) },
  { op: ["setLimit", "LIM-2", R(60000)], error: "UNKNOWN_ACCOUNT", available: R(0), account: A(60000, 20000, 40000, 4) },
  { op: ["release", "L-1"], available: R(40000), account: A(60000, 20000, 0, 5) },
  { op: ["setLimit", "LIM-1", R(0)], error: "LIMIT_BELOW_USED", available: R(40000), account: A(60000, 20000, 0, 5) },
  { op: ["setLimit", "LIM-1", R(20000)], available: R(0), account: A(20000, 20000, 0, 6) },
  // Версия записи источника (К30, кирпич К38.4). Счёт сюда пришёл БЕЗ версии, поэтому первая запись с любой версией
  // принимается, а дальше работает монотонность. Шаги идут на том же счёте, что и выше: состояние накапливается.
  { op: ["setLimit", "LIM-1", R(30000), { sourceVersion: 4 }], available: R(10000), account: AV(30000, 20000, 0, 7, 4) },
  // Устаревшая запись: предел не меняется, сохранённая версия остаётся прежней.
  { op: ["setLimit", "LIM-1", R(90000), { sourceVersion: 3 }], error: "LIMIT_STALE", available: R(10000), account: AV(30000, 20000, 0, 7, 4) },
  // Равная версия — тоже устаревшая: запись уже учтена.
  { op: ["setLimit", "LIM-1", R(90000), { sourceVersion: 4 }], error: "LIMIT_STALE", available: R(10000), account: AV(30000, 20000, 0, 7, 4) },
  // Предел не изменился, но версия новее: version счёта НЕ растёт, source_version растёт.
  { op: ["setLimit", "LIM-1", R(30000), { sourceVersion: 6 }], available: R(10000), account: AV(30000, 20000, 0, 7, 6) },
  // Следствие предыдущего шага: версия 5 теперь устарела, хотя предел ею не менялся ни разу.
  { op: ["setLimit", "LIM-1", R(50000), { sourceVersion: 5 }], error: "LIMIT_STALE", available: R(10000), account: AV(30000, 20000, 0, 7, 6) },
  // Порядок проверок: версия раньше предела. Запись ниже использованного И устаревшая → LIMIT_STALE, не LIMIT_BELOW_USED.
  { op: ["setLimit", "LIM-1", R(0), { sourceVersion: 2 }], error: "LIMIT_STALE", available: R(10000), account: AV(30000, 20000, 0, 7, 6) },
  // Негодная версия — свой код, а не тихий приём «как будто не передали».
  { op: ["setLimit", "LIM-1", R(40000), { sourceVersion: -1 }], error: "BAD_SOURCE_VERSION", available: R(10000), account: AV(30000, 20000, 0, 7, 6) },
  { op: ["setLimit", "LIM-1", R(40000), { sourceVersion: 1.5 }], error: "BAD_SOURCE_VERSION", available: R(10000), account: AV(30000, 20000, 0, 7, 6) },
  // Без версии — поведение v0.14.2: предел меняется, сохранённая версия не трогается.
  { op: ["setLimit", "LIM-1", R(45000)], available: R(25000), account: AV(45000, 20000, 0, 8, 6) },
  // И после записи без версии монотонность считается от прежней сохранённой: 6 устарела, 7 проходит.
  { op: ["setLimit", "LIM-1", R(46000), { sourceVersion: 6 }], error: "LIMIT_STALE", available: R(25000), account: AV(45000, 20000, 0, 8, 6) },
  { op: ["setLimit", "LIM-1", R(46000), { sourceVersion: 7 }], available: R(26000), account: AV(46000, 20000, 0, 9, 7) },
];
// Слабые открытые ключи Ed25519 (К10): 32 байта точки в hex, ответ isWeakEd25519 — по построению, не из кода ядра.
// Точки малого порядка — независимый список (как блок-лист libsodium); y ≥ p и x = 0 со знаковым битом — неканонические.
const ed25519_weak_keys = [
  ...[
    "0100000000000000000000000000000000000000000000000000000000000000",
    "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "0000000000000000000000000000000000000000000000000000000000000000",
    "0000000000000000000000000000000000000000000000000000000000000080",
    "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
    "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
    "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
    "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
  ].map((point) => ({ point, weak: true, why: "small_order" })),
  { point: "0100000000000000000000000000000000000000000000000000000000000080", weak: true, why: "non_canonical: нейтраль, x = 0 со знаковым битом" },
  { point: "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff", weak: true, why: "non_canonical: y = −1, x = 0 со знаковым битом" },
  { point: "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", weak: true, why: "non_canonical: y = p" },
  { point: "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", weak: true, why: "non_canonical: y = p + 1" },
  { point: "f0ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", weak: true, why: "non_canonical: y = p + 3 (точка большого порядка y = 3)" },
  { point: "02" + "00".repeat(31), weak: true, why: "off_curve: y = 2" },
  { point: "00".repeat(31), weak: true, why: "length: 31 байт" },
  { point: "58" + "66".repeat(31) + "00", weak: true, why: "length: 33 байта" },
  { point: "58" + "66".repeat(31), weak: false, why: "base_point: B, RFC 8032 §5.1" },
  { point: "03" + "00".repeat(31), weak: false, why: "valid: y = 3, каноническая запись" },
  { point: "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", weak: false, why: "valid: RFC 8032 §7.1, тест 1" },
];
// ── Подпись HTTP-обращений (К30; передача agentic-ps-platform#39) ───────────────────────────────────────────────────
// Зачем раздел нужен: потребителю (платформе — профиль участника по ПИ-8) нечем было сверить СВОЮ проверку подписи с
// ядром. Векторы RFC 9421 в ядре есть (tests/http-signatures-vectors.test.ts, эталоны приложения B), но они внутри и
// проверяют ядро против RFC, а не чужую реализацию против ядра.
// Как и весь файл, раздел считается ЗДЕСЬ, своей реализацией, а не вызовом src: вектор, посчитанный тем же кодом,
// который он проверяет, не доказывает ничего.
// Ключ — стендовый, выведен из постоянного зерна (RFC 8032 §7.1, тест 1): ни один боевой ключ сюда не попадает.
const SEED_HEX = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
const pkcs8 = Buffer.from("302e020100300506032b657004220420" + SEED_HEX, "hex");
const sigKey = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
const pubRaw = createPublicKey(sigKey).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
const digestOf = (body) => "sha-256=:" + createHash("sha256").update(body).digest("base64") + ":";
/** Основа подписи — независимая запись правила: по объявленному составу, по одной строке на компонент. */
const baseOf = (req, components) => {
  const h = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v]));
  return components.map((c) => {
    if (c === "@method") return `"@method": ${req.method.toUpperCase()}`;
    if (c === "@path") return `"@path": ${req.path}`;
    if (c === "@query") return `"@query": ?${req.query ?? ""}`;
    if (h[c] === undefined) throw new Error(`вектор: компонент ${c} объявлен, а заголовка нет`);
    return `"${c}": ${h[c]}`;
  }).join("\n");
};
const AGENT_COMPONENTS = ["@method", "@path", "@query", "content-digest", "x-agent-code", "x-timestamp", "x-nonce"];
const PARTICIPANT_COMPONENTS = ["@method", "@path", "@query", "content-digest", "x-participant-code", "x-timestamp", "x-nonce"];
const SIG_AT = "2026-10-08T08:41:12Z";
const SIG_NOW = Date.parse(SIG_AT);
/** Шаг вектора: подписать профилем `sign_components`, проверить требованием `verify_components`, ждать `expect`. */
const sigCase = ({ name, req, sign_components, verify_components, expect: exp, now = SIG_NOW, skew_sec = 300, seen_nonce = false, body_override, why }) => {
  const headers = { ...req.headers, "content-digest": digestOf(req.body) };
  const withDigest = { ...req, headers };
  const base = baseOf(withDigest, sign_components);
  const signature = cSign(null, Buffer.from(base), sigKey).toString("base64");
  return {
    name, why,
    request: { method: withDigest.method, path: withDigest.path, query: withDigest.query ?? "", body: withDigest.body, headers },
    sign_components, verify_components, signature_base: base, signature,
    signature_input: `sig1=(${sign_components.map((c) => `"${c}"`).join(" ")});keyid="k-vec";alg="ed25519"`,
    now_ms: now, skew_sec, seen_nonce, expect: exp,
    ...(body_override !== undefined ? { body_override } : {}),
  };
};
const agentReq = (extra = {}) => ({
  method: "POST", path: "/v1/authorize", query: "a=1", body: '{"amount":189000,"currency":"RUB"}',
  headers: { "x-agent-code": "nspk:agent:buyref-01:v3", "x-timestamp": SIG_AT, "x-nonce": "n-vec-1", ...extra },
});
const participantReq = (extra = {}) => ({
  method: "POST", path: "/v1/participants/notify", query: "", body: '{"event":"MANDATE_REVOKED"}',
  headers: { "x-participant-code": "bank:test", "x-timestamp": SIG_AT, "x-nonce": "n-vec-2", ...extra },
});
const http_signature = {
  key: {
    alg: "ed25519", kid: "k-vec", public_key_hex: pubRaw, private_seed_hex: SEED_HEX,
    why: "стендовый ключ из постоянного зерна RFC 8032 §7.1 (тест 1); боевых ключей в векторах нет",
  },
  default_components: AGENT_COMPONENTS,
  cases: [
    sigCase({ name: "agent_ok", req: agentReq(), sign_components: AGENT_COMPONENTS, verify_components: null, expect: { ok: true, kid: "k-vec" },
      why: "профиль агента, требование не задано — умолчание DEFAULT_COMPONENTS" }),
    sigCase({ name: "participant_ok_explicit", req: participantReq(), sign_components: PARTICIPANT_COMPONENTS, verify_components: PARTICIPANT_COMPONENTS,
      expect: { ok: true, kid: "k-vec" }, why: "профиль участника ПИ-8: принимается только при явно заданном составе" }),
    sigCase({ name: "participant_rejected_by_default", req: participantReq(), sign_components: PARTICIPANT_COMPONENTS, verify_components: null,
      expect: { ok: false, code: "SIGNATURE_INVALID" }, why: "тот же запрос без явного состава: умолчание требует x-agent-code" }),
    sigCase({ name: "extra_component_strict", req: agentReq({ "x-extra": "v" }), sign_components: [...AGENT_COMPONENTS, "x-extra"],
      verify_components: AGENT_COMPONENTS, expect: { ok: false, code: "SIGNATURE_INVALID" }, why: "явный состав — ровно: лишний компонент отвергается" }),
    sigCase({ name: "extra_component_default_ok", req: agentReq({ "x-extra": "v" }), sign_components: [...AGENT_COMPONENTS, "x-extra"],
      verify_components: null, expect: { ok: true, kid: "k-vec" }, why: "при умолчании лишний компонент допускается — поведение v0.14.2 сохранено" }),
    sigCase({ name: "duplicate_component_strict", req: agentReq(), sign_components: ["@method", ...AGENT_COMPONENTS], verify_components: AGENT_COMPONENTS,
      expect: { ok: false, code: "SIGNATURE_INVALID" }, why: "повтор компонента при явном составе — отказ" }),
    sigCase({ name: "reordered_strict", req: agentReq(),
      sign_components: ["@path", "@method", "@query", "content-digest", "x-agent-code", "x-timestamp", "x-nonce"],
      verify_components: AGENT_COMPONENTS, expect: { ok: false, code: "SIGNATURE_INVALID" }, why: "перестановка при явном составе — отказ, хотя множество то же" }),
    sigCase({ name: "missing_component", req: agentReq(), sign_components: ["@method", "@path", "@query", "content-digest", "x-timestamp", "x-nonce"],
      verify_components: null, expect: { ok: false, code: "SIGNATURE_INVALID" }, why: "недостача компонента — отказ и при умолчании" }),
    sigCase({ name: "empty_components", req: agentReq(), sign_components: [], verify_components: [], expect: { ok: false, code: "SIGNATURE_INVALID" },
      why: "пустой состав: основа пуста, подпись не связана ни с чем — fail-closed с обеих сторон (К39.2а)" }),
    sigCase({ name: "digest_mismatch", req: agentReq(), sign_components: AGENT_COMPONENTS, verify_components: null, expect: { ok: false, code: "SIGNATURE_INVALID" },
      body_override: '{"amount":1,"currency":"RUB"}',
      why: "тело подменено ПОСЛЕ подписи: проверять с body_override вместо request.body. Подпись при этом верна — отказ обязан прийти именно на content-digest, а не на разборе подписи" }),
    sigCase({ name: "outside_window", req: agentReq(), sign_components: AGENT_COMPONENTS, verify_components: null, now: SIG_NOW + 3_600_000,
      expect: { ok: false, code: "SIGNATURE_INVALID" }, why: "метка времени вне окна skew_sec" }),
    sigCase({ name: "replayed_nonce", req: agentReq(), sign_components: AGENT_COMPONENTS, verify_components: null, seen_nonce: true,
      expect: { ok: false, code: "SIGNATURE_INVALID" }, why: "nonce уже видели — повтор отвергается" }),
  ],
};
const out = JSON.stringify({ version: 3, canonical, journal, journal_chain_genesis, money, holds, holds_set_limit, http_signature, ed25519_weak_keys }, null, 2);
// Число 15–19 цифр, проходящее проверку Луна, сканер ключей и реквизитов примет за номер карты — такие векторы не пишем.
// Шаблон — как DIGITS в .claude/hooks/guard.py: отдельно стоящее число, допускаются пробел и дефис между цифрами.
const luhn = (s) => [...s].reverse().reduce((a, c, i) => { let d = +c; if (i % 2) { d *= 2; if (d > 9) d -= 9; } return a + d; }, 0) % 10 === 0;
for (const m of out.match(/(?<![\w-])(?:\d[ -]?){15,19}(?![\w-])/g) ?? []) { const n = m.replace(/[ -]/g, ""); if (n.length >= 15 && new Set(n).size > 1 && luhn(n)) throw new Error(`число ${n.length} цифр проходит проверку Луна — замените вектор`); }
writeFileSync(new URL("./vectors.json", import.meta.url), out);
console.log("vectors written");
