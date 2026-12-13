/**
 * autofillCore.mjs -- Universal Teletalk Form-Filling Engine
 * Shared between local desktop Playwright and Cloudflare Browser Run.
 */

// Strict submit selectors (standard across all Teletalk portals)
export const STRICT_SUBMIT_SEL = [
  "input[type=submit]",
  "button[type=submit]",
  "#submit",
  "#btnSubmit",
  "#submit_btn",
  "input[value*='Submit' i]",
  "input[value*='Next' i]",
].join(", ");

export const FALLBACK_SUBMIT_SEL = [
  "button:has-text('Submit')",
  "a:has-text('Submit')",
  "a:has-text('Next')",
  "input[type=image]",
].join(", ");

// ── 1. Smart Input & Dropdown Fillers ──────────────────────────────────────────

export async function fillText(page, selector, value) {
  if (value === undefined || value === null || value === "") return false;
  try {
    const el = page.locator(selector).first();
    if (await el.count().catch(() => 0)) {
      await el.click({ force: true }).catch(() => {});
      await el.fill(String(value)).catch(() => {});
      await el.evaluate((e, v) => {
        e.value = v;
        e.dispatchEvent(new Event("input", { bubbles: true }));
        e.dispatchEvent(new Event("change", { bubbles: true }));
        e.style.backgroundColor = "#dcfce7";
      }, String(value)).catch(() => {});
      return true;
    }
  } catch (_) {}
  return false;
}

export async function selectFuzzy(page, selector, wanted) {
  if (wanted === undefined || wanted === null || String(wanted).trim() === "") return false;
  try {
    const select = page.locator(selector).first();
    if (!(await select.count().catch(() => 0))) return false;

    const options = await select.locator("option").allTextContents().catch(() => []);
    const normalize = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");
    const target = normalize(wanted);

    const synonyms = {
      notapplicable: ["nonquota", "none", "no", "general", "na", "nil"],
      nonquota: ["general", "none", "notapplicable", "no", "na", "nil"],
      none: ["no", "notapplicable", "na", "nil", "nonquota", "general"],
      no: ["notapplicable", "none", "na", "nil", "general"],
      single: ["unmarried"],
      unmarried: ["single"],
      married: ["married"],
      male: ["m"],
      female: ["f"],
      islam: ["muslim", "islamic"],
      bangladeshi: ["bangladesh", "bd"],
      // District names were officially renamed; profiles may hold either form.
      chittagong: ["chattogram"],
      chattogram: ["chittagong"],
      barisal: ["barishal"],
      barishal: ["barisal"],
      comilla: ["cumilla"],
      cumilla: ["comilla"],
      jessore: ["jashore"],
      jashore: ["jessore"],
      bogra: ["bogura"],
      bogura: ["bogra"],
      netrokona: ["netrakona"],
      netrakona: ["netrokona"],
    };

    const targetsToTry = [target, ...(synonyms[target] || [])];
    let match = null;
    for (const t of targetsToTry) {
      match = options.find((o) => normalize(o) === t);
      if (!match) match = options.find((o) => normalize(o).includes(t) && t.length > 2);
      if (!match) match = options.find((o) => t.includes(normalize(o)) && normalize(o).length > 2);
      if (match) break;
    }

    if (match) {
      await select.selectOption({ label: match }).catch(() => {});
      await select.evaluate((el) => {
        if (typeof el.onchange === "function") {
          try { el.onchange(); } catch (e) {}
        }
        el.dispatchEvent(new Event("change", { bubbles: true }));
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.style.backgroundColor = "#dcfce7";
      }).catch(() => {});
      return true;
    }
  } catch (_) {}
  return false;
}

export async function waitForOptions(page, selector, minCount = 2, timeout = 3000) {
  try {
    const select = page.locator(selector).first();
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const count = await select.locator("option").count().catch(() => 0);
      if (count >= minCount) return true;
      await page.waitForTimeout(200);
    }
  } catch (_) {}
  return false;
}

// ── 2. Form Fillers ────────────────────────────────────────────────────────────

export async function fillMainForm(page, profile) {
  if (!profile) return 0;
  let count = 0;

  // Basic Personal Info
  if (await fillText(page, "#name, input[name='name']", profile.name_en)) count++;
  if (await fillText(page, "#name_bn, input[name='name_bn']", profile.name_bn)) count++;
  if (await fillText(page, "#father, input[name='father_name']", profile.father_en)) count++;
  if (await fillText(page, "#father_bn, input[name='father_name_bn']", profile.father_bn)) count++;
  if (await fillText(page, "#mother, input[name='mother_name']", profile.mother_en)) count++;
  if (await fillText(page, "#mother_bn, input[name='mother_name_bn']", profile.mother_bn)) count++;
  if (await fillText(page, "#dob, input[name='dob']", profile.dob)) count++;

  if (await selectFuzzy(page, "#gender, select[name='gender']", profile.gender)) count++;
  if (await selectFuzzy(page, "#religion, select[name='religion']", profile.religion)) count++;
  if (await selectFuzzy(page, "#nationality, select[name='nationality']", profile.nationality)) count++;
  if (await selectFuzzy(page, "#marital_status, select[name='marital_status']", profile.marital_status)) count++;
  if (await selectFuzzy(page, "#quota, select[name='quota']", profile.quota || "Non Quota")) count++;

  // Identifiers. NID / birth registration / passport are Yes/No selects that
  // reveal a number input only after "Yes" is chosen.
  if (await fillRevealedIdField(page, "#nid", "#nid_no", profile.national_id)) count++;
  if (await fillRevealedIdField(page, "#breg", "#breg_no", profile.birth_registration)) count++;
  if (await fillRevealedIdField(page, "#passport", "#passport_no", profile.passport_id)) count++;
  if (await fillText(page, "#mobile, input[name='mobile'], input[name='mobile_no']", profile.mobile)) count++;
  if (await fillText(page, "#confirm_mobile, #re_mobile, input[name='confirm_mobile']", profile.mobile)) count++;
  if (await fillText(page, "#email, input[name='email']", profile.email)) count++;
  if (await selectFuzzy(page, "#dep_status, select[name='dep_status']", profile.departmental_status)) count++;

  // Addresses are stored as nested objects in the encrypted profile.
  count += await fillAddressBlock(page, "present", profile.present_address || {});
  count += await fillAddressBlock(page, "permanent", profile.permanent_address || {});

  // Education
  count += await fillLevelWithGroup(page, "ssc", profile.ssc);
  count += await fillLevelWithGroup(page, "hsc", profile.hsc);
  count += await fillGraduation(page, profile.graduation);

  return count;
}

async function fillRevealedIdField(page, selectSel, inputSel, value) {
  const select = page.locator(selectSel).first();
  if (!(await select.count().catch(() => 0))) return false;

  const strVal = value === undefined || value === null ? "" : String(value).trim();
  const hasValue = strVal !== "" && !/^(no|na|none|0|false)$/i.test(strVal);

  await select.evaluate((el, isYes) => {
    let chosen = -1;
    for (let i = 0; i < el.options.length; i++) {
      const opt = el.options[i];
      const txt = (opt.text || "").trim().toLowerCase();
      const val = (opt.value || "").trim().toLowerCase();
      if (isYes) {
        if (txt === "yes" || val === "yes" || val === "1" || txt.includes("yes") || txt.includes("হ্যাঁ") || val === "y") { chosen = i; break; }
      } else {
        if (txt === "no" || val === "no" || val === "0" || val === "2" || val === "na" || txt.includes("no") || txt.includes("না") || val === "n") { chosen = i; break; }
      }
    }
    if (chosen !== -1) {
      el.selectedIndex = chosen;
      el.value = el.options[chosen].value;
      if (typeof el.onchange === "function") { try { el.onchange(); } catch (_) {} }
      if (typeof window.onChangePassport === "function") { try { window.onChangePassport(el); } catch (_) {} }
      if (typeof window.onChangeNid === "function") { try { window.onChangeNid(el); } catch (_) {} }
      if (typeof window.onChangeBreg === "function") { try { window.onChangeBreg(el); } catch (_) {} }
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }, hasValue).catch(() => {});

  if (!hasValue) return true;

  const input = page.locator(inputSel).first();
  if (!(await input.count().catch(() => 0))) return true;
  await input.waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
  await input.fill(strVal).catch(() => {});
  await input.evaluate((el, val) => {
    el.value = val;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }, strVal).catch(() => {});
  return true;
}

async function fillAddressBlock(page, prefix, address) {
  if (!address || !Object.keys(address).length) return 0;
  let count = 0;
  const fields = [
    [`#${prefix}_careof`, address.care_of],
    [`#${prefix}_village`, address.village_road_house],
    [`#${prefix}_post`, address.post_office],
    [`#${prefix}_postcode`, address.post_code],
  ];
  for (const [selector, value] of fields) {
    if (await fillText(page, selector, value)) count++;
  }
  if (await selectFuzzy(page, `#${prefix}_district`, address.district)) {
    count++;
    await waitForOptions(page, `#${prefix}_upazila`, 2, 6000);
    if (await selectFuzzy(page, `#${prefix}_upazila`, address.upazila)) count++;
  }
  return count;
}

async function fillLevelWithGroup(page, prefix, level) {
  if (!level) return 0;
  let count = 0;
  const examSel = `#${prefix}_exam`;
  const groupSel = `#${prefix}_group`;
  const boardSel = `#${prefix}_board`;

  const examOk = await selectFuzzy(page, examSel, level.examination);
  if (examOk) count++;
  if (await selectFuzzy(page, boardSel, level.board)) count++;
  if (examOk) await waitForOptions(page, groupSel, 2, 4000);
  if (await selectFuzzy(page, groupSel, level.group)) count++;
  if (await fillText(page, `#${prefix}_roll`, level.roll)) count++;
  if (await fillResultType(page, prefix, level, /^gpa$/i, "GPA")) count++;
  if (await selectFuzzy(page, `#${prefix}_year`, level.year)) count++;
  return count;
}

async function fillGraduation(page, grad) {
  if (!grad) return 0;
  const graExam = page.locator("#gra_exam");
  if (!(await graExam.count().catch(() => 0))) return 0;

  const gradCbSel = [
    "input[type=checkbox]#gra_applicable",
    "input[type=checkbox][name*='gra_app']",
    "input[type=checkbox][name*='chk_gra']",
    "input[type=checkbox][id*='gra']",
  ].join(", ");
  const gradCbs = await page.locator(gradCbSel).all().catch(() => []);
  for (const cb of gradCbs) {
    if (!(await cb.isVisible().catch(() => false))) continue;
    await cb.evaluate((el) => {
      el.checked = true;
      if (typeof el.onclick === "function") { try { el.onclick(); } catch (_) {} }
      if (typeof el.onchange === "function") { try { el.onchange(); } catch (_) {} }
      el.dispatchEvent(new Event("click", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }).catch(() => {});
    await cb.check({ force: true }).catch(() => {});
    await page.waitForTimeout(300);
    break;
  }

  if (!(await graExam.isVisible().catch(() => false)) || (await graExam.isDisabled().catch(() => false))) {
    return 0;
  }

  let count = 0;
  if (await selectFuzzy(page, "#gra_exam", grad.examination)) count++;
  const instituteOk = await selectFuzzy(page, "#gra_institute", grad.institute || grad.university);
  if (instituteOk) {
    count++;
    await waitForOptions(page, "#gra_subject", 2, 4000);
  }
  if (await selectFuzzy(page, "#gra_subject", grad.subject)) count++;
  if (await selectFuzzy(page, "#gra_year", grad.passing_year || grad.year)) count++;
  const duration = String(grad.duration || "").replace(/^0+/, "");
  if (duration) {
    const ok = await selectFuzzy(page, "#gra_duration", `${grad.duration} Years`);
    if (!ok) await selectFuzzy(page, "#gra_duration", `${duration} Years`);
  }
  if (await fillResultType(page, "gra", grad, /^cgpa$/i, "CGPA")) count++;
  return count;
}

async function fillResultType(page, prefix, level, resultKeywordRe, kind) {
  if (!level) return false;
  const resultText = level.result || (kind === "CGPA" ? "CGPA" : "GPA");
  if (!resultKeywordRe.test(resultText)) return false;
  const scale = level.scale || (kind === "CGPA" ? "4" : "5");
  const wanted = `${kind}(out of ${scale})`;
  if (!(await selectFuzzy(page, `#${prefix}_result_type`, wanted))) return false;
  const input = page.locator(`#${prefix}_result`).first();
  if (!(await input.count().catch(() => 0))) return false;
  await input.waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
  await input.fill(String(level.gpa ?? level.cgpa ?? "")).catch(() => {});
  return true;
}

export async function fillOtherQualifications(page) {
  // Answer "Yes" to computer typing / literacy questions
  try {
    await page.evaluate(() => {
      const selects = Array.from(document.querySelectorAll("select"));
      selects.forEach((sel) => {
        const text = (sel.closest("tr, td, div")?.textContent || "").toLowerCase();
        if (text.includes("computer") || text.includes("typing") || text.includes("literacy")) {
          for (let i = 0; i < sel.options.length; i++) {
            if (sel.options[i].text.toLowerCase().includes("yes")) {
              sel.selectedIndex = i;
              sel.dispatchEvent(new Event("change", { bubbles: true }));
              sel.style.backgroundColor = "#dcfce7";
              break;
            }
          }
        }
      });
    });
  } catch (_) {}
}

// Organization preference (TGTDPLC/BGDCL etc). Moves every available option
// into the "Choice Sequence" box in listed order when the applicant has not
// already chosen. The applicant can reorder before submitting.
export async function fillOrganizationChoices(page) {
  try {
    const from = page.locator('select[name="from[]"]').first();
    const to = page.locator('select[name="to[]"]').first();
    if (!(await from.count().catch(() => 0)) || !(await to.count().catch(() => 0))) {
      return false;
    }
    const already = await to.locator("option").count().catch(() => 0);
    if (already > 0) return true;

    const moved = await page
      .evaluate(() => {
        const fromEl = document.querySelector('select[name="from[]"]');
        const toEl = document.querySelector('select[name="to[]"]');
        const btn = document.getElementById("multiselect_rightSelected");
        if (!fromEl || !toEl) return [];
        const hasMoveRight = typeof window.moveRight === "function";
        const labels = [];
        let guard = 0;
        while (fromEl.options.length > 0 && guard < 100) {
          guard++;
          const opt = fromEl.options[0];
          const label = (opt.text || "").trim();
          opt.selected = true;
          if (hasMoveRight) window.moveRight();
          else if (btn) btn.click();
          else {
            toEl.appendChild(opt);
            fromEl.dispatchEvent(new Event("change", { bubbles: true }));
            toEl.dispatchEvent(new Event("change", { bubbles: true }));
          }
          labels.push(label);
          if (toEl.options.length === 0) break;
        }
        Array.from(toEl.options).forEach((option) => { option.selected = true; });
        toEl.dispatchEvent(new Event("change", { bubbles: true }));
        return labels;
      })
      .catch(() => []);
    return moved.length > 0;
  } catch (_) {
    return false;
  }
}

export async function tickDeclarationCheckbox(page) {
  try {
    const specific = page.locator("#agree, #declaration, input[name='agree']").first();
    if (await specific.count().catch(() => 0)) {
      await specific.check({ force: true }).catch(() => {});
      await page.waitForTimeout(200);
      return true;
    }
    const chk = page.locator("input[type='checkbox']").last();
    if (await chk.count().catch(() => 0)) {
      await chk.check({ force: true }).catch(() => {});
      await page.waitForTimeout(200);
      return true;
    }
  } catch (_) {}
  return false;
}

export async function findAndClickSubmit(page, { timeoutMs = 8000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const btn = page.locator(STRICT_SUBMIT_SEL).first();
    if (await btn.count().catch(() => 0) && (await btn.isVisible().catch(() => false))) {
      await btn.scrollIntoViewIfNeeded().catch(() => {});
      await btn.evaluate((el) => { el.disabled = false; }).catch(() => {});
      await btn.click({ force: true }).catch(() => {});
      await page.waitForTimeout(1500);
      return true;
    }
    await page.waitForTimeout(400);
  }
  return false;
}

// ── 3. High-level Universal Autofill Pipeline ─────────────────────────────────

function normalizeTitle(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9\u0980-\u09ff]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function titleScore(label, title) {
  const want = normalizeTitle(title);
  const got = normalizeTitle(label);
  if (!want || !got) return 0;
  if (got.includes(want)) return 1000;
  const tokens = want.split(" ").filter((token) => token.length > 1);
  if (!tokens.length) return 0;
  const hits = tokens.filter((token) => got.includes(token)).length;
  return hits / tokens.length;
}

async function pageHasApplicationForm(page) {
  const nameFields = await page
    .locator("#name, input[name='name'], input[name='applicant_name']")
    .count()
    .catch(() => 0);
  if (nameFields > 0) return true;
  const markers = await page
    .locator("#father, #mother, #dob, #ssc_exam, #gra_exam, #present_district")
    .count()
    .catch(() => 0);
  return markers >= 2;
}

async function pageSignature(page) {
  const url = page.url();
  const radios = await page.locator("input[type=radio]").count().catch(() => 0);
  const inputs = await page.locator("input, select, textarea").count().catch(() => 0);
  return `${url}|${radios}|${inputs}`;
}

async function clickWizardNext(page) {
  const selectors = [
    "input[type=submit][value*='Next' i]",
    "input[type=submit]",
    "button[type=submit]",
    "button:has-text('Next')",
    "input[value*='Next' i]",
  ];
  for (const selector of selectors) {
    const btn = page.locator(selector).first();
    if (!(await btn.count().catch(() => 0))) continue;
    if (!(await btn.isVisible().catch(() => false))) continue;
    await btn.scrollIntoViewIfNeeded().catch(() => {});
    await btn.evaluate((el) => { el.disabled = false; }).catch(() => {});
    await Promise.all([
      page.waitForNavigation({ timeout: 10000, waitUntil: "domcontentloaded" }).catch(() => {}),
      btn.click({ force: true }).catch(() => {}),
    ]);
    await page.waitForTimeout(1200);
    return true;
  }
  return false;
}

async function radioLabel(radio) {
  return (
    (await radio
      .evaluate((el) => {
        const container = el.closest("label, tr, li, div");
        return (container?.innerText || el.getAttribute("aria-label") || "").trim();
      })
      .catch(() => "")) || ""
  );
}

async function activeRadios(page) {
  const radios = await page.locator("input[type=radio]").all().catch(() => []);
  const visible = [];
  for (const radio of radios) {
    if (await radio.isVisible().catch(() => false)) visible.push(radio);
  }
  return visible;
}

async function findWizardLink(page) {
  const anchors = await page.locator("a").all().catch(() => []);
  const candidates = [];
  for (const anchor of anchors) {
    const text = ((await anchor.innerText().catch(() => "")) || "").trim();
    const href = ((await anchor.getAttribute("href").catch(() => "")) || "").trim();
    if (!href || href.startsWith("#") || href.toLowerCase().startsWith("javascript:")) continue;
    let absolute;
    try {
      absolute = new URL(href, page.url()).href;
    } catch (_) {
      continue;
    }
    if (!/^https?:/i.test(absolute)) continue;
    const year = Number((absolute.match(/(20\d\d)/) || [])[1] || 0);
    let score = 0;
    if (/application form|apply online|online application|apply now/i.test(text)) score = 100;
    else if (/circulars?\.php|apply\.php|application/i.test(absolute)) score = 80;
    else if (/20\d\d/.test(absolute) && /teletalk/i.test(absolute)) score = 40;
    if (score > 0) candidates.push({ absolute, score, year });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.score - a.score || b.year - a.year);
  return candidates[0].absolute;
}

async function advanceWizard(page, postTitle) {
  const bodyText = (await page.locator("body").innerText().catch(() => "")).toLowerCase();

  // Alljobs premium gate: answer "No" so the standard application form opens.
  if (/premium member|alljobs premium/.test(bodyText)) {
    const radios = await activeRadios(page);
    for (const radio of radios) {
      const label = await radioLabel(radio);
      const value = await radio.getAttribute("value").catch(() => "");
      if (/^no\b/i.test(label) || value === "2") {
        await radio.check({ force: true }).catch(() => {});
        return clickWizardNext(page);
      }
    }
  }

  // Circular / post selection. Single-radio pages (one circular) are always
  // safe to select. Multi-radio pages only pick a post when the job title
  // matches confidently, so we never apply to the wrong post.
  const radios = await activeRadios(page);
  if (radios.length > 0) {
    let best = radios[0];
    let bestScore = -1;
    for (const radio of radios) {
      const score = titleScore(await radioLabel(radio), postTitle);
      if (score > bestScore) {
        bestScore = score;
        best = radio;
      }
    }
    if (radios.length === 1 || bestScore >= 0.5) {
      await best.check({ force: true }).catch(() => {});
    }
    return clickWizardNext(page);
  }

  // Link navigation: application form first, then circular/apply links.
  const href = await findWizardLink(page);
  if (href) {
    await page.goto(href, { timeout: 30000, waitUntil: "domcontentloaded" }).catch(() => {});
    await page.waitForTimeout(1500);
    return true;
  }

  return false;
}

export async function runAutofillPipeline({ page, context, profile, postTitle, startUrl }) {
  console.log(`[AutofillEngine] 🚀 Starting autofill pipeline for ${postTitle || "Job"}...`);

  if (startUrl) {
    await page.goto(startUrl, { timeout: 25000, waitUntil: "domcontentloaded" }).catch(() => {});
    await page.waitForTimeout(1500);
  }

  // Teletalk organization landing pages do not host the form directly. Walk
  // the wizard: ongoing circular → application form → circular → post →
  // premium gate → application form.
  const formPage = page;
  let lastSignature = "";
  for (let step = 0; step < 8; step++) {
    if (await pageHasApplicationForm(formPage)) break;

    const signature = await pageSignature(formPage);
    if (signature === lastSignature) break;
    lastSignature = signature;

    const advanced = await advanceWizard(formPage, postTitle);
    if (!advanced) break;
  }

  if (!(await pageHasApplicationForm(formPage))) {
    console.log("[AutofillEngine] ⚠️ Could not reach the application form automatically.");
  }

  const fieldsCount = await fillMainForm(formPage, profile);
  console.log(`[AutofillEngine] ✅ Filled ${fieldsCount} fields!`);

  await fillOtherQualifications(formPage);
  await fillOrganizationChoices(formPage);
  await tickDeclarationCheckbox(formPage);

  return {
    success: fieldsCount > 0 || (await pageHasApplicationForm(formPage)),
    fieldsCount,
    formPage,
    reachedForm: await pageHasApplicationForm(formPage),
  };
}
