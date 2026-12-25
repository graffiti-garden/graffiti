import { build } from "esbuild";
import { writeFile } from "node:fs/promises";

const options = { entryPoints: ["src/index.ts"], target: "es2022", bundle: true, sourcemap: true };
await build({ ...options, platform: "browser", minify: true, format: "esm", outdir: "dist/browser" });

for (const format of ["esm", "cjs"] as const) {
  await build({ ...options, platform: "neutral", packages: "external", format, outdir: `dist/${format}` });
}
await writeFile("dist/cjs/package.json", '{"type":"commonjs"}\n');
