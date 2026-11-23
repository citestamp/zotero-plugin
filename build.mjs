// Builds citestamp-<version>.xpi from this directory, byte for byte the same file as the release.
//
// An .xpi is a zip of the plugin's contents with manifest.json at the archive root. This writes
// it with Node's built-ins only. Every entry is stored (no compression), carries the same fixed
// timestamp (1980-01-01 00:00) and goes in sorted path order, so the same files always give the
// same bytes on any machine. The release file on GitHub and the copy citestamp.com serves are
// built this way, so their sha256 can be checked against a build from the tagged source.
//
// Usage:
//   node build.mjs                    write ../citestamp-<version>.xpi and print its sha256
//   node build.mjs --verify <file>    rebuild in memory and compare with an .xpi you downloaded

import { readFileSync, writeFileSync, readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { createHash } from "node:crypto"

const here = dirname(fileURLToPath(import.meta.url))

// Exactly what the running plugin loads. README, LICENSE, tests and the build scripts stay out.
const ROOT_FILES = ["manifest.json", "bootstrap.js", "icon.png"]
const DIRS = ["content", "lib", "locale"]

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n & 0xffff, 0); return b }
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0, 0); return b }

const DOS_TIME = 0x0000 // 00:00:00
const DOS_DATE = 0x0021 // 1980-01-01

function buildZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8")
    const crc = crc32(data)
    const local = Buffer.concat([
      u32(0x04034b50), u16(20), u16(0), u16(0), u16(DOS_TIME), u16(DOS_DATE),
      u32(crc), u32(data.length), u32(data.length), u16(nameBuf.length), u16(0),
      nameBuf, data,
    ])
    const central = Buffer.concat([
      u32(0x02014b50), u16(20), u16(20), u16(0), u16(0), u16(DOS_TIME), u16(DOS_DATE),
      u32(crc), u32(data.length), u32(data.length), u16(nameBuf.length), u16(0), u16(0),
      u16(0), u16(0), u32(0), u32(offset), nameBuf,
    ])
    locals.push(local)
    centrals.push(central)
    offset += local.length
  }
  const centralDir = Buffer.concat(centrals)
  const eocd = Buffer.concat([
    u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length),
    u32(centralDir.length), u32(offset), u16(0),
  ])
  return Buffer.concat([...locals, centralDir, eocd])
}

function walk(rel) {
  const out = []
  for (const ent of readdirSync(join(here, rel), { withFileTypes: true })) {
    const childRel = rel + "/" + ent.name
    if (ent.isDirectory()) out.push(...walk(childRel))
    else if (ent.isFile()) out.push(childRel)
  }
  return out
}

const names = [...ROOT_FILES]
for (const d of DIRS) names.push(...walk(d))
names.sort()
const xpi = buildZip(names.map((name) => ({ name, data: readFileSync(join(here, name)) })))
const sha = createHash("sha256").update(xpi).digest("hex")
const version = JSON.parse(readFileSync(join(here, "manifest.json"), "utf8")).version

const at = process.argv.indexOf("--verify")
if (at !== -1) {
  const file = process.argv[at + 1]
  if (!file) { console.error("usage: node build.mjs --verify <file.xpi>"); process.exit(2) }
  const theirs = readFileSync(file)
  const theirSha = createHash("sha256").update(theirs).digest("hex")
  console.log(`built from source  ${sha}`)
  console.log(`${file}  ${theirSha}`)
  console.log(theirs.equals(xpi) ? "MATCH: byte for byte" : "DIFFERENT")
  process.exit(theirs.equals(xpi) ? 0 : 1)
}

const out = join(here, "..", `citestamp-${version}.xpi`)
writeFileSync(out, xpi)
console.log(`wrote ${out} (${xpi.length} bytes, ${names.length} files)`)
console.log(`sha256 ${sha}`)
