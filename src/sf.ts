/** Структурированные поля HTTP (RFC 9651) — подмножество, нужное подписи RFC 9421:
 *  словарь, внутренний список, параметры, строка, метка, целое, булево, последовательность байтов.
 *  Пишем свой разбор, а не берём библиотеку: условие задачи — основа только на `node:crypto` (ПД1 п. 3).
 *  Разбор строгий: лишний байт в конце — ошибка, а не «понято как получилось». */

export type SfBare = string | number | boolean | Uint8Array | SfToken;
/** Метка (token) отличается от строки: `ed25519` — не `"ed25519"`. */
export class SfToken {
  constructor(readonly token: string) {}
  toString(): string { return this.token; }
}
export type SfParams = Map<string, SfBare>;
export interface SfItem { value: SfBare; params: SfParams }
export interface SfInnerList { items: SfItem[]; params: SfParams }
export type SfMember = SfItem | SfInnerList;
export function isInnerList(m: SfMember): m is SfInnerList {
  return Object.prototype.hasOwnProperty.call(m, "items");
}

export class SfParseError extends Error {}

const isDigit = (c: string) => c >= "0" && c <= "9";
const isLcAlpha = (c: string) => c >= "a" && c <= "z";
const isAlpha = (c: string) => isLcAlpha(c) || (c >= "A" && c <= "Z");

class Parser {
  private i = 0;
  constructor(private readonly s: string) {}

  private fail(what: string): never {
    throw new SfParseError(`SF_PARSE ${what} @${this.i}`);
  }
  private peek(): string { return this.s[this.i] ?? ""; }
  private ws(): void { while (this.peek() === " " || this.peek() === "\t") this.i++; }
  private sp(): void { while (this.peek() === " ") this.i++; }
  atEnd(): boolean { this.ws(); return this.i >= this.s.length; }

  /** Ключ словаря и имя параметра: lcalpha / "*", далее lcalpha, цифра, `_`, `-`, `.`, `*`. */
  key(): string {
    const c = this.peek();
    if (!isLcAlpha(c) && c !== "*") this.fail("key");
    let out = "";
    while (this.i < this.s.length) {
      const ch = this.s[this.i]!;
      if (isLcAlpha(ch) || isDigit(ch) || ch === "_" || ch === "-" || ch === "." || ch === "*") { out += ch; this.i++; }
      else break;
    }
    return out;
  }

  bareItem(): SfBare {
    const c = this.peek();
    if (c === '"') return this.string();
    if (c === ":") return this.byteSeq();
    if (c === "?") return this.boolean();
    if (c === "-" || isDigit(c)) return this.number();
    if (isAlpha(c) || c === "*") return new SfToken(this.token());
    return this.fail("bare item");
  }

  private string(): string {
    this.i++; // "
    let out = "";
    while (this.i < this.s.length) {
      const ch = this.s[this.i++]!;
      if (ch === "\\") {
        const n = this.s[this.i++];
        if (n !== '"' && n !== "\\") this.fail("escape");
        out += n;
      } else if (ch === '"') {
        return out;
      } else {
        const code = ch.charCodeAt(0);
        if (code < 0x20 || code > 0x7e) this.fail("string char");
        out += ch;
      }
    }
    return this.fail("unterminated string");
  }

  private token(): string {
    let out = this.s[this.i++]!;
    while (this.i < this.s.length) {
      const ch = this.s[this.i]!;
      if (isAlpha(ch) || isDigit(ch) || "!#$%&'*+-.^_`|~:/".includes(ch)) { out += ch; this.i++; }
      else break;
    }
    return out;
  }

  private byteSeq(): Uint8Array {
    this.i++; // :
    const end = this.s.indexOf(":", this.i);
    if (end < 0) this.fail("unterminated byte sequence");
    const b64 = this.s.slice(this.i, end);
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) this.fail("base64");
    this.i = end + 1;
    return new Uint8Array(Buffer.from(b64, "base64"));
  }

  private boolean(): boolean {
    this.i++; // ?
    const ch = this.s[this.i++];
    if (ch === "1") return true;
    if (ch === "0") return false;
    return this.fail("boolean");
  }

  private number(): number {
    const start = this.i;
    if (this.peek() === "-") this.i++;
    if (!isDigit(this.peek())) this.fail("number");
    while (isDigit(this.peek())) this.i++;
    if (this.peek() === ".") {
      this.i++;
      if (!isDigit(this.peek())) this.fail("decimal");
      while (isDigit(this.peek())) this.i++;
      return Number.parseFloat(this.s.slice(start, this.i));
    }
    return Number.parseInt(this.s.slice(start, this.i), 10);
  }

  params(): SfParams {
    const out: SfParams = new Map();
    while (this.peek() === ";") {
      this.i++;
      this.sp();
      const k = this.key();
      let v: SfBare = true;
      if (this.peek() === "=") { this.i++; v = this.bareItem(); }
      out.set(k, v); // повтор ключа: побеждает последний (RFC 9651 § 4.2.3.2)
    }
    return out;
  }

  item(): SfItem { const value = this.bareItem(); return { value, params: this.params() }; }

  innerList(): SfInnerList {
    this.i++; // (
    const items: SfItem[] = [];
    for (;;) {
      this.sp();
      if (this.peek() === ")") { this.i++; break; }
      if (this.i >= this.s.length) this.fail("unterminated inner list");
      items.push(this.item());
      if (this.peek() !== " " && this.peek() !== ")") this.fail("inner list separator");
    }
    return { items, params: this.params() };
  }

  member(): SfMember { return this.peek() === "(" ? this.innerList() : this.item(); }

  dictionary(): Map<string, SfMember> {
    const out = new Map<string, SfMember>();
    this.ws();
    if (this.atEnd()) return out;
    for (;;) {
      const k = this.key();
      let m: SfMember;
      if (this.peek() === "=") { this.i++; m = this.member(); }
      else m = { value: true, params: this.params() };
      out.set(k, m); // повтор ключа: побеждает последний
      this.ws();
      if (this.atEnd()) return out;
      if (this.peek() !== ",") this.fail("dictionary separator");
      this.i++;
      this.ws();
      if (this.atEnd()) this.fail("trailing comma");
    }
  }
}

/** Разбор словаря. Порядок ключей сохраняется (Map), лишние байты в конце — ошибка. */
export function parseDictionary(input: string): Map<string, SfMember> {
  const p = new Parser(input);
  const d = p.dictionary();
  if (!p.atEnd()) throw new SfParseError("SF_PARSE trailing data");
  return d;
}

export function serializeBare(v: SfBare): string {
  if (v instanceof SfToken) return v.token;
  if (typeof v === "string") return '"' + v.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
  if (typeof v === "boolean") return v ? "?1" : "?0";
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(v);
  return ":" + Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("base64") + ":";
}

export function serializeParams(params: SfParams): string {
  let out = "";
  for (const [k, v] of params) out += v === true ? `;${k}` : `;${k}=${serializeBare(v)}`;
  return out;
}
