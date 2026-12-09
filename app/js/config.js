// Which encoder's vectors the app uses for the taste model. Must exist in data/embeddings.json
// (see pipeline/export_app.py). Switching encoders retrains from stored per-article vectors.
export const ENCODER = "sciembed";

// Optional Google sign-in (see docs/google-auth-setup.md). Leave both empty to hide sign-in; the app works without it.
// GOOGLE_CLIENT_ID is public (it is visible in every sign-in page), so it is fine to commit.
// API_BASE is the origin of the server in server/, no trailing slash, e.g. "https://arxivranger-api.fly.dev".
// The same origin must also appear in the connect-src of the CSP meta tag in index.html.
export const GOOGLE_CLIENT_ID = "";
export const API_BASE = "";
