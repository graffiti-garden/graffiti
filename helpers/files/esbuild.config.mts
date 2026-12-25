import { build } from "esbuild";

for (const target of ["browser", "esm", "cjs"] as const) {
  await build({
    entryPoints: ["src/index.ts"],
    bundle: true,
    platform: target === "browser" ? "browser" : "neutral",
    packages: target === "browser" ? "bundle" : "external",
    format: target === "cjs" ? "cjs" : "esm",
    minify: target === "browser",
    sourcemap: true,
    outfile: `dist/${target}/index.${target === "cjs" ? "cjs" : "js"}`,
  });
}
