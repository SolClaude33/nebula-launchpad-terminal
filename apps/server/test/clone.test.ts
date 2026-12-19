// REQ-LAUNCH-005: clonar los metadatos de un token rellena el borrador (todo editable) y la descarga de
// URIs ajenas está acotada (solo https a hosts públicos, tamaño y tipo de imagen).
import { describe, expect, it, vi } from "vitest";
import { isSolanaAddress } from "@nebula/shared";
import { PublicKey } from "@solana/web3.js";
import { buildTestApp, type TestCtx } from "./helpers";
import { randomUUID } from "node:crypto";
import { Cloner, ipfsCandidates, isPrivateIp, safeFetch } from "../src/clone";
import { HOST, ORIGIN, PW, tmpDir } from "./helpers";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("REQ-LAUNCH-005 · clonar metadatos", () => {
  it("acepta solo base58 que decodifica a 32 bytes, incluidos los ceros iniciales", () => {
    for (const byte of [0, 1, 255]) {
      const address = new PublicKey(new Uint8Array(32).fill(byte)).toBase58();
      expect(isSolanaAddress(address)).toBe(true);
    }
    expect(isSolanaAddress("1".repeat(31) + "2")).toBe(true);
    for (const invalid of ["", "1".repeat(31), "1".repeat(33), "2".repeat(32), "z".repeat(44), "A".repeat(87), "A".repeat(88), "0OIl" + "2".repeat(39), "1".repeat(32) + "\n"]) {
      expect(isSolanaAddress(invalid)).toBe(false);
    }
  });

  it("clona nombre, símbolo, descripción, enlaces e imagen de un token lanzado; no lanza nada", async () => {
    const { app, ctx } = await buildTestApp({ profile: "test", dataDir: tmpDir(), logToStdout: false, chainMode: "mock" });
    const call = async (method: "GET" | "POST", url: string, body?: unknown) => {
      const r = await app.inject({ method, url, headers: { host: HOST, origin: ORIGIN, cookie: ctx.cookie, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, payload: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.statusCode, json: r.json() };
    };
    const dev = (await call("POST", "/api/wallets", { count: 1, role: "dev" })).json.wallets[0];
    await call("POST", "/api/dev/airdrop", { walletIds: [dev.id], sol: 2 });
    const imageCid = (await call("POST", "/api/launches/media", { fileB64: PNG, contentType: "image/png" })).json.cid;
    await call("POST", "/api/launches/alt", { payerWalletId: dev.id });
    const draftId = `d-${randomUUID()}`;
    await call("POST", "/api/launches/preflight", { draftId, name: "Original Coin", symbol: "ORIG", description: "Una descripción original", imageCid, links: { x: "https://x.com/original", telegram: "https://t.me/original", web: "https://original.example" }, devWalletId: dev.id, devBuyLamports: "100000000", mode: "manual", holders: [], slippagePct: 15, mayhem: false, feeMode: "creator" });
    await call("POST", `/api/launches/${draftId}/execute`, {});
    const mint = (await ctx.launches.waitIdle(draftId)).mint;
    const launchesBefore = (ctx.db().prepare("SELECT COUNT(*) AS n FROM launch").get() as { n: number }).n;

    const c = await call("POST", "/api/launches/clone", { mint });
    expect(c.status, JSON.stringify(c.json)).toBe(200);
    expect(c.json).toMatchObject({ mint, source: "nebula", name: "Original Coin", symbol: "ORIG", description: "Una descripción original", links: { x: "https://x.com/original", telegram: "https://t.me/original", web: "https://original.example/" }, warnings: [] });
    expect(c.json.image).toMatchObject({ cid: imageCid, contentType: "image/png" });
    expect(c.json.image.preview).toMatch(/^data:image\/png;base64,/);
    expect((ctx.db().prepare("SELECT COUNT(*) AS n FROM launch").get() as { n: number }).n).toBe(launchesBefore);
    expect((await call("POST", "/api/launches/clone", { mint: "no-es-una-direccion" })).status).toBe(400);
    expect((await call("POST", "/api/launches/clone", { mint: "z".repeat(44) })).status).toBe(400);

    // Vista previa (el clonado no se aplica hasta pulsar «Clonar»): nombre, símbolo y si hay foto, sin subir nada
    const store = (ctx.cloner as unknown as { store: { putMedia: (...a: unknown[]) => unknown } }).store;
    const putMedia = vi.spyOn(store, "putMedia");
    const p = await call("GET", `/api/launches/clone/preview?mint=${mint}`);
    expect(p.status, JSON.stringify(p.json)).toBe(200);
    expect(p.json).toEqual({ mint, name: "Original Coin", symbol: "ORIG", hasImage: true, links: { x: "https://x.com/original", telegram: "https://t.me/original", web: "https://original.example/" } });
    expect(putMedia).not.toHaveBeenCalled();
    expect((await call("GET", "/api/launches/clone/preview?mint=no-es-una-direccion")).status).toBe(400);
    expect((await call("GET", `/api/launches/clone/preview?mint=${new PublicKey(new Uint8Array(32).fill(7)).toBase58()}`)).status).toBe(404);

    // El Live pide la imagen del token a la API local (la web no carga imágenes de otros orígenes)
    const img = await app.inject({ method: "GET", url: `/api/live/${mint}/image`, headers: { host: HOST, origin: ORIGIN, cookie: ctx.cookie } });
    expect(img.statusCode).toBe(200);
    expect(img.headers["content-type"]).toBe("image/png");
    expect(img.headers["x-content-type-options"]).toBe("nosniff");
    expect(img.rawPayload.equals(Buffer.from(PNG, "base64"))).toBe(true);
    await app.close();
  });

  it("la imagen del Live: tipo por la firma del archivo, sin subir nada, y 404 si no es una imagen", async () => {
    const fakeFor = (image: Buffer) =>
      (async (u: URL) => (u.pathname.endsWith("meta.json") ? new Response(JSON.stringify({ name: "X", symbol: "X", image: "https://8.8.8.8/pic" }), { status: 200 }) : new Response(new Uint8Array(image), { status: 200, headers: { "content-type": "image/png" } }))) as unknown as typeof fetch;
    let uploads = 0;
    const store = { putMedia: async () => (uploads++, { cid: "c", uri: "u", size: 0, type: "image/png" }) };
    const chain = { get: () => ({ reader: { tokenMetadata: async () => ({ name: "X", symbol: "X", uri: "https://8.8.8.8/meta.json" }) } }) };
    const db = { prepare: () => ({ get: () => undefined }) };
    const ok = new Cloner(() => db as never, chain as never, store as never, () => "https://8.8.8.8/ipfs/", fakeFor(Buffer.from(PNG, "base64")), []);
    expect(await ok.image("FRTdwerLprNJMEu9Wr1YtMJHeJhxtRokgW8o454Hpump")).toMatchObject({ contentType: "image/png" });
    // un HTML servido como «image/png» no pasa: el tipo se lee de los bytes
    const bad = new Cloner(() => db as never, chain as never, store as never, () => "https://8.8.8.8/ipfs/", fakeFor(Buffer.from("<html><script>alert(1)</script></html>")), []);
    expect(await bad.image("FRTdwerLprNJMEu9Wr1YtMJHeJhxtRokgW8o454Hpump")).toBeNull();
    expect(uploads).toBe(0);
  });

  it("la foto se guarda en disco: otra instancia (la app reiniciada) la sirve sin volver a descargar nada", async () => {
    const dir = tmpDir();
    let hits = 0;
    const fake = (async (u: URL) => (hits++, u.pathname.endsWith("meta.json") ? new Response(JSON.stringify({ image: "https://8.8.8.8/pic" }), { status: 200 }) : new Response(new Uint8Array(Buffer.from(PNG, "base64")), { status: 200 }))) as unknown as typeof fetch;
    const store = { putMedia: async () => ({ cid: "c", uri: "u", size: 0, type: "image/png" }) };
    const chain = { get: () => ({ reader: { tokenMetadata: async () => ({ name: "X", symbol: "X", uri: "https://8.8.8.8/meta.json" }) } }) };
    const db = { prepare: () => ({ get: () => undefined }) };
    const mk = (f: typeof fetch) => new Cloner(() => db as never, chain as never, store as never, () => "https://8.8.8.8/ipfs/", f, [], dir);
    const mint = "FRTdwerLprNJMEu9Wr1YtMJHeJhxtRokgW8o454Hpump";
    expect(await mk(fake).image(mint)).toMatchObject({ contentType: "image/png" });
    expect(hits).toBe(2);
    const offline = (async () => {
      throw new Error("sin red");
    }) as unknown as typeof fetch;
    const again = await mk(offline).image(mint);
    expect(again?.bytes.equals(Buffer.from(PNG, "base64"))).toBe(true);
    // un mint que no es un nombre de archivo inofensivo nunca toca el disco
    expect(await mk(offline).image("../../etc/passwd")).toBeNull();
  });

  it("si la pasarela responde 429, el mismo CID se pide por las de respaldo (JSON e imagen)", async () => {
    const cid = "QmSoEyEtUdp2bXbhUH8iYMNstLKhDTwWTCxtLJeviiuKXx";
    const imgCid = "bafybeibz3d3oj4jmt3i4h2fke4grjmrkjp6yzycnifh2mojrexample";
    expect(ipfsCandidates(`https://ipfs.io/ipfs/${cid}`, "https://ipfs.io/ipfs/", ["https://a.example/ipfs/"])).toEqual([`https://ipfs.io/ipfs/${cid}`, `https://a.example/ipfs/${cid}`]);
    expect(ipfsCandidates("https://metadata.example/x.json", "https://ipfs.io/ipfs/")).toEqual(["https://metadata.example/x.json"]);
    // IPs públicas literales para no depender del DNS: 8.8.4.4 hace de ipfs.io (429) y 1.1.1.1 de respaldo
    const hits: string[] = [];
    const fake = (async (u: URL) => {
      hits.push(u.toString());
      if (u.hostname === "8.8.4.4") return new Response("Too Many Requests", { status: 429 });
      if (u.pathname.endsWith(cid)) return new Response(JSON.stringify({ name: "Drink Watta", symbol: "WATTA", image: `https://8.8.4.4/ipfs/${imgCid}` }), { status: 200 });
      return new Response(Buffer.from(PNG, "base64"), { status: 200, headers: { "content-type": "image/png" } });
    }) as unknown as typeof fetch;
    const store = { putMedia: async (b: Buffer, type: string) => ({ cid: "cid-subido", uri: `https://x/ipfs/cid-subido`, size: b.length, type }) };
    const chain = { get: () => ({ reader: { tokenMetadata: async () => ({ name: "Drink Watta", symbol: "WATTA", uri: `https://8.8.4.4/ipfs/${cid}` }) } }) };
    const db = { prepare: () => ({ get: () => undefined }) };
    const cloner = new Cloner(() => db as never, chain as never, store as never, () => "https://8.8.4.4/ipfs/", fake, ["https://1.1.1.1/ipfs/"]);
    const r = await cloner.clone("u-test", "FRTdwerLprNJMEu9Wr1YtMJHeJhxtRokgW8o454Hpump");
    expect(r.warnings).toEqual([]);
    expect(r).toMatchObject({ name: "Drink Watta", symbol: "WATTA", image: { cid: "cid-subido", contentType: "image/png" } });
    expect(hits).toContain(`https://1.1.1.1/ipfs/${imgCid}`);
  });

  it("la descarga rechaza http, IPs privadas o locales y archivos demasiado grandes", async () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.1.10", "172.20.0.1", "169.254.169.254", "::1", "fd00::1", "::ffff:127.0.0.1"]) expect(isPrivateIp(ip), ip).toBe(true);
    for (const ip of ["8.8.8.8", "104.16.1.1", "2606:4700::1111"]) expect(isPrivateIp(ip), ip).toBe(false);
    await expect(safeFetch("http://example.com/meta.json", 1000)).rejects.toThrow(/https/);
    await expect(safeFetch("https://127.0.0.1/meta.json", 1000)).rejects.toThrow(/privada o local/);
    await expect(safeFetch("https://[::1]/x", 1000)).rejects.toThrow(/privada o local/);
    // redirección hacia una IP privada: se comprueba cada salto
    const redirecting = (async () => new Response(null, { status: 302, headers: { location: "https://127.0.0.1/secreto" } })) as unknown as typeof fetch;
    await expect(safeFetch("https://8.8.8.8/meta.json", 1000, redirecting)).rejects.toThrow(/privada o local/);
    const big = (async () => new Response(new Uint8Array(5000), { status: 200 })) as unknown as typeof fetch;
    await expect(safeFetch("https://8.8.8.8/meta.json", 1000, big)).rejects.toThrow(/demasiado grande/);
  });
});
