// Synthetic initial checkout. Only aggregate file counts, byte counts and
// directory visits from the slow transfer are retained. Every path and
// every payload is generated here, including the two split files.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const groups = [
  [128, 598576, 60],
  [128, 1910122, 30],
  [128, 1249937, 24],
  [112, 1554927, 57],
  [1, 5233552, 5],
  [128, 1359985, 35],
  [128, 904870, 13],
  [128, 537853, 15],
  [128, 425818, 15],
  [128, 802661, 14],
  [128, 829362, 14],
  [128, 970345, 14],
  [128, 654679, 15],
  [128, 550652, 16],
  [128, 664252, 15],
  [128, 841736, 13],
  [128, 627844, 14],
  [128, 602345, 14],
  [128, 904408, 15],
  [128, 946094, 15],
  [128, 993682, 14],
  [128, 1333830, 13],
  [128, 600997, 14],
  [128, 763066, 15],
  [37, 330345, 11],
  [6, 4091651, 7],
  [128, 2671412, 27],
  [128, 3626057, 34],
  [128, 2418770, 51],
  [128, 1543469, 69],
  [128, 2124759, 26],
  [128, 925649, 59],
  [128, 1754761, 31],
  [128, 2414113, 39],
  [128, 1615260, 21],
  [128, 1229860, 56],
  [128, 2325913, 35],
  [87, 860716, 35],
  [109, 4193403, 41],
  [128, 815803, 53],
  [128, 4029410, 29],
  [128, 975417, 25],
  [128, 3117594, 19],
  [128, 713280, 17],
  [128, 866278, 64],
  [128, 962148, 40],
  [128, 1997207, 20],
  [128, 923714, 36],
  [128, 1331432, 49],
  [42, 1277652, 11],
  [1, 5233552, 5],
  [128, 533674, 30],
  [128, 818892, 14],
  [128, 512647, 15],
  [128, 469909, 14],
  [128, 883669, 15],
  [128, 775073, 14],
  [128, 828891, 14],
  [128, 646522, 16],
  [128, 589824, 15],
  [128, 711133, 14],
  [128, 771784, 14],
  [128, 598408, 13],
  [128, 607478, 15],
  [128, 1172662, 15],
  [128, 685713, 15],
  [128, 1204296, 13],
  [128, 1122515, 14],
  [128, 638587, 15],
  [128, 915466, 14],
  [18, 209293, 9],
  [6, 4091651, 7],
  [128, 2628745, 27],
  [128, 3680049, 34],
  [128, 2387630, 52],
  [128, 1563861, 71],
  [128, 2151582, 24],
  [128, 891029, 60],
  [128, 1782234, 32],
  [128, 2428752, 40],
  [128, 1590546, 23],
  [128, 1083797, 57],
  [128, 2873141, 26],
  [128, 1212276, 18],
  [128, 1245498, 48],
  [128, 751510, 35],
  [49, 4187685, 20],
  [128, 491016, 19],
  [128, 1049107, 4],
  [128, 1542904, 3],
  [128, 1592355, 3],
  [128, 1629315, 24],
  [121, 1915817, 15],
];

export const fileCount = 10957;
export const byteCount = 137698154;

// Separately exercise the compressible path with generated source text.
// Keep every file distinct, with the same lengths, paths and part boundaries
// as the high-entropy fixture. Neither case estimates a particular project.
function source(file: number, length: number) {
  const bytes = Buffer.allocUnsafe(length);
  let offset = 0;
  for (let row = 0; offset < length; row++) {
    const line = `export function item${file}_${row}(n: number) { return (n * ${row + 3} + ${file}) % 65537; }\n`;
    offset += bytes.write(line, offset);
  }
  return bytes;
}

export function generate(root: string, content: "random" | "source" = "random") {
  mkdirSync(root, { mode: 0o700 });
  let files = 0;
  let bytes = 0;
  for (const [i, [count, total, visits]] of groups.entries()) {
    const dir = join(root, "area-" + String(i).padStart(3, "0"));
    const children = Math.max(1, visits - 2);
    for (let j = 0; j < count; j++) {
      const folder = visits < 3 ? dir : join(dir, "group-" + String(j % children).padStart(3, "0"));
      if (j < children) mkdirSync(folder, { recursive: true });
      const length = Math.floor(total / count) + (j < total % count ? 1 : 0);
      const path = join(folder, "module-" + String(files++).padStart(5, "0") + ".bin");
      const data =
        content === "source"
          ? source(files, length)
          : createHash("shake256", { outputLength: length })
              .update("Weave fixture " + files)
              .digest();
      writeFileSync(path, data, { flag: "wx" });
      bytes += data.length;
    }
  }
  assert.equal(files, fileCount);
  assert.equal(bytes, byteCount);
}

if (import.meta.main) {
  const content = process.argv[3] ?? "random";
  if (process.argv.length < 3 || process.argv.length > 4 || !["source", "random"].includes(content))
    throw Error("Specify a new directory and optionally random or source.");
  generate(process.argv[2], content === "source" ? "source" : "random");
}
