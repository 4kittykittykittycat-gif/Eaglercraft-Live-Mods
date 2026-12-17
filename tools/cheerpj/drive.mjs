// drive.mjs URL OUTDIR MINUTES: open the page in headless Chrome, log every console line with a timestamp,
// screenshot every 2 minutes, stop when Java exits or time runs out.
import { chromium } from "playwright";
import fs from "node:fs";
const [url, out, minutes] = process.argv.slice(2);
const log = fs.createWriteStream(`${out}/console.log`);
const t0 = Date.now();
const ts = () => `[${((Date.now() - t0) / 1000).toFixed(1)}s]`;
const browser = await chromium.launch({ args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader", "--ignore-gpu-blocklist"] });
const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
page.on("console", (m) => log.write(`${ts()} ${m.text()}\n`));
page.on("response", (r) => { if (r.status() >= 400) log.write(`${ts()} HTTP ${r.status()} ${r.url()}\n`); });
page.on("pageerror", (e) => log.write(`${ts()} PAGEERROR ${e.message}\n`));
await page.goto(url);
const end = t0 + Number(minutes) * 60000;
let n = 0;
while (Date.now() < end) {
  await page.waitForTimeout(15000);
  if (Date.now() - t0 > (n + 1) * 120000) { n++; await page.screenshot({ path: `${out}/screen.png` }).catch(() => {}); }
  if (await page.evaluate(() => window.__cjDone === true).catch(() => false)) break;
}
await page.screenshot({ path: `${out}/screen.png` }).catch(() => {});
log.end(); await browser.close();
console.log("done after", ts());
