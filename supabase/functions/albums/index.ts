import { createClient } from "npm:@supabase/supabase-js@2.49.8";
import { createHandler } from "./handler.mjs";

const client = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const bucket = client.storage.from("shared-albums");
const path = (id: string, ordinal: number) => `${id}/${ordinal}.webp`;
async function rpc(name: string, parameters = {}) {
  const { data, error } = await client.rpc(name, parameters);
  if (error) throw new Error(error.message);
  return data;
}
const repository = {
  create: (id: string, tokenHash: string, data: { dedication: string; photos: unknown[] }) => rpc("album_create", {
    p_id: id, p_token_hash: tokenHash, p_dedication: data.dedication, p_photos: data.photos,
  }),
  authorize: (id: string, tokenHash: string, ordinal: number) => rpc("album_authorize_upload", {
    p_id: id, p_token_hash: tokenHash, p_ordinal: ordinal,
  }),
  async upload(id: string, tokenHash: string, ordinal: number, bytes: Uint8Array) {
    const { error } = await bucket.upload(path(id, ordinal), bytes, { contentType: "image/webp", upsert: false });
    // A completed storage write may outlive an interrupted request. Revalidate its bytes on retry.
    if (error) {
      if (!("statusCode" in error) || String(error.statusCode) !== "409") throw new Error(error.message);
      const { data: existing, error: readError } = await bucket.download(path(id, ordinal));
      if (readError || !existing) throw new Error("Storage retry failed");
      const saved = new Uint8Array(await existing.arrayBuffer());
      if (saved.length !== bytes.length || saved.some((value, index) => value !== bytes[index])) throw new Error("Storage content mismatch");
    }
    await rpc("album_uploaded", { p_id: id, p_token_hash: tokenHash, p_ordinal: ordinal });
  },
  publish: (id: string, tokenHash: string) => rpc("album_publish", { p_id: id, p_token_hash: tokenHash }),
  async read(id: string) {
    const { data: album, error } = await client.from("share_albums").select("dedication,share_photos(ordinal,caption)").eq("id", id).eq("state", "published").maybeSingle();
    if (error) throw new Error(error.message);
    if (!album) throw new Error("NOT_FOUND");
    const photos = album.share_photos.sort((a, b) => a.ordinal - b.ordinal);
    const { data: urls, error: urlError } = await bucket.createSignedUrls(photos.map(photo => path(id, photo.ordinal)), 3600);
    if (urlError || !urls || urls.some(item => item.error || !item.signedUrl)) throw new Error("Photo URLs unavailable");
    return { dedication: album.dedication, photos: photos.map((photo, index) => ({ caption: photo.caption, url: urls[index].signedUrl })) };
  },
  async cleanup() {
    const ids = await rpc("album_cleanup_claim");
    for (const id of ids) {
      const { data: photos, error: readError } = await client.from("share_photos").select("ordinal").eq("album_id", id);
      if (readError || !photos) throw new Error("Cleanup manifest unavailable");
      const { error } = await bucket.remove(photos.map(photo => path(id, photo.ordinal)));
      if (error) throw new Error(error.message);
      await rpc("album_cleanup_finish", { p_id: id });
    }
    return ids.length;
  },
};
Deno.serve(createHandler(repository, {
  origins: (Deno.env.get("ALLOWED_ORIGINS") || "https://linfengcong.github.io").split(",").map(origin => origin.trim()),
  cleanupSecret: Deno.env.get("CLEANUP_SECRET") || "",
}));
