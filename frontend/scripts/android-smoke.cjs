// Installs the app on the connected emulator or phone and checks it the way a first user would.
// Usage: node scripts/android-smoke.cjs <app-debug.apk> <screenshot folder>
const { _android } = require("playwright-core");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");

const PKG = "io.github.devarsh44.ri360";
const MIN_WEBVIEW = 111; // android.minWebViewVersion in capacitor.config.ts
const [apk, shots] = process.argv.slice(2);
fs.mkdirSync(shots, { recursive: true });
const adb = (...a) => execFileSync("adb", a, { encoding: "utf8", maxBuffer: 1 << 28 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shoot = (name) => fs.writeFileSync(`${shots}/${name}.png`, execFileSync("adb", ["exec-out", "screencap", "-p"], { maxBuffer: 1 << 26 }));

// The whole device log, kept with the screenshots: shows whether Android restarted, killed or crashed the app.
const saveLog = () => { try { fs.writeFileSync(`${shots}/logcat.txt`, adb("logcat", "-d", "-b", "main,system,crash,events")); } catch { /* emulator gone */ } };

const failed = [];
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failed.push(name);
};
const running = () => { try { return adb("shell", "pidof", PKG).trim(); } catch { return ""; } };
const coldStart = () => {
  adb("shell", "am", "force-stop", PKG);
  return Number(/TotalTime: (\d+)/.exec(adb("shell", "am", "start", "-W", "-n", `${PKG}/.MainActivity`))?.[1]);
};

(async () => {
  // A freshly started emulator is still setting itself up: it restarts open apps, and its own home screen can
  // freeze and put a "not responding" window on top that swallows the back button. Hide those windows and wait
  // for it to settle. A freeze or crash of this app is still caught, from the log, at the end.
  adb("shell", "settings", "put", "global", "hide_error_dialogs", "1");
  const changes = () => adb("logcat", "-d", "-b", "events").split("\n").filter((l) => l.includes("configuration_changed")).length;
  for (let i = 0, quiet = 0, last = -1; i < 18 && quiet < 3; i++) {
    const now = changes();
    quiet = now === last ? quiet + 1 : 0;
    last = now;
    await sleep(5000);
  }
  adb("install", "-r", apk);
  adb("logcat", "-c");
  let device;
  // A new connection each time: a restarted app has a new WebView.
  const open = async () => {
    if (device) await device.close();
    [device] = await _android.devices();
    device.setDefaultTimeout(60000);
    return (await device.webView({ pkg: PKG })).page();
  };

  const first = coldStart();
  let page = await open();
  const errors = [];
  const listen = (p) => p.on("pageerror", (e) => errors.push(String(e)));
  listen(page);
  const webview = await page.evaluate(() => Number((navigator.userAgent.match(/Chrome\/(\d+)/) || [])[1]));
  console.log("INFO  WebView version", webview);
  if (webview < MIN_WEBVIEW) {
    await sleep(3000);
    shoot("01-update-webview");
    check("old WebView: asks for an update instead of a blank screen", (await page.evaluate(() => document.body.innerText)).includes("One quick update needed"));
    await device.close();
    process.exit(failed.length ? 1 : 0);
  }
  await page.waitForSelector(".intro", { timeout: 30000 });
  check("first launch shows the welcome intro", true, `activity in ${first} ms`);
  await page.waitForSelector(".intro-start", { timeout: 15000 });
  await sleep(1500);
  shoot("01-welcome");
  await page.evaluate(() => document.querySelector(".intro-start").click());
  await page.waitForSelector(".tabbar");

  for (const tab of ["", "races", "stories", "lab", "seasons", "replay", "race/160", "method"]) {
    await page.evaluate((h) => { location.hash = `#/${h}`; }, tab);
    await sleep(2500);
    const s = await page.evaluate(() => ({
      over: document.documentElement.scrollWidth - screen.width, // innerWidth grows with the page, so it hides overflow
      fits: Math.abs(innerWidth - screen.width) <= 1 && visualViewport.scale === 1,
      size: `window ${innerWidth}, screen ${screen.width}, page ${document.documentElement.scrollWidth}, zoom ${visualViewport.scale}`,
      title: document.querySelector("main h1")?.innerText ?? "",
      broken: /could not be loaded|Off track/i.test(document.querySelector("main").innerText),
    }));
    check(`page "${tab || "overview"}" opens`, !!s.title && !s.broken && s.over <= 0 && s.fits, s.title.replace(/\s+/g, " ").slice(0, 50) + (s.over > 0 || !s.fits ? `: ${s.size}` : ""));
    shoot(`02-${tab.replace("/", "-") || "overview"}`);
  }

  await page.evaluate(() => { location.hash = "#/races"; });
  await sleep(1000);
  await page.evaluate(() => { location.hash = "#/race/36"; });
  await sleep(1000);
  adb("shell", "input", "keyevent", "4");
  await sleep(1500);
  check("back button returns to the previous page", (await page.evaluate(() => location.hash)) === "#/races", await page.evaluate(() => location.hash));

  adb("shell", "settings", "put", "system", "accelerometer_rotation", "0");
  adb("shell", "settings", "put", "system", "user_rotation", "1");
  await sleep(3000);
  shoot("03-landscape");
  check("survives rotation", (await page.evaluate(() => location.hash + (document.documentElement.scrollWidth <= screen.width))).endsWith("true"));
  adb("shell", "settings", "put", "system", "user_rotation", "0");
  await sleep(1500);

  adb("shell", "input", "keyevent", "3");
  await sleep(1500);
  adb("shell", "am", "start", "-n", `${PKG}/.MainActivity`);
  await sleep(1500);
  check("comes back from the background on the same page", (await page.evaluate(() => location.hash)) === "#/races");

  const mem = /TOTAL(?: PSS)?:?\s+(\d+)/.exec(adb("shell", "dumpsys", "meminfo", PKG));
  console.log("INFO  memory", mem ? `${Math.round(mem[1] / 1024)} MB` : "unknown");
  await page.evaluate(() => { location.hash = "#/"; });
  await sleep(1000);

  adb("shell", "svc", "wifi", "disable");
  adb("shell", "svc", "data", "disable");
  await sleep(4000);
  // Five launches, because a crash while starting may not happen every time.
  const colds = [];
  for (let i = 0; i < 5; i++) {
    colds.push(coldStart());
    page = await open();
    listen(page);
    await page.waitForSelector("main h1", { timeout: 15000 });
    await sleep(2000);
    if (!running()) throw new Error(`the app closed itself after offline launch ${i + 1}`);
  }
  await page.evaluate(() => { location.hash = "#/race/160"; });
  await sleep(2500);
  check("works with no network", /Grand Prix/i.test(await page.evaluate(() => document.querySelector("main h1")?.innerText ?? "")), `5 launches, activity in ${colds.join(", ")} ms`);
  shoot("04-offline");
  adb("shell", "svc", "wifi", "enable");
  adb("shell", "svc", "data", "enable");

  saveLog();
  const log = adb("logcat", "-d");
  check("no crashes or freezes", !!running() && !new RegExp(`FATAL EXCEPTION[\\s\\S]{0,300}${PKG}|ANR in ${PKG}`).test(log));
  check("no script errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  const console_ = log.split("\n").filter((l) => /Capacitor.*(E|error)|chromium.*(ERROR|Uncaught)/i.test(l) && / E /.test(l)).slice(0, 10);
  if (console_.length) console.log("INFO  error log lines:\n" + console_.join("\n"));

  await device.close();
  console.log(failed.length ? `\n${failed.length} check(s) failed: ${failed.join(", ")}` : "\nAll checks passed");
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  saveLog();
  try { shoot("99-failure"); } catch { /* emulator gone */ }
  try { console.log(adb("logcat", "-d", "-t", "300").split("\n").filter((l) => /AndroidRuntime|chromium|Capacitor|FATAL/.test(l)).slice(-40).join("\n")); } catch { /* same */ }
  console.error("FAIL ", e);
  process.exit(1);
});
