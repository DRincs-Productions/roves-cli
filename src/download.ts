/**
 * Fetches and caches the prebuilt desktop player packages (`roves_shell_<platform>[_steam|_mcp].zip`)
 * of an engine release. The cache keeps the downloaded zip itself, never an extraction: the
 * assembly copies its entries as they are, so Unix modes and symlinks survive on every host.
 */
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import envPaths from "env-paths";
import {
    assetUrl,
    PINNED_SHELL_VERSION,
    RELEASE_DOWNLOAD_BASE,
    RELEASES_API,
    SHELL_RANGE,
    validateShellVersion,
} from "./constants";
import { RovesError } from "./errors";
import { ZipReader } from "./zip";

/**
 * The user cache directory of this tool (`ROVES_CACHE_DIR` overrides it): e.g.
 * `%LOCALAPPDATA%\roves\Cache`, `~/Library/Caches/roves`, `~/.cache/roves`.
 */
export function defaultCacheDir(): string {
    return process.env.ROVES_CACHE_DIR || envPaths("roves", { suffix: "" }).cache;
}

/** `<cacheDir>/shells/<version>/<asset without .zip>/<asset>`. */
export function shellCachePath(asset: string, version: string, cacheDir = defaultCacheDir()) {
    const dir = join(cacheDir, "shells", version, asset.replace(/\.zip$/, ""));
    return { dir, zip: join(dir, asset), marker: join(dir, ".complete") };
}

export interface DownloadProgress {
    received: number;
    /** 0 when the server sends no length. */
    total: number;
}

class HttpError extends Error {
    constructor(
        readonly status: number,
        message: string,
    ) {
        super(message);
    }
}

export async function downloadFile(
    url: string,
    dest: string,
    onProgress?: (progress: DownloadProgress) => void,
): Promise<void> {
    const response = await fetch(url, {
        redirect: "follow",
        headers: { "User-Agent": "roves-cli" },
    });
    if (!response.ok || !response.body) {
        throw new HttpError(response.status, `HTTP ${response.status} ${response.statusText}`);
    }
    const total = Number(response.headers.get("content-length") ?? 0) || 0;
    let received = 0;
    const counter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
            received += chunk.length;
            onProgress?.({ received, total });
            callback(null, chunk);
        },
    });
    await pipeline(
        Readable.fromWeb(response.body as ReadableStream),
        counter,
        createWriteStream(dest),
    );
}

export interface EnsureShellAssetOptions {
    /** Engine release tag (default: the pinned `PINNED_SHELL_VERSION`). */
    version?: string;
    /** Never read or write the cache: download into a temporary directory (see `cleanup`). */
    noCache?: boolean;
    /** Download again even when a complete cached copy exists. */
    refresh?: boolean;
    cacheDir?: string;
    /** Release download base URL (tests, mirrors). */
    baseUrl?: string;
    attempts?: number;
    retryDelayMs?: number;
    onProgress?: (progress: DownloadProgress) => void;
    log?: (message: string) => void;
}

export interface ShellAsset {
    /** Path of the zip. */
    path: string;
    url: string;
    version: string;
    fromCache: boolean;
    /** Removes a temporary (`noCache`) download; a no-op for cached files. */
    cleanup: () => Promise<void>;
}

async function exists(path: string): Promise<boolean> {
    return (await stat(path).catch(() => null)) !== null;
}

export interface ResolveShellVersionOptions {
    cacheDir?: string;
    /** GitHub API URL of the release list (tests, mirrors). */
    apiUrl?: string;
    /** How long a resolved range is reused before asking GitHub again (default 1 hour). */
    maxAgeMs?: number;
    /** Reads a JSON document (tests). */
    fetchJson?: (url: string, headers: Record<string, string>) => Promise<unknown>;
    env?: NodeJS.ProcessEnv;
    log?: (message: string) => void;
}

/** Newest `vMAJOR.MINOR.N` tag in `tags`, or undefined. */
function newestPatch(tags: string[], major: string, minor: string): string | undefined {
    let best: [number, string] | undefined;
    for (const tag of tags) {
        const match = /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag);
        if (!match || match[1] !== major || match[2] !== minor) continue;
        const patch = Number(match[3]);
        if (!best || patch > best[0]) best = [patch, tag];
    }
    return best?.[1];
}

/**
 * An exact engine release tag for `spec`: a tag is returned as it is; a patch range such as
 * `v0.9.x` becomes the newest published, non-prerelease `v0.9.N` (GitHub API; `GITHUB_TOKEN` or
 * `GH_TOKEN` is used when set, to avoid the anonymous rate limit). The answer is cached for
 * `maxAgeMs`; when GitHub cannot be reached, the last answer or the newest player already in
 * the cache is used.
 */
export async function resolveShellVersion(
    spec: string,
    options: ResolveShellVersionOptions = {},
): Promise<string> {
    const version = validateShellVersion(spec);
    const range = SHELL_RANGE.exec(version);
    if (!range) return version;
    const [, major, minor] = range as unknown as [string, string, string];
    const cacheDir = options.cacheDir ?? defaultCacheDir();
    const memo = join(cacheDir, "shells", `resolved-${version}.json`);
    const maxAge = options.maxAgeMs ?? 3_600_000;
    const log = options.log ?? (() => {});
    const remembered = await readFile(memo, "utf8")
        .then((text) => JSON.parse(text) as { version?: string; at?: number })
        .catch(() => undefined);
    if (remembered?.version && Date.now() - (remembered.at ?? 0) < maxAge) {
        return remembered.version;
    }
    const env = options.env ?? process.env;
    const token = env.GITHUB_TOKEN || env.GH_TOKEN;
    const headers: Record<string, string> = {
        accept: "application/vnd.github+json",
        "user-agent": "roves-cli",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
    const fetchJson =
        options.fetchJson ??
        (async (url: string, h: Record<string, string>) => {
            const response = await fetch(url, { headers: h });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return response.json();
        });
    try {
        const releases = (await fetchJson(options.apiUrl ?? RELEASES_API, headers)) as {
            tag_name?: string;
            draft?: boolean;
            prerelease?: boolean;
        }[];
        const tags = releases
            .filter((r) => !r.draft && !r.prerelease && typeof r.tag_name === "string")
            .map((r) => r.tag_name as string);
        const found = newestPatch(tags, major, minor);
        if (!found) throw new RovesError(`no published Roves release matches ${version}`);
        await mkdir(dirname(memo), { recursive: true });
        await writeFile(memo, JSON.stringify({ version: found, at: Date.now() }));
        log(`${version} -> ${found}`);
        return found;
    } catch (error) {
        if (error instanceof RovesError) throw error;
        const cached = await readdir(join(cacheDir, "shells")).catch(() => [] as string[]);
        const fallback = remembered?.version ?? newestPatch(cached, major, minor);
        if (fallback) {
            log(
                `cannot list the Roves releases (${(error as Error).message}): using ${fallback} for ${version}`,
            );
            return fallback;
        }
        throw new RovesError(
            `cannot resolve ${version}: the Roves release list is unreachable (${(error as Error).message}) and no matching player is cached; pass an exact --shell-version such as ${version.replace(/x$/, "0")}`,
        );
    }
}

/**
 * Returns a local copy of release asset `asset`: the cached one when complete, else a fresh
 * download (retried on network errors, never on HTTP 404). A download is accepted only once its
 * zip central directory reads back, so a truncated file is never cached.
 */
export async function ensureShellAsset(
    asset: string,
    options: EnsureShellAssetOptions = {},
): Promise<ShellAsset> {
    const version = await resolveShellVersion(options.version ?? PINNED_SHELL_VERSION, {
        cacheDir: options.cacheDir,
        log: options.log,
    });
    const url = assetUrl(asset, version, options.baseUrl ?? RELEASE_DOWNLOAD_BASE);
    const log = options.log ?? (() => {});
    const noop = async () => {};

    let dir: string;
    let zipPath: string;
    let marker: string | undefined;
    if (options.noCache) {
        dir = await mkdtemp(join(tmpdir(), "roves-shell-"));
        zipPath = join(dir, asset);
    } else {
        const paths = shellCachePath(asset, version, options.cacheDir);
        dir = paths.dir;
        zipPath = paths.zip;
        marker = paths.marker;
        if (!options.refresh && (await exists(marker)) && (await exists(zipPath))) {
            log(`Using cached ${asset} (${version}): ${zipPath}`);
            return { path: zipPath, url, version, fromCache: true, cleanup: noop };
        }
        await rm(dir, { recursive: true, force: true });
        await mkdir(dir, { recursive: true });
    }

    const attempts = options.attempts ?? 3;
    const partial = `${zipPath}.partial`;
    let lastError = "";
    for (let attempt = 1; attempt <= attempts; attempt++) {
        log(`Downloading ${url}${attempt > 1 ? ` (attempt ${attempt}/${attempts})` : ""}`);
        try {
            await downloadFile(url, partial, options.onProgress);
            (await ZipReader.open(partial)).close();
            await rename(partial, zipPath);
            lastError = "";
            break;
        } catch (error) {
            await rm(partial, { force: true });
            if (error instanceof HttpError && error.status === 404) {
                await rm(dir, { recursive: true, force: true });
                throw new RovesError(
                    `cannot download ${url}: HTTP 404 (is the Roves release ${version} published with ${asset}?)`,
                );
            }
            lastError = (error as Error).message;
            if (attempt < attempts) {
                await new Promise((r) => setTimeout(r, (options.retryDelayMs ?? 2000) * attempt));
            }
        }
    }
    if (lastError) {
        await rm(dir, { recursive: true, force: true });
        throw new RovesError(`downloading ${url} failed after ${attempts} attempts: ${lastError}`);
    }
    if (marker) await writeFile(marker, "1");
    const cleanup = options.noCache
        ? async () => {
              await rm(dir, { recursive: true, force: true });
          }
        : noop;
    return { path: zipPath, url, version, fromCache: false, cleanup };
}
