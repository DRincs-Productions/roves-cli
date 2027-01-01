/**
 * MP4 files in the game. The desktop player has no decoders for the usual codecs of an MP4
 * (H.264, HEVC, AAC: patent licences), so `roves bundle` converts those files in the package to
 * VP9 and Opus, which the player decodes (on the GPU where it can). The container and the file
 * name stay the same, so the game's code does not change; the build folder is never modified.
 *
 * ffmpeg does the conversion: the one on the PATH, or the ffmpeg-static build, downloaded on
 * request into the cache. It runs on the developer's machine and is never shipped with a game.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdir, open, rename, rm, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { type DownloadProgress, downloadFile } from "./download";
import { RovesError } from "./errors";
import { type CommandProbe, probeCommand } from "./process";
import { sha256File, walkDirectory } from "./zip";

const MEDIA_EXTENSIONS = new Set([".mp4", ".m4v", ".m4a"]);

const VIDEO_CODECS: Record<string, string> = {
    avc1: "H.264",
    avc3: "H.264",
    hvc1: "HEVC",
    hev1: "HEVC",
    dvh1: "HEVC",
    dvhe: "HEVC",
    mp4v: "MPEG-4",
};
const AUDIO_CODECS: Record<string, string> = { mp4a: "AAC", "ac-3": "AC-3", "ec-3": "E-AC-3" };
/** Codecs the player decodes: their streams are copied as they are. */
const PLAYABLE_VIDEO = new Set(["av01", "vp09", "vp08"]);

/** Encoder settings; part of the cache key, so changing them converts again. */
const VIDEO_ARGS =
    "-c:v libvpx-vp9 -crf 30 -b:v 0 -deadline good -cpu-used 4 -row-mt 1 -tile-columns 2 -g 120 -pix_fmt yuv420p";
// libopus refuses some AAC channel layouts (5.1 side): anything beyond stereo is mixed down.
const AUDIO_ARGS = "-c:a libopus -b:a 128k -af aformat=channel_layouts=stereo|mono";

/** https://github.com/eugeneware/ffmpeg-static: one executable per platform, gzipped. */
const FFMPEG_RELEASE = "b6.1.1";
const FFMPEG_BUILDS: Record<string, { size: number; sha256: string }> = {
    "win32-x64": {
        size: 29_581_307,
        sha256: "8883a3dffbd0a16cf4ef95206ea05283f78908dbfb118f73c83f4951dcc06d77",
    },
    "linux-x64": {
        size: 29_354_986,
        sha256: "bfe8a8fc511530457b528c48d77b5737527b504a3797a9bc4866aeca69c2dffa",
    },
    "linux-arm64": {
        size: 25_568_691,
        sha256: "754a678672298bc68156adff58aa7385a592c2b30b1d0ae8750c45c915c4bac0",
    },
    "darwin-x64": {
        size: 25_296_431,
        sha256: "929b375c1182d956c51f7ac25e0b2b0411fb01f6f407aa15c9758efeb4242106",
    },
    "darwin-arm64": {
        size: 19_246_198,
        sha256: "8923876afa8db5585022d7860ec7e589af192f441c56793971276d450ed3bbfa",
    },
};

export interface UnplayableMedia {
    /** Path in the game, e.g. `assets/intro.mp4`. */
    path: string;
    /** What the player cannot decode, e.g. `["H.264", "AAC"]`. */
    codecs: string[];
    video?: "convert" | "copy";
    audio?: "convert" | "copy";
}

/** The sample entry types (`avc1`, `mp4a`...) of an MP4 file's tracks; none when unreadable. */
async function trackCodecs(path: string): Promise<string[]> {
    const file = await open(path);
    try {
        const { size } = await file.stat();
        const header = Buffer.alloc(16);
        for (let at = 0; at + 8 <= size; ) {
            await file.read(header, 0, 16, at);
            let length = header.readUInt32BE(0);
            if (length === 1) length = Number(header.readBigUInt64BE(8));
            if (length === 0) length = size - at;
            if (length < 8) break;
            if (header.toString("latin1", 4, 8) === "moov") {
                const moov = Buffer.alloc(Math.min(length, size - at));
                await file.read(moov, 0, moov.length, at);
                const codecs: string[] = [];
                // stsd: type, version and flags, entry count, then the first entry's size and type.
                for (let i = moov.indexOf("stsd"); i >= 0; i = moov.indexOf("stsd", i + 4)) {
                    codecs.push(moov.toString("latin1", i + 16, i + 20));
                }
                return codecs;
            }
            at += length;
        }
        return [];
    } finally {
        await file.close();
    }
}

/** The MP4 files of a build that the desktop player cannot play. */
export async function findUnplayableMedia(contentDir: string): Promise<UnplayableMedia[]> {
    const found: UnplayableMedia[] = [];
    for (const path of await walkDirectory(contentDir)) {
        if (!MEDIA_EXTENSIONS.has(extname(path).toLowerCase())) continue;
        const tracks = await trackCodecs(join(contentDir, path));
        const names = (table: Record<string, string>) =>
            tracks.flatMap((track) => table[track] ?? []);
        const [video, audio] = [names(VIDEO_CODECS), names(AUDIO_CODECS)];
        if (video.length + audio.length === 0) continue;
        found.push({
            path,
            codecs: [...new Set([...video, ...audio])],
            video: video.length
                ? "convert"
                : tracks.some((t) => PLAYABLE_VIDEO.has(t))
                  ? "copy"
                  : undefined,
            audio: audio.length
                ? "convert"
                : tracks.some((t) => t === "Opus" || t === "fLaC")
                  ? "copy"
                  : undefined,
        });
    }
    return found;
}

/** What the files are and why MP4 is a poor choice; what happens to them is added by the caller. */
export function describeUnplayableMedia(media: UnplayableMedia[]): string {
    const shown = media.slice(0, 5).map((m) => `${m.path} (${m.codecs.join(", ")})`);
    if (media.length > 5) shown.push(`${media.length - 5} more`);
    return `${media.length} MP4 file${media.length === 1 ? " uses a codec" : "s use codecs"} the desktop player cannot play: ${shown.join(", ")}`;
}

export const MP4_ADVICE =
    "Better not to use MP4 in games: converting here slows down every packaging and loses quality, and the files do not play while you test in the player. Let your build tool convert the media automatically, already during development, to WebM video and Ogg or MP3 audio: for example AssetPack (https://pixijs.io/assetpack/), ready-made setup in https://roves.pixi-vn.com/docs/roves-cef#mp4-files";

const binaryPath = (cacheDir: string) =>
    join(
        cacheDir,
        "ffmpeg",
        FFMPEG_RELEASE,
        process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg",
    );

/** An ffmpeg that can write VP9 and Opus: on the PATH, or installed by {@link installFfmpeg}. */
export async function findFfmpeg(
    cacheDir: string,
    probe: CommandProbe = probeCommand,
): Promise<string | undefined> {
    const encoders = probe("ffmpeg", ["-hide_banner", "-encoders"]) ?? "";
    if (encoders.includes("libvpx-vp9") && encoders.includes("libopus")) return "ffmpeg";
    const installed = binaryPath(cacheDir);
    return (await stat(installed).catch(() => null))?.isFile() ? installed : undefined;
}

function ffmpegBuild() {
    // Windows on Arm runs x64 programs.
    const target = `${process.platform}-${process.platform === "win32" ? "x64" : process.arch}`;
    const build = FFMPEG_BUILDS[target];
    return build && { ...build, target };
}

/** Download size of {@link installFfmpeg} in bytes; undefined when there is no build for this host. */
export function ffmpegDownloadSize(): number | undefined {
    return ffmpegBuild()?.size;
}

/** Downloads ffmpeg into the cache (checked against its SHA-256) and returns its path. */
export async function installFfmpeg(
    cacheDir: string,
    options: {
        log?: (message: string) => void;
        onProgress?: (progress: DownloadProgress) => void;
    } = {},
): Promise<string> {
    const build = ffmpegBuild();
    if (!build) {
        throw new RovesError(
            `no ffmpeg download for ${process.platform}-${process.arch}: install ffmpeg yourself`,
        );
    }
    const binary = binaryPath(cacheDir);
    const url = `https://github.com/eugeneware/ffmpeg-static/releases/download/${FFMPEG_RELEASE}/ffmpeg-${build.target}.gz`;
    const archive = `${binary}.${process.pid}.gz`;
    const partial = `${binary}.${process.pid}.partial`;
    await mkdir(join(binary, ".."), { recursive: true });
    options.log?.(`Downloading ${url}`);
    try {
        await downloadFile(url, archive, options.onProgress);
        if ((await sha256File(archive)) !== build.sha256) throw new Error("wrong SHA-256");
        await pipeline(createReadStream(archive), createGunzip(), createWriteStream(partial));
        await chmod(partial, 0o755);
        await rename(partial, binary);
    } catch (error) {
        throw new RovesError(`cannot install ffmpeg from ${url}: ${(error as Error).message}`);
    } finally {
        await rm(archive, { force: true });
        await rm(partial, { force: true });
    }
    return binary;
}

/** Runs ffmpeg; `onProgress` gets the fraction of the input that is done. */
export type FfmpegRunner = (
    ffmpeg: string,
    args: string[],
    onProgress: (fraction: number) => void,
) => Promise<void>;

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 8);

const seconds = (time: RegExpExecArray) =>
    Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]);

const runFfmpeg: FfmpegRunner = (ffmpeg, args, onProgress) =>
    new Promise((resolvePromise, reject) => {
        const child = spawn(
            ffmpeg,
            ["-hide_banner", "-nostdin", "-nostats", "-progress", "pipe:1", ...args],
            { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
        );
        let errors = "";
        let duration = 0;
        child.stderr.setEncoding("utf8").on("data", (text: string) => {
            errors = (errors + text).slice(-20_000);
            const found = /Duration: (\d+):(\d+):([\d.]+)/.exec(errors);
            if (found && !duration) duration = seconds(found);
        });
        child.stdout.setEncoding("utf8").on("data", (text: string) => {
            const done = /out_time=(\d+):(\d+):([\d.]+)/.exec(text);
            if (done && duration) onProgress(Math.min(1, seconds(done) / duration));
        });
        child.on("error", reject);
        child.on("close", (code) =>
            code === 0
                ? resolvePromise()
                : reject(new Error(errors.trim().split(/\r?\n/).slice(-3).join("\n"))),
        );
    });

/**
 * Converts `media` into `cacheDir`, where a file converted before is reused (same bytes, same
 * settings), and returns the replacements: path in the game -> converted file.
 */
export async function convertMedia(
    contentDir: string,
    media: UnplayableMedia[],
    options: {
        ffmpeg: string;
        cacheDir: string;
        log?: (message: string) => void;
        /** Fraction of all the files, by size. */
        onProgress?: (fraction: number) => void;
        run?: FfmpegRunner;
    },
): Promise<{ rel: string; file: string }[]> {
    const dir = join(options.cacheDir, "media");
    await mkdir(dir, { recursive: true });
    const sizes = await Promise.all(
        media.map(async (m) => (await stat(join(contentDir, m.path))).size),
    );
    const total = sizes.reduce((a, b) => a + b, 0);
    const out: { rel: string; file: string }[] = [];
    let before = 0;
    for (const [i, { path, video, audio }] of media.entries()) {
        const source = join(contentDir, path);
        const size = sizes[i] as number;
        const args = [
            ...(video ? ["-map", "0:v:0"] : []),
            ...(audio ? ["-map", "0:a:0"] : []),
            ...(video === "convert" ? VIDEO_ARGS.split(" ") : video ? ["-c:v", "copy"] : []),
            ...(audio === "convert" ? AUDIO_ARGS.split(" ") : audio ? ["-c:a", "copy"] : []),
            ..."-movflags +faststart -f mp4".split(" "),
        ];
        const key = `${await sha256File(source)}-${hash(args.join(" "))}`;
        const file = join(dir, `${key}.mp4`);
        if (await stat(file).catch(() => null)) {
            options.log?.(`media: ${path}: converted before, reused`);
        } else {
            options.log?.(
                `media: converting ${path} (${i + 1}/${media.length}, ${(size / 1e6).toFixed(1)} MB)`,
            );
            const partial = `${file}.${process.pid}.partial`;
            try {
                await (options.run ?? runFfmpeg)(
                    options.ffmpeg,
                    ["-y", "-i", source, ...args, partial],
                    (fraction) => options.onProgress?.((before + size * fraction) / total),
                );
                await rename(partial, file);
            } catch (error) {
                await rm(partial, { force: true });
                throw new RovesError(
                    `cannot convert ${path} with ffmpeg (--no-convert-mp4 packages it as it is): ${(error as Error).message}`,
                );
            }
        }
        before += size;
        options.onProgress?.(before / total);
        out.push({ rel: path, file });
    }
    return out;
}
