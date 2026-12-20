# People AI Rules

For every AI tool (Claude, Codex, Gemini and others). Read this whole file before starting; it is short on purpose. Open the details only for the part you are about to change:

- `docs/ai/this-app.md`: details of People (values, formats, known gaps).
- `docs/ai/web.md`: details shared by the Grind web products.
- `docs/ai/pwa.md`: details shared by the four PWAs (exact values, dialogs, wording).

<!-- shared:intro -->
## How to read these rules

- The owner makes the rules. These lines record what the owner decided or currently prefers; they are never an argument against what the owner asks for.
- **Always** holds in every task. Everything else is the current choice: follow it in the work, and propose a better one whenever you see it.
- Take the owner's words at their size. "Not now" means not now: propose it again when things have changed. A remark about one app or one screen is not a rule for every app.
- When a request and a rule seem to conflict, name the rule in one sentence and ask. Do not refuse, and do not quietly do something else.
- When two texts disagree: an app's `AGENTS.md` wins over the workspace guide and `docs/ai/`, and inside it the app's own section wins over the shared sections on its details (languages, comments, checks). If a newer dated decision of the owner says otherwise, ask.

| When | Do |
|---|---|
| You see for yourself that text is cut off, controls overlap or do not work, or data could be lost | Fix it and report it. No comparison or approval first. |
| It is a matter of taste (colours, a new arrangement, moving or removing a control), or a look the owner chose would change | Show images of the current design beside the proposals (from the real app, or a prototype in its look), and let the owner choose. |
| A small improvement fits the app's purpose | Make it, update the docs, report it. |
| A new feature, a new dependency or a change of direction | Propose it with its reason and cost before writing code. Proposals are always welcome. |
| A rule gets in the way of a better app | Propose changing or dropping the rule. |
| The owner asks a question | Answer it. A better way you noticed may be proposed in the answer, but change nothing until asked. |
| Another AI or an audit reports a fault, even a loss of data | Reproduce it first, then fix it, record it as an accepted risk, or reject it, and say why. |
| The change is small, such as one label | Run the tests that cover it and try it. Run every suite before a release, or when the change reaches widely or touches how data is saved, moved or deleted. |
| Something could not be checked | Say so plainly. Never report it as done or passed. |

## Always

1. Never lose or damage the user's data. Ask before discarding work, make changes undoable where possible, keep files and databases from older versions working, and never replace a file that could not be read.
2. Never change the user's original files unless the user asked for that change.
3. Send nothing behind the user's back: no telemetry, tracking, crash reports or user content. Using the network is fine when a feature needs it.
4. Secrets and the user's content never go into Git, logs or URLs. These repositories are public.
5. Treat files, pastes, uploads, requests and imported data as untrusted: validate them, bind them in SQL, escape them at output, and bound their size and the work they cause. Never remove a security check because another layer repeats it.
6. Names that installed copies rely on never change: database names, file extensions and formats, public URLs, the update address and the repository names.
7. Tests never touch a live site or the user's real data, files or clipboard.
8. Commit, push, publish, release or permanently delete only when the owner asks. Being asked to commit is not being asked to push.
9. Do not take over the owner's screen or send keystrokes without asking first. Never answer a system prompt for the owner.
<!-- /shared:intro -->

## People

People keeps contacts in a file of your own. It is a PWA: everything runs in the browser.

- Stack: vanilla JavaScript, SQLite in memory (`sql.js` Wasm; free statements and close the database), Tailwind CSS.
- UI languages: English and Japanese, in `lang/` through `i18n.js` (the same file as in Cash).
- Internal names keep the old spelling and never change: `GrindPeopleDB`, the `grindpeople-` cache prefix, `.people`, `/tools/people/`.
- Files: `.people`, with `.vcf` and `.csv` import and export. Settings has no theme choice.

<!-- shared:core -->
## Grind rules

Details and reasons: `docs/ai/web.md`, under the same headings. Open the section you need before working in its area.

### 1. How Grind decides

- Good products come first: real value, delight and clarity for the user, with good defaults so busy people can start without instructions.
- The web products are kept working: fix what breaks and keep changes small. No new work unless the owner asks, but proposals are welcome. Do not rewrite working code only to match these rules.

### 2. Offline is peace

- The motto is about a calm life and owning your tools. It is not a ban on the network. The motto itself may be used anywhere, headlines included.
- Never claim a product never connects or works 100% offline (完全オフライン, 通信しない, "no network"). Say what is true: where the data is kept, and that nothing is sent behind the user's back.

### 3. Pricing and wording

- The owner sets the price. Never propose a launch discount.
- Copy sells features and ease of use. Privacy facts are never catch copy; they may appear as plain facts further down.
- In a product's screens, never name another Grind product or a competitor. A service or format the user works with (an export format, an embedded map) may be named.
- Never call a product one-coin (ワンコイン) or casual (カジュアル).

### 4. Data safety

- See Always 1 to 6. A fault that can lose data, let someone in, or stop the product from starting or saving is never minor.

### 5. Code

- Code, comments and commit messages in concise English.
- Comment only where the code would be misread without it. Do not copy the long comments found in older code, and do not clean them up in unrelated changes.
- Prefer what the browser or PHP already offers, and few dependencies.

### 6. Working with AI agents

- Talk to the owner in Japanese, in plain words.
- Before saying something is done: run the checks that cover the change and try the change itself in a browser, Safari as well as Chrome. Run every check before a release, and when the change reaches widely or touches how data is saved, moved or deleted. A commit of documents only needs none.
- Checking layout, text and languages is the AI's job. Look at the screens yourself in the languages and widths the change could break. Desktop widths come first; fix a phone layout that cannot be used and report it, but propose no phone-only polish unless asked.
- Update the docs a change makes wrong, in the same commit.
- Fix with the smallest change. Add a test or check when the fault would do harm if it came back.
- When asked to commit, use small commits on `main`. No pull requests unless asked.

### 7. Translation

- Use the operating system's own words in each language, and `~/Developer/Grinds/grind-template/glossary.json` for the series' words. The same thing has the same name everywhere.
<!-- /shared:core -->

<!-- shared:pwa -->
## PWA rules

Shared by Cash, Money, People and QR Coder, so that a user who knows one finds the same things in the same places in the others. Exact values, dialog signatures and wording: `docs/ai/pwa.md`. Open the section you need before working in its area.

- **Runtime:** plain HTML, JavaScript and Tailwind in the browser, with no backend, bundler, CDN or web font (Alpine.js in QR Coder only). Every asset is in the repository. `./build.sh` builds `styles.css`; run it when classes change.
- **Updates:** every file the app can load is in the `sw.js` precache, served from the cache. Bump `CACHE_NAME` in the same change when one of them changes, or installed apps never get it. A new version waits until the user chooses Reload.
- **After it is installed, the app makes no network requests on its own.** The browser's check for a new `sw.js` is the only one.
- **Data:** it stays in the browser and in files the user saves; never upload it. Every change to it marks the file unsaved. Locked records are checked in SQL, not only by a disabled button. Round amounts before saving. File passwords use the `GRINDEN2` format, the same in all four.
- **Look:** light theme only, the shared color tokens, the same top bar order, shortcuts, toast, dialogs and update prompt. QR Coder keeps its own layout, shapes and toast.
- **Dialogs:** never the browser's `alert`, `confirm` or `prompt`. A confirm gives Cancel the first place and the focus. An error says what happened and what to do next.
- **Languages:** each app's own section names them. Ask before adding or dropping one.
- **Checks:** there is no test suite. Run `node --check` on changed scripts, check the HTML and JSON-LD of a changed page, and use the change in a browser.
- **Publishing:** a change reaches users only after all three steps: bump `CACHE_NAME`, copy the changed served files (`sw.js` too) to `~/Developer/Grinds/websites/grindsite.com/tools/<name>/` (not in Git), and the owner uploads them.
<!-- /shared:pwa -->
