// Node-runnable test for the Zotero 11 changes in plugin 1.0.14 (2026-12-06).
//
//   node zotero-plugin/test/zotero11-compat.test.mjs
//
// Zotero 11 (Gecko 153) refuses Services.scriptloader.loadSubScript() for jar: and file: URLs
// unless allowUnsafeURL is passed, and it can show several main windows and several library tabs
// per window. Checked here with stand-ins for Zotero, Services and the DOM: bootstrap.js loads its
// two scripts with loadSubScriptWithOptions({ allowUnsafeURL: true }) and no target (falling back to
// loadSubScript only when the options form is missing); the item-pane re-attach fills the window's
// one CiteStamp section as 1.0.13 did, and with several sections (library tabs) attaches nowhere; the
// menu action answers in the window the menu was opened from. These are stand-ins: the real loading
// and item pane were run in Zotero 8.0.4, 9.0.4, 10.0.10 and 11.0-beta.8 (one library tab).

import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const bootSrc = readFileSync(new URL("../bootstrap.js", import.meta.url), "utf8");
const ctrlSrc = readFileSync(new URL("../content/citestamp.js", import.meta.url), "utf8");
let passed = 0;
const failed = [];
function check(name, fn) {
  try { fn(); passed++; console.log("ok -", name); }
  catch (e) { failed.push(name); console.log("FAIL -", name, "|", (e && e.message || String(e)).split("\n")[0]); }
}

// ---- bootstrap.js: how the two scripts are loaded ----------------------------------------
function runStartup(loader) {
  const ctx = vm.createContext({ Zotero: { debug() {} }, Services: { scriptloader: loader } });
  vm.runInContext(bootSrc, ctx);
  loader._ctx = ctx;
  return vm.runInContext('startup({ id: "citestamp@citestamp.com", version: "1.0.14", rootURI: "jar:file:///p.xpi!/" })', ctx);
}
function fakeController(ctx) { ctx.CiteStamp = { init() {}, injectFTLAllWindows() {} }; }

await (async () => {
  const calls = [];
  const loader = {
    loadSubScript(url) { calls.push(["plain", url]); if (url.endsWith("citestamp.js")) fakeController(loader._ctx); },
    loadSubScriptWithOptions(url, opts) { calls.push(["options", url, opts]); if (url.endsWith("citestamp.js")) fakeController(loader._ctx); },
  };
  await runStartup(loader);
  check("both scripts load through loadSubScriptWithOptions with allowUnsafeURL and no target", () => {
    assert.deepEqual(calls.map((c) => c[0]), ["options", "options"]);
    assert.deepEqual(calls.map((c) => c[1]), ["jar:file:///p.xpi!/lib/check-core.js", "jar:file:///p.xpi!/content/citestamp.js"]);
    for (const c of calls) { assert.equal(c[2].allowUnsafeURL, true); assert.equal("target" in c[2], false); }
  });
})();

await (async () => {
  const calls = [];
  const loader = { loadSubScript(url) { calls.push(url); if (url.endsWith("citestamp.js")) fakeController(loader._ctx); } };
  await runStartup(loader);
  check("a scriptloader without the options form still gets plain loadSubScript, in order", () => {
    assert.deepEqual(calls, ["jar:file:///p.xpi!/lib/check-core.js", "jar:file:///p.xpi!/content/citestamp.js"]);
  });
})();

// ---- citestamp.js: re-attach and the menu action's window ----------------------------------
function controller(extra) {
  const ctx = vm.createContext(Object.assign({ Zotero: { debug() {} }, Services: {} }, extra || {}));
  vm.runInContext(ctrlSrc, ctx);
  return vm.runInContext("CiteStamp", ctx);
}
function section(name, filled) {
  return { name, got: [], querySelector: (sel) => (sel === ".citestamp-body" && filled ? {} : null), appendChild(b) { this.got.push(b); } };
}
function docWith(sections) { return { querySelectorAll: () => sections, querySelector: () => sections[0] || null }; }
const orphan = () => ({ isConnected: false, ownerDocument: null });

check("one section without its body: the orphaned body goes there", () => {
  const cs = controller(); const a = section("A", false); const body = orphan();
  cs._attachIfNeeded({ body, doc: docWith([a]) });
  assert.deepEqual(a.got, [body]);
});
check("one section that still holds an older body: the orphaned body goes there anyway, as in 1.0.13", () => {
  const cs = controller(); const a = section("A", true); const body = orphan();
  cs._attachIfNeeded({ body, doc: docWith([a]) });
  assert.deepEqual(a.got, [body]);
});
check("two library tabs, one of them without a body: a loose body goes into neither (it could be the other tab's)", () => {
  const cs = controller(); const a = section("A", true); const b = section("B", false); const body = orphan();
  cs._attachIfNeeded({ body, doc: docWith([a, b]) });
  assert.deepEqual(a.got, []); assert.deepEqual(b.got, []);
});
check("two sections both without a body: attach to neither (no guessing)", () => {
  const cs = controller(); const a = section("A", false); const b = section("B", false);
  cs._attachIfNeeded({ body: orphan(), doc: docWith([a, b]) });
  assert.deepEqual(a.got, []); assert.deepEqual(b.got, []);
});
check("a body that is already connected is left alone", () => {
  const cs = controller(); const a = section("A", false);
  cs._attachIfNeeded({ body: { isConnected: true }, doc: docWith([a]) });
  assert.deepEqual(a.got, []);
});

check("the menu action answers in the window it was opened from, not the main window", () => {
  const shown = [];
  const winMain = { name: "main", ZoteroPane: { getSelectedItems: () => [] } };
  const winTwo = { name: "second", ZoteroPane: { getSelectedItems: () => [] } };
  const cs = controller({
    Zotero: { debug() {}, getMainWindow: () => winMain, getActiveZoteroPane: () => winMain.ZoteroPane },
    Services: { prompt: { alert: (w, t, m) => shown.push(w && w.name) } },
  });
  const event = { target: { ownerDocument: { defaultView: winTwo } } };
  cs.runCheckOnSelection({ items: [] }, event);
  assert.deepEqual(shown, ["second"]);
});
check("without an event the menu action still falls back to the active pane's or main window", () => {
  const shown = [];
  const winMain = { name: "main", ZoteroPane: { getSelectedItems: () => [] } };
  const cs = controller({
    Zotero: { debug() {}, getMainWindow: () => winMain, getActiveZoteroPane: () => null },
    Services: { prompt: { alert: (w, t, m) => shown.push(w && w.name) } },
  });
  cs.runCheckOnSelection({ items: [] });
  assert.deepEqual(shown, ["main"]);
});

console.log(`zotero11-compat: ${passed} passed, ${failed.length} failed`);
if (failed.length) { process.exitCode = 1; }
