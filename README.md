# CiteStamp for Zotero

A plugin for **Zotero 8 and later** that brings CiteStamp's **citation-health check** into the
reference manager itself, the same engine that rides the web `/check` page, the
Overleaf wrapper and the Microsoft Word add-in (a Google Docs add-on is coming). For
any item it answers, in plain record language (never true, false or verified):

- **does this reference resolve to a real work?** (catches invented citations)
- **does it have recorded refutations** in the CiteStamp graph? (signed edges only)
- **does it have recorded replication outcomes?** Typed supports/refutes edges
  coded by the FORRT Replication Database (inferred tier, shown as
  "N failed/successful replication(s) recorded (FORRT)", never folded into the
  signed refutation count).
- **how connected is it?** Signed and machine-inferred edge counts from the
  public graph, plus a one-click **"Open citation graph on citestamp.com"** link
  to the paper's interactive graph.

…and offers a one-click **"Claim / sign on citestamp.com"** that opens the
hosted ORCID claim flow in your browser, so you can put your name on your own
work.

A paper its publisher has **marked retracted** is still flagged, best-effort, with
the engine's provenance line. Since 1.0.4 the pane prints a retraction row **only
when a retraction is actually flagged**: Zotero itself has flagged retracted items
against the Retraction Watch database since 2019, so a "not marked retracted" line
on every clean item duplicated the host. Detection is unchanged; the no-news line
is gone.

## Why a Zotero bootstrapped plugin (and not a Worker route)

Zotero is a **desktop app** (Gecko/Firefox-based, runs locally), no Cloudflare
Worker can reach it, and there is no web DOM to inject into. So this is a
**bootstrapped plugin for Zotero 8 and later** (the modern API; the old XUL-overlay model is
dead). It runs in Zotero's **privileged JS context**, where `fetch` has no CORS
constraint, so the citation-health logic runs entirely on the user's machine.
It targets Zotero **8.0 and up** (`strict_min_version` `8.0`,
`strict_max_version` `11.*`, the form Zotero's "Zotero 11 for Developers" page
asks for; Zotero 10 and the Zotero 11 beta both install and update it). The
menu uses `Zotero.MenuManager`, which is Zotero 8+. On Zotero 11 the plugin
loads its own two scripts with `loadSubScriptWithOptions(url, { allowUnsafeURL:
true })`, because Zotero 11 refuses plain `loadSubScript()` for files inside
the .xpi once its temporary compatibility setting is switched off.

## Architecture: reuse, don't fork

- **`lib/check-core.js`** is a faithful **port of `the served check.js`** (the
  served citation-health engine). That file is a cooked Worker *template string*
  that attaches to `window.CiteStampCheck`; this port rewraps the identical
  scanner/resolve/refutation/retraction logic to return a plain
  `CiteStampCheckCore` object for Zotero's `window`-less scope. **Keep the two
  in sync**, same accepted duplication as the gdocs a/b/c disambiguation. The
  resolve path is client-direct: DOI → OpenAlex → Crossref → **DataCite**
  fallback (so data/preprint deposits like Zenodo, which citation databases
  don't index, still resolve) → **doi.org** registration check for a DOI none
  of them holds (registered with another agency reads as uncertain, never as
  missing; since 1.0.5), or title → OpenAlex search. An item with no DOI whose
  Extra field carries "PMID: <id>" (Zotero's PubMed import writes it there) is
  looked up at PubMed first, sending only the ID (since 1.0.8): PubMed holding it
  under the item's title resolves it, through the record's DOI when it has one;
  another paper or no record under it reads as "the item's PubMed ID doesn't lead
  to this work", never as missing. When the title search finds no clean match and
  the item has its journal, volume and pages, the check reads that issue's records
  at Crossref (since 1.0.9): the item's title there resolves it, a close title on
  its first page or a different work on that page reads as confirm, and a miss
  there never reads as missing. When those reads settle nothing, the item's title
  is searched once more at Crossref inside that journal (since 1.0.13), by its
  ISSN (or its name when no ISSN turns up) and, when the item has a year, within a
  year of it. Only a record in the item's volume (and issue, when it has one)
  whose first page or article number is the item's first page counts, and a miss
  there changes nothing. A record the check resolves is read against the
  item (since 1.0.10): a DOI's record against the item's title, year and
  creators, and a title found by search against its creators. A title with a word
  swapped, a year more than a year from every year the record carries (for a
  book, only a later one) or a record whose authors include none of the item's
  creators reads as confirm, and a book item is never settled on a journal item
  that shares its title (most often a review of it). These reads use the records
  the check already fetches; they send nothing new. Every Crossref lookup waits its turn in one queue that stays under Crossref's
  own limits (since 1.0.11), so checking a large selection doesn't send it all at
  once. Since 1.0.12 the lookups carry no CiteStamp address (Crossref's public pool,
  from your own connection), and a record lookup that gets no answer is asked once
  more. Since 1.0.15 an item reads as not found only when every source that answer
  rests on was heard from: when one didn't answer, the item reads "couldn't check"
  and the pane names the source. An item that resolves while Crossref is silent says
  that its retraction notices weren't read. The DOI is read out of the field the way
  people fill it in (a doi.org address, a percent-encoded link, a "?..." or "#..."
  after it, words after it), a DOI kept in Extra is read when the field is empty, and
  doi.org is asked for the DOI as it was written before it is called unregistered.
  Since 1.0.16 a title found by search is read against the item's year too, and when
  several works share the title, the year picks one or the pane names up to three of them
  and says which are marked retracted. A notice is said of the work it is about: an item matched
  to a retraction notice is followed to the paper, and a record that carries a notice for
  another work says which. The item's first creator is compared with the record's, and
  titles and names outside the Latin alphabet are compared by their own letters. When a
  check can't be made, the pane names the source that failed first, and it says so when
  CiteStamp's graph didn't answer.
  Refutations and retraction come from CiteStamp's public, CORS-open graph endpoint with a bare
  identifier.
- **`content/citestamp.js`** is the controller. Two surfaces:
  1. an **item-pane section** (`Zotero.ItemPaneManager.registerSection`) that
     checks the selected item and renders the verdict;
  2. an **item context-menu** action, *"Check citation health (CiteStamp)"*,
     registered declaratively via `Zotero.MenuManager.registerMenu` (Zotero 8+,
     applied to every main window automatically, no per-window DOM injection),
     that checks the whole selection and shows a summary.
- **`bootstrap.js`** is the Zotero lifecycle entry (`startup` / `shutdown` /
  `onMainWindowLoad` / `onMainWindowUnload`); it loads the core + controller,
  registers the global section + menu, and injects the Fluent labels per window.
- The hosted service is **untouched**. It keeps serving the
  engines. Signing stays server-side: the plugin never reimplements
  ORCID OAuth; it just launches `citestamp.com/claim?paper=<doi>`.

> This dir supersedes an earlier Phase-4 prototype that talked to a localhost
> grounding bridge (`http://127.0.0.1:1701`) and carried a wrong plugin id. The
> localhost model and `chrome.manifest` are both gone. The item-pane icon is
> referenced the documented Zotero way, `rootURI + "content/seal.svg"` (an
> earlier attempt to register it over `chrome://` via `chrome.manifest` rendered
> blank; `rootURI` is the supported path, even though it resolves to a `jar:`
> URL for an installed xpi).

## Privacy

Everything runs locally in Zotero. DOI/title queries go from your machine
straight to OpenAlex / Crossref / DataCite / doi.org / CiteStamp's public graph, and a PubMed ID from
an item's Extra field (when the item has no DOI) goes to PubMed (NCBI), the ID only, and for an item whose
title found no clean match, its journal name, volume, issue, ISSN and year go to Crossref to read that issue
(since 1.0.9). When that doesn't settle it, the item's title, cut at 300 characters, goes to Crossref once more
with that journal's ISSN (or its name when no ISSN turns up) and, when the item has a year, a year either side
of it (since 1.0.13). When the item's DOI isn't registered with any agency and OpenAlex doesn't
answer the search for its title, that title and the item's year go to DataCite's search (since 1.0.15). When several works
share the item's title, or the record it matched carries a notice for another work, those works' DOIs are
looked up at Crossref (since 1.0.16). The only thing the plugin sends a CiteStamp server is a
DOI (the item's own, or that of the work its title and details matched), to
read what CiteStamp's graph records about that work (citestamp.com/privacy says
what that lookup keeps). Nothing else about your
library goes to CiteStamp, and the plugin writes nothing there. An ORCID-signed
claim happens only when you choose to make one, in your browser on the hosted
claim page, not in the plugin.

## Entity

CiteStamp is owned by **3Rivers Enterprises LLC**. The plugin id is
`citestamp@citestamp.com`. (CiteStamp and ICSAC are separate legal entities;
they only share a founder.)

## Files

| File | Role |
|------|------|
| `manifest.json` | Zotero manifest (`applications.zotero`, id, version range 8.0 to 11.*) |
| `bootstrap.js` | Lifecycle hooks; loads the core + controller; registers section + menu |
| `lib/check-core.js` | Ported citation-health engine (keep in sync with `check-js.ts`) |
| `content/citestamp.js` | Item-pane section + MenuManager context action + render |
| `content/seal.svg` | CiteStamp wax-seal item-pane icon (referenced via `rootURI`) |
| `locale/en-US/citestamp.ftl` | Item-pane + menu labels (Fluent, auto-registered) |
| `icon.png` | Plugin-manager listing icon |
| `test/check-core.test.mjs` | Node unit test for the ported core (mocked network) |
| `test/doi-reading-core.test.mjs` | Node test for reading a DOI field the ways people fill it in |
| `test/item-messages.test.mjs` | Node test for what the item pane and the many-items message say |
| `test/engine-197-core.test.mjs` | Node test for notices, years, shared titles and which source is named |
| `test/zotero11-compat.test.mjs` | Node test for the Zotero 11 script loading, library tabs and windows (stand-ins, no Zotero) |

## Test the core (local, no Zotero)

```bash
node test/check-core.test.mjs
```

Mocks OpenAlex/Crossref/DataCite/graph and drives `checkOne` through a good DOI,
a bogus DOI, a DOI with a recorded refutation, a retracted work, a
DataCite-only (Zenodo-style) DOI, and the doi.org registration check (a DOI
registered with another agency; a DOI typo on a real title), and PubMed IDs (held with and without a DOI,
marked retracted, no record, PubMed not answering, a DOI in the item skipping PubMed). No network spend.

```bash
node test/issue-core.test.mjs
```

The cited issue (1.0.9): the location read from an item's fields, the item's title found in that issue,
a different work on its first page, a miss that stays a no-match, the year narrowing the search, and no
title ever sent to Crossref for it.

```bash
node test/record-core.test.mjs
```

The record against the item (1.0.10): a year far from the record's, a title with a word swapped and a
record naming none of the item's creators each read as confirm; a spelling variant, a one-year gap and an
item with no creators stay found; a book item is not settled on a journal item with its title, and a book
record matched to a book item is found.

## Build & install in Zotero (8 and later)

**Build the `.xpi`** with Node (no dependencies). It's a plain zip of the plugin
*contents*, not the folder, so `manifest.json` sits at the archive root, with
exactly the seven files the served .xpi carries. Entries are stored with a fixed
timestamp in sorted order, so the same files always give the same bytes:

```bash
node build.mjs                                 # writes ../citestamp-<version>.xpi, prints its sha256
node build.mjs --verify citestamp-1.0.12.xpi   # compares a downloaded release file with a build of this tree
```

`./package.sh` runs the same build.

**Install:** Zotero → **Tools → Plugins** → gear menu → **Install Plugin From
File…** → pick `citestamp-<version>.xpi`.

**Dev-load (live edits):** create a text file named after the plugin id
(`citestamp@citestamp.com`) in your Zotero profile's `extensions/` directory
whose only content is the absolute path to this `zotero-plugin/` folder, then
restart Zotero. See the Zotero plugin docs for the proxy-file workflow.

## Verify in Zotero (real e2e)

Zotero is a desktop GUI and can't run headless. On a machine with Zotero 8 or later:

1. Add three items: one with a **good DOI**, one with a **bogus DOI**, one with
   a **DOI that has a recorded refutation** in the CiteStamp graph.
2. Select each, the **CiteStamp** item-pane section should show the right
   verdict ("resolves to a real work" / "could not find this reference in
   the open scholarly record" / "N recorded refutations" / "marked retracted
   (best-effort)"), plus the signed/inferred edge counts and any
   "failed/successful replication(s) recorded (FORRT)" lines.
3. Right-click the selection → **Check citation health (CiteStamp)** → confirm
   the summary counts.
4. Click **Open citation graph on citestamp.com →** → confirm it opens
   `citestamp.com/paper/<doi>` in your browser.
5. Click **Claim / sign on citestamp.com →** → confirm it opens
   `citestamp.com/claim?paper=<doi>` in your browser.


## Source of truth

This repository mirrors the plugin source that ships in the published .xpi (install from https://citestamp.com/get; auto-updates from citestamp.com/zotero/updates.json). `node build.mjs` builds the .xpi from this tree the way releases are built, so a build gives the release file byte for byte: download a release file (from its GitHub release or citestamp.com) and run `node build.mjs --verify <file>` on the matching commit. Release tags up to v1.0.12 don't rebuild exactly: each differs from its release file in one file (from v1.0.6 on, one comment character on line 12 of content/citestamp.js). The commit that added build.mjs rebuilds v1.0.12, and each later release tag rebuilds its own file. The service behind it (citestamp.com) is not open source; its signed log is: https://github.com/citestamp/op-log

## License

MIT, see LICENSE.

```bash
node test/pace-core.test.mjs
```

The paced queue (1.0.11): twenty items checked at once never put more than three Crossref requests in
flight or start more than ten records in a second, and title searches go out at least 380 ms apart.

```bash
node test/pool-core.test.mjs
```

No address and one more try (1.0.12): no Crossref lookup carries an email, one Crossref request runs at a
time, and a DOI whose first lookup got a 429 is asked again and resolves.

```bash
node test/fair-title-core.test.mjs
```

The title inside the journal (1.0.13): an item whose title search and issue reads find nothing is found by
its title searched inside the journal, at the item's article number. The same title at another article
number or in another volume isn't taken, an item with no date asks with no date filter, a search that never
answers changes nothing, and the issue's listing is still read first.

```bash
node test/zotero11-compat.test.mjs
```

Ready for Zotero 11 (1.0.14): the plugin's two scripts load with `allowUnsafeURL`, and plain `loadSubScript`
is used only where the options form is missing. An item-pane body that came loose goes back into the window's
one CiteStamp section as before; with several library tabs it goes into none of them, so one tab never shows
another item's results. The menu answers in the window it was opened from.

```bash
node test/doi-reading-core.test.mjs
node test/item-messages.test.mjs
```

A source that doesn't answer (1.0.15): with one registry silent, an item whose DOI isn't registered reads
"couldn't check", never "not found". With Crossref silent, an item that resolves says its retraction notices
weren't read, in the pane and in the many-items message. A DOI field holding an address, a percent-encoded
link, or words after the DOI is read as the DOI, and so is a DOI kept in Extra.

```bash
node test/engine-197-core.test.mjs
```

Notices, years and shared titles (1.0.16): an item whose title matches a work from another year (more than one
year off) reads as confirm, and so does one whose title several works share when the year doesn't pick one. A notice, or a
version that replaced a withdrawn one, isn't called retracted itself, and an item matched to the notice leads
to the paper. A mistyped PubMed ID doesn't pass its own paper's retraction to the item. A source that didn't
answer is named first.
