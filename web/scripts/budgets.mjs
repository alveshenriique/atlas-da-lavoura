// The transfer budgets of the site's pages, in one place (docs/DECISOES.md, "Limites locais
// calibrados pelo ar").
//
// The budget is what a page may transfer on the published site, as a browser without cache
// receives it from Cloudflare: the verification of the published site
// (scripts/verify-site.mjs) compares the real transfer with it, and that is the error that
// counts. The local Lighthouse run (lighthouserc.desktop.json) measures the same build served
// by its own static server, which compresses differently and sends lighter headers, so a
// page transfers a little more or a little less there. Each page's ratio between the two
// (live ÷ local), measured on the same build, turns its budget into the local limit that
// corresponds to it: a pull request that would be within the budget on the published site
// passes locally, and one that would not, fails.
//
// Measured on 2026-11-29: the main branch at baf14a9, live (verify-site.mjs, gzip from
// Cloudflare) and local (lhci collect, desktop preset, median of 3 runs).
//   page                  local     live    live ÷ local
//   /                   133,073  134,644    1.0118
//   /explorar/          715,744  681,279    0.9518
//   /municipios/         98,650   99,103    1.0046
//   /metodo/            114,887  115,532    1.0056
//   /municipio/3155504/ 139,429  141,016    1.0114
// The Explorar is mostly JSON and TopoJSON, which Cloudflare's gzip packs about 5% tighter;
// the other pages are mostly HTML and fonts (fonts are sent as they are), and there the live
// response is a little heavier, by about 90 to 160 bytes per response. Measure again when the
// mix of a page changes (for example, the per-year matrix of the Explorar).
export const BUDGETS = [
  { path: "/", pattern: "^https?://[^/]+/$", budget: 358_400, liveOverLocal: 1.0118 },
  { path: "/explorar/", pattern: ".*/explorar/$", budget: 716_800, liveOverLocal: 0.9518 },
  { path: "/municipios/", pattern: ".*/municipios/$", budget: 327_680, liveOverLocal: 1.0046 },
  { path: "/metodo/", pattern: ".*/metodo/$", budget: 122_880, liveOverLocal: 1.0056 },
  { path: "/municipio/3155504/", pattern: ".*/municipio/\\d+/$", budget: 327_680, liveOverLocal: 1.0114 },
];

function entryFor(path) {
  const url = `http://localhost${path}`;
  return BUDGETS.find((entry) => new RegExp(entry.pattern).test(url));
}

/** The budget of a page on the published site, in bytes (the reference). */
export function budgetFor(path) {
  return entryFor(path)?.budget;
}

/** The local Lighthouse limit that corresponds to the page's budget on the published site. */
export function localLimitFor(path) {
  const entry = entryFor(path);
  return entry ? Math.floor(entry.budget / entry.liveOverLocal) : undefined;
}
