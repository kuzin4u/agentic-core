// К31 п. 5: журнал с хэшем набора. Второй хэш условный (SHA-512, усечённый до 32 байт): проверяется цепочка, а не ГОСТ.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  AsyncHashChainJournal, AsyncMemoryJournalStore, chainGenesis, chainGenesisWith, ED25519_SHA256, entryHash, entryHashWith,
  JournalHashMismatch, PgJournalStore, suiteJournalHash, type AsyncJournalStore, type JournalEntry, type JournalHash, type SqlClient,
} from "../src/index.js";

const V = JSON.parse(readFileSync("vectors/vectors.json", "utf8"));
const at = () => "2026-12-24T00:00:00.000Z";
const own: JournalHash = { alg: "test-hash", hash: async (d) => createHash("sha512").update(d).digest().subarray(0, 32) };
const chain = async () => {
  const store = new AsyncMemoryJournalStore(await chainGenesisWith(own, "A"), own.alg);
  const j = new AsyncHashChainJournal(store, at, 5, own);
  await j.append("k", "R-1", { n: 1 });
  await j.append("k", "R-2", { n: 2 }, "R-1");
  return { store, j };
};
const fixed = (rows: readonly JournalEntry[], o: { genesis?: string; hashAlg?: string }): AsyncJournalStore =>
  ({ ...o, last: async () => rows.at(-1), append: async () => {}, all: async () => rows });

describe("журнал с хэшем набора", () => {
  it("SHA-256, переданный явно, даёт те же записи, что и без параметра, — по контрольным примерам", async () => {
    const h = suiteJournalHash(ED25519_SHA256);
    for (const e of V.journal as JournalEntry[]) {
      const { hash, ...rest } = e;
      expect(await entryHashWith(h, rest)).toBe(hash);
      expect(entryHash(rest)).toBe(hash);
    }
    for (const g of V.journal_chain_genesis as { chain: string; genesis: string }[]) expect(await chainGenesisWith(h, g.chain)).toBe(g.genesis);
    // Прежняя цепочка без записанного алгоритма проверяется и с явным SHA-256.
    expect(await new AsyncHashChainJournal(fixed(V.journal, {}), at, 5, h).verify()).toEqual({ ok: true });
  });

  it("цепочка другим хэшем: проверяется, изменённая запись находится, начало своё", async () => {
    const { store, j } = await chain();
    expect(await j.verify()).toEqual({ ok: true });
    expect(store.genesis).not.toBe(chainGenesis("A"));
    const rows = [...(await store.all())];
    rows[1] = { ...rows[1]!, payload: { n: 3 } };
    expect(await new AsyncHashChainJournal(fixed(rows, store), at, 5, own).verify()).toEqual({ ok: false, brokenAt: 2 });
    expect((await j.extract("R-1")).map((e) => e.ref)).toEqual(["R-1", "R-2"]);
  });

  it("длинная цепочка: записи хэшируются разом, но не больше 16; изменённая находится на своём месте", async () => {
    const store = new AsyncMemoryJournalStore("g", own.alg);
    const writer = new AsyncHashChainJournal(store, at, 5, own);
    for (let i = 1; i <= 40; i++) await writer.append("k", `R-${i}`, { n: i });
    let now = 0;
    let most = 0;
    const slow: JournalHash = { alg: own.alg, hash: async (d) => {
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, 1));
      now--;
      return own.hash(d);
    } };
    expect(await new AsyncHashChainJournal(store, at, 5, slow).verify()).toEqual({ ok: true });
    expect(most).toBe(16);
    const rows = [...(await store.all())];
    rows[29] = { ...rows[29]!, payload: { n: 0 } };
    expect(await new AsyncHashChainJournal(fixed(rows, store), at, 5, slow).verify()).toEqual({ ok: false, brokenAt: 30 });
  });

  it("два вида в одной цепочке — нарушение на первой чужой записи", async () => {
    const { store, j } = await chain();
    const last = (await store.last())!;
    const base = { seq: 3, at: at(), kind: "k", ref: "R-3", parent_ref: null, payload: {}, prev_hash: last.hash };
    await store.append({ ...base, hash: entryHash(base) });
    expect(await j.verify()).toEqual({ ok: false, brokenAt: 3 });
  });

  it("алгоритм цепочки и заданный расходятся — отказ до первого действия, в обе стороны", async () => {
    const { store } = await chain();
    expect(() => new AsyncHashChainJournal(store, at)).toThrow(JournalHashMismatch);
    expect(() => new AsyncHashChainJournal(new AsyncMemoryJournalStore(), at, 5, own)).toThrow(JournalHashMismatch);
    expect(() => new AsyncHashChainJournal(new AsyncMemoryJournalStore(chainGenesis("A"), "sha-256"), at)).not.toThrow();
  });

  it("служба хэша молчит или отвечает пустым — записи нет", async () => {
    const down = new Error("служба недоступна");
    for (const [hash, error] of [[() => Promise.reject(down), "служба недоступна"], [async () => Buffer.alloc(0), "JOURNAL_HASH_INVALID"]] as const) {
      const store = new AsyncMemoryJournalStore("g", own.alg);
      await expect(new AsyncHashChainJournal(store, at, 5, { alg: own.alg, hash }).append("k", "R", {})).rejects.toThrow(error);
      expect(await store.all()).toEqual([]);
    }
  });

  it("хранилище PostgreSQL: алгоритм записан в имени цепочки — другим хэшем её не продолжить ни в одну сторону", async () => {
    // Таблица в памяти: ровно те три команды, которыми хранилище пользуется.
    const rows: Record<string, unknown>[] = [];
    const client: SqlClient = {
      query: async (sql: string, p: readonly unknown[] = []) => {
        const COLS = ["chain", "seq", "at", "kind", "ref", "parent_ref", "payload", "prev_hash", "hash"];
        if (sql.startsWith("INSERT")) rows.push(Object.fromEntries(COLS.map((c, i) => [c, p[i]])));
        const mine = rows.filter((r) => r.chain === p[0]);
        return { rows: (sql.includes("DESC LIMIT 1") ? mine.slice(-1) : mine) as never[], rowCount: 0 };
      },
    };
    const plain = new PgJournalStore(client, "A");
    expect([plain.genesis, plain.hashAlg]).toEqual([chainGenesis("A"), undefined]);
    const s = await PgJournalStore.withHash(client, "A", own);
    expect([s.genesis, s.hashAlg]).toEqual([await chainGenesisWith(own, "A"), own.alg]);
    expect([plain.storedChain, s.storedChain]).toEqual(["A", "A#test-hash"]);
    expect(() => new AsyncHashChainJournal(s, at)).toThrow(JournalHashMismatch);
    const j = new AsyncHashChainJournal(s, at, 5, own);
    await j.append("k", "R-1", { n: 1 });
    // Ошибка настройки: ту же цепочку открыли прежним способом и пишут.
    const old = new AsyncHashChainJournal(plain, at);
    await old.append("k", "R-9", { n: 9 });
    await j.append("k", "R-2", { n: 2 });
    expect(rows.map((r) => r.chain)).toEqual(["A#test-hash", "A", "A#test-hash"]);
    expect([await j.verify(), await old.verify()]).toEqual([{ ok: true }, { ok: true }]);
    // SHA-256, заданный явно, — та же прежняя цепочка, а не новая.
    const same = await PgJournalStore.withHash(client, "A", suiteJournalHash(ED25519_SHA256));
    expect((await same.all()).map((e) => e.ref)).toEqual(["R-9"]);
  });
});
