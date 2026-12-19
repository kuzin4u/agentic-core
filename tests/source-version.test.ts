// Монотонный setLimit с версией источника — память и асинхронная память (К38.3).
// PostgreSQL гоняет тот же договор в tests/pg-holds.test.ts: случаи обязаны совпасть до исхода, иначе два хранилища
// разошлись бы в поведении кода безопасности, а расхождение двух исполнений само не краснеет.
import { describe } from "vitest";
import { HoldLedger, AsyncMemoryHoldLedger } from "../src/index.js";
import { sourceVersionContract } from "./source-version-contract.js";

describe("setLimit с версией источника: HoldLedger", () => {
  sourceVersionContract(() => new HoldLedger(), "mem");
});

describe("setLimit с версией источника: AsyncMemoryHoldLedger", () => {
  // Здесь ловится тихая потеря `opts` в обёртке: типы её пропускают, договор — нет.
  sourceVersionContract(() => new AsyncMemoryHoldLedger(), "amem");
});
