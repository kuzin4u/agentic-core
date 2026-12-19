// Договор монотонного setLimit с версией источника (К30, кирпичи К38.1–К38.3; передача agentic-ps-platform#38).
//
// Одни и те же случаи гоняются по ТРЁМ исполнениям: HoldLedger (память), AsyncMemoryHoldLedger (та же память за
// асинхронным интерфейсом) и PgHoldLedger (PostgreSQL). Асинхронная память — не формальность: обёртка, принимающая
// меньше доводов, чем интерфейс, — законный TypeScript, и при добавлении `opts` версия источника терялась в ней
// молча. Общий договор делает такую потерю видимой; типы её не видят.
import { it, expect } from "vitest";
import { HoldError, type Money } from "../src/index.js";

type Ledger = {
  openAccount(id: string, limit: Money, opts?: { sourceVersion?: number }): unknown;
  setLimit(id: string, limit: Money, opts?: { sourceVersion?: number }): unknown;
  account(id: string): unknown;
};

const rub = (amount: number): Money => ({ amount, currency: "RUB" });

/** `make` даёт пустое хранилище; `id` — свой счёт на каждый случай, чтобы прогоны не мешали друг другу. */
export function sourceVersionContract(make: () => Ledger | Promise<Ledger>, prefix: string) {
  const open = async (L: Ledger, id: string, amount: number, sv?: number) =>
    await L.openAccount(id, rub(amount), sv === undefined ? undefined : { sourceVersion: sv });
  const set = async (L: Ledger, id: string, amount: number, sv?: number) =>
    await L.setLimit(id, rub(amount), sv === undefined ? undefined : { sourceVersion: sv });
  const acc = async (L: Ledger, id: string) => (await L.account(id)) as { limit: number; version: number; source_version: number | null };

  it(`${prefix}: версия СТАРШЕ сохранённой — предел меняется, версия сохраняется`, async () => {
    const L = await make(); const id = `${prefix}-ok`;
    await open(L, id, 1000, 1);
    await set(L, id, 2000, 2);
    const a = await acc(L, id);
    expect(a.limit).toBe(2000);
    expect(a.source_version).toBe(2);
  });

  it(`${prefix}: версия МЛАДШЕ сохранённой — LIMIT_STALE, предел не трогается`, async () => {
    const L = await make(); const id = `${prefix}-stale`;
    await open(L, id, 1000, 3);
    await set(L, id, 500, 2).then(
      () => { throw new Error("ожидался LIMIT_STALE"); },
      (e: unknown) => { expect(e).toBeInstanceOf(HoldError); expect((e as HoldError).code).toBe("LIMIT_STALE"); },
    );
    const a = await acc(L, id);
    expect(a.limit).toBe(1000);
    expect(a.source_version).toBe(3);
  });

  it(`${prefix}: РАВНАЯ версия — тоже LIMIT_STALE (запись уже учтена)`, async () => {
    const L = await make(); const id = `${prefix}-equal`;
    await open(L, id, 1000, 5);
    await expect(Promise.resolve(set(L, id, 700, 5))).rejects.toThrow("LIMIT_STALE");
    expect((await acc(L, id)).limit).toBe(1000);
  });

  it(`${prefix}: СУЖЕНИЕ v3, затем запоздавшая v2 — расходование сверх суженного предела не проходит`, async () => {
    // Это сам разбираемый случай передачи #38: экземпляр прочитал v2 до фиксации v3 и вызвал setLimit(v2) после.
    const L = await make(); const id = `${prefix}-race`;
    await open(L, id, 1000, 1);
    await set(L, id, 300, 3);                                   // сужение действующей записью
    await expect(Promise.resolve(set(L, id, 1000, 2))).rejects.toThrow("LIMIT_STALE"); // запоздавшая v2
    const a = await acc(L, id);
    expect(a.limit).toBe(300);                                   // предел остался суженным
    expect(a.source_version).toBe(3);
  });

  it(`${prefix}: предел НЕ изменился, но версия новее — версия всё равно сохраняется`, async () => {
    // Нюанс ревью чата 19.12: иначе «тот же предел, версия 5» оставит сохранённой версию 3, и следующая версия 4
    // пройдёт как новая. Проверяется именно следствием: после записи «тот же предел, v5» запись v4 обязана отпасть.
    const L = await make(); const id = `${prefix}-same`;
    await open(L, id, 1000, 3);
    const same = (await set(L, id, 1000, 5)) as { version: number; source_version: number | null };
    expect(same.source_version).toBe(5);
    await expect(Promise.resolve(set(L, id, 900, 4))).rejects.toThrow("LIMIT_STALE");
    expect((await acc(L, id)).limit).toBe(1000);
  });

  it(`${prefix}: version счёта при неизменном пределе НЕ растёт, source_version растёт`, async () => {
    const L = await make(); const id = `${prefix}-counter`;
    const a0 = (await open(L, id, 1000, 1)) as { version: number };
    const a1 = (await set(L, id, 1000, 2)) as { version: number; source_version: number | null };
    expect(a1.version).toBe(a0.version);
    expect(a1.source_version).toBe(2);
  });

  it(`${prefix}: БЕЗ версии — поведение v0.14.2, сохранённая версия не трогается`, async () => {
    const L = await make(); const id = `${prefix}-none`;
    await open(L, id, 1000, 7);
    const a = (await set(L, id, 1500)) as { limit: number; source_version: number | null };
    expect(a.limit).toBe(1500);
    expect(a.source_version).toBe(7);
  });

  it(`${prefix}: счёт открыт БЕЗ версии — первая запись с любой версией принимается`, async () => {
    const L = await make(); const id = `${prefix}-fresh`;
    await open(L, id, 1000);
    expect((await acc(L, id)).source_version).toBe(null);
    const a = (await set(L, id, 1200, 2)) as { source_version: number | null };
    expect(a.source_version).toBe(2);
  });

  it(`${prefix}: версия 0 допустима — это первая запись источника, а не «нет версии»`, async () => {
    const L = await make(); const id = `${prefix}-zero`;
    await open(L, id, 1000);
    const a = (await set(L, id, 1100, 0)) as { source_version: number | null };
    expect(a.source_version).toBe(0);
    // и следующая 0 уже устарела
    await expect(Promise.resolve(set(L, id, 1200, 0))).rejects.toThrow("LIMIT_STALE");
  });

  it(`${prefix}: негодная версия — BAD_SOURCE_VERSION, а не тихое «как будто не передали»`, async () => {
    const L = await make(); const id = `${prefix}-bad`;
    await open(L, id, 1000, 1);
    for (const bad of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2]) {
      await expect(Promise.resolve(set(L, id, 1200, bad))).rejects.toThrow("BAD_SOURCE_VERSION");
    }
    expect((await acc(L, id)).limit).toBe(1000);
  });

  it(`${prefix}: порядок проверок — версия РАНЬШЕ предела`, async () => {
    // Устаревшая запись, которая вдобавок ниже использованного: причина обязана быть LIMIT_STALE, а не
    // LIMIT_BELOW_USED, иначе настоящая причина отказа скрыта и выглядит как «не прошло по сумме».
    const L = await make(); const id = `${prefix}-order`;
    await open(L, id, 1000, 4);
    await expect(Promise.resolve(set(L, id, 0, 2))).rejects.toThrow("LIMIT_STALE");
  });
}
