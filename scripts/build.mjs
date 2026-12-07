#!/usr/bin/env node
/**
 * Static site build — zero dependencies (Node 18+).
 *
 *   node scripts/build.mjs            → writes dist/
 *   node scripts/build.mjs --check    → validates data only, writes nothing
 *
 * Environment overrides (for Cloudflare Pages or a custom domain):
 *   SITE_URL=https://example.com BASE_PATH=/ node scripts/build.mjs
 */
import { readFileSync, writeFileSync, mkdirSync, rmSync, cpSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "dist");
const readJson = (p) => JSON.parse(readFileSync(join(ROOT, p), "utf8"));

const config = readJson("config/site.json");
const data = readJson("data/counties.json");
const guides = readJson("content/guides.json");
const partnerData = readJson("data/partners.json");
const programPages = readJson("content/programs.json");
const template = readFileSync(join(ROOT, "src/template.html"), "utf8");

const SITE_URL = (process.env.SITE_URL || config.siteUrl).replace(/\/+$/, "");
let BASE = process.env.BASE_PATH || config.basePath || "/";
if (!BASE.startsWith("/")) BASE = "/" + BASE;
if (!BASE.endsWith("/")) BASE += "/";
// SITE_URL already includes the base path; absUrl takes a path relative to it.
const absUrl = (rel = "") => SITE_URL + "/" + rel.replace(/^\/+/, "");

/* ------------------------------------------------------------------------ */
/* Validation: fail the build rather than publish incomplete data            */
/* ------------------------------------------------------------------------ */
function validate() {
  const errors = [];
  const isDate = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
  const isUrl = (s) => typeof s === "string" && /^https:\/\/[^\s]+$/.test(s);
  if (!isDate(data.lastVerified)) errors.push("lastVerified must be YYYY-MM-DD");
  for (const k of ["defaultRate", "closingCostPct", "insurancePct", "fhaAnnualMipPct", "convMiPct", "buyerMinContributionPct"]) {
    if (typeof data.assumptions?.[k] !== "number") errors.push(`assumptions.${k} must be a number`);
  }
  for (const k of ["conformingOneUnit", "fhaOneUnit", "year"]) {
    if (typeof data.loanLimits?.[k] !== "number") errors.push(`loanLimits.${k} must be a number`);
  }
  const vh = data.virginiaHousing || {};
  if (!(vh.grantIncomeLimits?.small > 0 && vh.standardIncomeLimits?.small > 0 && vh.salesPriceLimit > 0)) errors.push("virginiaHousing limits missing");

  const ids = new Set();
  const checkProgram = (p, where) => {
    const at = `${where} › ${p.id || "(no id)"}`;
    for (const k of ["id", "name", "scope", "type", "highlightValue", "amiLabel"]) if (!p[k]) errors.push(`${at}: missing ${k}`);
    if (!isUrl(p.sourceUrl)) errors.push(`${at}: sourceUrl must be an https URL`);
    if (!isDate(p.lastVerified)) errors.push(`${at}: lastVerified must be YYYY-MM-DD`);
    if (ids.has(p.id)) errors.push(`${at}: duplicate id`);
    ids.add(p.id);
    if (!p.maxIncomeBySize && !(p.maxIncomeSmall > 0)) errors.push(`${at}: needs maxIncomeBySize or maxIncomeSmall/Large`);
    if (!Array.isArray(p.benefits) || !Array.isArray(p.steps)) errors.push(`${at}: benefits and steps must be arrays`);
  };
  (data.statewidePrograms || []).forEach((p) => checkProgram(p, "statewidePrograms"));
  for (const id of config.countyOrder) {
    const c = data.counties[id];
    if (!c) { errors.push(`counties.${id} missing`); continue; }
    if (!/^[a-z0-9-]+$/.test(c.slug || "")) errors.push(`counties.${id}: slug must be lowercase-with-dashes`);
    if (!(c.propertyTax?.ratePer100 > 0) || !isUrl(c.propertyTax?.sourceUrl)) errors.push(`counties.${id}: propertyTax.ratePer100 and sourceUrl required`);
    if (!(c.areaMedianIncome?.value > 0)) errors.push(`counties.${id}: areaMedianIncome.value required`);
    (c.programs || []).forEach((p) => checkProgram(p, `counties.${id}`));
    const g = guides[id];
    if (!g) errors.push(`content/guides.json: missing ${id}`);
    else {
      const words = g.sections.flatMap((s) => s.paragraphs).join(" ").split(/\s+/).length;
      if (words < 300 || words > 500) errors.push(`content/guides.json › ${id}: guide is ${words} words (want 300–500)`);
      if ((g.description || "").length > 165) errors.push(`content/guides.json › ${id}: description is ${g.description.length} chars (keep ≤ 160)`);
    }
  }
  for (const r of data.resources || []) if (!isUrl(r.url)) errors.push(`resources › ${r.id}: bad url`);

  // Funding status on programs
  const allPrograms = [...(data.statewidePrograms || []), ...Object.values(data.counties).flatMap((c) => c.programs || [])];
  for (const p of allPrograms) {
    if (!p.funding) continue;
    if (!["open", "limited", "closed", "check"].includes(p.funding.status)) errors.push(`${p.id}: funding.status must be open, limited, closed or check`);
    if (!p.funding.note) errors.push(`${p.id}: funding.note required`);
    if (!isDate(p.funding.checked)) errors.push(`${p.id}: funding.checked must be YYYY-MM-DD`);
  }
  for (const [id, c] of Object.entries(data.counties)) {
    if (c.sharesProgramsFrom && !data.counties[c.sharesProgramsFrom]) errors.push(`counties.${id}: sharesProgramsFrom "${c.sharesProgramsFrom}" not found`);
  }

  // Program landing pages (content/programs.json)
  const slugs = new Set();
  for (const pg of programPages) {
    const at = `content/programs.json › ${pg.slug || "(no slug)"}`;
    if (!/^[a-z0-9-]+$/.test(pg.slug || "")) errors.push(`${at}: slug must be lowercase-with-dashes`);
    if (slugs.has(pg.slug)) errors.push(`${at}: duplicate slug`);
    slugs.add(pg.slug);
    if (!allPrograms.some((p) => p.id === pg.programId)) errors.push(`${at}: unknown programId "${pg.programId}"`);
    if (!data.counties[pg.county]) errors.push(`${at}: unknown county "${pg.county}"`);
    const words = pg.sections.flatMap((x) => x.paragraphs).join(" ").split(/\s+/).length;
    if (words < 120 || words > 500) errors.push(`${at}: ${words} words of guide text (want 120–500)`);
    if ((pg.description || "").length > 160) errors.push(`${at}: description is ${pg.description.length} chars (keep ≤ 160)`);
    if (!pg.faqs?.length) errors.push(`${at}: needs FAQs`);
  }

  // Sponsored partners (data/partners.json)
  const labels = partnerData.specialtyLabels || {};
  const pids = new Set();
  for (const p of partnerData.partners || []) {
    const at = `partners › ${p.id || p.name || "(no id)"}`;
    for (const k of ["id", "name", "role", "firm", "trustSignal"]) if (!p[k]) errors.push(`${at}: missing ${k}`);
    if (pids.has(p.id)) errors.push(`${at}: duplicate id`);
    pids.add(p.id);
    if (!["loan_officer", "realtor"].includes(p.role)) errors.push(`${at}: role must be "loan_officer" or "realtor"`);
    if (p.role === "loan_officer" && !/^\d{3,10}$/.test(String(p.nmls || ""))) errors.push(`${at}: loan officers need an NMLS ID (shown on the card)`);
    if (!Array.isArray(p.jurisdictions) || !p.jurisdictions.length) errors.push(`${at}: jurisdictions required (county ids or "all")`);
    for (const j of p.jurisdictions || []) if (j !== "all" && !data.counties[j]) errors.push(`${at}: unknown jurisdiction "${j}"`);
    for (const sp of p.specialties || []) if (!labels[sp]) errors.push(`${at}: unknown specialty "${sp}"`);
    if ((p.trustSignal || "").length > 90) errors.push(`${at}: trustSignal must be 90 characters or fewer`);
    if (!p.phone && !p.email && !p.bookingUrl) errors.push(`${at}: needs a phone, email or bookingUrl`);
    if (p.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(p.email)) errors.push(`${at}: bad email`);
    if (p.bookingUrl && !isUrl(p.bookingUrl)) errors.push(`${at}: bookingUrl must be https`);
    for (const k of ["startDate", "endDate"]) if (p[k] && !isDate(p[k])) errors.push(`${at}: ${k} must be YYYY-MM-DD`);
  }
  return errors;
}

const errors = validate();
if (errors.length) {
  console.error("✖ Data validation failed:\n  - " + errors.join("\n  - "));
  process.exit(1);
}
console.log("✓ Data valid");
if (process.argv.includes("--check")) process.exit(0);

/* ------------------------------------------------------------------------ */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------ */
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const jsonForScript = (obj) => JSON.stringify(obj).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
const verifiedDate = new Date(data.lastVerified + "T12:00:00Z");
const VERIFIED_MONTH = verifiedDate.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
const VERIFIED_LONG = verifiedDate.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
const pagePath = (countyId) => (countyId ? `${data.counties[countyId].slug}/` : "");

function navHtml(activeId) {
  const item = (href, label, active) =>
    `        <li><a href="${href}" ${active ? 'aria-current="page" ' : ""}class="block whitespace-nowrap px-3 py-1.5 rounded-lg ${active ? "bg-emerald-600 text-white" : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"}">${esc(label)}</a></li>`;
  return [
    item(BASE, "All NoVA", activeId === "home"),
    ...config.countyOrder.map((id) => item(`${BASE}${pagePath(id)}`, data.counties[id].shortName, activeId === id)),
    item(`${BASE}partner/`, "For Lenders & Realtors", activeId === "partner")
  ].join("\n");
}

function brandHtml() {
  // Logo + name as one link back to the home page, on every page.
  return `      <a href="${BASE}" aria-label="${esc(config.siteName)} home" class="flex items-center gap-3 rounded-xl -m-1 p-1 hover:opacity-90 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500">
        <span class="w-9 h-9 rounded-xl bg-emerald-600 text-white flex items-center justify-center shadow-sm" aria-hidden="true">
          <svg class="w-5 h-5" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M3 10.5L12 3l9 7.5V20a1 1 0 01-1 1h-5v-6H9v6H4a1 1 0 01-1-1v-9.5z" /></svg>
        </span>
        <span>
          <span class="block text-sm sm:text-base font-extrabold text-slate-900 tracking-tight">${esc(config.siteName)}</span>
          <span class="text-[11px] text-slate-500 hidden sm:block">Northern Virginia down payment &amp; homebuyer assistance</span>
        </span>
      </a>`;
}

function footerHtml() {
  return `  <footer class="mt-10 border-t border-slate-200 bg-white no-print">
    <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 grid gap-8 md:grid-cols-3 text-sm">
      <div class="space-y-2">
        <p class="font-extrabold text-slate-900">${esc(config.siteName)}</p>
        <p class="text-xs text-slate-500">Program data last verified: <strong>${esc(VERIFIED_MONTH)}</strong>. Every program links to its official source.</p>
      </div>
      <nav aria-label="Footer" class="space-y-1.5">
        <p class="text-xs font-bold uppercase tracking-wider text-slate-500">Homebuyer guides</p>
        <ul class="space-y-1">
${config.countyOrder.map((id) => `          <li><a class="text-slate-700 hover:text-emerald-700" href="${BASE}${pagePath(id)}">${esc(data.counties[id].displayName)} programs</a></li>`).join("\n")}
        </ul>
        <p class="pt-2 text-xs font-bold uppercase tracking-wider text-slate-500">Program calculators</p>
        <ul class="space-y-1">
${programPages.map((pg) => `          <li><a class="text-slate-700 hover:text-emerald-700" href="${BASE}programs/${pg.slug}/">${esc(pg.h1.replace(/ Calculator$/, "").replace(/: Northern Virginia Calculator$/, ""))}</a></li>`).join("\n")}
          <li><a class="text-slate-700 hover:text-emerald-700" href="${BASE}partner/">Advertise as a local partner</a></li>
        </ul>
      </nav>
      <div class="space-y-2">
        <p class="text-xs font-bold uppercase tracking-wider text-slate-500">Disclaimer</p>
        <p class="text-xs text-slate-600 leading-relaxed">All calculations are estimates for planning purposes only. They do not constitute financial, legal or tax advice, a loan approval, or an offer or commitment to lend. Program rules, income limits, funding and interest rates change frequently; confirm all details with the administering agency and a licensed, Virginia Housing-approved lender before making decisions. Sponsored placements are paid advertising and are not endorsements.</p>
      </div>
    </div>
  </footer>`;
}

function guideHtml(g, countyId) {
  const heading = countyId ? `${data.counties[countyId].displayName} homebuyer guide` : "Northern Virginia homebuyer guide";
  return `    <section aria-labelledby="guide-title" class="guide mt-10 bg-white rounded-2xl shadow-sm border border-slate-200/90 p-6 sm:p-8 no-print">
      <h2 id="guide-title" class="text-xl sm:text-2xl font-extrabold text-slate-900">${esc(heading)}</h2>
      <p class="mt-1 text-xs text-slate-500">Figures checked against official sources on ${esc(VERIFIED_LONG)}.</p>
      <div class="mt-5 grid gap-8 lg:grid-cols-5">
        <article class="lg:col-span-3 space-y-5 text-[15px] leading-relaxed text-slate-700">
${g.sections.map((s) => `          <h3 class="text-base font-bold text-slate-900">${esc(s.heading)}</h3>\n${s.paragraphs.map((p) => `          <p>${esc(p)}</p>`).join("\n")}`).join("\n")}
        </article>
        <div class="lg:col-span-2">
          <h3 class="text-base font-bold text-slate-900 mb-3">Frequently asked questions</h3>
          <div class="space-y-2">
${g.faqs.map((f) => `            <details class="group rounded-xl border border-slate-200 bg-slate-50 p-4">
              <summary class="cursor-pointer text-sm font-semibold text-slate-900">${esc(f.q)}</summary>
              <p class="mt-2 text-sm text-slate-700 leading-relaxed">${esc(f.a)}</p>
            </details>`).join("\n")}
          </div>
        </div>
      </div>
    </section>`;
}

function jsonLd(g, countyId, canonical) {
  const graph = [
    {
      "@type": "WebApplication",
      "name": g.h1,
      "url": canonical,
      "applicationCategory": "FinanceApplication",
      "operatingSystem": "Any",
      "isAccessibleForFree": true,
      "description": g.description,
      "dateModified": data.lastVerified,
      ...(countyId ? { "areaServed": { "@type": "AdministrativeArea", "name": `${data.counties[countyId].displayName}, Virginia` } } : { "areaServed": { "@type": "Place", "name": "Northern Virginia" } })
    },
    {
      "@type": "FAQPage",
      "mainEntity": g.faqs.map((f) => ({ "@type": "Question", "name": f.q, "acceptedAnswer": { "@type": "Answer", "text": f.a } }))
    }
  ];
  if (countyId) {
    graph.push({
      "@type": "BreadcrumbList",
      "itemListElement": [
        { "@type": "ListItem", "position": 1, "name": "Northern Virginia", "item": absUrl() },
        { "@type": "ListItem", "position": 2, "name": data.counties[countyId].displayName, "item": canonical }
      ]
    });
  }
  return `  <script type="application/ld+json">${jsonForScript({ "@context": "https://schema.org", "@graph": graph })}</script>`;
}

function fill(tpl, vars) {
  return tpl.replace(/\{\{([A-Z0-9_]+)\}\}/g, (m, k) => {
    if (!(k in vars)) throw new Error(`Template placeholder {{${k}}} has no value`);
    return vars[k];
  });
}

function write(relPath, html) {
  const full = join(OUT, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, html);
}

/* ------------------------------------------------------------------------ */
/* Build                                                                     */
/* ------------------------------------------------------------------------ */
rmSync(OUT, { recursive: true, force: true });
mkdirSync(join(OUT, "assets"), { recursive: true });
cpSync(join(ROOT, "src/assets"), join(OUT, "assets"), { recursive: true });
cpSync(join(ROOT, "src/app.js"), join(OUT, "assets/app.js"));
writeFileSync(join(OUT, ".nojekyll"), "");

const ratePct = data.assumptions.defaultRate;
const commonVars = {
  SITE_NAME: esc(config.siteName),
  BASE,
  VERIFIED_MONTH: esc(VERIFIED_MONTH),
  VERIFIED_LONG: esc(VERIFIED_LONG),
  DEFAULT_RATE: String(ratePct),
  RATE_NOTE: esc(data.assumptions.rateNote),
  FOOTER: footerHtml(),
  BRAND: brandHtml(),
  DATA: jsonForScript({
    ...data,
    // Cities served by another jurisdiction's program (Manassas, Manassas Park → Prince William Area program).
    counties: Object.fromEntries(Object.entries(data.counties).map(([id, c]) => [id, c.sharesProgramsFrom
      ? { ...c, programs: [...c.programs, ...data.counties[c.sharesProgramsFrom].programs] }
      : c])),
    programPages: Object.fromEntries(programPages.map((pg) => [pg.programId, `programs/${pg.slug}/`])),
    partners: {
      maxCardsPerPage: partnerData.maxCardsPerPage || 3,
      specialtyLabels: partnerData.specialtyLabels,
      // Expired partners are dropped at build time; the page also checks dates.
      list: (partnerData.partners || []).filter((p) => !p.endDate || p.endDate >= new Date().toISOString().slice(0, 10))
    }
  })
};

const pages = [{ key: "home", countyId: null }, ...config.countyOrder.map((id) => ({ key: id, countyId: id }))];
const sitemap = [];

for (const { key, countyId } of pages) {
  const g = guides[key];
  const path = pagePath(countyId);
  const canonical = absUrl(path);
  const html = fill(template, {
    ...commonVars,
    TITLE: esc(g.title),
    DESCRIPTION: esc(g.description),
    CANONICAL: esc(canonical),
    JSON_LD: jsonLd(g, countyId, canonical),
    COUNTY: countyId || config.defaultCounty,
    FOCUS_PROGRAM: "",
    PRESET_PATH: "",
    NAV: navHtml(countyId || "home"),
    H1: esc(g.h1),
    LEAD: esc(g.lead),
    GUIDE: guideHtml(g, countyId)
  });
  write(join(path, "index.html"), html);
  sitemap.push({ loc: canonical, priority: countyId ? "0.9" : "1.0" });
}

/* Program landing pages */
const findProgram = (id) => [...data.statewidePrograms, ...Object.values(data.counties).flatMap((c) => c.programs)].find((p) => p.id === id);
function incomeTableHtml(prog) {
  const sizes = [1, 2, 3, 4, 5, 6, 7, 8];
  const max = (n) => (prog.maxIncomeBySize ? prog.maxIncomeBySize[n] : (n >= 3 ? prog.maxIncomeLarge : prog.maxIncomeSmall));
  const min = (n) => (prog.minIncomeBySize ? prog.minIncomeBySize[n] : (prog.minIncome || 0));
  const money = (v) => (v == null ? "Not published" : "$" + Number(v).toLocaleString("en-US"));
  const anyMin = sizes.some((n) => min(n) > 0);
  return `<table class="w-full text-sm">
            <thead><tr class="text-left text-slate-500"><th scope="col" class="py-1.5 pr-3 font-semibold">Household size</th>${anyMin ? '<th scope="col" class="py-1.5 pr-3 font-semibold">Minimum income</th>' : ""}<th scope="col" class="py-1.5 font-semibold">Maximum income</th></tr></thead>
            <tbody>${sizes.map((n) => `<tr class="border-t border-slate-100"><td class="py-1.5 pr-3">${n}${n === 8 ? "+" : ""} ${n === 1 ? "person" : "people"}</td>${anyMin ? `<td class="py-1.5 pr-3 font-mono">${money(min(n))}</td>` : ""}<td class="py-1.5 font-mono">${money(max(n))}</td></tr>`).join("")}</tbody>
          </table>`;
}
const FUNDING_LABEL = { open: "Open", limited: "Limited funds", closed: "Closed", check: "Confirm with lender" };
function programGuideHtml(pg) {
  const prog = findProgram(pg.programId);
  const dateLong = (iso) => new Date(iso + "T12:00:00Z").toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
  return `    <section aria-labelledby="guide-title" class="guide mt-10 bg-white rounded-2xl shadow-sm border border-slate-200/90 p-6 sm:p-8 no-print">
      <h2 id="guide-title" class="text-xl sm:text-2xl font-extrabold text-slate-900">${esc(prog.name)}: program guide</h2>
      <p class="mt-1 text-xs text-slate-500">Figures checked against the official program page on ${esc(dateLong(prog.lastVerified))}.</p>
      <div class="mt-5 grid gap-8 lg:grid-cols-5">
        <article class="lg:col-span-3 space-y-5 text-[15px] leading-relaxed text-slate-700">
${pg.sections.map((x) => `          <h3 class="text-base font-bold text-slate-900">${esc(x.heading)}</h3>\n${x.paragraphs.map((p) => `          <p>${esc(p)}</p>`).join("\n")}`).join("\n")}
          <h3 class="text-base font-bold text-slate-900">Income limits (${esc(prog.amiLabel)})</h3>
          ${incomeTableHtml(prog)}
          <p class="text-xs text-slate-500">Counts the gross income of every adult who will live in the home.${prog.maxPurchasePrice ? ` Maximum home price: $${prog.maxPurchasePrice.toLocaleString("en-US")}.` : ""}</p>
        </article>
        <div class="lg:col-span-2 space-y-4">
          <div class="rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm space-y-1.5">
            <p><strong>Assistance:</strong> ${esc(prog.type)}</p>
            <p><strong>First-time buyers only:</strong> ${prog.requiresFirstTimeBuyer ? (prog.repeatBuyerNote ? "Yes, with exceptions" : "Yes") : "No"}</p>
            ${prog.funding ? `<p><strong>Funding:</strong> ${esc(FUNDING_LABEL[prog.funding.status])}. ${esc(prog.funding.note)} <span class="text-slate-500">(checked ${esc(dateLong(prog.funding.checked))})</span></p>` : ""}
            <p><a class="text-emerald-700 font-semibold underline underline-offset-2" href="${esc(prog.sourceUrl)}" target="_blank" rel="noopener noreferrer">Official program page ↗</a></p>
          </div>
          <h3 class="text-base font-bold text-slate-900">Frequently asked questions</h3>
          <div class="space-y-2">
${pg.faqs.map((f) => `            <details class="group rounded-xl border border-slate-200 bg-slate-50 p-4">
              <summary class="cursor-pointer text-sm font-semibold text-slate-900">${esc(f.q)}</summary>
              <p class="mt-2 text-sm text-slate-700 leading-relaxed">${esc(f.a)}</p>
            </details>`).join("\n")}
          </div>
        </div>
      </div>
    </section>`;
}

for (const pg of programPages) {
  const path = `programs/${pg.slug}/`;
  const canonical = absUrl(path);
  const prog = findProgram(pg.programId);
  const ld = JSON.parse(jsonLd(pg, pg.county, canonical).replace(/^\s*<script type="application\/ld\+json">/, "").replace(/<\/script>$/, ""));
  ld["@graph"] = ld["@graph"].filter((n) => n["@type"] !== "BreadcrumbList");
  ld["@graph"].push({
    "@type": "BreadcrumbList",
    "itemListElement": [
      { "@type": "ListItem", "position": 1, "name": "Northern Virginia", "item": absUrl() },
      { "@type": "ListItem", "position": 2, "name": data.counties[pg.county].displayName, "item": absUrl(pagePath(pg.county)) },
      { "@type": "ListItem", "position": 3, "name": prog.name, "item": canonical }
    ]
  });
  const html = fill(template, {
    ...commonVars,
    TITLE: esc(pg.title),
    DESCRIPTION: esc(pg.description),
    CANONICAL: esc(canonical),
    JSON_LD: `  <script type="application/ld+json">${jsonForScript(ld)}</script>`,
    COUNTY: pg.county,
    FOCUS_PROGRAM: esc(pg.programId),
    PRESET_PATH: esc(pg.presetPath || ""),
    NAV: navHtml(pg.county),
    H1: esc(pg.h1),
    LEAD: esc(pg.lead),
    GUIDE: programGuideHtml(pg)
  });
  write(join(path, "index.html"), html);
  sitemap.push({ loc: canonical, priority: "0.8" });
}

/* Partner page */
const partnerTpl = readFileSync(join(ROOT, "src/partner.html"), "utf8");
const formReady = Boolean(config.formspreeId);
if (!formReady) console.warn("⚠ config/site.json formspreeId is empty — the /partner form will show a 'not yet active' notice.");
const partnerCanonical = absUrl("partner/");
write("partner/index.html", fill(partnerTpl, {
  ...commonVars,
  TITLE: esc(`Advertise to Northern Virginia Homebuyers | ${config.siteName}`),
  DESCRIPTION: esc("Sponsorship placements for Northern Virginia loan officers and Realtors on county homebuyer assistance pages."),
  CANONICAL: esc(partnerCanonical),
  NAV: navHtml("partner"),
  FORM_ACTION: formReady ? `https://formspree.io/f/${encodeURIComponent(config.formspreeId)}` : "",
  FORM_DISABLED: formReady ? "" : "disabled",
  FORM_NOTICE: formReady ? "" : `<p class="p-3 rounded-xl bg-amber-50 border border-amber-200 text-sm text-amber-950">The inquiry form isn't active yet.${config.contactEmail ? ` Email <a class="underline" href="mailto:${esc(config.contactEmail)}">${esc(config.contactEmail)}</a> instead.` : ""}</p>`,
  SPECIALTY_CHECKBOXES: Object.entries(partnerData.specialtyLabels || {}).map(([k, label]) => `<label class="flex items-center gap-2 text-sm text-slate-700"><input type="checkbox" name="specialties" value="${esc(label)}" class="h-4 w-4 rounded border-slate-300 text-emerald-600"> ${esc(label)}</label>`).join("\n                "),
  COUNTY_CHECKBOXES: config.countyOrder.map((id) => `<label class="flex items-center gap-2 text-sm text-slate-700"><input type="checkbox" name="counties" value="${esc(data.counties[id].displayName)}" class="h-4 w-4 rounded border-slate-300 text-emerald-600"> ${esc(data.counties[id].displayName)}</label>`).join("\n                ")
}));
sitemap.push({ loc: partnerCanonical, priority: "0.4" });

/* 404 */
write("404.html", `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Page not found | ${esc(config.siteName)}</title><link rel="stylesheet" href="${BASE}assets/site.css"></head>
<body style="font-family:Inter,system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem;color:#0f172a">
<h1>Page not found</h1><p>Try one of the county homebuyer pages:</p><ul>
${config.countyOrder.map((id) => `<li><a href="${BASE}${pagePath(id)}">${esc(data.counties[id].displayName)}</a></li>`).join("\n")}
<li><a href="${BASE}">All Northern Virginia</a></li></ul></body></html>
`);

/* sitemap + robots */
write("sitemap.xml", `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${sitemap.map((u) => `  <url><loc>${esc(u.loc)}</loc><lastmod>${data.lastVerified}</lastmod><priority>${u.priority}</priority></url>`).join("\n")}
</urlset>
`);
write("robots.txt", `User-agent: *\nAllow: /\nSitemap: ${absUrl("sitemap.xml")}\n`);

console.log(`✓ Built ${sitemap.length} pages into dist/ (base ${BASE}, site ${SITE_URL})`);
if (!existsSync(join(OUT, "index.html"))) process.exit(1);
