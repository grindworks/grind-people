# People: details

Values, formats, past faults and reasons for this product. `AGENTS.md` is what to follow; open the part you need before working in its area.

## 1. Stack

- Vanilla JavaScript, no frontend framework.
- Wasm SQLite (`sql.js`): the database lives in memory. Manage memory explicitly (`stmt.free()`, `db.close()` before re-instantiating) to prevent leaks.
- Tailwind CSS v4.3.1. `./build.sh` downloads the standalone binary for the current OS on first run and checks its pinned SHA-256. The binary is git-ignored.

## 2. Data and files

- Name (owner, 2026-12-08): the app is shown as **People**, like Cash, Money and QR Coder. Internal identifiers keep the old name and never change: `DB_NAME = "GrindPeopleDB"` (the IndexedDB draft store; renaming it loses users' drafts), the `grindpeople-` prefix of `CACHE_NAME` in `sw.js`, the `.people` extension, the `GRINDEN2` format, the `/tools/people/` URL and the repository name.
- Files: `.people` (the database), plus `.vcf` and `.csv` import/export.

## 3. UI

- Look, top bar, shortcuts, toasts, dialogs, wording and languages follow the UI section of the PWA rules (`pwa.md`). Do not restate them here; add only what differs.
- Product-specific top-bar controls: the Settings button, placed before the file password field. The Settings dialog must not hold a theme choice (light only).
- UI languages: English and Japanese, in `lang/`, applied by `i18n.js` (shared with grind-cash, the other app with several languages).

## 4. Known gaps against the PWA rules (`pwa.md`)

- `sw.js` has an inline offline fallback page with Japanese text. It stays: it is shown only when the app cannot load.
- Japanese fallback text in `index.html` (shown only before `lang/` loads) and Japanese comments in `main.js` stay: `web.md` §5 do not require rewriting existing comments.
