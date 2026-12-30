// What the plugin reads from an item, and what it says about it (1.0.15):
//
//   node zotero-plugin/test/item-messages.test.mjs
//
// A DOI kept in Extra is read. When Crossref did not answer, an item that resolves is
// not left looking clear of notices: the item pane and the many-items message say so.
// An expression of concern is in the many-items message too.

import { readFileSync } from "node:fs";

const read = (f) => readFileSync(new URL("../" + f, import.meta.url), "utf8");
const T = "Sleep quality and tidal memory in older adults", DOI = "10.1000/tidal.1";
let failures = 0;
function check(name, ok, seen) { if (!ok) { failures++; } console.log((ok ? "ok   " : "FAIL ") + name + (ok || seen === undefined ? "" : " | " + JSON.stringify(seen))); }

function core(crossref) {
  const fetch = (u) => {
    const url = decodeURIComponent(String(u)).toLowerCase();
    const say = (status, body) => Promise.resolve({ status, ok: status === 200, headers: { get: () => null }, json: () => Promise.resolve(body) });
    if (url.includes("api.crossref.org")) {
      if (crossref === "silent") { return say(503, {}); }
      return url.includes("/works/" + DOI) ? say(200, { message: { DOI, title: [T], type: "journal-article", ...crossref } }) : say(200, { message: { items: [] } });
    }
    if (url.includes("api.openalex.org")) { return url.includes(DOI) ? say(200, { id: "https://openalex.org/W1", doi: "https://doi.org/" + DOI, title: T, publication_year: 2020 }) : say(200, { results: [] }); }
    if (url.includes("doi.org/ra/")) { return say(200, [{ DOI, RA: "Crossref" }]); }
    return say(404, {});
  };
  // a clock a hundred times as fast, so the pauses between tries pass quickly and in order
  const t0 = Date.now(), Fast = class extends Date { static now() { return t0 + (Date.now() - t0) * 100; } };
  return new Function("fetch", "setTimeout", "Date", read("lib/check-core.js") + "\nreturn CiteStampCheckCore;")(fetch, (f, ms) => setTimeout(f, (ms || 0) / 100), Fast);
}
function plugin(c) {
  const p = new Function("CiteStampCheckCore", "Zotero", "Services", "ChromeUtils", read("content/citestamp.js") + "\nreturn CiteStamp;")(c, { debug() {}, ItemTypes: { getName: () => "book" }, CreatorTypes: { getName: () => "author" } }, {}, {});
  p.alert = (w, message) => { p.said = message; };
  return p;
}
const item = (fields) => ({ isRegularItem: () => true, itemTypeID: 1, getCreators: () => [], getField: (f) => fields[f] || "" });
// the pane, drawn on a document that only keeps the text
const el = () => ({ kids: [], textContent: "", style: {}, setAttribute() {}, addEventListener() {}, get firstChild() { return this.kids[0]; }, removeChild() { this.kids.shift(); }, appendChild(k) { this.kids.push(k); return k; } });
const text = (n) => n.textContent + n.kids.map(text).join(" ");
const doc = { createElementNS: el, createElement: el, createXULElement: el };

async function look(crossref, fields = { DOI, title: T }) {
  const c = core(crossref), p = plugin(c), ref = p.refFromItem(item(fields)), v = await c.checkOne(ref, {}), body = el();
  p.paintVerdict(doc, body, ref, v);
  p.summarize(null, [v], 0);
  return { ref, v, pane: text(body), list: p.said };
}

const UNREAD = /retraction notices were not read/, LISTED = /retraction notices not read \(Crossref did not answer\), so check again later: Sleep/;
let r = await look({});
check("everything answered: resolves, and no line about notices", r.v.resolved && !UNREAD.test(r.pane) && !LISTED.test(r.list), r);
check("everything answered: nothing needs a look", !/Needs a look/.test(r.list), r.list);
r = await look("silent");
check("Crossref silent: the item resolves", r.v.resolved && r.v.retracted !== "marked", r.v);
check("Crossref silent: the pane says its notices were not read", UNREAD.test(r.pane), r.pane);
check("Crossref silent: so does the message", LISTED.test(r.list), r.list);
r = await look({ "updated-by": [{ DOI: "10.1000/notice", type: "retraction", source: "publisher" }] });
check("a retraction is marked, with no line about unread notices", r.v.retracted === "marked" && !UNREAD.test(r.pane) && /marked retracted/.test(r.list), r);
r = await look({ "updated-by": [{ DOI: "10.1000/notice", type: "expression_of_concern", source: "publisher" }] });
{ const c = core("silent"), p = plugin(c), v = await c.checkOne(p.refFromItem(item({ DOI, title: T })), {}); p.summarize(null, Array(40).fill(v), 0);
  check("forty of them are one line, with a count", p.said.split("\n").filter((l) => /not read/.test(l)).length === 1 && /and 37 more/.test(p.said), p.said); }
check("an expression of concern is in the message", /expression of concern is on record: Sleep/.test(r.list), r.list);
check("and in the pane", /[Ee]xpression of concern/.test(r.pane), r.pane);
check("the last line says what is looked up", /never uploaded/.test(r.pane) && /never uploaded/.test(r.list), r.list);

const p = plugin(core({})), doiOf = (f) => (p.refFromItem(item(f)) || {}).doi;
check("a DOI kept in Extra is read", doiOf({ title: T, extra: "PMID: 123\nDOI: 10.1000/Tidal.1\nKeep" }) === DOI, doiOf({ title: T, extra: "DOI: 10.1000/Tidal.1" }));
check("so is its address there", doiOf({ title: T, extra: "doi: https://doi.org/10.1000/tidal.1" }) === DOI);
check("the DOI field comes first", doiOf({ DOI: "10.1000/field", title: T, extra: "DOI: " + DOI }) === "10.1000/field");
check("a field that says there is none counts as empty", doiOf({ DOI: "n/a", title: T, extra: "DOI: " + DOI }) === DOI && !doiOf({ DOI: "N/A", title: T }) && !doiOf({ DOI: "-", title: T }));
check("a mistyped DOI is kept as it is", doiOf({ DOI: "1O.1000/tidal", title: T }) === "1o.1000/tidal");
check("Extra with no DOI line leaves none", !doiOf({ title: T, extra: "see 10.1000/other" }));
check("a PubMed ID in Extra is still read", p.refFromItem(item({ title: T, extra: "PMID: 123456" })).pmid === "123456", p.refFromItem(item({ title: T, extra: "PMID: 123456" })));
for (const more of [" [doi]", " (retracted)", "; 10.1000/other", " PMID: 1", "\u3002"]) { check("text after the DOI is not the DOI's: " + more, doiOf({ DOI: DOI + more, title: T }) === DOI, doiOf({ DOI: DOI + more, title: T })); }
const sici = "10.1002/(sici)1097-4679(199601)52:1<1::aid-jclp1>3.0.co;2-t";
check("an old DOI with < > and ; is kept whole", doiOf({ DOI: sici, title: T }) === sici, doiOf({ DOI: sici, title: T }));

console.log(failures ? failures + " failed" : "all passed");
process.exit(failures ? 1 : 0);
