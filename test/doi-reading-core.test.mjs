// The DOI an item's field holds, in every shape people paste it (core 1.7.4):
//
//   node zotero-plugin/test/doi-reading-core.test.mjs
//
// A percent-encoded DOI, a link's "?..." or "#..." and a bracket after it are read
// away, and a DOI registered with the very characters the reading leaves out is
// asked for as it was written before it is said to resolve to nothing.

import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../lib/check-core.js", import.meta.url), "utf8");
const T = "Sleep quality and tidal memory in older adults";
let failures = 0;
function check(name, ok) { if (!ok) { failures++; } console.log((ok ? "ok   " : "FAIL ") + name); }

// one registered DOI, known to Crossref, to doi.org and to nothing else
function load(held, silent) {
  const asked = [];
  const fetch = (u) => {
    const url = String(u); asked.push(url);
    const say = (status, body) => Promise.resolve({ status, ok: status === 200, json: () => Promise.resolve(body) });
    if (url.includes("api.crossref.org/works/")) {
      const doi = decodeURIComponent(url.split("/works/")[1].split(/[?#]/)[0]).toLowerCase();
      return doi === held ? say(200, { message: { DOI: held, title: [T], type: "journal-article" } }) : say(404, {});
    }
    if (url.includes("api.crossref.org")) { return say(200, { message: { items: [] } }); }
    if (url.includes("doi.org/ra/")) {
      const doi = decodeURIComponent(url.split("/ra/")[1]);
      if (silent && doi.includes("#")) { return say(503, {}); }
      return say(200, [doi.toLowerCase() === held ? { DOI: doi, RA: "Crossref" } : { DOI: doi, status: "DOI does not exist" }]);
    }
    if (url.includes("/dois?")) { return say(200, { data: [] }); }
    if (url.includes("openalex.org/works?")) { return say(200, { results: [], meta: { count: 0 } }); }
    return say(404, {});
  };
  const timer = (f) => { queueMicrotask(f); return 0; };
  let ahead = 0;
  class Clock extends Date { constructor(...a) { super(...(a.length ? a : [Date.now() + ahead])); } static now() { ahead += 500; return Date.now() + ahead; } }
  const Core = new Function("fetch", "setTimeout", "Date", src + "\nreturn CiteStampCheckCore;")(fetch, timer, Clock);
  return { Core, asked };
}
const item = (Core, field) => {
  const ref = { key: null, doi: Core.bareDoi(field).toLowerCase(), title: T, raw: T };
  const written = Core.doiAsWritten(field);
  if (written) { ref.doiWritten = written; }
  return ref;
};

const { Core } = load("x");
const S = "10.1016/s0140-6736(20)30183-5";
const U = "10.1007/978-3-030-58452-8_24";
const W = "10.1002/(SICI)1097-0258(19980815/30)17:15/16<1661::AID-SIM968>3.0.CO;2-#";
for (const [field, doi] of [
  [S, S], ["https://doi.org/" + S, S], ["https://doi.org/10.1016/S0140-6736%2820%2930183-5?utm_source=x", S], ["10.1016/S0140-6736%2820%2930183-5", S],
  [S + "#sec1", S], [S + ".", S], ["https://doi.org/" + S + "/", S], ["https://link.example.org/article/" + S + "#Sec2", S], [W, W], ["https://doi.org/" + W, W], ["see doi: " + W + ". PMID: 9749442", W], ["10.1007/978-3-030-58452-8\\_24", U], [W.replace("<", "&lt;").replace(">", "&gt;"), W],
]) { check("read: " + field, Core.bareDoi(field).toLowerCase() === doi.toLowerCase()); }
check("nothing is kept beside a DOI read whole", Core.doiAsWritten(S) === null && Core.doiAsWritten("https://doi.org/" + S) === null);

for (const doi of ["10.1234/part#2", "10.1234/a%3cb"]) {
  const a = load(doi); const v = await a.Core.checkOne(item(a.Core, doi));
  check("registered as written, " + doi + ": ok", v.status === "ok");
}
const none = load("10.1234/other"); const v1 = await none.Core.checkOne(item(none.Core, "10.1234/none#2"));
check("registered under neither form: does not resolve", v1.status === "does-not-resolve");
const down = load("10.1234/other", true); const v2 = await down.Core.checkOne(item(down.Core, "10.1234/none#2"));
check("no answer for the written form: couldn't check", v2.status === "unchecked" && v2.notes.join(" ").includes("doi.org did not answer for the DOI as it is written"));

if (failures) { console.log(failures + " FAILED"); process.exit(1); }
console.log("all checks passed");
