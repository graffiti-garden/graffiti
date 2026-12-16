import * as esbuild from "esbuild";
import { glob } from "node:fs/promises";

await esbuild.build({
  entryPoints: ["src/index.ts"],
  platform: "browser",
  bundle: true,
  sourcemap: true,
  splitting: true,
  minify: true,
  format: "esm",
  outdir: "dist/browser",
});

const entryPoints = await Array.fromAsync(glob("src/**/*.ts", {
  exclude: ["**/tests/**", "**/*.spec.ts"],
}));

for (const format of ["esm", "cjs"] as const) {
  await esbuild.build({
    entryPoints,
    platform: "neutral",
    sourcemap: true,
    format,
    outdir: `dist/${format}`,
  });
}
