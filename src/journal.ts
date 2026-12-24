import { canonicalJson, sha256Hex } from "./canonical.js";

/** Неизменяемый журнал с хэш-цепочкой (журнал согласий, история сделки, журнал испытаний).
 *  Только добавление. Изменение = новая запись со ссылкой parent_ref. */
export interface JournalEntry<T = unknown> {
  seq: number;
  at: string;
  kind: string;
  ref: string;
  parent_ref: string | null;
  payload: T;
  prev_hash: string;
  hash: string;
}

export const GENESIS_HASH = "0".repeat(64);

/** Что хэшируется в записи — одно на все алгоритмы. */
const entryText = (e: Omit<JournalEntry, "hash">): string =>
  canonicalJson({ seq: e.seq, at: e.at, kind: e.kind, ref: e.ref, parent_ref: e.parent_ref, payload: e.payload, prev_hash: e.prev_hash });

export function entryHash(e: Omit<JournalEntry, "hash">): string {
  return sha256Hex(entryText(e));
}

export interface JournalStore {
  last(): JournalEntry | undefined;
  append(e: JournalEntry): void;
  all(): readonly JournalEntry[];
}

export class MemoryJournalStore implements JournalStore {
  private rows: JournalEntry[] = [];
  last() { return this.rows[this.rows.length - 1]; }
  append(e: JournalEntry) { this.rows.push(Object.freeze({ ...e }) as JournalEntry); }
  all() { return this.rows; }
}

export class HashChainJournal {
  constructor(private store: JournalStore = new MemoryJournalStore(), private now: () => string = () => new Date().toISOString()) {}

  append<T>(kind: string, ref: string, payload: T, parent_ref: string | null = null): JournalEntry<T> {
    const prev = this.store.last();
    const base = { seq: prev ? prev.seq + 1 : 1, at: this.now(), kind, ref, parent_ref, payload, prev_hash: prev ? prev.hash : GENESIS_HASH };
    const e = { ...base, hash: entryHash(base) } as JournalEntry<T>;
    this.store.append(e);
    return e;
  }

  /** Проверка целостности: каждая запись ссылается на хэш предыдущей и её хэш пересчитывается. */
  verify(): { ok: true } | { ok: false; brokenAt: number } {
    let prev = GENESIS_HASH;
    for (const e of this.store.all()) {
      const { hash, ...rest } = e;
      if (e.prev_hash !== prev || entryHash(rest) !== hash) return { ok: false, brokenAt: e.seq };
      prev = hash;
    }
    return { ok: true };
  }

  /** Цепочка записей по ref и его потомкам через parent_ref (выписка для спора). */
  extract(ref: string): JournalEntry[] {
    const refs = new Set([ref]);
    const out: JournalEntry[] = [];
    for (const e of this.store.all()) {
      if (refs.has(e.ref) || (e.parent_ref && refs.has(e.parent_ref))) { refs.add(e.ref); out.push(e); }
    }
    return out;
  }
}

/** Начало именованной цепочки (К6 п. 8): первая запись привязана к имени, строки чужой цепочки под этим именем не проходят verify(). */
export function chainGenesis(chain: string): string {
  return sha256Hex("core_journal:" + chain);
}

/** Хэш цепочки, если это не SHA-256 (К31 п. 5): обычно — хэш набора «подпись + хэш», который считает служба. */
export interface JournalHash {
  /** Имя алгоритма; записано у цепочки и сверяется до первого действия. */
  readonly alg: string;
  hash(data: Buffer): Buffer | Promise<Buffer>;
}

/** Имя хэша цепочек, у которых алгоритм не записан: всё, что создано до К31. */
export const JOURNAL_DEFAULT_HASH = "sha-256";

/** Записано у цепочки одно, а считать просят другим: проверять или продолжать такую цепочку нельзя. */
export class JournalHashMismatch extends Error {
  constructor(public readonly chainAlg: string, public readonly givenAlg: string) {
    super(`JOURNAL_HASH_MISMATCH: цепочка ${chainAlg}, задан ${givenAlg}`);
    this.name = "JournalHashMismatch";
  }
}

const hashHex = async (h: JournalHash, text: string): Promise<string> => {
  const out = await h.hash(Buffer.from(text, "utf8"));
  // Пустой ответ сделал бы цепочку «верной» при любых данных; ровно 32 байта держит и таблица `core_journal`.
  if (!Buffer.isBuffer(out) || out.length !== 32) throw new Error(`JOURNAL_HASH_INVALID: ${h.alg}`);
  return out.toString("hex");
};

/** Как `entryHash`, хэшем цепочки. Состав записи тот же. */
export async function entryHashWith(h: JournalHash, e: Omit<JournalEntry, "hash">): Promise<string> {
  return hashHex(h, entryText(e));
}

/** Сколько записей хэшируется одновременно: хэш считает служба, и по одной длинная цепочка проверялась бы слишком долго. */
const HASH_PARALLEL = 16;

/** Хэши записей, в том же порядке. Запись хэшируется сама по себе, поэтому порядок счёта не важен, важен порядок сверки. */
export async function entryHashesWith(h: JournalHash, entries: readonly Omit<JournalEntry, "hash">[]): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < entries.length; i += HASH_PARALLEL) {
    out.push(...(await Promise.all(entries.slice(i, i + HASH_PARALLEL).map((e) => entryHashWith(h, e)))));
  }
  return out;
}

/** Как `chainGenesis`, хэшем цепочки: начала одной и той же цепочки у разных алгоритмов разные. */
export async function chainGenesisWith(h: JournalHash, chain: string): Promise<string> {
  return hashHex(h, "core_journal:" + chain);
}

/** Хранилище с асинхронным доступом (К6 п. 4): PostgreSQL и другие внешние базы. */
export interface AsyncJournalStore {
  /** prev_hash первой записи; по умолчанию GENESIS_HASH. */
  readonly genesis?: string;
  /** Алгоритм хэша, **записанный у цепочки** (К31 п. 5); нет — SHA-256: так созданы все прежние цепочки. */
  readonly hashAlg?: string | undefined;
  last(): Promise<JournalEntry | undefined>;
  /** Запись с занятым seq или prev_hash — JournalAppendConflict. */
  append(e: JournalEntry): Promise<void>;
  /** Все записи по возрастанию seq: verify() полагается на порядок и не сортирует сам. */
  all(): Promise<readonly JournalEntry[]>;
}

/** Конец цепочки занят другой записью: одновременное добавление (К6 п. 7). */
export class JournalAppendConflict extends Error {
  constructor(public readonly seq: number) { super(`JOURNAL_APPEND_CONFLICT: seq ${seq}`); }
}

export class AsyncMemoryJournalStore implements AsyncJournalStore {
  private rows: JournalEntry[] = [];
  constructor(readonly genesis: string = GENESIS_HASH, readonly hashAlg?: string) {}
  async last() { return this.rows[this.rows.length - 1]; }
  async append(e: JournalEntry) {
    const tail = this.rows[this.rows.length - 1];
    if (e.seq !== (tail ? tail.seq + 1 : 1) || e.prev_hash !== (tail ? tail.hash : this.genesis)) throw new JournalAppendConflict(e.seq);
    this.rows.push(Object.freeze({ ...e }) as JournalEntry);
  }
  async all() { return this.rows; }
}

export type JournalVerifyResult = { ok: true } | { ok: false; brokenAt: number };

/** Внешний якорь (К6 п. 9): последние seq и hash, которые потребитель хранит отдельно или получает из подписанной выписки. */
export interface JournalAnchor { seq: number; hash: string }

/** HashChainJournal над асинхронным хранилищем: те же append, verify, extract.
 *  `hash` — алгоритм цепочки, если это не SHA-256 (К31 п. 5). Он обязан совпасть с записанным у цепочки, иначе
 *  `JournalHashMismatch` при создании: цепочка одного вида не продолжается и не «проверяется» другим. */
export class AsyncHashChainJournal {
  constructor(
    private store: AsyncJournalStore,
    private now: () => string = () => new Date().toISOString(),
    private maxAttempts = 5,
    private chainHash?: JournalHash,
  ) {
    const chainAlg = store.hashAlg ?? JOURNAL_DEFAULT_HASH;
    const givenAlg = chainHash?.alg ?? JOURNAL_DEFAULT_HASH;
    if (chainAlg !== givenAlg) throw new JournalHashMismatch(chainAlg, givenAlg);
  }

  private async hashOf(e: Omit<JournalEntry, "hash">): Promise<string> {
    return this.chainHash ? entryHashWith(this.chainHash, e) : entryHash(e);
  }

  private get genesis() { return this.store.genesis ?? GENESIS_HASH; }

  /** При одновременном добавлении перечитывает конец цепочки и повторяет; сверх maxAttempts — JournalAppendConflict вызывающему. */
  async append<T>(kind: string, ref: string, payload: T, parent_ref: string | null = null): Promise<JournalEntry<T>> {
    for (let attempt = 1; ; attempt++) {
      const prev = await this.store.last();
      const base = { seq: prev ? prev.seq + 1 : 1, at: this.now(), kind, ref, parent_ref, payload, prev_hash: prev ? prev.hash : this.genesis };
      const e = { ...base, hash: await this.hashOf(base) } as JournalEntry<T>;
      try {
        await this.store.append(e);
        return e;
      } catch (err) {
        if (!(err instanceof JournalAppendConflict) || attempt >= this.maxAttempts) throw err;
      }
    }
  }

  /** Проверка целостности: начало цепочки, непрерывный seq, ссылка на хэш предыдущей, пересчёт хэша.
   *  С якорем — ещё и запись anchor.seq существует и её hash равен якорному; рост цепочки после якоря — не ошибка.
   *  Без якоря удалённый хвост не обнаружить (К6 п. 9). */
  async verify(anchor?: JournalAnchor): Promise<JournalVerifyResult> {
    if (anchor && !(Number.isInteger(anchor.seq) && anchor.seq >= 1)) throw new RangeError(`JOURNAL_ANCHOR_INVALID: seq ${anchor.seq}, нужен целый seq ≥ 1`);
    let prev = this.genesis;
    let seq = 0;
    const entries = await this.store.all();
    const own = this.chainHash && (await entryHashesWith(this.chainHash, entries));
    for (const [i, e] of entries.entries()) {
      const { hash, ...rest } = e;
      if (e.seq !== seq + 1 || e.prev_hash !== prev || (own ? own[i] : entryHash(rest)) !== hash) return { ok: false, brokenAt: e.seq };
      if (anchor && e.seq === anchor.seq && hash !== anchor.hash) return { ok: false, brokenAt: anchor.seq };
      prev = hash;
      seq = e.seq;
    }
    if (anchor && seq < anchor.seq) return { ok: false, brokenAt: anchor.seq };
    return { ok: true };
  }

  async extract(ref: string): Promise<JournalEntry[]> {
    const refs = new Set([ref]);
    const out: JournalEntry[] = [];
    for (const e of await this.store.all()) {
      if (refs.has(e.ref) || (e.parent_ref && refs.has(e.parent_ref))) { refs.add(e.ref); out.push(e); }
    }
    return out;
  }
}
