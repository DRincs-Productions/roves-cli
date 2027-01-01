import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bundleDesktop, installGame, shellRunsSplash } from "../src/desktop";
import { findPackagedGame } from "../src/mods";
import { parseSplashConfig, tarEntry } from "../src/splash";
import { extractZip } from "../src/zip";
import {
    dist,
    fileNames,
    linuxBase,
    pngFile,
    readZip,
    tempDir,
    windowsBase,
    write,
} from "./helpers";

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/**
 * A game project with a stand-in `@drincs/roves-api` (only `defineSplash`/`runSplash`) and a
 * splash module importing an image.
 */
async function splashProject(root: string, splash: string): Promise<string> {
    await write(root, "package.json", json({ name: "mygame", version: "1.5.2" }));
    await dist(join(root, "dist"));
    const api = "node_modules/@drincs/roves-api";
    await write(
        root,
        `${api}/package.json`,
        json({
            name: "@drincs/roves-api",
            version: "0.13.0",
            type: "module",
            exports: { "./splash": "./splash.mjs" },
        }),
    );
    await write(
        root,
        `${api}/splash.mjs`,
        "export const defineSplash = (d) => d;\nexport function runSplash(d) { globalThis.ran = d; }\n",
    );
    await pngFile(join(root, "src/assets/studio.png"), 64);
    await pngFile(join(root, "src/assets/boot.png"), 128);
    return write(root, "src/splash.ts", splash);
}

const IMAGE_SPLASH = `import { defineSplash } from "@drincs/roves-api/splash";
import studio from "./assets/studio.png";
export default defineSplash({
    native: { mode: "image", image: "./assets/boot.png", background: "#102030", bar: true },
    holdNative: true,
    async show(ctx: { root: ShadowRoot }) {
        ctx.root.innerHTML = \`<img src="\${studio}">\`;
    },
});
`;

describe("--splash", () => {
    it("installs a build with its splash in an unzipped player", async () => {
        const tmp = await tempDir();
        const project = join(tmp, "game");
        await splashProject(project, IMAGE_SPLASH);
        await write(
            project,
            "package.json",
            json({ name: "mygame", version: "1.5.2", roves: { splash: "src/splash.ts" } }),
        );
        const playerDir = join(tmp, "player");
        await extractZip(await windowsBase(tmp), playerDir);
        const player = await findPackagedGame(playerDir);
        await write(player.gameDir, "stale.js", "old");
        const install = (shellVersion: string) =>
            installGame({ contentDir: join(project, "dist"), playerDir, shellVersion });

        const { gameDir, identity } = await install("v0.10.5");
        expect(await readdir(gameDir)).not.toContain("stale.js");
        expect((await readdir(join(gameDir, "roves-splash"))).sort()).toEqual([
            "assets",
            "native.png",
            "splash.js",
        ]);
        expect(JSON.parse(await readFile(join(gameDir, "roves-game.json"), "utf8"))).toEqual(
            identity,
        );
        expect(identity?.splash?.module).toBe("roves-splash/splash.js");

        // A player from before custom startup screens runs the game without it.
        const old = await install("v0.10.0");
        expect(old.identity?.splash).toBeUndefined();
        expect(old.warnings.join()).toContain("left out");
        expect(await readdir(gameDir)).not.toContain("roves-splash");
    });

    it("takes the module from the game's package.json, unless told not to", async () => {
        const tmp = await tempDir();
        const project = join(tmp, "game");
        await splashProject(project, IMAGE_SPLASH);
        const shellZip = await linuxBase(tmp);
        const bundle = async (splash: unknown, options: { splash?: false } = {}) => {
            await write(
                project,
                "package.json",
                json({ name: "mygame", version: "1.5.2", roves: { splash } }),
            );
            const [result] = await bundleDesktop({
                contentDir: join(project, "dist"),
                platforms: ["linux"],
                shellZip,
                outDir: join(tmp, "out"),
                extract: false,
                ...options,
            });
            const zip = await readZip(result?.archivePath as string);
            return JSON.parse((zip.get("roves-game/game/roves-game.json")?.bytes ?? "").toString())
                .splash;
        };
        expect(await bundle("./src/splash.ts")).toMatchObject({ module: "roves-splash/splash.js" });
        expect(await bundle("./src/splash.ts", { splash: false })).toBeUndefined();
        await expect(bundle("./missing.ts")).rejects.toThrow(/missing\.ts: no such file/);
        await expect(bundle(3)).rejects.toThrow(/"roves\.splash" must be the path/);
    });

    it("bundles the module, its images and the native image into game/roves-splash", async () => {
        const tmp = await tempDir();
        const project = join(tmp, "game");
        const splash = await splashProject(project, IMAGE_SPLASH);
        for (const layout of ["files", "archive"] as const) {
            const [result] = await bundleDesktop({
                contentDir: join(project, "dist"),
                platforms: ["windows"],
                shellZip: await windowsBase(join(tmp, layout)),
                splash,
                contentLayout: layout,
                outDir: join(tmp, `out-${layout}`),
                extract: false,
                patchExe: async () => {},
            });
            const zip = await readZip(result?.archivePath as string);
            const identity = JSON.parse(
                (zip.get("roves-game/game/roves-game.json")?.bytes ?? "").toString(),
            );
            expect(identity.splash).toEqual({
                module: "roves-splash/splash.js",
                native: {
                    mode: "image",
                    background: "#102030",
                    bar: true,
                    image: "roves-splash/native.png",
                },
                hold: true,
            });
            const names = fileNames(zip);
            expect(names).toContain("roves-game/game/roves-splash/native.png");
            if (layout === "files") {
                const module = zip.get("roves-game/game/roves-splash/splash.js")?.bytes.toString();
                expect(module).toMatch(/\/roves-splash\/assets\/studio-[A-Z0-9]+\.png/);
                expect(module).toContain("ran");
                expect(
                    names.some((n) => /game\/roves-splash\/assets\/studio-.*\.png$/.test(n)),
                ).toBe(true);
            } else {
                // Packed: the bundle is in the archives; only the native image stays loose.
                expect(
                    names.filter(
                        (n) => n.startsWith("roves-game/game/roves-splash/") && !n.endsWith("/"),
                    ),
                ).toEqual(["roves-game/game/roves-splash/native.png"]);
                expect(names).toContain("roves-game/game/code.pack");
            }
        }
    });

    it("refuses bad configurations, DOM use at the top level and a taken folder", async () => {
        const tmp = await tempDir();
        const bundle = async (project: string, splash: string, name: string) =>
            bundleDesktop({
                contentDir: join(project, "dist"),
                platforms: ["linux"],
                shellZip: await linuxBase(join(tmp, name)),
                splash,
                outDir: join(tmp, `out-${name}`),
            });
        const dom = join(tmp, "dom");
        await expect(
            bundle(
                dom,
                await splashProject(dom, 'document.title = "x";\nexport default { show() {} };\n'),
                "dom",
            ),
        ).rejects.toThrow(/top-level code must not use the DOM/);
        const mode = join(tmp, "mode");
        await expect(
            bundle(
                mode,
                await splashProject(
                    mode,
                    'export default { native: { mode: "video" }, show() {} };\n',
                ),
                "mode",
            ),
        ).rejects.toThrow(/native.mode "video"/);
        const taken = join(tmp, "taken");
        const splash = await splashProject(taken, "export default { show() {} };\n");
        await write(taken, "dist/roves-splash/x.js", "");
        await expect(bundle(taken, splash, "taken")).rejects.toThrow(/reserved for --splash/);
        await expect(
            bundleDesktop({
                contentDir: join(taken, "dist"),
                platforms: ["linux"],
                splash,
                shellVersion: "v0.10.0",
                outDir: join(tmp, "old"),
            }),
        ).rejects.toThrow(/--splash needs the player v0.10.1 or later/);
    });

    it("parses the native screen", () => {
        const show = () => {};
        expect(parseSplashConfig({ show }, "s.ts")).toEqual({
            native: { mode: "roves" },
            hold: false,
        });
        expect(
            parseSplashConfig(
                { show, native: { mode: "background", background: "#AABBCC" } },
                "s.ts",
            ),
        ).toEqual({
            native: { mode: "background", background: "#aabbcc", bar: false },
            hold: false,
        });
        expect(() =>
            parseSplashConfig({ show, native: { mode: "background", background: "red" } }, "s.ts"),
        ).toThrow(/#rrggbb/);
        expect(() => parseSplashConfig({ native: { mode: "roves" } }, "s.ts")).toThrow(
            /show\(ctx\)/,
        );
        expect(() => parseSplashConfig({ show, native: { mode: "image" } }, "s.ts")).toThrow(
            /native.image/,
        );
        expect(shellRunsSplash("v0.10.1")).toBe(true);
        expect(shellRunsSplash("v0.10.0")).toBe(false);
    });

    it("reads one file of a tar", async () => {
        const header = (name: string, size: number) => {
            const block = Buffer.alloc(512);
            block.write(name, 0, "utf8");
            block.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "utf8");
            return block;
        };
        const body = Buffer.from("binary");
        const tar = Buffer.concat([
            header("package/README.md", 3),
            Buffer.concat([Buffer.from("abc"), Buffer.alloc(509)]),
            header("package/bin/esbuild", body.length),
            Buffer.concat([body, Buffer.alloc(512 - body.length)]),
            Buffer.alloc(1024),
        ]);
        expect(tarEntry(tar, "package/bin/esbuild")?.toString()).toBe("binary");
        expect(tarEntry(tar, "package/esbuild.exe")).toBeUndefined();
    });
});
