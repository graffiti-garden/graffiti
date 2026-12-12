import * as esbuild from "esbuild";
await esbuild.build({
  entryPoints: ["src/index.ts"],
  bundle: true,
  platform: "browser",
  format: "esm",
  splitting: true,
  minify: true,
  sourcemap: true,
  outdir: "dist/browser",
});
for (const format of ["esm", "cjs"] as const) {
  await esbuild.build({
    entryPoints: ["src/index.ts"],
    bundle: true,
    packages: "external",
    platform: "neutral",
    format,
    sourcemap: true,
    outdir: `dist/${format}`,
  });
}
