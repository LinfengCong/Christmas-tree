const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();
const messages = {
  INVALID_ALBUM: [400, "相册格式不正确，请检查照片数量、格式和大小"],
  NOT_FOUND: [404, "相册不存在或链接已失效"],
  ALBUM_LOCKED: [409, "此相册已发布或草稿已过期，请重新生成"],
  UPLOAD_INCOMPLETE: [409, "照片尚未全部上传，请重新生成链接"],
  STORAGE_FULL: [507, "相册空间已满，暂时无法发布新相册"],
  DAILY_LIMIT: [429, "今日上传额度已用完，请明天再试"],
  RATE_LIMIT: [429, "发布次数过多，请稍后再试"],
  TOO_LARGE: [413, "上传内容过大，请减少照片或缩小图片"],
};
export async function sha256(bytes) {
  const hash = await crypto.subtle.digest("SHA-256", typeof bytes === "string" ? encoder.encode(bytes) : bytes);
  return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}
async function boundedBody(request, limit) {
  if (Number(request.headers.get("content-length")) > limit) throw new Error("TOO_LARGE");
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) throw new Error("TOO_LARGE");
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
  return result;
}
function validateManifest(data) {
  if (!data || typeof data.dedication !== "string" || encoder.encode(data.dedication).length > 16384 ||
      !Array.isArray(data.photos) || data.photos.length < 1 || data.photos.length > 50) throw new Error("INVALID_ALBUM");
  let total = 0;
  for (const photo of data.photos) {
    if (!photo || typeof photo.caption !== "string" || encoder.encode(photo.caption).length > 4096 ||
        !Number.isSafeInteger(photo.size) || photo.size < 1 || photo.size > 2097152 || !HEX.test(photo.sha256)) throw new Error("INVALID_ALBUM");
    total += photo.size;
  }
  if (total > 20971520) throw new Error("INVALID_ALBUM");
}
// Keep color profiles emitted by canvas, but reject EXIF, XMP and animation.
export function validateWebp(bytes) {
  const text = (start, end) => String.fromCharCode(...bytes.subarray(start, end));
  if (bytes.length < 20 || text(0, 4) !== "RIFF" || text(8, 12) !== "WEBP") return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(4, true) !== bytes.length - 8) return false;
  let image = false;
  let canvasSize = null;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const type = text(offset, offset + 4);
    const size = view.getUint32(offset + 4, true);
    const end = offset + 8 + size;
    if (end > bytes.length || !["VP8 ", "VP8L", "VP8X", "ALPH", "ICCP"].includes(type)) return false;
    const payload = offset + 8;
    if (type === "VP8X") {
      if (canvasSize || size !== 10 || (bytes[payload] & ~0x30)) return false;
      const uint24 = at => bytes[at] | bytes[at + 1] << 8 | bytes[at + 2] << 16;
      canvasSize = [uint24(payload + 4) + 1, uint24(payload + 7) + 1];
      if (canvasSize.some(dimension => dimension > 1920)) return false;
    }
    if (type === "VP8 " || type === "VP8L") {
      if (image) return false;
      let width, height;
      if (type === "VP8 ") {
        if (size < 10 || (bytes[payload] & 1) || text(payload + 3, payload + 6) !== "\x9d\x01\x2a") return false;
        width = view.getUint16(payload + 6, true) & 0x3fff;
        height = view.getUint16(payload + 8, true) & 0x3fff;
      } else {
        if (size < 5 || bytes[payload] !== 0x2f) return false;
        const bits = view.getUint32(payload + 1, true);
        if (bits >>> 29) return false;
        width = (bits & 0x3fff) + 1;
        height = ((bits >>> 14) & 0x3fff) + 1;
      }
      if (!width || !height || width > 1920 || height > 1920 || (canvasSize && (width !== canvasSize[0] || height !== canvasSize[1]))) return false;
      image = true;
    }
    offset = end + (size % 2);
  }
  return image && offset === bytes.length;
}

export function createHandler(repository, { origins, cleanupSecret }) {
  return async request => {
    const origin = request.headers.get("origin");
    const headers = {
      "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Vary": "Origin",
      "X-Content-Type-Options": "nosniff",
    };
    if (origins.includes(origin)) headers["Access-Control-Allow-Origin"] = origin;
    const response = (data, status = 200) => new Response(JSON.stringify(data), { status, headers });
    if (origin && !origins.includes(origin)) return response({ message: "此来源不允许访问相册服务" }, 403);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: {
      ...headers, "Access-Control-Allow-Methods": "GET,POST,PUT,OPTIONS",
      "Access-Control-Allow-Headers": "content-type,x-upload-token", "Access-Control-Max-Age": "600",
    } });
    try {
      const parts = new URL(request.url).pathname.split("/").filter(Boolean);
      const root = parts.lastIndexOf("albums");
      if (root < 0) throw new Error("NOT_FOUND");
      const route = parts.slice(root + 1);
      if (route.length === 1 && route[0] === "cleanup" && request.method === "POST") {
        const supplied = request.headers.get("x-cleanup-secret") || "";
        if (!cleanupSecret || await sha256(supplied) !== await sha256(cleanupSecret)) throw new Error("NOT_FOUND");
        return response({ removed: await repository.cleanup() });
      }
      if (!route.length && request.method === "POST") {
        let data;
        try { data = JSON.parse(new TextDecoder().decode(await boundedBody(request, 262144))); }
        catch (e) { if (e.message === "TOO_LARGE") throw e; throw new Error("INVALID_ALBUM"); }
        validateManifest(data);
        const id = crypto.randomUUID();
        const token = [...crypto.getRandomValues(new Uint8Array(32))].map(byte => byte.toString(16).padStart(2, "0")).join("");
        await repository.create(id, await sha256(token), data);
        return response({ id, uploadToken: token }, 201);
      }
      const [id] = route;
      if (!UUID.test(id || "")) throw new Error("NOT_FOUND");
      if (route.length === 1 && request.method === "GET") return response(await repository.read(id));
      const token = request.headers.get("x-upload-token") || "";
      if (!HEX.test(token)) throw new Error("NOT_FOUND");
      const tokenHash = await sha256(token);
      if (route.length === 3 && route[1] === "photos" && /^(0|[1-4]?[0-9])$/.test(route[2]) && request.method === "PUT") {
        const ordinal = Number(route[2]);
        const expected = await repository.authorize(id, tokenHash, ordinal);
        if (request.headers.get("content-type") !== "image/webp") throw new Error("INVALID_ALBUM");
        const bytes = await boundedBody(request, 2097152);
        if (bytes.length !== expected.size || await sha256(bytes) !== expected.sha256 || !validateWebp(bytes)) throw new Error("INVALID_ALBUM");
        if (!expected.uploaded) await repository.upload(id, tokenHash, ordinal, bytes);
        return response({ uploaded: true });
      }
      if (route.length === 2 && route[1] === "publish" && request.method === "POST") {
        await repository.publish(id, tokenHash);
        return response({ id });
      }
      throw new Error("NOT_FOUND");
    } catch (error) {
      const known = messages[error.message];
      if (!known) console.error("Album request failed", error.message);
      return response({ message: known ? known[1] : "相册服务暂时不可用，请稍后重试" }, known ? known[0] : 503);
    }
  };
}
