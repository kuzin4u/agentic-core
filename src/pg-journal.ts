import { canonicalJson } from "./canonical.js";
import {
  chainGenesis, chainGenesisWith, JOURNAL_DEFAULT_HASH, JournalAppendConflict, type AsyncJournalStore, type JournalEntry, type JournalHash,
} from "./journal.js";
import type { SqlClient } from "./sql.js";

type Row = { seq: string | number; at: string; kind: string; ref: string; parent_ref: string | null; payload: string; prev_hash: string; hash: string };

const COLS = "seq, at, kind, ref, parent_ref, payload, prev_hash, hash";
const UNIQUE_VIOLATION = "23505";

const toEntry = (r: Row): JournalEntry => ({
  seq: Number(r.seq), at: r.at, kind: r.kind, ref: r.ref, parent_ref: r.parent_ref,
  payload: JSON.parse(r.payload), prev_hash: r.prev_hash, hash: r.hash,
});

interface ChainOfHash { readonly alg: string; readonly genesis: string }

/** Хранилище журнала в таблице core_journal (sql/001_journal.sql, К6). Одна цепочка — одно значение chain.
 *  Каждая операция — одна SQL-команда; payload хранится канонической строкой JSON. */
export class PgJournalStore implements AsyncJournalStore {
  readonly genesis: string;
  readonly hashAlg?: string | undefined;
  /** Имя цепочки в таблице — для ссылок на `core_journal`; у цепочки не на SHA-256 в нём записан алгоритм. */
  readonly storedChain: string;

  constructor(private client: SqlClient, readonly chain: string, own?: ChainOfHash) {
    this.genesis = own ? own.genesis : chainGenesis(chain);
    this.storedChain = own ? `${chain}#${own.alg}` : chain;
    if (own) this.hashAlg = own.alg;
  }

  /**
   * Цепочка другим хэшем (К31 п. 5). Алгоритм записан **в имени цепочки в таблице** (`<имя>#<алгоритм>`): открытая другим
   * хэшем, она — другая цепочка, и дописать чужую запись в журнал «только добавление», откуда её не убрать, нельзя.
   */
  static async withHash(client: SqlClient, chain: string, hash: JournalHash): Promise<PgJournalStore> {
    if (hash.alg === JOURNAL_DEFAULT_HASH) return new PgJournalStore(client, chain);
    return new PgJournalStore(client, chain, { alg: hash.alg, genesis: await chainGenesisWith(hash, chain) });
  }

  async last(): Promise<JournalEntry | undefined> {
    const r = await this.client.query<Row>(`SELECT ${COLS} FROM core_journal WHERE chain = $1 ORDER BY seq DESC LIMIT 1`, [this.storedChain]);
    return r.rows[0] && toEntry(r.rows[0]);
  }

  async append(e: JournalEntry): Promise<void> {
    try {
      await this.client.query(
        `INSERT INTO core_journal (chain, ${COLS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [this.storedChain, e.seq, e.at, e.kind, e.ref, e.parent_ref, canonicalJson(e.payload), e.prev_hash, e.hash],
      );
    } catch (err) {
      if ((err as { code?: string }).code === UNIQUE_VIOLATION) throw new JournalAppendConflict(e.seq);
      throw err;
    }
  }

  /** ORDER BY seq обязателен: verify() проверяет записи в порядке выдачи и не сортирует сам (ревью #19, К2.3г). */
  async all(): Promise<readonly JournalEntry[]> {
    const r = await this.client.query<Row>(`SELECT ${COLS} FROM core_journal WHERE chain = $1 ORDER BY seq`, [this.storedChain]);
    return r.rows.map(toEntry);
  }
}
