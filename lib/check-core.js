// CiteStamp citation-health core — PORT of the served client scripts on citestamp.com.
//
// KEEP IN SYNC with the served client scripts on citestamp.com. That file is a cooked Worker
// template string that attaches to window.CiteStampCheck; this is the same
// logic, rewrapped to return a plain object (CiteStampCheckCore) for Zotero's
// privileged scope (no `window`). Loaded by bootstrap.js via loadSubScript.
//
// Same architecture contract as the served engine:
//   - runs CLIENT-DIRECT: resolution goes straight to OpenAlex and Crossref;
//     the only CiteStamp call is the PUBLIC, CORS-open graph endpoint, which
//     takes a bare identifier (never bib text).
//   - three checks per reference: does it RESOLVE to a real work, does it have
//     RECORDED REFUTATIONS in the CiteStamp graph (signed edges only), is it
//     MARKED RETRACTED (best effort, tri-state).
//   - never says a citation is true/false/verified. Reports resolvability,
//     recorded refutations, and retraction notices on the record.
//
// 1.7.0 (from engine 1.9.0, 2026-11-16): a resolved record is read against
// the item: a DOI's record against the item's title (a word swapped), year
// (more than a year from every year the record carries; for a book only a
// later one) and creators (none of the record's authors); a title found by
// search against the item's creators, and a book item is never settled on a
// journal item that shares its title (most often a review of it). Each is
// needs-attention, never a negative. A record renamed "RETRACTED: ..."
// matches the title it was published under. The item's creators, year and
// type come from the plugin (refFromItem: ref.authors, ref.citedYear,
// ref.itemType); ref.year stays unset, so the title search is unchanged.
//
// 1.7.1 (from engine 1.9.3, 2026-11-19): every Crossref request waits in one
// paced queue under Crossref's own limits, so checking many selected items at
// once no longer sends them all together, and the title fallback goes through
// the search gate with its one retry. Answers don't change.
//
// 1.7.2 (from engine 1.9.4, 2026-11-19): no CiteStamp address goes to Crossref
// any more (the public pool, paced by the queue), and every record lookup
// (Crossref, DataCite, doi.org) gets one retry after a non-answer.
//
// 1.7.3 (from engine 1.9.5, 2026-11-28): when the reads of the cited issue
// settle nothing, the item's title is searched inside its journal (the ISSN,
// else the journal's name; the item's year either side), and a record that
// search returns counts only in the item's volume and issue at its first page
// or article number, compared as text.
//
// 1.7.4 (from engine 1.9.6, 2026-12-30): an unregistered DOI is a miss only when the
// lookups that rests on were answered: Crossref's and DataCite's record lookups, the title
// searches, and each read of the cited issue; one of them silent is unchecked. An answer
// with nothing readable in it is no answer. When OpenAlex's title search is silent,
// DataCite's is asked in its place. A retraction outranks an expression of concern. Each
// verdict lists the sources that left it unanswered. The Crossref title search gets the one
// retry it was meant to have since 1.7.1 (it was passed one and never used it).
//
// This is a normal plugin file, NOT a served Worker string — the
// template-literal rule (no backslash/backtick/dollar-brace) does NOT apply.
// The scanner-based parsers are kept verbatim from the engine anyway, to keep
// the two copies trivially diffable.

var CiteStampCheckCore = (function () {
"use strict";

var VERSION = "1.7.5";
var OPENALEX = "https://api.openalex.org";
var CROSSREF = "https://api.crossref.org";
var DATACITE = "https://api.datacite.org";
var DOIORG = "https://doi.org";
var SITE = "https://citestamp.com";
var MAILTO = "info@citestamp.com";

// ---- tiny character helpers (no regex, no backslash) ----------------------

function isDigit(ch) { return ch >= "0" && ch <= "9"; }

function isSpace(ch) {
  return ch === " " || ch === String.fromCharCode(9) ||
    ch === String.fromCharCode(10) || ch === String.fromCharCode(13);
}

function trimStr(s) { return String(s == null ? "" : s).replace(/^[ ]+/, "").replace(/[ ]+$/, "").trim(); }

function lower(s) { return String(s == null ? "" : s).toLowerCase(); }

// ---- DOI handling ---------------------------------------------------------

function stripDoiPrefix(s) {
  var t = trimStr(s);
  var lo = lower(t);
  if (lo.indexOf("doi:") === 0) { return trimStr(t.slice(4)); }
  var marks = ["https://doi.org/", "http://doi.org/", "https://dx.doi.org/", "http://dx.doi.org/"];
  for (var i = 0; i < marks.length; i++) {
    if (lo.indexOf(marks[i]) === 0) { return trimStr(t.slice(marks[i].length)); }
  }
  return t;
}

// A DOI field as people fill it in: the DOI, "doi:...", or its address, with or without
// https:// (1.7.4). The DOI itself is kept whole: an old one can hold < > and ;
function bareDoi(text) {
  var t = unescapeDoi(stripDoiPrefix(wholeText(text)));
  var at = lower(t).indexOf("doi.org/");
  if (at >= 0) { t = trimStr(t.slice(at + 8)); }
  // an address can be percent-encoded and end in "?..." or "#...", which is no part of the DOI; nor is
  // what stands after a space ("10.1000/abc [doi]") or after a mark no DOI goes on from
  var more = false;
  for (var i = 0; i < t.length; i++) { if (isSpace(t.charAt(i)) || breaksDoi(t.charCodeAt(i))) { more = true; } }
  if (t.indexOf("10.") === 0 && !more) { return plainDoi(t); }
  return findDoi(t) || t;
}
// The item resolves, and the one place a retraction notice would stand was never read: Crossref did
// not answer (1.7.4). Said in the item pane and in the many-items message.
function noticeUnread(v) {
  return !!v && v.resolved && v.retracted !== "marked" && !!v.work && !!v.work.doi && v.noticeOpen === true;
}
// What the pane says then, the source first (1.7.5).
function noticeUnreadLine(v) {
  return "Crossref " + ((v && v.noticeWhy) || "did not answer") + ", so its retraction notices were not read for this item. Check it again later.";
}

// The field's DOI as it was written, when that is not the DOI read from it (1.7.4): checkOne asks
// doi.org for it before it says no agency registered the DOI.
function doiAsWritten(text) {
  var t = unescapeDoi(stripDoiPrefix(wholeText(text)));
  var at = lower(t).indexOf("doi.org/");
  if (at >= 0) { t = trimStr(t.slice(at + 8)); }
  return t.indexOf("10.") === 0 && lower(t) !== lower(bareDoi(text)) ? lower(t) : null;
}

// ---- reading a DOI out of text (1.7.4) ------------------------------------
// Where a DOI ends in running text can only be guessed: a few real ones hold a "#", a "?", a long dash or
// Chinese writing. So it is read the way people write it, and kept as it was written too: checkOne asks
// doi.org for that form before it says no agency registered the DOI.

// What ends it here: a long dash, a curly or angled quote, an ellipsis, and Chinese, Japanese, Korean and Thai
// writing, which sets no space before the next word.
function breaksDoi(n) {
  return n === 8212 || n === 8220 || n === 8221 || n === 171 || n === 187 || n === 8230 ||
    (n >= 3584 && n <= 3711) || (n >= 12288 && n <= 40959) || (n >= 44032 && n <= 55203) || (n >= 65280 && n <= 65519);
}
function countOf(s, c) { return s.split(c).length - 1; }
// punctuation, a possessive, a closing bracket it did not open, and Markdown's marks are the text's, not the DOI's
var DOI_TAIL = ".,;:!?'*_|/~" + String.fromCharCode(96, 1548, 8216, 8217);
var DOI_PAIRS = { ")": "(", "]": "[", ">": "<" };
function trimDoi(doi) {
  while (doi.length) {
    var last = doi.charAt(doi.length - 1), before = doi.charAt(doi.length - 2);
    if (DOI_TAIL.indexOf(last) >= 0) { doi = doi.slice(0, doi.length - 1); }
    else if (last === "s" && (before === "'" || before.charCodeAt(0) === 8217)) { doi = doi.slice(0, doi.length - 2); }
    else if (DOI_PAIRS[last] && countOf(doi, DOI_PAIRS[last]) < countOf(doi, last)) { doi = doi.slice(0, doi.length - 1); }
    else { break; }
  }
  return doi;
}
// A DOI copied from a link can be percent-encoded ("%28" for a bracket) and carry the page's query or section
// after it ("?utm_source=", "#sec2"), and Markdown closes a link right after it ("](https://...").
// The words a journal page sets after each reference's DOI, run into it when the list is copied
// ("10.1038/nature14539.Article CAS PubMed", "10.1016/j.cell.2020.01.001CrossRefGoogle Scholar"), and a page's space
// left as "&nbsp;" (1.9.7).
var PAGE_WORDS = /([0-9).])[.]?(?:Article|CrossRef|Crossref|PubMed|Google|Scholar|Scopus|Medline|MEDLINE|View|CAS)+$/;
// Whether the only thing taken off a DOI as it was written is such a word.
function wordsTaken(written, doi) {
  return !!written && !!doi && written.indexOf(lower(doi)) === 0 && /^[.]?(?:article|crossref|pubmed|google|scholar|scopus|medline|view|cas)+$/.test(written.slice(doi.length));
}
function plainDoi(d) {
  d = trimDoi(trimDoi(d.split("&nbsp")[0]).replace(PAGE_WORDS, "$1"));
  var cut = d.search("[?](?!>|])|#.");
  if (cut > 0) { d = d.slice(0, cut); }
  var marks = ["](", "][", "**", String.fromCharCode(96), "|"];
  for (var i = 0; i < marks.length; i++) {
    var at = d.indexOf(marks[i]);
    if (at > 0) { d = d.slice(0, at); }
  }
  d = trimDoi(d);
  if (d.indexOf("%") >= 0) { try { d = trimDoi(trimStr(decodeURIComponent(d))); } catch (e) {} }
  // a bare "#" left at the end is the link's, except in the old SICI form
  if (d.charAt(d.length - 1) === "#" && d.slice(-4) !== ";2-#") { d = trimDoi(d.slice(0, d.length - 1)); }
  return d;
}

// LaTeX and HTML write some of a DOI's characters their own way: an underscore behind a backslash, "<" as a
// textless command or "$<$", "<" as "&lt;".
function unescapeDoi(t) {
  var BS = String.fromCharCode(92), s = String(t == null ? "" : t);
  if (s.indexOf(BS) >= 0 || s.indexOf("$") >= 0) {
    var names = [["textless", "<"], ["textgreater", ">"], ["textunderscore", "_"]];
    for (var i = 0; i < names.length; i++) {
      var w = BS + names[i][0], c = names[i][1];
      s = s.split("{" + w + "}").join(c).split(w + "{}").join(c).split(w + " ").join(c).split(w).join(c);
    }
    s = s.split("{" + BS + "_}").join("_").split("{$<$}").join("<").split("{$>$}").join(">").split("$<$").join("<").split("$>$").join(">").split(BS).join("");
  }
  return s.split("&amp;").join("&").split("&lt;").join("<").split("&gt;").join(">");
}

// An old publisher's DOI holds the marks that end any other: "...17:15<1703::AID-SIM976>3.0.CO;2-S", and with
// brackets "...[0290:ANMFT]2.0.CO;2". Where such a mark stands at k, returns where that ending stops, else k.
function pastSici(s, k) {
  var c = s.charAt(k), m = null;
  if (c === "<") { m = /^<[^<> ]{1,60}>[0-9][.][0-9][.]co;[0-9](?:-[0-9a-z#])?/i.exec(s.slice(k, k + 90)); }
  else if (c === ";" && lower(s.slice(k - 3, k)) === ".co") { m = /^;[0-9](?:-[0-9a-z#])?/i.exec(s.slice(k, k + 6)); }
  return m ? k + m[0].length : k;
}

// The first DOI inside a string: "10." then >=4 digits then "/" then a run. Returns { doi, written, broken } or
// null: written is the run as it stands when that is not the DOI read, and broken says that other words may follow
// the DOI in it.
function readDoi(text) {
  var s = unescapeDoi(stripDoiPrefix(wholeText(text)));
  var at = s.indexOf("10.");
  while (at >= 0) {
    var j = at + 3;
    var digits = 0;
    while (j < s.length && isDigit(s.charAt(j))) { j++; digits++; }
    if (digits >= 4 && j < s.length && s.charAt(j) === "/") {
      var k = j + 1, end = 0;
      // a suffix that opens with such writing is made of it
      var whole = k < s.length && breaksDoi(s.charCodeAt(k));
      // parentheses are valid IN doIs (e.g. 10.1016/S0140-6736(97)11096-0),
      // so they are NOT terminators; stop only at clearly-non-doi chars.
      while (k < s.length && !isSpace(s.charAt(k)) && s.charAt(k) !== String.fromCharCode(34) &&
             s.charAt(k) !== "," && s.charAt(k) !== "}" && s.charAt(k) !== ">") {
        if (s.charAt(k) === "<" || s.charAt(k) === ";") {
          var past = pastSici(s, k);
          if (past === k) { break; }
          k = past;
          continue;
        }
        if (!end && !whole && breaksDoi(s.charCodeAt(k))) { end = k; }
        k++;
      }
      var run = s.slice(at, k), least = j + 1 - at;
      while (run.length && ".,;".indexOf(run.charAt(run.length - 1)) >= 0) { run = run.slice(0, run.length - 1); }
      if (run.charAt(run.length - 1) === ")" && run.indexOf("(") < 0) { run = run.slice(0, run.length - 1); }
      var doi = plainDoi(end ? s.slice(at, end) : run);
      if (doi.length <= least) { doi = run; }
      return { doi: lower(doi), written: lower(doi) === lower(run) ? null : lower(run), broken: end > 0 };
    }
    at = s.indexOf("10.", at + 1);
  }
  return null;
}
function findDoi(text) {
  var r = readDoi(text);
  return r ? r.doi : null;
}
// Keeps the written form on a reference read out of text. Off the reader's own page only when no other words can
// ride in it; a link's address can run on into the text too.
function keepWritten(ref, r) {
  if (r && r.written && ref.doi === r.doi && !(ref.fromPage && r.broken)) { ref.doiWritten = r.written; }
  return ref;
}

function doiUrl(doi) { return "https://doi.org/" + doi; }

// ---- title normalization + similarity -------------------------------------

// Half an emoji, left by a cut or a bad copy, can't go in an address: encodeURIComponent throws on it, and the whole
// check stopped (1.9.7).
function wholeText(s) {
  var t = String(s == null ? "" : s), out = "", from = 0;
  for (var i = 0; i < t.length; i++) {
    var c = t.charCodeAt(i);
    if (c < 55296 || c > 57343) { continue; }
    var n = t.charCodeAt(i + 1);
    if (c < 56320 && n >= 56320 && n <= 57343) { i++; continue; }
    out += t.slice(from, i);
    from = i + 1;
  }
  return from ? out + t.slice(from) : t;
}
function esc(s) { return encodeURIComponent(wholeText(s)); }

function normTitle(t) {
  var s = lower(t);
  var out = "";
  for (var i = 0; i < s.length; i++) {
    var ch = s.charAt(i);
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) { out += ch; }
    else if (out.length > 0 && out.charAt(out.length - 1) !== " ") { out += " "; }
  }
  return trimStr(out);
}

function tokens(t) {
  var parts = normTitle(t).split(" ");
  var keep = [];
  for (var i = 0; i < parts.length; i++) { if (parts[i].length > 0) { keep.push(parts[i]); } }
  return keep;
}

// Function words carry no title meaning. Dropping them keeps the Jaccard
// signal on the content tokens, so a one-word-mutated title no longer scores
// as a strong match — the phantom-citation moat. Kept in sync with
// the served client scripts on citestamp.com.
var STOPWORDS = {
  a: 1, an: 1, and: 1, are: 1, as: 1, at: 1, be: 1, but: 1, by: 1, for: 1,
  from: 1, in: 1, into: 1, is: 1, it: 1, its: 1, of: 1, on: 1, or: 1, that: 1,
  the: 1, to: 1, was: 1, were: 1, with: 1, we: 1, our: 1, this: 1, these: 1
};

function contentTokens(t) {
  var all = tokens(t);
  var keep = [];
  for (var i = 0; i < all.length; i++) {
    if (!STOPWORDS[all[i]]) { keep.push(all[i]); }
  }
  return keep.length > 0 ? keep : all;
}

function titleScore(a, b) {
  var ta = contentTokens(a);
  var tb = contentTokens(b);
  if (ta.length === 0 || tb.length === 0) { return 0; }
  var setB = {};
  for (var i = 0; i < tb.length; i++) { setB[tb[i]] = 1; }
  var inter = 0;
  var seen = {};
  for (var j = 0; j < ta.length; j++) {
    if (setB[ta[j]] && !seen[ta[j]]) { inter++; seen[ta[j]] = 1; }
  }
  var uni = {};
  for (var k = 0; k < ta.length; k++) { uni[ta[k]] = 1; }
  for (var m = 0; m < tb.length; m++) { uni[tb[m]] = 1; }
  var uniN = 0;
  for (var key in uni) { if (uni.hasOwnProperty(key)) { uniN++; } }
  return uniN === 0 ? 0 : inter / uniN;
}

// DIRECTIONAL containment: fraction of the QUERY's content tokens present in
// the candidate. 1.0 = the short query is fully inside the longer candidate.
// Directional (not min-symmetric) so a long query is never rescued by a short
// candidate. Used ONLY to flag a WEAK match (kept in sync with check-js.ts).
function titleContainment(query, cand) {
  var tq = contentTokens(query);
  var tc = contentTokens(cand);
  if (tq.length === 0 || tc.length === 0) { return 0; }
  var setC = {};
  for (var i = 0; i < tc.length; i++) { setC[tc[i]] = 1; }
  var inter = 0;
  var seen = {};
  for (var j = 0; j < tq.length; j++) {
    if (setC[tq[j]] && !seen[tq[j]]) { inter++; seen[tq[j]] = 1; }
  }
  return inter / tq.length;
}

// ---- parsers --------------------------------------------------------------

function parseBib(text) {
  var s = String(text == null ? "" : text);
  var refs = [];
  var i = 0;
  while (i < s.length) {
    var at = s.indexOf("@", i);
    if (at < 0) { break; }
    var brace = s.indexOf("{", at);
    if (brace < 0) { break; }
    var depth = 0;
    var end = brace;
    for (var p = brace; p < s.length; p++) {
      var ch = s.charAt(p);
      if (ch === "{") { depth++; }
      else if (ch === "}") { depth--; if (depth === 0) { end = p; break; } }
    }
    if (depth !== 0) { end = s.length - 1; }
    var inner = s.slice(brace + 1, end);
    var rawEntry = s.slice(at, end + 1);
    var comma = inner.indexOf(",");
    var key = comma >= 0 ? trimStr(inner.slice(0, comma)) : null;
    if (key === "") { key = null; }
    var doi = fieldValue(inner, "doi");
    if (doi) { doi = findDoi(doi) || lower(stripDoiPrefix(doi)); }
    if (!doi) { doi = findDoi(inner); }
    var title = fieldValue(inner, "title");
    refs.push(keepWritten({ key: key, doi: doi || null, title: title || null, raw: trimStr(rawEntry).slice(0, 240) }, readDoi(fieldValue(inner, "doi") || inner)));
    i = end + 1;
  }
  return refs;
}

function fieldValue(inner, field) {
  var lo = lower(inner);
  var f = lower(field);
  var from = 0;
  while (from < lo.length) {
    var idx = lo.indexOf(f, from);
    if (idx < 0) { return null; }
    var before = idx === 0 ? "," : inner.charAt(idx - 1);
    var okBefore = before === "," || isSpace(before) || before === "{";
    var afterPos = idx + f.length;
    var q = afterPos;
    while (q < inner.length && isSpace(inner.charAt(q))) { q++; }
    if (okBefore && q < inner.length && inner.charAt(q) === "=") {
      q++;
      while (q < inner.length && isSpace(inner.charAt(q))) { q++; }
      if (q >= inner.length) { return null; }
      var open = inner.charAt(q);
      if (open === "{") {
        var depth = 0;
        for (var p = q; p < inner.length; p++) {
          var ch = inner.charAt(p);
          if (ch === "{") { depth++; }
          else if (ch === "}") { depth--; if (depth === 0) { return cleanField(inner.slice(q + 1, p)); } }
        }
        return cleanField(inner.slice(q + 1));
      }
      if (open === String.fromCharCode(34)) {
        var close = inner.indexOf(String.fromCharCode(34), q + 1);
        if (close > q) { return cleanField(inner.slice(q + 1, close)); }
        return cleanField(inner.slice(q + 1));
      }
      var stop = q;
      while (stop < inner.length && inner.charAt(stop) !== "," &&
             inner.charAt(stop) !== String.fromCharCode(10)) { stop++; }
      return cleanField(inner.slice(q, stop));
    }
    from = idx + f.length;
  }
  return null;
}

function cleanField(v) {
  var s = String(v == null ? "" : v);
  var out = "";
  for (var i = 0; i < s.length; i++) {
    var ch = s.charAt(i);
    if (ch === "{" || ch === "}") { continue; }
    if (isSpace(ch)) { if (out.length > 0 && out.charAt(out.length - 1) !== " ") { out += " "; } }
    else { out += ch; }
  }
  return trimStr(out);
}

// ---- formatted-reference title extraction ----------------------------------
// The canonical AI-assistant paste is a formatted APA/MLA reference line
// ("Vaswani, A., Shazeer, N. (2017). Attention is all you need. Advances
// in..."). Searching the WHOLE line buries the title under author, year, and
// venue noise, so extract the title span conservatively: a quoted title first
// (MLA), else the sentence after a leading authors-plus-(year) segment (APA).
// Anything low-confidence returns null and the caller keeps the whole-line
// behavior — bare titles, bare DOIs, and BibTeX entries are untouched.

// four digits at i that read like a publication year
function isYearAt(s, i) {
  if (i + 4 > s.length) { return false; }
  for (var k = 0; k < 4; k++) { if (!isDigit(s.charAt(i + k))) { return false; } }
  var head = s.slice(i, i + 2);
  return head === "15" || head === "16" || head === "17" || head === "18" ||
    head === "19" || head === "20";
}

// Title span: up to the first sentence-ending period (dropped) or question /
// exclamation mark (kept — titles end in them). A period right after a dotted
// or single-letter token ("U.S.", an initial) is an abbreviation, not a
// sentence end.
function titleSpan(rest) {
  var out = "";
  var run = "";
  for (var i = 0; i < rest.length; i++) {
    var ch = rest.charAt(i);
    var nxt = i + 1 < rest.length ? rest.charAt(i + 1) : "";
    if (ch === "." && (nxt === "" || isSpace(nxt))) {
      if (run.length >= 2 && run.indexOf(".") < 0) { break; }
      out += ch; run += ch;
    } else if ((ch === "?" || ch === "!") && (nxt === "" || isSpace(nxt))) {
      out += ch;
      break;
    } else if (isSpace(ch)) { out += ch; run = ""; }
    else { out += ch; run += ch; }
  }
  return trimStr(out);
}

function extractTitle(line) {
  var s = String(line == null ? "" : line);
  // 1) quoted title (MLA): the first straight- or curly-quoted span
  var open = s.indexOf(String.fromCharCode(34));
  var close = open >= 0 ? s.indexOf(String.fromCharCode(34), open + 1) : -1;
  if (close < 0) {
    open = s.indexOf(String.fromCharCode(8220));
    close = open >= 0 ? s.indexOf(String.fromCharCode(8221), open + 1) : -1;
  }
  if (open >= 0 && close > open) {
    var quoted = trimStr(s.slice(open + 1, close));
    while (quoted.length && (quoted.charAt(quoted.length - 1) === "." || quoted.charAt(quoted.length - 1) === ",")) {
      quoted = trimStr(quoted.slice(0, quoted.length - 1));
    }
    if (contentTokens(quoted).length >= 2) { return quoted; }
  }
  // 2) APA: an authors segment, "(year).", then the title sentence
  var at = s.indexOf("(");
  while (at >= 0) {
    if (isYearAt(s, at + 1)) {
      var j = at + 5;
      // allow (1935a) and (2017, June 12)
      if (j < s.length && s.charAt(j) >= "a" && s.charAt(j) <= "z") { j++; }
      if (j < s.length && s.charAt(j) === ",") {
        var lim = j + 16;
        while (j < s.length && j < lim && s.charAt(j) !== ")") { j++; }
      }
      if (j < s.length && s.charAt(j) === ")") {
        var prefix = trimStr(s.slice(0, at));
        // the prefix must read like an author list, not a title that happens
        // to contain a parenthetical year
        var authorish = prefix.length > 0 && prefix.length <= 220 &&
          (prefix.indexOf(",") >= 0 || prefix.indexOf("&") >= 0 ||
           prefix.charAt(prefix.length - 1) === ".");
        if (authorish) {
          var k = j + 1;
          while (k < s.length && (s.charAt(k) === "." || s.charAt(k) === ":" || isSpace(s.charAt(k)))) { k++; }
          var t = titleSpan(s.slice(k));
          // (a page range after the year, "65 (2020) 706-710", is no title, 1.7.4)
          if (t && hasLetter(t) && !pagesFirst(t) && contentTokens(t).length >= 2 && findDoi(t) === null) { return t; }
        }
      }
    }
    at = s.indexOf("(", at + 1);
  }
  return null;
}

// Plain newline-separated list: each non-empty line is a DOI, a formatted
// reference line, or a bare title.
function parseList(text) {
  var lines = String(text == null ? "" : text).split(String.fromCharCode(10));
  var refs = [];
  for (var i = 0; i < lines.length; i++) {
    var line = trimStr(lines[i]);
    if (line.length === 0) { continue; }
    var doi = findDoi(line);
    var title = extractTitle(line);
    // a DOI line only carries a title when the extraction is confident (it
    // feeds the DOI-title cross-check); a bare line falls back to whole-line
    if (doi) { refs.push(keepWritten({ key: null, doi: doi, title: title, raw: line.slice(0, 240) }, readDoi(line))); }
    else { refs.push({ key: null, doi: null, title: title || line, raw: line.slice(0, 240) }); }
  }
  return refs;
}

// Collapse any run of whitespace to a single space, and trim.
function collapseSpaces(s) {
  var out = "";
  var prevSpace = false;
  var tight = ".,;:?!)";
  for (var i = 0; i < s.length; i++) {
    var ch = s.charAt(i);
    if (isSpace(ch)) { if (!prevSpace) { out += " "; } prevSpace = true; }
    else {
      // A brace unwrapped to a space can leave "Title ." — drop the space
      // before closing punctuation so title extraction sees a clean sentence.
      if (prevSpace && tight.indexOf(ch) >= 0 && out.charAt(out.length - 1) === " ") {
        out = out.slice(0, out.length - 1);
      }
      out += ch; prevSpace = false;
    }
  }
  return trimStr(out);
}

// Strip LaTeX control sequences to plain text. A command word (backslash +
// letters, e.g. bibitem, newblock) is dropped; a formatting group like
// textit{X} keeps its inner X because the command word is removed and the
// braces below become spaces; escaped punctuation (backslash + non-letter,
// e.g. an escaped ampersand) keeps the punctuation. No regex (served-string
// rule): a character scanner, backslash = char 92.
function stripLatex(s) {
  var BS = String.fromCharCode(92);
  var t = String(s == null ? "" : s);
  var out = "";
  var i = 0;
  while (i < t.length) {
    var ch = t.charAt(i);
    if (ch === BS) {
      var j = i + 1;
      var letter = j < t.length &&
        ((t.charAt(j) >= "a" && t.charAt(j) <= "z") || (t.charAt(j) >= "A" && t.charAt(j) <= "Z"));
      if (letter) {
        while (j < t.length &&
          ((t.charAt(j) >= "a" && t.charAt(j) <= "z") || (t.charAt(j) >= "A" && t.charAt(j) <= "Z"))) { j++; }
        out += " ";
        i = j;
      } else if (j < t.length) {
        var pc = t.charAt(j);
        out += (pc === "{" || pc === "}") ? " " : pc;
        i = j + 1;
      } else { i = j; }
    } else if (ch === "{" || ch === "}") { out += " "; i++; }
    else { out += ch; i++; }
  }
  return collapseSpaces(out);
}

// LaTeX manual bibliography: begin{thebibliography}{N} then one bibitem{key}
// per reference, each optionally broken by newblock, ending at
// end{thebibliography}. Each bibitem starts ONE reference. Without this,
// parseList split every newblock onto its own line and read a 10-entry
// bibliography as 40-plus bogus "references" (the end marker itself got
// checked). Text before the first bibitem and from end onward is dropped.
function parseThebib(text) {
  var BS = String.fromCharCode(92);
  var marker = BS + "bibitem";
  var s = String(text == null ? "" : text);
  var refs = [];
  var start = s.indexOf(marker);
  while (start >= 0) {
    var next = s.indexOf(marker, start + marker.length);
    var chunk = s.slice(start, next < 0 ? s.length : next);
    var endAt = chunk.indexOf(BS + "end");
    if (endAt >= 0) { chunk = chunk.slice(0, endAt); }
    var p = marker.length;
    while (p < chunk.length && isSpace(chunk.charAt(p))) { p++; }
    if (chunk.charAt(p) === "[") { var rb = chunk.indexOf("]", p); if (rb >= 0) { p = rb + 1; } }
    while (p < chunk.length && isSpace(chunk.charAt(p))) { p++; }
    var key = null;
    if (chunk.charAt(p) === "{") {
      var kb = chunk.indexOf("}", p);
      if (kb >= 0) { key = trimStr(chunk.slice(p + 1, kb)); p = kb + 1; }
    }
    if (key === "") { key = null; }
    var body = stripLatex(chunk.slice(p));
    if (body.length > 0) {
      var bdoi = findDoi(body);
      var btitle = extractTitle(body);
      refs.push(keepWritten({ key: key, doi: bdoi || null, title: btitle || body, raw: body.slice(0, 240) }, readDoi(body)));
    }
    start = next;
  }
  return refs;
}

function parseInput(text) {
  var s = String(text == null ? "" : text);
  // A bibitem marks a LaTeX manual bibliography; check it before BibTeX/list.
  if (s.indexOf(String.fromCharCode(92) + "bibitem") >= 0) { return parseThebib(s); }
  var at = s.indexOf("@");
  if (at >= 0 && s.indexOf("{", at) > at) { return parseBib(s); }
  return parseList(s);
}

// ---- network --------------------------------------------------------------

function fetchJson(url, extra) {
  // a fetch that throws before it returns a promise did not answer, like a
  // rejected one (engine 1.6.5)
  var p;
  var headers = { "Accept": "application/json" };
  if (extra) { for (var h in extra) { if (Object.prototype.hasOwnProperty.call(extra, h)) { headers[h] = extra[h]; } } }
  try { p = fetch(url, { headers: headers }); } catch (e) { return Promise.resolve({ __status: 0 }); }
  return p.then(function (r) {
    if (r.status === 429) { return { __status: 429 }; }
    if (r.status === 404) { return { __status: 404 }; }
    if (!r.ok) { return { __status: r.status }; }
    return r.json().then(function (j) { j.__status = 200; return j; });
  }).catch(function () { return { __status: 0 }; });
}

// A URL built with an empty mailto ("?mailto=" or "&mailto=") goes out without
// the parameter, so it never claims the polite pool with no address in it.
function dropEmptyMailto(url) {
  var i = url.indexOf("mailto=");
  if (i < 1) { return url; }
  var end = i + 7;
  if (end < url.length && url.charAt(end) !== "&") { return url; }
  if (end < url.length) { return url.slice(0, i) + url.slice(end + 1); }
  return url.slice(0, i - 1);
}

// ---- Crossref: one paced queue (1.9.3) -------------------------------------
// Crossref's limits, read off its own answers (x-api-pool, x-rate-limit-limit,
// x-concurrency-limit, 2026-11-19): with an email (mailto) the polite pool,
// 10 single records a second, 3 list queries a second, 3 at once; with none the
// public pool, 5, 1 and 1. A /journals query answers from the single pool.
// Every Crossref request this engine makes waits its turn in ONE queue that
// keeps under those, however many checks run at once and whoever started them.
// Before 1.9.3 the default-mode title fallback, the Overleaf panel's check and
// Zotero's check of selected items sent them unpaced: one tab reached 27
// searches in a second, and the polite pool is counted per email, so every
// CiteStamp surface shared the overflow. The gaps leave a little headroom.
var CR_LIMITS = {
  polite: { inFlight: 3, singleGapMs: 110, listGapMs: 400 },
  "public": { inFlight: 1, singleGapMs: 220, listGapMs: 1100 }
};
var crQueue = [];
var crInFlight = 0;
var crLastStart = { single: 0, list: 0 };
var crWakeAt = 0;

function crKind(url) {
  // a /works query (a search or a filtered listing) is a list query; a
  // /works/<doi> record and a /journals query answer from the single pool
  return url.indexOf(CROSSREF + "/works?") === 0 ? "list" : "single";
}

function crWake(at) {
  if (crWakeAt === at) { crWakeAt = 0; }
  crPump();
}

function crPump() {
  var soonest = -1;
  var i = 0;
  while (i < crQueue.length) {
    var job = crQueue[i];
    var lim = CR_LIMITS[job.pool];
    if (crInFlight >= lim.inFlight) { return; }
    var gap = job.kind === "list" ? lim.listGapMs : lim.singleGapMs;
    var wait = crLastStart[job.kind] + gap - Date.now();
    if (wait > 0) {
      if (soonest < 0 || wait < soonest) { soonest = wait; }
      i++;
      continue;
    }
    crQueue.splice(i, 1);
    crStart(job);
  }
  if (soonest >= 0) {
    var at = Date.now() + soonest;
    if (crWakeAt === 0 || at < crWakeAt) {
      crWakeAt = at;
      setTimeout(function () { crWake(at); }, soonest);
    }
  }
}

function crStart(job) {
  crInFlight++;
  crLastStart[job.kind] = Date.now();
  var finish = function (r) { crInFlight--; job.done(r); crPump(); };
  fetchJson(job.url).then(finish, function () { finish({ __status: 0 }); });
}

function getJson(url) {
  url = dropEmptyMailto(url);
  if (url.indexOf(CROSSREF) !== 0) { return fetchJson(url); }
  return new Promise(function (done) {
    crQueue.push({ url: url, kind: crKind(url), pool: url.indexOf("mailto=") >= 0 ? "polite" : "public", done: done });
    crPump();
  });
}


// A lookup that did not ANSWER: rate-limited, server error, network failure,
// or a blocking proxy. A 404 IS an answer ("not found"). Only definitive
// answers may feed a negative verdict — an unanswered lookup surfaces as
// unchecked, never as does-not-resolve.
function lookupFailed(r) {
  return !r || (r.__status !== 200 && r.__status !== 404);
}

// An answer with nothing in it is no answer (1.9.6, the server's rule). Crossref and
// DataCite name the DOI in every record they return, so a 200 whose record names none
// holds no record; DataCite has no alias DOIs, so its record of another DOI is not this
// one's.
function namesDoi(x) {
  var s = typeof x === "string" ? trimStr(x) : "";
  var cut = s.indexOf("/");
  return s.indexOf("10.") === 0 && cut > 3 && cut < s.length - 1;
}
function crossrefHolds(m) { return !!m && namesDoi(m.DOI); }
function dataciteDoi(d) { return d && d.attributes ? lower(trimStr(d.attributes.doi || d.id || "")) : ""; }
function dataciteHolds(d) { return namesDoi(dataciteDoi(d)); }
function openalexHolds(w) { return !!w && !!w.id; }
function journalHolds(j) { return !!j && !!j.title; }

// The readable items of a list. answered: the source gave a list that can be read (an
// empty one too). whole: so can every item in it. An item that can't be read may be the
// cited work, so a list with one can still give a match, never a miss.
function readList(r, items, holds) {
  var all = (r && r.__status === 200 && Array.isArray(items)) ? items : null;
  var good = [];
  for (var i = 0; all && i < all.length; i++) { if (holds(all[i])) { good.push(all[i]); } }
  var answered = !!all && (good.length > 0 || all.length === 0);
  return { items: good, answered: answered, whole: answered && good.length === all.length, status: r ? r.__status : 0 };
}
function hasLetter(t) {
  for (var i = 0; i < t.length; i++) {
    var c = t.charAt(i), code = t.charCodeAt(i);
    if (c.toLowerCase() !== c.toUpperCase() || (code > 1423 && !(code > 8191 && code < 11904))) { return true; }
  }
  return false;
}

// A hit without a title can't be compared with the cited one. One among titled hits is passed over, the way
// check_reference does (about one search in twelve has one, a journal issue's record mostly); when no hit
// has a title, that search can't be read.
function titledList(list, cands) {
  if (list.items.length && !cands.length) { list.whole = list.answered = false; }
  return list;
}
// What a list left open, as words: "Crossref's search did not answer".
function gapText(name, list) {
  return (list.answered ? "part of " : "") + name + (list.answered || list.status === 200 ? " could not be read" : " did not answer");
}

// A DOI in a URL path: each part escaped, the slashes kept (a "%" or a "#" in a mistyped
// DOI read as a bad request, or cut the DOI short).
function doiPath(doi) { return String(doi).split("/").map(esc).join("/"); }

function openalexByDoi(doi, mailto) {
  var url = OPENALEX + "/works/" + doiUrl(doi) +
    "?select=id,doi,title,display_name,publication_year,is_retracted&mailto=" + esc(mailto);
  return getJson(url);
}

function openalexSearch(title, mailto) {
  var url = OPENALEX + "/works?search=" + esc(title) +
    "&per_page=3&select=id,doi,title,display_name,publication_year,is_retracted&mailto=" + esc(mailto);
  return getJson(url);
}

function crossrefByDoi(doi, mailto) {
  var url = CROSSREF + "/works/" + doiPath(doi) + "?mailto=" + esc(mailto);
  return patientGet(url);
}

function crossrefSearch(title, mailto, get) {
  // Crossref bibliographic search: CORS-open, keyless, unmetered — the
  // fallback when OpenAlex title search is budget-limited. Same client-direct
  // contract: the title goes from the user's browser, never a CiteStamp server.
  var url = CROSSREF + "/works?query.bibliographic=" + esc(title) +
    "&rows=5&select=DOI,title,subtitle,issued&mailto=" + esc(mailto);
  return (get || getJson)(url);
}

function dataciteByDoi(doi) {
  // DataCite registers DOIs for data + preprint repositories (Zenodo, Dryad,
  // figshare) that OpenAlex and Crossref often do not cover.
  var url = DATACITE + "/dois/" + doiPath(doi);
  return patientGet(url);
}

// DataCite title search (registry mode, and the default mode when OpenAlex's search is
// silent and a miss rests on it, 1.9.6): an exact-phrase query on the title field, narrowed to the cited year when there is one. Measured for
// check_reference 2026-10-17: without the year, the real "Attention Is All
// You Need" ranked outside DataCite's top 5. A double quote or a backslash
// in the title would break the phrase, so both become spaces.
function dataciteTitleSearch(title, year, get) {
  var t = "";
  var s = String(title == null ? "" : title);
  for (var i = 0; i < s.length; i++) {
    var ch = s.charAt(i);
    t += (ch === String.fromCharCode(34) || ch === String.fromCharCode(92)) ? " " : ch;
  }
  var q = "titles.title:" + String.fromCharCode(34) + trimStr(t) + String.fromCharCode(34) +
    (year ? " AND publicationYear:" + year : "");
  // sort=relevance puts exact titles first (the default order is not relevance)
  var url = DATACITE + "/dois?page%5Bsize%5D=5&sort=relevance&fields%5Bdois%5D=doi,titles,publicationYear,creators&query=" +
    esc(q);
  return (get || getJson)(url);
}

function graphFor(site, identifier) {
  var url = site + "/api/v1/graph/" + identifier.split("/").map(esc).join("/");
  return getJson(url);
}

// The DOI system's own registration-agency lookup. It answers for EVERY DOI
// agency (Crossref, DataCite, mEDRA, JaLC, CNKI, KISTI, Airiti, ISTIC, OP,
// EIDR ...), keyless and CORS-open; OpenAlex, Crossref and DataCite between
// them do not hold every registered DOI. Probed 2026-10-16: a registered DOI
// answers [{ DOI, RA: "JaLC" }], an unregistered one [{ DOI, status: "DOI
// does not exist" }], a malformed one status "Invalid DOI". Only those two
// statuses are read as unregistered; anything else did not answer.
// Returns { agency } | { unregistered: true } | { failed: true }.
function doiRegistration(doi) {
  var url = DOIORG + "/ra/" + doiPath(doi);
  return patientGet(url).then(function (r) {
    var row = (r && r.__status === 200 && r.length) ? r[0] : null;
    // it names the DOI it answers for, as asked (the server's reading, 2026-12-30)
    if (!row || lower(row.DOI || "") !== lower(doi)) { return { failed: true }; }
    if (row.RA) { return { agency: String(row.RA) }; }
    var st = lower(row.status || "");
    if (st === "doi does not exist" || st === "invalid doi") { return { unregistered: true }; }
    return { failed: true };
  });
}

// ---- shaping --------------------------------------------------------------

// A record's title in the forms it gets cited: the main title, and the main
// title with its subtitle. Crossref and DataCite keep a subtitle apart
// (10.1177/0956797610383437 is "Power Posing" + "Brief Nonverbal Displays
// Affect Neuroendocrine Levels and Risk Tolerance"), while a Zotero item's
// title usually carries both. Ported from engine 1.6.5 (2026-11-02); the
// retraction label read from engine 1.9.0 (2026-11-16).
// A record a publisher renamed "RETRACTED: X" or "Withdrawn: X" is also read
// as X, the title it was published under and is cited by (1.9.0; the title as
// the record gives it stays a form too, so a work titled "Retracted ..." still
// matches itself).
function titleForms(title, subtitle) {
  var forms = [];
  var t = String(title == null ? "" : title);
  if (t.length === 0) { return forms; }
  var bare = bareTitle(t);
  var heads = bare !== t && normTitle(bare).length > 0 ? [t, bare] : [t];
  var st = String(subtitle == null ? "" : subtitle);
  var ns = normTitle(st);
  for (var i = 0; i < heads.length; i++) {
    forms.push(heads[i]);
    if (ns.length > 0 && normTitle(heads[i]).indexOf(ns) < 0) { forms.push(heads[i] + ": " + st); }
  }
  return forms;
}

// A title with a publisher's retraction or withdrawal label taken off the
// front: "RETRACTED: X", "Retracted article: X", "[Withdrawn] X",
// "<i>Withdrawn:</i> X". A notice's own title ("Retraction: X", "Retraction
// notice to X") keeps its words, so a citation of the article never settles on
// its notice. Character scan, no regex (served-string rule).
function bareTitle(t) {
  var s = String(t == null ? "" : t);
  var i = 0;
  function ws() { while (i < s.length && (isSpace(s.charAt(i)) || s.charCodeAt(i) === 160)) { i++; } }
  function tags(closingOnly) {
    ws();
    while (i < s.length && s.charAt(i) === "<" && (!closingOnly || s.charAt(i + 1) === "/")) {
      var end = s.indexOf(">", i);
      if (end < 0) { return; }
      i = end + 1;
      ws();
    }
  }
  function mark() { if (i < s.length && (s.charAt(i) === ":" || s.charAt(i) === ".")) { i++; } ws(); }
  tags(false);
  if (s.charAt(i) === "[") { i++; ws(); }
  var lo = lower(s.slice(i, i + 9));
  if (lo !== "retracted" && lo !== "withdrawn") { return s; }
  var after = s.charAt(i + 9);
  if ((after >= "a" && after <= "z") || (after >= "A" && after <= "Z")) { return s; }
  i += 9;
  var j = i;
  while (j < s.length && isSpace(s.charAt(j))) { j++; }
  if (lo === "retracted" && j > i && lower(s.slice(j, j + 7)) === "article") { i = j + 7; }
  ws();
  if (s.charAt(i) === "]") { i++; }
  ws();
  mark();
  tags(true);
  mark();
  return s.slice(i);
}


function formsOf(c) {
  return c ? titleForms(c.title || c.display_name || "", c.subtitle || null) : [];
}

function scoreAmong(cited, forms) {
  var best = 0;
  for (var i = 0; i < forms.length; i++) {
    var s = titleScore(cited, forms[i]);
    if (s > best) { best = s; }
  }
  return best;
}

function containAmong(cited, forms) {
  var best = 0;
  for (var i = 0; i < forms.length; i++) {
    var c = titleContainment(cited, forms[i]);
    if (c > best) { best = c; }
  }
  return best;
}

// The same title, or the same once the spaces go ("Deeplearning methods"; the served engine's sameTitle).
function sameTitle(a, b) {
  var na = normTitle(a), nb = normTitle(b);
  if (na.length === 0 || nb.length === 0) { return false; }
  return na === nb || na.split(" ").join("") === nb.split(" ").join("");
}
function exactAmong(cited, forms) {
  for (var i = 0; i < forms.length; i++) { if (sameTitle(cited, forms[i])) { return true; } }
  return false;
}

// DataCite's titles array: the main title is the first entry with no
// titleType, the subtitle the first typed Subtitle.
function dataciteTitles(a) {
  var ts = (a && a.titles) || [];
  var main = null;
  var sub = null;
  for (var i = 0; i < ts.length; i++) {
    var e = ts[i] || {};
    if (!e.title) { continue; }
    var tt = lower(e.titleType || "");
    if (!tt && main === null) { main = String(e.title); }
    else if (tt === "subtitle" && sub === null) { sub = String(e.title); }
  }
  if (main === null && ts[0] && ts[0].title) { main = String(ts[0].title); }
  return { title: main, subtitle: sub };
}

function crossrefSubtitle(m) {
  return (m && m.subtitle && m.subtitle[0]) ? String(m.subtitle[0]) : null;
}

function workFromOpenAlex(w) {
  if (!w || !w.id) { return null; }
  var doi = w.doi ? lower(stripDoiPrefix(w.doi)) : null;
  return {
    id: w.id,
    doi: doi,
    title: w.title || w.display_name || null,
    subtitle: w.subtitle || null,
    year: w.publication_year || null,
    is_retracted: w.is_retracted === true,
    // read against the item (1.7.0): the Crossref or DataCite record of the
    // DOI carries them (the searches select none of them)
    authors: w.authors || null,
    years: w.years || null,
    type: w.type || null,
    container: w.container || null
  };
}

function workFromDataCite(d, fallbackDoi) {
  if (!d || !d.attributes) { return null; }
  var a = d.attributes;
  var doi = a.doi ? lower(a.doi) : fallbackDoi;
  var dt = dataciteTitles(a);
  return {
    id: doi ? doiUrl(doi) : null,
    doi: doi || null,
    title: dt.title,
    subtitle: dt.subtitle,
    year: a.publicationYear || null,
    is_retracted: false,
    authors: dataciteFamilies(a).length ? dataciteFamilies(a) : null,
    years: isNaN(parseInt(String(a.publicationYear), 10)) ? null : [parseInt(String(a.publicationYear), 10)],
    type: (a.types && a.types.resourceTypeGeneral) ? String(a.types.resourceTypeGeneral) : null,
    container: null
  };
}

// ---- the record against the rest of the citation (core 1.7.0, from engine 1.9.0) ------------------
// The same reads as the server's check_reference (2026-11-16). On HALLMARK's
// public test split a DOI that resolved settled the check whenever the titles
// shared enough words: a real DOI under invented authors and a reworded title,
// a title one word off ("Structural Multiplane Visual" for "... Image") and a
// year of 2031 all passed. Each disagreement below makes the answer a confirm,
// never a negative: the DOI is real, and the citation may only be sloppy.

// Lower case, accents and markup off, letters and digits only.
function plainWords(s) {
  var t = normTitle(foldAccents(stripTags(s)));
  return t.length ? t.split(" ") : [];
}

function stemWord(w) {
  return w.length > 4 && w.charAt(w.length - 1) === "s" ? w.slice(0, w.length - 1) : w;
}

// one letter added, dropped or changed ("behaviour"/"behavior", "modelling"/"modeling")
function oneEdit(a, b) {
  if (a === b) { return true; }
  if (Math.abs(a.length - b.length) > 1) { return false; }
  var i = 0;
  while (i < a.length && i < b.length && a.charAt(i) === b.charAt(i)) { i++; }
  if (a.length === b.length) { return a.slice(i + 1) === b.slice(i + 1); }
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

function contentWordsOf(s) {
  var all = plainWords(s);
  var keep = [];
  for (var i = 0; i < all.length; i++) { if (!STOPWORDS[all[i]]) { keep.push(stemWord(all[i])); } }
  return keep;
}

function wordIn(w, ws) {
  for (var i = 0; i < ws.length; i++) {
    var x = ws[i];
    if (x === w || (w.length >= 4 && x.length >= 4 && oneEdit(w, x))) { return true; }
  }
  return false;
}

function everyWordIn(a, b) {
  for (var i = 0; i < a.length; i++) { if (!wordIn(a[i], b)) { return false; } }
  return true;
}

// Edit distance between two strings, given up past max.
function editsWithin(a, b, max) {
  if (Math.abs(a.length - b.length) > max) { return false; }
  var prev = [];
  for (var j0 = 0; j0 <= b.length; j0++) { prev.push(j0); }
  for (var i = 1; i <= a.length; i++) {
    var cur = [i];
    var low = i;
    for (var j = 1; j <= b.length; j++) {
      var c = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1));
      cur.push(c);
      if (c < low) { low = c; }
    }
    if (low > max) { return false; }
    prev = cur;
  }
  return prev[b.length] <= max;
}

// With the spaces out, the cited title is a couple of letters from a form of the
// record's: a spelling variant or joined words, the same title.
// Words of a name that say nothing on their own
var NAME_SMALL = {
  and: 1, et: 1, al: 1, "al.": 1, de: 1, da: 1, "do": 1, dos: 1, das: 1, del: 1, della: 1, di: 1, du: 1, la: 1, le: 1, el: 1, bin: 1, ibn: 1,
  van: 1, von: 1, der: 1, den: 1, ten: 1, ter: 1, zu: 1, zur: 1, vom: 1, af: 1, av: 1, y: 1, e: 1
};
// Every word of a text in any alphabet, lower case, accents off.
function wordsIn(s) {
  var t = lower(foldAccents(stripTags(String(s == null ? "" : s)))), out = [], cur = "";
  for (var i = 0; i <= t.length; i++) {
    var c = t.charAt(i), code = c ? t.charCodeAt(i) : 0;
    if (c && (isDigit(c) || c !== c.toUpperCase() || (code > 1423 && !(code > 8191 && code < 12353)))) { cur += c; }
    else if (cur) { out.push(cur); cur = ""; }
  }
  return out;
}
// The letters of a text that aren't Latin outnumber those that are.
function otherAlphabet(s) {
  var t = wordsIn(s).join(""), latin = 0, other = 0;
  for (var i = 0; i < t.length; i++) { var c = t.charAt(i); if (c >= "a" && c <= "z") { latin++; } else if (!isDigit(c) && (c < String.fromCharCode(55296) || c > String.fromCharCode(57343))) { other++; } }
  return other > latin;
}
// How much of two titles is shared, in any one alphabet (titleScore reads Latin letters only: two Russian titles were
// both empty to it, so any two were the same).
function sharedWords(a, b) {
  var A = {}, B = {}, na = 0, nb = 0, both = 0, x = wordsIn(a), y = wordsIn(b);
  for (var i = 0; i < x.length; i++) { if (!A[x[i]]) { A[x[i]] = 1; na++; } }
  for (var k = 0; k < y.length; k++) { if (!B[y[k]]) { B[y[k]] = 1; nb++; if (A[y[k]]) { both++; } } }
  return na && nb ? Math.max(both / (na + nb - both), both >= 3 && both === Math.min(na, nb) ? 1 : 0) : 0;
}
// A name's consonants, the same from a Cyrillic letter and from the ways it is written in Latin ones
// (Yarkova in either alphabet: r k v).
var CYRILLIC = "-bvgd-zz--klmn-prst-fgccss------";
function consonants(w) {
  var s = lower(w), out = "";
  s = s.replace(/c(?=[eiy])/g, "s").replace(/shch|sch|sh/g, "s").replace(/zh/g, "z").replace(/kh/g, "g").replace(/ts|tz|ch/g, "c").replace(/ph/g, "f").replace(/ck/g, "k").replace(/x/g, "ks").replace(/w/g, "v").replace(/h/g, "g");
  for (var i = 0; i < s.length; i++) {
    var c = s.charAt(i), n = s.charCodeAt(i);
    if (n >= 1072 && n <= 1103) { c = CYRILLIC.charAt(n - 1072); }
    else if (n === 1169 || n === 1171 || n === 1211) { c = "g"; } else if (n === 1179) { c = "k"; } else if (n === 1187) { c = "n"; }
    if (c >= "a" && c <= "z" && "aeiouyj".indexOf(c) < 0 && c !== out.charAt(out.length - 1)) { out += c; }
  }
  return out;
}
function yearIn(text, w) {
  var T = {}, ws = wordsIn(text), years = (w.years && w.years.length) ? w.years : (w.year ? [w.year] : []);
  for (var i = 0; i < ws.length; i++) { T[parseInt(ws[i], 10)] = 1; }
  for (var y = 0; y < years.length; y++) { if (T[years[y]] || T[years[y] - 1] || T[years[y] + 1]) { return true; } }
  return years.length === 0;
}
// One of the record's authors and its year (or the one beside it) stand in the text: a title given in another language
// or cut short is no disagreement then.
function namesAndYearIn(text, w) {
  var T = {}, C = {}, ws = wordsIn(text), named = false;
  for (var i = 0; i < ws.length; i++) {
    T[ws[i]] = 1;
    // (names stand at the front; a consonant or two would fit any word)
    if (i < 20 && ws[i].length > 3) { C[(otherAlphabet(ws[i]) ? "o" : "l") + consonants(ws[i])] = 1; }
  }
  // (a record can hold the two halves of a name the wrong way round)
  var held = (w.authors || []).concat(w.givens || []);
  for (var a = 0; a < held.length && !named; a++) {
    var fam = wordsIn(held[a]);
    // ("Khil'ko": an apostrophe for a soft sign)
    if (fam.length > 1) { fam.push(fam.join("")); }
    for (var k = 0; k < fam.length; k++) {
      var cs = consonants(fam[k]);
      if (fam[k].length > 2 && !NAME_SMALL[fam[k]] && (T[fam[k]] || (cs.length > 2 && C[(otherAlphabet(fam[k]) ? "l" : "o") + cs]))) { named = true; }
    }
  }
  return named && yearIn(text, w);
}

function spelledAlike(cited, forms) {
  var B = plainWords(cited).join("");
  for (var i = 0; i < forms.length; i++) {
    var A = plainWords(forms[i]).join("");
    if (editsWithin(A, B, Math.max(2, Math.floor(Math.min(A.length, B.length) / 30)))) { return true; }
  }
  return false;
}

// The cited title names the record's title: with the spaces out the two are a
// couple of letters apart ("film green houses" for "film greenhouses",
// "behaviour" for "behavior"), or every content word of one is in the other (a
// short form of the title, or the title with a subtitle or series added),
// allowing a plural and a one-letter slip in a word of four letters or more. A
// word swapped for another makes the titles close, not the same.
function namesTitle(cited, forms) {
  var c = contentWordsOf(cited);
  if (c.length === 0 || spelledAlike(cited, forms)) { return true; }
  for (var i = 0; i < forms.length; i++) {
    var r = contentWordsOf(forms[i]);
    if (everyWordIn(c, r) || (r.length > 0 && everyWordIn(r, c))) { return true; }
  }
  return false;
}

// Record types that are books: a book is often cited by its first edition's
// year, and a book cited by title is not settled on a journal item.
var BOOK_TYPES = {
  "book": 1, "monograph": 1, "edited-book": 1, "reference-book": 1, "book-set": 1, "book-series": 1,
  "book-chapter": 1, "book-part": 1, "book-section": 1, "bookchapter": 1
};
function notABook(type) {
  return !BOOK_TYPES[lower(type).split(" ").join("-")];
}

// More than a year from every year the record carries (a year apart is an
// online date against a print date). For a book only a later cited year counts
// (the 2021 IPCC report is a 2023 record).
function yearsDisagree(cited, w) {
  if (!cited || !w) { return false; }
  var ys = (w.years && w.years.length) ? w.years : (w.year ? [w.year] : []);
  if (ys.length === 0) { return false; }
  var top = ys[0];
  for (var i = 0; i < ys.length; i++) {
    if (Math.abs(cited - ys[i]) <= 1) { return false; }
    if (ys[i] > top) { top = ys[i]; }
  }
  return notABook(w.type) || cited > top + 1;
}

// The words before the cited title, where the authors are (names only). null
// when the title is not found in the text or nothing name-like precedes it.
var NAME_NOISE = {
  et: 1, al: 1, and: 1, eds: 1, ed: 1, "in": 1, by: 1, "with": 1, der: 1, den: 1, van: 1, von: 1,
  de: 1, la: 1, le: 1, di: 1, da: 1, del: 1, dos: 1, du: 1
};
function nameWords(s) {
  var all = plainWords(s);
  var keep = [];
  for (var i = 0; i < all.length; i++) {
    var t = all[i];
    if (t.length < 2 || isDigit(t.charAt(0)) || NAME_NOISE[t]) { continue; }
    var letter = false;
    for (var k = 0; k < t.length; k++) { if (t.charAt(k) >= "a" && t.charAt(k) <= "z") { letter = true; break; } }
    if (letter) { keep.push(t); }
  }
  return keep;
}
function authorSpan(text, title) {
  if (!text || !title) { return null; }
  var t = plainWords(text).join(" ");
  var n = plainWords(title).join(" ");
  if (n.length === 0) { return null; }
  var i = t.indexOf(n);
  if (i <= 0) { return null; }
  var ws = nameWords(t.slice(0, i));
  return ws.length ? ws : null;
}

// The record's authors when none of them is named before the cited title;
// null when one is, or either side gives no names. One shared name is enough:
// a citation may list only the first author, or drop some.
function otherAuthors(span, fam) {
  if (!span || !fam || fam.length === 0) { return null; }
  var S = {};
  for (var i = 0; i < span.length; i++) { S[span[i]] = 1; }
  var read = 0;
  for (var f = 0; f < fam.length; f++) {
    var ws = nameWords(fam[f]);
    read += ws.length;
    for (var k = 0; k < ws.length; k++) { if (S[ws[k]]) { return null; } }
  }
  // (names in another alphabet can't be compared, so they disagree with nothing, engine 1.9.7)
  return read ? fam : null;
}

// The item's first creator, when the record lists that name nowhere (engine 1.9.7): another creator's match used to let a
// wrong first author pass.
function notAmong(name, w) {
  if (!name || !w.authors || w.authors.length === 0) { return false; }
  var mine = nameWords(name), theirs = [], all = w.authors.concat(w.givens || []);
  for (var i = 0; i < all.length; i++) { theirs = theirs.concat(nameWords(all[i])); }
  if (!mine.length || !theirs.length || otherAlphabet(name)) { return false; }
  for (var a = 0; a < mine.length; a++) {
    for (var b = 0; b < theirs.length; b++) {
      if (mine[a] === theirs[b] || (Math.min(mine[a].length, theirs[b].length) > 2 && (mine[a].indexOf(theirs[b]) >= 0 || theirs[b].indexOf(mine[a]) >= 0)) ||
          (consonants(mine[a]).length > 1 && consonants(mine[a]) === consonants(theirs[b]))) { return false; }
    }
  }
  return true;
}
function namesLine(fam) {
  return fam.length > 3 ? fam.slice(0, 3).join(", ") + " and others" : fam.join(", ");
}

// A reference that reads as a book: a publisher named, and no journal volume,
// issue or pages. Matched to a journal item with the same title, that item is
// most often a review of the book (most wrong matches in a sample of real
// reference lists were book reviews or catalogue entries). Surnames that are
// also publishers (Hall, Norton) count only in the publisher's form.
var PUBLISHER_ONE = {
  press: 1, publishing: 1, publisher: 1, publishers: 1, books: 1, verlag: 1, edition: 1, houghton: 1,
  mifflin: 1, doubleday: 1, longman: 1, routledge: 1, macmillan: 1, penguin: 1, knopf: 1, reidel: 1,
  kluwer: 1, nostrand: 1, harpercollins: 1
};
var PUBLISHER_FORMS = [
  /(?:^|[^a-z])allen +lane(?:[^a-z]|$)/,
  /(?:^|[^a-z])(?:simon *(?:&|and) *schuster|random +house|farrar, *straus|henry +holt|st[.]? *martin's|little, *brown|charles +scribner|mcgraw[- ]hill|prentice[- ]hall)(?:[^a-z]|$)/,
  /(?:^|[^a-z])chapman *(?:&|and) *hall(?:[^a-z]|$)/,
  /(?:^|[^a-z])w[.] *w[.] *norton(?:[^a-z]|$)/,
  /(?:^|[^a-z])harper *(?:collins|& *row)(?:[^a-z]|$)/
];
var EN_DASH = String.fromCharCode(8211);
// "706-710", "706-710 (in Chinese)", "706-710 (Erratum in ...)", "706-710. PMID: 1": pages, then nothing but remarks on
// the record. "1918-1919: The influenza pandemic" and "1914-1918 (Article 231) and the peace" are titles.
var PAGE_RANGE = new RegExp("^[A-Za-z]?[0-9]+ *[-" + EN_DASH + "] *[A-Za-z]?[0-9]+(?![A-Za-z0-9])[ .,;]*");
var REMARK_IN = /^ *(?:in [a-z]+ *$|(?:errat|corri|retract)[a-z]*|(?:correct(?:ion|ed)|published|epub|suppl|supplement|discussion|author reply|abstract|article|review)(?![a-z]))/i;
var REMARK = /^(?:(?:pmid|pmcid|doi|https?|epub|errat(?:um|a)|corrig(?:endum|enda)|and references therein|and suppl)(?![a-z])|suppl(?:ement)? *(?:[.0-9]|$)|in press *[.]? *$|(?:pmc|e|quiz |author reply |discussion |article )[0-9]|available (?:online|from|at) )/i;
function pagesFirst(t) {
  var s = t.split("[").join("(").split("]").join(")"), m = PAGE_RANGE.exec(s);
  if (!m) { return false; }
  var rest = s.slice(m[0].length);
  while (rest.charAt(0) === "(") {
    var depth = 0, k = 0;
    for (; k < rest.length; k++) {
      if (rest.charAt(k) === "(") { depth++; }
      if (rest.charAt(k) === ")" && --depth === 0) { break; }
    }
    if (!REMARK_IN.test(rest.slice(1, k))) { return false; }
    rest = rest.slice(k + 1).replace(/^[ .,;]+/, "");
  }
  return rest.length === 0 || REMARK.test(rest);
}
var WORD_EDGE = "(?:^|[^A-Za-z0-9_])";
var JOURNAL_SIGNS = [
  new RegExp(WORD_EDGE + "[0-9]{1,4} *[(] *[A-Za-z0-9_" + EN_DASH + "-]{1,12} *[)]"),
  new RegExp(WORD_EDGE + "vol(?:ume)?[.]? *[0-9]", "i"),
  new RegExp(WORD_EDGE + "pp?[.] *[0-9]", "i"),
  new RegExp(WORD_EDGE + "[0-9]{1,4} *[:,] *[A-Za-z]{0,3}[0-9]{1,6} *[" + EN_DASH + "-] *[A-Za-z]{0,3}[0-9]{1,6}")
];
function namesEditor(s) {
  var lo = lower(s);
  var at = lo.indexOf("ed");
  while (at >= 0) {
    var before = at > 0 ? lo.charAt(at - 1) : " ";
    var j = at + 2;
    if (lo.charAt(j) === "s") { j++; }
    var dot = lo.charAt(j) === ".";
    if (dot) { j++; }
    var next = j < lo.length ? lo.charAt(j) : "";
    if (before === "(") {
      while (lo.charAt(j) === " ") { j++; }
      if (lo.charAt(j) === ")") { return true; }
    } else if (dot && !(before >= "a" && before <= "z") && (next === "" || next === " " || next === ",")) {
      return true;
    }
    at = lo.indexOf("ed", at + 1);
  }
  return false;
}
function readsAsBook(text, loc) {
  if (loc || !text) { return false; }
  var s = String(text);
  var ws = plainWords(s);
  var named = namesEditor(s);
  for (var i = 0; i < ws.length && !named; i++) { if (PUBLISHER_ONE[ws[i]]) { named = true; } }
  var lo = lower(foldAccents(s));
  for (var p = 0; p < PUBLISHER_FORMS.length && !named; p++) { if (PUBLISHER_FORMS[p].test(lo)) { named = true; } }
  if (!named) { return false; }
  for (var k = 0; k < JOURNAL_SIGNS.length; k++) { if (JOURNAL_SIGNS[k].test(s)) { return false; } }
  return true;
}

// Authors' family names and every year a record carries, read off the records
// the check already fetched (no new request).
function crossrefFamilies(m) {
  var out = [];
  var as = (m && m.author) || [];
  for (var i = 0; i < as.length; i++) {
    var n = trimStr((as[i] && (as[i].family || as[i].name)) || "");
    if (n) { out.push(n); }
  }
  return out;
}
function crossrefGivens(m) {
  var out = [], as = (m && m.author) || [];
  for (var i = 0; i < as.length; i++) { if (as[i] && as[i].given) { out.push(String(as[i].given)); } }
  return out;
}
function crossrefYears(m) {
  var out = [];
  if (!m) { return out; }
  var ji = m["journal-issue"] || {};
  var ds = [m.issued, m.published, m["published-print"], m["published-online"], ji["published-print"], ji["published-online"]];
  for (var i = 0; i < ds.length; i++) {
    var y = ds[i] && ds[i]["date-parts"] && ds[i]["date-parts"][0] ? ds[i]["date-parts"][0][0] : null;
    if (typeof y === "number") { out.push(y); }
  }
  return out;
}
// a creator's familyName, else the part of "Family, Given" before the comma
// (an organisation or an uninverted name is kept whole)
function dataciteFamilies(a) {
  var out = [];
  var cs = (a && a.creators) || [];
  for (var i = 0; i < cs.length; i++) {
    var c = cs[i] || {};
    var n = trimStr(c.familyName || String(c.name || "").split(",")[0]);
    if (n) { out.push(n); }
  }
  return out;
}
// what the Crossref record adds to a work found elsewhere (OpenAlex, a search
// candidate): authors, every year, the record type, the container
function addCrossrefRecord(w, m) {
  if (!w || !m) { return; }
  if (!w.title && m.title && m.title[0]) { w.title = String(m.title[0]); }
  if (!w.authors) { var f = crossrefFamilies(m); if (f.length) { w.authors = f; } }
  if (!w.givens) { w.givens = crossrefGivens(m); }
  if (!w.years) { var ys = crossrefYears(m); if (ys.length) { w.years = ys; } }
  if (!w.type && m.type) { w.type = String(m.type); }
  var ct = m["container-title"];
  if (!w.container && ct && ct[0]) { w.container = String(ct[0]); }
}

// Map Crossref bibliographic-search items into the OpenAlex-shaped candidates
// the title gates score. An item without a DOI or a title cannot back a
// verdict; skip it.
// ---- ported from the served engine 1.8.0 (2026-11-13): spaces, the Crossref gate, the cited issue

function plainSpaces(s) {
  var out = "";
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i);
    out += (c === 160 || c === 8199 || c === 8201 || c === 8202 || c === 8239) ? " " : s.charAt(i);
  }
  return out;
}

// Registry mode asks one more time after a non-answer, the way the server's
// check_reference does. In a browser a 429 often arrives without CORS headers
// and so reads as a network failure (status 0); both get the retry.
function patientGet(url) {
  return getJson(url).then(function (r) {
    if (!lookupFailed(r)) { return r; }
    return new Promise(function (done) { setTimeout(done, r && r.__status === 429 ? 1500 : 700); })
      .then(function () { return getJson(url); });
  });
}

// Crossref's polite pool answers list queries at 3 a second and 3 at once
// (x-rate-limit-limit / x-concurrency-limit on its own answers, read
// 2026-10-19). Registry mode runs many checks in a burst, so its title
// searches go through one gate: one at a time, CR_SEARCH_GAP_MS apart.
var CR_SEARCH_GAP_MS = 400;
var crSearchGate = Promise.resolve();
function gatedGet(url) {
  var run = crSearchGate.then(function () { return patientGet(url); });
  crSearchGate = run.then(function () {}, function () {}).then(function () {
    return new Promise(function (done) { setTimeout(done, CR_SEARCH_GAP_MS); });
  });
  return run;
}
// ---- the cited journal and issue (1.8.0) ----------------------------------
//
// The location a reference names (journal, volume, issue, first page) and what
// Crossref holds there, read the way the server's check_reference reads it
// (2026-11-09). APA ("Journal, 12(3), 45-67.") and Vancouver ("Journal.
// 2020;12(3):45-67."); the journal must open a sentence, so a title's own comma
// and numbers are never read as a journal and volume. A reference's location is
// read from its whole line when it is parsed (raw keeps only the first 240
// characters). Only the journal name, volume, issue and ISSN go to Crossref.
// No backslash anywhere in this block (served-string rule).
var APA_LOC = /(?:^|[.?!] +)(?:In +)?([A-Za-z][^.,;:()?!]{1,150}?), *([0-9]{1,6}) *(?:[(] *([^()]{1,40}?) *[)])? *, *(?:pp?[.] *)?([A-Za-z]{0,3}[0-9]{1,12})(?: *- *[A-Za-z]{0,3}[0-9]{1,12})? *(?:[.;]|$)/;
var VAN_LOC = /(?:^|[.?!] +)([A-Za-z][A-Za-z&' -]{1,120}?)[.]? +(?:1[89]|20)[0-9]{2}(?: +[A-Z][a-z]{2}(?: +[0-9]{1,2})?)? *; *([0-9]{1,6}) *(?:[(] *([^()]{1,40}?) *[)])? *: *([A-Za-z]{0,3}[0-9]{1,12})(?![0-9])/;

// en and em dashes read as a hyphen
function dashesToHyphen(s) {
  return String(s == null ? "" : s).split(String.fromCharCode(8211)).join("-").split(String.fromCharCode(8212)).join("-");
}

// a reference line with its links and DOIs taken out, spaces collapsed
function locationText(text) {
  var s = dashesToHyphen(collapseSpaces(plainSpaces(String(text == null ? "" : text))));
  s = s.replace(/https?:[/][/][^ ]+/gi, " ")
    .replace(/(^|[^A-Za-z0-9_])doi: *[^ ]+/gi, "$1 ")
    .replace(/10[.][0-9]{4,9}[/][^ ]+/g, " ");
  return collapseSpaces(s);
}

function citedLocationIn(text) {
  var t = locationText(text);
  if (t.length === 0) { return null; }
  var m = APA_LOC.exec(t) || VAN_LOC.exec(t);
  if (!m) { return null; }
  var journal = trimStr(m[1]);
  if (tokens(journal).length === 0) { return null; }
  return { journal: journal, volume: m[2], issue: m[3] ? trimStr(m[3]) : null, first_page: m[4] };
}

// A .bib entry's location from its own fields.
function bibLocation(inner) {
  var j = fieldValue(inner, "journal");
  var vol = fieldValue(inner, "volume");
  var pg = fieldValue(inner, "pages");
  if (!j || !vol || !pg || tokens(j).length === 0) { return null; }
  var vm = /^ *([0-9]{1,6}) *$/.exec(vol);
  var pm = /^ *([A-Za-z]{0,3}[0-9]{1,12})/.exec(pg);
  if (!vm || !pm) { return null; }
  var num = fieldValue(inner, "number") || fieldValue(inner, "issue");
  return { journal: trimStr(j), volume: vm[1], issue: num ? trimStr(num) : null, first_page: pm[1], titled: true };
}

// A journal name as a citation writes it agrees with a registry's name when,
// after "the", "of", "and" and the like, the words are the same, one name's words
// all sit in the other's ("Lancet", "The Lancet"), or each cited word abbreviates
// the registry's words in order ("J Clin Invest", "Journal of Clinical
// Investigation"). This strict form picks an issue's records.
var JOURNAL_STOP = { the: 1, of: 1, and: 1, "for": 1, "in": 1, on: 1, de: 1, la: 1, le: 1, der: 1, und: 1, y: 1 };

// accents fold away, as in the server's norm: "Études Biologiques" is "Etudes Biologiques"
var COMBINING_MARKS = new RegExp("[" + String.fromCharCode(768) + "-" + String.fromCharCode(879) + "]", "g");
function foldAccents(s) {
  var t = String(s == null ? "" : s);
  return typeof t.normalize === "function" ? t.normalize("NFKD").replace(COMBINING_MARKS, "") : t;
}

function journalWords(s) {
  var all = tokens(foldAccents(String(s == null ? "" : s).split("&amp;").join(" ")));
  var keep = [];
  for (var i = 0; i < all.length; i++) {
    if (!Object.prototype.hasOwnProperty.call(JOURNAL_STOP, all[i])) { keep.push(all[i]); }
  }
  return keep;
}

function abbreviates(a, full) {
  if (a.charAt(0) !== full.charAt(0)) { return false; }
  var j = 0;
  for (var i = 0; i < full.length && j < a.length; i++) {
    if (full.charAt(i) === a.charAt(j)) { j++; }
  }
  return j === a.length;
}

function journalAgrees(cited, name) {
  var A = journalWords(cited);
  var B = journalWords(name);
  if (!A.length || !B.length) { return true; }
  var inA = Object.create(null);
  var inB = Object.create(null);
  var i;
  for (i = 0; i < A.length; i++) { inA[A[i]] = 1; }
  for (i = 0; i < B.length; i++) { inB[B[i]] = 1; }
  var allA = true;
  var allB = true;
  for (i = 0; i < A.length; i++) { if (!inB[A[i]]) { allA = false; } }
  for (i = 0; i < B.length; i++) { if (!inA[B[i]]) { allB = false; } }
  if (allA || allB) { return true; }
  var j = 0;
  for (i = 0; i < A.length; i++) {
    while (j < B.length && !abbreviates(A[i], B[j])) { j++; }
    if (j === B.length) { return false; }
    j++;
  }
  return true;
}

// An issue as Crossref and a citation write it: "Supplement_1", "Suppl 1",
// "Supplement 1" and "S1" are one issue.
function issueKey(s) {
  return lower(s).replace(/supplement|suppl[.]?|supp[.]?/g, "s").replace(/[^a-z0-9]/g, "");
}

// "789-791" -> { prefix "", first 789, last 791 }; "S58" -> { prefix "s", first 58 }
function pageParts(p) {
  var m = /^ *([A-Za-z]{0,3})([0-9]{1,12})(?: *- *[A-Za-z]{0,3}([0-9]{1,12}))?/.exec(dashesToHyphen(p));
  if (!m) { return null; }
  return { prefix: lower(m[1]), first: parseInt(m[2], 10), last: m[3] ? parseInt(m[3], 10) : null };
}

function stripTags(s) { return String(s == null ? "" : s).replace(/<[^>]+>/g, " "); }

var ISSUE_SELECT = "DOI,title,subtitle,container-title,short-container-title,ISSN,volume,issue,page,issued,published-print,type";

function issueNames(it) {
  var out = [];
  var keys = ["container-title", "short-container-title"];
  for (var k = 0; k < keys.length; k++) {
    var xs = it && it[keys[k]];
    if (!xs || !xs.length) { continue; }
    for (var i = 0; i < xs.length; i++) { if (xs[i]) { out.push(String(xs[i]).split("&amp;").join("&")); } }
  }
  return out;
}

function issueDateParts(it) {
  var ks = ["published-print", "issued"];
  for (var k = 0; k < ks.length; k++) {
    var p = it && it[ks[k]] && it[ks[k]]["date-parts"] && it[ks[k]]["date-parts"][0];
    if (p && typeof p[0] === "number") { return p; }
  }
  return null;
}

function issuePlace(f) {
  return f.journal + " " + f.volume + (f.issue ? "(" + f.issue + ")" : "");
}

// One clause on what the cited issue holds, for a note.
function issueClause(f) {
  if (!f || !f.answered || (!f.records && !f.at_page)) { return ""; }
  var place = issuePlace(f);
  if (f.at_page) {
    return "Crossref has a different work on page " + f.first_page + " of " + place + ": " + String.fromCharCode(34) +
      (f.at_page.title || "untitled") + String.fromCharCode(34) + " (" + f.at_page.doi + ", pages " + f.at_page.page + ")";
  }
  var span = f.page_span ? ", covering page" + (f.page_span.indexOf(" to ") >= 0 ? "s" : "") + " " + f.page_span : "";
  return "Crossref returned " + f.records + " record" + (f.records === 1 ? "" : "s") + " for " + place + span +
    ", and none starts on page " + f.first_page + " or carries the cited title";
}

// Crossref's records for the cited issue. First Crossref's search inside the
// journal for the volume and issue numbers (in a window of a year either side of
// the cited year); when that returns none of the issue, the journal's ISSN and the
// same search inside it; when that settles nothing, one read of the journal's
// records from the months the issue was published in, which lists it whole; when
// all of that settles nothing, the cited title searched inside the journal (a record
// it returns counts only in the cited volume and issue, at the cited page or article
// number). Only
// what was read is reported: the cited title in that issue (here), a close title
// on the cited first page (close), a different work on that page (finding.at_page),
// or how many records were read and the pages they cover. A miss there is never a
// not-found: a hard negative still needs a DOI no agency registered. Every query
// goes through the Crossref gate (one at a time). missed says which read gave no answer
// (the first one), or is null: with one, a miss here is not a miss (1.9.6).
function lookupIssue(loc, ref, mailto) {
  var finding = { journal: loc.journal, volume: loc.volume, issue: loc.issue, first_page: loc.first_page,
    answered: false, records: 0, page_span: null, at_page: null, match: null };
  var cited = pageParts(loc.first_page);
  var said = " " + normTitle(stripTags(locationText(ref.raw || ref.title || ""))) + " ";
  var citedTitle = normTitle(ref.title || "");
  // a location read from fields (a .bib entry, a Zotero item) comes with a title field: set apart
  var isolated = citedTitle.length > 0 && (loc.titled === true || citedTitle !== trimStr(said));
  var recs = [];
  var seen = Object.create(null);
  var missed = null, failed = 0;
  // a read's records, or null when it gave no answer; the first gap is kept
  function read(r, holds, later) {
    var l = readList(r, r && r.message && r.message.items, holds);
    var what = "Crossref's lookup of " + issuePlace(finding);
    if (!l.whole && !missed) { failed = l.status; missed = (later && !l.answered ? "part of " : "") + gapText(what, l); }
    return l.answered ? l.items : null;
  }
  function inIssue(it) {
    if (trimStr(String(it && it.volume != null ? it.volume : "")) !== loc.volume) { return false; }
    if (loc.issue !== null && issueKey(it.issue) !== issueKey(loc.issue)) { return false; }
    var ns = issueNames(it);
    for (var i = 0; i < ns.length; i++) { if (journalAgrees(loc.journal, ns[i])) { return true; } }
    return false;
  }
  function take(items) {
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (!it || !it.DOI || !inIssue(it)) { continue; }
      var d = lower(it.DOI);
      if (seen[d]) { continue; }
      var clean = { DOI: it.DOI, title: it.title && it.title[0] ? [trimStr(collapseSpaces(stripTags(it.title[0])))] : null,
        subtitle: it.subtitle && it.subtitle[0] ? [trimStr(collapseSpaces(stripTags(it.subtitle[0])))] : null, issued: it.issued };
      var cands = candsFromCrossref([clean]);
      if (!cands.length) { continue; }
      seen[d] = 1;
      recs.push({ it: it, cand: cands[0] });
    }
  }
  // the cited title, or (none set apart) a record title the citation carries word
  // for word: 4+ words anywhere in the issue, 2+ on the cited first page
  function named(c, onPage) {
    var fs = formsOf(c);
    for (var i = 0; i < fs.length; i++) {
      var n = normTitle(fs[i]);
      if (isolated && n === citedTitle) { return true; }
      if (n.length > 0 && tokens(fs[i]).length >= (onPage ? 2 : 4) && said.indexOf(" " + n + " ") >= 0) { return true; }
    }
    return false;
  }
  // a different work: its title disagrees with the cited one when one was set
  // apart, and shares under half its words with the citation when none was
  function differs(c) {
    var fs = formsOf(c);
    if (isolated) { return fs.length > 0 && scoreAmong(ref.title, fs) < 0.4 && containAmong(ref.title, fs) < 1; }
    if (!fs.length) { return false; }
    for (var i = 0; i < fs.length; i++) {
      var ws = contentTokens(fs[i]);
      var hit = 0;
      for (var w = 0; w < ws.length; w++) { if (said.indexOf(" " + ws[w] + " ") >= 0) { hit++; } }
      if (!ws.length || hit / ws.length >= 0.5) { return false; }
    }
    return true;
  }
  function decide() {
    var here = null;
    var close = null;
    var starts = null;
    var spans = null;
    for (var i = 0; i < recs.length; i++) {
      var r = recs[i];
      var p = pageParts(r.it.page);
      var onPage = !!cited && !!p && p.prefix === cited.prefix && p.first === cited.first;
      if (named(r.cand, onPage)) { if (!here) { here = r.cand; } continue; }
      if (!cited || !p || p.prefix !== cited.prefix) { continue; }
      var other = differs(r.cand);
      if (onPage) {
        if (!other) { if (!close) { close = r.cand; } }
        else if (!starts) { starts = r; }
      } else if (other && p.last !== null && p.first < cited.first && cited.first < p.last) {
        if (!spans) { spans = r; }
      }
    }
    return { here: here, close: close, other: starts || spans };
  }
  var year = ref.year || loc.year || null;
  var window1 = year ? (year - 1) + "-01-01,until-pub-date:" + (year + 1) + "-12-31" : null;
  var nums = trimStr(loc.volume + " " + (loc.issue || ""));
  var base = CROSSREF + "/works?rows=200&select=" + ISSUE_SELECT + "&mailto=" + esc(mailto);
  var d = { here: null, close: null, other: null };
  var journalIssns = [];
  return gatedGet(base + (window1 ? "&filter=from-pub-date:" + window1 : "") +
      "&query.container-title=" + esc(loc.journal) +
      "&query.bibliographic=" + esc(nums)).then(function (a) {
    var ai = read(a, crossrefHolds, false);
    if (!ai) { return null; }
    finding.answered = true;
    take(ai);
    if (recs.length) { return null; }
    // small volume and issue numbers rank behind other journals' records: ask
    // Crossref for the journal's ISSN and search inside it once
    return gatedGet(CROSSREF + "/journals?rows=5&mailto=" + esc(mailto) +
        "&query=" + esc(loc.journal)).then(function (jr) {
      var js = read(jr, journalHolds, true) || [];
      var want = journalWords(loc.journal).join(" ");
      var pick = null;
      var i;
      for (i = 0; i < js.length && !pick; i++) { if (journalWords(String(js[i] && js[i].title || "")).join(" ") === want) { pick = js[i]; } }
      for (i = 0; i < js.length && !pick; i++) { if (journalAgrees(loc.journal, String(js[i] && js[i].title || ""))) { pick = js[i]; } }
      var issns = (pick && pick.ISSN && pick.ISSN.length) ? pick.ISSN.slice(0, 4) : [];
      for (i = 0; i < issns.length; i++) { journalIssns.push(String(issns[i])); }
      if (!issns.length) { return null; }
      var f = [];
      for (i = 0; i < issns.length; i++) { f.push("issn:" + issns[i]); }
      return gatedGet(base + "&filter=" + f.join(",") + (window1 ? ",from-pub-date:" + window1 : "") +
          "&query.bibliographic=" + esc(nums)).then(function (a2) {
        var a2i = read(a2, crossrefHolds, true);
        if (a2i) { take(a2i); }
        return null;
      });
    });
  }).then(function () {
    if (!finding.answered) { return null; }
    d = decide();
    if (d.here || d.close || d.other || !recs.length) { return null; }
    // the journal's records from the months the issue's records were published in
    var issns = [];
    var months = [];
    var allPrint = true;
    for (var i = 0; i < recs.length; i++) {
      var it = recs[i].it;
      var xs = it.ISSN || [];
      for (var x = 0; x < xs.length; x++) { if (issns.indexOf(String(xs[x])) < 0 && issns.length < 4) { issns.push(String(xs[x])); } }
      var p = issueDateParts(it);
      if (p && p.length >= 2) { months.push(p[0] + "-" + (p[1] < 10 ? "0" : "") + p[1]); }
      if (!(it["published-print"] && it["published-print"]["date-parts"] && it["published-print"]["date-parts"][0])) { allPrint = false; }
    }
    if (!issns.length || !months.length) { return null; }
    months.sort();
    var key = allPrint ? "print-pub-date" : "pub-date";
    var f = [];
    for (var k = 0; k < issns.length; k++) { f.push("issn:" + issns[k]); }
    return gatedGet(CROSSREF + "/works?rows=1000&select=" + ISSUE_SELECT + "&mailto=" + esc(mailto) +
        "&filter=" + f.join(",") + ",from-" + key + ":" + months[0] + ",until-" + key + ":" + months[months.length - 1]).then(function (b) {
      var bi = read(b, crossrefHolds, true);
      if (bi) { take(bi); d = decide(); }
      return null;
    });
  }).then(function () {
    // the cited title inside the cited journal (core 1.7.3, 2026-11-28; the server's
    // check_reference since the same day), asked only when every read above settled
    // nothing. Crossref's search for the volume and issue numbers alone can come back
    // empty: on 2026-11-28 "3" inside Scientific Data, "9" inside Nat Methods and
    // "382" inside N Engl J Med answered 0 results each, and the title search over
    // all journals ranked "The FAIR Guiding Principles for scientific data management
    // and stewardship" (Scientific Data 3, 160018) 63rd, behind later works that
    // quote its title. A record this read returns is kept only when it is in the
    // cited volume and issue (inIssue) and starts on the cited page or carries the
    // cited article number, so a same-title item elsewhere in the volume is never
    // taken for the cited one. The comparison is the text itself, letter for letter
    // (ignoring case), never the number read out of it: "e0123456" is not "e123456",
    // and "160018" is not "160018a". This read sends the cited title, inside the
    // journal (its ISSN, or its name when no ISSN was read) and the cited year either side.
    if (!finding.answered || d.here || d.close || d.other) { return null; }
    var want = lower(trimStr(loc.first_page));
    function firstOf(x) { return lower(trimStr(dashesToHyphen(trimStr(x)).split("-")[0])); }
    function atCitedPage(it) {
      var vs = [it && it.page, it && it["article-number"]];
      for (var v = 0; v < vs.length; v++) {
        if (vs[v] === null || vs[v] === undefined) { continue; }
        var first = firstOf(vs[v]);
        if (first !== "" && first === want) { return true; }
      }
      return false;
    }
    var issns = [];
    var i;
    for (i = 0; i < journalIssns.length; i++) { if (issns.indexOf(journalIssns[i]) < 0) { issns.push(journalIssns[i]); } }
    for (i = 0; i < recs.length; i++) {
      var xs = recs[i].it.ISSN || [];
      for (var x = 0; x < xs.length; x++) { if (issns.indexOf(String(xs[x])) < 0) { issns.push(String(xs[x])); } }
    }
    issns = issns.slice(0, 4);
    var inJournal;
    if (issns.length) {
      var filt = [];
      for (i = 0; i < issns.length; i++) { filt.push("issn:" + issns[i]); }
      inJournal = "&filter=" + filt.join(",") + (window1 ? ",from-pub-date:" + window1 : "");
    } else {
      inJournal = (window1 ? "&filter=from-pub-date:" + window1 : "") + "&query.container-title=" + esc(loc.journal);
    }
    return gatedGet(CROSSREF + "/works?rows=20&select=" + ISSUE_SELECT + ",article-number&mailto=" + esc(mailto) +
        inJournal + "&query.bibliographic=" + esc(String(ref.title).slice(0, 300))).then(function (t) {
      var ti = read(t, crossrefHolds, true);
      if (!ti) { return null; }
      var keep = [];
      for (var k = 0; k < ti.length; k++) { if (atCitedPage(ti[k])) { keep.push(ti[k]); } }
      take(keep);
      d = decide();
      return null;
    });
  }).then(function () {
    if (!finding.answered) { return { finding: finding, here: null, close: null, missed: missed, status: failed }; }
    finding.records = recs.length;
    // no records, and a read left open: that is not an empty issue
    if (missed && !recs.length) { finding.answered = false; }
    var prefix = /^[A-Za-z]*/.exec(loc.first_page)[0];
    var lo = null;
    var hi = null;
    for (var i = 0; i < recs.length; i++) {
      var p = pageParts(recs[i].it.page);
      if (!p || !cited || p.prefix !== cited.prefix) { continue; }
      var top = p.last !== null ? p.last : p.first;
      if (lo === null || p.first < lo) { lo = p.first; }
      if (hi === null || top > hi) { hi = top; }
    }
    if (lo !== null) { finding.page_span = lo === hi ? prefix + lo : prefix + lo + " to " + prefix + hi; }
    if (d.here) { finding.match = { doi: d.here.doi, how: "title" }; }
    else if (d.close) { finding.match = { doi: d.close.doi, how: "close-title" }; }
    else if (d.other) {
      finding.at_page = { doi: d.other.cand.doi, title: d.other.cand.title || null, page: String(d.other.it.page) };
    }
    return { finding: finding, here: d.here, close: d.here ? null : d.close, missed: missed, status: failed };
  });
}

function candsFromCrossref(items) {
  var out = [];
  for (var i = 0; i < items.length; i++) {
    var it = items[i] || {};
    var title = (it.title && it.title[0]) || null;
    if (!it.DOI || !title) { continue; }
    out.push({
      id: doiUrl(lower(it.DOI)),
      doi: lower(it.DOI),
      title: title,
      subtitle: crossrefSubtitle(it),
      display_name: title,
      publication_year: (it.issued && it.issued["date-parts"] && it.issued["date-parts"][0] && it.issued["date-parts"][0][0]) || null,
      is_retracted: false
    });
  }
  return out;
}

// The same candidate shape from a DataCite search answer's records, with their authors
// (1.9.6: the citation's are read against them, as they are against a Crossref record's).
function candsFromDataCite(items) {
  var out = [];
  for (var i = 0; i < items.length; i++) {
    var a = (items[i] && items[i].attributes) || {};
    var doi = dataciteDoi(items[i]);
    var dt = dataciteTitles(a);
    var title = dt.title;
    if (!doi || !title) { continue; }
    var y = parseInt(String(a.publicationYear == null ? "" : a.publicationYear), 10);
    out.push({
      id: doiUrl(doi),
      doi: doi,
      title: title,
      subtitle: dt.subtitle,
      display_name: title,
      publication_year: isNaN(y) ? null : y,
      is_retracted: false,
      authors: dataciteFamilies(a).length ? dataciteFamilies(a) : null
    });
  }
  return out;
}

// Severe publisher-update classes (v1). MARKED = the paper is marked
// retracted/withdrawn/removed; the softer expression_of_concern is severe
// (surfaced) but is NOT a retraction, so it does not set retracted="marked".
var SEVERE_EVENTS = {
  retraction: 1, withdrawal: 1, removal: 1,
  expression_of_concern: 1, partial_retraction: 1, retration: 1
};
var MARKED_EVENTS = {
  retraction: 1, withdrawal: 1, removal: 1, partial_retraction: 1, retration: 1
};

// Crossref stamps each relation object with the provenance of the record. The
// live vocabulary is exactly two values, "publisher" and "retraction-watch"
// (probed against the API). Older stored events predate the field: absent means
// UNKNOWN, and an unknown source is never claimed as either one.
function relationSource(rel) {
  return (rel && rel.source) ? lower(rel.source) : null;
}

// Best-effort publisher retraction-class event from a Crossref record. Reads
// BOTH update-to AND updated-by and the full severe vocabulary. Returns
// { type, notice, via, source } or null. The source is read off the SAME
// relation object that matched; the title heuristic has no relation object at
// all, so it reports source: null.
//   update-to[i]  = a work THIS record updates, itself or another (noticeForAnother) -> this record IS the notice,
//                   so notice = this record's own DOI.
//   updated-by[i] = the notice that updated THIS record -> notice = that DOI.
// A work often carries both an expression of concern and the retraction that followed it,
// so the first marking wins over any concern, whichever comes first (1.9.6); a concern is
// reported only when nothing marks the work.
// A record whose update-to names another DOI carries that work's notice, and none on itself (1.9.7; before, a notice, and
// a Cochrane review that replaced a withdrawn version, read as retracted). Of 797 records carrying a retraction in
// update-to (2026-12-31), every retracted work named its own DOI there or had an updated-by, which still counts. Some
// publishers link the pair both ways round, so an updated-by from the very work a notice is about is left out when the
// title reads as a notice; one renamed "RETRACTED: ..." is read as before. Returns the other work's notice, or null.
var NOTICE_TITLE = /^[^A-Za-z]*(?:(?:statement|notice|note) of )?(?:retraction|withdrawal|removal|(?:editorial )?expression of concern)(?![a-z])/i;
function noticeForAnother(msg) {
  var title = String((msg && msg.title && msg.title[0]) || ""), self = msg && msg.DOI ? lower(msg.DOI) : null, xs = (msg && msg["update-to"]) || [];
  if (!self || bareTitle(title) !== title) { return null; }
  var out = null;
  for (var i = 0; i < xs.length; i++) {
    var t = lower((xs[i] && xs[i].type) || ""), d = xs[i] && xs[i].DOI ? lower(xs[i].DOI) : null;
    if (!d || d === self || !SEVERE_EVENTS[t]) { continue; }
    if (!out) { out = { type: t, doi: d, source: relationSource(xs[i]), titled: NOTICE_TITLE.test(title), dois: {} }; }
    else if (MARKED_EVENTS[t] && !MARKED_EVENTS[out.type]) { out.type = t; out.doi = d; out.source = relationSource(xs[i]); }
    out.dois[d] = 1;
  }
  return out;
}
var NOTICE_NOUNS = { withdrawal: "a withdrawal notice for", removal: "a removal notice for", partial_retraction: "a partial retraction notice for", expression_of_concern: "an expression of concern about" };
function noticeForLine(n) { return "carries " + (NOTICE_NOUNS[n.type] || "a retraction notice for") + " another work, " + n.doi; }
function crossrefPublisherEvent(msg) {
  if (!msg) { return null; }
  var self = msg.DOI ? lower(msg.DOI) : null;
  var concern = null;
  var forAnother = noticeForAnother(msg);
  var lists = ["update-to", "updated-by"];
  for (var l = 0; l < lists.length; l++) {
    var xs = msg[lists[l]] || [];
    for (var i = 0; i < xs.length; i++) {
      var x = xs[i] || {};
      var t = lower(x.type || "");
      if (!SEVERE_EVENTS[t]) { continue; }
      if (forAnother && (l === 0 ? x.DOI && lower(x.DOI) !== self : forAnother.titled && x.DOI && forAnother.dois[lower(x.DOI)])) { continue; }
      var notice = l === 0 ? self : (x.DOI ? lower(x.DOI) : null);
      var ev = { type: t, notice: notice, via: "crossref-relation", source: relationSource(x) };
      if (MARKED_EVENTS[t]) { return ev; }
      if (!concern) { concern = ev; }
    }
  }
  var titles = msg.title || [];
  for (var k = 0; k < titles.length; k++) {
    if (lower(titles[k]).indexOf("retracted:") === 0) { return { type: "retraction", notice: self, via: "crossref-title", source: null }; }
  }
  return concern;
}

// The ONE place the provenance wording lives. The /check page, the watchlist,
// the Word task pane, the extension popup and Overleaf all render THIS string,
// so the credit cannot drift between surfaces.
//   noun   <- the EVENT TYPE. An expression of concern is NOT a retraction, and
//             Retraction Watch's taxonomy rests on exactly that distinction.
//   credit <- the Crossref relation SOURCE. Vocabulary is exactly two values,
//             "publisher" and "retraction-watch" (probed live). An absent or
//             unrecognized source claims NOTHING and renders nothing.
function provenanceLine(pe) {
  var src = (pe && pe.source) ? lower(pe.source) : "";
  var credit;
  if (src === "retraction-watch") { credit = "record curated by Retraction Watch."; }
  else if (src === "publisher") { credit = "deposited by the publisher."; }
  else { return ""; }
  var t = (pe && pe.type) ? lower(pe.type) : "";
  var noun = (t === "expression_of_concern") ? "Expression of concern" : "Retraction notice";
  return noun + " via Crossref — " + credit;
}

// A marking's wording, ported from the served engine (check/v1.js 1.6.2): "by the publisher"
// only when the publisher deposited the notice. A notice Retraction Watch deposited names
// nobody in the label (the provenance line credits it); a marking with no source names
// nobody, and markingOrigin says where it came from.
var MARK_PHRASES = {
  retraction: "marked retracted", retration: "marked retracted", withdrawal: "withdrawn",
  removal: "removed", partial_retraction: "partially retracted",
  expression_of_concern: "flagged with an expression of concern"
};
function markingLabel(type, source) {
  var phrase = MARK_PHRASES[lower(type || "")] || "marked retracted";
  return phrase + (lower(source || "") === "publisher" ? " by the publisher" : "") + " (best-effort)";
}
function markedLabel(v) {
  var pe = v && v.publisherEvent;
  // the same for a marking OpenAlex carries beside a softer notice (1.9.6)
  if (v && (v.retractedVia === "pubmed" || (v.retractedVia === "openalex-flag" && pe && !MARKED_EVENTS[pe.type]))) { return markingLabel("retraction", null); }
  return markingLabel((pe && pe.type) ? pe.type : "retraction", pe ? pe.source : null);
}
function markingOrigin(v) {
  if (v && v.retracted === "marked" && v.retractedVia === "pubmed") { return "Marking from PubMed's record of this work, which lists it as a retracted publication."; }
  if (!v || v.retracted !== "marked" || provenanceLine(v.publisherEvent)) { return ""; }
  if (v.retractedVia === "openalex-flag") {
    return "Marking from OpenAlex's record of this work; " + (v.noRecord ? "Crossref holds no record of it."
      : (!v.recordRead && v.unanswered && v.unanswered.indexOf("Crossref") >= 0
        ? "Crossref " + (v.noticeWhy || "did not answer") + ", so its record could not be read for a notice." : "no retraction notice was found on its Crossref record."));
  }
  if (v.retractedVia === "crossref-title") { return "Marking read from the title of this work's Crossref record; no retraction notice is linked to it."; }
  return "Retraction notice via Crossref; the record does not say who deposited it.";
}

// How a source failed, as far as a browser can tell. A page is not told why a request died (a limit often reads as no
// answer at all), so only what it was told is said; nothing here waits against a clock, so never "took too long".
function silenceOf(status) {
  return status === 429 ? "is limiting requests right now" : (status >= 500 ? "returned an error" :
    (status === 200 ? "sent an answer that could not be read" : "did not answer"));
}
function listed(names) {
  return names.length < 2 ? names.join("") : names.slice(0, -1).join(", ") + " and " + names[names.length - 1];
}
// The sources a check is missing and what each did: "Crossref and DataCite returned an error", "OpenAlex sent an answer
// that could not be read and Crossref did not answer". only: a part of them.
function howFailed(v, only) {
  var names = (v && v.unanswered) || [], why = (v && v.unansweredWhy) || [], said = [], by = {};
  for (var i = 0; i < names.length; i++) {
    if (only && only.indexOf(names[i]) < 0) { continue; }
    var w = why[i] || "did not answer";
    if (!by[w]) { by[w] = []; said.push(w); }
    by[w].push(names[i]);
  }
  return listed(said.map(function (w) { return listed(by[w]) + " " + (by[w].length > 1 && w.indexOf("is ") === 0 ? "are " + w.slice(3) : w); }));
}
function unreadIn(v) { return ((v && v.unansweredWhy) || []).indexOf(silenceOf(200)) >= 0; }
// The line for a check that could not be made: the source first, by name (1.9.7).
function uncheckedLine(v) {
  var names = (v && v.unanswered) || [];
  if (v && v.doiCut && !names.length) { return "couldn't check: this DOI looks cut short, so compare it with the source"; }
  if (v && v.titleUnread && !names.length) { return "couldn't check: this DOI isn't registered, and the title couldn't be read from the reference to look for the work"; }
  if (!names.length) { return "couldn't check, try again later"; }
  return "couldn't check: " + howFailed(v) + ", so try again later";
}


// Fold a publisher event onto a verdict: always record publisherEvent{type,
// notice, source}; only the MARKED subset flips retracted to "marked". A soft
// class (expression_of_concern) leaves retracted as-is but still surfaces the
// event. A missing source stays null — readers must not infer "publisher".
function applyPublisherEvent(v, ev) {
  if (!ev) { return; }
  v.publisherEvent = { type: ev.type, notice: ev.notice || null, source: ev.source || null };
  if (MARKED_EVENTS[ev.type]) { v.retracted = "marked"; v.retractedVia = ev.via; }
}

function emptyVerdict(ref) {
  return {
    ref: ref,
    resolved: false,
    work: null,
    resolvedVia: null,
    weakMatch: false,
    matchScore: 0,
    titleMismatch: false,
    suggestion: null,
    unchecked: false,
    noMatch: false,
    doiAgency: null,
    doiUnregistered: false,
    refutations: 0,
    refutationSources: [],
    inGraph: false,
    graphEdges: 0,
    graphSigned: 0,
    graphInferred: 0,
    fredFailed: 0,
    fredSuccessful: 0,
    retracted: "unknown",
    retractedVia: null,
    publisherEvent: null,
    // Crossref did not answer for this work's record, where a retraction or other notice would stand (1.9.7)
    noticeOpen: false,
    // why (how Crossref failed); that it holds no record of the work; the other work its record carries a notice for
    noticeWhy: null,
    noRecord: false,
    noticeFor: null,
    // the note that the match is from another year than the one cited
    yearOff: null,
    // what Crossref holds at the cited journal, volume and page, when it was read (1.6.0)
    location: null,
    // the graph answered for a cited DOI no open database holds (1.9.6)
    graphAnswered: false,
    // the sources that left one of this reference's own lookups unanswered, after the
    // retry: "OpenAlex", "Crossref", "DataCite", "doi.org", "PubMed" (1.9.6)
    unanswered: [],
    // and how each of them failed, in the same order (1.9.7)
    unansweredWhy: [],
    // Crossref's own record of the DOI was read, so its notices were too
    recordRead: false,
    status: "does-not-resolve",
    notes: []
  };
}

// ---- the per-reference check ----------------------------------------------

// ---- PubMed IDs (port of the served engine 1.7.0) ----------------------------
// A PubMed ID the text carries ("PMID: 32109013", a PubMed address); a PMC ID is
// never read as one. Zotero's PubMed import writes "PMID: <id>" into an item's
// Extra field. Only the ID is sent to PubMed (NCBI E-utilities), 3 a second at
// most, one patient retry. The answers follow the served engine: PubMed holding
// the ID under the item's title resolves it (through its DOI when it has one);
// another paper or no record under the ID is never a clean resolve and never the
// hard negative; with no title match it is a no-match with pubmedNowhere set.
var PUBMED = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi";

function findPmid(text) {
  var s = String(text == null ? "" : text).replace(/[     ]/g, " ");
  var m = /(^|[^a-z0-9_])pmid\s*[:#]?\s*(\d{1,9})(?![a-z0-9_])/i.exec(s) ||
    /pubmed\.ncbi\.nlm\.nih\.gov\/(\d{1,9})(?![a-z0-9_])/i.exec(s) ||
    /ncbi\.nlm\.nih\.gov\/pubmed\/(\d{1,9})(?![a-z0-9_])/i.exec(s);
  if (!m) { return null; }
  var id = (m[2] || m[1]).replace(/^0+/, "");
  return id ? id : null;
}

var PUBMED_GAP_MS = 400;
var pubmedGate = Promise.resolve();
function pubmedGet(url) {
  function once() { return getJson(url); }
  var run = pubmedGate.then(once).then(function (r) {
    if (!lookupFailed(r)) { return r; }
    return new Promise(function (done) { setTimeout(done, r && r.__status === 429 ? 1500 : 700); }).then(once);
  });
  pubmedGate = run.then(function () {}, function () {}).then(function () {
    return new Promise(function (done) { setTimeout(done, PUBMED_GAP_MS); });
  });
  return run;
}

function pubmedLookup(pmid) {
  var url = PUBMED + "?db=pubmed&retmode=json&tool=citestamp&email=" + esc(MAILTO) + "&id=" + pmid;
  return pubmedGet(url).then(function (r) {
    var x = (r && r.__status === 200 && r.result) ? r.result[pmid] : null;
    if (!x || typeof x !== "object") { return { answered: false, record: null }; }
    if (x.error) { return { answered: /cannot get document summary/i.test(String(x.error)), record: null }; }
    var title = typeof x.title === "string" ? x.title.trim().replace(/^\[(.*)\]\.?$/, "$1").replace(/\.$/, "") : "";
    // every PubMed record has a title: one without is an empty answer (1.9.6)
    if (!title) { return { answered: false, record: null }; }
    var ids = Array.isArray(x.articleids) ? x.articleids : [];
    var doi = null;
    for (var i = 0; i < ids.length; i++) {
      var a = ids[i];
      if (a && a.idtype === "doi" && typeof a.value === "string" && /^10\.\d{4,9}\//.test(a.value.trim())) { doi = a.value.trim().toLowerCase(); break; }
    }
    var ym = /\b(1[89]|20)\d{2}\b/.exec(String(x.pubdate == null ? "" : x.pubdate));
    var types = Array.isArray(x.pubtype) ? x.pubtype : [];
    return {
      answered: true,
      record: {
        pmid: pmid,
        title: title || null,
        journal: (typeof x.source === "string" && x.source) ? x.source : null,
        year: ym ? parseInt(ym[0], 10) : null,
        doi: doi,
        retracted: types.some(function (t) { return String(t).toLowerCase() === "retracted publication"; })
      }
    };
  });
}

function pubmedTitleDisagrees(cited, recTitle) {
  if (!cited || !recTitle) { return false; }
  var A = {}, B = {}, na = 0, nb = 0, inter = 0;
  var ta = tokens(cited), tb = tokens(recTitle);
  for (var i = 0; i < ta.length; i++) { if (!A[ta[i]]) { A[ta[i]] = 1; na++; } }
  for (var j = 0; j < tb.length; j++) { if (!B[tb[j]]) { B[tb[j]] = 1; nb++; if (A[tb[j]]) { inter++; } } }
  if (na === 0 || nb === 0) { return false; }
  var small = na <= nb ? A : B, large = na <= nb ? B : A, ns = Math.min(na, nb);
  var inside = ns >= 3;
  for (var w in small) { if (Object.prototype.hasOwnProperty.call(small, w) && !large[w]) { inside = false; } }
  return inter / (na + nb - inter) < 0.4 && !inside;
}

function pubmedLine(rec) {
  var where = [rec.journal, rec.year].filter(function (x) { return !!x; }).join(" ");
  return '"' + (rec.title || "untitled") + '"' + (where ? " (" + where + ")" : "") + ", https://pubmed.ncbi.nlm.nih.gov/" + rec.pmid + "/";
}

function fromPubmedRecord(ref, rec, note) {
  var v = emptyVerdict(ref);
  v.resolved = true;
  v.resolvedVia = "pubmed";
  v.work = { id: "https://pubmed.ncbi.nlm.nih.gov/" + rec.pmid + "/", doi: null, title: rec.title, subtitle: null, year: rec.year, pmid: rec.pmid, journal: rec.journal };
  v.notes.push("PubMed returned the record of PMID " + rec.pmid + ": " + pubmedLine(rec) + (note ? "; " + note : ""));
  return v;
}

// The item's own DOI is what resolved, whatever DOI the record goes by.
function citedDoiResolved(v) {
  var via = v ? v.resolvedVia : null;
  return via === "openalex-doi" || via === "crossref-doi" || via === "datacite-doi" || via === "doi-registration";
}
// other: PubMed's record is of another paper than the one cited, so a retraction on it marks nothing here (1.9.7; before,
// a mistyped PubMed ID could mark the right paper retracted)
function finishPubmed(v, pm, other) {
  var rec = pm.record;
  if (!pm.answered) { v.unanswered.push("PubMed"); v.unansweredWhy.push(silenceOf(0)); }
  if (rec && rec.retracted && !other && v.retracted !== "marked") { v.retracted = "marked"; v.retractedVia = "pubmed"; }
  v.pubmed = { pmid: v.ref.pmid, answered: pm.answered, record: rec ? { title: rec.title, journal: rec.journal, year: rec.year, doi: rec.doi, retracted: rec.retracted } : null };
  v.status = deriveStatus(v);
  return v;
}

function checkPubmed(ref, opts) {
  var pmid = ref.pmid;
  var day = new Date().toISOString().slice(0, 10);
  var inner = Object.assign({}, opts, { pubmedDone: true });
  return pubmedLookup(pmid).then(function (pm) {
    var rec = pm.record;
    if (rec && !pubmedTitleDisagrees(ref.title, rec.title)) {
      var marked = rec.retracted ? "PubMed lists it as a retracted publication" : "";
      if (rec.doi) {
        // PubMed's DOI is no DOI the item cites: no title cross-check or corrected-DOI search on
        // it, and only a clean read of it stands (as the served engine 1.7.0 does)
        return checkOne(Object.assign({}, ref, { doi: rec.doi, title: null }), inner).then(function (d) {
          var via = d.resolvedVia;
          if (d.resolved && !d.weakMatch && !d.titleMismatch && (via === "openalex-doi" || via === "crossref-doi" || via === "datacite-doi")) {
            d.ref = ref;
            d.notes.unshift("PubMed's record of PMID " + pmid + " gives the DOI " + rec.doi + (marked ? "; " + marked : ""));
            return finishPubmed(d, pm);
          }
          var why = d.doiUnregistered
            ? "its DOI, " + rec.doi + ", is not registered with any DOI agency (doi.org)"
            : (d.resolved && via === "doi-registration")
              ? "its DOI, " + rec.doi + ", is registered with " + (d.doiAgency || "a DOI agency") + (d.unanswered.length
                ? ", but " + howFailed(d) + ", so the publisher's record was not read"
                : ", whose record is not in Crossref or DataCite")
              : "the DOI lookups did not answer for its DOI, " + rec.doi + ", so the publisher's record was not read";
          var p = fromPubmedRecord(ref, rec, why + (marked ? "; " + marked : ""));
          p.unanswered = d.unanswered;
          p.unansweredWhy = d.unansweredWhy;
          return finishPubmed(p, pm);
        });
      }
      return finishPubmed(fromPubmedRecord(ref, rec, marked || null), pm);
    }
    var said = rec ? "PubMed's record of PMID " + pmid + " is a different paper, " + pubmedLine(rec) : "PubMed holds no record under PMID " + pmid;
    if (!ref.title) {
      // nothing else to look up: never the hard negative
      var b = emptyVerdict(ref);
      if (pm.answered) {
        b.noMatch = true;
        b.pubmedNowhere = true;
        b.notes.push(said + " (checked " + day + "), and the item has no title to search. Check the PubMed ID");
      } else {
        b.unchecked = true;
        b.notes.push("PubMed did not answer for PMID " + pmid + ", and the item has no title to search");
      }
      return finishPubmed(b, pm, true);
    }
    return checkOne(ref, inner).then(function (v) {
      if (!pm.answered) {
        v.notes.push("PubMed did not answer for PMID " + pmid);
        return finishPubmed(v, pm);
      }
      if (v.resolved) {
        v.weakMatch = true;
        v.notes.unshift((rec ? "PubMed's record of PMID " + pmid + " is a different title, " + pubmedLine(rec)
          : "PubMed holds no record under PMID " + pmid + " (checked " + day + ")") +
          "; the item's title matches this work, so the PubMed ID is probably mistyped");
        return finishPubmed(v, pm, true);
      }
      if (v.status === "does-not-resolve") {
        // a title-only check never earns the hard negative (it needs a DOI no agency registered)
        v.noMatch = true;
      }
      v.pubmedNowhere = true;
      v.notes.unshift("the cited PubMed ID doesn't lead to this work: " + said + " (checked " + day + "). Check the PubMed ID");
      return finishPubmed(v, pm, true);
    });
  }).catch(function () {
    var v = emptyVerdict(ref);
    v.unchecked = true;
    v.notes.push("the check stopped on an error before it finished");
    v.status = deriveStatus(v);
    return v;
  });
}

// A DOI that no agency registered as it was read may be one that holds the very characters the reading left out:
// doi.org is asked for it as it was written, and a registered one is checked as such (1.7.4).
function checkOne(ref, opts) {
  if (!ref || !wordsTaken(ref.doiWritten, ref.doi)) { return checkWritten(ref, opts); }
  // a DOI can end in such a word itself, and what is left without it can be another work's: doi.org is asked first (1.9.7)
  return Promise.resolve().then(function () { return doiRegistration(ref.doiWritten, patientGet); }).catch(function () { return { failed: true }; }).then(function (ra) {
    var again = {};
    for (var k in ref) { if (Object.prototype.hasOwnProperty.call(ref, k)) { again[k] = ref[k]; } }
    if (ra.agency) { again.doi = ref.doiWritten; }
    again.doiWritten = null;
    return checkWritten(again, opts).then(function (v) {
      if (!ra.failed) { return v; }
      if (!v.resolved) { return writtenUnread(v, ref); }
      v.weakMatch = true;
      v.notes.push("doi.org did not answer for the DOI as it is written, " + ref.doiWritten + ", so confirm this is the work meant");
      v.status = deriveStatus(v);
      return v;
    });
  });
}
function checkWritten(ref, opts) {
  return checkAsRead(ref, opts).then(function (v) {
    if (!v.doiUnregistered || !ref.doi || !ref.doiWritten || ref.doiWritten === lower(ref.doi)) { return v; }
    return Promise.resolve().then(function () { return doiRegistration(ref.doiWritten, patientGet); }).then(function (ra) {
      if (ra.unregistered) { return v; }
      if (ra.agency) {
        var again = {};
        for (var k in ref) { if (Object.prototype.hasOwnProperty.call(ref, k)) { again[k] = ref[k]; } }
        again.doi = ref.doiWritten;
        again.doiWritten = null;
        return checkAsRead(again, opts);
      }
      return writtenUnread(v, ref);
    }).catch(function () { return writtenUnread(v, ref); });
  });
}
// a title match already offered stands, with what was left unread beside it
function writtenUnread(v, ref) {
  v.unchecked = true;
  if (v.unanswered.indexOf("doi.org") < 0) { v.unanswered.push("doi.org"); v.unansweredWhy.push(silenceOf(0)); }
  v.notes.push("doi.org did not answer for the DOI as it is written, " + ref.doiWritten + (v.resolved ? "" : "; nothing is concluded; try again later"));
  v.status = deriveStatus(v);
  return v;
}

function checkAsRead(ref, opts) {
  opts = opts || {};
  // a PubMed ID with no DOI is read at PubMed first (1.5.2)
  if (ref && !ref.doi && ref.pmid && !opts.pubmedDone) { return checkPubmed(ref, opts); }
  var site = opts.site || SITE;
  // no address unless the caller passes one (1.7.2): the public pool, paced
  var mailto = opts.mailto || "";
  var v = emptyVerdict(ref);
  // the graph answer already fetched for a DOI no open database had; a
  // registered DOI that settles as resolved reuses it rather than asking twice
  var unfoundGraph = null;
  // where the notes of an unregistered DOI's title search begin (-1 = none ran)
  var titleNotesFrom = -1;
  function gap(source, status) {
    if (v.unanswered.indexOf(source) < 0) { v.unanswered.push(source); v.unansweredWhy.push(silenceOf(status)); }
  }
  function silent(source) { return v.unanswered.indexOf(source) >= 0; }
  // Crossref's record for a DOI, or null: it holds none (a 404), or it gave no answer
  function crossrefRecord(cr) {
    if (cr && cr.__status === 200 && crossrefHolds(cr.message)) { return cr.message; }
    if (!cr || cr.__status !== 404) { gap("Crossref", cr && cr.__status); }
    return null;
  }
  // notes for lookups left open that a verdict so far doesn't mention
  function sayMissed(texts, tail) {
    for (var i = 0; i < texts.length; i++) {
      if (v.notes.join(" ").indexOf(texts[i]) < 0) { v.notes.push(texts[i] + tail); }
    }
  }

  function refutationsStep() {
    // The unattended monitor path (opts.noGraph) MUST NOT touch our graph
    // endpoint; has-refutations is surfaced only in an interactive check.
    if (opts.noGraph) { return Promise.resolve(); }
    var recordId = v.work && v.work.doi ? doiUrl(v.work.doi) : null;
    if (!recordId) { return Promise.resolve(); }
    // signed edges hang on the DOI people cite; the record's own is asked only when the graph has nothing under that one
    var cited = ref.doi && citedDoiResolved(v) ? doiUrl(lower(ref.doi)) : null;
    var canonId = cited || recordId;
    var alt = cited && lower(cited) !== lower(recordId) ? recordId : null;
    var reuse = !!(unfoundGraph && ref.doi && lower(canonId) === lower(doiUrl(ref.doi)));
    if (reuse) { v.graphSigned = 0; v.graphInferred = 0; }
    var silentUnderCited = false;
    return (reuse ? Promise.resolve(unfoundGraph) : graphFor(site, canonId)).then(function (g) {
      // no answer under the cited DOI stays open, whatever the record's own DOI has
      silentUnderCited = !!alt && !(g && (g.__status === 404 || (g.__status === 200 && Array.isArray(g.edges))));
      if (!alt || (g && g.__status !== 404 && g.edges && g.edges.length)) { return g; }
      canonId = alt;
      return graphFor(site, alt);
    }).then(function (g) {
      // asked, and no answer: no refutations is not the same as none recorded
      v.graphOpen = silentUnderCited || !g || (g.__status !== 404 && !(g.__status === 200 && Array.isArray(g.edges)));
      if (!g || g.__status === 404 || !g.edges) { return; }
      var target = g.id || canonId;
      var srcs = [];
      for (var i = 0; i < g.edges.length; i++) {
        var e = g.edges[i];
        if (e.tier === "asserted") { v.graphSigned++; } else { v.graphInferred++; }
        if (e.predicate === "refutes" && e.object === target && e.tier === "asserted") {
          srcs.push(e.attribution);
        }
        // Typed replication outcomes (FORRT Replication Database) ride the
        // inferred tier under their own attribution. Their counters stay
        // separate: they are never folded into the signed refutation count.
        if (e.object === target && e.attribution === "forrt-fred") {
          if (e.predicate === "refutes") { v.fredFailed++; }
          else if (e.predicate === "supports") { v.fredSuccessful++; }
        }
      }
      v.refutations = srcs.length;
      v.refutationSources = srcs;
    });
  }

  function readNotices(m) {
    var ev = crossrefPublisherEvent(m), other = ev ? null : noticeForAnother(m);
    v.noticeFor = other ? { type: other.type, doi: other.doi, source: other.source, titled: other.titled } : null;
    // OpenAlex can flag the notice for the work it retracts
    if (other && other.titled && v.retractedVia === "openalex-flag") { v.retracted = "clear"; v.retractedVia = null; }
    if (ev) { applyPublisherEvent(v, ev); }
    else if (v.retracted !== "marked") { v.retracted = "clear"; }
  }
  var noticeAsked = false;
  function retractionFromCrossref(doi) {
    noticeAsked = lower(doi);
    return crossrefByDoi(doi, mailto).then(function (cr) {
      var m = crossrefRecord(cr);
      // Crossref holds none (another agency's DOI): nothing was missed there
      v.noRecord = !m && !!cr && cr.__status === 404;
      v.noticeWhy = m || v.noRecord ? null : silenceOf(cr && cr.__status);
      if (m) {
        v.recordRead = true;
        // the same record carries the subtitle OpenAlex leaves out; the
        // DOI-title cross-check reads it (no extra call)
        var crDoi = lower(m.DOI);
        if (v.work && !v.work.subtitle && v.work.doi && lower(v.work.doi) === crDoi) {
          v.work.subtitle = crossrefSubtitle(m);
        }
        // and the authors, years, type and container the item is read against (1.7.0)
        if (v.work && v.work.doi && lower(v.work.doi) === crDoi) { addCrossrefRecord(v.work, m); }
        readNotices(m);
      }
    });
  }

  // Every work a verdict names is read at Crossref for a notice, however it was found (1.9.7). A title that matched in
  // another year, a title of two words and a close title in the cited issue were named without that read, so a retracted
  // one read as a plain confirm; and a record that did not answer was passed over in silence.
  function noticeStep() {
    var w = v.work, via = v.resolvedVia;
    if (!v.resolved || !w || !w.doi || via === "datacite-doi" || via === "datacite-title" || via === "doi-registration") { return Promise.resolve(); }
    if (v.twins && !v.twinsBeside) { return twinNotices(v.twins); }
    if (w.is_retracted && !v.noticeFor && v.retracted !== "marked") { v.retracted = "marked"; v.retractedVia = "openalex-flag"; }
    // (asked for under the DOI as cited, and Crossref has none: the record's own DOI can be another)
    return (v.recordRead || (noticeAsked && !(v.noRecord && noticeAsked !== lower(w.doi))) ? Promise.resolve() : retractionFromCrossref(w.doi)).then(followNotice).then(function () {
      v.noticeOpen = !v.recordRead && !v.noRecord && v.retracted !== "marked";
      // still on a notice, for a reference that cites the work it is about (its Crossref record was not read, or links none)
      if (!v.weakMatch && ref.title && (via === "openalex-title" || via === "crossref-title") && NOTICE_TITLE.test(v.work.title || "") && !NOTICE_TITLE.test(ref.title)) {
        v.weakMatch = true;
        v.notes.push("the record that matched is a notice about a work with this title, so look that work up before citing it");
      }
      return v.twins ? twinNotices(v.twins) : null;
    });
  }
  // A title search can hold a retraction notice and not the paper it is about ("Retraction Note: X" for X). A reference that
  // cites X means the paper, so the paper is read and named, with its notice (1.9.7). Where the two share one title and
  // nothing says "notice" (a review that replaced a withdrawn version), the year decides, and a tie is confirmed.
  function followNotice() {
    var n = v.noticeFor, from = v.work, at = from && from.doi;
    if (!n || !MARKED_EVENTS[n.type] || !ref.title || NOTICE_TITLE.test(ref.title) || (v.resolvedVia !== "openalex-title" && v.resolvedVia !== "crossref-title")) { return null; }
    return crossrefByDoi(n.doi, mailto).then(function (cr) {
      var m = crossrefRecord(cr), c = m ? candsFromCrossref([m])[0] : null, cited = ref.citedYear != null ? ref.citedYear : (ref.year || null);
      if (!c && n.titled) {
        v.weakMatch = true;
        v.notes.push(at + " is a notice about " + n.doi + ", whose own record was not read, so confirm which one is meant");
      }
      if (!c || scoreAmong(ref.title, formsOf(c)) < 0.7) { return; }
      function gapOf(y) { return cited && y ? Math.abs(y - cited) : 0; }
      var far = gapOf(c.publication_year), tie = !n.titled && far === gapOf(from.year);
      if (!n.titled && far > gapOf(from.year)) { return; }
      v.work = workFromOpenAlex(c);
      addCrossrefRecord(v.work, m);
      v.recordRead = true;
      v.noticeFor = null;
      var ev = crossrefPublisherEvent(m);
      applyPublisherEvent(v, ev && MARKED_EVENTS[ev.type] ? ev : { type: n.type, notice: at, via: "crossref-relation", source: n.source });
      if (v.yearOff) {
        v.notes = v.notes.filter(function (x) { return x !== v.yearOff; });
        v.yearOff = null;
        v.weakMatch = far > 1;
        if (far > 1) { v.notes.push(yearNote(v.work.doi, v.work.year, cited)); }
      }
      if (tie) {
        v.weakMatch = true;
        v.notes.push(at + " has the same title and carries the notice for " + v.work.doi + ", so confirm which one is meant");
      }
    });
  }
  // Several works share the cited title and which one is meant is not known: a notice is said of the one that carries it,
  // and marks no verdict.
  function twinNotices(list) {
    return Promise.all(list.map(function (d) { return crossrefByDoi(d.doi, mailto); })).then(function (all) {
      for (var i = 0; i < all.length; i++) {
        var cr = all[i];
        if (cr && cr.__status === 404 && !list[i].retracted) { continue; }
        var m = crossrefRecord(cr);
        var ev = m ? crossrefPublisherEvent(m) : null;
        var named = list[i].doi + (v.twinsBeside ? ", which has the same title, is " : " is ");
        if (ev) { v.notes.push(named + markingLabel(ev.type, ev.source)); }
        else if (m && noticeForAnother(m)) { v.notes.push(list[i].doi + " " + noticeForLine(noticeForAnother(m))); }
        else if (list[i].retracted) { v.notes.push(named + markingLabel("retraction", null)); }
        else if (!m) { v.noticeOpen = true; v.noticeWhy = silenceOf(cr && cr.__status); }
      }
    });
  }
  // score one search source's candidate list against the cited title and
  // apply the acceptance gates. Fills v and returns a follow-up promise when
  // a gate clears; returns null when nothing was acceptable. strict mode
  // (the Crossref bibliographic fallback) only grants a clean resolve on
  // EXACT normalized-title equality and raises the weak floor to 0.5 — tuned
  // 2026-07-07 against live query.bibliographic relevance, which returns
  // high-token-overlap DIFFERENT works (probe: the query "Attention Is All
  // You Need" came back "Is Attention All You Need?" at token overlap 1.0).
  // The OpenAlex gates are unchanged.
  var suggestionScore = 0;
  function yearNote(name, year, cited) {
    return "the title matches " + name + ", published " + year + ", but the item says " + cited + "; confirm it is the work meant";
  }
  function settleTitle(results, via, strict) {
    var citedYear = ref.citedYear != null ? ref.citedYear : (ref.year || null);
    function yearGap(c) { return c && citedYear && c.publication_year ? Math.abs(c.publication_year - citedYear) : 0; }
    // the works of a list under the very same title, each DOI once, but the one named
    function sameTitled(all, but) {
      var list = [], had = {};
      for (var b = 0; b < all.length; b++) {
        var bd = all[b].doi ? lower(stripDoiPrefix(all[b].doi)) : null;
        if (!bd || bd === but || had[bd] || !exactAmong(ref.title, formsOf(all[b]))) { continue; }
        had[bd] = 1;
        list.push({ doi: bd, year: all[b].publication_year || null, retracted: all[b].is_retracted === true, cand: all[b] });
      }
      return list;
    }
    var best = null;
    var bestScore = 0;
    var bestExact = false;
    var bestContain = null;
    var bestContainScore = 0;
    for (var i = 0; i < results.length; i++) {
      var cand = results[i];
      // a candidate's title alone, and with its subtitle (engine 1.6.5)
      var candForms = formsOf(cand);
      var sc = scoreAmong(ref.title, candForms), ex = exactAmong(ref.title, candForms);
      if (sc > 0 && (!best || (ex && !bestExact) ||
          (ex === bestExact && (sc > bestScore || (sc === bestScore && yearGap(cand) < yearGap(best)))))) { bestScore = sc; best = cand; bestExact = ex; }
      var cn = containAmong(ref.title, candForms);
      if (cn > bestContainScore) { bestContainScore = cn; bestContain = cand; }
    }
    var rounded = Math.round(bestScore * 100) / 100;
    if (rounded > v.matchScore) { v.matchScore = rounded; }
    var exact = bestExact;
    // The two weak gates below found a CANDIDATE, not the work: it goes in
    // v.suggestion ("Closest match: ..." in the pane) and v.work stays null, so
    // the pane never shows it as the matched record and the graph step reads
    // nothing off it (engine 1.6.5).
    function closestOnly(c) {
      var w = workFromOpenAlex(c);
      v.work = null;
      v.suggestion = w ? { title: w.title, year: w.year, doi: w.doi } : null;
    }
    if (best && (strict ? exact : (exact || bestScore >= 0.7))) {
      v.resolved = true;
      v.resolvedVia = via;
      v.suggestion = null;
      v.work = workFromOpenAlex(best);
      var named = v.work && v.work.doi ? v.work.doi : "a work";
      if (yearGap(best) > 1) {
        v.weakMatch = true;
        v.twins = sameTitled(results, v.work && v.work.doi).slice(0, 2);
        v.twinsBeside = true;
        v.yearOff = yearNote(named, best.publication_year, citedYear);
        v.notes.push(v.yearOff);
        return Promise.resolve();
      }
      var twins = exact ? sameTitled(results, null).filter(function (x) { return yearGap(x.cand) === yearGap(best); }) : [];
      if (twins.length > 1) {
        twins.sort(function (x, y) { return (x.year || 9999) - (y.year || 9999); });
        v.twins = twins.slice(0, 3);
        v.weakMatch = true;
        v.work = workFromOpenAlex(twins[0].cand);
        v.notes.push("several works share this exact title (" + v.twins.map(function (x) { return x.doi + (x.year ? " (" + x.year + ")" : ""); }).join(", ") + "); confirm which one is meant");
        return Promise.resolve();
      }
      if (!citedYear && contentTokens(ref.title).length <= 2) {
        v.weakMatch = true;
        v.notes.push("a title this short is shared by many works and the item gives no year; confirm " + named + " is the work meant");
        return Promise.resolve();
      }
      if (v.work && v.work.is_retracted) { v.retracted = "marked"; v.retractedVia = "openalex-flag"; }
      if (v.work && v.work.doi) { return retractionFromCrossref(v.work.doi); }
      return Promise.resolve();
    }
    if (best && bestScore >= (strict ? 0.5 : 0.4)) {
      v.resolved = true;
      v.resolvedVia = via;
      v.weakMatch = true;
      closestOnly(best);
      v.notes.push("closest open match is weak — confirm this is the work you meant");
      return Promise.resolve();
    }
    if (bestContain && bestContainScore >= 1 && contentTokens(ref.title).length >= 2) {
      // All query content tokens present in a longer candidate — WEAK,
      // never a clean resolve (kept in sync with the served client scripts on citestamp.com).
      v.resolved = true;
      v.resolvedVia = via;
      v.weakMatch = true;
      closestOnly(bestContain);
      v.matchScore = Math.round(bestContainScore * 100) / 100;
      v.notes.push("your title looks like a shorter form of a longer work — confirm this is the one you meant");
      return Promise.resolve();
    }
    // nothing cleared a gate — keep the closest candidate so a flag stays
    // actionable ("closest match: ..." in the renderers)
    if (best && bestScore > 0 && bestScore > suggestionScore) {
      var sug = workFromOpenAlex(best);
      if (sug) {
        suggestionScore = bestScore;
        v.suggestion = { title: sug.title, year: sug.year, doi: sug.doi };
      }
    }
    return null;
  }

  // Title search: OpenAlex first, then the Crossref bibliographic fallback
  // under the stricter gates. Fills v when a gate clears and resolves to
  // which sources ANSWERED, so the caller can tell a search result from an
  // outage, and to what was missed: the lookups a miss would rest on that gave no
  // answer. forMiss: a miss here would be the hard negative (an unregistered DOI), so
  // when OpenAlex is silent DataCite's search is asked in its place (1.9.6): Crossref
  // and DataCite are the two searches the server's not-found rests on, and OpenAlex's
  // allowance without a key, about 100 searches a day, is shared by a whole connection.
  function titleSearch(forMiss) {
    var t = { oaAnswered: false, crAnswered: false, dcAnswered: false, missed: [] };
    return openalexSearch(ref.title, mailto).then(function (oa) {
      // an out-of-budget OpenAlex answers 429 OR 200 with an error body (no
      // results array). Neither is an empty result set — treat both as the
      // source not answering.
      var oaList = readList(oa, oa && oa.results, openalexHolds);
      titledList(oaList, oaList.items.filter(function (w) { return !!(w.title || w.display_name); }));
      t.oaAnswered = oaList.whole; // named as searched only when all of its answer could be read
      if (!oaList.whole) { gap("OpenAlex", oaList.status); }
      var settled = oaList.answered ? settleTitle(oaList.items, "openalex-title", false) : null;
      if (settled) { return settled.then(function () { return t; }); }
      // OpenAlex did not settle it (unavailable, or nothing cleared a gate)
      // — fall back to Crossref bibliographic search under stricter gates.
      return crossrefSearch(ref.title, mailto, gatedGet).then(function (cs) {
        var crList = readList(cs, cs && cs.message && cs.message.items, crossrefHolds);
        titledList(crList, candsFromCrossref(crList.items));
        t.crAnswered = crList.answered;
        if (!crList.whole) { gap("Crossref", crList.status); t.missed.push(gapText("Crossref's search", crList)); }
        var settled2 = crList.answered ? settleTitle(candsFromCrossref(crList.items), "crossref-title", true) : null;
        if (settled2) { return settled2.then(function () { return t; }); }
        if (!forMiss || oaList.whole) { return t; }
        return dataciteTitleSearch(ref.title, ref.citedYear != null ? ref.citedYear : (ref.year || null), patientGet).then(function (dc) {
          var dcList = readList(dc, dc && dc.data, dataciteHolds);
          titledList(dcList, candsFromDataCite(dcList.items));
          t.dcAnswered = dcList.answered;
          if (!dcList.whole) {
            gap("DataCite");
            t.missed.push(gapText("OpenAlex's search", oaList));
            t.missed.push(gapText("DataCite's search", dcList));
          }
          var settled3 = dcList.answered ? settleTitle(candsFromDataCite(dcList.items), "datacite-title", true) : null;
          return settled3 ? settled3.then(function () { return t; }) : t;
        });
      });
    });
  }

  // Which title searches answered, as words: "OpenAlex or Crossref" in the
  // default mode, "Crossref or DataCite" in registry mode.
  function searchedNames(t) {
    var names = [];
    if (t.oaAnswered) { names.push("OpenAlex"); }
    if (t.crAnswered) { names.push("Crossref"); }
    if (t.dcAnswered) { names.push("DataCite"); }
    return names.join(" or ");
  }

  function anyAnswered(t) {
    return !!(t.oaAnswered || t.crAnswered || t.dcAnswered);
  }

  // OpenAlex, Crossref and DataCite all missed this DOI. That is not the DOI
  // system's answer: mEDRA, JaLC, CNKI, KISTI and the other agencies register
  // DOIs none of the three carries. doi.org decides, and only a DOI that NO
  // agency registered can earn the hard negative.
  function settleUnfoundDoi(ra) {
    var agency = ra.agency || null;
    var la = lower(agency || "");
    var agencyDown = !!agency && ((la === "crossref" && crDown) || (la === "datacite" && dcDown));
    if (ra.failed) { gap("doi.org"); }
    if (ra.failed || agencyDown) {
      // Not known whether this DOI is registered, or registered where we
      // could not read it: a lookup that did not answer must never read as
      // does-not-resolve.
      v.unchecked = true;
      v.notes.push(agencyDown
        ? "this DOI is registered with " + agency + ", but " + (howFailed(v, [agency]) || agency + " did not answer") + ", so its record could not be read"
        : (howFailed(v) || "the DOI lookup services did not answer") + ", so it is not known whether this DOI is registered");
      return Promise.resolve();
    }
    if (agency) {
      // A registered DOI whose record none of our sources carries. Not a
      // negative, and not a clean resolve either: there is no record to
      // cross-check the cited title or a retraction against, so it counts as
      // uncertain, is never exported, and never enrols in a watchlist.
      v.resolved = true;
      v.resolvedVia = "doi-registration";
      v.weakMatch = true;
      v.doiAgency = agency;
      v.work = { id: doiUrl(lower(ref.doi)), doi: lower(ref.doi), title: null, year: null, is_retracted: false };
      // only a database that answered is said not to have it
      var asked = ["OpenAlex", "Crossref", "DataCite"];
      var has = [];
      for (var ai = 0; ai < asked.length; ai++) { if (!silent(asked[ai])) { has.push(asked[ai]); } }
      v.notes.push("this DOI is registered with " + agency + ", but " + (has.length
        ? "its record is not in the databases CiteStamp reads (" + has.join(", ") + ")"
        : "none of the databases CiteStamp reads answered") + " — open the DOI to confirm it is the work you meant");
      if (has.length && has.length < asked.length) { v.notes.push(v.unanswered.join(" and ") + " did not answer for this check"); }
      return Promise.resolve();
    }
    // doi.org: no DOI agency has registered this DOI.
    v.doiUnregistered = true;
    var where = "not registered with any DOI agency (doi.org)";
    var on = " (checked " + new Date().toISOString().slice(0, 10) + ")";
    // Every lookup the hard negative rests on has to have been answered (1.9.6, the
    // server's rule): one left open is a check that could not be made.
    var open = [];
    if (crDown) { open.push("Crossref's lookup of the DOI " + (howFailed(v, ["Crossref"]).indexOf("sent an") > 0 ? "could not be read" : "did not answer")); }
    if (dcDown) { open.push("DataCite's lookup of the DOI " + (howFailed(v, ["DataCite"]).indexOf("sent an") > 0 ? "could not be read" : "did not answer")); }
    function settleOpen(more) {
      if (!open.length && !more) { return; }
      v.unchecked = true;
      sayMissed(open, "");
      v.notes.push("nothing is concluded; try again later");
    }
    if (!ref.title && ref.doi.charAt(ref.doi.length - 1) === "-") {
      v.unchecked = true;
      v.doiCut = true;
      v.notes.push("this DOI is " + where + ", and it ends in a hyphen, as if cut where a line broke, so nothing is concluded" + on);
      return Promise.resolve();
    }
    if (!ref.title) {
      v.notes.push("this DOI is " + where + ", and the reference has no title to search" + on);
      settleOpen(false);
      return Promise.resolve();
    }
    // A real paper cited with a mistyped DOI is the commonest slip of all:
    // search the cited title before giving the negative.
    var before = v.notes.length;
    titleNotesFrom = before;
    return titleSearch(true).then(function (t) {
      if (v.resolved) {
        // the title found the work; the cited DOI is still wrong, so this is
        // never a clean resolve
        v.weakMatch = true;
        // (or the match is only a closest candidate, v.work null since 1.6.5:
        // never say the cited title "matches" it)
        if (v.notes.length > before) {
          // the title gate already said what matched (another year, several
          // twins, a weak match): lead with the DOI, do not repeat the match
          v.notes.splice(before, 0, "the cited DOI is " + where);
        } else {
          v.notes.push("the cited DOI is " + where + "; the cited title matches " +
            (v.work && v.work.doi ? v.work.doi : "a work in the open record") + " — check the DOI");
        }
        sayMissed(t.missed, "");
        return;
      }
      // nothing matched the title: read the cited issue when the citation names it (1.8.0)
      return issueRead().then(function (iss) {
        var f = iss ? iss.finding : null;
        var missed = t.missed.concat(iss && iss.missed ? [iss.missed] : []);
        if (iss && iss.here) {
          v.resolved = true;
          v.resolvedVia = "crossref-issue";
          v.twins = null;
          v.weakMatch = true;
          v.suggestion = null;
          v.work = workFromOpenAlex(iss.here);
          v.notes.push("the cited DOI is " + where + "; the cited title is in " + issuePlace(f) + " in Crossref as " +
            iss.here.doi + ", so the DOI is probably mistyped");
          sayMissed(missed, "");
          return retractionFromCrossref(iss.here.doi);
        }
        if (iss && iss.close) {
          var cw = workFromOpenAlex(iss.close);
          v.resolved = true;
          v.resolvedVia = "crossref-issue";
          v.twins = null;
          v.weakMatch = true;
          v.work = null;
          v.suggestion = cw ? { title: cw.title, year: cw.year, doi: cw.doi } : null;
          v.notes.push("the cited DOI is " + where + "; on page " + loc.first_page + " of " + issuePlace(f) + ", Crossref has " +
            iss.close.doi + ", whose title is close to the cited one, so the DOI may be mistyped; confirm it is the work meant");
          sayMissed(missed, "");
          return;
        }
        if (!anyAnswered(t)) {
          v.notes.push("this DOI is " + where + "; the title search did not answer, so no corrected DOI could be looked up" + on);
          // that sentence covers the searches; the issue's read is said on its own
          sayMissed(iss && iss.missed ? [iss.missed] : [], ", so a corrected DOI there may have been missed");
        } else {
          v.notes.push("this DOI is " + where + ", and the cited title has no confident match in " + searchedNames(t) + on);
          sayMissed(missed, ", so a corrected DOI there may have been missed");
        }
        var clause = issueClause(f);
        if (clause) { v.notes.push(clause); }
        settleOpen(missed.length > 0 || !anyAnswered(t));
      });
    });
  }

  // The cited issue (1.6.0, from the engine's 1.8.0): the item's journal, volume, issue and
  // pages (ref.loc, built by the plugin), read only after the title search found no clean match.
  // a Zotero item's raw is its title, never a citation: only the fields-built location counts
  var loc = ref.loc || null;
  function issueRead() {
    if (!loc || !ref.title) { return Promise.resolve(null); }
    return lookupIssue(loc, ref, mailto).then(function (iss) {
      if (iss && iss.finding && iss.finding.answered) { v.location = iss.finding; }
      if (iss && iss.missed) { gap("Crossref", iss.status); }
      return iss;
    });
  }

  // A resolved record read against the item (1.7.0, engine 1.9.0). The item's
  // creators, year and type come from the plugin (ref.authors, ref.citedYear,
  // ref.itemType); a reference parsed from text is read the engine's way.
  function readRecord() {
    var w = v.work;
    var bib = String(ref.raw || "").charAt(0) === "@";
    var span = null;
    if (ref.authors && ref.authors.length) {
      span = [];
      for (var a = 0; a < ref.authors.length; a++) { span = span.concat(nameWords(ref.authors[a])); }
      if (span.length === 0) { span = null; }
    } else if (!bib) {
      span = authorSpan(ref.raw, ref.title);
    }
    var lead = ref.authors && ref.authors.length ? String(ref.authors[0] || "") : "";
    var cited = ref.citedYear != null ? ref.citedYear : (ref.year || null);
    var via = v.resolvedVia;
    if (ref.doi && (via === "openalex-doi" || via === "crossref-doi" || via === "datacite-doi")) {
      var clauses = [];
      if (ref.title && !w.title) { clauses.push("that record has no title to compare with the cited one"); }
      else if (ref.title && v.titleApart) {
        var said = (ref.authors && ref.authors.length ? ref.authors.join(" ") : String(ref.raw || "")) + " " + (cited || "");
        if (!namesAndYearIn(said, w)) { clauses.push("that title is in another alphabet, so it could not be compared with the cited one"); }
      }
      else if (ref.title && !namesTitle(ref.title, formsOf(w))) { clauses.push("the cited title differs slightly from it"); }
      if (yearsDisagree(cited, w)) { clauses.push("the record gives the year " + w.year + " and the citation " + cited); }
      var other = otherAuthors(span, w.authors);
      if (other) { clauses.push("none of the cited authors is among the record's (" + namesLine(other) + ")"); }
      else if (lead && !v.titleApart && notAmong(lead, w)) { clauses.push("the first cited author, " + lead + ", isn't among the record's (" + namesLine(w.authors) + ")"); }
      if (clauses.length) {
        v.weakMatch = true;
        var named = w.title ? String.fromCharCode(34) + collapseSpaces(stripTags(bareTitle(w.title))) + String.fromCharCode(34) : (w.doi || "the record");
        v.notes.push("the DOI is registered to " + named + ", but " + clauses.join("; ") + "; confirm it is the work meant");
      }
      return;
    }
    if (ref.doi || v.weakMatch || (via !== "openalex-title" && via !== "crossref-title")) { return; }
    var book = ref.itemType ? ref.itemType === "book" : (!bib && readsAsBook(ref.raw, loc));
    if (book && w.type && notABook(w.type)) {
      var kind = lower(w.type).indexOf("journal") >= 0
        ? "a journal item" + (w.container ? " in " + w.container : "")
        : "a record that is not a book";
      v.notes.push("the cited title matches " + (w.doi || "a work") + ", " + kind +
        ", but the reference reads as a book, so that record may be a review or a listing of it; confirm it is the work meant");
      v.weakMatch = true;
      v.suggestion = { title: w.title, year: w.year, doi: w.doi };
      v.work = null;
      v.retracted = "unknown";
      v.retractedVia = null;
      v.publisherEvent = null;
      return;
    }
    var other2 = otherAuthors(span, w.authors);
    if (other2) {
      v.weakMatch = true;
      v.notes.push("the cited title matches " + (w.doi || "a work") + ", but none of the cited authors is among its authors (" +
        namesLine(other2) + "); confirm it is the work meant");
    } else if (lead && notAmong(lead, w)) {
      v.weakMatch = true;
      v.notes.push("the cited title matches " + (w.doi || "a work") + ", but the first cited author, " + lead + ", isn't among its authors (" +
        namesLine(w.authors) + "); confirm it is the work meant");
    }
  }

  var crDown = false;
  var dcDown = false;
  var resolveStep;
  if (ref.doi) {
    resolveStep = openalexByDoi(ref.doi, mailto).then(function (oa) {
      if (oa && oa.__status === 200 && oa.id) {
        v.resolved = true;
        v.resolvedVia = "openalex-doi";
        v.work = workFromOpenAlex(oa);
        if (v.work && v.work.is_retracted) { v.retracted = "marked"; v.retractedVia = "openalex-flag"; }
        return retractionFromCrossref(ref.doi);
      }
      if (!oa || oa.__status !== 404) { gap("OpenAlex", oa && oa.__status); }
      return crossrefByDoi(ref.doi, mailto).then(function (cr) {
        var m = crossrefRecord(cr);
        crDown = !m && !(cr && cr.__status === 404);
        if (m) {
          v.resolved = true;
          v.resolvedVia = "crossref-doi";
          v.work = {
            id: doiUrl(lower(m.DOI)),
            doi: lower(m.DOI),
            title: (m.title && m.title[0]) || null,
            subtitle: crossrefSubtitle(m),
            year: (m.issued && m.issued["date-parts"] && m.issued["date-parts"][0] && m.issued["date-parts"][0][0]) || null,
            is_retracted: false
          };
          addCrossrefRecord(v.work, m);
          v.recordRead = true;
          readNotices(m);
          return;
        }
        // OpenAlex and Crossref both missed. Many data + preprint repositories
        // (Zenodo, Dryad, figshare) register their DOIs with DataCite instead,
        // and citation databases do not index them. Try DataCite before giving up.
        return dataciteByDoi(ref.doi).then(function (dc) {
          var held = !!(dc && dc.__status === 200) && dataciteHolds(dc.data) && dataciteDoi(dc.data) === lower(ref.doi);
          dcDown = !held && !(dc && dc.__status === 404);
          if (dcDown) { gap("DataCite", dc && dc.__status); }
          if (held) {
            v.resolved = true;
            v.resolvedVia = "datacite-doi";
            v.work = workFromDataCite(dc.data, ref.doi);
            v.notes.push("found via DataCite — this looks like a data or preprint repository deposit (for example Zenodo), which citation databases may not index");
            return;
          }
          // None of the open databases had it. Before reporting it as unfound,
          // check whether CiteStamp's own citation graph knows the identifier —
          // it may carry depositor-declared references the indexes do not. The
          // unattended monitor path (opts.noGraph) skips this: it must never
          // reach our origin.
          return (opts.noGraph ? Promise.resolve(null) : graphFor(site, doiUrl(ref.doi))).then(function (g) {
            if (g) { unfoundGraph = g; }
            v.graphAnswered = !!g && (g.__status === 404 || (g.__status === 200 && Array.isArray(g.edges)));
            if (g && g.__status !== 404 && g.edges && g.edges.length > 0) {
              v.inGraph = true;
              v.graphEdges = g.edges.length;
              for (var gi = 0; gi < g.edges.length; gi++) {
                if (g.edges[gi].tier === "asserted") { v.graphSigned++; } else { v.graphInferred++; }
              }
              v.notes.push((crDown || dcDown || silent("OpenAlex") ? "this DOI" : "not in the major open databases, but it") + " is in the CiteStamp citation graph (" + g.edges.length + " recorded citation claim" + (g.edges.length === 1 ? "" : "s") + ", which can include unverified depositor-declared references)");
            }
            // Whether ANY DOI agency registered it decides the verdict. A
            // registry outage alone no longer gates it: doi.org answers for
            // every agency, and when doi.org itself does not answer the
            // verdict is unchecked, never does-not-resolve.
            return doiRegistration(ref.doi).then(settleUnfoundDoi);
          });
        });
      });
    });
  } else if (ref.title) {
    var titleFrom = v.notes.length;
    resolveStep = titleSearch(false).then(function (t) {
      // a clean title match settles it; anything weaker reads the cited issue first (1.6.0)
      if (v.resolved && !v.weakMatch) { return; }
      return issueRead().then(function (iss) {
        var f = iss ? iss.finding : null;
        var clause = issueClause(f);
        var missed = t.missed.concat(iss && iss.missed ? [iss.missed] : []);
        if (iss && iss.here) {
          v.notes.splice(titleFrom);
          v.resolved = true;
          v.resolvedVia = "crossref-issue";
          v.twins = null;
          v.weakMatch = false;
          v.suggestion = null;
          v.work = workFromOpenAlex(iss.here);
          v.notes.push("the cited title is in " + issuePlace(f) + " in Crossref (" + iss.here.doi + ")");
          return retractionFromCrossref(iss.here.doi);
        }
        if (iss && iss.close) {
          v.notes.splice(titleFrom);
          v.resolved = true;
          v.resolvedVia = "crossref-issue";
          v.twins = null;
          v.recordRead = noticeAsked = false;
          v.weakMatch = true;
          v.suggestion = null;
          v.work = workFromOpenAlex(iss.close);
          v.notes.push("on page " + loc.first_page + " of " + issuePlace(f) + ", Crossref has " + iss.close.doi +
            ", whose title is close to the cited one but not the same; confirm it is the work meant");
          return;
        }
        if (v.resolved) {
          if (clause) { v.notes.push(clause); }
          sayMissed(missed, "");
          return;
        }
        if (f && f.at_page) {
          v.resolved = true;
          v.resolvedVia = "crossref-issue";
          v.twins = null;
          v.weakMatch = true;
          v.work = null;
          // no search is said to have found no match when none answered
          v.notes.push((anyAnswered(t) ? "no confident title match, and " : "") + clause + "; check the reference against that issue");
          sayMissed(missed, "");
          return;
        }
        noTitleMatch(t);
        if (clause) { v.notes.push(clause); }
        if (iss && iss.missed) { sayMissed([iss.missed], " for this check"); }
      });
    });
    var noTitleMatch = function (t) {
      if (!t.oaAnswered && !t.crAnswered) {
        // no search source ANSWERED — a lookup outage, not a missing work;
        // it must never read as does-not-resolve
        v.unchecked = true;
        v.notes.push(unreadIn(v) ? howFailed(v) + " in the title search" : (v.unanswered.length ? v.unanswered.join(" and ") : "the title lookup services") + " did not answer the title search");
      } else {
        // A search source ANSWERED and nothing cleared a gate. That is a
        // search RESULT, not an outage — sharing the "unchecked" status let
        // a probable phantom hide behind "try again". Still never the hard
        // does-not-resolve verdict: title search has recall limits, so a
        // no-DOI reference reports a no-match, never "fake". (Status slug is
        // "no-match", not a "verified" variant — the Word pane's vocabulary
        // test bans that substring across its whole document.)
        v.noMatch = true;
        v.notes.push("no DOI to check against, and no confident title match -- not verified");
        if (!t.oaAnswered || !t.crAnswered) {
          v.notes.push("only one title search source answered for this check");
        }
      }
    };
  } else {
    resolveStep = Promise.resolve();
    v.notes.push("no DOI or title to check");
  }

  return resolveStep.then(function () {
    // DOI-title cross-check: a reference carrying BOTH a DOI that resolved
    // AND a cited title must agree with the resolved work's title — a real
    // title stapled to the wrong DOI is the most common fabricated-reference
    // shape, and the DOI path alone would wave it through. Zero extra network
    // calls: scored against the already-resolved metadata. The containment
    // escape keeps a short cited form of a longer canonical title unflagged.
    // Both checks read the title alone and the title with its subtitle (engine
    // 1.6.5): Zotero stores "Power posing: Brief nonverbal displays ..." while
    // Crossref's title is the bare "Power Posing".
    if (v.resolved && ref.doi && ref.title && v.work && v.work.title) {
      var workForms = titleForms(v.work.title, v.work.subtitle);
      var agree = scoreAmong(ref.title, workForms);
      var shortForm = containAmong(ref.title, workForms) >= 1 && contentTokens(ref.title).length >= 2;
      // a spelling variant or joined words are the same title (1.7.0, engine 1.9.0)
      var far = agree < 0.4 && !shortForm && !spelledAlike(ref.title, workForms);
      // titles outside the Latin alphabet (engine 1.9.7): two in one alphabet are compared by their own words; a title in
      // another alphabet than the record's is no different work, and can't be compared
      var citedOther = otherAlphabet(ref.title), workOther = otherAlphabet(v.work.title);
      if (citedOther !== workOther) { far = false; v.titleApart = true; }
      else if (citedOther) { agree = sharedWords(ref.title, v.work.title); far = agree < 0.4; }
      if (far) {
        v.titleMismatch = true;
        v.matchScore = Math.round(agree * 100) / 100;
      }
    }
    return noticeStep();
  }).then(function () {
    // the record against the rest of the item (1.7.0); a different title already says it all
    if (v.resolved && v.work && !v.titleMismatch) { readRecord(); }
    if (v.resolved) { return refutationsStep(); }
  }).then(function () {
    v.status = deriveStatus(v);
    return v;
  }).catch(function () {
    // The check threw before it finished: couldn't check, never "not found" and
    // never "found" (1.6.5: deriveStatus read an empty verdict as does-not-resolve,
    // and a record that threw after v.resolved was set read as a clean resolve). The
    // same when doi.org had already said no agency registered the DOI (1.9.6): the
    // searches the hard negative rests on did not finish.
    v.unchecked = true;
    if (!v.doiUnregistered) {
      v.resolved = false;
      v.notes.push("the check stopped on an error before it finished");
    } else {
      // the title search threw, perhaps after a gate had begun filling a match
      // (1.6.6; only a malformed record gets here): drop the partial match and
      // everything read off it, so it never reads as ok
      v.resolved = false;
      v.resolvedVia = null;
      v.work = null;
      v.suggestion = null;
      v.weakMatch = false;
      v.titleMismatch = false;
      v.matchScore = 0;
      v.retracted = "unknown";
      v.retractedVia = null;
      v.publisherEvent = null;
      v.refutations = 0;
      v.refutationSources = [];
      v.fredFailed = 0;
      v.fredSuccessful = 0;
      if (titleNotesFrom >= 0) { v.notes.splice(titleNotesFrom); }
      v.notes.push("this DOI is not registered with any DOI agency (doi.org); the check stopped on an error before it finished, so no corrected DOI can be suggested" +
        " (checked " + new Date().toISOString().slice(0, 10) + ")");
    }
    v.status = deriveStatus(v);
    return v;
  });
}

function deriveStatus(v) {
  if (!v.resolved) {
    if (v.unchecked) { return "unchecked"; }
    if (v.noMatch) { return "no-match"; }
    return "does-not-resolve";
  }
  if (v.retracted === "marked") { return "marked-retracted"; }
  if (v.refutations > 0) { return "has-refutations"; }
  if (v.titleMismatch) { return "doi-title-mismatch"; }
  if (v.weakMatch) { return "needs-attention"; }
  return "ok";
}

// ---- concurrency-limited bibliography check -------------------------------

function pool(items, limit, worker) {
  return new Promise(function (resolve) {
    var results = [];
    var idx = 0;
    var done = 0;
    var active = 0;
    if (items.length === 0) { resolve([]); return; }
    function pump() {
      while (active < limit && idx < items.length) {
        (function (i) {
          active++;
          worker(items[i], i).then(function (r) {
            results[i] = r;
          }).catch(function () {
            results[i] = null;
          }).then(function () {
            active--; done++;
            if (done === items.length) { resolve(results); } else { pump(); }
          });
        })(idx);
        idx++;
      }
    }
    pump();
  });
}

function checkBibliography(text, opts) {
  opts = opts || {};
  var refs = parseInput(text);
  var limit = opts.concurrency || 4;
  return pool(refs, limit, function (ref) { return checkOne(ref, opts); }).then(function (verdicts) {
    var counts = { resolved: 0, uncertain: 0, unresolved: 0, noMatch: 0, unchecked: 0, withRefutations: 0, withFailedReplications: 0, retracted: 0 };
    for (var i = 0; i < verdicts.length; i++) {
      var v = verdicts[i];
      if (!v) { continue; }
      // Weak match or DOI-title disagreement = uncertain, not resolved; a
      // lookup outage = unchecked, never evidence the reference does not
      // resolve; an answered-but-unmatched title = noMatch, a result, not an
      // outage (kept in sync with check-js.ts).
      if (!v.resolved && v.unchecked) { counts.unchecked++; }
      else if (!v.resolved && v.noMatch) { counts.noMatch++; }
      else if (v.weakMatch || v.titleMismatch) { counts.uncertain++; }
      else if (v.resolved) { counts.resolved++; }
      else { counts.unresolved++; }
      if (v.refutations > 0) { counts.withRefutations++; }
      if (v.fredFailed > 0) { counts.withFailedReplications++; }
      if (v.retracted === "marked") { counts.retracted++; }
    }
    return {
      version: VERSION,
      checkedAt: new Date().toISOString(),
      total: refs.length,
      counts: counts,
      verdicts: verdicts
    };
  });
}

return {
  version: VERSION,
  parseBib: parseBib,
  parseList: parseList,
  parseThebib: parseThebib,
  parseInput: parseInput,
  checkOne: checkOne,
  checkBibliography: checkBibliography,
  provenanceLine: provenanceLine,
  markingLabel: markingLabel,
  markedLabel: markedLabel,
  markingOrigin: markingOrigin,
  findPmid: findPmid,
  bareDoi: bareDoi,
  doiAsWritten: doiAsWritten,
  noticeUnread: noticeUnread,
  noticeUnreadLine: noticeUnreadLine,
  noticeForLine: noticeForLine,
  uncheckedLine: uncheckedLine,
  howFailed: howFailed,
  citedLocation: citedLocationIn
};
})();
