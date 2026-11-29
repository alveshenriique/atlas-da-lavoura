// The picture of the site at the top of the repository's README: the Explorar on the published
// site, on a computer, in the light and the dark theme (the README picks one per theme with
// <picture>). The picture is a static showcase, so it shows the whole map: the window is taller
// than a laptop screen and the picture is cut just below the end of the map, keeping the title,
// the controls, the map and the panel (the legend, right under the map, stays out). Run after a
// deploy that changes the page:
//   node scripts/readme-screenshot.mjs [https://atlasdalavoura.com.br]
// It waits for the map's first full frame (data-ready) and writes
// ../docs/img/site_explorar_light.png and ../docs/img/site_explorar_dark.png.
import { chromium } from "@playwright/test";

const WIDTH = 1440;

const site = new URL(process.argv[2] ?? "https://atlasdalavoura.com.br");
const out = new URL("../../docs/img/", import.meta.url);
const browser = await chromium.launch();
for (const theme of ["light", "dark"]) {
  const page = await browser.newPage({ viewport: { width: WIDTH, height: 1200 }, colorScheme: theme });
  await page.goto(new URL("/explorar/", site).href, { waitUntil: "networkidle" });
  const map = page.locator(".explore__map[data-ready='true']");
  await map.waitFor({ timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(500);
  // The cut goes halfway between the end of the map and the top of the legend under it.
  const height = await page.evaluate(() => {
    const map = document.querySelector(".explore__map").getBoundingClientRect();
    const legend = document.querySelector(".explore__legend")?.getBoundingClientRect();
    return Math.round(legend ? (map.bottom + legend.top) / 2 : map.bottom + 8);
  });
  if (height > page.viewportSize().height) throw new Error(`the map ends below the window (${height}px)`);
  const file = new URL(`site_explorar_${theme}.png`, out);
  await page.screenshot({ path: file.pathname, clip: { x: 0, y: 0, width: WIDTH, height } });
  console.log(`wrote ${file.pathname} (${WIDTH}x${height})`);
  await page.close();
}
await browser.close();
