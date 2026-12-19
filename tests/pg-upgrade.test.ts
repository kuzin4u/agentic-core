// Обновление ДЕЙСТВУЮЩЕЙ базы, а не создание свежей (исправление v0.15.1, находка ревью чата 19.12 23:40).
//
// Случая «выпуск ставится поверх базы, созданной прежним выпуском» в наборе не было вовсе — и именно поэтому
// дефект v0.15.0 прошёл мимо зелёного CI: каждый прогон начинает со свежей базы, где `002_holds.sql` применяется
// в текущей редакции. На базе, где 002 уже отмечен в `core_migrations`, applyMigrations его пропускает по имени
// (src/sql.ts), и добавленный туда столбец не появляется никогда.
//
// Здесь база поднимается миграциями в редакции ТЕГА v0.14.2 (взяты из git, а не переписаны руками), затем
// применяется текущий каталог sql/ — ровно то, что произойдёт у Платформы на стенде и на живой песочнице.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { applyMigrations, migrationsDir, PgHoldLedger } from "../src/index.js";

const DATABASE_URL = process.env.DATABASE_URL;
const BASE_TAG = "v0.14.2";
const R = (amount: number) => ({ amount, currency: "RUB" });

/** Каталог миграций в редакции тега: содержимое берётся из git, чтобы «прежний выпуск» не был пересказом.
 *  Тега нет — тест ПАДАЕТ с объяснением, а не подменяет прежний выпуск текущими файлами: подмена сделала бы
 *  проверку зелёной и бессмысленной, то есть ровно тем, что эта задача и чинит. В CI теги есть благодаря
 *  `fetch-depth: 0` у шага выгрузки (без него — «fatal: Not a valid object name v0.14.2:sql», 20.12). */
function migrationsOfTag(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), "mig-"));
  let listing: string;
  try {
    listing = execFileSync("git", ["ls-tree", "--name-only", `${tag}:sql`], { encoding: "utf8" });
  } catch (e) {
    throw new Error(
      `не удалось прочитать sql/ на теге ${tag} из git: ${(e as Error).message}. `
      + "Нужна полная выгрузка с тегами (в CI — fetch-depth: 0 у actions/checkout). "
      + "Подменять прежний выпуск текущими файлами нельзя: проверка станет зелёной и перестанет что-либо измерять.",
    );
  }
  const names = listing
    .split("\n").map((s) => s.trim()).filter((s) => /^\d{3}_[a-z0-9_]+\.sql$/.test(s));
  if (names.length === 0) throw new Error(`на теге ${tag} не найдено ни одной миграции — выгрузка без истории?`);
  for (const name of names) {
    writeFileSync(join(dir, name), execFileSync("git", ["show", `${tag}:sql/${name}`], { encoding: "utf8" }));
  }
  return dir;
}

describe.skipIf(!DATABASE_URL)("обновление базы прежнего выпуска до текущих миграций (v0.15.1)", () => {
  const s = `up_${process.pid}_${Date.now()}`;
  const ctx = { admin: undefined as pg.Pool | undefined, db: undefined as unknown as pg.Pool };
  let appliedOld: string[] = [];
  let appliedNew: string[] = [];

  beforeAll(async () => {
    ctx.admin = new pg.Pool({ connectionString: DATABASE_URL });
    await ctx.admin.query(`CREATE SCHEMA ${s}`);
    ctx.db = new pg.Pool({ connectionString: DATABASE_URL, options: `-c search_path=${s}`, max: 5 });
    appliedOld = await applyMigrations(ctx.db, migrationsOfTag(BASE_TAG));   // база «как у потребителя»
    appliedNew = await applyMigrations(ctx.db);                              // обновление текущим каталогом
  });
  afterAll(async () => {
    await ctx.db?.end();
    await ctx.admin?.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
    await ctx.admin?.end();
  });

  it("база поднялась миграциями прежнего выпуска, затем обновилась — применились только новые файлы", () => {
    expect(appliedOld.length).toBeGreaterThanOrEqual(4);
    expect(appliedOld).not.toContain("005_hold_source_version.sql");
    // Повторно прежние файлы не исполнялись: в этом и суть учёта по имени.
    for (const name of appliedOld) expect(appliedNew).not.toContain(name);
    expect(appliedNew).toContain("005_hold_source_version.sql");
  });

  it("столбец source_version появился ИМЕННО обновлением, а не созданием таблицы", async () => {
    const r = await ctx.db.query<{ column_name: string; is_nullable: string }>(
      `SELECT column_name, is_nullable FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'core_hold_accounts' AND column_name = 'source_version'`, [s],
    );
    expect(r.rows.length, "столбца нет — обновление действующей базы не сработало").toBe(1);
    expect(r.rows[0]!.is_nullable).toBe("YES");
  });

  it("строки, созданные ДО обновления, получают NULL и принимают первую версию", async () => {
    const before = new PgHoldLedger(ctx.db);
    await ctx.db.query(
      `INSERT INTO core_hold_accounts (id, currency, limit_amount) VALUES ('OLD-1', 'RUB', 100000)`,
    );
    expect((await before.account("OLD-1")).source_version).toBe(null);
    const a = await before.setLimit("OLD-1", R(120000), { sourceVersion: 2 });
    expect(a.source_version).toBe(2);
    await expect(before.setLimit("OLD-1", R(130000), { sourceVersion: 1 })).rejects.toThrow("LIMIT_STALE");
  });

  it("на обновлённой базе setLimit с версией работает целиком: монотонность и коды", async () => {
    const L = new PgHoldLedger(ctx.db);
    await L.openAccount("UP-1", R(50000), { sourceVersion: 1 });
    await L.setLimit("UP-1", R(60000), { sourceVersion: 2 });
    await expect(L.setLimit("UP-1", R(70000), { sourceVersion: 2 })).rejects.toThrow("LIMIT_STALE");
    await expect(L.setLimit("UP-1", R(70000), { sourceVersion: -1 })).rejects.toThrow("BAD_SOURCE_VERSION");
    expect((await L.account("UP-1")).limit).toBe(60000);
    // предел тот же, версия новее — запись принята, версия сохранена (нюанс ревью чата)
    const same = await L.setLimit("UP-1", R(60000), { sourceVersion: 5 });
    expect(same.source_version).toBe(5);
  });

  it("повторное применение текущего каталога ничего не меняет (идемпотентность обновления)", async () => {
    expect(await applyMigrations(ctx.db)).toEqual([]);
  });
});

describe("состав каталога миграций", () => {
  it("005 на месте, нумерация без дыр и повторов", () => {
    const names = readdirSync(migrationsDir()).filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f)).sort();
    expect(names).toContain("005_hold_source_version.sql");
    const nums = names.map((n) => Number(n.slice(0, 3)));
    expect(nums).toEqual([...new Set(nums)]);
    expect(nums).toEqual(nums.map((_, i) => i + 1));
  });
});
