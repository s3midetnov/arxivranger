# Moving to a custom domain later (without losing anyone's data)

IndexedDB, the service worker and the sign-in token belong to an **origin**. A new origin starts empty. So a move is a
data migration, and it has to be done in this order.

## What is already prepared
- **Backup/restore:** Settings -> Backup & data -> *Export data* / *Import data* (format version 1, older versions stay importable).
  It carries ratings with embeddings, favourites, topics and the taste model. It never carries sign-in data.
- **Base-path independence:** nothing hardcodes `/arxivranger/` or `github.io`. `manifest.webmanifest` uses `start_url`/`scope` `./`,
  the service worker is registered as `sw.js`, and all asset and data URLs are relative. The same files work under a sub-path and at a domain root.
  The API address is the single `API_BASE` in `app/js/config.js`.
- **Accounts are origin-independent:** users are keyed by Google `sub`.
- **Server:** `ALLOWED_ORIGINS` is a comma-separated list, so the old and the new origin can both work during the move.

## Steps
1. **Deploy the new site separately.** Use a separate repo or another host for the new domain (e.g. a new Pages repo with its own custom domain).
   **Do not set a custom domain on this repo.** GitHub would immediately redirect `s3midetnov.github.io/arxivranger` to the new domain and
   the old origin's IndexedDB would become unreachable, so users could no longer export.
   **Never set a custom domain on the `s3midetnov.github.io` user-site repo**, because project sites inherit it by default.
2. **Allow the new origin** in the same OAuth client (Google Cloud Console -> Authorized JavaScript origins) and add it to the server's `ALLOWED_ORIGINS`
   next to the old one. Update the CSP `<meta>` `connect-src` in the new build if the API origin changed.
3. **Keep the old origin live for a transition period.** Ship a banner on the old origin telling users to export their data
   (and, once sync exists, to sign in so the data is on the server), with the new address.
4. **Users move:** open the new site, *Import data* (or sign in once sync exists).
5. **Only after the transition period**, replace the old origin with a redirect to the new domain.
   Until then do not remove it: its IndexedDB is the only copy of users who haven't exported.

## If we ever switch to cookie sessions
After moving to a custom domain, cookie sessions need the app and API **on the same host or behind the same proxy** (e.g. Cloudflare in front of both).
Safari caps cookies set by a server whose IP does not match the main site's IP to 7 days, so an app on GitHub Pages with an API on Fly.io would be signed out weekly.
