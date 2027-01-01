// Node-runnable test for what the Zotero core took from the served engine's 1.9.7 (core 1.7.5).
// node zotero-plugin/test/engine-197-core.test.mjs
// A work the check names has its Crossref record read for a notice, and a record that did not answer is said; a check
// that could not be made names the source first; a title in another alphabet than the record's is no different work;
// a first creator the record does not list is said. Items go through the plugin's own refFromItem. Mocked network.
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../lib/check-core.js", import.meta.url), "utf8");
const plugin = readFileSync(new URL("../content/citestamp.js", import.meta.url), "utf8");
let N = {};
function fetch(url) {
  const u = decodeURIComponent(url), held = new Map((N.cr || []).map((m) => [m.DOI, m]));
  const res = (status, body) => Promise.resolve({ status, ok: status === 200, json: () => Promise.resolve(JSON.parse(JSON.stringify(body || {}))) });
  if ((N.down || []).some((d) => u.includes(d))) return res(N.status || 503, {});
  if (u.includes("api.openalex.org/works?")) return res(200, { results: (N.oa || N.cr || []).map((m) => ({ id: "https://openalex.org/W1", doi: "https://doi.org/" + m.DOI, title: m.title[0], display_name: m.title[0], publication_year: m.issued["date-parts"][0][0], is_retracted: false })) });
  if (u.includes("api.crossref.org/works/")) { const m = held.get(u.split("/works/")[1].split("?")[0].toLowerCase()); return m ? res(200, { message: m }) : res(404); }
  if (u.includes("api.crossref.org")) return res(200, { message: { items: [] } });
  if (u.includes("eutils")) return res(200, { result: N.pubmed || {} });
  if (u.includes("doi.org/ra/") && (N.registered || []).includes(u.split("/ra/")[1].toLowerCase())) return res(200, [{ DOI: u.split("/ra/")[1], RA: "Crossref" }]);
  if (u.includes("doi.org/ra/")) return res(200, [{ DOI: u.split("/ra/")[1], status: "DOI does not exist" }]);
  if (u.includes("/dois?")) return res(200, { data: [] });
  return res(404);
}
let ahead = 0;
class Clock extends Date { constructor(...a) { super(...(a.length ? a : [Date.now() + ahead])); } static now() { return Date.now() + ahead; } }
const Core = new Function("fetch", "setTimeout", "Date", src + "; return CiteStampCheckCore;")(fetch, (f, ms = 0) => { ahead += ms; queueMicrotask(f); return 0; }, Clock);
const plug = new Function("Zotero", "CiteStampCheckCore", plugin + "; return CiteStamp;")({ debug: () => {} }, Core);
let failed = 0;
const check = (name, cond) => { console.log((cond ? "  ok  - " : "  FAIL- ") + name); if (!cond) { failed++; } };
const rec = (DOI, title, year, more) => Object.assign({ DOI, title: [title], issued: { "date-parts": [[year]] }, type: "journal-article", author: [{ family: "Huang", given: "Chen" }, { family: "Okafor", given: "Chidi" }] }, more || {});
const item = (f, creators) => { const fields = Object.assign({ title: "", DOI: "", extra: "", date: "", publicationTitle: "", volume: "", pages: "", issue: "" }, f); return { isRegularItem: () => true, getField: (n) => { if (!(n in fields)) { throw new Error("no field " + n); } return fields[n]; }, getCreators: () => creators.map((lastName) => ({ firstName: "A.", lastName, creatorTypeID: 1 })), itemType: "journalArticle" }; };
const run = (it, net) => { N = net; return Core.checkOne(plug.refFromItem(it), { noGraph: true }); };
const T = "Clinical features of patients in a ward";

async function main() {
  const held = rec("10.1000/a", T, 2020, { "updated-by": [{ DOI: "10.1000/n", type: "retraction", source: "publisher" }] });
  let v = await run(item({ title: T, date: "2020" }, ["Huang"]), { cr: [held] });
  check("found by title: the notice is read (" + v.status + ")", v.status === "marked-retracted");
  v = await run(item({ title: T, date: "2020" }, ["Huang"]), { cr: [held], down: ["api.crossref.org/works/"] });
  check("the record did not answer: said (" + v.status + ")", v.status === "ok" && Core.noticeUnread(v) === true);
  v = await run(item({ title: T, date: "2020" }, ["Huang"]), { cr: [rec("10.1000/a", T, 2020)] });
  check("a record that was read says nothing", v.status === "ok" && Core.noticeUnread(v) === false);
  v = await run(item({ title: T, DOI: "10.1000/gone", date: "2020" }, ["Huang"]), { cr: [], down: ["api.datacite.org"] });
  check("the source is named first (" + Core.uncheckedLine(v) + ")", v.status === "unchecked" && Core.uncheckedLine(v) === "couldn't check: DataCite returned an error, so try again later");
  const ru = "Оценка свойств софоры японской в опытах", en = rec("10.1000/ru", "Evaluation of the properties of Sophora japonica", 2020, { author: [{ family: "Yarkova", given: "T." }] });
  v = await run(item({ title: ru, DOI: "10.1000/ru", date: "2020" }, ["Яркова"]), { cr: [en] });
  check("a Russian title under an English record with the same author and year: ok (" + v.status + ")", v.status === "ok");
  v = await run(item({ title: ru, DOI: "10.1000/ru", date: "2020" }, ["Петрова"]), { cr: [en] });
  check("the same under another author: needs-attention, and why (" + v.status + ")", v.status === "needs-attention" && v.notes.join(" ").includes("in another alphabet"));
  v = await run(item({ title: ru, DOI: "10.1000/ru2", date: "2020" }, ["Яркова"]), { cr: [rec("10.1000/ru2", "Изучение деградации мембраны в водородном элементе", 2011, { author: [{ family: "Петров" }] })] });
  check("two different Russian titles: a different work (" + v.status + ")", v.status === "doi-title-mismatch");
  v = await run(item({ title: T, DOI: "10.1000/a", date: "2020" }, ["Peterson", "Okafor"]), { cr: [rec("10.1000/a", T, 2020)] });
  check("a first creator the record does not list is said", v.status === "needs-attention" && v.notes.join(" ").includes("the first cited author, Peterson, isn't among"));
  v = await run(item({ title: T, DOI: "10.1000/a", date: "2020" }, ["Chen", "Okafor"]), { cr: [rec("10.1000/a", T, 2020)] });
  check("a given name in its place is a match", v.status === "ok");
  v = await run(item({ title: T, DOI: "10.1000/a" + String.fromCharCode(0xd83d), date: "2020" }, ["Huang"]), { cr: [rec("10.1000/a", T, 2020)] });
  check("half an emoji in the DOI field stops nothing (" + v.status + ")", v.status === "ok");
  // a title in the wrong year, or shared by several works, is confirmed and never settled on
  v = await run(item({ title: T, date: "2020" }, ["Huang"]), { cr: [rec("10.1000/a", T, 2025)] });
  check("the title in another year: needs-attention (" + v.status + ")", v.status === "needs-attention" && v.notes.join(" ").includes("published 2025, but the item says 2020"));
  v = await run(item({ title: T, date: "2021" }, ["Huang"]), { cr: [rec("10.1000/a", T, 2020)] });
  check("a year apart is no difference (" + v.status + ")", v.status === "ok");
  const twins = [rec("10.1000/a", T, 2019), rec("10.1000/b", T, 2019, { "updated-by": [{ DOI: "10.1000/n", type: "retraction", source: "publisher" }] })];
  v = await run(item({ title: T }, ["Huang"]), { cr: twins });
  check("two works with the title and no year: both named, and the retracted one said (" + v.status + ")", v.status === "needs-attention" && v.notes.join(" ").includes("10.1000/a (2019), 10.1000/b (2019)") && v.notes.join(" ").includes("10.1000/b is marked retracted by the publisher"));
  v = await run(item({ title: T, date: "2019" }, ["Huang"]), { cr: [rec("10.1000/a", T, 2011), rec("10.1000/b", T, 2019)] });
  check("the item's year picks between two (" + v.status + ")", v.status === "ok" && v.work.doi === "10.1000/b");
  v = await run(item({ title: "Ten Commandments" }, []), { cr: [rec("10.1000/a", "Ten Commandments", 2019)] });
  check("two words and no year: needs-attention", v.status === "needs-attention");
  // a notice is said of the work it is about
  const about = [{ DOI: "10.1000/paper", type: "retraction", source: "publisher" }];
  for (const title of ["Retraction: " + T, "Reduced dietary salt for the prevention of heart disease"]) {
    v = await run(item({ title, DOI: "10.1000/a", date: "2020" }, ["Huang"]), { cr: [rec("10.1000/a", title, 2020, { "update-to": about })] });
    check("a notice, or a review that replaced a withdrawn one, is not retracted (" + v.status + ")", v.status === "ok" && v.retracted === "clear" && Core.noticeForLine(v.noticeFor) === "carries a retraction notice for another work, 10.1000/paper");
  }
  v = await run(item({ title: T, DOI: "10.1000/a", date: "2020" }, ["Huang"]), { cr: [rec("10.1000/a", "RETRACTED: " + T, 2020, { "update-to": about, "updated-by": about })] });
  check("a retracted work linked both ways stays marked", v.status === "marked-retracted");
  // OpenAlex's search holds only the notice: the paper it is about is named, and marked
  const L = T + " during the first winter of a long epidemic"; const note = rec("10.1000/n", "Retraction Note: " + L, 2022, { "update-to": about }), paper = rec("10.1000/paper", "RETRACTED ARTICLE: " + L, 2020, { "updated-by": [{ DOI: "10.1000/n", type: "retraction", source: "publisher" }] });
  v = await run(item({ title: L, date: "2020" }, ["Huang"]), { cr: [note, paper], oa: [note] });
  check("the notice leads to the paper (" + v.status + ", " + (v.work && v.work.doi) + ")", v.status === "marked-retracted" && v.work.doi === "10.1000/paper" && v.weakMatch !== true && !v.notes.join(" ").includes("2022"));
  // a mistyped PubMed ID that leads to a retracted paper does not mark the right one
  v = await run(item({ title: T, date: "2020", extra: "PMID: 123456" }, ["Huang"]), { cr: [rec("10.1000/a", T, 2020)], pubmed: { 123456: { uid: "123456", title: "Quite another trial about knees and hips.", source: "Knee", pubdate: "2015", articleids: [], pubtype: ["Retracted Publication"] } } });
  check("another paper's retraction marks nothing here (" + v.status + ", " + v.retracted + ")", v.status === "needs-attention" && v.retracted === "clear");
  v = await run(item({ title: "\ud83e\uddec\ud83e\uddecDNA", DOI: "10.1000/a", date: "2020" }, ["Huang"]), { cr: [rec("10.1000/a", "Rivers and floods of the northern plains", 2020)] });
  check("an emoji is no alphabet (" + v.status + ")", v.status === "doi-title-mismatch");
  check("half an emoji is taken off the DOI itself", plug.refFromItem(item({ title: T, DOI: "10.1000/a\ud83d" }, [])).doi === "10.1000/a");
  v = await run(item({ title: "Deep Learning Methods", date: "2020" }, ["Huang"]), { cr: [rec("10.1000/a", "Deeplearning Methods", 2020)] });
  check("two words run together are the same title (" + v.status + ")", v.status === "ok");
  v = await run(item({ title: "The rapist case", date: "2020" }, ["Novak"]), { cr: [rec("10.1000/a", "Therapist case", 2020)] });
  check("a near-namesake by another author is not a clean match (" + v.status + ")", v.status !== "ok");
  v = await run(item({ title: "", DOI: "10.1000/abc-" }, []), { cr: [] });
  check("a DOI cut at a hyphen is couldn't check (" + Core.uncheckedLine(v) + ")", v.status === "unchecked" && Core.uncheckedLine(v).includes("cut short"));
  // a DOI that ends in a page's word itself
  v = await run(item({ title: "", DOI: "10.1000/1Article" }, []), { cr: [rec("10.1000/1article", T, 2020), rec("10.1000/1", "Another work", 2011)], registered: ["10.1000/1article"] });
  check("a DOI that ends in such a word is checked as written (" + (v.work && v.work.doi) + ")", v.status === "ok" && v.work.doi === "10.1000/1article");
  console.log(failed ? failed + " FAILED" : "all passed");
  process.exit(failed ? 1 : 0);
}
main();
