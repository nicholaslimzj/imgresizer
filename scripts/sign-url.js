#!/usr/bin/env node
// Mint a signed resizer URL for testing or app use.
//
//   IMAGE_SIGN_SECRET=... node scripts/sign-url.js \
//     --base https://images.example.com \
//     --key photos/cat.jpg --w 800 --format webp --q 82
//
// Prints the full signed URL. This produces a REAL signature (not a bypass),
// so it works against a production endpoint that has signing enabled.

import { signedUrl } from "../lib/sign.js";

const secret = process.env.IMAGE_SIGN_SECRET;
if (!secret) {
  console.error("Set IMAGE_SIGN_SECRET to the same secret the deploy uses.");
  process.exit(1);
}

// Parse --flag value pairs.
const args = process.argv.slice(2);
const opts = {};
for (let i = 0; i < args.length; i += 2) {
  const k = args[i].replace(/^--/, "");
  opts[k] = args[i + 1];
}

const base = opts.base;
if (!base) {
  console.error("--base <resizer origin> is required, e.g. --base https://images.example.com");
  process.exit(1);
}

const params = {};
for (const k of ["key", "w", "h", "fit", "format", "q"]) {
  if (opts[k] !== undefined) params[k] = opts[k];
}
if (!params.key) {
  console.error("--key <path-in-bucket> is required");
  process.exit(1);
}

console.log(signedUrl(base, params, secret));
