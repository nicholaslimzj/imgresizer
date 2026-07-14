# image-resizer

On-the-fly image resizer for Vercel, backed by [`sharp`](https://sharp.pixelplumbing.com/).
Reads source images from a **public Cloudflare R2 bucket** and returns resized /
reformatted variants, cached hard on the Vercel CDN.

Source images are assumed to be already-normalized JPEGs (e.g. ~5000px wide),
so no HEIC/exotic-format decoding is needed on the server — the browser handles
that before upload. (sharp's default binary cannot decode HEIC anyway, due to
libheif/HEVC licensing.)

## Deploy to your own Vercel + R2 (from scratch)

Everything you need to stand this up on **your own** Vercel account and **your
own** R2 bucket. No shared credentials — you provide your own.

**1. Get the code and detach any existing Vercel link.**

```bash
git clone <this-repo> image-resizer && cd image-resizer
rm -rf .vercel          # IMPORTANT: removes any link to someone else's Vercel
                        # project, so `vercel` links to YOURS. (A clean clone
                        # won't have .vercel, but remove it if present.)
npm install
```

**2. Make your R2 bucket publicly readable and get its URL.**

- Cloudflare dashboard → **R2** → your bucket → **Settings**.
- Enable **Public Development URL** (gives `https://pub-<hash>.r2.dev`), or
  attach a **Custom Domain**.
- That public URL is your `R2_PUBLIC_BASE`. It is **not** the S3 API endpoint
  (`…r2.cloudflarestorage.com`) — that one is for authenticated access, which
  this resizer does not use.
- Upload a test image, confirm you can open
  `https://pub-<hash>.r2.dev/<your-file>.jpg` in a browser.

**3. Configure env vars.**

```bash
cp .env.example .env          # then edit .env with your R2_PUBLIC_BASE
```

**4. Set the function region near your bucket.** See the `//regions` note in
[`vercel.json`](./vercel.json) — a far region adds latency on every cache miss.

**5. Run locally, then deploy.**

```bash
npm run dev                   # vercel dev — links to YOUR Vercel on first run
# hit http://localhost:3000/api/image?key=<your-file>.jpg&w=400

vercel env add R2_PUBLIC_BASE # add the same value to your Vercel project
npm run deploy                # vercel deploy --prod
```

**6. (Recommended) Turn on signed URLs and a CDN** — see
[Signed URLs](#signed-urls-abuse-protection) and
[CDN caching](#cdn-caching-cloudflare-in-front) below. Both are optional but
matter for a public, cost-sensitive deployment.

> **Requires a recent Vercel CLI.** If `vercel deploy` errors about the CLI
> version, run `npm i -g vercel@latest` (or use `npx vercel@latest`).

## Endpoint

```
GET /api/image?key=<path-in-bucket>&w=&h=&fit=&format=&q=
```

| Param    | Meaning                                                                 | Default |
|----------|-------------------------------------------------------------------------|---------|
| `key`    | **Required.** Object path within the R2 bucket, e.g. `photos/cat.jpg`.  | —       |
| `w`      | Target width in px (1–4000).                                            | —       |
| `h`      | Target height in px (1–4000).                                           | —       |
| `fit`    | `cover`, `contain`, `inside`, `outside`, `fill`.                        | `cover` |
| `format` | `jpeg`, `webp`, `png`.                                                  | auto\*  |
| `q`      | Quality 1–100 (ignored for png).                                        | `80`    |
| `sig`    | HMAC signature — required only when signing is enabled (see below).     | —       |

\* When `format` is omitted, the output is negotiated from the request's
`Accept` header (WebP → JPEG) and the response sends `Vary: Accept`.

**AVIF is not supported.** sharp's AVIF encoder on a 5000px source exceeds the
function's 30s limit and times out, so AVIF is excluded from both the allow-list
and Accept-negotiation. WebP gives most of the size benefit at a fraction of the
encode time.

Images are **never upscaled** past the source (`withoutEnlargement`).

### Examples

```
/api/image?key=photos/cat.jpg&w=800
/api/image?key=photos/cat.jpg&w=800&h=600&fit=cover
/api/image?key=photos/cat.jpg&w=1200&format=webp&q=82
```

## Configuration

One environment variable:

| Var              | Example                          | Meaning                                  |
|------------------|----------------------------------|------------------------------------------|
| `R2_PUBLIC_BASE` | `https://pub-xxxx.r2.dev`        | Public base URL of the R2 bucket. The    |
|                  | or `https://images.example.com`  | `key` is appended to this.               |

Set it locally in `.env` and on Vercel:

```bash
vercel env add R2_PUBLIC_BASE
```

The R2 bucket must be **publicly readable** (r2.dev subdomain enabled, or a
custom domain in front of it), since this function fetches source images over
plain HTTP with no credentials.

## Local development

```bash
npm install
cp .env.example .env  # then set R2_PUBLIC_BASE
npm run dev           # vercel dev, serves http://localhost:3000
```

Then hit `http://localhost:3000/api/image?key=<your-file>.jpg&w=400`.

## Deploy

See [Deploy to your own Vercel + R2](#deploy-to-your-own-vercel--r2-from-scratch)
above for the full first-time setup. Once linked and env vars are set:

```bash
npm run deploy       # vercel deploy --prod
```

## Caching & cost notes

- Responses set `Cache-Control: public, max-age=31536000, immutable`, so each
  distinct transform URL is computed **once** and served from the CDN
  thereafter. Vary the URL (bump a `?v=` param) if you replace a source image
  under the same key.
- `sharp` runs with 1 GB of function memory (see `vercel.json`) — this both
  fits a 5K JPEG comfortably and buys more CPU, so cold-miss transforms are
  faster.

## Signed URLs (abuse protection)

Because every unique query is a fresh cache **miss** (R2 pull + sharp + billed
transfer), an attacker iterating `w=1..4000` can run up your bill without ever
hitting the cache. To stop that, the endpoint supports **HMAC-signed URLs**.

**Enable it** by setting a secret:

```bash
vercel env add IMAGE_SIGN_SECRET      # any long random string
```

When `IMAGE_SIGN_SECRET` is set, every request must carry a valid `sig` or it
is rejected with **401 before any R2 fetch or sharp work** — so forged URLs cost
effectively nothing. When the secret is **unset**, signing is disabled and the
endpoint is open (useful for testing).

The signature covers `key, w, h, fit, format, q` (not `sig`, not headers).
Tampering with any signed param invalidates it.

**Mint a signed URL** — same secret as the deploy:

```bash
IMAGE_SIGN_SECRET=... node scripts/sign-url.js \
  --base https://images.example.com \
  --key photos/cat.jpg --w 800 --format webp --q 82
```

Or from app code, import the shared signer (one source of truth with the
verifier, so they can't drift):

```js
import { signedUrl } from "./lib/sign.js";
const url = signedUrl("https://images.example.com",
  { key: "photos/cat.jpg", w: 800, format: "webp", q: 82 },
  process.env.IMAGE_SIGN_SECRET);
```

### Testing without a bypass key

There is deliberately **no "magic key"** that disables HMAC — a standing bypass
string would permanently reopen the abuse door if it ever leaked. Instead:

- **Fully open:** deploy without `IMAGE_SIGN_SECRET` (e.g. a preview deployment).
- **Signed testing:** use `scripts/sign-url.js` to mint real signatures that work
  against a locked-down production endpoint.

Dimensions are still clamped to 4000px and formats allow-listed regardless of
signing; `key` is rejected if it contains `..` or a scheme (`://`).

## CDN caching (Cloudflare in front)

Responses set:

- `Cache-Control: public, max-age=31536000, immutable` — browser + Vercel CDN.
- `CDN-Cache-Control: public, max-age=31536000, immutable` — an intermediary CDN
  (Cloudflare) reads this for its edge TTL.

⚠️ **Cloudflare will not cache the `/api/image*` path by header alone** — it
treats a query-string API path as dynamic and passes every request through to
Vercel, ignoring the cache headers. You pay full Vercel compute + transfer on
every request and the free Cloudflare edge egress never materialises.

The fix is a one-time **Cache Rule** on your Cloudflare zone. The header sets the
*TTL*; the rule grants *permission* to cache the path. You need both.

### Setting up the Cache Rule (dashboard)

This is a Cloudflare-account setup step (not part of this repo), done once per
zone, and it assumes your resizer is served through a Cloudflare-proxied
hostname (orange cloud) in front of Vercel.

1. Cloudflare dashboard → your domain → **Caching** → **Cache Rules** →
   **Create rule**.
2. **When incoming requests match**: `URI Path` `starts with` `/api/image`
   (expression: `starts_with(http.request.uri.path, "/api/image")`).
3. **Then**:
   - **Cache eligibility** → **Eligible for cache** (this is "Cache Everything").
   - **Edge TTL** → **Use cache-control header if present, use default of…** (so
     it honours our `CDN-Cache-Control`), or set a fixed TTL like 1 year.
   - **Browser TTL** → *Respect origin* (our `Cache-Control` already sets it).
4. Deploy the rule.

### Verifying it works

```bash
# Repeat the SAME url twice. Second response should show cf-cache-status: HIT.
curl -sI "https://<your-domain>/api/image?key=<file>.jpg&w=800" | grep -i cf-cache-status
curl -sI "https://<your-domain>/api/image?key=<file>.jpg&w=800" | grep -i cf-cache-status
```

First call `MISS` (or `EXPIRED`), second `HIT`. If it stays `MISS`/`DYNAMIC`,
the rule isn't matching — recheck the path expression.
