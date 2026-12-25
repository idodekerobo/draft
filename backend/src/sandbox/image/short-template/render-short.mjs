import { mkdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderMedia, renderStill, selectComposition } from "@remotion/renderer";
import { problems } from "./validate.mjs";

const USAGE = "Usage: render-short <input.json> <output folder>\nWrites short.mp4 and cover.jpg, and prints their details as JSON.";
const TIME_LIMIT_MS = 10 * 60_000;

function fail(message) {
  console.error(message);
  process.exit(1);
}

const [inputPath, outputPath] = process.argv.slice(2);
if (!inputPath || !outputPath) fail(USAGE);

let inputProps;
try {
  inputProps = JSON.parse(await readFile(inputPath, "utf8"));
} catch (error) {
  fail(`Could not read ${inputPath} as JSON: ${error.message}`);
}
const found = problems(inputProps);
if (found.length) fail(found.join("\n"));

const outDir = resolve(outputPath);
await mkdir(outDir, { recursive: true });
const video = join(outDir, "short.mp4");
const cover = join(outDir, "cover.jpg");
const serveUrl = fileURLToPath(new URL("./build", import.meta.url));
// Remotion looks for its Chrome under the current folder, so render from the template's own folder, wherever the caller is.
process.chdir(fileURLToPath(new URL(".", import.meta.url)));
const concurrency = Number(process.env.SHORT_CONCURRENCY) || 2;
const startedAt = Date.now();
setTimeout(() => fail("The render took more than 10 minutes, so it was stopped."), TIME_LIMIT_MS).unref();

const composition = await selectComposition({ serveUrl, id: "Short", inputProps });
await renderStill({ composition, serveUrl, output: cover, inputProps, imageFormat: "jpeg", jpegQuality: 85 });
await renderMedia({ composition, serveUrl, codec: "h264", outputLocation: video, inputProps, concurrency, muted: true });

const size = async (path) => (await stat(path)).size;
console.log(JSON.stringify({
  video: { path: video, sizeBytes: await size(video) },
  cover: { path: cover, sizeBytes: await size(cover) },
  durationSeconds: Math.round((composition.durationInFrames / composition.fps) * 10) / 10,
  renderSeconds: Math.round((Date.now() - startedAt) / 100) / 10,
}));
process.exit(0);
