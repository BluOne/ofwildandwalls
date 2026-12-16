import pool from "../db";
import { Request, Response } from "express";
import { RowDataPacket } from "mysql2";
import { cdnUrl, s3KeyUrl, siteImageFields } from "../utils/imageVariants";
import { getThumbSprite, getThumbSpriteBuffer, SpriteInput } from "../utils/thumbSprite";

// ── DB row shapes ────────────────────────────────────────────────────────────

interface DBPhotoRow extends RowDataPacket {
  id: number;
  title: string;
  cap: string;
  slug: string;
  ref: string;
  url: string;
  s3_key: string;
  alt: string;
  category_id?: number | null;
  collection_id?: number | null;
  camera_id?: number | null;
  lens_id?: number | null;
  country_id?: number | null;
  state?: string;
  date: string;
  description: string;
  alt_note?: string;
  l: string;
  t: string;
  w: string;
  h: string;
  live: number | boolean;
  metadata: any;
  variant_base?: string | null;
  variant_widths?: string | null;
  img_width?: number | null;
  img_height?: number | null;
  img_color?: string | null;
}

interface DBCameraRow extends RowDataPacket {
  id: number;
  brand: string;
  model: string;
}

interface DBCollectionRow extends RowDataPacket {
  name: string;
  description: string;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const buildPhotoUrl = (row: DBPhotoRow): string => {
  if (row.url) return cdnUrl(row.url);
  if (row.s3_key) {
    return row.s3_key.startsWith("http") ? cdnUrl(row.s3_key) : s3KeyUrl(row.s3_key);
  }
  return "";
};

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/**
 * "Month Year" (e.g. "April 2026") from the free-text date column, which
 * holds both "2026-04-25" and day-first "25/04/26" / "25/04/2026" values.
 * Parsed by hand, not with new Date(), which reads "06/04/26" as June and
 * shifts days across time zones. Anything unrecognised is returned as-is.
 */
const formatMonthYear = (raw: any): string => {
  const text = String(raw || "").trim();
  if (!text) return "";

  let year = 0;
  let month = 0;
  let m: RegExpMatchArray | null;

  if ((m = text.match(/^(\d{4})[-/.](\d{1,2})(?:[-/.]\d{1,2})?/))) {
    year = +m[1];
    month = +m[2];
  } else if ((m = text.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/))) {
    month = +m[2];
    year = m[3].length === 2 ? 2000 + +m[3] : +m[3];
  } else if (raw instanceof Date && !isNaN(raw.getTime())) {
    year = raw.getFullYear();
    month = raw.getMonth() + 1;
  }

  if (year && month >= 1 && month <= 12) {
    return `${MONTH_NAMES[month - 1]} ${year}`;
  }

  return text;
};

/** Joins the non-empty parts, e.g. ["Rajasthan", "India"] → "Rajasthan, India". */
const joinParts = (parts: any[], sep: string): string =>
  parts.map((v) => String(v || "").trim()).filter(Boolean).join(sep);

/** Parse the JSON metadata column into a flat key→value map */
/**
 * The place a photo was taken, for the Location filter and its menu: the
 * city picked from the list, else the free-text "Location" it was saved with
 * (e.g. "Kanha", "Ranthambore" — most photos have this from before City existed).
 */
const placeOf = (row: any): string => {
  if (row.country_city) return String(row.country_city).trim();
  const m = parseMeta(row.metadata);
  return String(m["Location"] || m["location"] || "").trim();
};

/**
 * Everything the site's Search box looks through for one photo, as one
 * lowercase string: titles, caption, category, collection, camera, lens,
 * place and tags.
 */
const searchTextOf = (row: any): string => {
  const meta = parseMeta(row.metadata);
  return [
    row.title, row.cap, row.ref, row.alt,
    row.cat_name, row.cat_parent, row.col_name,
    row.cam_brand, row.cam_model, row.len_brand, row.len_model,
    meta["Camera"], meta["Lens"],
    placeOf(row), row.country_state || row.state, row.country_name,
    row.tags,
  ].filter(Boolean).join(" ").toLowerCase().replace(/\s+/g, " ");
};

const parseMeta = (raw: any): Record<string, string> => {
  let arr: any[] = [];
  if (!raw) return {};
  if (typeof raw === "string") {
    try { arr = JSON.parse(raw); } catch { return {}; }
  } else if (Array.isArray(raw)) {
    arr = raw;
  } else if (typeof raw === "object") {
    arr = Object.values(raw);
  }
  const map: Record<string, string> = {};
  arr.forEach(m => {
    if (m && typeof m === "object") {
      const k = String((m as any).key || (m as any).name || "").trim();
      const v = String((m as any).value || "").trim();
      if (k) { map[k] = v; map[k.toLowerCase()] = v; }
    }
  });
  return map;
};

/**
 * Map a DB row into the shape the site views & API expect.
 * All numeric l/t/w/h are returned as numbers (vw units).
 */
const formatCameraName = (brand?: string, model?: string, fallback?: string): string => {
  if (!model) return fallback || "";
  if (!brand || model.toLowerCase().startsWith(brand.toLowerCase())) return model;
  return `${brand} ${model}`;
};

const formatLensName = (brand?: string, model?: string, fallback?: string): string => {
  if (!model) return fallback || "";
  if (!brand || model.toLowerCase().startsWith(brand.toLowerCase())) return model;
  return `${brand} ${model}`;
};

const mapToSitePhoto = (
  row: DBPhotoRow,
  collectionMap: Record<string, string> = {}
) => {
  const meta = parseMeta(row.metadata);
  const getMeta = (k: string) => meta[k] || meta[k.toLowerCase()] || "";
  const src = buildPhotoUrl(row);
  const collectionName = (row as any).col_name || "";

  return {
    // flow / grid positioning (keep as strings in DB, expose as numbers)
    l: parseFloat(row.l) || 0,
    t: parseFloat(row.t) || 0,
    w: parseFloat(row.w) || 0,
    h: parseFloat(row.h) || 0,
    // identity
    slug: row.slug || "",
    src,
    // resized WebP copies (srcset, srcSmall, srcLarge) + natural size and
    // placeholder colour; all fall back to `src` / empty when missing
    ...siteImageFields(row, src),
    alt: row.alt || "",
    cap: row.cap || row.title || "",
    title: row.title || row.cap || "",
    ref: row.ref || "",
    // taxonomy
    category: (row as any).cat_name || "",
    collection: collectionName,
    country: (row as any).country_name || "",
    // Prefer the countries reference table's state (joined via country_id) — the
    // Location filter dropdown (/api/countries) is grouped from that same column,
    // but photos.state is a separate free-text field that a lot of existing rows
    // never had filled in (NULL), which silently broke the state filter for them
    // even though they correctly showed up under the country filter. Falling back
    // to the free-text field only covers legacy rows with no country_id at all.
    state: (row as any).country_state || row.state || "",
    // The picked city (countries.city), used by the Location filter.
    city: placeOf(row),
    // Text the Search box matches against (see searchTextOf).
    search: searchTextOf(row),
    // detail-panel fields
    about: row.description || "",
    altNote: row.alt_note || "",
    aboutCollection: (row as any).col_desc || collectionMap[collectionName] || "",
    camera: formatCameraName((row as any).cam_brand, (row as any).cam_model, getMeta("Camera")),
    lens: formatLensName((row as any).len_brand, (row as any).len_model, getMeta("Lens")),
    location: getMeta("Location"),
    settings: getMeta("Settings"),
    date: row.date || "",
    year: row.date ? String(row.date).slice(0, 4) : "",
    // flags
    live: Boolean(row.live),
    views: ["Flow", "Grid"],
  };
};

/**
 * Build the camera menu structure expected by footer.ejs:
 *   [{ brand, models: [{ name, count }] }]
 * count = number of live photos shot with that camera.
 */
const buildCameraMenu = (
  cameraRows: DBCameraRow[],
  photoRows: RowDataPacket[]
) => {
  // count photos per camera_id (matches the admin panel's counting logic)
  const countMap: Record<number, number> = {};
  photoRows.forEach(r => {
    if (r.camera_id != null) countMap[r.camera_id] = (countMap[r.camera_id] || 0) + 1;
  });

  // group cameras by brand
  const brandMap: Record<string, { name: string; count: number }[]> = {};
  cameraRows.forEach(row => {
    const brand = row.brand || "Other";
    const name = formatCameraName(row.brand, row.model, row.model);
    const count = countMap[row.id] || 0;
    if (!brandMap[brand]) brandMap[brand] = [];
    brandMap[brand].push({ name, count });
  });

  return Object.entries(brandMap).map(([brand, models]) => ({ brand, models }));
};

/**
 * SELECT statement joining entity tables by ID. Only published categories and
 * collections are joined, so an unpublished one never shows on the site (its
 * label, its description, or as a filter); the photo itself is still shown.
 */
const SELECT_SITE_PHOTOS = `
  SELECT
    p.*,
    cat.name AS cat_name,
    catp.name AS cat_parent,
    col.name AS col_name,
    col.description AS col_desc,
    cam.brand AS cam_brand,
    cam.model AS cam_model,
    len.brand AS len_brand,
    len.model AS len_model,
    co.country AS country_name,
    co.state AS country_state,
    co.city AS country_city
  FROM photos p
  LEFT JOIN categories cat ON p.category_id = cat.id AND cat.live = 1
    AND NOT EXISTS (SELECT 1 FROM categories hp WHERE hp.name = cat.parent AND hp.live = 0)
  LEFT JOIN categories catp ON catp.name = cat.parent AND catp.live = 1
  LEFT JOIN collections col ON p.collection_id = col.id AND col.live = 1
  LEFT JOIN cameras cam ON p.camera_id = cam.id
  LEFT JOIN lenses len ON p.lens_id = len.id
  LEFT JOIN countries co ON p.country_id = co.id
`;

// Number of photos rendered on the flow view's first load, and fetched per
// /api/photos/flow page as the visitor scrolls near the bottom of the canvas.
const FLOW_PAGE_SIZE = 30;

// Number of photos rendered on the grid view's first load, and fetched per
// /api/photos/grid page as the visitor scrolls near either end of the strip.
const GRID_PAGE_SIZE = 30;

// ── Rendered page handlers ───────────────────────────────────────────────────

// Flow and Grid are two tabs of the same gallery page (views/site/index.ejs
// renders both and toggles between them client-side, entirely in the
// browser), so a single query serves both.
const GALLERY_PAGE_SIZE = FLOW_PAGE_SIZE;

/** GET / — gallery page (Flow and Grid tabs) */
const getGallery = async (req: Request, res: Response) => {
  try {
    const [[{ total }]] = await pool.query<any[]>(
      "SELECT COUNT(*) AS total FROM photos p WHERE p.live = 1"
    );
    const [photoRows] = await pool.query<any[]>(
      `${SELECT_SITE_PHOTOS}
       WHERE p.live = 1
       ORDER BY p.id DESC
       LIMIT ?`,
      [GALLERY_PAGE_SIZE]
    );
    const [camRows] = await pool.query<DBCameraRow[]>(
      "SELECT id, brand, model FROM cameras ORDER BY id ASC"
    );

    const photos = photoRows.map(r => {
      const p = mapToSitePhoto(r, {});
      p.category = r.cat_name || p.category;
      p.collection = r.col_name || p.collection;
      p.aboutCollection = r.col_desc || p.aboutCollection;
      return p;
    });

    const cameras = buildCameraMenu(camRows, photoRows);
    const hasMore = photos.length < total;

    // Flow draws every live photo on one endless canvas (only the tiles on
    // screen are mounted), so it gets the whole set up front, trimmed to what
    // a tile and the filters need.
    const [allRows] = await pool.query<any[]>(`${SELECT_SITE_PHOTOS} WHERE p.live = 1 ORDER BY p.id DESC`);
    const flowPhotos = allRows.map(r => {
      const p = mapToSitePhoto(r, {});
      return {
        slug: p.slug, t: p.cap || p.title, alt: p.alt,
        src: p.srcSmall || p.src, srcset: p.srcset, w: p.width, h: p.height, c: p.color,
        category: p.category, collection: p.collection, camera: p.camera, lens: p.lens,
        country: p.country, state: p.state, city: p.city, year: p.year, search: p.search,
      };
    });

    // The viewer strip's thumbnail sprite (see thumbSprite.ts): the gallery
    // fetches it in the background so the strip is instant when a photo opens.
    const sprite = getThumbSprite(flowPhotos.map(p => ({ slug: p.slug, src: p.src })));

    res.render("index", {
      title: "Of Wild & Walls",
      photos,
      flowPhotos,
      thumbSpriteUrl: sprite ? `/thumbs/${sprite.version}.webp` : "",
      cameras,
      hasMore,
      nextOffset: photos.length,
      pageSize: GALLERY_PAGE_SIZE,
    });
  } catch (err) {
    console.error("Error rendering gallery page:", err);
    res.status(500).send("Error loading page");
  }
};

/** GET /photo/:slug — detail view */
const getPhotoDetail = async (req: Request, res: Response) => {
  try {
    const [rows] = await pool.query<any[]>(
      `${SELECT_SITE_PHOTOS} WHERE p.slug = ? AND p.live = 1`,
      [req.params.slug]
    );
    if (rows.length === 0) return res.status(404).send("Photo not found");

    // Filters carried over from the flow/grid view (category, collection, camera, lens —
    // matched against the same display names used by the client-side filter menus), so the
    // detail page's photo rail only contains the photos the visitor was browsing.
    const filterCategory = String(req.query.category || "").trim().toLowerCase();
    const filterCollection = String(req.query.collection || "").trim().toLowerCase();
    const filterCamera = String(req.query.camera || "").trim().toLowerCase();
    const filterLens = String(req.query.lens || "").trim().toLowerCase();
    const filterCountry = String(req.query.country || "").trim().toLowerCase();
    const filterYear = String(req.query.year || "").trim().toLowerCase();
    const filterSearch = String(req.query.search || "").trim().toLowerCase();
    const searchWords = filterSearch.split(/\s+/).filter(Boolean);
    const hasFilters = !!(filterCategory || filterCollection || filterCamera || filterLens || filterCountry || filterYear || filterSearch);

    const [allPhotoRowsRaw] = await pool.query<any[]>(
      `${SELECT_SITE_PHOTOS} WHERE p.live = 1 ORDER BY p.id DESC`
    );
    const [camRows] = await pool.query<DBCameraRow[]>(
      "SELECT id, brand, model FROM cameras ORDER BY id ASC"
    );

    const rowMatchesFilters = (r: any): boolean => {
      if (filterCategory && (r.cat_name || "").trim().toLowerCase() !== filterCategory) return false;
      if (filterCollection && (r.col_name || "").trim().toLowerCase() !== filterCollection) return false;
      if (filterCamera && formatCameraName(r.cam_brand, r.cam_model, "").trim().toLowerCase() !== filterCamera) return false;
      if (filterLens && formatLensName(r.len_brand, r.len_model, "").trim().toLowerCase() !== filterLens) return false;
      if (filterCountry) {
        if (filterCountry.startsWith("country::")) {
          if ((r.country_name || "").trim().toLowerCase() !== filterCountry.replace("country::", "")) return false;
        } else if (filterCountry.startsWith("state::")) {
          if ((r.country_state || "").trim().toLowerCase() !== filterCountry.replace("state::", "")) return false;
        } else if (filterCountry.startsWith("city::")) {
          // "city::<city>|<state>" — a city name can repeat across states.
          const [city, state] = filterCountry.replace("city::", "").split("|");
          if (placeOf(r).toLowerCase() !== city) return false;
          if ((r.country_state || "").trim().toLowerCase() !== (state || "")) return false;
        } else {
          const target = filterCountry;
          if ((r.country_name || "").trim().toLowerCase() !== target && (r.country_state || "").trim().toLowerCase() !== target) return false;
        }
      }
      if (filterYear && String(r.date || "").slice(0, 4) !== filterYear) return false;
      if (searchWords.length) {
        const text = searchTextOf(r);
        if (!searchWords.every(w => text.includes(w))) return false;
      }
      return true;
    };

    let allPhotoRows = hasFilters ? allPhotoRowsRaw.filter(rowMatchesFilters) : allPhotoRowsRaw;
    // Always keep the currently open photo in the rail, even if it no longer matches
    // (e.g. a stale/shared filtered link) so the page never renders with an empty rail.
    if (!allPhotoRows.some(r => r.slug === rows[0].slug)) {
      allPhotoRows = [rows[0], ...allPhotoRows];
    }

    const filterQuery = [
      filterCategory ? `category=${encodeURIComponent(req.query.category as string)}` : "",
      filterCollection ? `collection=${encodeURIComponent(req.query.collection as string)}` : "",
      filterCamera ? `camera=${encodeURIComponent(req.query.camera as string)}` : "",
      filterLens ? `lens=${encodeURIComponent(req.query.lens as string)}` : "",
      filterCountry ? `country=${encodeURIComponent(req.query.country as string)}` : "",
      filterYear ? `year=${encodeURIComponent(req.query.year as string)}` : "",
      filterSearch ? `search=${encodeURIComponent(req.query.search as string)}` : "",
    ].filter(Boolean).join("&");

    const buildDetailsFromJoined = (r: any) => {
      const m = parseMeta(r.metadata);
      const gM = (k: string) => m[k] || m[k.toLowerCase()] || "";
      const catName = r.cat_name || "";
      const catParent = r.cat_parent || "";
      const colName = r.col_name || "";
      const camName = formatCameraName(r.cam_brand, r.cam_model, gM("Camera"));
      const lenName = formatLensName(r.len_brand, r.len_model, gM("Lens"));

      return {
        kicker: catName,
        title: r.title || r.cap || "",
        ref: r.ref || "",
        about: r.description || "",
        altNote: r.alt_note || "",
        collection: r.col_desc || colName || "",
        collectionHref: "#",
        camera: camName,
        lens: lenName,
        date: r.date || "",
        dateLabel: formatMonthYear(r.date),
        // Display text for the detail panel, built here so the template
        // stays short (a code formatter once split a long one and broke it).
        // The picked city; photos saved before City existed fall back to the
        // old free-text Location.
        // Park (when set), then city, state, country.
        locationLabel: joinParts([(r.park || "").trim(), r.country_city || gM("Location"), r.country_state || r.state, r.country_name], ", "),
        categoryLabel: joinParts([(catParent && catParent.trim().toLowerCase() !== "none") ? catParent : "", catName], " & "),
        location: gM("Location"),
        state: r.country_state || r.state || "",
        country: r.country_name || "",
        // Kept separate; the detail view joins them as "Parent & Category".
        category: catName,
        parentCategory: (catParent && catParent.trim().toLowerCase() !== "none") ? catParent : "",
        settings: gM("Settings"),
        // "tiger, corbett" as stored; the viewer shows each as a chip.
        tags: r.tags || "",
      };
    };

    const mapJoinedToSitePhoto = (r: any) => {
      const p = mapToSitePhoto(r, {});
      p.category = (r.cat_parent && r.cat_parent.trim().toLowerCase() !== "none") ? `${r.cat_parent} / ${r.cat_name}` : (r.cat_name || p.category);
      p.collection = r.col_name || p.collection;
      p.aboutCollection = r.col_desc || p.aboutCollection;
      return p;
    };

    // Every published collection each photo is in (a photo can be in several;
    // photos.collection_id only holds the first). Shown as chips on the photo page.
    const collectionsByPhoto: Record<number, string[]> = {};
    const railIds = [...new Set([rows[0], ...allPhotoRows].map((r: any) => r.id))];
    if (railIds.length) {
      const [pcRows] = await pool.query<RowDataPacket[]>(
        `SELECT pc.photo_id, col.name
           FROM photo_collections pc
           JOIN collections col ON col.id = pc.collection_id AND col.live = 1
          WHERE pc.photo_id IN (?)
          ORDER BY col.name ASC`,
        [railIds]
      );
      pcRows.forEach(r => { (collectionsByPhoto[r.photo_id] ||= []).push(r.name); });
    }
    const collectionsOf = (r: any): string[] =>
      collectionsByPhoto[r.id] || (r.col_name ? [r.col_name] : []);

    const photo = mapJoinedToSitePhoto(rows[0]);
    const photos = allPhotoRows.map(r => ({
      ...mapJoinedToSitePhoto(r),
      details: { ...buildDetailsFromJoined(r), collections: collectionsOf(r) }
    }));
    const cameras = buildCameraMenu(camRows, allPhotoRows);
    const details = { ...buildDetailsFromJoined(rows[0]), collections: collectionsOf(rows[0]) };

    // One sprite holding every live photo's thumb (same set as the gallery's,
    // so both pages share one cached file); null until it has been built.
    const spriteItems: SpriteInput[] = allPhotoRowsRaw.map((r: any) => {
      const p = mapToSitePhoto(r, {});
      return { slug: p.slug, src: p.srcSmall || p.src };
    });
    const sprite = getThumbSprite(spriteItems);
    const thumbSprite = sprite
      ? { url: `/thumbs/${sprite.version}.webp`, w: sprite.width, h: sprite.height, rects: sprite.rects }
      : null;

    res.render("detail", {
      title: photo.cap,
      photo,
      photos,
      cameras,
      details,
      filterQuery,
      thumbSprite,
    });
  } catch (err) {
    console.error("Error rendering detail page:", err);
    res.status(500).send("Error loading page");
  }
};

// ── JSON API endpoints ────────────────────────────────────────────────────────

/** GET /api/photos/flow — live photos tagged for the Flow view (paginated: ?offset=&limit=) */
const getFlowAPI = async (req: Request, res: Response) => {
  try {
    const MAX_LIMIT = 100;
    let limit = parseInt(String(req.query.limit || ""), 10);
    if (!Number.isFinite(limit) || limit <= 0) limit = FLOW_PAGE_SIZE;
    limit = Math.min(limit, MAX_LIMIT);

    let offset = parseInt(String(req.query.offset || ""), 10);
    if (!Number.isFinite(offset) || offset < 0) offset = 0;

    const [[{ total }]] = await pool.query<any[]>(
      "SELECT COUNT(*) AS total FROM photos p WHERE p.live = 1"
    );
    const [photoRows] = await pool.query<DBPhotoRow[]>(
      `${SELECT_SITE_PHOTOS} WHERE p.live = 1 ORDER BY p.id DESC LIMIT ? OFFSET ?`,
      [limit, offset]
    );
    const [collRows] = await pool.query<DBCollectionRow[]>(
      "SELECT name, description FROM collections WHERE live = 1 ORDER BY id ASC"
    );

    const collectionMap: Record<string, string> = {};
    collRows.forEach(c => { collectionMap[c.name] = c.description || ""; });

    const photos = photoRows.map(r => mapToSitePhoto(r, collectionMap));
    const nextOffset = offset + photos.length;
    const hasMore = nextOffset < total;

    res.json({ success: true, count: photos.length, total, offset, nextOffset, hasMore, photos });
  } catch (err) {
    console.error("API error /api/photos/flow:", err);
    res.status(500).json({ success: false, error: "Failed to fetch flow photos" });
  }
};

/** GET /api/photos/grid — live photos tagged for the Grid view (paginated: ?offset=&limit=) */
const getGridAPI = async (req: Request, res: Response) => {
  try {
    const MAX_LIMIT = 100;
    let limit = parseInt(String(req.query.limit || ""), 10);
    if (!Number.isFinite(limit) || limit <= 0) limit = GRID_PAGE_SIZE;
    limit = Math.min(limit, MAX_LIMIT);

    let offset = parseInt(String(req.query.offset || ""), 10);
    if (!Number.isFinite(offset) || offset < 0) offset = 0;

    const [[{ total }]] = await pool.query<any[]>(
      "SELECT COUNT(*) AS total FROM photos p WHERE p.live = 1"
    );
    const [photoRows] = await pool.query<DBPhotoRow[]>(
      `${SELECT_SITE_PHOTOS} WHERE p.live = 1 ORDER BY p.id DESC LIMIT ? OFFSET ?`,
      [limit, offset]
    );
    const [collRows] = await pool.query<DBCollectionRow[]>(
      "SELECT name, description FROM collections WHERE live = 1 ORDER BY id ASC"
    );

    const collectionMap: Record<string, string> = {};
    collRows.forEach(c => { collectionMap[c.name] = c.description || ""; });

    const photos = photoRows.map(r => mapToSitePhoto(r, collectionMap));
    const nextOffset = offset + photos.length;
    const hasMore = nextOffset < total;

    res.json({ success: true, count: photos.length, total, offset, nextOffset, hasMore, photos });
  } catch (err) {
    console.error("API error /api/photos/grid:", err);
    res.status(500).json({ success: false, error: "Failed to fetch grid photos" });
  }
};

/** GET /api/photos — all live photos (both views) */
const getPhotosAPI = async (req: Request, res: Response) => {
  try {
    const category_id = String(req.query.category_id || "").trim();
    const collection_id = String(req.query.collection_id || "").trim();
    const q = String(req.query.q || req.query.search || "").trim().toLowerCase();

    let sql = `${SELECT_SITE_PHOTOS} WHERE p.live = 1`;
    const params: any[] = [];

    if (category_id) {
      sql += " AND p.category_id = ?";
      params.push(category_id);
    }
    if (collection_id) {
      sql += " AND p.collection_id = ?";
      params.push(collection_id);
    }
    sql += " ORDER BY p.id DESC";

    const [photoRows] = await pool.query<DBPhotoRow[]>(sql, params);
    const [collRows] = await pool.query<DBCollectionRow[]>(
      "SELECT name, description FROM collections WHERE live = 1 ORDER BY id ASC"
    );

    const collectionMap: Record<string, string> = {};
    collRows.forEach(c => { collectionMap[c.name] = c.description || ""; });

    let photos = photoRows.map(r => mapToSitePhoto(r, collectionMap));

    // client-side text search after mapping
    if (q) {
      photos = photos.filter(p =>
        p.cap.toLowerCase().includes(q) ||
        p.title.toLowerCase().includes(q) ||
        p.slug.toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q) ||
        p.collection.toLowerCase().includes(q) ||
        p.camera.toLowerCase().includes(q) ||
        p.lens.toLowerCase().includes(q) ||
        p.location.toLowerCase().includes(q) ||
        p.date.toLowerCase().includes(q)
      );
    }

    res.json({ success: true, count: photos.length, photos });
  } catch (err) {
    console.error("API error /api/photos:", err);
    res.status(500).json({ success: false, error: "Failed to fetch photos" });
  }
};

/** GET /api/photos/:slug — single photo detail */
const getPhotoBySlugAPI = async (req: Request, res: Response) => {
  try {
    const [rows] = await pool.query<DBPhotoRow[]>(
      `${SELECT_SITE_PHOTOS} WHERE p.slug = ? AND p.live = 1`,
      [req.params.slug]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, error: "Photo not found" });
    }
    const [collRows] = await pool.query<DBCollectionRow[]>(
      "SELECT name, description FROM collections WHERE live = 1 ORDER BY id ASC"
    );
    const collectionMap: Record<string, string> = {};
    collRows.forEach(c => { collectionMap[c.name] = c.description || ""; });

    const photo = mapToSitePhoto(rows[0], collectionMap);

    // extended detail fields
    const d = rows[0];
    const meta = parseMeta(d.metadata);
    const getMeta = (k: string) => meta[k] || meta[k.toLowerCase()] || "";

    const details = {
      kicker: (d as any).cat_name || "",
      title: d.cap || d.title || "",
      ref: d.ref || "",
      about: d.description || "",
      altNote: d.alt_note || "",
      collection: (d as any).col_desc || collectionMap[(d as any).col_name || ""] || (d as any).col_name || "",
      collectionHref: "#",
      camera: (d as any).cam_model || getMeta("Camera"),
      lens: (d as any).len_model || getMeta("Lens"),
      date: d.date || "",
      dateLabel: formatMonthYear(d.date),
      locationLabel: joinParts([((d as any).park || "").trim(), (d as any).country_city || getMeta("Location"), (d as any).country_state || d.state, (d as any).country_name], ", "),
      categoryLabel: joinParts([((d as any).cat_parent && String((d as any).cat_parent).trim().toLowerCase() !== "none") ? (d as any).cat_parent : "", (d as any).cat_name], " & "),
      location: getMeta("Location"),
      state: (d as any).country_state || d.state || "",
      country: (d as any).country_name || "",
      category: (d as any).cat_name || "",
      parentCategory: ((d as any).cat_parent && String((d as any).cat_parent).trim().toLowerCase() !== "none") ? (d as any).cat_parent : "",
      settings: getMeta("Settings"),
    };

    res.json({ success: true, photo: { ...photo, details } });
  } catch (err) {
    console.error("API error /api/photos/:slug:", err);
    res.status(500).json({ success: false, error: "Failed to fetch photo" });
  }
};

/** GET /api/cameras — camera menu data for the site footer */
const getCamerasAPI = async (req: Request, res: Response) => {
  try {
    const [camRows] = await pool.query<DBCameraRow[]>(
      "SELECT id, brand, model FROM cameras ORDER BY id ASC"
    );
    const [photoRows] = await pool.query<RowDataPacket[]>(
      `${SELECT_SITE_PHOTOS} WHERE p.live = 1`
    );
    const cameras = buildCameraMenu(camRows, photoRows);
    res.json({ success: true, count: cameras.length, cameras });
  } catch (err) {
    console.error("API error /api/cameras:", err);
    res.status(500).json({ success: false, error: "Failed to fetch cameras" });
  }
};

/** GET /api/lenses — distinct lenses used in live photos, with count */
const getLensesAPI = async (req: Request, res: Response) => {
  try {
    const [lensRows] = await pool.query<RowDataPacket[]>(
      "SELECT id, brand, model FROM lenses ORDER BY id ASC"
    );
    const [photoRows] = await pool.query<RowDataPacket[]>(
      `${SELECT_SITE_PHOTOS} WHERE p.live = 1`
    );

    // count photos per lens_id (matches the admin panel's counting logic)
    const countMap: Record<number, number> = {};
    photoRows.forEach(r => {
      if (r.lens_id != null) countMap[r.lens_id] = (countMap[r.lens_id] || 0) + 1;
    });

    const brandMap: Record<string, { name: string; count: number }[]> = {};
    lensRows.forEach((row: any) => {
      const brand = (row.brand || "Other").trim();
      const fullName = formatLensName(row.brand, row.model, row.model);
      const count = countMap[row.id] || 0;
      if (!brandMap[brand]) brandMap[brand] = [];
      brandMap[brand].push({ name: fullName, count });
    });

    const lenses = Object.entries(brandMap).map(([brand, models]) => ({ brand, models }));
    res.json({ success: true, count: lenses.length, lenses });
  } catch (err) {
    console.error("API error /api/lenses:", err);
    res.status(500).json({ success: false, error: "Failed to fetch lenses" });
  }
};


/** GET /api/categories — published categories with live photo count */
const getCategoriesAPI = async (req: Request, res: Response) => {
  try {
    const [catRows] = await pool.query<RowDataPacket[]>(
      // A sub-category of an unpublished parent is hidden too — otherwise the
      // menu would list it under the hidden parent's name.
      `SELECT c.id, c.name AS title, c.parent, c.description FROM categories c
       WHERE c.live = 1
         AND NOT EXISTS (SELECT 1 FROM categories hp WHERE hp.name = c.parent AND hp.live = 0)
       ORDER BY c.name ASC`
    );
    const [photoRows] = await pool.query<RowDataPacket[]>(
      `${SELECT_SITE_PHOTOS} WHERE p.live = 1`
    );
    const countMap: Record<string, number> = {};
    photoRows.forEach(r => {
      const k = (r.cat_name || "").trim().toLowerCase();
      if (k) countMap[k] = (countMap[k] || 0) + 1;
    });

    const categories = catRows.map(c => ({
      id: c.id,
      title: c.title || "",
      parent: c.parent || "",
      description: c.description || "",
      count: countMap[(c.title || "").toLowerCase()] || 0,
    }));

    res.json({ success: true, count: categories.length, categories });
  } catch (err) {
    console.error("API error /api/categories:", err);
    res.status(500).json({ success: false, error: "Failed to fetch categories" });
  }
};

/**
 * GET /api/countries — country/state groups actually used by live photos, each state with
 * its photo count. Unlike categories/cameras/lenses (small curated master lists), the
 * countries reference table holds ~2,800 world country/state rows, so the footer menu is
 * built from what photos actually use rather than the full reference list.
 */
const getCountriesAPI = async (req: Request, res: Response) => {
  try {
    // Places photos were taken, for the Location menu: each city ("Kanha,
    // Madhya Pradesh"), plus a whole-state entry for states that have photos
    // with no city picked. Grouped by country; counts are live photos.
    const [photoRows] = await pool.query<RowDataPacket[]>(
      `${SELECT_SITE_PHOTOS} WHERE p.live = 1 AND p.country_id IS NOT NULL`
    );
    // One row per (country, state, place) with its photo count.
    const tally: Record<string, { country: string; state: string; city: string; cnt: number }> = {};
    photoRows.forEach(r => {
      const country = r.country_name || "";
      if (!country) return;
      const state = r.country_state || r.state || "";
      const city = placeOf(r);
      const k = [country, state, city.toLowerCase()].join("\u0000");
      (tally[k] ||= { country, state, city, cnt: 0 }).cnt++;
    });
    const rows = Object.values(tally);

    type Place = { value: string; label: string; count: number };
    const byCountry: Record<string, { total: number; cities: Place[]; states: Record<string, { all: number; noCity: number }> }> = {};
    rows.forEach(r => {
      const country = r.country || "Other";
      const state = r.state || "";
      const cnt = r.cnt;
      const g = (byCountry[country] ||= { total: 0, cities: [], states: {} });
      g.total += cnt;
      const st = (g.states[state] ||= { all: 0, noCity: 0 });
      st.all += cnt;
      if (r.city) {
        g.cities.push({ value: `city::${r.city}|${state}`, label: state ? `${r.city}, ${state}` : r.city, count: cnt });
      } else {
        st.noCity += cnt;
      }
    });

    const countries = Object.entries(byCountry)
      .sort((a, b) => b[1].total - a[1].total)
      .map(([country, g]) => {
        const statePlaces: Place[] = Object.entries(g.states)
          .filter(([state, st]) => state && st.noCity > 0)
          .map(([state, st]) => ({ value: `state::${state}`, label: state, count: st.all }));
        const places = g.cities.concat(statePlaces).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
        return { country, total: g.total, places };
      });

    res.json({ success: true, count: countries.length, countries });
  } catch (err) {
    console.error("API error /api/countries:", err);
    res.status(500).json({ success: false, error: "Failed to fetch countries" });
  }
};

/** GET /api/years — distinct years (from photos.date) used by live photos, with count */
const getYearsAPI = async (req: Request, res: Response) => {
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT LEFT(date, 4) AS year, COUNT(*) AS cnt
       FROM photos
       WHERE live = 1 AND date IS NOT NULL AND date != ''
       GROUP BY LEFT(date, 4)
       ORDER BY year DESC`
    );

    const years = rows
      .filter(r => /^\d{4}$/.test(r.year || ""))
      .map(r => ({ title: r.year, count: Number(r.cnt) || 0 }));

    res.json({ success: true, count: years.length, years });
  } catch (err) {
    console.error("API error /api/years:", err);
    res.status(500).json({ success: false, error: "Failed to fetch years" });
  }
};

/** GET /api/collections — published collections with live photo count */
const getCollectionsAPI = async (req: Request, res: Response) => {
  try {
    const [collRows] = await pool.query<RowDataPacket[]>(
      "SELECT id, name AS title, description FROM collections WHERE live = 1 ORDER BY name ASC"
    );
    const [photoRows] = await pool.query<RowDataPacket[]>(
      `${SELECT_SITE_PHOTOS} WHERE p.live = 1`
    );
    const countMap: Record<string, number> = {};
    photoRows.forEach(r => {
      const k = (r.col_name || "").trim().toLowerCase();
      if (k) countMap[k] = (countMap[k] || 0) + 1;
    });

    const collections = collRows.map(c => ({
      id: c.id,
      title: c.title || "",
      description: c.description || "",
      count: countMap[(c.title || "").toLowerCase()] || 0,
    }));

    res.json({ success: true, count: collections.length, collections });
  } catch (err) {
    console.error("API error /api/collections:", err);
    res.status(500).json({ success: false, error: "Failed to fetch collections" });
  }
};

/** Builds the thumbnail sprite ahead of the first visitor (called at startup). */
export const warmThumbSprite = async () => {
  try {
    const [rows] = await pool.query<any[]>(`${SELECT_SITE_PHOTOS} WHERE p.live = 1 ORDER BY p.id DESC`);
    getThumbSprite(rows.map((r: any) => {
      const p = mapToSitePhoto(r, {});
      return { slug: p.slug, src: p.srcSmall || p.src };
    }));
  } catch (err) {
    console.error("Could not start the thumb sprite:", err);
  }
};

/** GET /thumbs/:version.webp — the viewer strip's thumbnail sprite (see thumbSprite.ts) */
const getThumbSpriteImage = (req: Request, res: Response) => {
  const buf = getThumbSpriteBuffer(String(req.params.version || ""));
  if (!buf) return res.status(404).send("Not found");
  // The URL changes whenever the sprite does, so it can be cached for good.
  res.set("Cache-Control", "public, max-age=31536000, immutable");
  res.type("image/webp").send(buf);
};

export default {
  // rendered pages
  getGallery,
  getPhotoDetail,
  getThumbSpriteImage,
  // JSON APIs
  getFlowAPI,
  getGridAPI,
  getPhotosAPI,
  getPhotoBySlugAPI,
  getCamerasAPI,
  getLensesAPI,
  getCategoriesAPI,
  getCollectionsAPI,
  getCountriesAPI,
  getYearsAPI,
};
