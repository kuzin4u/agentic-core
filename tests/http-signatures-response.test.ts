import { describe, it, expect } from "vitest";
import {
  signResponse, verifyResponse, signMessage, verifyMessage, signatureBase9421,
  DEFAULT_RESPONSE_COMPONENTS, type SignMessage, type ComponentId,
} from "../src/http-signatures.js";
import { newEd25519Signer, contentDigest } from "../src/signing.js";
import type { SfBare } from "../src/sf.js";

const NOW = 1_765_000_000;
const req = (path = "/pao/v1/orders", body = '{"a":1}'): SignMessage => ({
  method: "POST", scheme: "https", authority: "platform.example", path, query: "trace=1",
  headers: { "content-digest": contentDigest(body) },
});
const res = (status = 200, body = '{"ok":true}'): SignMessage => ({
  status, headers: { "content-type": "application/json", "content-digest": contentDigest(body) },
});
const reqParam = new Map<string, SfBare>([["req", true]]);

describe("RFC 9421 § 2.4: подпись ответа и привязка к запросу", () => {
  it("@status и компоненты ;req попадают в основу, причём ;req берёт значение из запроса", () => {
    const base = signatureBase9421(
      { ...res(201), related: req("/pao/v1/holds") },
      [{ name: "@status" }, { name: "@path", params: reqParam }, { name: "@method", params: reqParam }],
      { created: NOW },
    );
    expect(base.split("\n")).toEqual([
      '"@status": 201',
      '"@path";req: /pao/v1/holds',
      '"@method";req: POST',
      '"@signature-params": ("@status" "@path";req "@method";req);created=1765000000',
    ]);
  });

  it("ответ без связанного запроса не подписывается — MISSING_RELATED_REQUEST, а не пустая строка", () => {
    expect(() => signatureBase9421(res(), [{ name: "@method", params: reqParam }], { created: NOW }))
      .toThrow(/MISSING_RELATED_REQUEST/);
  });

  it("подписанный ответ проверяется и даёт keyid", () => {
    const { signer, publicKey } = newEd25519Signer("platform-key-1");
    const body = '{"ok":true}';
    const request = req();
    const headers = signResponse(res(200, body), request, signer,
      { components: DEFAULT_RESPONSE_COMPONENTS, created: NOW, body });
    const r = verifyResponse({ ...res(200, body), headers }, request,
      { requiredComponents: ["@status"], requiredRequestBound: ["@method", "@target-uri"], skewSec: 300, body },
      { lookupKey: () => ({ alg: "ed25519", publicKey, status: "ACTIVE" }), nowSec: NOW });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.keyid).toBe("platform-key-1");
  });

  it("тот же ответ, переставленный к другому запросу, не проходит", () => {
    const { signer, publicKey } = newEd25519Signer("platform-key-1");
    const body = '{"ok":true}';
    const headers = signResponse(res(200, body), req("/pao/v1/orders"), signer,
      { components: DEFAULT_RESPONSE_COMPONENTS, created: NOW, body });
    const r = verifyResponse({ ...res(200, body), headers }, req("/pao/v1/refunds"),
      { requiredComponents: ["@status"], skewSec: 300 },
      { lookupKey: () => ({ alg: "ed25519", publicKey, status: "ACTIVE" }), nowSec: NOW });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("SIGNATURE_INVALID");
  });

  it("подмена статуса ответа — отказ", () => {
    const { signer, publicKey } = newEd25519Signer("platform-key-1");
    const body = '{"ok":true}';
    const request = req();
    const headers = signResponse(res(200, body), request, signer,
      { components: DEFAULT_RESPONSE_COMPONENTS, created: NOW, body });
    const r = verifyResponse({ ...res(403, body), headers }, request,
      { requiredComponents: ["@status"], skewSec: 300 },
      { lookupKey: () => ({ alg: "ed25519", publicKey, status: "ACTIVE" }), nowSec: NOW });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("SIGNATURE_INVALID");
  });

  it("ответ подписан без ;req — REQUEST_BINDING_MISSING своим сообщением", () => {
    const { signer, publicKey } = newEd25519Signer("platform-key-1");
    const body = '{"ok":true}';
    const request = req();
    const noBinding: ComponentId[] = [{ name: "@status" }, { name: "content-digest" }];
    const headers = signResponse(res(200, body), request, signer, { components: noBinding, created: NOW, body });
    const r = verifyResponse({ ...res(200, body), headers }, request,
      { requiredComponents: ["@status"], requiredRequestBound: ["@method"], skewSec: 300 },
      { lookupKey: () => ({ alg: "ed25519", publicKey, status: "ACTIVE" }), nowSec: NOW });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("REQUEST_BINDING_MISSING");
    expect(r.reason).toMatch(/does not bind this response to its request/);
  });

  it("@authority и @target-uri запроса доступны ответу через ;req", () => {
    const base = signatureBase9421(
      { ...res(), related: req() },
      [{ name: "@authority", params: reqParam }, { name: "@target-uri", params: reqParam }],
      { created: NOW },
    );
    expect(base.split("\n")[0]).toBe('"@authority";req: platform.example');
    expect(base.split("\n")[1]).toBe('"@target-uri";req: https://platform.example/pao/v1/orders?trace=1');
  });

  it("подпись запроса и подпись ответа не путаются: основа ответа включает @status, запроса — нет", () => {
    const { signer } = newEd25519Signer("k");
    const body = '{"a":1}';
    const request = req();
    const reqHeaders = signMessage(request, signer, { components: [{ name: "@method" }], created: NOW, body });
    expect(reqHeaders["signature-input"]).toContain('("@method")');
    const resHeaders = signResponse(res(200, body), request, signer,
      { components: [{ name: "@status" }, { name: "@method", params: reqParam }], created: NOW, body });
    expect(resHeaders["signature-input"]).toContain('("@status" "@method";req)');
  });

  it("проверка ответа без переданного запроса отказывает по составу, а не падает", () => {
    const { signer, publicKey } = newEd25519Signer("platform-key-1");
    const body = '{"ok":true}';
    const headers = signResponse(res(200, body), req(), signer,
      { components: DEFAULT_RESPONSE_COMPONENTS, created: NOW, body });
    const r = verifyMessage({ ...res(200, body), headers }, { requiredComponents: ["@status"], skewSec: 300 },
      { lookupKey: () => ({ alg: "ed25519", publicKey, status: "ACTIVE" }), nowSec: NOW });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe("COMPONENT_MISSING");
      expect(r.reason).toMatch(/MISSING_RELATED_REQUEST/);
    }
  });
});
