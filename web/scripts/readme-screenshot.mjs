// The picture of the site at the top of the repository's README: the first screen of the
// Explorar on the published site, on a computer, in the light and the dark theme (the README
// picks one per theme with <picture>). Run after a deploy that changes the page:
//   node scripts/readme-screenshot.mjs [https://atlasdalavoura.com.br]
// It waits for the map's first full frame (data-ready) and writes
// ../docs/img/site_explorar_light.png and ../docs/img/site_explorar_dark.png.
import { chromium } from "@playwright/test";

const site = new URL(process.argv[2] ?? "https://atlasdalavoura.com.br");
const out = new URL("../../docs/img/", import.meta.url);
const browser = await chromium.launch();
for (const theme of ["light", "dark"]) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: theme });
  await page.goto(new URL("/explorar/", site).href, { waitUntil: "networkidle" });
  await page.locator("[data-ready='true']").waitFor({ timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(500);
  const file = new URL(`site_explorar_${theme}.png`, out);
  await page.screenshot({ path: file.pathname });
  console.log(`wrote ${file.pathname}`);
  await page.close();
}
await browser.close();
