// One disposable decoder per requested preview. The caller passes only
// the private object path. No project, journal, login or service handles.
import sharp from "sharp";
import { readFile } from "node:fs/promises";
import { PDFiumLibrary } from "@hyzyla/pdfium";
import heic from "heic-decode";

const [file, type, action, number] = process.argv.slice(2);
const page = Number(number);
sharp.concurrency(1);
sharp.cache(false);
async function image(source) {
  let bytes = await source
    .rotate()
    .resize({ width: 2048, height: 2048, fit: "inside", withoutEnlargement: true })
    .png()
    .toBuffer();
  // Bound the derivative when a noisy photo expands into a large PNG.
  while (bytes.length > 3 * 1024 * 1024) {
    const { width, height } = await sharp(bytes).metadata();
    bytes = await sharp(bytes)
      .resize({ width: Math.ceil(width * 0.8), height: Math.ceil(height * 0.8), fit: "inside" })
      .png()
      .toBuffer();
  }
  return { png: bytes.toString("base64") };
}
async function preview() {
  if (type === "application/pdf") {
    const lib = await PDFiumLibrary.init();
    const doc = await lib.loadDocument(await readFile(file));
    const pages = doc.getPageCount();
    if (page < 1 || page > pages) throw Error("Page unavailable");
    const p = doc.getPage(page - 1);
    if (action !== "render") return { pages, text: p.getText() };
    const { originalWidth, originalHeight } = p.getOriginalSize();
    const scale = Math.min(2, 2048 / Math.max(originalWidth, originalHeight));
    const { width, height, data } = await p.render({ scale, colorSpace: "RGBA" });
    return { pages, ...(await image(sharp(data, { raw: { width, height, channels: 4 } }))) };
  }
  if (type === "image/heic" || type === "image/heif") {
    if (page !== 1) throw Error();
    const { data, width, height } = await heic({ buffer: await readFile(file) });
    return image(sharp(data, { raw: { width, height, channels: 4 } }));
  }
  const source = sharp(file, { page: page - 1, pages: 1 });
  const metadata = await source.metadata();
  return { pages: metadata.pages ?? 1, ...(await image(source)) };
}
try {
  process.stdout.write(JSON.stringify(await preview()));
} catch {
  process.exitCode = 1;
}
