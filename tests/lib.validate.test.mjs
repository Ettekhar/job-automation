import test from "node:test";
import assert from "node:assert/strict";
import {
  COMMAND_TYPES,
  isAllowedHost,
  isPrivateHostname,
  limitText,
  normalizeJob,
  normalizeNotice,
  validateCommandPayload,
  validateDeviceInput,
  validatePortalUrl,
} from "../src/lib/validate.mjs";

test("portal URL allowlist accepts teletalk and bb subdomains", () => {
  for (const url of [
    "https://teletalk.com.bd/",
    "https://alljobs.teletalk.com.bd/apply",
    "https://erecruitment.bb.org.bd/onlineapp/joblist.php",
  ]) {
    const result = validatePortalUrl(url);
    assert.equal(result.ok, true, url);
  }
});

test("portal URL allowlist rejects unsafe URLs", () => {
  for (const url of [
    "http://localhost:3000/",
    "http://127.0.0.1/",
    "http://192.168.1.1/",
    "http://10.0.0.5/",
    "http://169.254.1.1/",
    "https://evil.com/",
    "https://teletalk.com.bd.evil.com/",
    "javascript:alert(1)",
    "file:///etc/passwd",
    "https://user:pass@teletalk.com.bd/",
    "",
  ]) {
    assert.equal(validatePortalUrl(url).ok, false, url);
  }
});

test("host helpers", () => {
  assert.equal(isAllowedHost("alljobs.teletalk.com.bd"), true);
  assert.equal(isAllowedHost("teletalk.com.bd"), true);
  assert.equal(isAllowedHost("teletalk.com.bd.evil.com"), false);
  assert.equal(isPrivateHostname("localhost"), true);
  assert.equal(isPrivateHostname("172.16.4.4"), true);
  assert.equal(isPrivateHostname("172.32.4.4"), false);
});

test("validateCommandPayload normalizes each command type", () => {
  assert.deepEqual(validateCommandPayload("scan.bb", { notify: 1 }), { notify: true });
  assert.deepEqual(validateCommandPayload("scan.teletalk", {}), {});
  assert.deepEqual(validateCommandPayload("portal.login", {}), { portal: "teletalk" });

  const apply = validateCommandPayload("apply.prepare", {
    jobId: " BB-1 ",
    url: "https://erecruitment.bb.org.bd/x",
    postTitle: " Officer ",
  });
  assert.equal(apply.jobId, "BB-1");
  assert.equal(apply.postTitle, "Officer");
  assert.match(apply.url, /^https:\/\/erecruitment\.bb\.org\.bd\/x$/);

  assert.throws(() => validateCommandPayload("apply.prepare", { jobId: "x" }), /URL is required/);
  assert.throws(
    () => validateCommandPayload("apply.prepare", { jobId: "x", url: "https://evil.com" }),
    /Host not allowed/
  );
  assert.throws(() => validateCommandPayload("apply.submit", { jobId: "x", url: "https://teletalk.com.bd", confirmationCode: "123" }), /6 digits/);
  assert.throws(() => validateCommandPayload("apply.submit", { jobId: "x", url: "https://teletalk.com.bd" }), /required/);
  assert.equal(
    validateCommandPayload("apply.submit", {
      jobId: "x",
      url: "https://teletalk.com.bd",
      confirmationCode: "123456",
    }).confirmationCode,
    "123456"
  );
  assert.throws(() => validateCommandPayload("nope", {}), /Unknown command type/);
  assert.equal(COMMAND_TYPES["apply.submit"].capability, "playwright");
});

test("validateDeviceInput clamps and validates", () => {
  assert.deepEqual(validateDeviceInput({ name: " Home ", platform: "windows", priority: "10.4" }), {
    name: "Home",
    platform: "windows",
    priority: 10,
    agentVersion: null,
  });
  assert.throws(() => validateDeviceInput({ name: "" }), /name is required/);
  assert.throws(() => validateDeviceInput({ name: "x", priority: 0 }), /priority/);
  assert.throws(() => validateDeviceInput({ name: "x", priority: 1001 }), /priority/);
});

test("normalizeJob infers source and preserves raw shape", () => {
  const bb = normalizeJob({ id: "BB-26132", title: "Job", category: "Bank", orgId: "bb" });
  assert.equal(bb.id, "bb:BB-26132");
  assert.equal(bb.source, "bb");
  assert.equal(bb.organization, "Bank");

  const tt = normalizeJob({ id: "GJOB12949", title: "Job", category: "Office" });
  assert.equal(tt.id, "teletalk:GJOB12949");
  assert.equal(tt.source, "teletalk");

  assert.equal(normalizeJob({ title: "no id" }), null);
  assert.equal(normalizeJob({ id: "x" }), null);
});

test("normalizeNotice and limitText", () => {
  const notice = normalizeNotice({
    id: "BSCS-1",
    title: "Notice",
    pdfUrl: "https://erecruitment.bb.org.bd/x.pdf",
    publishDate: "01/01/2026",
  });
  assert.equal(notice.id, "BSCS-1");
  assert.equal(notice.url, "https://erecruitment.bb.org.bd/x.pdf");
  assert.equal(notice.publishedAt, "01/01/2026");
  assert.equal(limitText("abcdef", 3), "abc");
});
