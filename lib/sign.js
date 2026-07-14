import { createHmac } from "node:crypto";

// Canonical signing logic for image-resizer URLs. This MUST stay identical to
// the verification in api/image.js (same param list, same order, same string
// shape) or valid URLs will be rejected. Kept in one module so both sides
// import the same source of truth.

export const SIGNED_PARAMS = ["key", "w", "h", "fit", "format", "q"];

// Build the canonical string signed by the HMAC: the SIGNED_PARAMS present in
// `params`, in fixed order, as `k=v` joined by `&`.
export function canonicalString(params) {
  return SIGNED_PARAMS.filter((k) => params[k] !== undefined && params[k] !== null)
    .map((k) => `${k}=${params[k]}`)
    .join("&");
}

export function sign(params, secret) {
  return createHmac("sha256", secret)
    .update(canonicalString(params))
    .digest("hex");
}

// Produce a ready-to-use signed path/query for the resizer.
// `base` is the resizer origin, e.g. "https://images.example.com".
// Returns the full URL including the `sig` query param.
export function signedUrl(base, params, secret) {
  const sig = sign(params, secret);
  const usp = new URLSearchParams();
  for (const k of SIGNED_PARAMS) {
    if (params[k] !== undefined && params[k] !== null) usp.set(k, String(params[k]));
  }
  usp.set("sig", sig);
  return `${base.replace(/\/$/, "")}/api/image?${usp.toString()}`;
}
