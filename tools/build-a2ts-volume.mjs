// Builds /A2TS, the slot 7 hard drive card's built-in GS/OS volume, into
// src/worker/devices/gsos/a2tsvolume.generated.ts:
//   A2TS.INSTALL ($B3)        run once from the Finder: copies the two below and restarts
//   A2TS.INIT    ($B7)        *:System:System.Setup: at each boot, copies what differs, ejects /A2TS
//   A2TS.DRIVER  ($BB, $0109) *:System:Drivers: the native driver (harddrivenative.ts)
// The three are GS/OS load files assembled by Merlin 32 from the sources in
// src/worker/devices/gsos. Only someone changing them needs Merlin 32:
//   node tools/build-a2ts-volume.mjs <path to Merlin32 executable> <path to its Library folder>
// or, to package files already assembled:
//   node tools/build-a2ts-volume.mjs --no-assemble
// Layout: a 64 KB (128-block) ProDOS volume. Blocks 0-1 boot (block 0 starts
// "A2TVOL" and the driver's DRVVER, low byte first: the card shows it at
// $C0F6/$C0F7), 2-5 the volume directory, 6 the bitmap, then each file -- a
// seedling (one block) or a sapling (an index block, then its data).
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { argv, exit } from "node:process"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const rootDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const gsosDirectory = resolve(rootDirectory, "src/worker/devices/gsos")
const outputPath = resolve(gsosDirectory, "a2tsvolume.generated.ts")
const BLOCKS = 128
const FILES = [ // name, ProDOS type, aux type, Merlin link file
  ["A2TS.INSTALL", 0xB3, 0x0000, "a2tsinst_link.s"],
  ["A2TS.INIT", 0xB7, 0x0000, "a2tsinit_link.s"],
  ["A2TS.DRIVER", 0xBB, 0x0109, "a2tsdrv_link.s"],
]

if (argv[2] !== "--no-assemble") {
  if (argv.length < 4) {
    console.error("usage: node tools/build-a2ts-volume.mjs <Merlin32> <Merlin32 Library> | --no-assemble")
    exit(1)
  }
  for (const [, , , link] of FILES) {
    execFileSync(argv[2], ["-V", argv[3], link], { cwd: gsosDirectory, stdio: "inherit" })
  }
}

const driverSource = readFileSync(resolve(gsosDirectory, "a2tsdrv.s"), "utf8")
const version = parseInt(/^DRVVER\s+=\s+\$([0-9A-Fa-f]{4})/m.exec(driverSource)[1], 16)

const today = new Date()
const date = ((today.getFullYear() % 100) << 9) | ((today.getMonth() + 1) << 5) | today.getDate()
const time = 12 << 8
const img = new Uint8Array(BLOCKS * 512)
const view = new DataView(img.buffer)
const blk = (n) => n * 512
const put16 = (at, value) => view.setUint16(at, value, true)
const putName = (at, name) => { for (let i = 0; i < name.length; i++) img[at + i] = name.charCodeAt(i) }

// The volume directory: four linked blocks
for (const [b, prev, next] of [[2, 0, 3], [3, 2, 4], [4, 3, 5], [5, 4, 0]]) {
  put16(blk(b), prev)
  put16(blk(b) + 2, next)
}
const volumeName = "A2TS"
const h = blk(2) + 4
img[h] = 0xF0 | volumeName.length
putName(h + 1, volumeName)
put16(h + 0x18, date)
put16(h + 0x1A, time)
img[h + 0x1E] = 0xC3          // access: destroy, rename, write, read
img[h + 0x1F] = 0x27          // entry length
img[h + 0x20] = 0x0D          // entries per block
put16(h + 0x21, FILES.length) // file count
put16(h + 0x23, 6)            // bitmap block
put16(h + 0x25, BLOCKS)       // total blocks

let next = 7
FILES.forEach(([name, type, aux], i) => {
  const data = readFileSync(resolve(gsosDirectory, name))
  const n = Math.ceil(data.length / 512)
  if (n === 0 || n > 256) throw new Error(`${name}: ${data.length} bytes`)
  const e = h + 0x27 * (i + 1)
  let key, used
  if (n === 1) {              // a seedling: its key block is its data
    key = next
    used = 1
    img.set(data, blk(key))
    next += 1
    img[e] = 0x10 | name.length
  } else {                    // a sapling: the index block (low bytes, then high), then the data
    key = next
    used = 1 + n
    for (let j = 0; j < n; j++) {
      const b = key + 1 + j
      img[blk(key) + j] = b & 0xFF
      img[blk(key) + 256 + j] = b >> 8
      img.set(data.subarray(j * 512, (j + 1) * 512), blk(b))
    }
    next += 1 + n
    img[e] = 0x20 | name.length
  }
  putName(e + 1, name)
  img[e + 0x10] = type
  put16(e + 0x11, key)
  put16(e + 0x13, used)
  img[e + 0x15] = data.length & 0xFF
  img[e + 0x16] = (data.length >> 8) & 0xFF
  img[e + 0x17] = (data.length >> 16) & 0xFF
  put16(e + 0x18, date)
  put16(e + 0x1A, time)
  img[e + 0x1E] = 0xE3        // access as Merlin gives it
  put16(e + 0x1F, aux)
  put16(e + 0x21, date)
  put16(e + 0x23, time)
  put16(e + 0x25, 2)          // header pointer: the volume directory's key block
  console.log(`${name.padEnd(13)} $${type.toString(16).toUpperCase()}/$${aux.toString(16).padStart(4, "0")} ${data.length} bytes at block ${key}`)
})
if (next > BLOCKS) throw new Error("the files do not fit")
for (let b = next; b < BLOCKS; b++) img[blk(6) + (b >> 3)] |= 0x80 >> (b & 7) // the bitmap: 1 = free
putName(0, "A2TVOL")
put16(6, version)

let stored = img.length
while (stored > 0 && img[stored - 1] === 0) stored--
stored = Math.ceil(stored / 512) * 512
const lines = []
for (let i = 0; i < stored; i += 16) {
  lines.push("  " + Array.from(img.subarray(i, i + 16), b => `0x${b.toString(16).padStart(2, "0")}`).join(", ") + ",")
}
writeFileSync(outputPath,
  "// GENERATED by tools/build-a2ts-volume.mjs -- do not edit; run the script.\n" +
  "// /A2TS: the slot 7 card's built-in GS/OS volume (A2TS.INSTALL, A2TS.INIT,\n" +
  `// A2TS.DRIVER v$${version.toString(16).toUpperCase()}), SmartPort unit 3. The first ${stored} bytes;\n` +
  "// the rest of the volume is zeros.\n" +
  `export const a2tsVolumeBytes = ${img.length}\n` +
  "export const a2tsVolumeStored = new Uint8Array([\n" + lines.join("\n") + "\n])\n")
console.log(`a2tsvolume.generated.ts: ${img.length} bytes, ${stored} stored, driver $${version.toString(16).toUpperCase()}`)
