# Grind web products: details

The long form of the shared rules in `AGENTS.md`, with the same section numbers and the reasons behind them. `AGENTS.md` is what to follow; open a section here before working in its area. Written from `grind-template/rules/web-details.md` by a script: change it there, not here.

In the CMS, §2 applies only to what is said about it: it runs on the user's own server, with logins, update checks and online features.

### 1. How Grind decides

- Build a great product for its genre (utility, pro tool, or game): prioritize genuine user value, delight, and clarity over rigid minimalism.
- Prefer good defaults and obvious main flows so busy users can start without reading instructions.
- `this-app.md` describes the current scope. Small improvements inside the product's purpose: make them, update the docs and report them. New features, new dependencies and changes of direction: propose first (owner, 2026-12-19). When brainstorming product strategy, features, or monetization, feel free to propose ideas beyond the current scope.

### 2. Offline is peace

- What the motto means (owner, 2026-12-03): life away from the internet is peaceful (a game of tennis or pickleball), and an app of your own is calmer than a rented online service. It is about life, not a technical rule, and never means a network shutout.
- The aim (owner, 2026-12-03): an app people trust as they trust the apps that come with their device, with nothing sent anywhere behind the user's back. When a feature needs the network, use it as a native app would; never make the app less convenient to stay offline. Never advertise the app as cut off from the network (「完全オフライン」, 「通信しない」, "no network", "no internet needed") in the app, a listing or the sites; the motto itself may be used.
- Local-first: the user's data stays on their own device, in files they own. No mandatory account for local use.
- Nothing behind the user's back: never send telemetry, analytics, tracking, crash reports, or user data/logs without the user's knowledge or consent. Updates and purchases handled by the platform's own store are fine.
- Hand data to other apps in standard formats (plain text, Markdown, HTML, CSV, vCard, PDF, images), never only a Grind-specific one.

### 3. Stores and pricing

- **No naming other Grind apps in the UI (owner, 2026-12-06)**: each app stands completely on its own. Never name or reference other Grind series apps (GrindClip, GrindDrop, GrindDiff, GrindNotes, GrindFiles, GrindTasks, etc.) in the app's UI, empty states, tooltips, help guides, or store listing and screenshots. Internal docs and rules may still refer to them.
- Pricing is decided per product and written in its product rules (owner, 2026-12-07): free, paid upfront, freemium, free trial, in-app purchase, subscription, or lifetime purchase may all fit. Whatever the model, the user's own data stays readable and exportable in standard formats without paying again.
- **No launch discounts (owner, 2026-11-30; restated 2026-12-08)**: never release at a temporary launch-only price, run a launch sale, or plan to start low and raise the price later. Every product goes on sale at its regular price from day one. Never propose a launch discount to the owner. A free trial is not a discount and stays allowed.
- What a listing sells (owner, 2026-12-03; widened to every app 2026-12-04): every app sells its features and how easy it is to use. Privacy points (sends nothing, no server, works offline, data stays local) never go in catch copy, even when true: the app name, subtitle, promotional text, headlines, the opening of a description, a site's hero or tagline. Such facts may appear only as plain facts in the description of a feature or in a privacy section. Never promise what the app cannot (§2: no "never connects", "secure", "leak-proof"). Never give an app a label such as one-coin (ワンコイン) or casual (カジュアル), in the docs, the sites or a listing (owner, 2026-12-03).
- Store listings follow each store's own rules; the platform rules record what a store has rejected before.

### 4. Data safety

- Never lose data silently. Ask before discarding work, and make changes undoable where possible.
- Treat everything from files, pastes, devices and other apps as untrusted: escape it for display, bind it in SQL, bound its size.
- Secrets never go in plain files, logs or URLs. Keep them in the platform's secure storage where it has one.

### 5. Code

- Identifiers, code, comments, console messages and commit messages in concise English. User-facing text follows the product's languages.
- Comments: none. Write a comment only where the code would be misread without it (a non-obvious reason, a safety boundary, a trap), and keep it to one short line. No narration of what the code does, no doc comments on every declaration, no commented-out code. Third-party license notices stay as shipped. Markers read by a product's own check script (such as `// l10n: fixed`) are allowed. The product's own rules may be stricter.
  - Much existing code carries long comments that agents added against this rule. They are not a style to follow: never add comments to match the code around them. Do not remove them in unrelated changes either; trim them only when asked or when rewriting that code.
- Prefer the platform's own tools and few dependencies. The product's own rules name the stack.

### 6. Working with AI agents

- Chat explanations in Japanese.
- Before saying something is done, run the tests that cover the change and exercise the change. Run the full suite before a release, and when the change reaches widely or touches how data is saved, moved or deleted (owner, 2026-12-19). Say what was not run or verified.
- When behavior changes, update the product's docs in the same change.
- Before a commit, check what applies. In the chat, mention only what failed, was skipped or is left unverified (owner, 2026-12-19):
  1. The tests this change calls for pass (above).
  2. Docs: search the product's spec and docs (`SPEC.md`, `README.md`, `docs/`, store copy) for what the change touches. Any line the change makes wrong or incomplete is updated in the same commit. A new behavior with no line yet gets one.
  3. Comments: the diff adds none beyond what §5 allows.
  4. The product's own checks named in its product rules (localization, icon) for what the change touches.
- Changing the current UI or UX (owner, 2026-12-09; loosened 2026-12-19): use your judgment. When it is clear how it should be, make the change and say in the report what the user will see differently; no comparison or approval is needed first. Text cut off, controls that overlap or cannot be used, and anything that could lose or damage the user's data are such cases. When taste decides (colours, a new arrangement, moving or removing a control), or a look the owner chose would change, show the current design beside the proposals (images rendered from the real app, or a prototype in its real look) and let the owner choose. Restoring a design the owner already approved needs no comparison.
- Commit or push only when asked.
- One developer: commit small changes straight to `main`. Use a work branch only for a large or risky change, merge it into `main` (fast-forward) once the tests pass, then delete it. No pull requests unless asked (for example, to run a review on the diff).
- Do not drive the user's screen while they may be using the computer. Prefer tests, background launches, simulators or emulators and off-screen rendering; never send keystrokes that could reach another app.
- Before suggesting an optimization, follow the real data flow instead of pattern-matching.
- Audit and review findings, including those from other AI tools, are claims to check, not tasks to apply. For each one, confirm that it can really happen (a repro, a failing test, or an order of events the platform actually produces) and how much harm it does. Then fix it, record it as an accepted risk in the product's docs (a security weakness: where `AGENTS.md`, Security says), or reject it, and say which and why.
  - Leave out cases that are extremely unlikely in real use and minor in impact. Do not add code or machinery for them.
  - A case that can lose or corrupt user data (§4), or stop the app from launching, saving or quitting, is never minor.
  - Fix with the smallest change. Add a test that fails without it when the fault would do harm if it came back (data, calculations, security, crashes); wording and spacing need none (owner, 2026-12-19).
  - When findings keep coming round after round on the same area, stop and ask the owner whether the design should be simpler, instead of adding another fix.

### 7. Translation

Default across the series (decided 2026-12-02): Grind apps read as one family in each language, and as the operating system itself does.

- Use the system's own words in each language (Apple's current UI and support pages on Apple platforms): menus, keys, the Trash, Quick Look. Check them there rather than guessing.
- Address the user as the system does: German `du` (never `Sie`), French `vous`, Spanish `tú` (Spain), Portuguese `você` (Brazil). Menu items, buttons and labels take the infinitive or a plain noun, not an address.
- An app's own term never uses the system's name for one of its places or features in that language. GrindFiles' desk is not the Desktop: `Arbeitstisch`, `table de travail`, `bancada`, never `Schreibtisch`, `bureau` or Portuguese `mesa` (Spanish `mesa` is fine: there the Desktop is `Escritorio`).
- One word per thing across the whole series (owner, 2026-12-05): new or changed text takes its word from `~/Developer/Grinds/grind-template/glossary.json` where the glossary has one, in each language the product ships.
- One term per idea in an app, the same in messages, help tags and Shortcuts phrases. Menu commands named in a sentence are quoted, with each language's quotes: “…” (en, es, pt), „…“ (de), « … » (fr), 「…」 (ja).
- Never build sentences from pieces in code: counts use the catalog's plural variations, a list of names uses a localized separator, and text appended to a sentence carries its own leading space in languages that need one.
- The same source text with two meanings gets two keys (GrindFiles' 移動 was both Move and Go).
