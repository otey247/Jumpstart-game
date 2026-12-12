// The packages the production image installs for the server: each one is there because the server's code loads it.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  dependencies: Record<string, string>;
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

/** An import or re-export statement's source, a bare `import "x"`, or an `import("x")`. */
const IMPORTS =
  /(?:^|\n)\s*(?:import|export)\b[^;'"]*?\bfrom\s+["']([^"']+)["']|(?:^|\n)\s*import\s+["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;

/** Every package the server's source imports, by name: "pg" for "pg", "@fastify/static" for "@fastify/static/x". */
function imported(): Set<string> {
  const names = new Set<string>();
  for (const file of sources(join(root, "src"))) {
    for (const match of readFileSync(file, "utf8").matchAll(IMPORTS)) {
      const source = match[1] ?? match[2] ?? match[3] ?? "";
      if (source.startsWith(".") || source.startsWith("node:")) continue;
      const [scope = "", name = ""] = source.split("/");
      names.add(scope.startsWith("@") ? `${scope}/${name}` : scope);
    }
  }
  return names;
}

describe("the server's production dependencies", () => {
  it("are each imported by its source, so the image carries no package for nothing", () => {
    const used = imported();
    const unused = Object.keys(manifest.dependencies).filter((name) => !used.has(name));
    expect(unused).toEqual([]);
  });

  it("include every package its source imports", () => {
    const listed = new Set(Object.keys(manifest.dependencies));
    const missing = [...imported()].filter((name) => !listed.has(name));
    expect(missing).toEqual([]);
  });
});
