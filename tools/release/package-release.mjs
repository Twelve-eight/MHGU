// package-release.mjs — build the experimental patch/editor zips and print their checksums.
// Packaging is not gameplay or save-safety validation; retain each package's warnings.
// Explicit member lists keep the archives reproducible and exclude private game/save data.
//
// Usage: node tools/release/package-release.mjs [--out dist]

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const outIdx = process.argv.indexOf("--out");
const OUT = path.resolve(ROOT, outIdx > 0 ? process.argv[outIdx + 1] : "dist");
fs.mkdirSync(OUT, { recursive: true });

// Minimal zip writer (store + deflate), no dependencies.
function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = (crc ^ buf[i]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function zip(files) {
  const chunks = [], central = [];
  let offset = 0;
  for (const [name, data] of files) {
    const comp = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = comp.length < data.length;
    const body = useDeflate ? comp : data;
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(useDeflate ? 8 : 0, 8);
    local.writeUInt16LE(0, 10); local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, body);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(useDeflate ? 8 : 0, 10);
    cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(body.length, 20); cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28); cd.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cd, nameBuf]));
    offset += local.length + nameBuf.length + body.length;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([Buffer.concat(chunks), cdBuf, end]);
}

function unzipToDir(zipBuf, destDir) {
  let off = 0;
  let count = 0;
  while (off + 4 <= zipBuf.length && zipBuf.readUInt32LE(off) === 0x04034b50) {
    const method = zipBuf.readUInt16LE(off + 8);
    const expectCrc = zipBuf.readUInt32LE(off + 14);
    const compSize = zipBuf.readUInt32LE(off + 18);
    const uncompSize = zipBuf.readUInt32LE(off + 22);
    const nameLen = zipBuf.readUInt16LE(off + 26);
    const extraLen = zipBuf.readUInt16LE(off + 28);
    const nameStart = off + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const relName = zipBuf.subarray(nameStart, nameStart + nameLen).toString("utf8");
    const compData = zipBuf.subarray(dataStart, dataStart + compSize);
    const rawData = method === 0 ? compData : method === 8 ? zlib.inflateRawSync(compData) : null;
    if (!rawData) throw new Error(`unzipToDir: unsupported compression method ${method} for ${relName}`);
    if (rawData.length !== uncompSize || crc32(rawData) !== expectCrc) {
      throw new Error(`unzipToDir: CRC/size mismatch for ${relName}`);
    }
    const targetPath = path.resolve(destDir, relName);
    if (!targetPath.startsWith(path.resolve(destDir) + path.sep)) {
      throw new Error(`unzipToDir: path traversal blocked for ${relName}`);
    }
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, rawData);
    off = dataStart + compSize;
    count++;
  }
  return count;
}

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel));

// --- package 1: the save editor -------------------------------------------------------------------------------
const editorFiles = [
  "editor/README.md",
  "editor/serve.mjs",
  "editor/ui/index.html", "editor/ui/app.mjs", "editor/ui/style.css",
  "editor/core/container.mjs", "editor/core/header.mjs", "editor/core/items.mjs", "editor/core/progress.mjs",
  "editor/help/header.json", "editor/help/items.json", "editor/help/equipment.json",
  "editor/help/monster.json", "editor/help/palico.json", "editor/help/progress.json",
  "editor/test/roundtrip.mjs", "editor/test/serve.mjs", "editor/test/core-safety.mjs", "editor/test/file-selection.mjs", "editor/test/name-input.mjs",
  "LICENSE",
];
for (const f of editorFiles) if (!fs.existsSync(path.join(ROOT, f))) { console.error("missing", f); process.exit(2); }
const editorZip = zip(editorFiles.map((f) => [f.replace(/^editor\//, ""), read(f)]));
fs.writeFileSync(path.join(OUT, "mhgu-save-editor.zip"), editorZip);

// --- package 2: the item-box patch (V9 3000-slot + zero-CLI migrator) ----------------------------------------
const patchFiles = [
  "patch/INSTALL.md",
  "patch/1.4.0.pchtxt",
  "patch/1.4.0-core-170w.pchtxt",
  "patch/experimental-v8/1.4.0.pchtxt",
  "tools/migrate-save.html",
  "tools/migrate-save-v7.mjs",
  "editor/core/container.mjs",
  "editor/core/header.mjs",
  "editor/core/items.mjs",
  "docs/patches/item-box-v7-plugin-spec.md",
  "docs/patches/issue1-sort-rootcause-20261124.md",
  "LICENSE",
];
for (const f of patchFiles) if (!fs.existsSync(path.join(ROOT, f))) { console.error("missing", f); process.exit(2); }
const patchZip = zip(patchFiles.map((f) => [f.replace(/^patch\//, ""), read(f)]));
fs.writeFileSync(path.join(OUT, "mhgu-item-box-v9.zip"), patchZip);

// --- isolated unpack smoke test (proves packaged archives are self-contained!) ---------------------------------
const smokeRoot = path.join(OUT, `.smoke-unpack-${process.pid}`);
try {
  const patchDir = path.join(smokeRoot, "patch");
  const editorDir = path.join(smokeRoot, "editor");
  const patchCount = unzipToDir(patchZip, patchDir);
  const editorCount = unzipToDir(editorZip, editorDir);
  if (patchCount !== patchFiles.length) throw new Error(`patch zip entry count mismatch: ${patchCount} != ${patchFiles.length}`);
  if (editorCount !== editorFiles.length) throw new Error(`editor zip entry count mismatch: ${editorCount} != ${editorFiles.length}`);
  execFileSync(process.execPath, ["tools/migrate-save-v7.mjs", "--selftest"], { cwd: patchDir, stdio: "pipe" });
  execFileSync(process.execPath, ["--test", "test/core-safety.mjs"], { cwd: editorDir, stdio: "pipe" });
} finally {
  fs.rmSync(smokeRoot, { recursive: true, force: true });
}

// --- checksum manifest -----------------------------------------------------------------------------------------
const manifest = [
  ["mhgu-save-editor.zip", editorZip],
  ["mhgu-item-box-v9.zip", patchZip],
].map(([n, b]) => `${sha(b)}  ${n}  (${b.length} bytes)`).join("\n") + "\n";
fs.writeFileSync(path.join(OUT, "SHA256SUMS.txt"), manifest);
console.log(manifest.trim());
console.log(`\nwritten to ${OUT}`);
