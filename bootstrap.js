// CiteStamp for Zotero — bootstrap entry point.
//
// A Zotero 8-11 *bootstrapped* plugin (the modern API; the old XUL-overlay model
// is dead). Zotero injects `Zotero` and `Services` into this scope and calls
// the lifecycle hooks below. We load the ported citation-health core and the
// controller into this same scope (so `CiteStampCheckCore` and `CiteStamp` are
// visible to each other). The item-pane section (ItemPaneManager) and the item
// context menu (MenuManager) are registered globally in init(); the only
// per-window step is injecting the Fluent labels.

var CiteStamp;

function log(msg) {
  Zotero.debug("CiteStamp: " + msg);
}

// Zotero 11 (Gecko 153) refuses Services.scriptloader.loadSubScript() for jar:
// and file: URLs unless allowUnsafeURL is passed; it keeps a temporary pref on
// so plain loadSubScript still works, but says that pref will be switched off.
// loadSubScriptWithOptions with allowUnsafeURL is the documented replacement
// (zotero.org "Zotero 11 for Developers"). Older Gecko ignores the unknown
// option, so the same call works on Zotero 8-10. No target is passed, so the
// script loads into this scope exactly as loadSubScript(url) did. Plain
// loadSubScript is kept only for a scriptloader without the options form.
function loadScript(url) {
  var loader = Services.scriptloader;
  if (typeof loader.loadSubScriptWithOptions === "function") {
    loader.loadSubScriptWithOptions(url, { allowUnsafeURL: true });
  } else {
    loader.loadSubScript(url);
  }
}

async function startup({ id, version, rootURI }) {
  log("starting " + version);
  // load the engine port first, then the controller (same global scope)
  loadScript(rootURI + "lib/check-core.js");
  loadScript(rootURI + "content/citestamp.js");
  CiteStamp.init({ id, version, rootURI });
  CiteStamp.injectFTLAllWindows();
}

function onMainWindowLoad({ window }) {
  if (CiteStamp) {
    CiteStamp.injectFTL(window);
  }
}

function onMainWindowUnload({ window }) {
  // section + menu are global (torn down in shutdown); nothing per-window.
}

function shutdown() {
  log("shutting down");
  if (CiteStamp) {
    CiteStamp.destroy();
    CiteStamp = undefined;
  }
}

function install() {}

function uninstall() {}
