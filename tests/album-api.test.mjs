import { test } from "node:test";
import assert from "node:assert/strict";
import { createHandler, sha256, validateWebp } from "../supabase/functions/albums/handler.mjs";

const origin = "https://linfengcong.github.io";
const webp = Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64");
const manifest = { dedication: "题字", photos: [{ caption: "photo", size: webp.length, sha256: await sha256(webp) }] };
function setup() {
  const albums = new Map();
  function authorize(id, hash) {
    const album = albums.get(id);
    if (!album || album.hash !== hash) throw new Error("NOT_FOUND");
    return album;
  }
  const repository = {
    async create(id, hash, data) { albums.set(id, { hash, data: structuredClone(data), uploaded: new Set(), state: "draft" }); },
    async authorize(id, hash, index) {
      const album = authorize(id, hash);
      if (album.state !== "draft") throw new Error("ALBUM_LOCKED");
      if (!album.data.photos[index]) throw new Error("NOT_FOUND");
      return { ...album.data.photos[index], uploaded: album.uploaded.has(index) };
    },
    async upload(id, hash, index) { authorize(id, hash).uploaded.add(index); },
    async publish(id, hash) {
      const album = authorize(id, hash);
      if (album.uploaded.size !== album.data.photos.length) throw new Error("UPLOAD_INCOMPLETE");
      album.state = "published";
    },
    async read(id) {
      const album = albums.get(id);
      if (!album || album.state !== "published") throw new Error("NOT_FOUND");
      return { dedication: album.data.dedication, photos: album.data.photos.map((photo, index) => ({ caption: photo.caption, url: `https://storage.example/${id}/${index}.webp` })) };
    },
    async cleanup() { return 0; },
  };
  const handler = createHandler(repository, { origins: [origin], cleanupSecret: "test-only-secret" });
  const request = (path = "", options = {}) => handler(new Request("https://test.supabase.co/functions/v1/albums" + path, options));
  const create = async (data = manifest) => {
    const response = await request("", { method: "POST", body: JSON.stringify(data) });
    return { response, data: await response.json() };
  };
  return { repository, request, create, albums };
}

test("private draft -> complete upload -> immutable published album", async () => {
  const { create, request } = setup();
  const { response, data } = await create();
  assert.equal(response.status, 201);
  assert.match(data.uploadToken, /^[0-9a-f]{64}$/);
  assert.equal((await request("/" + data.id)).status, 404);
  const headers = { "X-Upload-Token": data.uploadToken };
  assert.equal((await request(`/${data.id}/publish`, { method: "POST", headers })).status, 409);
  assert.equal((await request(`/${data.id}/photos/0`, { method: "PUT", headers: { ...headers, "Content-Type": "image/webp" }, body: webp })).status, 200);
  assert.equal((await request(`/${data.id}/publish`, { method: "POST", headers })).status, 200);
  const published = await request("/" + data.id);
  assert.equal(published.status, 200);
  const body = await published.json();
  assert.equal(body.dedication, manifest.dedication);
  assert.equal(JSON.stringify(body).includes("uploadToken"), false);
  assert.equal(JSON.stringify(body).includes("hash"), false);
  assert.equal((await request(`/${data.id}/photos/0`, { method: "PUT", headers: { ...headers, "Content-Type": "image/webp" }, body: webp })).status, 409);
});

test("reject counts, oversized albums, malformed manifests before reserving space", async () => {
  const { create, albums } = setup();
  for (const data of [null, {}, { ...manifest, photos: [] }, { ...manifest, photos: Array(51).fill(manifest.photos[0]) },
    { ...manifest, photos: Array(11).fill({ ...manifest.photos[0], size: 2097152 }) },
    { ...manifest, photos: [{ ...manifest.photos[0], size: 2097153 }] },
    { ...manifest, photos: [{ ...manifest.photos[0], size: 1.5 }] },
    { ...manifest, photos: [{ ...manifest.photos[0], sha256: "invalid" }] }]) {
    assert.equal((await create(data)).response.status, 400);
  }
  assert.equal(albums.size, 0);
});

test("bounded streaming body, even with no Content-Length", async () => {
  const { request } = setup();
  const stream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(262145)); controller.close(); } });
  assert.equal((await request("", { method: "POST", body: stream, duplex: "half" })).status, 413);
});

test("upload requires correct token, byte count, hash, MIME and WebP content", async () => {
  const { create, request } = setup();
  const { data } = await create();
  const path = `/${data.id}/photos/0`;
  const headers = { "X-Upload-Token": data.uploadToken, "Content-Type": "image/webp" };
  for (const [body, override, status] of [
    [webp, { "X-Upload-Token": "0".repeat(64) }, 404],
    [webp, { "Content-Type": "image/png" }, 400],
    [webp.subarray(1), {}, 400],
    [Buffer.alloc(webp.length), {}, 400],
    [new Uint8Array(2097153), {}, 413],
  ]) assert.equal((await request(path, { method: "PUT", headers: { ...headers, ...override }, body })).status, status);
});

test("container check rejects corrupt length, animation and metadata", () => {
  assert.equal(validateWebp(webp), true);
  assert.equal(validateWebp(Buffer.alloc(100)), false);
  const corrupted = Buffer.from(webp); corrupted[4] = 0;
  assert.equal(validateWebp(corrupted), false);
  for (const type of ["ANIM", "ANMF", "EXIF", "XMP "]) {
    const altered = Buffer.from(webp); altered.write(type, 12);
    assert.equal(validateWebp(altered), false);
  }
});

test("quota responses do not expose database internals", async () => {
  const { create, repository } = setup();
  for (const [code, status] of [["STORAGE_FULL", 507], ["DAILY_LIMIT", 429], ["RATE_LIMIT", 429]]) {
    repository.create = async () => { throw new Error(code); };
    const result = await create();
    assert.equal(result.response.status, status);
    assert.equal(result.data.message.includes(code), false);
  }
});

test("no listing; cleanup requires a separate secret; browser CORS is restricted", async () => {
  const { request } = setup();
  assert.equal((await request()).status, 404);
  assert.equal((await request("/cleanup", { method: "POST" })).status, 404);
  assert.equal((await request("/cleanup", { method: "POST", headers: { "X-Cleanup-Secret": "test-only-secret" } })).status, 200);
  assert.equal((await request("", { headers: { Origin: "https://other.example" } })).status, 403);
  const preflight = await request("", { method: "OPTIONS", headers: { Origin: origin } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), origin);
});
