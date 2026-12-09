import crypto from "crypto";
import sharp, { OverlayOptions } from "sharp";

/**
 * Thumbnail sprite for the photo viewer's strip.
 *
 * The strip shows a thumb for every photo. Loaded one by one from S3 (HTTP/1.1,
 * at most 6 at a time per host, ~250ms each) they trickle in for seconds. So
 * the server packs every live photo's small copy into ONE WebP, kept in memory
 * and served from this app with a long cache: the strip needs a single request.
 *
 * The sprite's version is a hash of the photos it holds, so any change to the
 * live photos gives a new URL; the new sprite is built in the background and
 * pages fall back to the separate thumbs until it is ready.
 */

/** Height of each thumb in the sprite (CSS shows them at ~54–120px; 2x screens). */
const THUMB_H = 150;
/** Sprite rows wrap at this width. */
const MAX_W = 2048;
/** Thumbs fetched from S3 at once while building. */
const FETCH_CONCURRENCY = 8;

export interface SpriteInput {
  slug: string;
  src: string; // URL of the photo's smallest copy
}

/** [x, y, w, h] of a thumb inside the sprite, in sprite pixels. */
export type SpriteRect = [number, number, number, number];

interface Sprite {
  version: string;
  width: number;
  height: number;
  rects: Record<string, SpriteRect>;
  buffer: Buffer;
}

let current: Sprite | null = null;
let building: string | null = null;

const versionOf = (items: SpriteInput[]) =>
  crypto
    .createHash("sha1")
    .update(items.map((i) => `${i.slug}|${i.src}`).join("\n"))
    .digest("hex")
    .slice(0, 12);

const fetchThumb = async (src: string): Promise<Buffer | null> => {
  try {
    const res = await fetch(src);
    if (!res.ok) return null;
    const input = Buffer.from(await res.arrayBuffer());
    return await sharp(input, { failOn: "none" })
      .resize({ height: THUMB_H })
      .toBuffer();
  } catch {
    return null;
  }
};

const build = async (items: SpriteInput[], version: string): Promise<Sprite> => {
  // Fetch + resize, a few at a time.
  const thumbs: (Buffer | null)[] = new Array(items.length).fill(null);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(FETCH_CONCURRENCY, items.length) }, async () => {
      while (next < items.length) {
        const k = next++;
        thumbs[k] = await fetchThumb(items[k].src);
      }
    }),
  );

  // Lay them out in rows of fixed height.
  const rects: Record<string, SpriteRect> = {};
  const composites: OverlayOptions[] = [];
  let x = 0;
  let y = 0;
  let width = 0;

  for (let k = 0; k < items.length; k++) {
    const buf = thumbs[k];
    if (!buf) continue;
    const meta = await sharp(buf).metadata();
    const w = meta.width || 0;
    const h = meta.height || THUMB_H;
    if (!w) continue;
    if (x > 0 && x + w > MAX_W) {
      x = 0;
      y += THUMB_H;
    }
    composites.push({ input: buf, left: x, top: y });
    rects[items[k].slug] = [x, y, w, h];
    x += w;
    width = Math.max(width, x);
  }
  const height = y + THUMB_H;

  const buffer = await sharp({
    create: { width: Math.max(width, 1), height, channels: 3, background: { r: 0, g: 0, b: 0 } },
  })
    .composite(composites)
    .webp({ quality: 72, effort: 4 })
    .toBuffer();

  return { version, width, height, rects, buffer };
};

/**
 * The sprite for these photos if it is ready; otherwise starts building it
 * (in the background) and returns null, so the page uses separate thumbs.
 */
export const getThumbSprite = (items: SpriteInput[]): Omit<Sprite, "buffer"> | null => {
  if (!items.length) return null;
  const version = versionOf(items);
  if (current && current.version === version) {
    const { buffer, ...info } = current;
    return info;
  }
  if (building !== version) {
    building = version;
    const started = Date.now();
    build(items, version)
      .then((sprite) => {
        // A newer build may have started meanwhile; keep whichever is wanted.
        if (building === version) {
          current = sprite;
          building = null;
          console.log(`Thumb sprite ${version} ready: ${Object.keys(sprite.rects).length} thumbs, ` +
            `${Math.round(sprite.buffer.length / 1024)} KB, ${Date.now() - started} ms`);
        }
      })
      .catch((err) => {
        if (building === version) building = null;
        console.error("Thumb sprite build failed:", err);
      });
  }
  return null;
};

/** The sprite image for a version (only the current one is kept). */
export const getThumbSpriteBuffer = (version: string): Buffer | null =>
  current && current.version === version ? current.buffer : null;
