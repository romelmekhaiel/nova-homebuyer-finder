"""End-to-end checks for the built site (dist/).

Usage:
    node scripts/build.mjs
    python3 tests/e2e.py [path-to-chrome]

Serves dist/ under the GitHub Pages base path and drives it with Playwright.
"""
import http.server
import json
import socketserver
import sys
import tempfile
import threading
import xml.etree.ElementTree as ET
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
CONFIG = json.loads((ROOT / "config/site.json").read_text())
DATA = json.loads((ROOT / "data/counties.json").read_text())
GUIDES = json.loads((ROOT / "content/guides.json").read_text())
PROGRAM_PAGES = json.loads((ROOT / "content/programs.json").read_text())
BASE = CONFIG["basePath"]
CHROME = sys.argv[1] if len(sys.argv) > 1 else None

# Serve dist/ at BASE (e.g. /nova-homebuyer-finder/) like GitHub Pages does.
www = Path(tempfile.mkdtemp())
(www / BASE.strip("/")).symlink_to(ROOT / "dist")


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **k):
        super().__init__(*a, directory=str(www), **k)

    def log_message(self, *a):
        pass


httpd = socketserver.TCPServer(("127.0.0.1", 0), Handler)
PORT = httpd.server_address[1]
threading.Thread(target=httpd.serve_forever, daemon=True).start()
ORIGIN = f"http://127.0.0.1:{PORT}"

failures = []


def check(cond, msg):
    print(("  ok   " if cond else "  FAIL ") + msg)
    if not cond:
        failures.append(msg)


SNAP = """() => {
  const a = window.__novaApp;
  const r = a.evaluateEligibility();
  const sim = a.appState.annualIncome > 0 ? a.runSimulation(r.programs, r.householdAmiPercent) : null;
  const by = (s) => r.programs.filter(p => p.status === s).map(p => p.id);
  return { eligible: by('eligible'), conditional: by('conditional'), ineligible: by('ineligible'),
           sim: sim && { aid: sim.totalAid, need: sim.cashNeededWithoutAid, loan: sim.loanLabel, dti: sim.backDti,
                         taxes: sim.taxes, stack: sim.stack.map(s => s.name) } };
}"""

pages = [("home", None)] + [(cid, DATA["counties"][cid]["slug"]) for cid in CONFIG["countyOrder"]]

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=CHROME, args=["--no-sandbox"]) if CHROME else p.chromium.launch()
    ctx = browser.new_context()
    ctx.route("**/*", lambda route: route.abort() if not route.request.url.startswith(ORIGIN) else route.continue_())
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))

    def open_page(path):
        page.goto(ORIGIN + path)
        page.wait_for_function("window.__novaApp !== undefined")

    print("\n== Page structure & SEO ==")
    for key, slug in pages:
        path = BASE + (f"{slug}/" if slug else "")
        open_page(path)
        g = GUIDES[key]
        county = key if slug else CONFIG["defaultCounty"]
        info = page.evaluate("""() => ({
          title: document.title,
          desc: document.querySelector('meta[name=description]').content,
          canonical: document.querySelector('link[rel=canonical]').href,
          ogUrl: document.querySelector('meta[property="og:url"]').content,
          h1: [...document.querySelectorAll('h1')].map(h => h.textContent.trim()),
          county: document.getElementById('county-select').value,
          ld: [...document.querySelectorAll('script[type="application/ld+json"]')].map(s => s.textContent),
          guideWords: (document.querySelector('.guide article')?.innerText || '').split(/\\s+/).length,
          faqs: document.querySelectorAll('.guide details').length,
          partnerTitle: document.getElementById('partners-title')?.textContent,
          partnerInfoHref: document.querySelector('#partners-section a[href$="partner/"]')?.getAttribute('href'),
          order: (() => { const ids = ['simulator-output-card', 'checklist-container', 'partners-section', 'official-offices', 'guide-title'];
                          const els = ids.map(id => document.getElementById(id));
                          return els.every(Boolean) && els.every((el, i) => i === 0 || (els[i - 1].compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)); })(),
          partnersInsideCalc: !!document.getElementById('simulator-output-card').closest('div').querySelector('#partners-section'),
          recruitCopyInMain: document.querySelector('main').innerText.includes('Are you a NoVA Loan Officer'),
          brand: (() => { const a = document.querySelector('header a[aria-label$=" home"]'); return a ? [a.getAttribute('href'), !!a.querySelector('svg'), a.innerText.includes('NoVA Homebuyer Finder')] : null; })(),
          emptyPartners: document.getElementById('partners-list').innerText,
          offices: [...document.querySelectorAll('#official-offices-list li')].map(li => li.innerText),
          badge: document.querySelector('.trust-badge')?.textContent.replace(/\\s+/g, ' ').trim(),
          footer: document.querySelector('footer')?.innerText || '',
          reportBtn: !!document.getElementById('print-report-btn'),
          navCurrent: document.querySelector('nav [aria-current=page]')?.textContent,
          url: location.pathname + location.search
        })""")
        print(f"-- {path}")
        check(info["title"] == g["title"], f"title = {g['title'][:50]}…")
        check(info["desc"] == g["description"], "meta description")
        check(urlparse(info["canonical"]).path == path and info["ogUrl"] == info["canonical"], "canonical + og:url")
        check(info["h1"] == [g["h1"]], f"single H1: {info['h1']}")
        check(info["county"] == county, f"county preselected: {info['county']}")
        ld = json.loads(info["ld"][0]) if info["ld"] else {}
        faq = [n for n in ld.get("@graph", []) if n.get("@type") == "FAQPage"]
        check(len(faq) == 1 and len(faq[0]["mainEntity"]) == len(g["faqs"]) == info["faqs"], f"FAQPage JSON-LD with {len(g['faqs'])} questions")
        if slug:
            check(300 <= info["guideWords"] <= 520, f"guide length {info['guideWords']} words")
        check(info["partnerTitle"] == "Local Virginia Housing Lenders & NoVA Realtors" and info["partnerInfoHref"] == BASE + "partner/", "partner section + Partner info link")
        check(info["order"], "order: estimate → action plan → partners → official offices → guide")
        check(not info["recruitCopyInMain"], "no partner recruitment copy in the buyer flow")
        check(info["brand"] == [BASE, True, True], f"logo + name is one link to the home page: {info['brand']}")
        cname = DATA["counties"][county]["displayName"]
        check(f"No featured partner in {cname} yet" in info["emptyPartners"] and "Become a partner" in info["emptyPartners"], f"compact empty state for {cname}")
        check(2 <= len(info["offices"]) <= 4 and any("housing counselor" in o.lower() for o in info["offices"]), f"official offices listed separately ({len(info['offices'])}) incl. HUD counselor")
        check("Program data last verified" in (info["badge"] or ""), f"trust badge: {info['badge']}")
        check("estimates for planning purposes only" in info["footer"] and "financial" in info["footer"], "footer disclaimer")
        check(info["reportBtn"], "Download / Print Report button")
        check(info["url"] == path, f"URL stays clean on load: {info['url']}")

    print("\n== Calculator scenarios ==")
    def scenario(path, label, setup):
        open_page(path)
        base = {"annualIncome": 92000, "cashSavings": 15000, "monthlyDebts": 400}
        page.evaluate("(s) => { Object.assign(window.__novaApp.appState, s); window.__novaApp.updateDashboard(); }", {**base, **setup})
        snap = page.evaluate(SNAP)
        print(f"-- {label}: E={snap['eligible']} C={snap['conditional']}")
        return snap

    ffx = BASE + "fairfax-county/"
    s = scenario(ffx, "Fairfax default", {})
    check(s["sim"]["aid"] <= s["sim"]["need"], "aid never exceeds need")
    check("va-housing-dpa" in s["eligible"] and "va-firsthome-dream" in s["ineligible"], "DPA eligible, FirstHome Dream closed")
    check(abs(s["sim"]["taxes"] - 425000 * 0.0112 / 12) < 1, "uses Fairfax $1.12 tax rate")
    s = scenario(BASE + "loudoun-county/", "Loudoun default", {})
    check("ldn-dpcc" in s["eligible"] and "ldn-peg" in s["conditional"] and "ldn-sparc" in s["conditional"], "Loudoun program statuses")
    check(abs(s["sim"]["taxes"] - 425000 * 0.00805 / 12) < 1, "uses Loudoun $0.805 tax rate")
    s = scenario(BASE + "arlington-county/", "Arlington $700k", {"targetHomePrice": 700000})
    check("arl-mipap" in s["ineligible"], "MIPAP blocked above $650k")
    s = scenario(BASE + "arlington-county/", "Arlington 7 people", {"householdSize": 7})
    check("arl-mipap" in s["conditional"], "MIPAP 7-person limit unpublished → conditional")
    s = scenario(BASE + "prince-william-county/", "PWC not local", {"livesOrWorksLocal": False, "annualIncome": 70000, "householdSize": 3})
    check("pwc-fthb-home" in s["conditional"], "PWC requires local tie")
    s = scenario(ffx, "Veteran", {"isVeteranOrMilitary": True})
    check(s["sim"]["loan"] == "VA" and "va-housing-cca" in s["eligible"], "veteran → VA loan + CCA")
    s = scenario(ffx, "Repeat buyer", {"isFirstTimeBuyer": False})
    check("va-housing-plus-second" in s["eligible"] and "va-housing-dpa" in s["conditional"], "repeat buyer rules")
    rate = page.evaluate("document.getElementById('base-rate').value")
    check(float(rate) == DATA["assumptions"]["defaultRate"], f"default rate from JSON: {rate}")

    print("\n== Privacy: inputs never sit in the address bar ==")
    open_page(BASE + "fairfax-county/")
    fresh = page.evaluate("""() => ({
      income: document.getElementById('annual-income').value,
      cash: document.getElementById('cash-savings').value,
      debts: document.getElementById('monthly-debts').value,
      err: !document.getElementById('income-error').classList.contains('hidden'),
      store: localStorage.length + sessionStorage.length + document.cookie.length
    })""")
    check(fresh["income"] == "" and fresh["cash"] == "" and fresh["debts"] == "", f"form starts empty for every visitor: {fresh}")
    check(not fresh["err"], "no income error before the visitor types")
    page.fill("#annual-income", "88000")
    page.fill("#cash-savings", "20000")
    page.select_option("#household-size", "3")
    url = page.evaluate("location.pathname + location.search + location.hash")
    check(url == BASE + "fairfax-county/", f"typing does not put numbers in the URL: {url}")
    page.select_option("#county-select", "arlington")
    url = page.evaluate("location.pathname + location.search + location.hash")
    check(url == BASE + "arlington-county/", f"switching county changes only the page path: {url}")
    share = page.evaluate("window.__novaApp.buildShareUrl()")
    check("/arlington-county/?" in share and "i=88000" in share and "sv=20000" in share and "h=3" in share, f"Copy share link builds a link with the numbers: {share}")
    check(page.evaluate("localStorage.length + sessionStorage.length + document.cookie.length") == 0, "nothing stored in the browser")
    page.fill("#annual-income", "")
    page.dispatch_event("#annual-income", "input")
    check(page.evaluate("!document.getElementById('income-error').classList.contains('hidden')"), "income error appears after the visitor clears the field")

    print("\n== Opening a shared link ==")
    open_page(BASE + "loudoun-county/?i=130000&h=4&t=conv")
    st = page.evaluate("[window.__novaApp.appState.annualIncome, window.__novaApp.appState.householdSize, window.__novaApp.appState.loanType, document.getElementById('county-select').value, document.getElementById('annual-income').value, location.pathname + location.search]")
    check(st[:5] == [130000, 4, "conv", "loudoun", "130000"], f"shared link restores the numbers: {st[:5]}")
    check(st[5] == BASE + "loudoun-county/", f"numbers are then removed from the address bar: {st[5]}")
    open_page(BASE + "#i=111000&h=3&c=alexandria&p=500000&t=conv")
    st = page.evaluate("[window.__novaApp.appState.annualIncome, document.getElementById('county-select').value, location.pathname + location.search + location.hash]")
    check(st[0] == 111000 and st[1] == "alexandria" and st[2] == BASE + "alexandria/", f"old #links still open, then the URL is cleaned: {st}")
    check(page.evaluate("document.querySelectorAll('.copy-link-btn').length") == 2, "share button in header and next to the report button")

    print("\n== Sponsored partners (fake test data, injected in the browser only) ==")
    FAKE = [
      {"id": "t-lo-ffx", "name": "Test Lender A", "role": "loan_officer", "firm": "Test Mortgage", "nmls": "111111", "jurisdictions": ["fairfax"], "specialties": ["virginia_housing", "county_dpa"], "trustSignal": "Virginia Housing-approved lender", "phone": "703-555-0101", "email": "a@example.com"},
      {"id": "t-lo-adu", "name": "Test Lender B", "role": "loan_officer", "firm": "Test Bank", "nmls": "222222", "jurisdictions": ["fairfax", "loudoun"], "specialties": ["virginia_housing", "adu_wdu"], "trustSignal": "Closes ADU/WDU purchases", "bookingUrl": "https://example.com/book"},
      {"id": "t-re-ffx", "name": "Test Realtor C", "role": "realtor", "firm": "Test Realty", "license": "0225000001", "jurisdictions": ["fairfax"], "specialties": ["adu_wdu", "first_time"], "trustSignal": "Experienced with county DPA timelines", "phone": "703-555-0103"},
      {"id": "t-re-all", "name": "Test Realtor D", "role": "realtor", "firm": "Test Homes", "jurisdictions": ["all"], "specialties": ["first_time"], "trustSignal": "Serves all of Northern Virginia", "email": "d@example.com"},
      {"id": "t-lo-arl", "name": "Test Lender E", "role": "loan_officer", "firm": "Test Credit Union", "nmls": "333333", "jurisdictions": ["arlington"], "specialties": ["mipap", "virginia_housing"], "trustSignal": "Virginia Housing-approved lender", "phone": "703-555-0105"},
      {"id": "t-expired", "name": "Test Expired F", "role": "realtor", "firm": "Old Realty", "jurisdictions": ["all"], "specialties": [], "trustSignal": "Expired", "phone": "703-555-0106", "endDate": "2020-01-01"}
    ]
    def partners_on(path, state):
        open_page(path)
        return page.evaluate("""([fake, state]) => {
          const a = window.__novaApp; a.site.partners.list = fake;
          Object.assign(a.appState, {annualIncome: 92000, cashSavings: 15000, monthlyDebts: 400}, state); a.updateDashboard();
          return { ids: [...document.querySelectorAll('#partners-list .partner-card')].map(c => c.dataset.partnerId),
                   lines: [...document.querySelectorAll('#partners-list .partner-card')].map(c => c.querySelectorAll('p').length),
                   text: document.getElementById('partners-list').innerText,
                   rel: [...document.querySelectorAll('#partners-list a[target=_blank]')].map(x => x.rel),
                   scopeBtn: document.getElementById('partners-scope-btn').classList.contains('hidden') ? null : document.getElementById('partners-scope-btn').textContent };
        }""", [FAKE, state])
    r = partners_on(BASE + "fairfax-county/", {})
    check(len(r["ids"]) == 3 and "t-expired" not in r["ids"] and "t-lo-arl" not in r["ids"], f"Fairfax: max 3, county-matched, expired hidden: {r['ids']}")
    check(any(x.startswith("t-lo") for x in r["ids"]) and any(x.startswith("t-re") for x in r["ids"]), "lender and Realtor both represented")
    check(all(n == 4 for n in r["lines"]), f"every card is 4 lines: {r['lines']}")
    check("NMLS 111111" in r["text"] or "NMLS 222222" in r["text"], "loan officer NMLS shown")
    check(all("sponsored" in x for x in r["rel"]), f"outbound partner links are rel=sponsored: {r['rel']}")
    r2 = partners_on(BASE + "fairfax-county/", {"simPath": "below_market"})
    check(r2["ids"][0] in ("t-lo-adu", "t-re-ffx"), f"ADU / WDU path ranks ADU specialists first: {r2['ids']}")
    r3 = partners_on(BASE + "arlington-county/", {})
    check(set(r3["ids"]) == {"t-lo-arl", "t-re-all"}, f"Arlington shows Arlington + all-NoVA partners only: {r3['ids']}")
    r4 = partners_on(BASE + "prince-william-county/", {})
    check(r4["ids"] == ["t-re-all"] and r4["scopeBtn"] == "Show all NoVA partners", f"low inventory offers the all-NoVA toggle: {r4}")
    page.click("#partners-scope-btn")
    n_all = page.evaluate("document.querySelectorAll('#partners-list .partner-card').length")
    check(n_all == 3 and page.evaluate("document.getElementById('partners-scope-btn').textContent") == "Show Prince William only", "toggle widens to all NoVA (still max 3)")

    print("\n== Calculator upgrades ==")
    open_page(BASE + "fairfax-county/")
    st = page.evaluate("""() => ({
      pending: [...document.querySelectorAll('#programs-grid [data-status=pending]')].length,
      cards: document.querySelectorAll('#programs-grid > *').length,
      text: document.getElementById('programs-grid').innerText,
      comparison: document.getElementById('comparison-card').classList.contains('hidden')
    })""")
    check(st["cards"] > 0 and "Enter income to check" in st["text"] and "Likely Eligible" not in st["text"], f"before income: programs listed as pending ({st['cards']} cards), none marked eligible")
    check(st["comparison"], "comparison hidden until income entered")
    page.fill("#annual-income", "105000")
    page.fill("#cash-savings", "30000")
    page.fill("#monthly-debts", "400")
    page.wait_for_timeout(200)
    up = page.evaluate("""() => ({
      badges: [...document.querySelectorAll('#programs-grid')].map(e => e.innerText)[0],
      maxBtn: document.querySelector('[data-action=set-max-price]')?.dataset.price,
      cmpVisible: !document.getElementById('comparison-card').classList.contains('hidden'),
      cmpText: document.getElementById('comparison-card').innerText,
      solve: [window.__novaApp.solveMaxPrice ? 1 : 0]
    })""")
    check(any(b in up["badges"] for b in ["Open", "Limited funds", "Confirm with lender"]), "funding status badges on program cards")
    check(up["maxBtn"] and 200000 < int(up["maxBtn"]) < 900000, f"max affordable price button: ${up['maxBtn']}")
    page.click("[data-action=set-max-price]")
    page.wait_for_timeout(150)
    price = page.evaluate("window.__novaApp.appState.targetHomePrice")
    dti = page.evaluate("(() => { const a = window.__novaApp; const r = a.evaluateEligibility(); return a.runSimulation(r.programs, r.householdAmiPercent).backDti; })()")
    check(str(price) == up["maxBtn"] and dti is not None and dti <= 43.5, f"using max price sets ${price}, DTI {dti and round(dti,1)}%")
    check(up["cmpVisible"] and all(t in up["cmpText"] for t in ["DPA Grant", "Plus Second", "Cash to close", "after 5"]), "program comparison table with grant vs Plus Second")

    print("\n== New jurisdictions ==")
    for cid, shared in [("manassas", "pwc-fthb-home"), ("manassas_park", "pwc-fthb-home"), ("falls_church", "fc-ahp"), ("fairfax_city", "ffxcity-adu")]:
        open_page(BASE + DATA["counties"][cid]["slug"] + "/")
        ids = page.evaluate("window.__novaApp.evaluateEligibility().programs.map(p => p.id)")
        check(shared in ids and "va-housing-dpa" in ids, f"{cid}: shows {shared} + statewide programs")
    open_page(BASE + "alexandria/?i=90000&h=2")
    fh = page.evaluate("""() => { const a = window.__novaApp; const r = a.evaluateEligibility();
      const open = a.runSimulation(r.programs, r.householdAmiPercent, { path: 'open_market' });
      const bmr = a.runSimulation(r.programs, r.householdAmiPercent, { path: 'below_market', price: 285000 });
      return [open.localAmt, bmr.localAmt]; }""")
    check(fh[0] == 0 and fh[1] > 0, f"Alexandria FHAP only on below-market path: {fh}")

    print("\n== Program landing pages ==")
    for pg in PROGRAM_PAGES:
        path = BASE + f"programs/{pg['slug']}/"
        open_page(path)
        info = page.evaluate("""() => ({
          title: document.title, h1: [...document.querySelectorAll('h1')].map(h => h.textContent.trim()),
          county: document.getElementById('county-select').value,
          first: document.querySelector('#programs-grid > *')?.innerText || '',
          path: window.__novaApp.appState.simPath,
          table: document.querySelectorAll('.guide table tbody tr').length,
          ld: JSON.parse(document.querySelector('script[type="application/ld+json"]').textContent)['@graph'].map(n => n['@type']),
          canonical: document.querySelector('link[rel=canonical]').href
        })""")
        prog_name = next(p["name"] for p in DATA["statewidePrograms"] + [x for c in DATA["counties"].values() for x in c["programs"]] if p["id"] == pg["programId"])
        ok = (info["title"] == pg["title"] and info["h1"] == [pg["h1"]] and info["county"] == pg["county"]
              and prog_name in info["first"] and info["table"] == 8 and "FAQPage" in info["ld"] and "BreadcrumbList" in info["ld"]
              and urlparse(info["canonical"]).path == path and info["path"] == ("below_market" if pg.get("presetPath") == "below_market" else "open_market"))
        check(ok, f"{pg['slug']}: SEO tags, focus program first, income table, preset path")

    print("\n== Print / PDF report ==")
    open_page(BASE + "fairfax-county/?i=105000&h=2&sv=30000")
    page.evaluate("window.__novaApp.buildPrintSummary()")
    page.emulate_media(media="print")
    vis = page.evaluate("""() => ({
      summary: getComputedStyle(document.getElementById('print-summary')).display,
      main: getComputedStyle(document.querySelector('main')).display,
      text: document.getElementById('print-summary').innerText
    })""")
    check(vis["summary"] == "block" and vis["main"] == "none", "print shows only the report")
    check(all(t in vis["text"] for t in ["Homebuyer Scenario for Your Lender", "$105,000", "Max price at 43% / 45% DTI", "Programs to discuss", "Questions for your lender", "Lender notes", "Not a loan application"]), "lender packet has scenario, max price, programs, questions, notes, disclaimer")
    pdf_path = ROOT / "dist" / "sample-report.pdf"
    page.pdf(path=str(pdf_path), format="Letter")
    pdf_bytes = pdf_path.read_bytes()
    n_pages = pdf_bytes.count(b"/Type /Page") - pdf_bytes.count(b"/Type /Pages")
    check(pdf_path.stat().st_size > 5000 and n_pages == 1, f"lender packet PDF is {n_pages} page(s)")
    pdf_path.unlink()
    page.emulate_media(media="screen")

    print("\n== Partner page ==")
    page.goto(ORIGIN + BASE + "partner/")
    pinfo = page.evaluate("""() => ({
      h1: document.querySelector('h1').textContent,
      disabled: document.querySelector('#partner-form button[type=submit]').disabled,
      action: document.getElementById('partner-form').getAttribute('action'),
      counties: document.querySelectorAll('input[name=counties]').length,
      honeypot: !!document.querySelector('input[name=_gotcha]'),
      required: [...document.querySelectorAll('#partner-form [required]')].map(e => e.name),
      optionalMarked: ['phone', 'company', 'message'].every(n => document.querySelector(`#partner-form [name=${n}]`).closest('label').innerText.includes('(optional)')),
      clearBtn: !!document.querySelector('#partner-form button[type=reset]'),
      specialties: document.querySelectorAll('input[name=specialties]').length,
      brand: !!document.querySelector('header a[aria-label$=" home"] svg')
    })""")
    check(pinfo["counties"] == len(CONFIG["countyOrder"]) and pinfo["honeypot"], "form has county checkboxes + spam honeypot")
    check(set(pinfo["required"]) == {"name", "email", "role"}, f"required fields: {pinfo['required']}")
    check(pinfo["optionalMarked"] and pinfo["clearBtn"] and pinfo["specialties"] == 7, "optional fields labeled, Clear button, specialty options")
    check(pinfo["brand"], "partner page logo links home")
    page.fill("input[name=name]", "Test Person")
    page.select_option("select[name=role]", index=1)
    page.evaluate("document.getElementById('form-status').textContent = 'old message'")
    page.click("button[type=reset]")
    after = page.evaluate("[document.querySelector('input[name=name]').value, document.querySelector('select[name=role]').value, document.getElementById('form-status').textContent]")
    check(after == ["", "", ""], f"Clear form resets fields, select and status message: {after}")
    if CONFIG["formspreeId"]:
        check(not pinfo["disabled"] and "formspree.io/f/" in pinfo["action"], "form posts to Formspree")
    else:
        check(pinfo["disabled"], "form disabled until formspreeId is configured")

    print("\n== Sitemap, robots, 404 ==")
    sm = ET.fromstring((ROOT / "dist/sitemap.xml").read_text())
    locs = [e.text for e in sm.iter("{http://www.sitemaps.org/schemas/sitemap/0.9}loc")]
    check(len(locs) == 1 + len(CONFIG["countyOrder"]) + len(PROGRAM_PAGES) + 1 and all(l.startswith(CONFIG["siteUrl"]) for l in locs), f"sitemap has {len(locs)} URLs")
    check("Sitemap: " + CONFIG["siteUrl"] + "/sitemap.xml" in (ROOT / "dist/robots.txt").read_text(), "robots.txt points to sitemap")
    check("Page not found" in (ROOT / "dist/404.html").read_text(), "404 page")

    check(not errors, f"no JavaScript errors {errors}")
    browser.close()

httpd.shutdown()
print("\nFAILURES:", failures if failures else "none")
sys.exit(1 if failures else 0)
