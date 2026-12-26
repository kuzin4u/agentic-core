// Проверка обращения агента у продавца (К25 п. 3–5; РП22 п. 2–3, MERCHANT-API §3–4 платформы).
// Каталог ключей — через порт: `httpAgentKeys` или своя функция. Подпись — по байтам тела (К22).
import { ed25519Verifier, type AsyncNonceStore, type HttpLike, type Verifier } from "../signing.js";
import { verifyRequestCompatAsync, looksLegacy, DEFAULT_ACCEPT_LEGACY_UNTIL } from "../http-signatures-compat.js";
import { parseSignatures } from "../http-signatures.js";
import { checkSuites, ED25519_SHA256, MAX_SUITE_SIGNATURES, SuiteError, type AsyncVerifier, type SignatureSuite } from "../suite.js";
import { gostJwkSpki, jwkSpki, parseAgentJwks, parseAgentJwksWithGost, type AgentJwk, type GostAgentJwk } from "./jwks.js";
import { decodePaymentPackage, type PaymentPackage } from "./package.js";

/** Порт каталога: тело ответа `/.well-known/agent-keys` и `max-age` из `Cache-Control` (К25 п. 3). */
export type AgentKeySource = () => Promise<{ body: unknown; maxAgeSec?: number }>;

/** Коды отказа проверки обращения (реестр `MERCHANT_DIAG`). */
export type MerchantAuthCode = "KEY_UNKNOWN" | "AGENT_MISMATCH" | "KEY_EXPIRED" | "SIGNATURE_INVALID" | "KEYS_UNAVAILABLE";

export type MerchantAuthResult =
  /** ни одного заголовка агента — обращение человека; продавец обслуживает его по своим правилам */
  | { readonly kind: "unsigned" }
  | { readonly kind: "agent"; readonly agentCode: string; readonly kid: string }
  | { readonly kind: "refused"; readonly code: MerchantAuthCode };

/** Коды отказа проверки пакета: коды обращения и коды пакета (К25 п. 6). */
export type MerchantPackageCode = MerchantAuthCode | "PACKAGE_INVALID" | "PACKAGE_AGENT_MISMATCH";

export type MerchantPackageResult =
  | { readonly kind: "package"; readonly agentCode: string; readonly kid: string; readonly package: PaymentPackage }
  | { readonly kind: "refused"; readonly code: MerchantPackageCode };

export interface MerchantVerifierOptions {
  /** окно `x-timestamp`, с (`signature_skew_sec` Платформы); обязательно */
  readonly skewSec: number;
  /** использованные nonce; `retainMs ≥ 2 × skewSec`; область — по агенту (ключ `agent_code` + `\0` + nonce) */
  readonly nonces: AsyncNonceStore;
  /** срок кэша, если порт не дал `maxAgeSec`; по умолчанию 300 (`merchant_jwks_max_age_sec`, MERCHANT-API §4) */
  readonly defaultMaxAgeSec?: number;
  /** не чаще одного перечитывания по неизвестному kid; по умолчанию 30 (`merchant_jwks_refetch_min_sec`, РП22 п. 3) */
  readonly refetchMinSec?: number;
  /** часы, мс Unix */
  readonly now?: () => number;
  readonly verifier?: Verifier;
  /**
   * Проверка по ГОСТ (К32): набор `gost3410-2012-256`. Задан — ключи ГОСТ каталога принимаются наравне с Ed25519; нет —
   * пропускаются, как раньше. Закрытых ключей набору не нужно. **Недоступность набора — исключение из `verify`**, а не отказ
   * агенту: `nonce` не расходуется, продавец отвечает 503. Вместе с `verifier` не задаётся.
   */
  readonly gost?: SignatureSuite;
  /**
   * Каким хэшем агент с ключом ГОСТ считает `content-digest`: `sha-256` (по умолчанию) — так требует ПАО сейчас; `suite` — хэшем
   * набора, смешанный набор отклоняется (после перехода на ПАО v2). У ключей Ed25519 — всегда SHA-256.
   */
  readonly gostDigest?: "sha-256" | "suite";
  /**
   * До какой даты (ISO 8601) принимается **прежний** профиль подписи агента (кирпич ПД5.1). По умолчанию —
   * `DEFAULT_ACCEPT_LEGACY_UNTIL`: продавцу нельзя перестать принимать обращения оттого, что дата не задана.
   * Негодная дата — отказ прежнему профилю (fail-closed).
   */
  readonly acceptLegacyUntilIso?: string;
}

/** Состояние каталога — в диагностику набора (К25 п. 2). */
export interface MerchantCatalogState {
  /** число попыток чтения каталога */
  readonly fetches: number;
  /** принятых ключей в кэше */
  readonly keys: number;
  /** пропущено ключей не по форме при последнем успешном чтении */
  readonly skipped: number;
  /** время последней попытки чтения, мс; null — чтений не было */
  readonly fetchedAt: number | null;
  /** последняя попытка чтения не удалась */
  readonly failed: boolean;
}

/** Заголовки, по которым обращение называет себя агентом (поправка 2 владельца к К25). */
export const AGENT_HEADERS = ["x-agent-code", "signature", "signature-input", "content-digest"] as const;

/** Прежний профиль; полный (RFC 9421) разбирает `parseSignatures`. */
const SIG_INPUT = /^sig1=\(([^)]*)\);keyid="([^"]+)";alg="([^"]+)"$/;
const EMPTY = new Uint8Array(0);

const GOST_ALG = "gost3410-2012-256";

interface Named { readonly kid: string; readonly nonce?: string }

/** Подписи обращения с `keyid` — обоими профилями; пусто — разобрать нечего. */
function namedSignatures(h: Record<string, string>): Named[] {
  if (looksLegacy(h)) {
    const kid = SIG_INPUT.exec(h["signature-input"] ?? "")?.[2];
    return kid === undefined ? [] : [{ kid }];
  }
  try {
    const all = parseSignatures(h);
    // Каждая подпись может стоить обращения к службе.
    return all.length > MAX_SUITE_SIGNATURES ? [] : all.flatMap(({ params: { keyid, nonce } }) => (keyid === undefined ? [] : [{ kid: keyid, ...(nonce ? { nonce } : {}) }]));
  } catch {
    return [];
  }
}

const nonNegInt = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

export class MerchantAgentVerifier {
  readonly #source: AgentKeySource;
  readonly #o: Required<Omit<MerchantVerifierOptions, "verifier" | "gost" | "gostDigest">>;
  readonly #gost: SignatureSuite | undefined;
  readonly #verifier: Verifier;
  /** Подпись и хэш тела — одного набора (`gostDigest: "suite"`). */
  readonly #suites: readonly SignatureSuite[] | undefined;
  /** Ключи ГОСТ, у которых `kid` сверен с самим ключом. */
  readonly #proven = new WeakSet<GostAgentJwk>();
  #keys: ReadonlyMap<string, AgentJwk | GostAgentJwk> = new Map();
  #fetchedAt = Number.NEGATIVE_INFINITY;
  #maxAgeMs: number;
  #fetches = 0;
  #skipped = 0;
  #failed = false;
  #inflight: Promise<boolean> | null = null;

  constructor(source: AgentKeySource, opts: MerchantVerifierOptions) {
    const o = {
      skewSec: opts.skewSec,
      nonces: opts.nonces,
      defaultMaxAgeSec: opts.defaultMaxAgeSec ?? 300,
      refetchMinSec: opts.refetchMinSec ?? 30,
      now: opts.now ?? Date.now,
      // Продавцу нельзя перестать принимать обращения оттого, что дату снятия профиля не задали (кирпич ПД5.1).
      acceptLegacyUntilIso: opts.acceptLegacyUntilIso ?? DEFAULT_ACCEPT_LEGACY_UNTIL,
    };
    if (!(Number.isFinite(o.skewSec) && o.skewSec > 0)) throw new RangeError("skewSec — положительное число секунд");
    if (!nonNegInt(o.defaultMaxAgeSec)) throw new RangeError("defaultMaxAgeSec — целое число секунд ≥ 0");
    if (!nonNegInt(o.refetchMinSec)) throw new RangeError("refetchMinSec — целое число секунд ≥ 0");
    const gost = opts.gost;
    if (gost && opts.verifier) throw new SuiteError("заданы и verifier, и gost: решать должен один");
    if (gost && gost.alg !== GOST_ALG) throw new SuiteError(`gost: набор ${GOST_ALG}, а не ${gost.alg}`);
    if (opts.gostDigest !== undefined && !gost) throw new SuiteError("gostDigest без gost не действует");
    if (opts.gostDigest !== undefined && opts.gostDigest !== "sha-256" && opts.gostDigest !== "suite") throw new SuiteError("gostDigest: sha-256 или suite");
    this.#gost = gost;
    this.#verifier = opts.verifier ?? ed25519Verifier;
    // Негодное имя хэша — ошибка сборки, а не каждого обращения.
    this.#suites = gost && opts.gostDigest === "suite" ? checkSuites([ED25519_SHA256, gost]) : undefined;
    this.#source = source;
    this.#o = o;
    this.#maxAgeMs = o.defaultMaxAgeSec * 1000;
  }

  catalog(): MerchantCatalogState {
    return {
      fetches: this.#fetches,
      keys: this.#keys.size,
      skipped: this.#skipped,
      fetchedAt: Number.isFinite(this.#fetchedAt) ? this.#fetchedAt : null,
      failed: this.#failed,
    };
  }

  /** Одно чтение на всех ожидающих. false — сбой: кэш очищен, как у платформы (К25 п. 4, развилка к пересмотру). */
  #refresh(nowMs: number): Promise<boolean> {
    if (this.#inflight) return this.#inflight;
    this.#fetchedAt = nowMs;
    this.#fetches++;
    const run = (async () => {
      try {
        const r = await this.#source();
        const parsed = this.#gost ? parseAgentJwksWithGost(r?.body) : parseAgentJwks(r?.body);
        if (!parsed) throw new Error("каталог не принят");
        this.#keys = parsed.keys;
        this.#skipped = parsed.skipped;
        this.#maxAgeMs = (nonNegInt(r.maxAgeSec) ? r.maxAgeSec : this.#o.defaultMaxAgeSec) * 1000;
        this.#failed = false;
        return true;
      } catch {
        this.#keys = new Map();
        this.#failed = true;
        return false;
      } finally {
        this.#inflight = null;
      }
    })();
    this.#inflight = run;
    return run;
  }

  /** `kid` ключа ГОСТ — «Стрибог-256» от него самого. Сверяется один раз на прочитанный ключ. */
  async #kidMatches(jwk: GostAgentJwk, gost: SignatureSuite): Promise<boolean> {
    if (this.#proven.has(jwk)) return true;
    const hash = await gost.hash(Buffer.from(gostJwkSpki(jwk), "base64"));
    if (!Buffer.isBuffer(hash) || hash.length !== 32) throw new SuiteError(`набор ${gost.alg}: ответ хэша не годен`);
    if (hash.toString("base64url") !== jwk.kid) return false;
    this.#proven.add(jwk);
    return true;
  }

  /** Кто решает о подписи ключом ГОСТ или Ed25519. Вид подписи обязан отвечать виду ключа: `alg` в обращении пишет отправитель. */
  #decides(jwk: AgentJwk | GostAgentJwk): { readonly suites: readonly SignatureSuite[] } | { readonly verifier: AsyncVerifier } {
    if (this.#suites) return { suites: this.#suites };
    const gost = this.#gost;
    if (jwk.kty !== "EC" || !gost) return { verifier: this.#verifier };
    return { verifier: { verify: (alg, publicKey, data, sig) => alg === GOST_ALG && gost.verify(publicKey, data, sig) } };
  }

  async verify(req: HttpLike): Promise<MerchantAuthResult> {
    const h = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v]));
    if (AGENT_HEADERS.every((n) => h[n] === undefined)) return { kind: "unsigned" };
    const agentCode = h["x-agent-code"];
    if (h["signature"] === undefined || !agentCode) return refused("SIGNATURE_INVALID");
    const named = namedSignatures(h);
    if (named.length === 0) return refused("SIGNATURE_INVALID");
    const own = (): Named[] => named.filter((s) => this.#keys.get(s.kid)?.agent_code === agentCode);
    // Перечитать каталог может помочь, только если ключа этого агента не нашлось, а незнакомый kid есть.
    const hopeful = (): boolean => own().length === 0 && named.some((s) => !this.#keys.has(s.kid));

    const nowMs = this.#o.now();
    if (this.#inflight) {
      if (!(await this.#inflight)) return refused("KEYS_UNAVAILABLE");
    } else if (nowMs - this.#fetchedAt >= this.#maxAgeMs) {
      if (!(await this.#refresh(nowMs))) return refused("KEYS_UNAVAILABLE");
    } else if (hopeful() && nowMs - this.#fetchedAt >= this.#o.refetchMinSec * 1000) {
      if (!(await this.#refresh(nowMs))) return refused("KEYS_UNAVAILABLE");
    }
    // Подписей может быть несколько (рядом — подпись другой сети): решает ключ этого агента, прочие подписи — нет.
    const mine = own();
    if (mine.length === 0) return refused(named.some((s) => this.#keys.has(s.kid)) ? "AGENT_MISMATCH" : "KEY_UNKNOWN");
    const jwk = mine.map((s) => this.#keys.get(s.kid)!).find((k) => nowMs >= k.nbf * 1000 && nowMs < k.exp * 1000);
    if (!jwk) return refused("KEY_EXPIRED");
    const kid = jwk.kid;

    // Чужой kid у ключа ГОСТ — ключ не по форме: для продавца он «неизвестный», как у Ed25519.
    if (jwk.kty === "EC" && this.#gost && !(await this.#kidMatches(jwk, this.#gost))) return refused("KEY_UNKNOWN");
    const key = jwk.kty === "EC" ? { alg: GOST_ALG, publicKey: gostJwkSpki(jwk) } : { alg: "ed25519", publicKey: jwkSpki(jwk) };

    // Оба профиля подписи (кирпич ПД5.1): ключ уже прочитан выше (jwk), неповтор — асинхронный, поэтому
    // `verifyRequestCompatAsync`. Прежний профиль принимается до даты снятия; после неё продавец отвечает тем же
    // `SIGNATURE_INVALID` — своего кода у продавца для этого нет, и вводить его здесь было бы изменением
    // договорённости с продавцами (К25).
    const r = await verifyRequestCompatAsync(
      {
        method: req.method, scheme: "https", authority: h["host"] ?? "",
        path: req.path, ...(req.query !== undefined ? { query: req.query } : {}), headers: h,
      },
      {
        requiredComponents: ["@method", "@target-uri", "x-agent-code", "content-digest"],
        skewSec: this.#o.skewSec, requireNonce: true, body: req.body ?? EMPTY,
      },
      {
        lookupKey: (k) => (k === kid ? { ...key, status: "ACTIVE" } : undefined),
        nowSec: Math.floor(nowMs / 1000),
        ...this.#decides(jwk),
      },
      {
        acceptLegacyUntilIso: this.#o.acceptLegacyUntilIso,
        legacySkewSec: this.#o.skewSec,
        // Расходуются nonce всех подписей этого агента: иначе то же обращение прошло бы второй раз, если переставить подписи.
        seenNonce: async (n) => {
          let seen = false;
          for (const x of new Set([n, ...mine.flatMap((s) => s.nonce ?? [])])) seen = (await this.#o.nonces.seen(`${agentCode}\u0000${x}`)) || seen;
          return seen;
        },
      },
    );
    if (!r.ok) return refused("SIGNATURE_INVALID");
    // Время — ещё раз, по свежим часам и в миллисекундах: чтение каталога и запись `nonce` идут долго, а хранится он 2 × skew.
    // Без этой сверки обращение с края окна принималось бы второй раз, когда `nonce` уже стёрт.
    const signedAt = r.profile === "rfc9421" ? (r.created ?? Number.NaN) * 1000 : Date.parse(h["x-timestamp"] ?? "");
    if (!(Math.abs(this.#o.now() - signedAt) <= this.#o.skewSec * 1000)) return refused("SIGNATURE_INVALID");
    return { kind: "agent", agentCode, kid };
  }

  /** Пакет агентской оплаты (К25 п. 6): сначала подпись, затем строгий разбор тела, затем `aoi.agent_code` ↔ агент подписи. */
  async verifyPackage(req: HttpLike): Promise<MerchantPackageResult> {
    const auth = await this.verify(req);
    if (auth.kind === "unsigned") return { kind: "refused", code: "SIGNATURE_INVALID" };
    if (auth.kind === "refused") return auth;
    const pkg = decodePaymentPackage(req.body);
    if (!pkg) return { kind: "refused", code: "PACKAGE_INVALID" };
    if (pkg.aoi.agent_code !== auth.agentCode) return { kind: "refused", code: "PACKAGE_AGENT_MISMATCH" };
    return { kind: "package", agentCode: auth.agentCode, kid: auth.kid, package: pkg };
  }
}

const refused = (code: MerchantAuthCode): MerchantAuthResult => ({ kind: "refused", code });
