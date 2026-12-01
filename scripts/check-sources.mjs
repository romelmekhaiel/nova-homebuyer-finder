#!/usr/bin/env node
/**
 * Monthly source check — zero dependencies (Node 18+).
 *
 * Fetches every official page referenced in data/counties.json and reports:
 *   1. Expected figures that are MISSING from a page (e.g. the $148,000 grant
 *      limit no longer appears on Virginia Housing's limits page) → the value
 *      in our JSON is probably outdated.
 *   2. Dollar figures / rates that were ADDED or REMOVED since last month.
 *   3. Status words that appeared or disappeared ("closed", "not available").
 *   4. Pages that stopped loading (moved or broken links).
 *   5. Programs whose lastVerified date is more than STALE_DAYS old.
 *
 * It never edits program values itself: county pages are free-form HTML and a
 * mis-parsed number would publish a wrong income limit with no warning. It
 * only updates data/source-snapshots.json and writes a Markdown report that
 * the GitHub Action uses as the pull request description.
 *
 *   node scripts/check-sources.mjs            → check, update snapshots, write report
 *   node scripts/check-sources.mjs --dry-run  → check and print report only
 */
import { readFileSync, writeFileSync, existsSync, appendFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DATA_PATH = join(ROOT, "data/counties.json");
const SNAP_PATH = join(ROOT, "data/source-snapshots.json");
const REPORT_PATH = join(ROOT, ".source-check-report.md");
const DRY_RUN = process.argv.includes("--dry-run");
const STALE_DAYS = 180;
const TIMEOUT_MS = 30000;
const CONCURRENCY = 4;
const TODAY = new Date().toISOString().slice(0, 10);

const data = JSON.parse(readFileSync(DATA_PATH, "utf8"));
const snapshots = existsSync(SNAP_PATH) ? JSON.parse(readFileSync(SNAP_PATH, "utf8")) : { sources: {} };

/* ---------- which URLs to check ---------- */
const targets = new Map(); // url -> { label, expect[], statusWords[], usedBy[] }
const addTarget = (url, label, usedBy, extra = {}) => {
  if (!url || !/^https:\/\//.test(url)) return;
  const t = targets.get(url) || { url, label, expect: [], statusWords: [], usedBy: [] };
  t.usedBy.push(usedBy);
  if (extra.expect) t.expect.push(...extra.expect);
  if (extra.statusWords) t.statusWords.push(...extra.statusWords);
  if (extra.label) t.label = extra.label;
  targets.set(url, t);
};
for (const w of data.watch || []) addTarget(w.url, w.label, `watch:${w.id}`, w);
for (const p of data.statewidePrograms) addTarget(p.sourceUrl, p.name, `program:${p.id}`);
for (const c of Object.values(data.counties)) {
  for (const p of c.programs) addTarget(p.sourceUrl, p.name, `program:${p.id}`);
  addTarget(c.propertyTax?.sourceUrl, `${c.displayName} tax rate`, `tax:${c.id}`);
}
for (const r of data.resources) addTarget(r.url, r.title, `resource:${r.id}`);
for (const u of data.loanLimits?.sourceUrls || []) addTarget(u, "Loan limits", "loanLimits");
addTarget(data.virginiaHousing?.sourceUrl, "Virginia Housing limits", "virginiaHousing");

/* ---------- page → comparable facts ---------- */
const ENTITIES = { amp: "&", nbsp: " ", lt: "<", gt: ">", quot: '"', "#39": "'", rsquo: "'", ndash: "–", mdash: "—" };
function pageText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#?\w+);/g, (m, e) => ENTITIES[e] ?? (e.startsWith("#") ? String.fromCharCode(parseInt(e.slice(1), 10) || 32) : " "))
    .replace(/\s+/g, " ")
    .trim();
}

function extractFigures(text) {
  const found = new Set();
  // Dollar amounts and comma-grouped numbers ($148,000 / 148,000 / $1,249,125)
  for (const m of text.matchAll(/\$?\b\d{1,3}(?:,\d{3})+(?:\.\d{2})?\b/g)) found.add(m[0].replace(/^\$/, ""));
  // Tax-rate style decimals ($1.12, 0.865, $1.1225)
  for (const m of text.matchAll(/(?:\$\s?)?\b[0-2]\.\d{2,4}\b/g)) found.add(m[0].replace(/^\$\s?/, ""));
  // Percentages (2.5%, 10%, 80 percent)
  for (const m of text.matchAll(/\b\d{1,3}(?:\.\d{1,2})?\s?(?:%|percent\b)/gi)) found.add(m[0].replace(/\s?percent$/i, "%").replace(/\s/g, ""));
  return [...found].sort();
}

const hasFigure = (text, fig) => {
  const escaped = fig.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\d.,])${escaped}(?![\\d]|,\\d)`).test(text);
};

async function fetchPage(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; NoVA-Homebuyer-Finder-SourceCheck/1.0; monthly data verification)",
        "Accept": "text/html,application/xhtml+xml"
      }
    });
    const body = await res.text();
    return { ok: res.ok, status: res.status, finalUrl: res.url, body };
  } catch (e) {
    return { ok: false, status: 0, error: e.name === "AbortError" ? "timeout" : e.message };
  } finally {
    clearTimeout(timer);
  }
}

async function checkOne(t) {
  const prev = snapshots.sources[t.url];
  const r = await fetchPage(t.url);
  const result = { ...t, prev, fetch: { ok: r.ok, status: r.status, error: r.error, finalUrl: r.finalUrl } };
  if (!r.ok) return result;
  const text = pageText(r.body);
  const figures = extractFigures(text);
  const statusWordsPresent = t.statusWords.filter((w) => text.toLowerCase().includes(w.toLowerCase()));
  const missingExpected = t.expect.filter((f) => !hasFigure(text, f));
  const fingerprint = createHash("sha256").update(JSON.stringify({ figures, statusWordsPresent })).digest("hex").slice(0, 16);
  Object.assign(result, { figures, statusWordsPresent, missingExpected, fingerprint });
  return result;
}

async function runAll(list) {
  const out = [];
  let i = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (i < list.length) {
      const t = list[i++];
      out.push(await checkOne(t));
    }
  }));
  return out.sort((a, b) => a.url.localeCompare(b.url));
}

/* ---------- run ---------- */
const results = await runAll([...targets.values()]);
const isBaseline = Object.keys(snapshots.sources).length === 0;
const findings = { missing: [], changed: [], status: [], broken: [], recovered: [] };

for (const r of results) {
  const prev = r.prev;
  if (!r.fetch.ok) {
    if (!prev || prev.ok !== false || prev.status !== r.fetch.status) findings.broken.push(r);
    continue;
  }
  if (prev && prev.ok === false) findings.recovered.push(r);
  const prevMissing = prev?.missingExpected || [];
  if (r.missingExpected.some((f) => !prevMissing.includes(f)) || (isBaseline && r.missingExpected.length)) findings.missing.push(r);
  if (prev?.fingerprint && prev.fingerprint !== r.fingerprint) {
    r.added = r.figures.filter((f) => !(prev.figures || []).includes(f));
    r.removed = (prev.figures || []).filter((f) => !r.figures.includes(f));
    if (r.added.length || r.removed.length) findings.changed.push(r);
    const prevWords = prev.statusWordsPresent || [];
    const wordDiff = r.statusWordsPresent.filter((w) => !prevWords.includes(w)).map((w) => `+ "${w}"`)
      .concat(prevWords.filter((w) => !r.statusWordsPresent.includes(w)).map((w) => `− "${w}"`));
    if (wordDiff.length) { r.wordDiff = wordDiff; findings.status.push(r); }
  }
}

const staleCutoff = Date.now() - STALE_DAYS * 864e5;
const allPrograms = [...data.statewidePrograms, ...Object.values(data.counties).flatMap((c) => c.programs)];
const stale = allPrograms.filter((p) => Date.parse(p.lastVerified) < staleCutoff);

/* ---------- new snapshots ---------- */
const nextSnapshots = { note: "Written by scripts/check-sources.mjs. Do not edit by hand.", sources: {} };
for (const r of results) {
  const prev = r.prev || {};
  if (!r.fetch.ok) {
    nextSnapshots.sources[r.url] = { ...prev, ok: false, status: r.fetch.status, error: r.fetch.error || null, failingSince: prev.ok === false ? prev.failingSince : TODAY };
    continue;
  }
  const changed = prev.fingerprint !== r.fingerprint;
  nextSnapshots.sources[r.url] = {
    label: r.label,
    ok: true,
    fingerprint: r.fingerprint,
    lastChanged: changed ? TODAY : prev.lastChanged,
    figures: r.figures,
    statusWordsPresent: r.statusWordsPresent,
    missingExpected: r.missingExpected
  };
}
const snapshotChanged = JSON.stringify(nextSnapshots.sources) !== JSON.stringify(snapshots.sources);

/* ---------- report ---------- */
const lines = [];
const list = (arr, max = 20) => arr.slice(0, max).map((x) => `\`${x}\``).join(", ") + (arr.length > max ? ` … (+${arr.length - max} more)` : "");
const where = (r) => `[${r.label}](${r.url})`;
const needsAttention = findings.missing.length + findings.changed.length + findings.status.length + findings.broken.length > 0;

lines.push(`## Monthly source check — ${TODAY}`);
lines.push("");
lines.push(isBaseline
  ? "First run: this records a baseline of every official page so future runs can detect changes."
  : needsAttention
    ? "Some official pages changed. **Review each item, update `data/counties.json` where needed (and its `lastVerified` dates), then merge.** Merging rebuilds and redeploys the site automatically."
    : "No changes that need review.");
lines.push("");
lines.push(`Checked ${results.length} URLs: ${results.filter((r) => r.fetch.ok).length} loaded, ${results.filter((r) => !r.fetch.ok).length} failed.`);

if (findings.missing.length) {
  lines.push("", "### ⚠️ Figures we publish that no longer appear on the source page", "These are the most likely outdated values.", "");
  for (const r of findings.missing) lines.push(`- ${where(r)} — missing ${list(r.missingExpected)} (used by ${r.usedBy.join(", ")})`);
}
if (findings.status.length) {
  lines.push("", "### Program status wording changed", "");
  for (const r of findings.status) lines.push(`- ${where(r)} — ${r.wordDiff.join(", ")}`);
}
if (findings.changed.length) {
  lines.push("", "### Numbers changed on these pages", "");
  for (const r of findings.changed) {
    lines.push(`- ${where(r)} (used by ${r.usedBy.join(", ")})`);
    if (r.added.length) lines.push(`  - added: ${list(r.added)}`);
    if (r.removed.length) lines.push(`  - removed: ${list(r.removed)}`);
  }
}
if (findings.broken.length) {
  lines.push("", "### Pages that failed to load", "A moved page means the `sourceUrl` needs updating. Some government sites block automated requests; open the link to confirm.", "");
  for (const r of findings.broken) lines.push(`- ${where(r)} — ${r.fetch.error || "HTTP " + r.fetch.status} (used by ${r.usedBy.join(", ")})`);
}
if (findings.recovered.length) {
  lines.push("", "### Pages loading again", "");
  for (const r of findings.recovered) lines.push(`- ${where(r)}`);
}
if (stale.length) {
  lines.push("", `### Programs not verified in over ${STALE_DAYS} days`, "");
  for (const p of stale) lines.push(`- ${p.name} — last verified ${p.lastVerified} ([source](${p.sourceUrl}))`);
}
lines.push("", "---", "Generated by `scripts/check-sources.mjs`. It never edits program values; a person confirms each change.");
const report = lines.join("\n");

console.log(report);
if (!DRY_RUN) {
  writeFileSync(REPORT_PATH, report + "\n");
  if (snapshotChanged) writeFileSync(SNAP_PATH, JSON.stringify(nextSnapshots, null, 2) + "\n");
}
if (process.env.GITHUB_OUTPUT) {
  const open = !DRY_RUN && snapshotChanged && (isBaseline || needsAttention || stale.length > 0);
  appendFileSync(process.env.GITHUB_OUTPUT, `open_pr=${open}\nneeds_attention=${needsAttention}\ntitle=${isBaseline ? "Source check: record baseline" : needsAttention ? `Source check: ${findings.missing.length + findings.changed.length + findings.status.length} official page(s) changed` : "Source check: snapshot update"}\n`);
}
