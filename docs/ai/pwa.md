# Grind PWAs: details

The long form of the PWA rules in `AGENTS.md`. `AGENTS.md` is what to follow; open a section here before working in its area. Written from `grind-template/rules/pwa-details.md` by a script: change it there, not here. `this-app.md` adds each app's storage, formats and known gaps.

### Runtime and build

- Runs entirely in the browser: HTML, vanilla JavaScript and Tailwind CSS (plus Alpine.js in grind-qrcoder only). No backend and no server-side code.
- Serve over HTTPS or `localhost`. `file://` is not supported: the Service Worker cannot register there.
- No bundlers and no runtime build step (no Webpack, Vite, or ES modules that need building). The only build step is compiling Tailwind into the committed `styles.css` with `./build.sh` during development (grind-cash also offers `npm run build`, which runs the same command). Tailwind is built only through `./build.sh` (see "Files and build").
- Self-host every asset: scripts, styles, images and icons. System fonts only; no web fonts. No CDNs or third-party hosts.
- Keep the existing Tailwind CSS (and Alpine.js in grind-qrcoder). Do not migrate off them or add new frameworks.

### Offline and updates (Service Worker)

- List every file the app can load in the `sw.js` precache, including libraries that load lazily: `index.html`, scripts, `styles.css`, `lang/*.js`, the manifest and the icons.
- A PWA is downloaded from a web server and cached by its Service Worker; after that it must not call out (`web.md` §2). Serve precached files from the current version's cache only. Never revalidate them in the background or fetch them network-first: after the first load the app makes no network requests on its own. The browser's periodic `sw.js` update check is the only allowed automatic request.
- Bump `CACHE_NAME` (`<product>-vYYYYMMDD-N`) in the same change whenever any precached file changes. Without the bump, installed apps never receive the change.
- On `activate`, delete the caches of the same product (same name prefix) that differ from `CACHE_NAME`.
- A new version waits until the user chooses to update: show an update prompt, then send `SKIP_WAITING` to the waiting worker and reload when it takes control. Never call `skipWaiting()` on install.

### Icons

- Use one inline SVG sprite in `index.html` and reference icons with `<use href="#icon-id">`. No external sprite files and no icon fonts.
- Add a `<symbol>` before using a new icon, and remove symbols that are no longer referenced.

### Data and files

- User data stays in the browser (IndexedDB, or in-memory `sql.js`) and in files the user saves. Read and write those files locally (File System Access API, with download/upload fallbacks where the browser lacks it). Never upload user files to a server.
- When the user sets a file password, encrypt with Web Crypto AES-256-GCM in the `GRINDEN2` format, the same in all four apps (`MAGIC_BYTES` in `main.js`). Keep files saved by earlier versions readable.
- Treat opened, dropped, pasted and shared data as untrusted: bound its size, validate it, wrap decryption and parsing (JSON, CSV) in `try...catch`, and fail with a toast or dialog that lets the user retry without reloading.
- Track unsaved changes with `isDirty` / `setDirty()` and warn before the tab closes. Never rely on async work in `beforeunload` or `visibilitychange` to save data; the browser may kill it. Keep a draft of unsaved work in IndexedDB on debounced timers while the app is active. The draft is not the user's file; saving the file stays an explicit user action.
- In the apps on `sql.js` (cash, money, people), the SQLite database is the source of truth:
  - Always use parameterized queries (`db.prepare("... WHERE id = ?")`). Never interpolate variables into SQL strings.
  - `sql.js` does not auto-persist. Every INSERT, UPDATE or DELETE must call `setDirty(true)`. IndexedDB holds only the draft, saved on `draftTimer`.
  - Do not rely only on HTML attributes (`disabled`, `contenteditable="false"`) to lock a record. Where records can be locked, check the state in SQL before every `UPDATE` or `DELETE`.
  - Never let display formatters (e.g., `Intl.NumberFormat`) hide floating-point error in amounts. For currencies without decimals (such as JPY), round to whole units _before_ saving to the database.
- Cap options, tags and search results (e.g., `LIMIT 100` in the query). Rendering thousands of DOM nodes at once stalls the UI on large datasets.
- Passwords and other secrets never go in logs or URLs.
- The clipboard always gets `text/plain` (Markdown text for a list, vCard text for a contact), plus `text/html` or `image/png` where the content needs it. Never custom clipboard formats.
- Revoke object URLs when done, and avoid deep-copying large Base64 strings (logos, images).

### UI

The four PWAs must feel like one product family. A user who knows one should find the same things in the same places in the others. A product may differ in its content, never in the rules below. One exception: grind-qrcoder is a generator tool with tabs and cards, not a record list, so it keeps its own layout, shapes (corner radius, shadows) and its own notification (`flash-toast`, placed by the app instead of `showToast`). Its colors, font, top-bar controls, shortcuts, dialogs and update prompt follow the rules.

- Style with Tailwind utility classes. Custom CSS (`<style>` or `input.css`) only where Tailwind cannot express it.
- Forms never reload the page. Keep focus on inputs after actions. Transitions must not shift the layout.
- Keep the UI clean; put advanced actions in the command palette (Cmd/Ctrl+K).

#### Look

- Light theme only: `color-scheme: light`, no `dark:` classes, and `input.css` disables the `dark` variant (`@custom-variant dark (&:where(.never-used));`). The OS theme is ignored.
- One `@theme` token set: the `--color-*`, `--font-sans` and `--animate-*` lines are identical in all four `input.css` files (grind-qrcoder also defines `--shadow-*` tokens):
  - `--color-primary: oklch(54.6% 0.245 262.881)`, `--color-primary-hover: oklch(48.8% 0.243 264.376)`, `--color-primary-50: oklch(97% 0.014 254.604)`, `--color-primary-100: oklch(93.2% 0.032 255.585)`. These are the Tailwind v4 `blue-600`, `blue-700`, `blue-50` and `blue-100` values, written out so the token does not depend on the palette.
  - `--font-sans`: `-apple-system, BlinkMacSystemFont, "Segoe UI", "Hiragino Sans", "Hiragino Kaku Gothic ProN", "Noto Sans JP", "Yu Gothic UI", Meiryo, sans-serif` (system fonts only).
  - Every `--animate-*` token (`--animate-modal-in`, `--animate-toast-in` and the others) uses the same durations and easing.
- Use `primary`, `primary-hover`, `primary-50` and `primary-100` (with opacity modifiers) for buttons, selected states, links, focus rings and their tints; never a hard-coded hex or `blue-600`. Other colors come from Tailwind's default palette (`red` for danger, `amber` for warnings, `emerald` for success). No other brand color.
- Neutrals: page `bg-slate-50`, cards and panels white with `border-slate-200`, body text `text-slate-900`, secondary text `text-slate-500`, toasts `bg-slate-900` with white text.
- Shape (grind-qrcoder excepted): controls (buttons, inputs, selects) `rounded-md`; cards and panels `rounded-xl`; dialogs `rounded-2xl`. Shadows stay soft; no heavy shadows or gradients on controls.
- Safe areas: `viewport-fit=cover` and `env(safe-area-inset-*)` padding, so the app works as an installed PWA on a phone.

#### Frame and controls

- Top bar, left to right: product icon and name; file-name badge (for a file that is not saved yet, `Unsaved.<ext>`, with the unsaved marker); then the shared controls in this fixed order: file password field with its show/hide button, Open, Save, command palette (Cmd/Ctrl+K). Product-specific controls (language, currency, dictionary, settings) go before the file password field, never between the shared ones, and never replace them.
- Shared shortcuts: Cmd/Ctrl+O open, Cmd/Ctrl+S save, Cmd/Ctrl+K command palette. Alt+N creates a new item in the apps that have one main list (cash, money, people). The shortcut is shown in the button's tooltip.
- Dropping a file on the window opens it, with the same full-window drop overlay in every app.
- Unsaved state: the unsaved badge (`dirty-badge`) shows it and the tab title starts with `* ` (grind-qrcoder: badge only), and closing the tab warns (see Data and files).
- Empty states use the same pattern: a large icon, a one-line title, a one-sentence hint and one primary action.

#### Messages

- One toast function in every app except grind-qrcoder: `showToast(message, iconHtml, ...)`. The third argument is `type` (`"normal"`, `"warning"` or `"error"`) in grind-people, and an options object `{ duration, rawHtml }` in grind-cash and grind-money (cash's undo toast needs `rawHtml`). The toast is a dark pill (`bg-slate-900`, white text) at the top center, the same for every `type` (`type` only changes the icon color), one at a time (a new toast replaces the old one), shown for 3 seconds. Messages are escaped as text.
- One set of dialog functions in every app, each returning a Promise: `appAlert(message, title?)` resolves when the user closes it, `appConfirm(message, title?)` resolves `true` or `false`, and `appPrompt(message, defaultValue = '', { type: 'text' | 'password', title? })` resolves the entered text, or `null` on cancel. A dialog without a title bar ignores `title`. The browser's `alert()`, `confirm()` and `prompt()` are never used. A confirm puts Cancel first (the left button) and gives it the initial focus, so a stray Enter never confirms. The main button keeps the primary color, even for a destructive action.
- Error text says what happened and what the user can do next, in one or two sentences. Never show a raw exception message; log it with `console.error` instead.
- The update prompt is the same in every app: when a new version is waiting, show a persistent pill "A new version is available" with Reload and × buttons. Reload first saves the draft (if the draft cannot be saved, it shows "Save your file first, then reload." and does nothing else), then sends `SKIP_WAITING` and reloads when the new worker takes control. It does not use `showToast`, so a later toast cannot replace it. The quoted English text is the reference: each app shows it in its own UI language. "The draft" is the IndexedDB copy, and × hides the pill until the next page load.

#### Wording and language

- Each app ships the UI languages that fit its users. The product's `AGENTS.md` names them. Do not add or drop a language without asking.

  | App | UI languages | Users |
  | --- | --- | --- |
  | grind-cash | English, Japanese, German, French, Spanish, Italian | Overseas users |
  | grind-money | Japanese only | Japanese users |
  | grind-people | English, Japanese | |
  | grind-qrcoder | English only | Overseas users |

- An app with several languages keeps its strings in `lang/<code>.js`, applied by one `i18n.js` (the same file in every such app, today cash and people; fix it in one and copy it to the other). `data-i18n` sets text only; use `data-i18n-html` for a string that contains markup. The language follows `navigator.language` on first run and is then the user's choice, remembered in `localStorage` (`app_lang`). A single-language app keeps its strings inline, in that language, and needs no `lang/` folder or `i18n.js`.
- The same words are used for the same actions: Open / 開く, Save / 保存, Cancel / キャンセル, Delete / 削除, Undo / 元に戻す.

#### Files and build

- Every app opens its file by Open, drag and drop, and the manifest `file_handlers` entry with `launchQueue` (where the browser supports it), and saves with the File System Access API where available, with a download fallback.
- Every app has the same file-password flow: optional, at least 8 characters, NFC-normalized, `GRINDEN2`. A failed decryption (wrong password or damaged file; AES-GCM cannot tell them apart) shows one message that names both possibilities and lets the user retry without reloading.
- Every app builds `styles.css` with `./build.sh`, using one pinned Tailwind CSS version (4.3.1). The reference script is grind-qrcoder's `build.sh`, which downloads the standalone binary and checks its SHA-256. `./build.sh` is the entry point; any other script (such as cash's `npm run build`) must run the same command with the same Tailwind version. A `package.json` is optional and only for formatting tools.

### Code and language

- Identifiers, code, comments, console messages and Git commit messages in English.
- UI text follows the "Wording and language" rules in UI above. Other languages may appear only in UI strings (the `lang/` files, or inline in a single-language app) and in data the code must match or produce (for example full-width punctuation in a regex, or a built-in Japanese dictionary). A product's file may add rules, but never a language the shared rule excludes.
- Comments follow `web.md` §5, in concise Git-style English in the imperative mood ("Fix data validation", not "This fixes data validation"). Apply this to code you add or change; do not churn existing comments only to comply.
- Before suggesting an optimization, follow the real data flow in the browser (component scope vs `window`, what is persisted and when).

### Checking

- The PWAs have no test suite. Before saying something is done, and before every commit, run `node --check` on every changed script, check the HTML and JSON-LD of a changed page, and exercise the change in a browser.
- Check that `CACHE_NAME` was bumped when a precached file changed, and that `styles.css` was rebuilt when classes changed.
- The published copy is in `~/Developer/Grinds/websites/grindsite.com/tools/` (not in git; the owner uploads it). After a change, copy the changed served files there.
- A commit that changes only documents needs none of these checks.
