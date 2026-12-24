// К33: чтение каталога ключей по сети — настоящий сервер на 127.0.0.1. Читатель принимает только https, а сертификата у сервера нет,
// поэтому адрес https://catalog.test подменяет `fetch` случая; всё остальное — настоящее.
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { httpAgentKeys, type HttpAgentKeysOptions } from "../src/merchant/index.js";

const open: Server[] = [];
afterEach(() => {
  for (const s of open.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});
async function serve(handler: RequestListener): Promise<string> {
  const s = createServer(handler);
  open.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `https://catalog.test:${(s.address() as AddressInfo).port}/.well-known/agent-keys`;
}
const direct = (url: string): string => url.replace("https://catalog.test", "http://127.0.0.1");
const local: typeof fetch = (input, init) => fetch(direct(String(input)), init);
const source = (url: string, o: HttpAgentKeysOptions = {}) => httpAgentKeys(url, { fetch: local, ...o });
const KEYS = { keys: [{ kid: "ключ" }] };

describe("каталог ключей агентов по HTTPS", () => {
  it("тело и срок кэша — из ответа", async () => {
    const seen: string[] = [];
    const url = await serve((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.setHeader("cache-control", "public, max-age=300");
      res.end(JSON.stringify(KEYS));
    });
    expect(await source(url)()).toEqual({ body: KEYS, maxAgeSec: 300 });
    expect(seen).toEqual(["GET /.well-known/agent-keys"]);
  });

  it.each([
    [undefined, undefined], ["public", undefined], ["max-age=60, no-store", 0], ["No-Cache", 0], ["max-age=-1", undefined], ["max-age=1, max-age=2", undefined],
    ["s-maxage=9, max-age=5", 5],
  ])("Cache-Control %s — срок %s", async (header, maxAgeSec) => {
    const url = await serve((_req, res) => {
      if (header !== undefined) res.setHeader("cache-control", header);
      res.end(JSON.stringify(KEYS));
    });
    expect(await source(url)()).toEqual({ body: KEYS, ...(maxAgeSec === undefined ? {} : { maxAgeSec }) });
  });

  it("503, перенаправление, не JSON, не UTF-8, слишком большое тело — исключение", async () => {
    let asked = 0;
    const other = await serve((_req, res) => {
      asked++;
      res.end(JSON.stringify(KEYS));
    });
    const cases: RequestListener[] = [
      (_q, res) => { res.statusCode = 503; res.end(JSON.stringify(KEYS)); },
      (_q, res) => { res.statusCode = 302; res.setHeader("location", direct(other)); res.end(); },
      (_q, res) => { res.end("<html>"); },
      (_q, res) => { res.end(Buffer.from([0x22, 0xff, 0x22])); },
    ];
    for (const [i, handler] of cases.entries()) await expect(source(await serve(handler))(), `случай ${i}`).rejects.toThrow();
    expect(asked, "адрес перенаправления не запрошен").toBe(0);
    await expect(source(other, { maxBytes: 5 })()).rejects.toThrow("больше предела");
  });

  it("молчит или отдаёт тело по байту — отказ в срок", async () => {
    for (const handler of [
      () => {},
      (_q, res) => {
        const drip = setInterval(() => res.write(" "), 20);
        res.on("close", () => clearInterval(drip));
      },
    ] as RequestListener[]) {
      const url = await serve(handler);
      const started = performance.now();
      await expect(source(url, { timeoutMs: 150 })()).rejects.toThrow();
      expect(performance.now() - started).toBeLessThan(2000);
    }
  });

  it("сборка мусора посреди тела срок не отменяет", async () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    let sent = false;
    const url = await serve((_q, res) => {
      res.write('{"keys":');
      sent = true;
    });
    const collect = setInterval(gc, 30);
    try {
      const answer = await Promise.race([
        source(url, { timeoutMs: 600 })().then(() => "прочитан", (e: Error) => e.message),
        new Promise((r) => setTimeout(() => r("завис"), 5000)),
      ]);
      expect(answer).toMatch("не прочитан в срок");
      expect(sent, "случай обязан дойти до тела").toBe(true);
    } finally {
      clearInterval(collect);
    }
  }, 15_000);

  it("свой fetch ответил после срока — отказ вовремя, тело не читается, соединение закрыто", async () => {
    let closed = (): void => {};
    const done = new Promise<void>((r) => (closed = r));
    const url = await serve((_q, res) => {
      res.on("close", closed);
      res.write("[");
    });
    const deaf: typeof fetch = async (input) => {
      const res = await local(input);
      await new Promise((r) => setTimeout(r, 300));
      return res;
    };
    await expect(httpAgentKeys(url, { timeoutMs: 100, fetch: deaf })()).rejects.toThrow("не прочитан в срок");
    await done;
  });

  it("свой fetch выполнил перенаправление — ответ не принят", async () => {
    const other = await serve((_q, res) => res.end(JSON.stringify(KEYS)));
    const url = await serve((_q, res) => {
      res.statusCode = 302;
      res.setHeader("location", direct(other));
      res.end();
    });
    const follow: typeof fetch = (input, init) => local(input, { ...init, redirect: "follow" });
    await expect(httpAgentKeys(url, { fetch: follow })()).rejects.toThrow("с другого адреса");
  });

  it("не https, вход в адресе и негодные пределы — ошибка сборки", () => {
    for (const url of ["http://shop.example/k", "http://localhost:1/k", "http://127.0.0.1:1/k", "ftp://127.0.0.1/k", "https://user:p@platform.example/k"]) expect(() => httpAgentKeys(url), url).toThrow(TypeError);
    for (const o of [{ timeoutMs: 0 }, { timeoutMs: 60_001 }, { timeoutMs: Number.NaN }, { maxBytes: 0 }]) expect(() => httpAgentKeys("https://platform.example/k", o)).toThrow(RangeError);
    expect(() => httpAgentKeys("https://platform.example/k")).not.toThrow();
  });
});
