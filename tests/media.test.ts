import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { planArchives } from "../src/content";
import { bundleDesktop } from "../src/desktop";
import { convertMedia, findUnplayableMedia } from "../src/media";
import { dist, readZip, tempDir, windowsBase, write } from "./helpers";

function box(type: string, ...parts: Buffer[]): Buffer {
    const body = Buffer.concat(parts);
    const header = Buffer.alloc(8);
    header.writeUInt32BE(body.length + 8);
    header.write(type, 4, "latin1");
    return Buffer.concat([header, body]);
}

/** An MP4 with the boxes that say its codecs, `moov` last as ffmpeg writes it. */
function mp4(...codecs: string[]): Buffer {
    const stsd = (codec: string) =>
        box("stsd", Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), box(codec, Buffer.alloc(70)));
    return Buffer.concat([
        box("ftyp", Buffer.from("isom")),
        box("mdat", Buffer.from("avc1 in the data is not a track")),
        box("moov", ...codecs.map((c) => box("trak", stsd(c)))),
    ]);
}

async function game(): Promise<string> {
    const root = await dist(join(await tempDir(), "dist"));
    await write(root, "assets/intro.mp4", mp4("avc1", "mp4a"));
    await write(root, "assets/mixed.MP4", mp4("av01", "mp4a"));
    await write(root, "assets/song.m4a", mp4("mp4a"));
    await write(root, "assets/fine.mp4", mp4("vp09", "Opus"));
    await write(root, "assets/broken.mp4", "not an mp4");
    return root;
}

afterEach(() => vi.unstubAllEnvs());

describe("MP4 files", () => {
    it("finds the ones with codecs the player cannot play", async () => {
        expect(await findUnplayableMedia(await game())).toEqual([
            {
                path: "assets/intro.mp4",
                codecs: ["H.264", "AAC"],
                video: "convert",
                audio: "convert",
            },
            { path: "assets/mixed.MP4", codecs: ["AAC"], video: "copy", audio: "convert" },
            { path: "assets/song.m4a", codecs: ["AAC"], video: undefined, audio: "convert" },
        ]);
    });

    it("converts each file once and packs it in place of the original", async () => {
        const root = await game();
        const cacheDir = await tempDir();
        const runs: string[][] = [];
        const fractions: number[] = [];
        const convert = async () =>
            convertMedia(root, await findUnplayableMedia(root), {
                ffmpeg: "ffmpeg",
                cacheDir,
                onProgress: (f) => fractions.push(f),
                run: async (_ffmpeg, args, progress) => {
                    runs.push(args);
                    progress(0.5);
                    await writeFile(args.at(-1) as string, "converted");
                },
            });
        const files = await convert();
        expect(files.map((f) => f.rel)).toEqual([
            "assets/intro.mp4",
            "assets/mixed.MP4",
            "assets/song.m4a",
        ]);
        expect(await readFile(files[0]?.file as string, "utf8")).toBe("converted");
        expect(runs[0]).toContain("libvpx-vp9");
        expect(runs[1]?.join(" ")).toContain("-c:v copy -c:a libopus");
        expect(runs[2]).not.toContain("0:v:0");
        expect(fractions.at(-1)).toBe(1);
        expect(await convert()).toEqual(files);
        expect(runs).toHaveLength(3);

        const packed = (await planArchives(root, 1e9, files)).flatMap((a) => a.files);
        const intro = packed.filter((f) => f.rel === "assets/intro.mp4");
        expect(intro.map((f) => f.path)).toEqual([files[0]?.file]);
    });

    it("names the file and the way out when ffmpeg fails", async () => {
        const root = await game();
        await expect(
            convertMedia(root, await findUnplayableMedia(root), {
                ffmpeg: "ffmpeg",
                cacheDir: await tempDir(),
                run: async () => {
                    throw new Error("Invalid data");
                },
            }),
        ).rejects.toThrow(/assets\/intro\.mp4.*--no-convert-mp4.*Invalid data/s);
    });

    it("without ffmpeg asks, then packages the originals with a warning", async () => {
        const root = await game();
        const tmp = await tempDir();
        vi.stubEnv("PATH", "");
        vi.stubEnv("Path", "");
        const installFfmpeg = vi.fn(async () => false);
        const [result] = await bundleDesktop({
            contentDir: root,
            platforms: ["windows"],
            shellZip: await windowsBase(tmp),
            cacheDir: join(tmp, "cache"),
            outDir: join(tmp, "out"),
            contentLayout: "files",
            patchExe: async () => {},
            extract: false,
            installFfmpeg,
        });
        expect(installFfmpeg).toHaveBeenCalledOnce();
        expect(result?.warnings.join()).toMatch(/3 MP4 files.*will not play.*AssetPack/);
        const zip = await readZip(result?.archivePath as string);
        expect(zip.get("roves-game/game/assets/intro.mp4")?.bytes).toEqual(mp4("avc1", "mp4a"));
    });
});
