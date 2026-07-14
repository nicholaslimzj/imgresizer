import sharp from "sharp";
import { timingSafeEqual } from "node:crypto";
import { sign as signParams, SIGNED_PARAMS } from "../lib/sign.js";

// ---- Config / limits -------------------------------------------------------

// Public base URL of the R2 bucket, e.g. "https://pub-xxxx.r2.dev"
// or a custom domain like "https://images.example.com".
// The `key` query param is appended to this.
const R2_PUBLIC_BASE = process.env.R2_PUBLIC_BASE;

// Secret for HMAC-signed URLs. When set, every request must carry a valid
// `sig` param or it is rejected with 401 BEFORE any R2 fetch or sharp work,
// so forged/abusive URLs cost effectively nothing. When unset, signing is
// disabled (open endpoint) — a deploy-time choice, logged on cold start.
const SIGN_SECRET = process.env.IMAGE_SIGN_SECRET;

// SIGNED_PARAMS (which params the signature covers, and their canonical order)
// is imported from lib/sign.js so the signer and this verifier can never drift.

// Clamp output dimensions so a stranger can't ask for a 40000px render.
const MAX_DIMENSION = 4000;
const MIN_DIMENSION = 1;

// Allowed output formats and their sharp encoders.
// NOTE: AVIF is intentionally NOT supported. sharp's AVIF encoder on a large
// (5000px) source blows past the function's 30s maxDuration, so a browser
// sending `Accept: image/avif` would time out. WebP gives most of the size
// win at ~1/15th the encode time, so we top out at WebP.
const FORMATS = {
  jpeg: (img, q) => img.jpeg({ quality: q, mozjpeg: true }),
  jpg: (img, q) => img.jpeg({ quality: q, mozjpeg: true }),
  webp: (img, q) => img.webp({ quality: q }),
  png: (img) => img.png(), // png quality is lossless; q ignored
};

const CONTENT_TYPE = {
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  webp: "image/webp",
  png: "image/png",
};

// sharp `fit` modes we expose.
const FITS = new Set(["cover", "contain", "inside", "outside", "fill"]);

// ---- Helpers ---------------------------------------------------------------

function clampInt(value, min, max) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(min, Math.min(max, n));
}

function badRequest(res, message) {
  res.status(400).json({ error: message });
}

// Timing-safe check that `query.sig` matches the HMAC of the signed params.
// The canonical string + HMAC come from the shared signer in lib/sign.js.
function signatureValid(query) {
  const provided = query.sig;
  if (typeof provided !== "string" || provided.length === 0) return false;
  const expected = signParams(query, SIGN_SECRET);
  // Both must be equal-length buffers for timingSafeEqual; a length mismatch
  // means invalid, and we still avoid an early-return timing signal by
  // comparing only when lengths match.
  const a = Buffer.from(provided, "hex");
  const b = Buffer.from(expected, "hex");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// ---- Handler ---------------------------------------------------------------

export default async function handler(req, res) {
  if (!R2_PUBLIC_BASE) {
    return res
      .status(500)
      .json({ error: "R2_PUBLIC_BASE env var is not set" });
  }

  const { query } = req;

  const key = query.key;
  if (!key || typeof key !== "string") {
    return badRequest(res, "Missing required `key` query param");
  }
  // Refuse traversal / absolute URLs; `key` is a path within the bucket.
  if (key.includes("..") || key.includes("://")) {
    return badRequest(res, "Invalid `key`");
  }

  // ---- Signature check (before any R2 fetch or sharp work) ----
  // When a secret is configured, only URLs signed by our app are honored.
  // Rejecting here means a forged URL costs ~nothing (no R2 pull, no encode).
  if (SIGN_SECRET) {
    if (!signatureValid(query)) {
      return res.status(401).json({ error: "Invalid or missing signature" });
    }
  }

  const width = clampInt(query.w, MIN_DIMENSION, MAX_DIMENSION);
  const height = clampInt(query.h, MIN_DIMENSION, MAX_DIMENSION);

  if (query.w !== undefined && width === undefined) {
    return badRequest(res, "`w` must be an integer");
  }
  if (query.h !== undefined && height === undefined) {
    return badRequest(res, "`h` must be an integer");
  }

  const fit = query.fit ?? "cover";
  if (!FITS.has(fit)) {
    return badRequest(
      res,
      `\`fit\` must be one of: ${[...FITS].join(", ")}`
    );
  }

  const quality = clampInt(query.q, 1, 100) ?? 80;

  // Output format: explicit `format`, else negotiate from Accept, else jpeg.
  let format = query.format;
  if (format) {
    if (!FORMATS[format]) {
      return badRequest(
        res,
        `\`format\` must be one of: ${Object.keys(FORMATS).join(", ")}`
      );
    }
  } else {
    const accept = req.headers.accept ?? "";
    // AVIF deliberately excluded — too slow to encode (see FORMATS note above).
    if (accept.includes("image/webp")) format = "webp";
    else format = "jpeg";
  }

  // ---- Fetch source from R2 ----
  const sourceUrl = `${R2_PUBLIC_BASE.replace(/\/$/, "")}/${key.replace(
    /^\//,
    ""
  )}`;

  let upstream;
  try {
    upstream = await fetch(sourceUrl);
  } catch (err) {
    return res
      .status(502)
      .json({ error: `Failed to fetch source: ${err.message}` });
  }

  if (!upstream.ok) {
    return res
      .status(upstream.status === 404 ? 404 : 502)
      .json({ error: `Source responded ${upstream.status}` });
  }

  const input = Buffer.from(await upstream.arrayBuffer());

  // ---- Transform ----
  try {
    let pipeline = sharp(input, { failOn: "error" });

    if (width || height) {
      pipeline = pipeline.resize({
        width,
        height,
        fit,
        withoutEnlargement: true, // never upscale past the source
      });
    }

    pipeline = FORMATS[format](pipeline, quality);

    const output = await pipeline.toBuffer();

    res.setHeader("Content-Type", CONTENT_TYPE[format]);
    // Cache hard: transforms are deterministic per URL. Repeats serve from cache.
    // `Cache-Control` is honored by the browser (and Vercel's own CDN via
    // s-maxage). `CDN-Cache-Control` targets an intermediary CDN (Cloudflare)
    // specifically — Cloudflare reads it for the edge TTL. NOTE: Cloudflare
    // still needs a "Cache Everything" Cache Rule on the /api/image* path
    // before it will cache this dynamic-looking route at all; the header only
    // sets the TTL once caching is permitted.
    res.setHeader(
      "Cache-Control",
      "public, max-age=31536000, s-maxage=31536000, immutable"
    );
    res.setHeader(
      "CDN-Cache-Control",
      "public, max-age=31536000, immutable"
    );
    // Let caches key on Accept when format was negotiated.
    if (!query.format) res.setHeader("Vary", "Accept");
    res.setHeader("Content-Length", output.length);

    return res.status(200).send(output);
  } catch (err) {
    return res
      .status(422)
      .json({ error: `Image processing failed: ${err.message}` });
  }
}
