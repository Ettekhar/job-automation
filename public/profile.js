// profile.js — Applicant Profile Manager Controller

let currentProfileData = null;
let exampleProfileData = null;

// DOM Elements
const form = document.getElementById("profileForm");
const alertBanner = document.getElementById("profileAlertBanner");
const alertText = document.getElementById("profileAlertText");
const badgePill = document.getElementById("profileBadgePill");
const badgeText = document.getElementById("profileBadgeText");
const stickyName = document.getElementById("stickyApplicantName");
const stickyNote = document.getElementById("stickyStatusNote");
const jsonPreview = document.getElementById("jsonPreviewDisplay");


// Buttons
const btnTopSave = document.getElementById("btnTopSave");
const btnSaveBottom = document.getElementById("btnSaveBottom");
const btnTopLoadSample = document.getElementById("btnTopLoadSample");
const btnTopClearEmpty = document.getElementById("btnTopClearEmpty");
const btnClearForm = document.getElementById("btnClearForm");
const btnDeleteProfile = document.getElementById("btnDeleteProfile");
const btnCopyAddress = document.getElementById("btnCopyAddress");
const btnCopyJson = document.getElementById("btnCopyJson");
const btnDownloadJson = document.getElementById("btnDownloadJson");
const btnRecoverLegacy = document.getElementById("btnRecoverLegacy");
const btnRecoverLegacyTop = document.getElementById("btnRecoverLegacyTop");
const btnImportProfile = document.getElementById("btnImportProfile");
const importProfileFile = document.getElementById("importProfileFile");
const btnCopyBookmarklet = document.getElementById("btnCopyBookmarklet");
const toggleMasters = document.getElementById("toggleMasters");
const mastersContainer = document.getElementById("mastersFieldsContainer");

// Toast helper
function showToast(message, type = "info") {
  const existing = document.querySelector(".profile-toast");
  if (existing) existing.remove();

  const toast = document.createElement("div");
  toast.className = `profile-toast ${type}`;
  toast.style.cssText = `
    position: fixed;
    top: 24px;
    right: 24px;
    padding: 12px 20px;
    background: ${type === "error" ? "rgba(244, 63, 94, 0.95)" : type === "success" ? "rgba(16, 185, 129, 0.95)" : "rgba(99, 102, 241, 0.95)"};
    color: #ffffff;
    font-weight: 600;
    font-size: 13px;
    border-radius: 8px;
    box-shadow: 0 10px 25px rgba(0,0,0,0.4);
    z-index: 9999;
    backdrop-filter: blur(12px);
    transition: all 0.3s ease;
  `;
  toast.textContent = message;
  document.body.appendChild(toast);

  setTimeout(() => {
    toast.style.opacity = "0";
    toast.style.transform = "translateY(-10px)";
    setTimeout(() => toast.remove(), 350);
  }, 3000);
}

let activeEmail = null;

async function getActiveUser() {
  try {
    const res = await fetch("/api/auth/me", { cache: "no-store" });
    if (res.ok) {
      const data = await res.json();
      if (data && data.user && data.user.email) {
        activeEmail = data.user.email.toLowerCase().trim();
        try { localStorage.setItem("teletalk_active_email", activeEmail); } catch (_) {}
        return data.user;
      }
    }
  } catch (_) {}
  activeEmail = null;
  return null;
}

// One-time bridge for the old browser-only profile. The encrypted account
// profile is authoritative; this is only read when the server says it has no
// profile yet, and it is never written back to browser storage.
function readLegacyProfile() {
  try {
    const keys = [];
    if (activeEmail) keys.push("teletalk_profile_" + activeEmail);
    keys.push("teletalk_profile");
    for (const key of keys) {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      if (parsed && parsed.name_en) return parsed;
    }
  } catch (_) {}
  return null;
}

function clearLegacyProfile() {
  try {
    if (activeEmail) localStorage.removeItem("teletalk_profile_" + activeEmail);
    localStorage.removeItem("teletalk_profile");
  } catch (_) {}
}

// Manual recovery for a profile that was saved by an older version of this
// page. It only reads the old browser copy; Save Profile is still required to
// move it into the encrypted account.
function recoverLegacyProfile() {
  const legacy = readLegacyProfile();
  if (!legacy) {
    showToast("No browser-only profile was found on this site. Try Import backup instead.", "info");
    return;
  }
  currentProfileData = legacy;
  populateForm(legacy);
  setProfileStatus(true, legacy.name_en || "Recovered Profile");
  updateLiveJsonAndBookmarklet();
  showToast(
    "Recovered the browser copy. Review it, then click Save Profile to move it to your encrypted account.",
    "success"
  );
}

async function importProfileFromFile(file) {
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Expected a JSON object.");
    }
    currentProfileData = parsed;
    populateForm(parsed);
    setProfileStatus(true, parsed.name_en || "Imported Profile");
    updateLiveJsonAndBookmarklet();
    showToast(
      "Backup loaded. Review it, then click Save Profile to move it to your encrypted account.",
      "success"
    );
  } catch (err) {
    showToast("Could not import that backup: " + err.message, "error");
  }
}

async function saveProfilePayload(profile) {
  const res = await fetch("/api/profile", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(profile),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

window.handleLogoutClick = async function(e) {
  if (e) e.preventDefault();
  try { localStorage.removeItem("teletalk_active_email"); } catch(_) {}
  try { await fetch("/api/auth/logout", { method: "POST" }); } catch(_) {}
  window.location.href = "/api/auth/logout";
};

// Fetch the encrypted account profile. This is the only authoritative copy,
// so the phone and every signed-in browser show exactly the same data.
async function fetchProfile() {
  try {
    await getActiveUser();
    let exampleData = null;
    let profileData = null;
    let serverReachable = false;

    // Load example template schema for sample reference.
    try {
      const exRes = await fetch("/data/profile.example.json", { cache: "no-store" });
      if (exRes.ok) exampleData = await exRes.json();
    } catch (_) {}
    if (exampleData) exampleProfileData = exampleData;

    try {
      const res = await fetch("/api/profile", { cache: "no-store" });
      serverReachable = res.ok;
      if (res.ok) {
        const data = await res.json();
        if (data && data.exists && data.profile && data.profile.name_en) {
          if (!activeEmail || !data.profile.email || data.profile.email.toLowerCase() === activeEmail) {
            profileData = data.profile;
          }
        }
      }
    } catch (_) {}

    if (profileData) {
      currentProfileData = profileData;
      populateForm(currentProfileData);
      setProfileStatus(true, currentProfileData.name_en || "Configured Profile");
      updateLiveJsonAndBookmarklet();
      return;
    }

    // If the server says there is no profile, recover an older browser-only
    // copy and move it to the encrypted account. Keep the local copy until the
    // server confirms the save so nothing is lost.
    if (serverReachable) {
      const legacy = readLegacyProfile();
      if (legacy) {
        currentProfileData = legacy;
        populateForm(legacy);
        setProfileStatus(true, legacy.name_en || "Configured Profile");
        showToast("Moving the profile saved in this browser into your encrypted account...", "info");
        try {
          await saveProfilePayload(legacy);
          clearLegacyProfile();
          showToast("Profile moved. Your phone will now see the same data.", "success");
        } catch (err) {
          showToast("Could not sync the browser profile yet: " + err.message, "error");
        }
        updateLiveJsonAndBookmarklet();
        return;
      }
    }

    currentProfileData = null;
    clearFormFields();
    if (activeEmail) setVal("email", activeEmail);
    setProfileStatus(false);
    if (!serverReachable) {
      showToast("Could not reach the encrypted profile store. Check your connection and reload.", "error");
    }
    updateLiveJsonAndBookmarklet();
  } catch (err) {
    console.error("Error loading profile:", err);
    setProfileStatus(false, "Error loading profile: " + err.message);
  }
}

// Update Status Badges & Banners
function setProfileStatus(hasProfile, name = "") {
  if (hasProfile) {
    alertBanner.className = "banner-alert success";
    alertText.innerHTML = `Active profile loaded for <strong>${escapeHtml(name)}</strong>. You can edit any details, add qualifications, or save changes anytime.`;
    badgePill.className = "profile-status-badge";
    badgePill.querySelector(".status-dot").className = "status-dot green";
    badgeText.textContent = "Profile Active";
    stickyName.textContent = name || "Applicant Profile";
    stickyNote.textContent = activeEmail ? `Linked to ${activeEmail}` : "Active Profile";
  } else {
    alertBanner.className = "banner-alert warning";
    alertText.innerHTML = `No profile saved yet${activeEmail ? ` for <strong>${escapeHtml(activeEmail)}</strong>` : ""}. Fill in your details below and click <strong>Save Profile</strong> (or click <strong>Load Sample</strong> for reference).`;
    badgePill.className = "profile-status-badge empty";
    badgePill.querySelector(".status-dot").className = "status-dot amber";
    badgeText.textContent = "Empty / New";
    stickyName.textContent = "New Applicant Profile";
    stickyNote.textContent = "Ready for your details";
  }
}

// Populate form from JSON object
function populateForm(p) {
  if (!p) return;

  // Basic Info
  setVal("name_en", p.name_en);
  setVal("name_bn", p.name_bn);
  setVal("father_en", p.father_en);
  setVal("father_bn", p.father_bn);
  setVal("mother_en", p.mother_en);
  setVal("mother_bn", p.mother_bn);
  setVal("dob", p.dob);
  setVal("gender", p.gender || "Male");
  setVal("nationality", p.nationality || "Bangladeshi");
  setVal("religion", p.religion || "Islam");
  setVal("marital_status", p.marital_status || "Single");
  setVal("quota", p.quota || "Not Applicable");
  setVal("departmental_status", p.departmental_status || "Not Applicable");

  // IDs & Contact
  setVal("national_id", p.national_id);
  setVal("birth_registration", p.birth_registration);
  setVal("passport_id", p.passport_id);
  setVal("mobile", p.mobile);
  setVal("email", p.email);

  // Present Address
  if (p.present_address) {
    setVal("pres_care_of", p.present_address.care_of);
    setVal("pres_village", p.present_address.village_road_house);
    setVal("pres_district", p.present_address.district);
    setVal("pres_upazila", p.present_address.upazila);
    setVal("pres_post_office", p.present_address.post_office);
    setVal("pres_post_code", p.present_address.post_code);
  }

  // Permanent Address
  if (p.permanent_address) {
    setVal("perm_care_of", p.permanent_address.care_of);
    setVal("perm_village", p.permanent_address.village_road_house);
    setVal("perm_district", p.permanent_address.district);
    setVal("perm_upazila", p.permanent_address.upazila);
    setVal("perm_post_office", p.permanent_address.post_office);
    setVal("perm_post_code", p.permanent_address.post_code);
  }

  // SSC
  if (p.ssc) {
    setVal("ssc_exam", p.ssc.examination || "SSC");
    setVal("ssc_board", p.ssc.board || "Dhaka");
    setVal("ssc_roll", p.ssc.roll);
    setVal("ssc_group", p.ssc.group || "Science");
    setVal("ssc_result", p.ssc.result || "GPA");
    setVal("ssc_gpa", p.ssc.gpa);
    setVal("ssc_scale", p.ssc.scale || "5");
    setVal("ssc_year", p.ssc.year);
  }

  // HSC
  if (p.hsc) {
    setVal("hsc_exam", p.hsc.examination || "HSC");
    setVal("hsc_board", p.hsc.board || "Dhaka");
    setVal("hsc_roll", p.hsc.roll);
    setVal("hsc_group", p.hsc.group || "Science");
    setVal("hsc_result", p.hsc.result || "GPA");
    setVal("hsc_gpa", p.hsc.gpa);
    setVal("hsc_scale", p.hsc.scale || "5");
    setVal("hsc_year", p.hsc.year);
  }

  // Graduation
  if (p.graduation) {
    setVal("gra_exam", p.graduation.examination || "B.Sc Engineering");
    setVal("gra_institute", p.graduation.institute);
    setVal("gra_subject", p.graduation.subject || "Computer Science & Engineering");
    setVal("gra_result", p.graduation.result || "CGPA");
    setVal("gra_gpa", p.graduation.gpa);
    setVal("gra_scale", p.graduation.scale || "4");
    setVal("gra_duration", p.graduation.duration || "04");
    setVal("gra_year", p.graduation.year);
  }

  // Masters
  if (p.masters && (p.masters.examination || p.masters.institute)) {
    toggleMasters.checked = true;
    mastersContainer.style.display = "block";
    setVal("mas_exam", p.masters.examination);
    setVal("mas_institute", p.masters.institute);
    setVal("mas_subject", p.masters.subject);
    setVal("mas_result", p.masters.result || "CGPA");
    setVal("mas_gpa", p.masters.gpa);
    setVal("mas_duration", p.masters.duration || "01");
    setVal("mas_year", p.masters.year);
  } else {
    toggleMasters.checked = false;
    mastersContainer.style.display = "none";
  }

  // Job Experience (optional)
  const exp = p.experience && !Array.isArray(p.experience) ? p.experience : null;
  if (exp) {
    setVal("exp_org", exp.organization);
    setVal("exp_desig", exp.designation);
    setVal("exp_type", exp.employmentType);
    setVal("exp_start", exp.startDate || exp.employedOn);
    setVal("exp_end", exp.endDate);
    setVal("exp_address", exp.address);
    setVal("exp_desc", exp.description);
    const expCurrent = document.getElementById("exp_current");
    if (expCurrent) expCurrent.checked = Boolean(exp.currentlyWorking);
  }

  updateLiveJsonAndBookmarklet();
}

// Helper to set input value safely
function setVal(id, val) {
  const el = document.getElementById(id);
  if (!el) return;
  el.value = val !== undefined && val !== null ? String(val) : "";
}

// Helper to get input value safely
function getVal(id) {
  const el = document.getElementById(id);
  return el ? el.value.trim() : "";
}

// Clear all form fields
function clearFormFields() {
  const inputs = form.querySelectorAll("input, select");
  inputs.forEach((input) => {
    if (input.type === "checkbox") {
      input.checked = input.id === "chkComputerLiteracy";
    } else if (input.id === "nationality") {
      input.value = "Bangladeshi";
    } else if (input.id === "ssc_scale" || input.id === "hsc_scale") {
      input.value = "5";
    } else if (input.id === "gra_scale") {
      input.value = "4";
    } else {
      input.value = "";
    }
  });

  toggleMasters.checked = false;
  mastersContainer.style.display = "none";
  updateLiveJsonAndBookmarklet();
}

// Serialize Form to standard profile JSON object
function serializeForm() {
  const profile = {
    name_en: getVal("name_en").toUpperCase(),
    name_bn: getVal("name_bn"),
    father_en: getVal("father_en").toUpperCase(),
    father_bn: getVal("father_bn"),
    mother_en: getVal("mother_en").toUpperCase(),
    mother_bn: getVal("mother_bn"),
    dob: getVal("dob"),
    nationality: getVal("nationality") || "Bangladeshi",
    religion: getVal("religion") || "Islam",
    gender: getVal("gender") || "Male",
    marital_status: getVal("marital_status") || "Single",
    national_id: getVal("national_id"),
    birth_registration: getVal("birth_registration"),
    passport_id: getVal("passport_id"),
    mobile: getVal("mobile"),
    email: getVal("email"),
    quota: getVal("quota") || "Not Applicable",
    departmental_status: getVal("departmental_status") || "Not Applicable",
    present_address: {
      care_of: getVal("pres_care_of"),
      village_road_house: getVal("pres_village"),
      district: getVal("pres_district"),
      upazila: getVal("pres_upazila"),
      post_office: getVal("pres_post_office"),
      post_code: getVal("pres_post_code"),
    },
    permanent_address: {
      care_of: getVal("perm_care_of"),
      village_road_house: getVal("perm_village"),
      district: getVal("perm_district"),
      upazila: getVal("perm_upazila"),
      post_office: getVal("perm_post_office"),
      post_code: getVal("perm_post_code"),
    },
    ssc: {
      examination: getVal("ssc_exam") || "SSC",
      board: getVal("ssc_board") || "Dhaka",
      roll: getVal("ssc_roll"),
      result: getVal("ssc_result") || "GPA",
      gpa: getVal("ssc_gpa"),
      group: getVal("ssc_group") || "Science",
      year: getVal("ssc_year"),
      scale: getVal("ssc_scale") || "5",
    },
    hsc: {
      examination: getVal("hsc_exam") || "HSC",
      board: getVal("hsc_board") || "Dhaka",
      roll: getVal("hsc_roll"),
      result: getVal("hsc_result") || "GPA",
      gpa: getVal("hsc_gpa"),
      group: getVal("hsc_group") || "Science",
      year: getVal("hsc_year"),
      scale: getVal("hsc_scale") || "5",
    },
    graduation: {
      examination: getVal("gra_exam") || "B.Sc Engineering",
      institute: getVal("gra_institute"),
      subject: getVal("gra_subject") || "Computer Science & Engineering",
      result: getVal("gra_result") || "CGPA",
      gpa: getVal("gra_gpa"),
      year: getVal("gra_year"),
      duration: getVal("gra_duration") || "04",
      scale: getVal("gra_scale") || "4",
    },
  };

  // Optional Masters
  if (toggleMasters.checked && getVal("mas_exam")) {
    profile.masters = {
      examination: getVal("mas_exam"),
      institute: getVal("mas_institute"),
      subject: getVal("mas_subject"),
      result: getVal("mas_result") || "CGPA",
      gpa: getVal("mas_gpa"),
      duration: getVal("mas_duration") || "01",
      year: getVal("mas_year"),
      scale: "4",
    };
  }

  // Optional Job Experience
  if (getVal("exp_org") || getVal("exp_desig")) {
    const existingExp =
      currentProfileData &&
      currentProfileData.experience &&
      !Array.isArray(currentProfileData.experience)
        ? currentProfileData.experience
        : {};

    profile.experience = {
      ...existingExp,
      organization: getVal("exp_org"),
      designation: getVal("exp_desig"),
      employmentType: getVal("exp_type"),
      startDate: getVal("exp_start"),
      endDate: getVal("exp_end"),
      address: getVal("exp_address"),
      description: getVal("exp_desc"),
      currentlyWorking: Boolean(
        document.getElementById("exp_current")?.checked,
      ),
    };
    // Never submit blank strings as real data.
    for (const key of ["employmentType", "startDate", "endDate"]) {
      if (!profile.experience[key]) delete profile.experience[key];
    }
  } else if (currentProfileData && currentProfileData.experience) {
    // Preserve experience data that isn't editable through these fields
    // (e.g. an array of multiple entries added by hand to profile.json).
    profile.experience = currentProfileData.experience;
  }

  return profile;
}

// Removed: the old bookmarklet embedded the full profile (NID, passport,
// address) in a javascript: URL. Autofill now runs on the paired PC or the
// server-side route, which loads the encrypted profile.

// Update the live JSON preview
function updateLiveJsonAndBookmarklet() {
  const currentObj = serializeForm();
  const jsonStr = JSON.stringify(currentObj, null, 2);
  if (jsonPreview) jsonPreview.textContent = jsonStr;

  const applicant = getVal("name_en");
  stickyName.textContent = applicant || "Applicant Profile";
}

// Save Profile to Server
async function handleSaveProfile() {
  const profile = serializeForm();

  if (!profile.name_en) {
    showToast("Please enter at least Applicant's Name (English)", "error");
    document.getElementById("name_en").focus();
    return;
  }
  if (!profile.mobile) {
    showToast("Please enter Mobile Number", "error");
    document.getElementById("mobile").focus();
    return;
  }

  btnTopSave.disabled = true;
  btnSaveBottom.disabled = true;
  btnTopSave.textContent = "Saving...";
  btnSaveBottom.textContent = "Saving...";

  try {
    await saveProfilePayload(profile);
    currentProfileData = profile;
    setProfileStatus(true, profile.name_en);
    clearLegacyProfile();
    showToast("Profile saved to your encrypted account. Your phone will see the same data.", "success");
  } catch (err) {
    showToast("Could not save profile: " + err.message, "error");
  } finally {
    btnTopSave.disabled = false;
    btnSaveBottom.disabled = false;
    btnTopSave.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path><polyline points="17 21 17 13 7 13 7 21"></polyline><polyline points="7 3 7 8 15 8"></polyline></svg> <span>Save Profile</span>';
    btnSaveBottom.textContent = "Save Profile";
  }
}

// Delete Profile
async function handleDeleteProfile() {
  const confirmDelete = window.confirm(
    "Delete your encrypted applicant profile? This removes it from every device signed in to this account."
  );
  if (!confirmDelete) return;

  try {
    const res = await fetch("/api/profile", { method: "DELETE" });
    const data = await res.json();
    if (data.success) {
      clearLegacyProfile();
      currentProfileData = null;
      clearFormFields();
      setProfileStatus(false);
      updateLiveJsonAndBookmarklet();
      showToast("Profile deleted from your encrypted account.", "info");
    } else {
      showToast("Failed to delete: " + (data.error || "Unknown error"), "error");
    }
  } catch (err) {
    showToast("Network error: " + err.message, "error");
  }
}

// Copy Address Helper
function copyPresentToPermanent() {
  setVal("perm_care_of", getVal("pres_care_of"));
  setVal("perm_village", getVal("pres_village"));
  setVal("perm_district", getVal("pres_district"));
  setVal("perm_upazila", getVal("pres_upazila"));
  setVal("perm_post_office", getVal("pres_post_office"));
  setVal("perm_post_code", getVal("pres_post_code"));
  updateLiveJsonAndBookmarklet();
  showToast("📋 Present address copied to Permanent address!", "info");
}

// Copy JSON helper
function copyJsonToClipboard() {
  if (!window.confirm("This copies your unencrypted profile to the clipboard. Keep it private. Continue?")) return;
  const profile = serializeForm();
  const jsonStr = JSON.stringify(profile, null, 2);
  navigator.clipboard.writeText(jsonStr).then(() => {
    showToast("Profile JSON copied. Clear the clipboard when you are done.", "success");
  }).catch(() => {
    showToast("Failed to copy JSON", "error");
  });
}

// Download an unencrypted backup
function downloadProfileJson() {
  if (!window.confirm("This downloads an unencrypted JSON backup. Keep the file private. Continue?")) return;
  const profile = serializeForm();
  const jsonStr = JSON.stringify(profile, null, 2);
  const blob = new Blob([jsonStr], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "profile-backup.json";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  showToast("Downloading unencrypted profile backup...", "info");
}

// The old bookmarklet copied the complete profile to the clipboard. Removed
// for security; autofill now runs on the paired PC or server-side route.
function copyBookmarkletScript() {
  showToast("Bookmarklet autofill was removed for security. Use the paired PC instead.", "info");
}

// Load Sample Data
function loadSampleProfile() {
  if (exampleProfileData) {
    populateForm(exampleProfileData);
    showToast("📋 Loaded sample profile! Review the fields and click 'Save Profile' to save it.", "info");
  } else {
    // Fallback sample
    fetch("/api/profile/load-example", { method: "POST" })
      .then(res => res.json())
      .then(data => {
        if (data.profile) {
          populateForm(data.profile);
          showToast("📋 Loaded sample profile! Click 'Save Profile' to persist.", "info");
        }
      })
      .catch(err => showToast("Error loading sample: " + err.message, "error"));
  }
}

// Escape HTML utility
function escapeHtml(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

// Event Listeners
document.addEventListener("DOMContentLoaded", () => {
  fetchProfile();

  // Real-time input listeners
  form.addEventListener("input", updateLiveJsonAndBookmarklet);
  form.addEventListener("change", updateLiveJsonAndBookmarklet);

  // Save buttons
  btnTopSave.addEventListener("click", handleSaveProfile);
  btnSaveBottom.addEventListener("click", handleSaveProfile);

  // Clear / Sample buttons
  btnTopClearEmpty.addEventListener("click", () => {
    clearFormFields();
    setProfileStatus(false);
    showToast("🧹 Form cleared. Ready for fresh applicant details.", "info");
  });
  btnClearForm.addEventListener("click", () => {
    clearFormFields();
    setProfileStatus(false);
    showToast("🧹 Form cleared.", "info");
  });
  btnTopLoadSample.addEventListener("click", loadSampleProfile);

  // Delete
  btnDeleteProfile.addEventListener("click", handleDeleteProfile);

  // Address copy
  btnCopyAddress.addEventListener("click", copyPresentToPermanent);

  // JSON & Bookmarklet tools
  btnCopyJson.addEventListener("click", copyJsonToClipboard);
  btnDownloadJson.addEventListener("click", downloadProfileJson);
  if (btnCopyBookmarklet) btnCopyBookmarklet.addEventListener("click", copyBookmarkletScript);

  // Recovery / import tools for a profile saved by an older browser page.
  if (btnRecoverLegacy) btnRecoverLegacy.addEventListener("click", recoverLegacyProfile);
  if (btnRecoverLegacyTop) btnRecoverLegacyTop.addEventListener("click", recoverLegacyProfile);
  if (btnImportProfile && importProfileFile) {
    btnImportProfile.addEventListener("click", () => importProfileFile.click());
    importProfileFile.addEventListener("change", () => {
      const file = importProfileFile.files && importProfileFile.files[0];
      importProfileFromFile(file).finally(() => {
        importProfileFile.value = "";
      });
    });
  }

  // Masters Toggle
  toggleMasters.addEventListener("change", (e) => {
    mastersContainer.style.display = e.target.checked ? "block" : "none";
    updateLiveJsonAndBookmarklet();
  });
});
