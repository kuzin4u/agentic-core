// Тело обращения к магазину: строгий UTF-8 (BOM не снимается, К22 п. 4), затем JSON. Внутреннее, наружу не экспортируется.
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** `undefined` — тела нет, оно не UTF-8 или не JSON. */
export function parseJsonBody(body: string | Uint8Array | undefined): unknown {
  if (body === undefined) return undefined;
  try {
    return JSON.parse(typeof body === "string" ? body : STRICT_UTF8.decode(body)) as unknown;
  } catch {
    return undefined;
  }
}
