/* NoVA Homebuyer Finder — calculator logic.
 * All program data comes from data/counties.json, embedded by scripts/build.mjs
 * into each page as <script type="application/json" id="site-data">.
 */
(function () {
    "use strict";

    const SITE = JSON.parse(document.getElementById("site-data").textContent);
    const PAGE = document.body.dataset;            // data-county, data-base
    const BASE_PATH = PAGE.base || "/";

    const formatDate = (iso) => new Date(iso + "T12:00:00").toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
    const DATA_VERIFIED = formatDate(SITE.lastVerified);
    const VH_PRICE_LIMIT_NOVA = SITE.virginiaHousing.salesPriceLimit;
    const OFFICIAL_RESOURCES = SITE.resources;
    const HOUSING_REGISTRY = {
      VA: { code: "VA", name: "Virginia", active: true, statewidePrograms: SITE.statewidePrograms, counties: SITE.counties },
      MD: { code: "MD", name: "Maryland", active: false, comingSoonLabel: "Coming Soon" },
      DC: { code: "DC", name: "Washington, D.C.", active: false, comingSoonLabel: "Coming Soon" },
      NC: { code: "NC", name: "North Carolina", active: false, comingSoonLabel: "Coming Soon" }
    };
    const SIM_ASSUMPTIONS = SITE.assumptions;
    const PROGRAM_PAGES = SITE.programPages || {};   // programId -> "programs/<slug>/"
    const countyBySlug = Object.fromEntries(Object.values(SITE.counties).map((c) => [c.slug, c.id]));

    /**
     * ============================================================================
     * APPLICATION STATE & HELPERS
     * ============================================================================
     */
    const appState = {
      fullName: "",
      annualIncome: 0,
      householdSize: 2,
      selectedState: "VA",
      selectedCounty: SITE.counties[PAGE.county] ? PAGE.county : "fairfax",
      isFirstTimeBuyer: true,
      isFirstGenBuyer: false,
      isVeteranOrMilitary: false,
      livesOrWorksLocal: true,
      hasEligibleDependents: false,
      targetHomePrice: 425000,
      creditScoreTier: 680,
      loanType: "fha",
      cashSavings: 0,
      monthlyDebts: 0,
      baseRate: SIM_ASSUMPTIONS.defaultRate,
      includeSparc: false,
      simPath: "open_market",
      partnerScope: "county",
      aduPrice: 250000,
      activeFilter: "all",
      completedTasks: {},
      resourceFilter: "all",
      focusedProgramId: null,
      lastFocusBeforeDrawer: null
    };

    function formatCurrency(val) {
      return new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: "USD",
        maximumFractionDigits: 0
      }).format(Number(val) || 0);
    }

    function escapeHtml(str) {
      return String(str ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
    }

    /**
     * ============================================================================
     * ELIGIBILITY EVALUATION ENGINE
     * ============================================================================
     */
    function incomeLimitsFor(prog, size) {
      if (prog.maxIncomeBySize) {
        return {
          min: prog.minIncomeBySize ? prog.minIncomeBySize[size] : (prog.minIncome || 0),
          max: prog.maxIncomeBySize[size],
          label: `${size}-person limit`
        };
      }
      const large = size >= 3;
      return {
        min: prog.minIncome || 0,
        max: large ? prog.maxIncomeLarge : prog.maxIncomeSmall,
        label: large ? "3+ person limit" : "1–2 person limit"
      };
    }

    function evaluateProgram(prog, countyData) {
      const size = appState.householdSize;
      const income = appState.annualIncome;
      const { min, max, label } = incomeLimitsFor(prog, size);
      const price = appState.targetHomePrice;

      const thresholdDisplay = max == null
        ? "Limit not published for this household size"
        : `${min > 0 ? formatCurrency(min) + " – " : "Up to "}${formatCurrency(max)} (${prog.amiLabel})${prog.maxPurchasePrice ? ` • Max price ${formatCurrency(prog.maxPurchasePrice)}` : ""}`;

      const result = (status, statusReason) => ({ ...prog, status, statusReason, thresholdDisplay });
      const requirements = prog.specialtyCondition ? ` ${prog.specialtyCondition}` : "";

      if (prog.closed) {
        return result("ineligible", `Not currently available. ${prog.closed}`);
      }
      if (prog.requiresFirstTimeBuyer && !appState.isFirstTimeBuyer && !prog.repeatBuyerNote) {
        return result("ineligible", "Requires first-time homebuyer status (no ownership interest in a home in the past 3 years).");
      }
      if (income < min) {
        return result("ineligible", `Income (${formatCurrency(income)}) is ${formatCurrency(min - income)} below the ${formatCurrency(min)} program minimum.`);
      }
      if (max != null && income > max) {
        return result("ineligible", `Income (${formatCurrency(income)}) is ${formatCurrency(income - max)} over the ${formatCurrency(max)} ${label}.`);
      }
      if (prog.maxPurchasePrice && price > prog.maxPurchasePrice) {
        return result("ineligible", `Your target price (${formatCurrency(price)}) is above this program's ${formatCurrency(prog.maxPurchasePrice)} price limit.`);
      }

      const incomeText = max == null
        ? `This program has not published a limit for a ${size}-person household — confirm with the agency.`
        : `Income (${formatCurrency(income)}) is within the ${formatCurrency(max)} ${label}.`;

      if (max == null) {
        return result("conditional", `${incomeText}${requirements}`);
      }
      if (prog.requiresFirstTimeBuyer && !appState.isFirstTimeBuyer && prog.repeatBuyerNote) {
        return result("conditional", `${incomeText} ${prog.repeatBuyerNote}`);
      }
      if (prog.gate && !(prog.unlocksWithVeteran && appState.isVeteranOrMilitary)) {
        return result("conditional", `${incomeText} ${prog.gate}${requirements}`);
      }
      if (prog.requiresLocalTie && !appState.livesOrWorksLocal) {
        return result("conditional", `${incomeText} ${prog.localTieText || `Must live or work in ${countyData.name}.`}${requirements}`);
      }
      return result("eligible", `${incomeText}${requirements}`);
    }

    function evaluateEligibility() {
      const stateData = HOUSING_REGISTRY[appState.selectedState];
      const countyData = stateData.counties[appState.selectedCounty];
      const size = appState.householdSize;
      const sizeMultiplier = countyData.householdMultipliers[size] || 1.0;
      const adjustedAmi100 = Math.round(countyData.areaMedianIncome.value * sizeMultiplier);
      const householdAmiPercent = adjustedAmi100 > 0 ? (appState.annualIncome / adjustedAmi100) * 100 : 0;

      const evaluated = [
        ...countyData.programs.map((p) => evaluateProgram(p, countyData)),
        ...stateData.statewidePrograms.map((p) => evaluateProgram(p, countyData))
      ];

      const rankOrder = { eligible: 1, conditional: 2, ineligible: 3 };
      evaluated.sort((a, b) => rankOrder[a.status] - rankOrder[b.status]);

      return { stateData, countyData, adjustedAmi100, sizeMultiplier, householdAmiPercent, programs: evaluated };
    }

    /**
     * ============================================================================
     * BUYING POWER & STACKING SIMULATOR
     *
     * Principles:
     *  - Only programs with status "eligible" are counted. Programs needing an
     *    outside approval (lottery, employer, limited funds) are listed separately.
     *  - Assistance is sized to the buyer's actual cash gap, never the program max.
     *  - The VH DPA Grant, CCA Grant and Plus Second are mutually exclusive.
     *  - Payment includes estimated taxes, insurance and mortgage insurance, and
     *    is checked against income (debt-to-income).
     * ============================================================================
     */

    function calculateMonthlyPI(loanAmount, annualRatePercent) {
      if (loanAmount <= 0) return 0;
      const monthlyRate = (annualRatePercent / 100) / 12;
      if (monthlyRate === 0) return loanAmount / 360;
      return (loanAmount * monthlyRate) / (1 - Math.pow(1 + monthlyRate, -360));
    }

    // opts (all optional): price, path ("open_market" | "below_market"),
    // vh ("auto" | "grant" | "plus" | "none"). Used by the comparison and max-price solver.
    function runSimulation(evaluatedPrograms, householdAmiPercent, opts = {}) {
      const price = opts.price ?? appState.targetHomePrice;
      const fico = appState.creditScoreTier;
      const isBelowMarket = (opts.path ?? appState.simPath) === "below_market";
      const vhChoice = opts.vh ?? "auto";
      const income = appState.annualIncome;
      const savings = Math.max(0, appState.cashSavings);
      const notes = [];

      const eligible = (id) => evaluatedPrograms.find((p) => p.id === id && p.status === "eligible");
      const byKind = (kind, statuses = ["eligible"]) => evaluatedPrograms.filter((p) => p.sim && p.sim.kind === kind && statuses.includes(p.status));

      // Loan type
      let loanType = appState.isVeteranOrMilitary ? "va" : appState.loanType;
      if (loanType === "conv" && fico < 640) {
        loanType = "fha";
        notes.push("Virginia Housing Conventional loans need a 640+ credit score, so this estimate uses FHA.");
      }
      const loanLabel = { fha: "FHA", conv: "Conventional", va: "VA" }[loanType];

      const downPct = isBelowMarket ? 0.02 : ({ fha: 0.035, conv: 0.03, va: 0 }[loanType]);
      const downPayment = Math.round(price * downPct);
      const closingCosts = Math.round(price * SIM_ASSUMPTIONS.closingCostPct);
      const cashNeededWithoutAid = downPayment + closingCosts;
      const buyerMinimum = Math.round(price * SIM_ASSUMPTIONS.buyerMinContributionPct);

      const stack = [];
      let grantAmt = 0;
      let plusAmt = 0;
      let localAmt = 0;

      // 1. Virginia Housing grant OR Plus Second (mutually exclusive)
      if (price > VH_PRICE_LIMIT_NOVA) {
        notes.push(`Above Virginia Housing's ${formatCurrency(VH_PRICE_LIMIT_NOVA)} Northern Virginia price limit — no Virginia Housing assistance.`);
      } else if (vhChoice === "none") {
        // no Virginia Housing assistance in this scenario
      } else if (loanType === "va" && eligible("va-housing-cca")) {
        grantAmt = Math.min(Math.round(price * 0.02), closingCosts);
        stack.push({ name: "Virginia Housing CCA Grant (2%)", amount: grantAmt, badge: "Grant" });
      } else if (loanType !== "va" && vhChoice !== "plus" && eligible("va-housing-dpa")) {
        const pct = loanType === "fha" ? 0.025 : 0.02;
        // Grant covers down payment; buyer still puts in at least 1%.
        grantAmt = Math.max(0, Math.min(Math.round(price * pct), downPayment - buyerMinimum));
        stack.push({ name: `Virginia Housing DPA Grant (${(pct * 100).toFixed(1)}%, ${loanLabel})`, amount: grantAmt, badge: "Grant" });
        if (vhChoice === "auto" && eligible("va-housing-plus-second")) {
          notes.push("You also qualify for the Plus Second Mortgage, but it can't be combined with the DPA Grant. The grant is shown because it never has to be repaid.");
        }
      } else if (loanType !== "va" && vhChoice !== "grant" && eligible("va-housing-plus-second")) {
        let pct = 0;
        if (loanType === "fha") pct = fico >= 680 ? 0.05 : 0.035;
        if (loanType === "conv") pct = fico >= 640 ? 0.03 : 0;
        plusAmt = Math.round(price * pct);
        if (plusAmt > 0) {
          stack.push({ name: `Virginia Housing Plus Second (${(pct * 100).toFixed(1)}%)`, amount: plusAmt, badge: "Loan with payment" });
        }
      }

      // 2. One local down payment loan, sized to the remaining gap.
      //    Some loans only work on market-rate homes, others (Alexandria FHAP) only on the City's affordable homes.
      const local = byKind("local_loan").filter((p) => Boolean(p.sim.belowMarketOnly) === isBelowMarket)[0];
      if (local) {
        const s = local.sim;
        let cap = Infinity;
        if (s.maxDollar) cap = Math.min(cap, s.maxDollar);
        if (s.maxDollarBySize) cap = Math.min(cap, s.maxDollarBySize[appState.householdSize]);
        if (s.maxPercent) cap = Math.min(cap, Math.round(price * s.maxPercent));
        if (s.percentByAmi) cap = Math.min(cap, Math.round(price * (householdAmiPercent <= 60 ? 0.30 : 0.20)));
        const gap = cashNeededWithoutAid - grantAmt - plusAmt - Math.max(savings, buyerMinimum);
        localAmt = Math.max(0, Math.min(cap, gap));
        if (localAmt > 0) {
          stack.push({ name: local.sim.label, amount: localAmt, badge: "Deferred loan" });
          if (s.maxDollarIsAssumed && localAmt >= s.maxDollar) {
            notes.push(`${local.sim.label}: no maximum is published; this estimate caps it at the County's $50,000 example.`);
          }
        } else {
          notes.push(`${local.sim.label} not needed in this scenario — your savings and other aid already cover the cash required. These programs lend based on need.`);
        }
      }
      if (isBelowMarket) {
        if (eligible("ffx-dpa-loan")) notes.push("The Fairfax Down Payment Loan can't be used on Fairfax ADU/WDU homes.");
        const unit = byKind("bmr_unit", ["eligible", "conditional"])[0];
        if (unit) stack.push({ name: `${unit.name.replace(/\s*\(.*\)$/, "")} pricing`, amount: 0, badge: "2% down" });
      }

      // 3. Rate reduction — only if the user says it is reserved
      let rateCut = 0;
      const sparc = byKind("rate_cut", ["eligible", "conditional"])[0];
      if (sparc && appState.includeSparc && price <= VH_PRICE_LIMIT_NOVA) {
        rateCut = sparc.sim.cut;
        stack.push({ name: `${sparc.sim.label} (if reserved)`, amount: 0, badge: `-${rateCut.toFixed(2)}% rate` });
      }

      // Cash to close
      const totalAid = grantAmt + plusAmt + localAmt;
      const cashToClose = Math.max(0, cashNeededWithoutAid - totalAid);
      const shortfall = Math.max(0, cashToClose - savings);

      // Monthly payment
      const firstMortgage = Math.max(0, price - downPayment);
      const rate = Math.max(0, appState.baseRate - rateCut);
      const firstPI = calculateMonthlyPI(firstMortgage, rate);
      const plusPI = calculateMonthlyPI(plusAmt, rate);
      const county = SITE.counties[appState.selectedCounty];
      const taxPct = county.propertyTax ? county.propertyTax.ratePer100 / 100 : SIM_ASSUMPTIONS.defaultPropertyTaxPct;
      const taxes = (price * taxPct) / 12;
      if (firstMortgage > SITE.loanLimits.fhaOneUnit) {
        notes.push(`The loan is above the ${SITE.loanLimits.year} FHA / conforming limit of ${formatCurrency(SITE.loanLimits.fhaOneUnit)} for this area.`);
      }
      const insurance = (price * SIM_ASSUMPTIONS.insurancePct) / 12;
      let mi = 0;
      if (loanType === "fha") mi = (firstMortgage * SIM_ASSUMPTIONS.fhaAnnualMipPct) / 12;
      if (loanType === "conv" && firstMortgage / price > 0.8) mi = (firstMortgage * SIM_ASSUMPTIONS.convMiPct) / 12;
      const housingPayment = firstPI + plusPI + taxes + insurance + mi;
      const basePI = calculateMonthlyPI(firstMortgage, appState.baseRate) + calculateMonthlyPI(plusAmt, appState.baseRate);
      const rateSavings = Math.max(0, basePI - (firstPI + plusPI));

      const monthlyIncome = income / 12;
      const frontDti = monthlyIncome > 0 ? (housingPayment / monthlyIncome) * 100 : null;
      const backDti = monthlyIncome > 0 ? ((housingPayment + Math.max(0, appState.monthlyDebts)) / monthlyIncome) * 100 : null;

      if (backDti != null && backDti > 45 && byKind("local_loan").length && !isBelowMarket) {
        notes.push("County loans are sized by need: some (like Arlington MIPAP and Alexandria FHAP) may lend more to shrink your first mortgage when the payment is too high. The agency decides the amount.");
      }

      const notCounted = evaluatedPrograms
        .filter((p) => p.status === "conditional" && p.sim && ["local_loan", "vh_grant", "vh_plus"].includes(p.sim.kind))
        .map((p) => p.name);

      return {
        loanLabel, rate, rateCut, downPayment, closingCosts, cashNeededWithoutAid, totalAid, cashToClose, shortfall,
        firstMortgage, firstPI, plusPI, taxes, insurance, mi, housingPayment, rateSavings, frontDti, backDti,
        stack, notes, notCounted, savings, price, grantAmt, plusAmt, localAmt, loanType, isBelowMarket
      };
    }

    /** Remaining loan balance after n monthly payments. */
    function balanceAfter(principal, annualRatePercent, months) {
      if (principal <= 0) return 0;
      const r = annualRatePercent / 1200;
      if (r === 0) return Math.max(0, principal - (principal / 360) * months);
      const pmt = calculateMonthlyPI(principal, annualRatePercent);
      return Math.max(0, principal * Math.pow(1 + r, months) - pmt * ((Math.pow(1 + r, months) - 1) / r));
    }

    /** Eligibility depends on price (program price caps), so re-evaluate for what-if prices. */
    function evaluateAt(price) {
      const saved = appState.targetHomePrice;
      appState.targetHomePrice = price;
      try { return evaluateEligibility(); } finally { appState.targetHomePrice = saved; }
    }

    /** Highest price (step $5,000) whose total debt-to-income stays at or under dtiCap. */
    function solveMaxPrice(dtiCap) {
      if (appState.annualIncome <= 0) return null;
      let best = null;
      for (let price = 100000; price <= VH_PRICE_LIMIT_NOVA; price += 5000) {
        const ev = evaluateAt(price);
        const sim = runSimulation(ev.programs, ev.householdAmiPercent, { price });
        if (sim.backDti != null && sim.backDti <= dtiCap) best = { price, sim };
      }
      return best;
    }

    /** Side-by-side paths: DPA Grant vs Plus Second (market-rate) vs an ADU/WDU home. */
    function buildComparison(evaluatedPrograms, householdAmiPercent) {
      const has = (id, statuses = ["eligible"]) => evaluatedPrograms.some((p) => p.id === id && statuses.includes(p.status));
      const cols = [];
      const isVa = appState.isVeteranOrMilitary;
      if (!isVa && has("va-housing-dpa")) cols.push({ key: "grant", title: "DPA Grant path", opts: { vh: "grant", path: "open_market" } });
      if (!isVa && has("va-housing-plus-second")) cols.push({ key: "plus", title: "Plus Second path", opts: { vh: "plus", path: "open_market" } });
      if (isVa) cols.push({ key: "va", title: "VA loan path", opts: { vh: "auto", path: "open_market" } });
      const hasUnit = evaluatedPrograms.some((p) => p.sim && p.sim.kind === "bmr_unit" && p.status !== "ineligible");
      if (hasUnit) cols.push({ key: "adu", title: "ADU / WDU home", opts: { vh: "auto", path: "below_market", price: appState.aduPrice }, priceIsExample: true });
      if (cols.length < 2) return null;
      return cols.map((c) => {
        const price = c.opts.price ?? appState.targetHomePrice;
        const ev = c.opts.price ? evaluateAt(price) : { programs: evaluatedPrograms, householdAmiPercent };
        const sim = runSimulation(ev.programs, ev.householdAmiPercent, { ...c.opts, price });
        const firstBal = balanceAfter(sim.firstMortgage, sim.rate, 60);
        const plusBal = balanceAfter(sim.plusAmt, sim.rate, 60);
        const owedOnAssistance = plusBal + sim.localAmt;
        const equity5 = Math.max(0, price - firstBal - plusBal - sim.localAmt);
        return { ...c, price, sim, owedOnAssistance, equity5 };
      });
    }

    function renderComparison(evaluatedPrograms, householdAmiPercent) {
      const el = document.getElementById("comparison-card");
      if (!el) return;
      const cols = appState.annualIncome > 0 ? buildComparison(evaluatedPrograms, householdAmiPercent) : null;
      el.classList.toggle("hidden", !cols);
      if (!cols) { el.innerHTML = ""; return; }
      const minOf = (fn) => Math.min(...cols.map(fn));
      const lowCash = minOf((c) => c.sim.cashToClose);
      const lowPay = minOf((c) => c.sim.housingPayment);
      const lowOwed = minOf((c) => c.owedOnAssistance);
      const tag = (on) => (on ? ` <span class="ml-1 text-[10px] font-bold text-emerald-700">Lowest</span>` : "");
      const assistance = (c) => [
        c.sim.grantAmt ? `${formatCurrency(c.sim.grantAmt)} grant` : "",
        c.sim.plusAmt ? `${formatCurrency(c.sim.plusAmt)} second loan` : "",
        c.sim.localAmt ? `${formatCurrency(c.sim.localAmt)} county loan` : ""
      ].filter(Boolean).join(" + ") || "None";
      const row = (label, fn, help = "") => `
        <tr class="border-t border-slate-100">
          <th scope="row" class="py-2 pr-3 text-left font-semibold text-slate-600 align-top">${label}${help ? `<span class="block font-normal text-[10px] text-slate-400">${help}</span>` : ""}</th>
          ${cols.map((c) => `<td class="py-2 px-2 align-top font-mono text-slate-900">${fn(c)}</td>`).join("")}
        </tr>`;
      el.innerHTML = `
        <div class="flex flex-wrap items-baseline justify-between gap-2">
          <h3 class="text-base font-bold text-slate-900">Compare your options</h3>
          <p class="text-[11px] text-slate-500">Same income, debts, rate and credit. Assistance sized to need.</p>
        </div>
        <div class="overflow-x-auto">
          <table class="w-full text-xs">
            <thead><tr>
              <th scope="col" class="sr-only">Measure</th>
              ${cols.map((c) => `<th scope="col" class="py-2 px-2 text-left text-slate-900">${escapeHtml(c.title)}</th>`).join("")}
            </tr></thead>
            <tbody>
              ${row("Home price", (c) => c.priceIsExample
                ? `<label class="block"><span class="sr-only">Example ADU or WDU price</span><input id="adu-price" type="number" min="50000" max="800000" step="5000" value="${c.price}" class="no-print w-28 px-2 py-1 rounded-lg border border-slate-300 font-mono text-xs"><span class="print-only">${formatCurrency(c.price)}</span></label><span class="block text-[10px] text-slate-400 font-sans">example; check current listings</span>`
                : formatCurrency(c.price))}
              ${row("Assistance used", (c) => `<span class="font-sans">${assistance(c)}</span>`)}
              ${row("Cash to close", (c) => formatCurrency(c.sim.cashToClose) + tag(c.sim.cashToClose === lowCash && cols.length > 1))}
              ${row("Monthly payment", (c) => formatCurrency(Math.round(c.sim.housingPayment)) + tag(Math.round(c.sim.housingPayment) === Math.round(lowPay)), "incl. taxes, insurance, MI")}
              ${row("Debt-to-income", (c) => (c.sim.backDti == null ? "—" : c.sim.backDti.toFixed(0) + "%"))}
              ${row("Assistance still owed after 5 years", (c) => formatCurrency(Math.round(c.owedOnAssistance)) + tag(Math.round(c.owedOnAssistance) === Math.round(lowOwed)), "second-loan balance + deferred county loans")}
              ${row("Equity after 5 years", (c) => formatCurrency(Math.round(c.equity5)), "before any change in home value")}
            </tbody>
          </table>
        </div>
        <p class="text-[11px] text-slate-500 leading-relaxed">The grant is never repaid; the Plus Second is a 30-year loan with a payment. County loans are deferred: you repay them (and for shared-equity loans like Fairfax's, a share of the home's value) when you sell or refinance. ADU/WDU homes have resale price controls, so their equity grows more slowly than a market-rate home's.</p>
      `;
      const input = document.getElementById("adu-price");
      if (input) input.addEventListener("change", (e) => {
        const n = Number(e.target.value);
        if (Number.isFinite(n) && n >= 50000) { appState.aduPrice = Math.min(800000, n); updateDashboard(); }
      });
    }

    function renderSimulator(evaluatedPrograms, householdAmiPercent) {
      const container = document.getElementById("simulator-output-card");
      const isBelowMarket = appState.simPath === "below_market";

      document.getElementById("target-price-display").textContent = formatCurrency(appState.targetHomePrice);
      document.getElementById("sim-path-note").textContent = isBelowMarket
        ? "Below-market ADU/WDU homes require 2% down. County down payment loans may not apply."
        : "Market-rate homes can combine one county loan with one Virginia Housing product.";

      document.querySelectorAll(".sim-path-btn").forEach((btn) => {
        const active = btn.getAttribute("data-sim-path") === appState.simPath;
        btn.setAttribute("aria-pressed", String(active));
        btn.className = active
          ? "sim-path-btn py-2 px-2.5 rounded-xl text-xs font-bold bg-slate-900 text-white shadow-sm cursor-pointer"
          : "sim-path-btn py-2 px-2.5 rounded-xl text-xs font-semibold bg-white text-slate-700 border border-slate-200 hover:bg-slate-100 cursor-pointer";
      });
      document.querySelectorAll(".loan-type-btn").forEach((btn) => {
        const active = !appState.isVeteranOrMilitary && btn.getAttribute("data-loan-type") === appState.loanType;
        btn.disabled = appState.isVeteranOrMilitary;
        btn.setAttribute("aria-pressed", String(active));
        btn.className = active
          ? "loan-type-btn py-2 px-2.5 rounded-xl text-xs font-bold bg-slate-900 text-white shadow-sm cursor-pointer"
          : "loan-type-btn py-2 px-2.5 rounded-xl text-xs font-semibold bg-white text-slate-700 border border-slate-200 hover:bg-slate-100 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed";
      });
      document.getElementById("loan-type-note").textContent = appState.isVeteranOrMilitary
        ? "Using a VA loan (0% down) because Military / Veteran is checked."
        : "The DPA Grant is 2.5% with FHA and 2% with Conventional.";

      if (appState.annualIncome <= 0) {
        container.innerHTML = `<p class="text-sm text-slate-700">Enter your gross annual household income to estimate assistance and monthly payments.</p>`;
        return;
      }

      const r = runSimulation(evaluatedPrograms, householdAmiPercent);
      const max43 = solveMaxPrice(43);
      const max45 = solveMaxPrice(45);
      const dtiTone = r.backDti == null ? "slate" : r.backDti > 45 ? "rose" : r.backDti > 41 ? "amber" : "emerald";
      const dtiMessage = r.backDti == null ? "" : r.backDti > 45
        ? "Above the 45% most programs allow — lenders are unlikely to approve this payment."
        : r.backDti > 41 ? "Tight — near the upper limit many lenders allow." : "Within typical lender limits.";
      const toneClasses = {
        rose: "text-rose-700", amber: "text-amber-700", emerald: "text-emerald-700", slate: "text-slate-700"
      };

      container.innerHTML = `
        <div class="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-emerald-200/80">
          <div>
            <span class="text-[11px] font-bold uppercase tracking-wider text-emerald-800">Estimated best combination</span>
            <h4 class="text-sm sm:text-base font-bold text-slate-900">${r.stack.length ? `${r.stack.length} program${r.stack.length > 1 ? "s" : ""} applied • ${escapeHtml(r.loanLabel)} loan` : `No assistance applied • ${escapeHtml(r.loanLabel)} loan`}</h4>
          </div>
          <span class="px-3 py-1 rounded-xl bg-emerald-600 text-white text-xs font-extrabold shadow-sm">${formatCurrency(r.totalAid)} assistance used</span>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div class="bg-white rounded-xl p-3.5 border border-slate-200/90">
            <span class="text-[11px] font-semibold text-slate-500 block">Est. cash to close</span>
            <span class="text-lg sm:text-xl font-extrabold text-slate-900 font-mono">${formatCurrency(r.cashToClose)}</span>
            <span class="text-[11px] text-slate-500 block mt-0.5">vs. ${formatCurrency(r.cashNeededWithoutAid)} without aid</span>
            ${appState.cashSavings <= 0
              ? `<span class="text-[11px] text-slate-500 block mt-1">Enter the cash you can put in to compare</span>`
              : r.shortfall > 0
              ? `<span class="text-[11px] font-semibold text-rose-700 block mt-1">${formatCurrency(r.shortfall)} more than your savings</span>`
              : `<span class="text-[11px] font-semibold text-emerald-700 block mt-1">Covered by your savings</span>`}
          </div>

          <div class="bg-white rounded-xl p-3.5 border border-slate-200/90">
            <span class="text-[11px] font-semibold text-slate-500 block">Est. monthly housing payment</span>
            <span class="text-lg sm:text-xl font-extrabold text-slate-900 font-mono">${formatCurrency(Math.round(r.housingPayment))}/mo</span>
            <span class="text-[11px] text-slate-500 block mt-0.5">P&amp;I ${formatCurrency(Math.round(r.firstPI + r.plusPI))} at ${r.rate.toFixed(2)}% + taxes, insurance${r.mi > 0 ? ", mortgage insurance" : ""}</span>
            ${r.rateSavings > 0 ? `<span class="text-[11px] font-semibold text-sky-700 block mt-1">Saves ${formatCurrency(Math.round(r.rateSavings))}/mo in principal &amp; interest</span>` : ""}
          </div>

          <div class="bg-white rounded-xl p-3.5 border border-slate-200/90">
            <span class="text-[11px] font-semibold text-slate-500 block">Debt-to-income</span>
            <span class="text-lg sm:text-xl font-extrabold font-mono ${toneClasses[dtiTone]}">${r.backDti == null ? "—" : r.backDti.toFixed(0) + "%"}</span>
            <span class="text-[11px] text-slate-500 block mt-0.5">Housing alone: ${r.frontDti == null ? "—" : r.frontDti.toFixed(0) + "%"} of gross income</span>
            <span class="text-[11px] font-semibold block mt-1 ${toneClasses[dtiTone]}">${escapeHtml(dtiMessage)}</span>
          </div>
        </div>

        ${r.stack.length ? `
          <div class="space-y-1.5">
            <span class="text-[11px] font-bold uppercase tracking-wider text-slate-500 block">Programs in this estimate</span>
            <div class="flex flex-wrap gap-2">
              ${r.stack.map((item) => `
                <span class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white border border-emerald-200 text-xs font-semibold text-slate-800">
                  <span class="w-2 h-2 rounded-full bg-emerald-500" aria-hidden="true"></span>
                  <span>${escapeHtml(item.name)}${item.amount > 0 ? ` — ${formatCurrency(item.amount)}` : ""}</span>
                  <span class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-800">${escapeHtml(item.badge)}</span>
                </span>
              `).join("")}
            </div>
          </div>
        ` : ""}

        ${r.notCounted.length ? `
          <p class="text-xs text-slate-600"><strong>Not counted (needs an approval you don't control yet):</strong> ${r.notCounted.map(escapeHtml).join("; ")}.</p>
        ` : ""}

        ${r.notes.length ? `
          <div class="p-3 rounded-xl bg-amber-50/90 border border-amber-200 text-xs text-amber-950 space-y-1">
            ${r.notes.map((n) => `<p class="leading-relaxed">${escapeHtml(n)}</p>`).join("")}
          </div>
        ` : ""}

        <div class="flex flex-wrap items-center justify-between gap-3 p-3 rounded-xl bg-white border border-slate-200">
          <p class="text-xs text-slate-700">
            ${max43
              ? `<strong>Max affordable price:</strong> about <strong>${formatCurrency(max43.price)}</strong> at 43% debt-to-income${max45 && max45.price > max43.price ? `, up to ${formatCurrency(max45.price)} at 45%` : ""}, with your debts, rate and the assistance above.${max43.sim.cashToClose > r.savings && appState.cashSavings > 0 ? ` You'd need about ${formatCurrency(max43.sim.cashToClose)} cash to close at that price.` : ""}`
              : `<strong>Max affordable price:</strong> under ${formatCurrency(100000)} at 43% debt-to-income with these inputs. Lower debts or a co-borrower would raise it.`}
          </p>
          ${max43 && max43.price !== appState.targetHomePrice ? `<button type="button" data-action="set-max-price" data-price="${Math.min(800000, Math.max(150000, max43.price))}" class="no-print shrink-0 px-3 py-2 rounded-xl bg-slate-900 text-white text-xs font-bold hover:bg-emerald-700 cursor-pointer">Set to my max affordable price</button>` : ""}
        </div>

        <p class="text-[11px] text-slate-500 leading-relaxed">
          Assumptions: closing costs ${(SIM_ASSUMPTIONS.closingCostPct * 100).toFixed(1)}% of price; ${escapeHtml(SITE.counties[appState.selectedCounty].displayName)} property tax $${SITE.counties[appState.selectedCounty].propertyTax.ratePer100.toFixed(3).replace(/0$/, "")} per $100 (${SITE.counties[appState.selectedCounty].propertyTax.taxYear}); rate ${SIM_ASSUMPTIONS.defaultRate.toFixed(2)}% default (${escapeHtml(SIM_ASSUMPTIONS.rateNote)}); insurance ${(SIM_ASSUMPTIONS.insurancePct * 100).toFixed(2)}%/yr; FHA mortgage insurance ${(SIM_ASSUMPTIONS.fhaAnnualMipPct * 100).toFixed(2)}%/yr; 30-year fixed. HOA dues and FHA upfront premium are not included. Use your lender's rate quote for accuracy.
        </p>
      `;
    }

    /**
     * ============================================================================
     * RENDERING & UI UPDATES
     * ============================================================================
     */
    function populateLocationSelects() {
      const stateSelect = document.getElementById("state-select");
      const countySelect = document.getElementById("county-select");

      stateSelect.innerHTML = Object.values(HOUSING_REGISTRY).map((st) => {
        const label = st.active ? st.name : `${st.name} — ${st.comingSoonLabel}`;
        return `<option value="${escapeHtml(st.code)}" ${st.code === appState.selectedState ? "selected" : ""} ${!st.active ? "disabled" : ""}>${escapeHtml(label)}</option>`;
      }).join("");

      const activeState = HOUSING_REGISTRY[appState.selectedState];
      countySelect.innerHTML = Object.values(activeState.counties).map((cty) => {
        return `<option value="${escapeHtml(cty.id)}" ${cty.id === appState.selectedCounty ? "selected" : ""}>${escapeHtml(cty.displayName)}, ${escapeHtml(activeState.code)}</option>`;
      }).join("");
    }

    function renderChecklist(evaluatedPrograms) {
      const container = document.getElementById("checklist-container");
      const progressBadge = document.getElementById("checklist-progress");
      const taskMap = new Map();

      const dpaEligible = evaluatedPrograms.some((p) => p.id === "va-housing-dpa" && p.status === "eligible");
      evaluatedPrograms.filter((p) => p.status !== "ineligible").forEach((prog) => {
        (prog.checklistTasks || []).forEach((task) => {
          if (task.onlyIfEligible && prog.status !== "eligible") return;
          if (task.skipIfVeteran && appState.isVeteranOrMilitary) return;
          const label = task.labelIfDpaEligible && dpaEligible ? task.labelIfDpaEligible : task.label;
          if (!taskMap.has(task.id)) taskMap.set(task.id, { ...task, label });
        });
      });

      const tasks = Array.from(taskMap.values());
      if (tasks.length === 0) {
        progressBadge.textContent = "0 / 0 Done";
        container.innerHTML = `<p class="text-xs text-slate-500 p-3 rounded-xl bg-slate-50 border border-slate-200/80">Adjust your details above to generate next steps.</p>`;
        return;
      }

      const completedCount = tasks.filter((t) => appState.completedTasks[t.id]).length;
      progressBadge.textContent = `${completedCount} / ${tasks.length} Done`;

      container.innerHTML = tasks.map((task) => {
        const checked = Boolean(appState.completedTasks[task.id]);
        return `
          <label class="flex items-start gap-3 p-3 rounded-xl border ${checked ? "bg-emerald-50/60 border-emerald-200" : "bg-slate-50 border-slate-200/80"} cursor-pointer transition">
            <input type="checkbox" data-task-id="${escapeHtml(task.id)}" ${checked ? "checked" : ""} class="task-checkbox mt-0.5 h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500 cursor-pointer" />
            <span class="text-xs sm:text-sm ${checked ? "line-through text-slate-400" : "text-slate-800 font-medium"}">${escapeHtml(task.label)}</span>
          </label>
        `;
      }).join("");

      container.querySelectorAll(".task-checkbox").forEach((cb) => {
        cb.addEventListener("change", (e) => {
          appState.completedTasks[e.target.getAttribute("data-task-id")] = e.target.checked;
          renderChecklist(evaluatedPrograms);
        });
      });
    }

    /**
     * ============================================================================
     * SPONSORED PARTNERS (data/partners.json) — shown after the action plan.
     * Matched to the selected county, ranked by the buyer's current inputs.
     * Partners never influence eligibility or the estimate.
     * ============================================================================
     */
    const PARTNERS = SITE.partners || { list: [], specialtyLabels: {}, maxCardsPerPage: 3 };
    const ROLE_LABELS = { loan_officer: "Loan Officer", realtor: "Realtor" };

    function activePartners() {
      const today = new Date().toISOString().slice(0, 10);
      return (PARTNERS.list || []).filter((p) => (!p.startDate || p.startDate <= today) && (!p.endDate || p.endDate >= today));
    }

    // How much each specialty matters for what this buyer just entered (weight 0 = irrelevant).
    function specialtyWeights(evaluatedPrograms) {
      const has = (id) => evaluatedPrograms.some((p) => p.id === id && p.status !== "ineligible");
      const belowMarket = appState.simPath === "below_market";
      const w = { virginia_housing: 1, first_time: appState.isFirstTimeBuyer ? 1 : 0 };
      // The ADU / WDU path is an explicit choice; merely qualifying for ADU programs is a hint.
      w.adu_wdu = belowMarket ? 4 : (has("ffx-fthb-adu") || has("ldn-adu-program") || has("ffx-wdu-workforce") ? 1 : 0);
      // County down payment loans mostly don't apply to ADU / WDU homes.
      w.county_dpa = !belowMarket && evaluatedPrograms.some((p) => p.sim && p.sim.kind === "local_loan" && p.status === "eligible") ? 3 : 0;
      w.mipap = !belowMarket && has("arl-mipap") ? 3 : 0;
      w.sparc = appState.includeSparc ? 3 : 0;
      w.va_loans = appState.isVeteranOrMilitary ? 3 : 0;
      return w;
    }

    function pickPartners(pool, weights, countyId) {
      const scored = pool.map((p) => {
        const matches = (p.specialties || []).filter((sp) => (weights[sp] || 0) > 0);
        const score = matches.reduce((n, sp) => n + weights[sp], 0) + ((p.jurisdictions || []).includes(countyId) ? 2 : 0);
        return { p, matches: matches.filter((sp) => weights[sp] >= 3), score };
      }).sort((a, b) => b.score - a.score || a.p.name.localeCompare(b.p.name));
      const max = PARTNERS.maxCardsPerPage || 3;
      const picked = [];
      // One lender and one Realtor first when both exist, then the next best of either.
      for (const role of ["loan_officer", "realtor"]) {
        const best = scored.find((x) => x.p.role === role);
        if (best) picked.push(best);
      }
      for (const x of scored) if (picked.length < max && !picked.includes(x)) picked.push(x);
      return picked.slice(0, max).sort((a, b) => b.score - a.score || a.p.name.localeCompare(b.p.name));
    }

    function renderPartners(evaluatedPrograms) {
      const listEl = document.getElementById("partners-list");
      const scopeBtn = document.getElementById("partners-scope-btn");
      if (!listEl) return;
      const county = SITE.counties[appState.selectedCounty];
      const all = activePartners();
      const local = all.filter((p) => (p.jurisdictions || []).includes(county.id) || (p.jurisdictions || []).includes("all"));
      const showAll = appState.partnerScope === "all";
      const pool = showAll ? all : local;

      // Offer the toggle only when it would change something.
      const canWiden = !showAll && all.length > local.length && local.length < 2;
      scopeBtn.classList.toggle("hidden", !(canWiden || showAll));
      scopeBtn.textContent = showAll ? `Show ${county.shortName} only` : "Show all NoVA partners";

      if (!pool.length) {
        listEl.className = "";
        listEl.innerHTML = `<p class="text-sm text-slate-600">No featured partner in ${escapeHtml(county.displayName)} yet. <a href="${escapeHtml(BASE_PATH)}partner/" class="text-emerald-700 font-semibold underline underline-offset-2 hover:text-emerald-900">Become a partner</a></p>`;
        return;
      }

      const picks = pickPartners(pool, specialtyWeights(evaluatedPrograms), county.id);
      listEl.className = "grid gap-3 sm:grid-cols-2 xl:grid-cols-3";
      listEl.innerHTML = picks.map(({ p, matches }) => {
        const places = (p.jurisdictions || []).includes("all")
          ? "All Northern Virginia"
          : p.jurisdictions.map((j) => SITE.counties[j] ? SITE.counties[j].shortName : j).join(" & ");
        const specialties = (p.specialties || []).map((sp) => {
          const label = escapeHtml(PARTNERS.specialtyLabels[sp] || sp);
          return matches.includes(sp) ? `<strong class="text-emerald-800">${label}</strong>` : label;
        }).join(" &amp; ");
        const credential = p.role === "loan_officer" ? `NMLS ${escapeHtml(p.nmls)}` : (p.license ? `Lic. ${escapeHtml(p.license)}` : "");
        const links = [
          p.phone ? `<a href="tel:${escapeHtml(p.phone.replace(/[^\d+]/g, ""))}" class="hover:text-emerald-800">${escapeHtml(p.phone)}</a>` : "",
          p.email ? `<a href="mailto:${escapeHtml(p.email)}" class="hover:text-emerald-800">Email</a>` : "",
          p.bookingUrl ? `<a href="${escapeHtml(p.bookingUrl)}" target="_blank" rel="sponsored noopener noreferrer" class="hover:text-emerald-800">Book a call ↗</a>` : ""
        ].filter(Boolean).join('<span class="text-slate-300" aria-hidden="true"> · </span>');
        return `
          <div class="partner-card rounded-xl border border-slate-200 bg-slate-50/60 p-3.5 text-xs leading-relaxed space-y-0.5" data-partner-id="${escapeHtml(p.id)}">
            <p class="text-slate-900"><span class="font-bold text-sm">${escapeHtml(p.name)}</span> · ${escapeHtml(ROLE_LABELS[p.role] || p.role)} · ${escapeHtml(p.firm)}${credential ? ` <span class="text-slate-400">(${credential})</span>` : ""}</p>
            <p class="text-slate-600">${escapeHtml(places)}${specialties ? ` • ${specialties}` : ""}</p>
            <p class="text-slate-600">${escapeHtml(p.trustSignal)}</p>
            <p class="font-semibold text-slate-700">${links}</p>
          </div>`;
      }).join("");
    }

    function renderOfficialOffices() {
      const el = document.getElementById("official-offices-list");
      if (!el) return;
      const county = SITE.counties[appState.selectedCounty];
      const countyProgramIds = new Set(county.programs.map((p) => p.id));
      const local = OFFICIAL_RESOURCES.filter((r) => r.agency === "nova" || r.agency === county.id || r.agency === "fairfax")
        .filter((r) => r.programIds.some((id) => countyProgramIds.has(id)));
      const pick = [
        ...local,
        OFFICIAL_RESOURCES.find((r) => r.id === "res-vh-education"),
        OFFICIAL_RESOURCES.find((r) => r.id === "res-hud-counselor")
      ].filter(Boolean).slice(0, 4);
      el.innerHTML = pick.map((r) => `
        <li class="rounded-xl bg-white border border-emerald-100 p-3 text-xs">
          <a href="${escapeHtml(r.url)}" target="_blank" rel="noopener noreferrer" class="font-semibold text-slate-900 hover:text-emerald-800 underline-offset-2 hover:underline">${escapeHtml(r.title)} ↗</a>
          <span class="block text-slate-500 mt-0.5">${escapeHtml(r.agencyLabel)}${r.phone ? ` · <a href="tel:${escapeHtml(r.phone)}" class="hover:text-emerald-800">${escapeHtml(r.phone)}</a>` : ""}</span>
        </li>`).join("");
    }

    function openResourcesDrawer(programId = null) {
      appState.focusedProgramId = programId;
      appState.lastFocusBeforeDrawer = document.activeElement;
      const drawer = document.getElementById("resources-drawer");
      document.getElementById("resources-drawer-backdrop").classList.remove("hidden");
      drawer.classList.remove("translate-x-full", "invisible");
      drawer.setAttribute("aria-hidden", "false");
      renderResourcesList();
      document.getElementById("close-resources-btn").focus();
    }

    function closeResourcesDrawer() {
      const drawer = document.getElementById("resources-drawer");
      if (drawer.getAttribute("aria-hidden") === "true") return;
      document.getElementById("resources-drawer-backdrop").classList.add("hidden");
      drawer.classList.add("translate-x-full", "invisible");
      drawer.setAttribute("aria-hidden", "true");
      if (appState.lastFocusBeforeDrawer && appState.lastFocusBeforeDrawer.focus) appState.lastFocusBeforeDrawer.focus();
    }

    function renderResourcesList() {
      const listEl = document.getElementById("resources-list");
      const focusBadge = document.getElementById("resource-focus-badge");

      let filtered = OFFICIAL_RESOURCES;
      if (appState.focusedProgramId) {
        const matched = OFFICIAL_RESOURCES.filter((r) => r.programIds.includes(appState.focusedProgramId));
        if (matched.length > 0) {
          filtered = matched;
          focusBadge.classList.remove("hidden");
          focusBadge.textContent = `Filtered for selected program (${matched.length})`;
        } else {
          focusBadge.classList.add("hidden");
        }
      } else {
        focusBadge.classList.add("hidden");
        if (appState.resourceFilter !== "all") {
          filtered = OFFICIAL_RESOURCES.filter((r) => r.agency === appState.resourceFilter);
        }
      }

      listEl.innerHTML = filtered.map((res) => `
        <div class="p-4 rounded-2xl border border-slate-200 bg-slate-50/70 space-y-2.5">
          <div class="flex items-center justify-between gap-2">
            <span class="px-2.5 py-0.5 rounded-md text-[11px] font-bold bg-emerald-100 text-emerald-900">${escapeHtml(res.agencyLabel)}</span>
            ${res.phone ? `<a href="tel:${escapeHtml(res.phone)}" class="text-xs font-mono font-bold text-slate-700 hover:text-emerald-700">${escapeHtml(res.phone)}</a>` : ""}
          </div>
          <h3 class="text-sm font-bold text-slate-900">${escapeHtml(res.title)}</h3>
          <p class="text-xs text-slate-600 leading-relaxed">${escapeHtml(res.summary)}</p>
          ${res.address ? `<p class="text-[11px] text-slate-500">Office: ${escapeHtml(res.address)}</p>` : ""}
          <div class="pt-1 flex flex-wrap items-center gap-2">
            <a href="${escapeHtml(res.url)}" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-900 text-white text-xs font-bold hover:bg-emerald-700 transition">
              <span>Visit official page</span><span aria-hidden="true">↗</span>
            </a>
            ${res.email ? `<a href="mailto:${escapeHtml(res.email)}" class="px-3 py-2 rounded-xl bg-white border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-100">${escapeHtml(res.email)}</a>` : ""}
          </div>
        </div>
      `).join("");
    }

    function updateDashboard() {
      const { stateData, countyData, adjustedAmi100, sizeMultiplier, householdAmiPercent, programs } = evaluateEligibility();
      const sizeVal = appState.householdSize;
      const name = appState.fullName.trim();
      const hasIncome = appState.annualIncome > 0;

      // Regional benchmark card
      document.getElementById("meta-base-ami").textContent = formatCurrency(countyData.areaMedianIncome.value);
      document.getElementById("meta-size-label").textContent = `${sizeVal} ${sizeVal === 1 ? "person" : "ppl"}`;
      document.getElementById("meta-multiplier").textContent = `${sizeMultiplier.toFixed(2)}x (${formatCurrency(adjustedAmi100)})`;
      document.getElementById("meta-agency-note").textContent = `${countyData.agencyNote} Program data checked ${DATA_VERIFIED}.`;

      // Fairfax preference points (only meaningful in Fairfax)
      const pill = document.getElementById("preference-points-pill");
      if (countyData.usesPreferencePoints) {
        const pts = (appState.livesOrWorksLocal ? 5 : 0) + (appState.hasEligibleDependents ? 1 : 0);
        pill.textContent = `${pts} Fairfax pts (+ up to 3 yearly)`;
        pill.classList.remove("hidden");
      } else {
        pill.classList.add("hidden");
      }

      // Hero banner
      document.getElementById("hero-jurisdiction-badge").textContent = `${countyData.name}, ${stateData.code}`;
      document.getElementById("hero-greeting").textContent = name ? `Homebuyer Opportunity Report for ${name}` : "Your Homebuyer Opportunity Report";
      document.getElementById("hero-subtext").textContent = hasIncome
        ? `Based on ${formatCurrency(appState.annualIncome)} household income for a ${sizeVal}-person household (about ${householdAmiPercent.toFixed(0)}% of area median income for your household size).`
        : "Enter your gross annual household income to see which programs fit.";
      // Only flag a missing income after the person has typed in the field.
      const showIncomeError = !hasIncome && incomeTouched;
      document.getElementById("income-error").classList.toggle("hidden", !showIncomeError);
      document.getElementById("annual-income").setAttribute("aria-invalid", String(showIncomeError));

      const eligibleCount = hasIncome ? programs.filter((p) => p.status === "eligible").length : 0;
      const conditionalCount = hasIncome ? programs.filter((p) => p.status === "conditional").length : 0;
      document.getElementById("stat-eligible-count").textContent = String(eligibleCount);
      document.getElementById("stat-conditional-count").textContent = String(conditionalCount);
      document.getElementById("ami-percent-label").textContent = hasIncome ? `${householdAmiPercent.toFixed(0)}% AMI` : "—";

      // AMI meter: 80% and 120% of household-adjusted median
      const lowCap = Math.round(adjustedAmi100 * 0.8);
      const highCap = Math.round(adjustedAmi100 * 1.2);
      document.getElementById("meter-low-label").textContent = `80% AMI (${formatCurrency(lowCap)})`;
      document.getElementById("meter-high-label").textContent = `120% AMI (${formatCurrency(highCap)})`;
      document.getElementById("ami-progress-bar").style.width = `${Math.min(100, Math.max(2, (appState.annualIncome / Math.max(highCap, 1)) * 100))}%`;

      renderSimulator(programs, householdAmiPercent);
      renderComparison(programs, householdAmiPercent);
      renderPartners(programs);
      renderOfficialOffices();

      const grid = document.getElementById("programs-grid");
      // Before income is entered, show every program as "enter income to check" instead of an empty list.
      const shown = hasIncome ? programs : programs.map((p) => (p.status === "ineligible" && p.closed
        ? p
        : { ...p, status: "pending", statusReason: "Enter your household income above to check this program." }));
      const focusId = PAGE.focusProgram || "";
      const ordered = focusId ? [...shown].sort((x, y) => (y.id === focusId) - (x.id === focusId)) : shown;
      const filteredPrograms = !hasIncome || appState.activeFilter === "all" ? ordered : ordered.filter((p) => p.status === appState.activeFilter);
      document.getElementById("visible-programs-count").textContent = hasIncome
        ? `Showing ${filteredPrograms.length} of ${programs.length} programs`
        : `${programs.length} programs to check`;
      grid.innerHTML = filteredPrograms.map((prog) => programCardHtml(prog, prog.id === focusId)).join("");

      grid.querySelectorAll(".prog-res-btn").forEach((btn) => {
        btn.addEventListener("click", () => openResourcesDrawer(btn.getAttribute("data-prog-res")));
      });

      renderChecklist(hasIncome ? programs : []);
      syncUrl();
    }

    const FUNDING = {
      open: { label: "Open", cls: "bg-emerald-50 text-emerald-800 border-emerald-200" },
      limited: { label: "Limited funds", cls: "bg-amber-50 text-amber-800 border-amber-200" },
      closed: { label: "Closed", cls: "bg-rose-50 text-rose-800 border-rose-200" },
      check: { label: "Confirm with lender", cls: "bg-slate-50 text-slate-600 border-slate-200" }
    };

    function programCardHtml(prog, isFocus) {
      const badgeStyles = {
        eligible: "bg-emerald-100 text-emerald-800 border-emerald-200",
        conditional: "bg-amber-100 text-amber-800 border-amber-200",
        ineligible: "bg-slate-100 text-slate-600 border-slate-200",
        pending: "bg-slate-50 text-slate-600 border-slate-200"
      };
      const badgeLabels = { eligible: "Likely Eligible", conditional: "Conditional", ineligible: "Not Available / Out of Range", pending: "Enter income to check" };
      const boxStyles = {
        eligible: "bg-emerald-50/70 border border-emerald-200/80 text-emerald-950",
        conditional: "bg-amber-50/70 border border-amber-200/80 text-amber-950",
        ineligible: "bg-slate-50 border border-slate-200 text-slate-700",
        pending: "bg-slate-50 border border-slate-200 text-slate-600"
      };
      const f = prog.funding && FUNDING[prog.funding.status];
      const checked = prog.funding ? formatDate(prog.funding.checked) : DATA_VERIFIED;
      return `
        <article id="program-${escapeHtml(prog.id)}" class="bg-white rounded-2xl shadow-sm border ${isFocus ? "border-emerald-400 ring-2 ring-emerald-200" : "border-slate-200/90"} p-5 sm:p-6 space-y-4 transition ${prog.status === "ineligible" ? "opacity-80" : ""} print-shadow-none">
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div class="space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="px-2.5 py-0.5 rounded-full text-[11px] font-bold border ${badgeStyles[prog.status]}">${badgeLabels[prog.status]}</span>
                ${f ? `<span class="funding-badge px-2 py-0.5 rounded-full text-[11px] font-semibold border ${f.cls}" title="${escapeHtml(prog.funding.note)}">Funding: ${f.label}</span>` : ""}
                <span class="text-[11px] font-semibold text-slate-500">${escapeHtml(prog.scope)}</span>
              </div>
              <h3 class="text-base sm:text-lg font-bold text-slate-900">${escapeHtml(prog.name)}</h3>
              <p class="text-xs font-medium text-slate-600">${escapeHtml(prog.type)}</p>
            </div>
            <div class="text-right">
              <span class="inline-block px-3 py-1.5 rounded-xl bg-slate-900 text-white text-xs sm:text-sm font-extrabold font-mono">${escapeHtml(prog.highlightValue)}</span>
              <span class="block text-[11px] text-slate-500 mt-1 font-mono">${escapeHtml(prog.thresholdDisplay)}</span>
            </div>
          </div>

          <div class="p-3 rounded-xl ${boxStyles[prog.status]} text-xs leading-relaxed">
            <strong>Assessment:</strong> ${escapeHtml(prog.statusReason)}
            ${prog.funding ? `<span class="block mt-1 text-slate-600"><strong>Funding:</strong> ${escapeHtml(prog.funding.note)} <span class="text-slate-400">(checked ${escapeHtml(checked)})</span></span>` : ""}
          </div>

          <div class="grid grid-cols-1 md:grid-cols-2 gap-4 pt-1">
            <div>
              <h4 class="text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-2">Key Benefits</h4>
              <ul class="space-y-1.5 text-xs text-slate-700">
                ${prog.benefits.map((b) => `<li class="flex items-start gap-2"><span class="text-emerald-600 font-bold" aria-hidden="true">•</span><span>${escapeHtml(b)}</span></li>`).join("")}
              </ul>
            </div>
            <div>
              <h4 class="text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-2">How to Qualify &amp; Apply</h4>
              <ol class="space-y-1.5 text-xs text-slate-700 list-decimal list-inside">
                ${prog.steps.map((st) => `<li>${escapeHtml(st)}</li>`).join("")}
              </ol>
            </div>
          </div>

          <div class="pt-3 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2">
            <a href="${escapeHtml(prog.sourceUrl)}" target="_blank" rel="noopener noreferrer" class="text-[11px] font-semibold text-emerald-700 hover:text-emerald-900 underline underline-offset-2">Official program page ↗ <span class="text-slate-400 no-underline">(checked ${escapeHtml(formatDate(prog.lastVerified))})</span></a>
            ${PROGRAM_PAGES[prog.id] ? `<a href="${escapeHtml(BASE_PATH + PROGRAM_PAGES[prog.id])}" class="text-[11px] font-semibold text-slate-600 hover:text-slate-900 underline underline-offset-2">Program guide</a>` : ""}
            <button type="button" data-prog-res="${escapeHtml(prog.id)}" class="prog-res-btn no-print px-3 py-1.5 rounded-xl bg-emerald-50 text-emerald-800 border border-emerald-200 hover:bg-emerald-100 text-xs font-bold transition cursor-pointer">
              Contacts &rarr;
            </button>
          </div>
        </article>`;
    }

    function syncFormFromState() {
      document.getElementById("annual-income").value = appState.annualIncome || "";
      document.getElementById("household-size").value = String(appState.householdSize);
      document.getElementById("qual-first-gen").checked = appState.isFirstGenBuyer;
      document.getElementById("qual-veteran").checked = appState.isVeteranOrMilitary;
      document.getElementById("qual-live-work-local").checked = appState.livesOrWorksLocal;
      document.getElementById("qual-dependents").checked = appState.hasEligibleDependents;
      document.getElementById("target-home-price").value = appState.targetHomePrice;
      document.getElementById("cash-savings").value = appState.cashSavings || "";
      document.getElementById("monthly-debts").value = appState.monthlyDebts || "";
      document.getElementById("base-rate").value = appState.baseRate;
      document.getElementById("include-sparc").checked = appState.includeSparc;
      setFthbToggle();
      setCreditButtons();
    }

    function setFthbToggle() {
      const toggle = document.getElementById("first-time-toggle");
      const knob = document.getElementById("first-time-knob");
      toggle.setAttribute("aria-checked", String(appState.isFirstTimeBuyer));
      toggle.classList.toggle("bg-emerald-600", appState.isFirstTimeBuyer);
      toggle.classList.toggle("bg-slate-300", !appState.isFirstTimeBuyer);
      knob.classList.toggle("translate-x-5", appState.isFirstTimeBuyer);
      knob.classList.toggle("translate-x-0", !appState.isFirstTimeBuyer);
    }

    function setCreditButtons() {
      document.querySelectorAll(".credit-tier-btn").forEach((b) => {
        const active = Number(b.getAttribute("data-credit-tier")) === appState.creditScoreTier;
        b.setAttribute("aria-pressed", String(active));
        b.className = active
          ? "credit-tier-btn px-2.5 py-1 rounded-lg text-xs font-bold bg-white text-slate-900 shadow-sm cursor-pointer"
          : "credit-tier-btn px-2.5 py-1 rounded-lg text-xs font-semibold text-slate-600 hover:text-slate-900 cursor-pointer";
      });
    }

    /**
     * ============================================================================
     * SHAREABLE URL STATE (name is never put in the URL)
     * ============================================================================
     */
    const URL_KEYS = {
      i: ["annualIncome", Number], h: ["householdSize", Number], c: ["selectedCounty", String],
      f: ["isFirstTimeBuyer", (v) => v === "1"], g: ["isFirstGenBuyer", (v) => v === "1"],
      v: ["isVeteranOrMilitary", (v) => v === "1"], l: ["livesOrWorksLocal", (v) => v === "1"],
      d: ["hasEligibleDependents", (v) => v === "1"], p: ["targetHomePrice", Number],
      s: ["creditScoreTier", Number], t: ["loanType", String], sv: ["cashSavings", Number],
      db: ["monthlyDebts", Number], r: ["baseRate", Number], sp: ["includeSparc", (v) => v === "1"],
      m: ["simPath", String]
    };

    // Privacy: the address bar only ever shows the county page (/fairfax-county/).
    // Income and other inputs go into a link ONLY when the person clicks
    // "Copy share link". Links that arrive with inputs are applied, then the
    // numbers are removed from the address bar so they aren't re-shared by accident.
    const DEFAULT_STATE = { ...appState };
    let incomeTouched = false;

    function countyPath(countyId) {
      return `${BASE_PATH}${SITE.counties[countyId].slug}/`;
    }

    function syncUrl() {
      const target = countyPath(appState.selectedCounty);
      const onHomePage = location.pathname === BASE_PATH && appState.selectedCounty === DEFAULT_STATE.selectedCounty;
      if (onHomePage || (location.pathname === target && !location.search && !location.hash)) return;
      try { history.replaceState(null, "", target); } catch (e) { /* ignore */ }
    }

    function buildShareUrl() {
      const params = new URLSearchParams();
      Object.entries(URL_KEYS).forEach(([key, [field]]) => {
        if (field === "selectedCounty") return;
        const val = appState[field];
        if (val === DEFAULT_STATE[field]) return;
        params.set(key, typeof val === "boolean" ? (val ? "1" : "0") : String(val));
      });
      const query = params.toString();
      return `${location.origin}${countyPath(appState.selectedCounty)}${query ? "?" + query : ""}`;
    }

    function loadFromUrl() {
      // Query string (current format) or #hash (links shared before the multi-page version).
      const raw = location.search.length > 1 ? location.search.slice(1) : (location.hash.length > 1 ? location.hash.slice(1) : "");
      if (!raw) return;
      const params = new URLSearchParams(raw);
      const counties = HOUSING_REGISTRY.VA.counties;
      Object.entries(URL_KEYS).forEach(([key, [field, parse]]) => {
        if (!params.has(key)) return;
        const val = parse(params.get(key));
        if (typeof val === "number" && !Number.isFinite(val)) return;
        appState[field] = val;
      });
      if (!counties[appState.selectedCounty]) appState.selectedCounty = DEFAULT_STATE.selectedCounty;
      appState.householdSize = Math.min(8, Math.max(1, Math.round(appState.householdSize) || 2));
      appState.annualIncome = Math.max(0, appState.annualIncome);
      appState.targetHomePrice = Math.min(800000, Math.max(150000, appState.targetHomePrice));
      if (![620, 640, 680].includes(appState.creditScoreTier)) appState.creditScoreTier = 680;
      if (!["fha", "conv"].includes(appState.loanType)) appState.loanType = "fha";
      if (!["open_market", "below_market"].includes(appState.simPath)) appState.simPath = "open_market";
      if (appState.annualIncome > 0) incomeTouched = true;
    }

    /**
     * ============================================================================
     * PRINT / PDF REPORT
     * ============================================================================
     */
    function buildPrintSummary() {
      const el = document.getElementById("print-summary");
      if (!el) return;
      const { countyData, programs, householdAmiPercent } = evaluateEligibility();
      const r = appState.annualIncome > 0 ? runSimulation(programs, householdAmiPercent) : null;
      const max43 = r ? solveMaxPrice(43) : null;
      const max45 = r ? solveMaxPrice(45) : null;
      const row = (k, v) => `<tr><th scope="row">${escapeHtml(k)}</th><td>${escapeHtml(v)}</td></tr>`;
      const credit = appState.creditScoreTier === 680 ? "680+" : appState.creditScoreTier === 640 ? "640–679" : "620–639";
      const relevant = programs.filter((p) => p.status === "eligible" || p.status === "conditional");
      const fundingLabel = (p) => (p.funding && FUNDING[p.funding.status] ? FUNDING[p.funding.status].label : "—");
      const shortUrl = (u) => u.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");
      const localProgram = relevant.find((p) => p.sim && p.sim.kind === "local_loan");
      const questions = [
        "Are you a Virginia Housing-approved lender, and which Virginia Housing first mortgages can I use?",
        "For my numbers, which is better: the DPA Grant or the Plus Second Mortgage?",
        localProgram ? `Do you work with the ${localProgram.name}? What is its current funding and timeline?` : null,
        relevant.some((p) => p.sim && p.sim.kind === "rate_cut") ? "Can you reserve SPARC funds for me, and when?" : null,
        "What are today's rate, APR and estimated closing costs for this scenario?",
        "How much cash should I have at closing, including reserves?"
      ].filter(Boolean);
      el.innerHTML = `
        <h1>Homebuyer Scenario for Your Lender${appState.fullName.trim() ? " — " + escapeHtml(appState.fullName.trim()) : ""}</h1>
        <p class="print-meta">${escapeHtml(countyData.displayName)}, Virginia • Prepared ${escapeHtml(new Date().toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" }))} with NoVA Homebuyer Finder • Program data verified ${escapeHtml(DATA_VERIFIED)}</p>
        <div class="print-grid">
          <section>
            <h2>Borrower scenario</h2>
            <table>
              ${row("Household size", String(appState.householdSize))}
              ${row("Gross annual income (all adults 18+)", formatCurrency(appState.annualIncome))}
              ${row("Income vs. area median", r ? `about ${householdAmiPercent.toFixed(0)}% AMI` : "—")}
              ${row("Buying in", countyData.displayName)}
              ${row("First-time buyer", appState.isFirstTimeBuyer ? "Yes" : "No")}
              ${row("Military / veteran", appState.isVeteranOrMilitary ? "Yes" : "No")}
              ${row("Lives or works locally", appState.livesOrWorksLocal ? "Yes" : "No")}
              ${row("Credit score range", credit)}
              ${row("Monthly debt payments", formatCurrency(appState.monthlyDebts))}
              ${row("Cash available", formatCurrency(appState.cashSavings))}
            </table>
          </section>
          <section>
            <h2>Estimate</h2>
            ${r ? `<table>
              ${row("Target price", formatCurrency(r.price) + (r.isBelowMarket ? " (ADU/WDU path)" : ""))}
              ${row("Loan type / first mortgage", `${r.loanLabel} • ${formatCurrency(r.firstMortgage)}`)}
              ${row("Assistance used", r.stack.filter((s) => s.amount).map((s) => `${s.name} ${formatCurrency(s.amount)}`).join("; ") || "None")}
              ${row("Est. cash to close", formatCurrency(r.cashToClose))}
              ${row("Est. monthly payment", `${formatCurrency(Math.round(r.housingPayment))} (P&I ${formatCurrency(Math.round(r.firstPI + r.plusPI))}, tax ${formatCurrency(Math.round(r.taxes))}, ins. ${formatCurrency(Math.round(r.insurance))}${r.mi ? `, MI ${formatCurrency(Math.round(r.mi))}` : ""})`)}
              ${row("Rate used", `${r.rate.toFixed(3).replace(/0+$/, "").replace(/\.$/, "")}%${r.rateCut ? " (incl. SPARC −1%)" : ""}`)}
              ${row("Debt-to-income (housing / total)", r.backDti == null ? "—" : `${r.frontDti.toFixed(0)}% / ${r.backDti.toFixed(0)}%`)}
              ${row("Max price at 43% / 45% DTI", max43 ? `${formatCurrency(max43.price)} / ${formatCurrency((max45 || max43).price)}` : "under $100,000")}
            </table>` : "<p>Enter an income to see an estimate.</p>"}
          </section>
        </div>
        <h2>Programs to discuss</h2>
        ${relevant.length ? `<table class="programs">
          <thead><tr><th>Program</th><th>Fit</th><th>Funding</th><th>Official page</th></tr></thead>
          <tbody>${relevant.map((p) => `<tr><td>${escapeHtml(p.name)}</td><td>${p.status === "eligible" ? "Likely eligible" : "Conditional"}</td><td>${escapeHtml(fundingLabel(p))}</td><td class="url">${escapeHtml(shortUrl(p.sourceUrl))}</td></tr>`).join("")}</tbody>
        </table>` : "<p>None yet. Enter an income to check programs.</p>"}
        <div class="print-grid">
          <section>
            <h2>Questions for your lender</h2>
            <ol>${questions.map((q) => `<li>${escapeHtml(q)}</li>`).join("")}</ol>
          </section>
          <section>
            <h2>Lender notes</h2>
            <div class="note-lines"><p>Loan officer / NMLS:</p><p>Phone / email:</p><p>Quoted rate &amp; APR:</p><p>Next step &amp; date:</p></div>
          </section>
        </div>
        <p class="print-disclaimer">Planning estimate only, prepared by the buyer with a free online tool. Not a loan application, approval, or commitment to lend. Program rules, limits and funding change; confirm with each program and the lender.</p>
      `;
    }

    /**
     * ============================================================================
     * INITIALIZATION & EVENT LISTENERS
     * ============================================================================
     */
    // Program landing pages preset the purchase path (e.g. ADU/WDU programs).
    if (PAGE.presetPath === "below_market") { appState.simPath = "below_market"; appState.targetHomePrice = 285000; }

    window.addEventListener("DOMContentLoaded", () => {
      loadFromUrl();
      populateLocationSelects();
      syncFormFromState();
      document.querySelectorAll(".data-verified-date").forEach((el) => { el.textContent = DATA_VERIFIED; });

      const numberInput = (id, field, { min = 0, fallback = 0 } = {}) => {
        document.getElementById(id).addEventListener("input", (e) => {
          const n = Number(e.target.value);
          appState[field] = Number.isFinite(n) && e.target.value !== "" ? Math.max(min, n) : fallback;
          updateDashboard();
        });
      };

      document.getElementById("buyer-name").addEventListener("input", (e) => {
        appState.fullName = e.target.value;
        updateDashboard();
      });
      numberInput("annual-income", "annualIncome");
      numberInput("cash-savings", "cashSavings");
      numberInput("monthly-debts", "monthlyDebts");
      numberInput("base-rate", "baseRate", { fallback: SIM_ASSUMPTIONS.defaultRate });

      document.getElementById("household-size").addEventListener("change", (e) => {
        appState.householdSize = Number(e.target.value) || 1;
        updateDashboard();
      });
      document.getElementById("county-select").addEventListener("change", (e) => {
        appState.selectedCounty = e.target.value;
        updateDashboard();
      });

      document.getElementById("first-time-toggle").addEventListener("click", () => {
        appState.isFirstTimeBuyer = !appState.isFirstTimeBuyer;
        setFthbToggle();
        updateDashboard();
      });

      [["qual-first-gen", "isFirstGenBuyer"], ["qual-veteran", "isVeteranOrMilitary"],
       ["qual-live-work-local", "livesOrWorksLocal"], ["qual-dependents", "hasEligibleDependents"],
       ["include-sparc", "includeSparc"]].forEach(([id, field]) => {
        document.getElementById(id).addEventListener("change", (e) => {
          appState[field] = e.target.checked;
          updateDashboard();
        });
      });

      document.getElementById("target-home-price").addEventListener("input", (e) => {
        appState.targetHomePrice = Number(e.target.value) || 425000;
        updateDashboard();
      });

      document.querySelectorAll(".credit-tier-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          appState.creditScoreTier = Number(btn.getAttribute("data-credit-tier"));
          setCreditButtons();
          updateDashboard();
        });
      });

      document.querySelectorAll(".loan-type-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          appState.loanType = btn.getAttribute("data-loan-type");
          updateDashboard();
        });
      });

      document.querySelectorAll(".sim-path-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          appState.simPath = btn.getAttribute("data-sim-path");
          if (appState.simPath === "below_market" && appState.targetHomePrice > 450000) {
            appState.targetHomePrice = 285000;
            document.getElementById("target-home-price").value = 285000;
          }
          updateDashboard();
        });
      });

      document.querySelectorAll(".filter-tab").forEach((tab) => {
        tab.addEventListener("click", () => {
          appState.activeFilter = tab.getAttribute("data-filter");
          document.querySelectorAll(".filter-tab").forEach((t) => {
            t.setAttribute("aria-pressed", "false");
            t.className = "filter-tab px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-600 hover:text-slate-900 cursor-pointer";
          });
          tab.setAttribute("aria-pressed", "true");
          tab.className = "filter-tab px-3 py-1.5 rounded-lg text-xs font-bold bg-slate-900 text-white cursor-pointer";
          updateDashboard();
        });
      });

      document.getElementById("open-resources-btn").addEventListener("click", () => openResourcesDrawer(null));
      document.getElementById("official-offices-all-btn").addEventListener("click", () => openResourcesDrawer(null));
      document.getElementById("simulator-output-card").addEventListener("click", (e) => {
        const btn = e.target.closest("[data-action=set-max-price]");
        if (!btn) return;
        appState.targetHomePrice = Number(btn.dataset.price);
        document.getElementById("target-home-price").value = appState.targetHomePrice;
        updateDashboard();
      });
      document.getElementById("partners-scope-btn").addEventListener("click", () => {
        appState.partnerScope = appState.partnerScope === "all" ? "county" : "all";
        updateDashboard();
      });
      document.getElementById("close-resources-btn").addEventListener("click", closeResourcesDrawer);
      document.getElementById("resources-drawer-backdrop").addEventListener("click", closeResourcesDrawer);
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") closeResourcesDrawer();
      });

      document.querySelectorAll(".res-filter-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          appState.focusedProgramId = null;
          appState.resourceFilter = btn.getAttribute("data-res-filter");
          document.querySelectorAll(".res-filter-btn").forEach((b) => {
            b.className = "res-filter-btn px-3 py-1.5 rounded-lg text-xs font-semibold bg-white text-slate-700 border border-slate-200 hover:bg-slate-100 cursor-pointer";
          });
          btn.className = "res-filter-btn px-3 py-1.5 rounded-lg text-xs font-bold bg-slate-900 text-white cursor-pointer";
          renderResourcesList();
        });
      });

      const printReport = () => { buildPrintSummary(); window.print(); };
      document.getElementById("print-summary-btn").addEventListener("click", printReport);
      document.getElementById("print-report-btn").addEventListener("click", printReport);
      window.addEventListener("beforeprint", buildPrintSummary);
      document.getElementById("annual-income").addEventListener("input", () => { incomeTouched = true; }, true);
      document.querySelectorAll(".copy-link-btn").forEach((btn) => {
        const label = btn.textContent;
        btn.addEventListener("click", async () => {
          const url = buildShareUrl();
          try {
            await navigator.clipboard.writeText(url);
            btn.textContent = "Link copied — it includes your numbers";
          } catch (e) {
            window.prompt("Copy this link (it includes your numbers):", url);
          }
          setTimeout(() => { btn.textContent = label; }, 3000);
        });
      });

      updateDashboard();
    });

    // Read-only hook for automated tests (tests/e2e.py). Not used by the page.
    window.__novaApp = { appState, evaluateEligibility, runSimulation, updateDashboard, buildPrintSummary, buildShareUrl, site: SITE };
})();
