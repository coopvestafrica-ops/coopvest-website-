# Working in the Coopvest Africa website

## What this is

A static marketing site with a Python generator. There is no framework and no
runtime build step for the pages: `src/pages/<slug>.html` holds each page body
plus a small metadata comment, and `build.py` wraps it in a shared head/footer
shell and writes plain HTML into the repo root and per-page directories. The
generated HTML is committed, so a static host can serve the repo as-is.

## Commands

```bash
python3 build.py            # regenerate all HTML + sitemap.xml  (npm run build)
python3 tools/check_links.py <base-url>   # needs a running server
python3 tools/sync_fee_schedule.py        # refresh the charges page figures
python3 tools/check_charges.py            # assert the charges page quotes no amount of its own
npm test                    # contact-form, APK download and release-info tests
```

`check_links.py` defaults to `http://localhost:8080`, so start one first:

```bash
python3 -m http.server 8080 &
python3 tools/check_links.py
```

Run `npm install` before `npm test`, `nodemailer` is required by the test
harness and is not vendored.

## Editing pages

Edit `src/pages/*.html`, never the generated `index.html` / `<slug>/index.html`
files directly, the next build overwrites them. Generated output is committed,
so a content change needs a rebuild *and* the rebuilt files staged together.

A page partial begins with an HTML comment of `key: value` lines
(`title`, `description`, `robots`, optional `jsonld`). Values may contain
colons, so only the first colon separates.

## The APK download

The download page's button points at `/api/download`, not at a GitHub release
URL. That indirection is deliberate: the release asset name is not stable. The
build workflow's release step uploads it as `Coopvest-Africa.apk` (it renames on
upload), but the tag-push step and manually published releases carry the raw
`app-release.apk`. Linking a literal filename broke the button once already.

`api/download.js` resolves the newest `.apk` asset at request time, so the
button works whichever name a given release used.

**The app repository is private, and that governs the design.** An anonymous
`GET` of a private release asset returns **404** — it does not redirect to the
file. So the handler cannot hand the browser `browser_download_url`; it resolves
the asset id with a server-side token and asks
`/releases/assets/<id>` with `Accept: application/octet-stream`. GitHub answers
that with a 302 to `release-assets.githubusercontent.com`, and *that* URL is
readable without credentials. The token never reaches the browser, and the ~90 MB
file goes from GitHub to the visitor directly — do not be tempted to stream it
through the function, since a serverless response body is capped far below that
size.

`APK_GITHUB_TOKEN` is therefore required, with read access to the app repo. The
workflow's own `GITHUB_TOKEN` is scoped to this repository and cannot see it. Add
it once as a repository secret; the deploy workflow pushes it into the Vercel
project before building, so the functions have it at runtime too.
Without the secret the API answers 404 and the page shows its "download is not
available" notice — the failure is visible rather than a button that 404s.

Only the resolved *asset id* is cached in-process. The signed URL must not be
cached: it expires within minutes, so a cached copy would hand the next visitor
a dead link. The handler sends 302 with `no-store` for the same reason.

On failure it redirects to `/download/?apk=unavailable` (our own page) rather
than to the repository's releases page, which is a 404 for a signed-out visitor.

The download page also shows the current build's SHA-256 digest, so a visitor
can verify the file rather than trusting the link. Those values change with
every build, so `api/release-info.js` resolves them from the same release (the
digest is parsed out of the release body) and `site.js` refreshes the fields on
load. The page ships static fallback values, so it is correct without
JavaScript and stays correct if the handler is unreachable.

`api/release-info.js` deliberately returns no release URL: the release page is a
404 for visitors, so linking it would be a dead link.

Those static values do not update themselves, so they drifted: the page shipped
build 291's digest while the live release was build 323, and a no-JS visitor was
told to verify a file against a digest that matched nothing. `tools/sync_release_fallback.py`
now rewrites them from the live release, and the deploy workflow runs it (then
`build.py`) before `vercel build`, so the deployed page always carries the real
values. Run it after publishing a new APK; `--check` fails if the fallback is
stale. It derives the values with the same regexes as `api/release-info.js`, so
the static and runtime paths cannot disagree. It needs `APK_GITHUB_TOKEN` too,
and that workflow step is `continue-on-error`, so a missing secret leaves a
stale digest rather than failing the deploy — check the page after a deploy if
the token was ever rotated.

## The Schedule of Charges

`/charges/` publishes every charge the cooperative applies: the registration fee,
the minimum monthly contribution, the monthly administrative fee and its levies,
the late repayment fine, the interest rate on each loan product, and the charges
that explicitly do **not** apply.

None of those figures are written in this repository. They come from
`GET /api/v1/fees` on the backend, which derives them from
`backend/src/config/feeDisclosure.js` — the same module the routes that levy a
charge import. `tools/sync_fee_schedule.py` fetches the response into
`src/data/fee-schedule.json`, and `build.py` renders the tables from that file
through the `{{FEE_TABLE}}`, `{{INTEREST_TABLE}}`, `{{NOT_CHARGED}}` and
`{{FEE_VERSION}}` tokens in `src/pages/charges.html`.

Two rules keep that honest:

- **`build.py` never calls the network.** It runs offline in the Verify job and
  its output is committed, so a fetch inside it would make CI depend on the
  backend being up and would let the committed pages change without a commit.
  That is why the fetch lives in `tools/sync_fee_schedule.py`, the same split as
  the release fallback above.
- **The page may not contain a naira figure.** `tools/check_charges.py` fails the
  build if it finds one, and also if a token is missing. A hand-typed amount is
  the failure this whole arrangement exists to prevent: it would sit on the page
  unchanged while the backend moved on, and a member would rely on it.

`build.py` refuses to build at all if `src/data/fee-schedule.json` is missing or
carries no charges, so the page cannot ship with the amounts silently absent.

The deploy workflow runs the sync before `vercel build`. On a **push** it fails
if it cannot reach the backend: a stale digest misleads a cautious visitor, but a
stale price is worse, because it is the figure a member uses to decide what they
can afford. If the fetch fails the deploy stops and the previous, correct
deployment stays live. On a **pull request** it warns and builds from the
committed figures instead, so a reviewer can still open the preview; the page is
something to look at, not a price anyone is charged.

So when a charge changes in `backend/src/config/feeDisclosure.js`, run:

```bash
python3 tools/sync_fee_schedule.py && python3 build.py
```

and commit both the data file and the rebuilt pages.

## Photography

Originals are uploaded to `download/`. They arrive large and mislabelled: every
`coopvest-*.jpg` is actually PNG data under a `.jpg` extension, which is the wrong
format for a photograph and about five times the necessary size. Never serve
them directly.

`tools/make_photo_assets.py` re-encodes each one to the size its slot needs and
writes both a JPEG fallback and a WebP into `assets/img/`. Roughly 4-8 MB per
source becomes 24-150 KB. Run it after adding or replacing a photo:

```bash
python3 tools/make_photo_assets.py
```

Each entry in `PHOTOS` carries a vertical `bias` for the crop. Photographs of
people crop badly from the centre, a centre crop of a standing subject cuts off
heads, so the bias keeps the crop window towards the upper part of the frame
where the faces are. Most of the supplied photos already match their target
aspect and are only scaled; two are cropped horizontally, evenly from each side.

Place a photo in a page with the `photo` class and a `photo-frame` wrapper:

```html
<div class="photo-frame photo-frame--4x3">
  <img class="photo" src="/assets/img/community-team.jpg" alt="…" width="1200" height="900" />
</div>
```

`build.py` wraps any such `<img>` in a `<picture>` with a WebP `<source>` when a
`.webp` sibling exists, so authors write a plain `<img>` and browsers that support
WebP get the smaller file. The hero image (`class="hero__photo"`) is covered too,
since it is the largest image on the landing page. Tags may be written as either
`<img ...>` or `<img ... />`; the build normalises the closing so it never emits
`/ />`. Add `photo-frame--dark` for artwork that is a dark
scene rather than a photo of people (the device mockup), so it does not read as a
black rectangle on a light border.

Photographs are the one place the design breaks its flat bordered-card rule, a
real face carries more trust than another bordered box. Keep them out of the
hero unless the overlay is dark enough; white text over an undimmed photo will
fail contrast.

### Illustrations

Alongside photography, some explainers are hand-authored SVG diagrams in
`assets/img/illustration-*.svg`. They are drawn to the palette (`--brand-*`
greens, `--accent-*` gold) rather than being stock art, so they read as the same
product as the app. There is no generator for these, they are edited as source.

Place one with the `illustration-frame` class, which gives the tinted surround
the dark `photo-frame--dark` treatment would otherwise give a diagram:

```html
<figure class="illustration-frame reveal" style="margin:0">
  <img src="/assets/img/illustration-savings-growth.svg" alt="…" width="520" height="380" />
</figure>
```

Rules that keep them consistent:

- **`width`/`height` on the `<img>` must match the SVG's `viewBox`**, or the
  slot reserves the wrong aspect ratio before the file loads.
- **Animation is decoration and must degrade.** Each SVG carries a
  `prefers-reduced-motion: reduce` block that switches its animations off, and
  entrance fades must not leave an element at zero opacity in that mode.
- **Give every SVG a `<title>`/`<desc>` and `role="img"`,** and give the `<img>`
  a real `alt` that says what the diagram shows, since it carries information
  the surrounding copy does not always repeat.
- They are plain `<img>` with an `.svg` source, so `build.py`'s WebP pass skips
  them automatically (it only rewrites `.jpg`/`.jpeg`/`.png`).

## Responsive

The layout is fluid, not breakpoint-driven. Two rules do most of the work:

- **`minmax(0, …)` on every grid track, plus `min-width: 0` on grid and flex
  children.** A grid child defaults to `min-width: auto`, so one wide child, a
  five-column rate table, a long unbroken string, expands its track and pushes
  the whole page sideways. This was the cause of a real bug: `.split` used
  `1.05fr 0.95fr`, so the loans comparison table made every phone page scroll
  horizontally.
- **Fluid display type and section spacing.** The steps at `--step-3` and below
  are fixed, because body copy should not shrink on a small screen; `--step-4`,
  `--step-5` and `--sp-7..9` are `clamp()`s so headlines and section rhythm
  scale instead of jumping at a breakpoint.

Two audits cover this, both needing a running server:

```bash
python3 -m http.server 8080 &
python3 tools/audit_responsive.py    # horizontal overflow, 15 pages x 9 widths
python3 tools/audit_usability.py     # tap targets, text size, table scrolling
```

`audit_responsive.py` reports any element wider than the viewport and the
document `scrollWidth`, which is the definitive test for a sideways-scrolling
page. `audit_usability.py` fails on anything below the WCAG 2.2 AA 24x24
minimum and merely advises below the stricter 44px, so a text link whose width
matches its label is not reported as broken. Both need Playwright
(`pip install playwright && python3 -m playwright install chromium`).

Other mobile specifics worth keeping: the hero photo and the decorative aurora
are both capped to the container so they cannot widen the page; the skip link
hides with `clip-path` rather than `left: -9999px`, because the latter really
does extend the scrollable area; form fields are set to 16px so iOS Safari does
not zoom the page on focus; the rate table keeps its first column sticky while
the rest scrolls; and below 560px the header's two calls to action move into the
sticky bar at the foot of the page, where a thumb can reach them.

## Membership terminology

The product has two contribution routes, and the copy must always reflect both.
The mobile app's own wording is the reference:

- **Salary Deduction**: the employer deducts each month and remits. Requires
  employment details. For employees of a partner employer or cooperative.
- **Direct Deposit**: the member pays by bank transfer, card or USSD. No
  employment details needed. For everyone not on a partner payroll, including
  the self-employed.

A member can switch between them from the app's Membership screen.

This matters because the site originally described the audience as "salaried
workers" only (thirteen places), which excluded every direct depositor, and the
"Who can join" FAQ actively told them they could not. When writing copy, test it
against both routes: "salaried workers and direct savers" rather than "salaried
workers". Wording that describes the salary route specifically (payroll cycles,
remittance, employer authorisation) is fine and should stay as it is.

The contact form's topic options are mirrored in an allowlist in
`api/contact.js`, and `tools/check_topics.py` fails the build if the two drift. A mismatch makes the form reject every submission regardless of what the visitor
picks. The build runs it automatically.

## Structured data

`build.py` generates the JSON-LD for every page rather than each partial
carrying its own, so the brand details cannot drift apart:

- an `Organization` node on every page, defined once as `ORGANIZATION`
- a `BreadcrumbList` on interior pages, labelled from the page's own title
- a `FAQPage` on any page containing `<details>`/`faq__body` markup

The FAQ schema is *derived* from the rendered questions and answers, so the
markup always matches what the reader sees, which is what the search guidelines
require, and it means editing the visible copy updates the schema automatically.
A partial may still declare its own `jsonld:` line; that is emitted alongside the
generated blocks, not instead of them.

If you change the contact address or brand description, change it in
`ORGANIZATION`, not in each page.

## Navigation and scroll behaviour

`site.js` sets `data-scrolled` on the header, fills the reading-progress bar and
reveals the back-to-top control from one rAF-throttled scroll listener. The
header compaction is a layout change and still happens under
`prefers-reduced-motion`; the smooth scroll-to-top does not.

The mobile action bar (`.mobile-cta`) is display-only below 620px and the body
takes matching bottom padding so it never covers the end of a page. The
back-to-top button moves up to clear it.

## Print

There is a `@media print` block at the end of `site.css`. Policy and legal pages
get printed, to keep on file or hand to an employer, so the dark sections are
forced to black on white, the navigation and floating controls are hidden, and
external link destinations are printed after the link text.

## Colour and branding

`assets/css/site.css` is the single source of truth for colour, declared as
custom properties under `:root`. The palette is taken from the Coopvest mobile
app (emerald + gold) so the site and the app read as one product:

- `--brand-600/700/800`, `#1b5e20` / `#2e7d32` / `#0f3d14`
- `--accent-600/700`, `#f2b705` / `#dba400` (gold; dark text on gold via `--on-accent`)
- Surfaces `--bg`, `--surface`, `--border`; text `--ink`, `--ink-muted`

Keep every colour a token. Gold is an accent, reserved for one action per view. White text on gold is only 1.82:1 and fails WCAG AA, so gold fills must use
`--on-accent`. Prefer grepping for stray hex literals after a palette change;
several one-off values (deep navy section backgrounds, badge washes) were
originally hardcoded outside the token block.

`build.py` sets `<meta name="theme-color">` and `site.webmanifest` mirrors it. Update those alongside the CSS.

## Logo and icon assets

`tools/make_logo_assets.py` derives every logo and icon the site ships from
`assets/brand/coopvest-mark.png`, there is one source image, not several. That
mark is byte-identical to the mobile app's
`assets/images/splash-logo-transparent.png` and to the copy uploaded under
`download/`, so the header, footer, favicons, app icons, About page and social
card all trace back to the same file. Do not recolour the mark, it is shared
app artwork.

The original `coopvest-lockup.jpg` scan is kept as supplied artwork but is no
longer used for any output; its 96px render was visibly soft. If you need to
re-derive anything, use the mark.

The mark stacks four bands, emblem, "COOPVEST AFRICA" wordmark, then two
tagline lines. The header/footer lockup takes the first two (y < 392), because
the baked-in tagline is unreadable at header size and the shell already renders
"Building Wealth Together" as live text. The `emblem` crop feeds `logo-mark.png`
for external/partner use.

If you change a logo's crop or dimensions, update the `width`/`height`
attributes on the `<img>` tags in `build.py`, they are hardcoded and were left
stale once already, which reserves the wrong aspect ratio before the image loads.
The current lockup is 139x96.

Both `tools/*.py` scripts originally hardcoded `/workspace/project` paths, which
wrote outside the repo when run from a checkout. They now resolve paths relative
to the script (`pathlib.Path(__file__).resolve().parent.parent`); keep it that
way.

## Motion and accessibility

Animation is decoration, never information. Every animated element must degrade
under `prefers-reduced-motion: reduce`, the CSS collapses `.reveal` and the
ticker, and `initReveal` / `initCounters` in `assets/js/site.js` check the media
query and render final values immediately. The page must also work with
JavaScript disabled; `site.js` is progressive enhancement only.

The contact form's client validation is for fast feedback only, `api/contact`
validates again server-side.

## Loan eligibility: the six-month rule

The site states that a member becomes eligible to apply for a loan after
**six months of consistent contributions**, meaning one contribution in each of
six consecutive months. This appears on Loans (eligibility paragraph, checklist
and a notice on gaps), FAQs (two questions), How it works, Home, Products and
Disclosures section 7.

Two things to know before touching that copy:

- **The app does not enforce it yet.** `backend/src/lib/loanPolicy.js` in the
  Latest-Coopvest repo records the 6-month rule as *deliberately disabled while
  the platform is in testing*, and `loan_application_screen.dart` has
  `isEligible = true` with the real membership/contribution check commented out
  beside a "restore when testing is complete" note. The published copy is
  therefore the intended policy, not current behaviour. If the rule is changed
  or re-enabled, the site copy must move with it.
- **The app counts the requirement two ways.** The screen derives it from
  membership duration *and* from unique contribution months in the trailing six,
  and its own wording is "6-month membership and contribution requirements".
  The site copy deliberately says only "consistent contributions" because that
  is the part the visitor controls, but do not let the two drift further apart
  without deciding which is authoritative.

Phrase it as a minimum, never as an entitlement: the app's own not-eligible path
and Disclosures both say the six months does not guarantee approval. Keep that
framing so the figure is not read as a promise of credit.

## Contact form: the enquiry queue depends on migration 049

The live `/api/contact` handler now posts to the backend ingest first, and the
backend stores the enquiry in `contact_messages` before notifying admins.

That table is created by `backend/migrations/049_contact_messages.sql`, and
**nothing applies 048+ automatically**. The backend only bootstraps migration
`012_super_admin_governance.sql` (`src/config/governanceSchema.js`), so 049 has
to be applied to the Supabase database by hand. Until it is, the insert fails
and the visitor sees `502 delivery_failed`. (This was the original cause;
`contact_messages` was absent from the schema cache with `PGRST205`. It is now
applied — verified live, the backend ingest returns `200 {"success":true}`.)

If `/contact` starts failing again, check the table exists before touching the
handler. The old shared-inbox behaviour is gone when the backend answers, so
broken ingest means no enquiry is recorded anywhere.

### A second, subtler cause: the cold-start timeout

Even with 049 applied, `/api/contact` returned `502 delivery_failed` on the
first enquiry after an idle period, then worked on a retry. The backend runs on
Render's **free plan**, which spins down after ~15 minutes idle, and the next
request cold-starts it in 30-60s. The handler only waited **8s**
(`deliverViaBackend`'s `AbortController`), so it aborted a backend that was
healthy but not yet awake.

The fix is a 45s budget (`BACKEND_TIMEOUT_MS`, override with
`BACKEND_CONTACT_TIMEOUT_MS`) plus `functions["api/contact.js"].maxDuration: 60`
in `vercel.json` — Vercel's default function limit is 10s, so without that the
longer wait would be cut off at the platform instead. Both are pinned by tests
in `tools/test_contact_api.mjs`, because the timeout and the platform limit have
to move together.

The durable fix is to stop the backend idling (a paid Render plan, or a
keep-alive ping); the timeout only makes the site survive the sleep.
