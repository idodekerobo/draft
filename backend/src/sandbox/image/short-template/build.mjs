// Runs once when the image is built: downloads Chrome Headless Shell and bundles the template.
import { fileURLToPath } from "node:url";
import { bundle } from "@remotion/bundler";
import { ensureBrowser } from "@remotion/renderer";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
await ensureBrowser();
await bundle({ entryPoint: here("./src/index.ts"), outDir: here("./build") });
