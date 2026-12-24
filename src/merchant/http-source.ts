// Чтение каталога ключей агентов по HTTPS — готовый `AgentKeySource` для магазина (К33). Единственное место `/merchant`, которое
// ходит в сеть, и только на адрес, заданный магазином. Нужен другой способ — порт прежний: передайте свою функцию.
import type { AgentKeySource } from "./verifier.js";

export interface HttpAgentKeysOptions {
  /** Предел всего чтения вместе с телом, мс; по умолчанию 3000. */
  readonly timeoutMs?: number;
  /** Наибольшее тело, байты; по умолчанию 8 МиБ. */
  readonly maxBytes?: number;
  /** Замена `fetch` — для своего прокси и тестов. Обязана соблюдать `signal` и `redirect: "error"`; ответ с другого адреса не принимается. */
  readonly fetch?: typeof globalThis.fetch;
}

/** Магазин ждёт каталог, пока агент ждёт магазин: дольше минуты смысла нет. */
const MAX_TIMEOUT_MS = 60_000;

/** `max-age` из `Cache-Control`; `no-store` и `no-cache` — ноль: ключи не переживут следующего обращения. */
function maxAge(header: string | null): number | undefined {
  const parts = (header ?? "").toLowerCase().split(",").map((x) => x.trim());
  if (parts.includes("no-store") || parts.includes("no-cache")) return 0;
  const found = parts.flatMap((x) => /^max-age=(\d{1,9})$/.exec(x)?.[1] ?? []);
  return found.length === 1 ? Number(found[0]) : undefined;
}

/**
 * Источник каталога по адресу `/.well-known/agent-keys` платформы. Только `https`: по открытому каналу каталог подменят, и магазин
 * примет чужой ключ. `http` — лишь на `127.0.0.1`, для испытаний. Перенаправления не выполняются по той же причине.
 */
export function httpAgentKeys(url: string, o: HttpAgentKeysOptions = {}): AgentKeySource {
  const target = new URL(url);
  if (target.protocol !== "https:" && !(target.protocol === "http:" && target.hostname === "127.0.0.1")) {
    throw new TypeError("каталог ключей агентов: только https (http — лишь на 127.0.0.1)");
  }
  if (target.username !== "" || target.password !== "") throw new TypeError("каталог ключей агентов: вход в адресе не допускается");
  const timeoutMs = o.timeoutMs ?? 3000;
  const maxBytes = o.maxBytes ?? 8 * 1024 * 1024;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) throw new RangeError(`timeoutMs — целое число от 1 до ${MAX_TIMEOUT_MS}`);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError("maxBytes — целое число ≥ 1");
  const get = o.fetch ?? globalThis.fetch;
  return async () => {
    const abort = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const read = async (): Promise<Awaited<ReturnType<AgentKeySource>>> => {
      const res = await get(target.href, { redirect: "error", headers: { accept: "application/jwk-set+json, application/json" }, signal: abort.signal });
      if (abort.signal.aborted) {
        // Своя замена `fetch` не послушалась обрыва и ответила после срока: читать уже некому.
        await res.body?.cancel();
        throw new Error("каталог ключей агентов: ответ после срока");
      }
      if (res.redirected) throw new Error("каталог ключей агентов: ответ с другого адреса");
      if (res.status !== 200 || !res.body) throw new Error(`каталог ключей агентов: ответ ${res.status}`);
      reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (let part = await reader.read(); !part.done; part = await reader.read()) {
        size += part.value.byteLength;
        if (size > maxBytes) throw new Error("каталог ключей агентов: тело больше предела");
        chunks.push(part.value);
      }
      const body: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
      const maxAgeSec = maxAge(res.headers.get("cache-control"));
      return { body, ...(maxAgeSec === undefined ? {} : { maxAgeSec }) };
    };
    // Свой таймер, а не `AbortSignal.timeout`: на тот после прихода заголовков никто не ссылается, сборка мусора убирает его вместе
    // со сроком, и замершее тело ждали бы вечно — а чтение каталога одно на всех агентов.
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("каталог ключей агентов: не прочитан в срок")), timeoutMs);
    });
    try {
      return await Promise.race([read(), late]);
    } finally {
      clearTimeout(timer);
      // Прочитано целиком — уже нечего обрывать; иначе остаток не скачивается, а соединение закрыто.
      abort.abort();
      reader?.cancel().catch(() => undefined);
    }
  };
}
