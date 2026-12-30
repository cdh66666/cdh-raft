// 自建服：Artifact 发布截图服务（替代官方 Cloudflare check-worker）。
// 循环向服务端租一个待检查的版本 → 无头 Chromium 打开 → 桌面/手机各截一张 → 回传。
// 接口见 raft-source packages/shared/src/artifactCheckContract.ts。
import { chromium } from "playwright-core";

const API = process.env.RAFT_API || "http://server:3001";
const TOKEN = process.env.CHECK_TOKEN || "";
const IDLE_MS = 3000;
const LOAD_TIMEOUT_MS = 15000;
const PHONE_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const auth = { Authorization: `Bearer ${TOKEN}` };
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let browser = null;
async function getBrowser() {
  if (browser && browser.isConnected()) return browser;
  browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  return browser;
}

async function lease() {
  const r = await fetch(`${API}/internal/artifacts-check/lease`, { method: "POST", headers: auth });
  if (r.status === 204) return null;
  if (r.status !== 200) { log("lease status", r.status, (await r.text()).slice(0, 200)); await sleep(15000); return null; }
  return r.json();
}

async function runCheck(l) {
  const t0 = Date.now();
  const consoleErrors = [];
  const blockedResources = [];
  const shots = {};
  let load = { outcome: "ok" };
  const timing = { browserMs: 0, prepareMs: 0, loadMs: 0, settleMs: 0, shotsMs: 0 };
  const b = await getBrowser();
  timing.browserMs = Date.now() - t0;
  const [first, ...others] = l.viewports;
  const ctx = await b.newContext({
    viewport: { width: first.width, height: first.height },
    deviceScaleFactor: first.deviceScaleFactor,
    isMobile: first.mobile,
    userAgent: first.mobile ? PHONE_UA : undefined,
  });
  const page = await ctx.newPage();
  page.on("console", (m) => {
    if (m.type() === "error" && consoleErrors.length < 10) {
      const loc = m.location();
      consoleErrors.push({ message: m.text().slice(0, 300), source: loc.url ? loc.url.slice(0, 300) : null, line: loc.lineNumber ?? null });
    }
  });
  page.on("pageerror", (e) => { if (consoleErrors.length < 10) consoleErrors.push({ message: String(e.message).slice(0, 300), source: null, line: null }); });
  page.on("requestfailed", (req) => { if (blockedResources.length < 20 && /blocked/i.test(req.failure()?.errorText || "")) blockedResources.push(req.url().slice(0, 300)); });
  try {
    const t1 = Date.now();
    await page.goto(l.url, { waitUntil: "load", timeout: LOAD_TIMEOUT_MS });
    timing.loadMs = Date.now() - t1;
    const t2 = Date.now();
    await page.waitForLoadState("networkidle", { timeout: 6000 }).catch(() => {});
    await sleep(800);
    timing.settleMs = Date.now() - t2;
  } catch (e) {
    load = /timeout/i.test(String(e)) ? { outcome: "timeout" } : { outcome: "error", errorClass: "navigation" };
  }
  const t3 = Date.now();
  if (load.outcome === "ok") {
    const cdp = await ctx.newCDPSession(page);
    for (const vp of [first, ...others]) {
      try {
        if (vp !== first) {
          await cdp.send("Emulation.setDeviceMetricsOverride", { width: vp.width, height: vp.height, deviceScaleFactor: vp.deviceScaleFactor, mobile: vp.mobile });
          if (vp.mobile) await cdp.send("Emulation.setUserAgentOverride", { userAgent: PHONE_UA });
          await sleep(700);
        }
        shots[vp.shot] = await page.screenshot({ type: "png", timeout: 10000 });
      } catch (e) { log("shot failed", vp.shot, String(e).slice(0, 120)); }
    }
  }
  timing.shotsMs = Date.now() - t3;
  await ctx.close().catch(() => {});
  const report = { checkId: l.checkId, lease: l.lease, load, consoleErrors, blockedResources, timing };
  const form = new FormData();
  form.append("report", JSON.stringify(report));
  for (const [k, v] of Object.entries(shots)) form.append(k, new Blob([v], { type: "image/png" }), `${k}.png`);
  const r = await fetch(`${API}/internal/artifacts-check/${encodeURIComponent(l.checkId)}/result`, { method: "POST", headers: auth, body: form });
  log("check", l.artifactId, load.outcome, Object.keys(shots).join(","), "->", r.status, `${Date.now() - t0}ms`);
}

log("check runner up, api", API);
for (;;) {
  try {
    const l = await lease();
    if (!l) { await sleep(IDLE_MS); continue; }
    await runCheck(l);
  } catch (e) {
    log("loop error", String(e).slice(0, 300));
    try { await browser?.close(); } catch {}
    browser = null;
    await sleep(5000);
  }
}
