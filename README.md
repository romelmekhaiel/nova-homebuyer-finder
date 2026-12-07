# NoVA Homebuyer Finder

Find which Virginia Housing grants and county down payment programs a household may qualify for in Fairfax, Loudoun, Arlington, Prince William and Alexandria, and estimate cash to close, monthly payment and debt-to-income.

Static site. No framework, no runtime dependencies: a small Node build script turns one data file into SEO-friendly pages.

## How it fits together

```
data/counties.json          ← ALL program data: limits, tax rates, sourceUrl + lastVerified for each program
data/source-snapshots.json  ← written by the monthly checker (do not edit)
data/partners.json          ← sponsored lenders & Realtors (empty until you sign partners)
content/guides.json         ← per-county guide text (300–500 words) + FAQs
content/programs.json       ← program landing pages (/programs/<slug>/): text, FAQs, county, optional presetPath
config/site.json            ← site URL, base path, Formspree form ID
src/template.html           ← page layout for the calculator pages
src/partner.html            ← /partner landing page
src/app.js                  ← calculator logic (reads the data embedded in each page)
src/assets/                 ← site.css (incl. print/PDF layout), favicon
scripts/build.mjs           ← validates data, builds dist/
scripts/check-sources.mjs   ← monthly change detector
tests/e2e.py                ← browser tests (optional, Playwright)
.github/workflows/
  deploy.yml                ← build + deploy to GitHub Pages on every push to main
  ci.yml                    ← validates every pull request
  check-sources.yml         ← monthly source check → opens a review PR
```

Generated pages: `/`, one page per jurisdiction (`/fairfax-county/`, `/loudoun-county/`, `/arlington-county/`, `/prince-william-county/`, `/alexandria/`, `/city-of-fairfax/`, `/falls-church/`, `/manassas/`, `/manassas-park/`), one page per entry in `content/programs.json` under `/programs/`, `/partner/`, plus `sitemap.xml`, `robots.txt` and `404.html`.

## One-time setup

1. **Pages source:** Settings → Pages → Build and deployment → Source: **GitHub Actions**.
   Do this *before* merging the multi-page version. The site is now built by `deploy.yml`, not served from the repo root.
2. **Allow the monthly PR:** Settings → Actions → General → Workflow permissions → tick **"Allow GitHub Actions to create and approve pull requests"**.
3. **Partner form:** create a free form at [formspree.io](https://formspree.io), then put its ID (the part after `/f/`) in `config/site.json` → `formspreeId`. Until then, the form shows a "not yet active" notice. Optionally set `contactEmail`.
4. **Search Console:** add the site and submit `…/sitemap.xml`. On a `github.io/<repo>` address Google ignores `robots.txt` (it only reads it at the domain root), so submitting the sitemap matters. On a custom domain it works automatically.

### Cloudflare Pages or a custom domain instead

Build command `node scripts/build.mjs`, output directory `dist`, and environment variables:

```
SITE_URL=https://your-domain.com
BASE_PATH=/
```

## Updating program data

Edit `data/counties.json` directly on GitHub and open a PR. The **Validate** check fails if a program is missing a `sourceUrl` or has a bad date, or if a guide falls outside 300–500 words. Merge it, and `deploy.yml` rebuilds the site. The "Program data last verified" badge comes from the top-level `lastVerified`.

When you confirm a figure on the official page, update that program's `lastVerified` (and the top-level one).

**Funding status.** Each program can carry `"funding": { "status": "open" | "limited" | "closed" | "check", "note": "...", "checked": "YYYY-MM-DD" }`. It shows as a badge on the program card and on its landing page. Use `check` ("Confirm with lender") whenever the official page doesn't say; never mark a program open without seeing it on the official page.

**Cities served by another jurisdiction's program.** Set `"sharesProgramsFrom": "prince_william"` (as Manassas and Manassas Park do) and the build adds that jurisdiction's programs to the city's page.

## Adding a sponsored partner

Partners appear after the buyer's estimate and action plan, never inside the calculator. They're capped at 3 cards per page and labeled Sponsored, and they're kept separate from the official program offices.

1. In `data/partners.json`, copy the `_example` object into the `partners` array and fill it in:
   - `role` is `loan_officer` or `realtor`. Loan officers must have an `nmls` ID; it's shown on the card.
   - `jurisdictions` are county ids (`fairfax`, `loudoun`, `arlington`, `prince_william`, `alexandria`) or `"all"`.
   - `specialties` use the keys in `specialtyLabels`.
   - `trustSignal` is one plain line, 90 characters max.
   - Include at least one of `phone`, `email` or `bookingUrl`.
   - `startDate` / `endDate` control when the listing shows.
2. Open a PR. The Validate check rejects missing NMLS IDs, unknown counties or specialties, and bad emails or links. Merge it, and the site redeploys.

Cards show partners serving the selected county first. They're ranked by what the buyer entered: the ADU/WDU path, SPARC, a VA loan, or the county programs they qualify for. If a county has no partners, the page shows a one-line "No featured partner in … yet" note.

### The monthly source check

On the 1st of each month, `check-sources.yml` fetches every official page referenced in the data and opens a PR (`automation/source-check`) listing:

- **figures we publish that no longer appear on the source page.** These are the most likely outdated values; each page's expected figures are listed under `watch` in `counties.json`;
- dollar amounts and rates that were added or removed since last month;
- status wording that changed (e.g. "closed" → "available");
- pages that stopped loading (moved links);
- programs not verified in 180+ days.

It **never changes program values itself**. County pages are free-form HTML, and a mis-parsed number would publish a wrong income limit with no warning. You update the numbers in that PR, then merge.

The first run records a baseline. You can also run it any time from the Actions tab (**Run workflow**).

## Local development

```bash
node scripts/build.mjs          # validate + build dist/
node scripts/build.mjs --check  # validate only
cd dist && python3 -m http.server 8000
# open http://localhost:8000 after building with BASE_PATH=/ :
BASE_PATH=/ SITE_URL=http://localhost:8000 node scripts/build.mjs

node scripts/check-sources.mjs --dry-run   # source check without writing anything
python3 tests/e2e.py                        # browser tests (pip install playwright)
```

## Disclaimer

Calculations are estimates for planning purposes only and are not financial advice, a loan approval, or an offer to lend. Sponsored placements are advertising, sold at a flat fee, not per referral.
