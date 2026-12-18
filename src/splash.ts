/**
 * Custom startup screen (`--splash <file>`): the developer's module written with
 * `defineSplash` of `@drincs/roves-api/splash`. esbuild bundles it, with everything it
 * imports, into `game/roves-splash/` (`splash.js` plus the imported images, fonts, audio and
 * video as hashed files under `assets/`); the player loads `/roves-splash/splash.js` at the
 * start of the game document. The native screen of the first instants (`native`,
 * `holdNative`) is read here, by evaluating the module once in Node, and written to
 * `roves-game.json` `splash`; an `image` native screen is copied to `roves-splash/native.png`.
 *
 * Library choice: esbuild (MIT, maintained, already the bundler under tsup) handles TS, npm
 * imports and asset files, so this file only wires it. In the standalone executable (SEA,
 * Roves Packmaster's sidecar) esbuild's native binary cannot be inlined: the same esbuild
 * version's platform binary is downloaded once from the npm registry, checked against the
 * registry's SHA-512 integrity, cached, and given to esbuild through `ESBUILD_BINARY_PATH`.
 */
import { createHash } from "node:crypto";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import { runInNewContext } from "node:vm";
import { defaultCacheDir } from "./download";
import { RovesError } from "./errors";
import { writeSplashImage } from "./icon";
import { scratchDir } from "./mods";
import { walkDirectory } from "./zip";

/** Folder of the bundled splash in `game/` (and its URL path). */
export const SPLASH_DIR = "roves-splash";
/** The module the player loads (`/roves-splash/splash.js`). */
export const SPLASH_ENTRY = "splash.js";
/** The `image` native screen, copied next to the module. */
export const SPLASH_NATIVE_IMAGE = "native.png";
/** Asset files the bundle copies (imported as their URL). */
const ASSET_EXTENSIONS = [
    ".png",
    ".jpg",
    ".jpeg",
    ".webp",
    ".avif",
    ".gif",
    ".svg",
    ".mp4",
    ".webm",
    ".ogg",
    ".mp3",
    ".wav",
    ".woff",
    ".woff2",
    ".ttf",
    ".otf",
    ".json",
];

export type NativeMode = "roves" | "background" | "image";

/** `roves-game.json` `splash`. */
export interface GameSplash {
    /** The module, relative to `game/`. */
    module: string;
    native: {
        mode: NativeMode;
        /** `#rrggbb` (`background`/`image`). */
        background?: string;
        /** The PNG relative to `game/` (`image`). */
        image?: string;
        /** The Roves loading bar under it (`background`/`image`). */
        bar?: boolean;
    };
    /** The native screen stays until the splash calls `ctx.native.release()`. */
    hold: boolean;
}

export interface SplashBuild {
    /** The `roves-game.json` entry. */
    manifest: GameSplash;
    /** Files to add to the game, relative to `game/` (`roves-splash/...`) -> path on disk. */
    files: { rel: string; file: string }[];
    /**
     * The `image` native screen (`roves-splash/native.png`): always a loose file in `game/`,
     * as the player decodes it before its server starts, even with packed content.
     */
    loose: { rel: string; file: string }[];
    summary: string;
    cleanup: () => Promise<void>;
}

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

function invalid(entry: string, message: string): RovesError {
    return new RovesError(`--splash ${entry}: ${message}`);
}

/** `native` and `holdNative` of the module's default export, checked. */
export function parseSplashConfig(
    value: unknown,
    entry: string,
): { native: GameSplash["native"] & { imageSource?: string }; hold: boolean } {
    if (typeof value !== "object" || value === null) {
        throw invalid(entry, "the default export must be defineSplash({ ... })");
    }
    const def = value as { native?: unknown; holdNative?: unknown; show?: unknown };
    if (typeof def.show !== "function") {
        throw invalid(entry, "the default export has no show(ctx) function");
    }
    if (def.holdNative !== undefined && typeof def.holdNative !== "boolean") {
        throw invalid(entry, "holdNative must be a boolean");
    }
    const native = (def.native ?? { mode: "roves" }) as Record<string, unknown>;
    if (typeof native !== "object" || native === null) {
        throw invalid(entry, "native must be an object");
    }
    const mode = native.mode ?? "roves";
    if (mode !== "roves" && mode !== "background" && mode !== "image") {
        throw invalid(
            entry,
            `native.mode ${JSON.stringify(mode)} is not roves, background or image`,
        );
    }
    const out: GameSplash["native"] & { imageSource?: string } = { mode };
    if (mode !== "roves") {
        const background = native.background ?? "#000000";
        if (typeof background !== "string" || !HEX_COLOR.test(background)) {
            throw invalid(
                entry,
                `native.background must be #rrggbb (got ${JSON.stringify(background)})`,
            );
        }
        out.background = background.toLowerCase();
        if (native.bar !== undefined && typeof native.bar !== "boolean") {
            throw invalid(entry, "native.bar must be a boolean");
        }
        out.bar = native.bar === true;
    }
    if (mode === "image") {
        if (typeof native.image !== "string" || native.image === "") {
            throw invalid(
                entry,
                "native.image must be the path of a PNG, relative to the splash file",
            );
        }
        out.imageSource = native.image;
    }
    return { native: out, hold: def.holdNative === true };
}

/** Whether this process is the standalone executable (no esbuild binary on disk). */
function isSea(): boolean {
    // `process.getBuiltinModule` (Node >= 20.16) keeps the `node:` prefix, which tsup strips
    // from `import()`/`require()`; `node:sea` exists only with that prefix.
    const sea = process.getBuiltinModule?.("node:sea") as { isSea?: () => boolean } | undefined;
    return sea?.isSea?.() === true;
}

/**
 * Inside the SEA, points esbuild at its platform binary (`<cache>/esbuild/<version>/`),
 * downloading it from the npm registry once. Must run before esbuild is first loaded: its
 * module reads `ESBUILD_BINARY_PATH` when it is evaluated.
 */
async function ensureEsbuildBinary(version: string, cacheDir: string): Promise<void> {
    if (process.env.ESBUILD_BINARY_PATH) return;
    const target = `${process.platform}-${process.arch}`;
    const exe = process.platform === "win32" ? "esbuild.exe" : join("bin", "esbuild");
    const dir = join(cacheDir, "esbuild", version, target);
    const binary = join(dir, process.platform === "win32" ? "esbuild.exe" : "esbuild");
    if (!(await stat(binary).catch(() => null))?.isFile()) {
        const pkg = `@esbuild/${target}`;
        const meta = await fetch(`https://registry.npmjs.org/${pkg}/${version}`, {
            headers: { "User-Agent": "roves-cli" },
        });
        if (!meta.ok) {
            throw new RovesError(
                `--splash: esbuild ${version} for ${target}: registry HTTP ${meta.status}`,
            );
        }
        const { dist } = (await meta.json()) as { dist?: { tarball?: string; integrity?: string } };
        const [algorithm, expected] = (dist?.integrity ?? "").split("-", 2);
        if (!dist?.tarball || algorithm !== "sha512" || !expected) {
            throw new RovesError(`--splash: ${pkg}@${version} has no SHA-512 integrity`);
        }
        const response = await fetch(dist.tarball, { headers: { "User-Agent": "roves-cli" } });
        if (!response.ok) {
            throw new RovesError(`--splash: ${dist.tarball}: HTTP ${response.status}`);
        }
        const tgz = Buffer.from(await response.arrayBuffer());
        if (createHash("sha512").update(tgz).digest("base64") !== expected) {
            throw new RovesError(`--splash: ${dist.tarball} does not match its registry integrity`);
        }
        const bytes = tarEntry(gunzipSync(tgz), `package/${exe.split(sep).join("/")}`);
        if (!bytes) throw new RovesError(`--splash: ${pkg}@${version} has no ${exe}`);
        await mkdir(dir, { recursive: true });
        const partial = `${binary}.partial`;
        await writeFile(partial, bytes, { mode: 0o755 });
        await rename(partial, binary);
    }
    process.env.ESBUILD_BINARY_PATH = binary;
}

/** The bytes of `name` in an uncompressed tar (ustar headers, 512-byte blocks). */
export function tarEntry(tar: Buffer, name: string): Buffer | undefined {
    let offset = 0;
    while (offset + 512 <= tar.length) {
        const header = tar.subarray(offset, offset + 512);
        if (header.every((b) => b === 0)) return undefined;
        const field = (start: number, length: number) =>
            header
                .subarray(start, start + length)
                .toString("utf8")
                .replace(/\0.*$/s, "");
        const prefix = field(345, 155);
        const path = prefix ? `${prefix}/${field(0, 100)}` : field(0, 100);
        const size = Number.parseInt(field(124, 12).trim() || "0", 8);
        const start = offset + 512;
        if (path === name) return tar.subarray(start, start + size);
        offset = start + Math.ceil(size / 512) * 512;
    }
    return undefined;
}

type Esbuild = typeof import("esbuild");

/** esbuild's version, defined by `tsup.sea.config.ts` in the standalone executable only. */
declare const __ROVES_ESBUILD_VERSION__: string | undefined;

async function loadEsbuild(cacheDir: string): Promise<Esbuild> {
    if (typeof __ROVES_ESBUILD_VERSION__ === "string" && isSea()) {
        // The version of the inlined JS API; the binary must match it exactly.
        await ensureEsbuildBinary(__ROVES_ESBUILD_VERSION__, cacheDir);
    }
    return import("esbuild");
}

/**
 * Bundles the splash module `entry` (resolved against the current directory) into a scratch
 * folder and reads its native-screen configuration.
 */
export async function buildSplash(
    entry: string,
    options: { cacheDir?: string; log?: (message: string) => void } = {},
): Promise<SplashBuild> {
    const source = resolve(entry);
    if (!(await stat(source).catch(() => null))?.isFile()) {
        throw new RovesError(`--splash ${entry}: no such file`);
    }
    const esbuild = await loadEsbuild(options.cacheDir ?? defaultCacheDir());
    const scratch = await scratchDir("roves-splash-");
    const cleanup = () => rm(scratch, { recursive: true, force: true });
    try {
        const resolveDir = dirname(source);
        const loader = Object.fromEntries(ASSET_EXTENSIONS.map((ext) => [ext, "file" as const]));
        const fail = (error: unknown): never => {
            const messages = (error as { errors?: { text: string }[] }).errors ?? [];
            const text = messages.map((m) => m.text).join("; ") || String(error);
            if (/runSplash/.test(text) || /@drincs\/roves-api\/splash/.test(text)) {
                throw invalid(
                    entry,
                    `${text} (install @drincs/roves-api 0.13.0 or later in the game project)`,
                );
            }
            throw invalid(entry, text);
        };
        // 1. The configuration: the module alone, as CommonJS, evaluated without a DOM.
        const config = await esbuild
            .build({
                entryPoints: [source],
                bundle: true,
                write: false,
                format: "cjs",
                platform: "neutral",
                mainFields: ["module", "main"],
                target: "es2022",
                // Assets are not needed to read the configuration.
                loader: {
                    ...Object.fromEntries(ASSET_EXTENSIONS.map((ext) => [ext, "empty" as const])),
                    ".json": "json",
                },
                logLevel: "silent",
            })
            .catch(fail);
        const code = config.outputFiles?.[0]?.text ?? "";
        const sandbox: { module: { exports: Record<string, unknown> }; exports?: unknown } = {
            module: { exports: {} },
        };
        sandbox.exports = sandbox.module.exports;
        try {
            runInNewContext(code, { ...sandbox, console }, { timeout: 2000, filename: entry });
        } catch (error) {
            throw invalid(
                entry,
                `evaluating the module failed (top-level code must not use the DOM or browser APIs; do that inside show): ${(error as Error).message}`,
            );
        }
        const exported = sandbox.module.exports;
        const parsed = parseSplashConfig(exported.default ?? exported, entry);

        // 2. The browser bundle: the module run by @drincs/roves-api's runSplash.
        const outDir = join(scratch, SPLASH_DIR);
        await esbuild
            .build({
                stdin: {
                    contents: `import definition from ${JSON.stringify(source)};\nimport { runSplash } from "@drincs/roves-api/splash";\nrunSplash(definition);\n`,
                    resolveDir,
                    sourcefile: "roves-splash-loader.js",
                    loader: "js",
                },
                bundle: true,
                format: "esm",
                platform: "browser",
                target: "chrome120",
                outdir: outDir,
                entryNames: "splash",
                assetNames: "assets/[name]-[hash]",
                publicPath: `/${SPLASH_DIR}`,
                loader,
                minify: true,
                legalComments: "none",
                logLevel: "silent",
            })
            .catch(fail);

        const native: GameSplash["native"] = { mode: parsed.native.mode };
        const loose: { rel: string; file: string }[] = [];
        if (parsed.native.background) native.background = parsed.native.background;
        if (parsed.native.bar !== undefined) native.bar = parsed.native.bar;
        if (parsed.native.imageSource) {
            const image = resolve(resolveDir, parsed.native.imageSource);
            let size: [number, number];
            try {
                size = await writeSplashImage(image, join(scratch, SPLASH_NATIVE_IMAGE));
            } catch (error) {
                throw invalid(
                    entry,
                    `native.image ${parsed.native.imageSource}: ${(error as Error).message}`,
                );
            }
            options.log?.(`splash: native image ${size[0]}x${size[1]}`);
            native.image = `${SPLASH_DIR}/${SPLASH_NATIVE_IMAGE}`;
            loose.push({ rel: native.image, file: join(scratch, SPLASH_NATIVE_IMAGE) });
        }
        const files = (await walkDirectory(outDir))
            .filter((rel) => !rel.endsWith("/"))
            .map((rel) => ({ rel: `${SPLASH_DIR}/${rel}`, file: join(outDir, rel) }));
        const manifest: GameSplash = {
            module: `${SPLASH_DIR}/${SPLASH_ENTRY}`,
            native,
            hold: parsed.hold,
        };
        const bytes = (
            await Promise.all([...files, ...loose].map(async ({ file }) => (await stat(file)).size))
        ).reduce((a, b) => a + b, 0);
        return {
            manifest,
            files,
            loose,
            summary: `native=${native.mode} hold=${manifest.hold} files=${files.length} ${(bytes / 1e3).toFixed(1)} kB`,
            cleanup,
        };
    } catch (error) {
        await cleanup();
        throw error;
    }
}

/** Refuses a build that already has a `roves-splash/` folder (the splash's own path). */
export async function checkSplashFree(contentDir: string): Promise<void> {
    const taken = await stat(join(contentDir, SPLASH_DIR)).catch(() => null);
    if (taken) {
        throw new RovesError(
            `${relative(process.cwd(), join(contentDir, SPLASH_DIR)) || SPLASH_DIR} exists: the folder name ${SPLASH_DIR} is reserved for --splash`,
        );
    }
}
