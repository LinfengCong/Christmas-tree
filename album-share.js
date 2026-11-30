import { ALBUM_API_URL } from "./share-config.js";

export const sharedAlbumId = new URLSearchParams(location.hash.slice(1)).get("album");
export const isSharedAlbum = new URLSearchParams(location.hash.slice(1)).has("album");
const MAX_PHOTO_BYTES = 2 * 1024 * 1024;
const MAX_ALBUM_BYTES = 20 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function isAnimated(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer);
  const png = blob.type === "image/png";
  if (!png && blob.type !== "image/webp") return false;
  let offset = png ? 8 : 12;
  while (offset + 8 <= bytes.length) {
    const start = offset + (png ? 4 : 0);
    const kind = String.fromCharCode(...bytes.subarray(start, start + 4));
    if (kind === "acTL" || kind === "ANIM" || kind === "ANMF") return true;
    const size = view.getUint32(offset + (png ? 0 : 4), !png);
    offset += size + (png ? 12 : 8 + size % 2);
  }
  return false;
}

async function request(path, options = {}) {
  if (!ALBUM_API_URL) throw new Error("相册分享服务尚未连接，请稍后重试");
  let response;
  try {
    response = await fetch(ALBUM_API_URL.replace(/\/$/, "") + path, {
      ...options, signal: AbortSignal.timeout(90000), credentials: "omit",
    });
  } catch {
    throw new Error("网络连接失败，请检查网络后重试");
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.message || "相册服务暂时不可用，请稍后重试");
  if (!data) throw new Error("相册服务返回了无效数据");
  return data;
}

export async function loadSharedAlbum() {
  if (!UUID.test(sharedAlbumId || "")) throw new Error("相册链接无效");
  const album = await request("/" + sharedAlbumId);
  if (typeof album.dedication !== "string" || !Array.isArray(album.photos) || !album.photos.length || album.photos.length > 50 ||
      album.photos.some(photo => !photo || typeof photo.caption !== "string" || !/^https?:\/\//.test(photo.url))) {
    throw new Error("相册数据不完整，请稍后重试");
  }
  return album;
}

async function preparePhoto(photo) {
  let blob;
  try {
    const response = await fetch(photo.src, { signal: AbortSignal.timeout(30000), credentials: "omit" });
    if (!response.ok) throw new Error("fetch");
    blob = await response.blob();
  } catch {
    throw new Error(`无法读取「${photo.caption}」，请将图片下载后重新添加`);
  }
  if (!["image/jpeg", "image/png", "image/webp"].includes(blob.type.split(";")[0])) {
    throw new Error(`「${photo.caption}」不支持分享，请使用 JPG、PNG 或 WebP 静态照片`);
  }
  if (await isAnimated(blob)) throw new Error(`「${photo.caption}」是动态图片，请改用静态照片`);
  let bitmap;
  try { bitmap = await createImageBitmap(blob); }
  catch { throw new Error(`「${photo.caption}」无法解码，请重新选择图片`); }
  let compressed;
  try {
    const scale = Math.min(1, 1920 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.85, 0.75, 0.65]) {
      compressed = await new Promise(resolve => canvas.toBlob(resolve, "image/webp", quality));
      if (compressed && compressed.size <= MAX_PHOTO_BYTES) break;
    }
  } finally { bitmap.close(); }
  if (!compressed || compressed.type !== "image/webp" || compressed.size > MAX_PHOTO_BYTES) {
    throw new Error(`「${photo.caption}」压缩后仍过大，请先缩小图片`);
  }
  const bytes = await compressed.arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  return { blob: compressed, caption: photo.caption, size: compressed.size, sha256 };
}

export async function publishAlbum(photos, dedication, progress) {
  if (!ALBUM_API_URL) throw new Error("相册分享服务尚未连接，请稍后重试");
  if (!photos.length) throw new Error("请先添加照片");
  if (photos.length > 50) throw new Error("每份分享相册最多 50 张照片");
  const prepared = [];
  let total = 0;
  for (const [index, photo] of photos.entries()) {
    progress(`正在准备 ${index + 1}/${photos.length}`);
    const item = await preparePhoto(photo);
    total += item.size;
    if (total > MAX_ALBUM_BYTES) throw new Error("相册压缩后超过 20 MiB，请减少照片后重试");
    prepared.push(item);
  }
  const draft = await request("", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dedication, photos: prepared.map(({ caption, size, sha256 }) => ({ caption, size, sha256 })) }),
  });
  for (const [index, photo] of prepared.entries()) {
    progress(`正在上传 ${index + 1}/${prepared.length}`);
    await request(`/${draft.id}/photos/${index}`, {
      method: "PUT", headers: { "Content-Type": "image/webp", "X-Upload-Token": draft.uploadToken }, body: photo.blob,
    });
  }
  progress("正在生成链接");
  await request(`/${draft.id}/publish`, { method: "POST", headers: { "X-Upload-Token": draft.uploadToken } });
  const link = new URL(".", location.href);
  link.hash = new URLSearchParams({ album: draft.id }).toString();
  return link.href;
}
