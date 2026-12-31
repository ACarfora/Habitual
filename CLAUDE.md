# Habitual
Daily habit tracker with a training dashboard.
Live at habitual.themantraproject.com using GitHub Pages, proxied through Cloudflare (Cloudflare caches JS and CSS, not the HTML)

**This repo is public and GitHub Pages serves every committed file.** Never commit secrets, tokens, API keys, `.dev.vars`, or personal data (Hevy/Garmin payloads, health metrics, exports). Secrets and local Worker state are covered by `.gitignore`.

## Stack
- Pure HTML/CSS/JS 
- No Frameworks, build tools or bundlers
- Self-hosted fonts and icons in `/assets/fonts` (Manrope, Plus Jakarta Sans, Material Symbols). No third-party requests from the page
- Persistence via localStorage, with optional cross-device sync through a Cloudflare Worker backed by Cloudflare KV
- Installable PWA: service worker for offline caching, web app manifest
- Training data (being built, see Training dashboard below): a second Cloudflare Worker, `habitual-training`, backed by Cloudflare D1. It collects from the Hevy API and the Garmin Connect Personal API
- Node and Wrangler are used only to test and deploy the training Worker, never for the site

## File structure
- `/index.html` - Single-page app, all markup lives here
- `/css/style.css` - All styles, including light/dark theming, responsive breakpoints, transitions
- `/css/fonts.css` - `@font-face` rules and the base icon class
- `/js/app.js` - UI logic, rendering, event handling. Wrapped in a single IIFE
- `/js/storage.js` - Data layer (habits, completions, archive, sync export/import). Exposed as a `Storage` module (revealing module pattern via IIFE)
- `/js/sync.js` - Pulls and pushes the full data set to the sync Worker. Exposed as a `Sync` module (revealing module pattern via IIFE)
- `/js/quotes.js` - 365 daily rotating motivational quotes (QUOTES array)
- `/js/training-data.js` - Training token, requests to the training Worker, reply checks and the saved offline copy. Exposed as a `TrainingData` module (revealing module pattern via IIFE)
- `/js/training.js` - The Training view: its wording and formatting (`Training.text`), tabs, drawing, and refresh on opening. Exposed as a `Training` module (revealing module pattern via IIFE)
- `/sw.js` - Service worker. Serves the files in `STATIC_ASSETS` cache-first
- `/manifest.json` - PWA manifest (name, theme colours, icons)
- `/worker/sync-worker.js` - Cloudflare Worker source for the sync API. Deployed to Cloudflare separately; pushing to GitHub does not update it
- `/worker/training/` - `habitual-training` Worker. Deployed with Wrangler; pushing to GitHub does not update it
  - `src/index.js` routes and replies, `auth.js` token checks, `sync.js` the shared lock, the run and its query count, `hevy.js` Hevy requests and field filter, `garmin.js` Garmin requests and field filter, `garmin-sync.js` the Garmin schedule, budget and collection, `pairing.js` matching workouts to Garmin recordings, `read.js` what the page reads, `db.js` writes, `dates.js`, `errors.js`
  - `migrations/` D1 schema and views (`0003` compares each exercise with the last time it was done), `test/` tests with invented data only (including the page's scripts, run in Node against a stand-in page), `scripts/garmin-probe.mjs` prints the shape of Garmin's replies (never values), `scripts/dev-server.mjs` serves the site locally against a local or the live Worker, `scripts/seed-local.sql` invented sample data for the local D1, `wrangler.toml` config
- `/docs/TRAINING.md` - Detailed build plan. **May not exist**: it is an uncommitted local copy, excluded through `.git/info/exclude` (a fresh clone has neither the file nor the exclusion). Read it if it is there; if not, this file holds the decisions
- `/assets/` - SVG favicons, PNG app icons (light/dark variants), fonts and their licences, design reference files. Never commit HTML here: Pages would serve it on the same origin as the stored tokens

## Patterns and conventions
- **No abstraction layers.** DOM elements are grabbed by ID at the top of `app.js`. Rendering functions build elements imperatively with `createElement`. No templating.
- **Module pattern.** `storage.js` and `sync.js` use a revealing module IIFE (`const Storage = (() => { ... })()`). `app.js` uses a plain IIFE for encapsulation.
- **Re-render on change.** After any state mutation (toggle, add, archive, reorder), the relevant render functions are called directly: `renderHabits()`, `updateStats()`, `renderActivityGrid()`. No reactive system.
- **Sync.** State mutations end with `Sync.push()` (debounced 500ms), usually via `afterMutation()` in `app.js`. On load, `Sync.pull()` replaces local data only when the remote `lastModified` is newer. Sync only runs when a token is stored (set once via `?token=` in the URL); without one the app runs on localStorage alone. Any new persisted *habit* data must be added to both `Storage.exportAll()` and `Storage.importAll()` or it will not sync.
- **Training data is the exception — never add it to `exportAll()` or `importAll()`.** It's written by the training Worker into D1 and read back through its API. The habit sync is whole-blob, last-write-wins, so anything server-written placed in it would be overwritten by the next push from a device that doesn't have it. Client-side caches of training API responses use their own localStorage keys that are not exported: `habitual_training_token`, `habitual_training_cache`, and `habitual_training_tab` (the last tab opened).
- **Service worker cache.** When adding a static file, add it to `STATIC_ASSETS` in `sw.js`. On every release that changes a cached file, bump `CACHE_VERSION` **and** the matching `?v=` on the CSS and JS links in `index.html` and the icon font in `css/fonts.css`. They must all be the same number, or devices can pair new HTML with old JS, or lose offline support.
- **Content Security Policy.** Set in a meta tag in `index.html`. No inline scripts, inline `style=` attributes or third-party resources; setting `element.style` from JS is fine. Never add `unsafe-inline` or localhost to it.
- **Untrusted text.** Habit names and all Hevy or Garmin text reach the page through `textContent`, never `innerHTML`.
- **Icons.** The icon font contains only the icons in use, so a missing one shows as its name. To add one, request `https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined:wght,FILL@100..700,0..1&icon_names=<comma-separated, alphabetical>` with a modern browser user agent, save the `woff2` it links to over `assets/fonts/material-symbols-outlined.woff2`, and bump the version. Current icons: `add, archive, book_2, check, dark_mode, delete_forever, exercise, inventory_2, light_mode, menu, refresh, unarchive`.
- **Theming.** Dark mode via `body.dark` class toggle. CSS custom properties or direct selectors handle color switching. Theme preference saved to localStorage, with system preference detection as fallback.
- **Transitions.** Theme colour changes (background, text, border) use 0.7s ease so light/dark switching fades smoothly. Hover and interaction feedback uses short durations (0.1s to 0.4s ease). Follow the same split for new elements.
- **Date keys.** Dates stored as `YYYY-MM-DD` strings. `Storage.formatDateKey()` and `Storage.getTodayKey()` are the source of truth. The training Worker computes the same format in Europe/London.
- **IDs.** Habit IDs are generated as `h_<timestamp>_<random>`.

## Styling
- All root variables, colours, fonts, and theming are defined at the top of `css/style.css`. Design reference materials live in `assets/`. 
- Use those tokens. Do not add new colours or typefaces without being asked.

## Workers
- Each Worker has its own bearer token. Habit sync uses `Sync.getToken()`; training uses a separate read-only token (`habitual_training_token`). The tokens are the security boundary: the page shell is public and holds no data. Do not add client-side passcodes or password gates.
- Secrets via `wrangler secret put` remotely and `.dev.vars` locally (gitignored). Never ask the user to paste a secret value into the session.
- Training Worker commands, run in `worker/training/` after `npm install`: `npm test` (the real Worker and a local D1 against a fake Hevy, plus the page's scripts), `npm run test:tz` (the same in two other time zones), `npm run dev`, `npm run seed:local` (invented sample data), `npm run page -- --worker local|live` (the site at localhost:8000 against that Worker), `npx wrangler deploy --dry-run`. Deploying and remote migrations need the user's go-ahead.
- D1 schema changes are new numbered migrations in `worker/training/migrations/`. Never edit a migration that has been applied remotely.
- **Never use `INSERT OR REPLACE` on parent tables** (`workouts`, `exercises`). It deletes the existing row first, and `ON DELETE CASCADE` silently wipes every child set. Use `INSERT ... ON CONFLICT(...) DO UPDATE`.
- All D1 queries use bound parameters (`.bind()`). No string-built SQL.
- Derived training metrics (e1RM, tonnage, rolling averages) live in D1 views. Do not recompute them in the Worker or the client.
- Do not modify or redeploy `habitual-sync` unless explicitly asked.

## When making changes
- Keep it vanilla unless the user opts for a different approach after seeing alternatives.
- Responsive layout: sidebar on desktop, hamburger menu + slide-in on mobile, FAB for quick add.
- Every change must work in both light and dark themes, and at desktop and mobile widths.
- localStorage is the primary store for habits. Habits must work fully without any Worker (offline, or no token). The Training view needs the training API but must degrade gracefully: cached data when offline, clear guidance when there's no token. Do not add servers or API calls beyond the two Workers.

## Training dashboard (in progress on `training-v2`)
A private page that joins each Hevy workout to its Garmin recording and to that day's recovery. It leads with the latest session, then earlier sessions, this week against last week, and trends. Historic data only, never live.

**Status:** Phase 1 (old block tracker removed, site hardened) is done. Phase 2 (Worker, D1 and Hevy) was signed off on 21 Dec 2026: the Worker is deployed and collecting Hevy, with 164 of 164 workouts loaded. Phase 3 (Garmin and pairing) went live and was signed off on 29 Dec 2026; the Garmin history load continues in the background and is checked before release. Phase 4 (the page) was signed off on 31 Dec 2026: migration 0003 is applied and the Worker deployed; the page has three tabs (Session, Lifts, Week), with Session built and the other two filled in Phase 5, and it reaches the site only at the Phase 5 merge. Next: 5. Lifts and Week tabs, the Phase 4 review's minor fixes, release. A charts tab comes later with its own plan. Stop at the end of each phase for the user to check. Nothing merges to `main` until Phase 5. Charts and visual design are out of scope here and get their own plan later; present figures plainly in the existing style.

**Security rules**
- Four separate Worker secrets: `HEVY_API_KEY` (can also write to Hevy), `GARMIN_API_KEY` (expires within a year), `HEVY_WEBHOOK_SECRET`, `TRAINING_READ_TOKEN`. Only the read token ever reaches a browser. It is pasted in, never taken from a URL.
- Fail closed: a missing or short token or webhook secret returns 503. A missing source key only skips that source. Do not copy `authenticate()` from `sync-worker.js`, which accepts `Bearer undefined` when its secret is unset.
- Compare tokens with `crypto.subtle.timingSafeEqual` on hashes, with no `===` fallback. Rate-limit failures.
- Ignore the webhook body; a valid call only means "check Hevy now". Webhook, refresh and schedule share one lock. The 60-second gap applies to refresh only, on purpose.
- Store named fields only, never raw payloads. Never store GPS, place names, account names, profile IDs or photo URLs.
- Never log or return upstream text, tokens or health values; use fixed error codes. Responses send `Cache-Control: no-store`. The Garmin access token stays in memory.
- A 401, or "Forget this device", clears the stored training token and the cached copy.

**Data rules**
- Pair a workout with the Garmin activity that overlaps it most, if that covers at least half of the shorter one. Garmin end time is start plus *elapsed* duration.
- Estimated 1RM is Epley for 1 to 12 reps, excluding warm-ups; a single rep counts as its own weight. Volume excludes warm-ups.
- "Going in" shows the night's sleep and HRV, resting HR, and Body Battery at wake (`bodyBatteryAtWakeTime`), not all-day figures.
- Garmin's personal API has no training readiness or training status.
- Volume and 1RM count only `weight_reps` exercises. For weighted or assisted bodyweight moves the logged weight is not the weight lifted.
- Check rows read when changing a view (5 million a day free). `v_exercise_e1rm` is written so a date filter reaches the workouts first; a plain join reads every set ever.
- CPU: runs measure about 19 ms against the free plan's 10 ms, mostly start-up cost that code changes can't remove. Cloudflare has allowed them (decided 21 Dec 2026: stay on the free plan, keep runs few, and move to the paid plan if the dashboard's error rate rises above 0%). Hevy runs every 3 hours plus its webhook; Garmin runs after each workout plus once or twice a day.
- Cloudflare's free plan allows 50 outbound calls, 50 D1 queries and 10 ms CPU per run, so load history in small resumable units.
