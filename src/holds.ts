import type { CurrencyCode, Money } from "./money.js";
import { instant, units } from "./holds-input.js";

/** Учёт удержаний: резерв → закрепление → освобождение.
 *  Один механизм для бюджета мандата (Платформа ПС, П3) и для эскроу (НСВР, BankAdapter).
 *  Инварианты: доступно = лимит − закреплено − зарезервировано ≥ 0; операции атомарны и идемпотентны по ref.
 *  Суммы (К9) — целые минимальные единицы; счёт и его удержания — в одной валюте. */
export type HoldState = "RESERVED" | "COMMITTED" | "RELEASED" | "PARTIAL";

export interface Hold {
  id: string;
  account: string;
  ref: string;
  currency: CurrencyCode;
  amount: number;      // зарезервировано изначально, минимальные единицы
  committed: number;   // закреплено
  released: number;    // освобождено
  state: HoldState;
  expires_at: number | null; // epoch ms
}

/** `version` — счётчик изменений САМОГО счёта (растёт на резерве, закреплении, освобождении), к версии записи
 *  источника отношения не имеет. Версия записи лимита клиента в банке — `source_version`, отдельным полем (К30,
 *  кирпич К38.1): переиспользовать `version` нельзя именно потому, что он меняется без участия банка. */
export interface Account {
  id: string; currency: CurrencyCode; limit: number; committed: number; reserved: number; version: number;
  /** Версия записи источника, по которой предел выставлен последний раз; `null` — предел выставлялся без версии. */
  source_version: number | null;
}

export class HoldError extends Error {
  constructor(public code: "INSUFFICIENT" | "UNKNOWN_ACCOUNT" | "UNKNOWN_HOLD" | "BAD_AMOUNT" | "BAD_STATE" | "REF_CONFLICT" | "CURRENCY_MISMATCH" | "ACCOUNT_CONFLICT" | "BAD_CURRENCY" | "LIMIT_BELOW_USED" | "LIMIT_STALE" | "BAD_SOURCE_VERSION", msg?: string) { super(msg ?? code); }
}

/** Разбор необязательного тега версии источника. Негодное значение — отказ, а не тихое «как будто не передали»
 *  (fail-closed): дробное, отрицательное или NaN значение означает, что вызывающий ошибся, и принимать такую запись
 *  опаснее, чем отвергнуть. Версия 0 допустима — это первая запись источника. */
function sourceVersion(opts?: { sourceVersion?: number }): number | null {
  const v = opts?.sourceVersion;
  if (v === undefined) return null;
  if (!Number.isSafeInteger(v) || v < 0) throw new HoldError("BAD_SOURCE_VERSION");
  return v;
}

export class HoldLedger {
  private accounts = new Map<string, Account>();
  private holds = new Map<string, Hold>();
  private byRef = new Map<string, string>();
  private seq = 0;

  /** Открытие счёта. Повтор с тем же лимитом и валютой — прежний счёт без изменений; иначе ACCOUNT_CONFLICT (К9 п. 6).
   *  После setLimit сверяется с текущим пределом (К20 п. 3). */
  openAccount(id: string, limit: Money, opts?: { sourceVersion?: number }): Account {
    const n = units(limit, 0);
    const sv = sourceVersion(opts);
    const prev = this.accounts.get(id);
    if (prev) {
      if (prev.limit !== n || prev.currency !== limit.currency) throw new HoldError("ACCOUNT_CONFLICT");
      return { ...prev };
    }
    const a = { id, currency: limit.currency, limit: n, committed: 0, reserved: 0, version: 0, source_version: sv };
    this.accounts.set(id, a);
    return { ...a };
  }

  /** Изменение предела открытого счёта (К20 п. 3). Тот же предел — счёт без изменений; ниже committed + reserved —
   *  LIMIT_BELOW_USED, ровно до использованного можно. Удержания не меняются.
   *
   *  `opts.sourceVersion` — версия записи лимита клиента в банке (К30, кирпич К38.1; передача agentic-ps-platform#38).
   *  Зачем: запись лимита подписана и несёт версию (РП45 п. 1 платформы). Экземпляр, прочитавший версию v2 до фиксации
   *  v3, мог вызвать setLimit(v2) ПОСЛЕ setLimit(v3) другого экземпляра, и после СУЖЕНИЯ v3 одно решение проходило
   *  сверх суженного лимита клиента. Теперь запись с версией не новее сохранённой отвергается кодом LIMIT_STALE, и
   *  предел не меняется.
   *  Порядок проверок: версия СНАЧАЛА, предел потом — иначе устаревшая запись успевала бы получить отказ
   *  LIMIT_BELOW_USED и выглядеть как «не прошло по сумме», скрывая настоящую причину.
   *  `source_version` сохраняется у КАЖДОЙ принятой записи, в том числе когда предел не изменился (нюанс ревью чата
   *  19.12): иначе «тот же предел, версия 5» оставила бы сохранённой версию 3, и пришедшая следом версия 4 прошла бы
   *  как новая. Без довода — поведение v0.14.2: предел меняется, сохранённая версия не трогается. */
  setLimit(id: string, limit: Money, opts?: { sourceVersion?: number }): Account {
    const n = units(limit, 0);
    const sv = sourceVersion(opts);
    const a = this.acc(id);
    if (limit.currency !== a.currency) throw new HoldError("CURRENCY_MISMATCH");
    if (sv !== null && a.source_version !== null && sv <= a.source_version) throw new HoldError("LIMIT_STALE");
    if (n < a.committed + a.reserved) throw new HoldError("LIMIT_BELOW_USED");
    if (n !== a.limit) { a.limit = n; a.version++; }
    if (sv !== null) a.source_version = sv;
    return { ...a };
  }

  available(id: string): Money {
    const a = this.acc(id);
    return { amount: a.limit - a.committed - a.reserved, currency: a.currency };
  }

  account(id: string): Account { return { ...this.acc(id) }; }

  /** Резерв. Повтор с тем же ref, суммой и валютой возвращает прежний резерв (идемпотентность). */
  reserve(account: string, money: Money, ref: string, expires_at: number | null = null): Hold {
    const amount = units(money, 1);
    instant(expires_at, true, "expires_at");
    const existing = this.byRef.get(ref);
    if (existing) {
      const h = this.holds.get(existing)!;
      if (h.account !== account || h.amount !== amount || h.currency !== money.currency) throw new HoldError("REF_CONFLICT");
      return { ...h };
    }
    const a = this.acc(account);
    if (money.currency !== a.currency) throw new HoldError("CURRENCY_MISMATCH");
    if (a.limit - a.committed - a.reserved < amount) throw new HoldError("INSUFFICIENT");
    a.reserved += amount; a.version++;
    const h: Hold = { id: `HLD-${++this.seq}`, account, ref, currency: a.currency, amount, committed: 0, released: 0, state: "RESERVED", expires_at };
    this.holds.set(h.id, h); this.byRef.set(ref, h.id);
    return { ...h };
  }

  /** Закрепление (клиринг / раскрытие эскроу). Частичное допустимо; остаток можно освободить releaseRest. */
  commit(holdId: string, money: Money, releaseRest = false): Hold {
    const h = this.hold(holdId);
    const open = h.amount - h.committed - h.released;
    if (open === 0) throw new HoldError("BAD_STATE");
    const amount = units(money, 1);
    if (money.currency !== h.currency) throw new HoldError("CURRENCY_MISMATCH");
    if (amount > open) throw new HoldError("BAD_AMOUNT");
    const a = this.acc(h.account);
    a.reserved -= amount; a.committed += amount; h.committed += amount;
    if (releaseRest && open - amount > 0) { const rest = open - amount; a.reserved -= rest; h.released += rest; }
    h.state = h.committed === h.amount ? "COMMITTED" : "PARTIAL";
    a.version++;
    return { ...h };
  }

  /** Освобождение открытой части (реверсал, отказ, возврат депоненту, истечение). */
  release(holdId: string): Hold {
    const h = this.hold(holdId);
    const open = h.amount - h.committed - h.released;
    if (open === 0) return { ...h }; // идемпотентно
    const a = this.acc(h.account);
    a.reserved -= open; h.released += open; a.version++;
    h.state = h.committed > 0 ? "PARTIAL" : "RELEASED";
    return { ...h };
  }

  /** Освобождение всех истёкших резервов на момент now. */
  expire(now: number): Hold[] {
    instant(now, false, "now");
    const out: Hold[] = [];
    for (const h of this.holds.values()) {
      if (h.expires_at !== null && h.expires_at <= now && h.amount - h.committed - h.released > 0) out.push(this.release(h.id));
    }
    return out;
  }

  get(holdId: string): Hold { return { ...this.hold(holdId) }; }

  private acc(id: string) { const a = this.accounts.get(id); if (!a) throw new HoldError("UNKNOWN_ACCOUNT"); return a; }
  private hold(id: string) { const h = this.holds.get(id); if (!h) throw new HoldError("UNKNOWN_HOLD"); return h; }
}

/** Удержания с асинхронным хранилищем (К6 п. 4, п. 10): те же операции, коды ошибок и векторы, что у HoldLedger. */
export interface AsyncHoldLedger {
  openAccount(id: string, limit: Money, opts?: { sourceVersion?: number }): Promise<Account>;
  setLimit(id: string, limit: Money, opts?: { sourceVersion?: number }): Promise<Account>;
  available(id: string): Promise<Money>;
  account(id: string): Promise<Account>;
  reserve(account: string, amount: Money, ref: string, expires_at?: number | null): Promise<Hold>;
  commit(holdId: string, amount: Money, releaseRest?: boolean): Promise<Hold>;
  release(holdId: string): Promise<Hold>;
  expire(now: number): Promise<Hold[]>;
  get(holdId: string): Promise<Hold>;
}

/** HoldLedger за асинхронным интерфейсом — для тестов потребителей без базы. */
export class AsyncMemoryHoldLedger implements AsyncHoldLedger {
  constructor(private ledger = new HoldLedger()) {}
  // opts передаётся дальше явно. Обёртка, принимающая меньше доводов, чем интерфейс, — законный TypeScript: при
  // добавлении `opts` в К38.1 типы промолчали, и версия источника тихо терялась бы у всех, кто ходит через
  // асинхронную память (а это тесты потребителей — платформы и агента). Ровно тот класс, против которого весь этот
  // кирпич: мера, по результату неотличимая от неисполненной, и ничего не краснеет. Договор тестов гоняет оба
  // хранилища одними случаями — поэтому потеря теперь видна.
  async openAccount(id: string, limit: Money, opts?: { sourceVersion?: number }) { return this.ledger.openAccount(id, limit, opts); }
  async setLimit(id: string, limit: Money, opts?: { sourceVersion?: number }) { return this.ledger.setLimit(id, limit, opts); }
  async available(id: string) { return this.ledger.available(id); }
  async account(id: string) { return this.ledger.account(id); }
  async reserve(account: string, amount: Money, ref: string, expires_at: number | null = null) { return this.ledger.reserve(account, amount, ref, expires_at); }
  async commit(holdId: string, amount: Money, releaseRest = false) { return this.ledger.commit(holdId, amount, releaseRest); }
  async release(holdId: string) { return this.ledger.release(holdId); }
  async expire(now: number) { return this.ledger.expire(now); }
  async get(holdId: string) { return this.ledger.get(holdId); }
}
