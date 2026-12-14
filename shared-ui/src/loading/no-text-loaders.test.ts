import { expect, test } from "bun:test";
import { Glob } from "bun";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");
const SOURCES = ["shared-ui/src", "apps/web/app", "apps/web/components", "apps/desktop/src/app"];
// A wait written as text in place of content. Button labels ("Loading…" while saving) do not match.
const TEXT_LOADER = /(>\s*|title=")(Loading|Checking)\b[^<>"{}]*(…|&apos;)/;

test("waits for data show a skeleton, not a line of text", async () => {
  const found = new Set<string>();
  for (const source of SOURCES) {
    for await (const file of new Glob("**/*.tsx").scan(join(ROOT, source))) {
      if (file.includes(".test.")) continue;
      if (TEXT_LOADER.test(await Bun.file(join(ROOT, source, file)).text())) found.add(`${source}/${file}`);
    }
  }
  expect([...found]).toEqual([]);
});
