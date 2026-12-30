// Node-runnable test for the cited title read inside the cited journal in the Zotero core (1.7.3,
// from the served engine's 1.9.5, 2026-11-28). node zotero-plugin/test/fair-title-core.test.mjs
// An item for "The FAIR Guiding Principles for scientific data management and stewardship"
// (Scientific Data 3, article 160018, 2016) whose title search finds nothing and whose issue reads
// come back empty (Crossref answers a search for the volume number alone with no records). The
// title searched inside the journal finds the article at the item's article number; the same title
// at another article number, or in another volume, is not taken; an item with no date asks with no
// date filter; a read that never answers changes nothing; the issue's listing is still read first.
// Mocked network; the article's record as Crossref returned it on 2026-11-27.
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../lib/check-core.js", import.meta.url), "utf8");
const plugin = readFileSync(new URL("../content/citestamp.js", import.meta.url), "utf8");
const res = (status, body) => Promise.resolve({ status, ok: status >= 200 && status < 300, json: () => Promise.resolve(body || {}) });
const items = (xs) => res(200, { message: { items: xs } });
const TITLE = "The FAIR Guiding Principles for scientific data management and stewardship";
const ARTICLE = { issue: "1", "short-container-title": ["Sci Data"], DOI: "10.1038/sdata.2016.18", type: "journal-article", title: [TITLE], volume: "3", "container-title": ["Scientific Data"], issued: { "date-parts": [[2016, 3, 15]] }, ISSN: ["2052-4463"], "article-number": "160018" };
const NEIGHBOUR = { ...ARTICLE, DOI: "10.1038/sdata.2016.17", title: ["A neighbouring data descriptor"], "article-number": "160017" };
let M = {};
const urls = [];
function fetch(url) {
  urls.push(url);
  const u = decodeURIComponent(url);
  if (u.includes("api.crossref.org/journals")) return items([{ title: "Scientific Data", ISSN: ["2052-4463"] }]);
  if (u.includes("api.crossref.org/works?")) {
    if (u.includes(",article-number")) { return M.inJournal === null ? res(503, {}) : items(M.inJournal || [ARTICLE]); }
    if (u.includes("select=DOI,title,subtitle,container-title")) {
      if (u.includes("query.container-title=")) return items(M.issueSearch || []);
      if (u.includes("query.bibliographic=")) return items([]);
      return items(M.listing || []);
    }
    return items([]);
  }
  if (u.includes("api.crossref.org/works/")) return res(404, {});
  if (u.includes("api.datacite.org")) return res(404, {});
  if (u.includes("doi.org/ra/")) return res(200, [{ DOI: decodeURIComponent(u.split("/ra/")[1]), status: "DOI does not exist" }]);
  if (u.includes("api.openalex.org")) return u.includes("/works/") ? res(404, {}) : res(200, { results: [] });
  if (u.includes("citestamp.com/api/v1/graph")) return res(404, {});
  return res(0, {});
}
const Core = new Function("fetch", src + "; return CiteStampCheckCore;")(fetch);
let failed = 0;
function check(name, cond) { console.log((cond ? "  ok  - " : "  FAIL- ") + name); if (!cond) { failed++; } }
const Zotero = { debug: () => {} };
const plug = new Function("Zotero", "CiteStampCheckCore", plugin + "; return CiteStamp;")(Zotero, Core);
const itemOf = (f) => ({ isRegularItem: () => true, getField: (n) => { if (!(n in f)) { throw new Error("no field " + n); } return f[n]; } });
const FIELDS = { title: TITLE, publicationTitle: "Scientific Data", volume: "3", issue: "", pages: "160018", date: "2016-03-15", DOI: "", extra: "" };
const inJournalUrls = () => urls.map((u) => decodeURIComponent(u)).filter((u) => u.includes(",article-number"));
async function one(m, fields) {
  M = m;
  urls.length = 0;
  return Core.checkOne(plug.refFromItem(itemOf(fields || FIELDS)), {});
}
async function run() {
  const SICI = "10.1002/(SICI)1097-4679(199601)52:1<1::AID-JCLP1>3.0.CO;2-T";
  for (const [field, doi] of [["10.1038/sdata.2016.18", null], ["https://doi.org/10.1038/sdata.2016.18", "10.1038/sdata.2016.18"], ["http://dx.doi.org/10.1038/sdata.2016.18", "10.1038/sdata.2016.18"],
    ["doi: https://doi.org/10.1038/sdata.2016.18", "10.1038/sdata.2016.18"], ["www.doi.org/10.1038/sdata.2016.18", "10.1038/sdata.2016.18"], ["DOI:10.1038/SDATA.2016.18 ", "10.1038/sdata.2016.18"], ["https://doi.org/" + SICI, SICI.toLowerCase()], ["www.doi.org/" + SICI, SICI.toLowerCase()], ["doi: https://doi.org/" + SICI, SICI.toLowerCase()], ["https://doi.org/10.1038/sdata.2016.18?utm=a#details", "10.1038/sdata.2016.18"], ["n/a", ""]]) {
    const read = plug.refFromItem(itemOf({ ...FIELDS, DOI: field })).doi;
    check("DOI field " + field + " is read as " + read, read === (doi === "" ? null : doi || field)); // "" = the field holds no DOI
  }
  let v = await one({});
  check("found on the journal article at the item's article number (" + v.status + ")", v.status === "ok" && v.resolvedVia === "crossref-issue" && v.work && v.work.doi === "10.1038/sdata.2016.18");
  const asked = inJournalUrls();
  check("one read inside the journal's ISSN, the item's year either side", asked.length === 1 && asked[0].includes("filter=issn:2052-4463,from-pub-date:2015-01-01,until-pub-date:2017-12-31") && asked[0].includes("&query.bibliographic=" + TITLE));
  v = await one({ inJournal: [{ ...ARTICLE, "article-number": "160099" }] });
  check("another article number of the volume is not taken (" + v.status + ")", v.status === "no-match" && inJournalUrls().length === 1);
  for (const other of ["0160018", "160018a", "1600180"]) {
    v = await one({ inJournal: [{ ...ARTICLE, "article-number": other }] });
    check("article number " + other + " is not the item's (" + v.status + ")", v.status === "no-match" && inJournalUrls().length === 1);
  }
  v = await one({ inJournal: [{ ...ARTICLE, volume: "4" }] });
  check("another volume is not taken (" + v.status + ")", v.status === "no-match" && inJournalUrls().length === 1);
  v = await one({}, { ...FIELDS, date: "" });
  check("no date: asked with no date filter, still found (" + v.status + ")", v.status === "ok" && inJournalUrls().length === 1 && !inJournalUrls()[0].includes("pub-date"));
  v = await one({ inJournal: null });
  check("a read that never answers changes nothing (" + v.status + ", " + inJournalUrls().length + " asks)", v.status === "no-match" && inJournalUrls().length === 2);
  v = await one({ issueSearch: [NEIGHBOUR], listing: [ARTICLE] });
  check("the listing is read first and holds it: the in-journal read is never asked (" + v.status + ")", v.status === "ok" && inJournalUrls().length === 0 && urls.some((u) => decodeURIComponent(u).includes("from-pub-date:2016-03,until-pub-date:2016-03")));
  v = await one({ issueSearch: [NEIGHBOUR], listing: [] });
  const all = urls.map((u) => decodeURIComponent(u));
  const at = all.findIndex((u) => u.includes("from-pub-date:2016-03,until-pub-date:2016-03"));
  check("when the listing settles nothing, the in-journal read comes after it (" + v.status + ")", v.status === "ok" && at > -1 && all.findIndex((u) => u.includes(",article-number")) > at);
  check("version 1.7.4", Core.version === "1.7.4");
  console.log(failed ? "\n" + failed + " FAILED" : "\nALL OK");
  process.exit(failed ? 1 : 0);
}
run();
