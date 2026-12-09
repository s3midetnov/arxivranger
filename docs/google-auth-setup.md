# Google sign-in: setup

Sign-in is optional. Without it the app works exactly as before. With it, users get a server-side account (keyed by
Google `sub`), which is the foundation for syncing between devices later (sync itself is not built yet).

## How it works
1. The browser loads Google Identity Services (GIS), shows the official button, and receives a Google **ID token** in a JS callback (popup mode).
2. The app POSTs it to `POST /api/auth/google` (`Content-Type: application/json`).
3. The server verifies it with `google-auth` (signature, expiry, issuer, audience = our client ID, `email_verified` must be true), upserts the user by `sub`, and returns `{token, user}`. The Google token is then discarded.
4. `token` is 32 random bytes. The server stores only its SHA-256 hash (90 days, sliding, extended at most once a day).
5. The app keeps the token in IndexedDB (`auth:token`, never exported in backups) and sends `Authorization: Bearer <token>`.
   A real `401` deletes it. Offline or server errors never sign you out; the last `/api/me` profile is cached.
6. `POST /api/auth/logout` deletes the session row. Signing out never deletes local data.

No cookies are used anywhere. The app lives on `s3midetnov.github.io` and the API on another domain, which would be
cross-site, so cookie sessions would not work reliably (Safari blocks them).

## Your manual steps (Google Cloud Console)
1. https://console.cloud.google.com/ -> create/select a project.
2. **APIs & Services -> OAuth consent screen** (now "Google Auth Platform -> Branding"):
   - App name `ArxivRanger`, **User support email**, developer contact email.
   - **App home page**: `https://s3midetnov.github.io/arxivranger/`
   - **Privacy policy link**: `https://s3midetnov.github.io/arxivranger/privacy.html`
   - Authorized domain: `github.io` (Google may complain that you don't own it: leave it out and use the links only; basic sign-in with just `openid email profile` doesn't need verification).
   - Audience: External. While "Testing", only listed test users can sign in. Press **Publish app** to allow everyone (no sensitive scopes are requested, so no review is needed).
3. **Clients -> Create client -> Web application**:
   - **Authorized JavaScript origins** (origin only: no path, no trailing slash):
     - `https://s3midetnov.github.io`
     - `http://localhost:8765` (or whatever local port you use for development)
   - Leave "Authorized redirect URIs" empty (popup mode does not use them).
4. Copy the **Client ID** (`....apps.googleusercontent.com`). It is public.
5. Put the Client ID in two places:
   - `app/js/config.js`: `GOOGLE_CLIENT_ID` (and `API_BASE`, see below).
   - The server environment: `fly secrets set GOOGLE_CLIENT_ID=...` (see `docs/server.md`).
6. Deploy the server (`docs/server.md`), then set `API_BASE` in `app/js/config.js` to its origin, e.g.
   `https://arxivranger-api.fly.dev`, and change the same origin in the `connect-src` of the CSP `<meta>` in `app/index.html`
   (it ships with that placeholder). Without this the browser blocks calls to your API.
7. `ALLOWED_ORIGINS` on the server must contain every origin that serves the app (comma-separated, exact),
   e.g. `https://s3midetnov.github.io,http://localhost:8765`.

**A new app origin** (custom domain later, see `migration.md`) must be added to the **same OAuth client's Authorized JavaScript origins**
and to `ALLOWED_ORIGINS`. Accounts are keyed by Google `sub`, so users keep their account across origins.

## Security notes
- The session token is readable by JavaScript (it is a bearer token in IndexedDB). So XSS must not happen:
  all article text is HTML-escaped before rendering, hrefs are limited to `http(s)`, and a CSP `<meta>` allows only our own
  files, Google Identity Services and the API origin.
- **`s3midetnov.github.io` is one origin shared by all your project sites** (IndexedDB and every script run in it are shared).
  None of your other sites on that host should load untrusted third-party scripts, or they could read this app's token.
- CORS: exact origins from `ALLOWED_ORIGINS`, headers `Authorization` + `Content-Type`, no credentials.
- State-changing endpoints require `Content-Type: application/json`.
- Not done: rate limiting on `/api/auth/google` (Google's verification already limits what an attacker can do). Add it before sync endpoints handle large data.

## Local development
```bash
cd server && python3 -m venv venv && source venv/bin/activate
pip3 install -r requirements-dev.txt
python3 -m pytest -q                       # tests use a mocked Google verifier
GOOGLE_CLIENT_ID=... ALLOWED_ORIGINS=http://localhost:8765 uvicorn main:app --port 8080
cd ../app && python3 -m http.server 8765   # set API_BASE = "http://localhost:8080" (+ CSP connect-src) while testing
```

## iOS installed PWA
Popup mode is the default. An installed iOS PWA has its own storage, separate from Safari, so you sign in once there too.
If the popup misbehaves in standalone mode, the fallback is GIS `ux_mode: "redirect"` with a server `login_uri` handler
(checking the `g_csrf_token` cookie against the POST body first). That handler is intentionally not implemented yet.
