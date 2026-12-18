import { readFileSync } from "node:fs";
import { defineConfig } from "tsup";

/** The inlined esbuild JS API needs its exact binary (`src/splash.ts`, downloaded at run time). */
const esbuildVersion: string = JSON.parse(
    readFileSync(new URL("./node_modules/esbuild/package.json", import.meta.url), "utf8"),
).version;

/**
 * One self-contained CommonJS script for the Node.js Single Executable Application: a SEA can
 * only run a single CommonJS file with built-in modules, so every dependency is inlined.
 */
export default defineConfig({
    entry: { roves: "src/sea.ts" },
    outDir: "dist-sea",
    format: ["cjs"],
    platform: "node",
    target: "node22",
    bundle: true,
    noExternal: [/.*/],
    splitting: false,
    treeshake: true,
    minify: false,
    sourcemap: false,
    dts: false,
    clean: true,
    loader: { ".txt": "text", ".tmpl": "text" },
    define: { __ROVES_ESBUILD_VERSION__: JSON.stringify(esbuildVersion) },
    esbuildPlugins: [
        {
            // `debug` (a transitive dependency) optionally requires supports-color inside a
            // try/catch; in a SEA that require() of a non-built-in module prints a warning, so it
            // is bundled as an empty module instead.
            name: "empty-optional-modules",
            setup(build) {
                build.onResolve({ filter: /^supports-color$/ }, () => ({
                    path: "supports-color",
                    namespace: "empty-module",
                }));
                build.onLoad({ filter: /.*/, namespace: "empty-module" }, () => ({
                    contents: "module.exports = {};",
                    loader: "js",
                }));
            },
        },
    ],
    outExtension() {
        return { js: ".cjs" };
    },
});
