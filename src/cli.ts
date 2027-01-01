/**
 * The `roves` command: a thin commander layer over the programmatic API (`src/index.ts`).
 * Logs go to stderr; results (paths, `--json`) go to stdout, so scripts can capture them.
 */
import { copyFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Command, Option } from "commander";
import { version as cliVersion } from "../package.json";
import {
    assetName,
    DESKTOP_PLATFORMS,
    hostPlatform,
    MOBILE_ENGINE_VERSION,
    PINNED_SHELL_VERSION,
    parsePlatforms,
    validateShellVersion,
} from "./constants";
import { DEFAULT_COMPRESSION_LEVEL, parseArchiveSize, validateCompressionLevel } from "./content";
import { bundleDesktop } from "./desktop";
import { type DownloadProgress, defaultCacheDir, ensureShellAsset } from "./download";
import { RovesError } from "./errors";
import { ffmpegDownloadSize, findFfmpeg, findUnplayableMedia, MP4_ADVICE } from "./media";
import { ANDROID_ORIENTATIONS, buildAndroid, buildIos } from "./mobile";
import { type CreateModOptions, createMod } from "./create";
import { askCreateOptions, askInstallFfmpeg } from "./create-prompts";
import { checkMod, devMod, initMod, packMod } from "./mods";

/** The API functions the commands call; replaceable in tests. */
export interface CliDependencies {
    bundleDesktop: typeof bundleDesktop;
    buildAndroid: typeof buildAndroid;
    buildIos: typeof buildIos;
    ensureShellAsset: typeof ensureShellAsset;
    packMod: typeof packMod;
    createMod: typeof createMod;
    askCreateOptions: typeof askCreateOptions;
    isInteractive: () => boolean;
    askInstallFfmpeg: typeof askInstallFfmpeg;
    checkMod: typeof checkMod;
    devMod: typeof devMod;
    initMod: typeof initMod;
    stdout: (text: string) => void;
    stderr: (text: string) => void;
}

const defaultDependencies: CliDependencies = {
    bundleDesktop,
    buildAndroid,
    buildIos,
    ensureShellAsset,
    packMod,
    createMod,
    askCreateOptions,
    isInteractive: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
    askInstallFfmpeg,
    checkMod,
    devMod,
    initMod,
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
};

function collect(value: string, previous: string[] = []): string[] {
    return [...previous, value];
}

/** Download fractions for `--progress json`, at most one per percent. */
function jsonDownloadProgress(emit: (fraction: number) => void) {
    let last = -1;
    return (progress: DownloadProgress) => {
        if (progress.total === 0) return;
        const percent = Math.floor((progress.received / progress.total) * 100);
        if (percent !== last) {
            last = percent;
            emit(percent / 100);
        }
    };
}

/** Download progress on an interactive terminal: one line per 10%. */
function progressLogger(stderr: (text: string) => void, label: string) {
    let last = -1;
    return (progress: DownloadProgress) => {
        if (!process.stderr.isTTY || progress.total === 0) return;
        const percent = Math.floor((progress.received / progress.total) * 10) * 10;
        if (percent !== last) {
            last = percent;
            stderr(`${label}: ${percent}% of ${(progress.total / 1048576).toFixed(0)} MiB\n`);
        }
    };
}

export function createProgram(overrides: Partial<CliDependencies> = {}): Command {
    const deps: CliDependencies = { ...defaultDependencies, ...overrides };
    const log = (message: string) => deps.stderr(`${message}\n`);
    const program = new Command();
    program
        .name("roves")
        .description(
            `Package a built web game as a native Roves app.\n\nDesktop (Windows, macOS, Linux): the prebuilt CEF player of the newest engine release in ${PINNED_SHELL_VERSION} (pinned range; --shell-version takes a tag or a range), from any host OS.\nAndroid/iOS: the engine's WebView tooling at ${MOBILE_ENGINE_VERSION} (needs the platform toolchains).`,
        )
        .version(cliVersion, "-v, --version", "print the roves-cli version")
        .showHelpAfterError()
        .exitOverride()
        .configureOutput({ writeOut: deps.stdout, writeErr: deps.stderr });

    program
        .command("bundle")
        .description(
            "package the game with the desktop CEF player: one zip (and folder) per platform",
        )
        .requiredOption(
            "-c, --content-dir <dir>",
            "your built web game (e.g. dist/), with index.html at its root",
        )
        .option(
            "-p, --platform <platform>",
            `target platform: ${DESKTOP_PLATFORMS.join(", ")}; repeatable or comma separated (default: this host, ${safeHost()})`,
            collect,
        )
        .option(
            "--icon-png <file>",
            "square PNG project icon, 16-2048 px, at most 8 MiB (default: <content-dir>/icon.png)",
        )
        .option(
            "--icon-ico <file>",
            "project .ico for play.exe (default: generated from the PNG, else <content-dir>/icon.ico or favicon.ico)",
        )
        .option("--steam", "package the Steam variant (Steamworks redistributable included)")
        .option(
            "--steam-app-id <id>",
            "write steam_appid.txt with this App ID next to the executable (development; requires --steam)",
        )
        .option(
            "--enable-mcp",
            "package the MCP-enabled development player (AI agents can drive the game; never ship it)",
        )
        .option(
            "--precompile-effects",
            "write game/roves-effects.json so the Windows player precompiles the game's CSS effects (blurs, shadows, blend modes) at every launch; costs CPU at each launch, for games with heavy effects only",
        )
        .addOption(
            new Option(
                "--content-layout <layout>",
                "game/ as a few archives (archive: code in one archive, assets grouped by folder; fastest) or as loose files",
            )
                .choices(["archive", "files"])
                .default("archive"),
        )
        .option(
            "--compression-level <level>",
            "archive compression, 0 (none, fastest in game) to 9 (smallest download)",
            String(DEFAULT_COMPRESSION_LEVEL),
        )
        .option(
            "--max-archive-size <size>",
            "largest asset archive, e.g. 300MB or 1GiB (bigger folders are split)",
            "300MB",
        )
        .option(
            "-n, --name <name>",
            "base name of the zip and of the folder inside it, <name>.app on macOS (default: the name in the game's package.json)",
        )
        .option(
            "--no-convert-mp4",
            "leave the MP4 files the player cannot play (H.264, HEVC, AAC) as they are, instead of converting them in the package",
        )
        .option(
            "--install-ffmpeg",
            "when that conversion needs ffmpeg and there is none, download it into the cache without asking",
        )
        .option("--no-mods", "do not load third-party mods (DLC still load)")
        .option(
            "--dlc <path>",
            "ship an official DLC in dlc/ next to the game: a DLC folder (packed and registered in roves-dlc.json) or a registered .rovesmod; repeatable",
            collect,
        )
        .option(
            "--splash <file>",
            "custom startup screen: a JS/TS module written with defineSplash of @drincs/roves-api/splash, bundled with the images it imports into game/roves-splash/ (default: roves.splash in the game's package.json)",
        )
        .option("--no-splash", "ignore the custom startup screen of the game's package.json")
        .option(
            "--project-dir <dir>",
            "the game's project folder with its package.json (name and version that mods are checked against; default: the nearest one above the content dir)",
        )
        .option("-o, --out-dir <dir>", "where the zips and folders are written", ".")
        .option("--no-extract", "write only the zip, not the unzipped package folder")
        .option(
            "--shell-version <tag>",
            "engine release of the player to download",
            PINNED_SHELL_VERSION,
        )
        .option(
            "--shell-zip <file>",
            "use this local player zip instead of downloading one (exactly one --platform)",
        )
        .option("--no-cache", "download into a temporary directory instead of the cache")
        .option("--refresh", "download again even if the player is cached")
        .option("--json", "print the results as JSON")
        .addOption(
            new Option(
                "--progress <format>",
                "progress on stderr: plain (download percentages on a terminal) or json (one JSON line per event, for tools)",
            )
                .choices(["plain", "json"])
                .default("plain"),
        )
        .action(async (options, command: Command) => {
            const platforms = parsePlatforms(options.platform);
            const jsonProgress = options.progress === "json";
            const event = (value: Record<string, unknown>) =>
                deps.stderr(`${JSON.stringify({ type: "progress", ...value })}\n`);
            const progress = new Map(
                platforms.map((platform) => [
                    platform,
                    jsonProgress
                        ? jsonDownloadProgress((fraction) =>
                              event({ platform, stage: "downloading", fraction }),
                          )
                        : progressLogger(deps.stderr, `${platform}: download`),
                ]),
            );
            const convertProgress = jsonDownloadProgress((fraction) =>
                platforms.forEach((platform) => {
                    event({ platform, stage: "converting", fraction });
                }),
            );
            const results = await deps.bundleDesktop({
                contentDir: options.contentDir,
                platforms,
                iconPng: options.iconPng,
                iconIco: options.iconIco,
                steam: Boolean(options.steam),
                steamAppId: options.steamAppId,
                enableMcp: Boolean(options.enableMcp),
                precompileEffects: Boolean(options.precompileEffects),
                // The default may fall back to loose files for an old --shell-version; an
                // explicit "archive" never does.
                contentLayout:
                    command.getOptionValueSource("contentLayout") === "default"
                        ? undefined
                        : options.contentLayout,
                compressionLevel: validateCompressionLevel(options.compressionLevel),
                maxArchiveSize: parseArchiveSize(options.maxArchiveSize),
                name: options.name,
                // Only an explicit --no-mods overrides the game's package.json.
                mods: command.getOptionValueSource("mods") === "default" ? undefined : options.mods,
                projectDir: options.projectDir,
                dlc: options.dlc,
                splash: options.splash,
                convertMp4: options.convertMp4,
                installFfmpeg:
                    options.installFfmpeg ||
                    (deps.isInteractive() && !options.json ? deps.askInstallFfmpeg : false),
                onConvert: jsonProgress
                    ? (fraction) => convertProgress({ received: fraction, total: 1 })
                    : undefined,
                outDir: options.outDir,
                extract: options.extract,
                shellVersion: validateShellVersion(options.shellVersion),
                shellZip: options.shellZip,
                noCache: options.cache === false,
                refresh: Boolean(options.refresh),
                log,
                onProgress: (platform, value) => progress.get(platform)?.(value),
                onStage: jsonProgress
                    ? (platform, stage) =>
                          event({ platform, stage, fraction: stage === "done" ? 1 : 0 })
                    : undefined,
            });
            if (options.json) {
                deps.stdout(`${JSON.stringify(results, null, 2)}\n`);
                return;
            }
            for (const result of results) {
                deps.stdout(
                    [
                        `${result.platform}:`,
                        `  archive-path: ${result.archivePath}`,
                        ...(result.bundleDir ? [`  bundle-dir: ${result.bundleDir}`] : []),
                        `  mcp-enabled: ${result.mcpEnabled}`,
                        `  icon-source: ${result.iconSource}`,
                        `  mods: ${result.mods === null ? "unsupported (no package.json)" : result.mods}`,
                        ...(result.dlc.length ? [`  dlc: ${result.dlc.join(", ")}`] : []),
                        "",
                    ].join("\n"),
                );
            }
        });

    program
        .command("check-media")
        .description(
            "list the MP4 files the desktop player cannot play (bundle converts them) and whether the ffmpeg that needs is there",
        )
        .requiredOption("-c, --content-dir <dir>", "your built web game")
        .option("--json", "print the result as JSON")
        .action(async (options) => {
            const files = await findUnplayableMedia(options.contentDir);
            const ffmpeg = (await findFfmpeg(defaultCacheDir())) ?? null;
            if (options.json) {
                const downloadSize = ffmpegDownloadSize() ?? null;
                deps.stdout(`${JSON.stringify({ files, ffmpeg, downloadSize }, null, 2)}\n`);
                return;
            }
            for (const file of files) deps.stdout(`${file.path}: ${file.codecs.join(", ")}\n`);
            if (files.length) log(`${MP4_ADVICE}. ffmpeg: ${ffmpeg ?? "not found"}`);
            else log("no MP4 file the desktop player cannot play");
        });

    program
        .command("android")
        .description(
            `package the game as an Android WebView APK (engine ${MOBILE_ENGINE_VERSION}, mach bundle --android)`,
        )
        .requiredOption(
            "-c, --content-dir <dir>",
            "your built web game, with index.html at its root",
        )
        .option("--icon-png <file>", "square PNG launcher icon")
        .option("--app-name <name>", "launcher label (default: the web manifest's short_name/name)")
        .addOption(
            new Option(
                "--orientation <value>",
                "locked screen orientation (default: the manifest's)",
            ).choices([...ANDROID_ORIENTATIONS]),
        )
        .option(
            "--theme-color <color>",
            'status bar color, e.g. "#ffffff" (default: the manifest\'s theme_color)',
        )
        .option("--release", "signed release .apk instead of the debug one")
        .addOption(
            new Option("--keystore <file>", "release keystore file").env("ROVES_ANDROID_KEYSTORE"),
        )
        .addOption(
            new Option("--keystore-base64 <data>", "base64-encoded release keystore").env(
                "ROVES_ANDROID_KEYSTORE_BASE64",
            ),
        )
        .addOption(
            new Option("--keystore-password <password>", "keystore store password").env(
                "ROVES_ANDROID_KEYSTORE_PASSWORD",
            ),
        )
        .addOption(
            new Option("--key-alias <alias>", "signing key alias").env("ROVES_ANDROID_KEY_ALIAS"),
        )
        .addOption(
            new Option("--key-password <password>", "signing key password").env(
                "ROVES_ANDROID_KEY_PASSWORD",
            ),
        )
        .option(
            "--no-bootstrap",
            "skip `mach bootstrap` (you provisioned its dependencies yourself)",
        )
        .option(
            "-n, --name <name>",
            "name of the output folder and zip (default: the name in the game's package.json)",
        )
        .option("-o, --out-dir <dir>", "where the folder and zip are written", ".")
        .option(
            "--engine-dir <dir>",
            `existing engine checkout at ${MOBILE_ENGINE_VERSION} (default: a cached shallow clone)`,
        )
        .option("--json", "print the result as JSON")
        .action(async (options) => {
            const result = await deps.buildAndroid({
                contentDir: options.contentDir,
                iconPng: options.iconPng,
                appName: options.appName,
                orientation: options.orientation,
                themeColor: options.themeColor,
                release: Boolean(options.release),
                keystore: options.keystore,
                keystoreBase64: options.keystoreBase64,
                keystorePassword: options.keystorePassword,
                keyAlias: options.keyAlias,
                keyPassword: options.keyPassword,
                bootstrap: options.bootstrap,
                name: options.name,
                outDir: options.outDir,
                engineDir: options.engineDir,
                log,
            });
            printMobile(deps, result, options.json);
        });

    program
        .command("ios")
        .description(
            `package the game for iOS (macOS only, engine ${MOBILE_ENGINE_VERSION}): .xcodeproj + Simulator .app, or a signed .ipa with --release`,
        )
        .requiredOption(
            "-c, --content-dir <dir>",
            "your built web game, with index.html at its root",
        )
        .option("--app-name <name>", 'display name (default "Roves Game")')
        .option("--bundle-id <id>", 'bundle identifier (default "org.roves.game")')
        .option("--release", "archive and export a signed .ipa (mach bundle --ios --ios-release)")
        .addOption(
            new Option(
                "--certificate-p12 <file>",
                "Apple Distribution certificate + private key (.p12)",
            ).env("ROVES_IOS_CERTIFICATE_P12"),
        )
        .addOption(
            new Option("--certificate-p12-base64 <data>", "base64-encoded .p12").env(
                "ROVES_IOS_CERTIFICATE_P12_BASE64",
            ),
        )
        .addOption(
            new Option("--certificate-p12-password <password>", "the .p12 export password").env(
                "ROVES_IOS_CERTIFICATE_P12_PASSWORD",
            ),
        )
        .addOption(
            new Option(
                "--provisioning-profile <file>",
                ".mobileprovision matching the certificate and bundle ID",
            ).env("ROVES_IOS_PROVISIONING_PROFILE"),
        )
        .addOption(
            new Option(
                "--provisioning-profile-base64 <data>",
                "base64-encoded .mobileprovision",
            ).env("ROVES_IOS_PROVISIONING_PROFILE_BASE64"),
        )
        .addOption(
            new Option("--team-id <id>", "Apple Developer Program Team ID").env(
                "ROVES_IOS_TEAM_ID",
            ),
        )
        .option(
            "-n, --name <name>",
            "name of the output folder and zip (default: the name in the game's package.json)",
        )
        .option("-o, --out-dir <dir>", "where the folder and zip are written", ".")
        .option(
            "--engine-dir <dir>",
            `existing engine checkout at ${MOBILE_ENGINE_VERSION} (default: a cached shallow clone)`,
        )
        .option("--json", "print the result as JSON")
        .action(async (options) => {
            const result = await deps.buildIos({
                contentDir: options.contentDir,
                appName: options.appName,
                bundleId: options.bundleId,
                release: Boolean(options.release),
                certificateP12: options.certificateP12,
                certificateP12Base64: options.certificateP12Base64,
                certificateP12Password: options.certificateP12Password,
                provisioningProfile: options.provisioningProfile,
                provisioningProfileBase64: options.provisioningProfileBase64,
                teamId: options.teamId,
                name: options.name,
                outDir: options.outDir,
                engineDir: options.engineDir,
                log,
            });
            printMobile(deps, result, options.json);
        });

    program
        .command("download")
        .description("download (or reuse from the cache) a desktop player zip and print its path")
        .option(
            "-p, --platform <platform>",
            `${DESKTOP_PLATFORMS.join(", ")} (default: this host, ${safeHost()})`,
        )
        .option("--steam", "the Steam variant")
        .option("--enable-mcp", "the MCP-enabled development variant")
        .option(
            "--shell-version <tag>",
            "engine release of the player to download",
            PINNED_SHELL_VERSION,
        )
        .option("--output <file>", "also copy the zip to this path (printed instead)")
        .option("--no-cache", "download into a temporary directory (requires --output)")
        .option("--refresh", "download again even if the player is cached")
        .option("--json", "print the result as JSON")
        .addHelpText("after", `\nCache: ${defaultCacheDir()} (override with ROVES_CACHE_DIR)`)
        .action(async (options) => {
            const [platform] = parsePlatforms(options.platform ? [options.platform] : []);
            const asset = assetName(
                platform as (typeof DESKTOP_PLATFORMS)[number],
                Boolean(options.steam),
                Boolean(options.enableMcp),
            );
            if (options.cache === false && !options.output) {
                throw new RovesError("--no-cache requires --output (nothing would be kept)");
            }
            const shell = await deps.ensureShellAsset(asset, {
                version: validateShellVersion(options.shellVersion),
                noCache: options.cache === false,
                refresh: Boolean(options.refresh),
                log,
                onProgress: progressLogger(deps.stderr, `${asset}: download`),
            });
            let path = shell.path;
            try {
                if (options.output) {
                    path = resolve(options.output);
                    await mkdir(dirname(path), { recursive: true });
                    await copyFile(shell.path, path);
                }
            } finally {
                await shell.cleanup();
            }
            if (options.json) {
                deps.stdout(
                    `${JSON.stringify({ asset, url: shell.url, version: shell.version, path, fromCache: shell.fromCache }, null, 2)}\n`,
                );
            } else {
                deps.stdout(`${path}\n`);
            }
        });

    addModCommands(program, deps, log);
    return program;
}

/** `roves mod ...` and `roves dlc ...` (wiki "Mods and DLC"). */
function addModCommands(
    program: Command,
    deps: CliDependencies,
    log: (message: string) => void,
): void {
    const mod = program.command("mod").description("make, test and pack mods and DLC");
    mod.command("create")
        .description(
            "create a TypeScript mod or DLC project (tsup, Biome, Vitest) for a game; asks for what is missing",
        )
        .argument("[dir]", "where to create it (default: the id; a DLC goes in <game>/dlc-src/)")
        .addOption(new Option("--kind <kind>", "mod or dlc").choices(["mod", "dlc"]))
        .option(
            "--game <path>",
            "mod: the unzipped Roves package of the game (or .app); DLC: the game's source project",
        )
        .option("--id <name>", "the add-on id: an npm package name, e.g. @me/new-ending")
        .option("--name <name>", "the name shown to players")
        .option("--description <text>", "a short description")
        .option("--author <name>", "the author")
        .option(
            "--shared <list>",
            "libraries of the game to use, comma separated (default: the single-instance ones it shares)",
        )
        .option("--install", "run npm install in the new project")
        .option("--git", "run git init in the new project")
        .option("-y, --yes", "ask nothing: use the options and the defaults")
        .action(async (dir: string | undefined, options) => {
            const given = {
                kind: options.kind,
                game: options.game,
                id: options.id,
                name: options.name,
                description: options.description,
                author: options.author,
                shared:
                    options.shared === undefined
                        ? undefined
                        : String(options.shared)
                              .split(",")
                              .map((lib: string) => lib.trim())
                              .filter(Boolean),
                dir,
                install: options.install,
                git: options.git,
            };
            let create: CreateModOptions;
            if (options.yes || !deps.isInteractive()) {
                for (const [flag, value] of [
                    ["--kind", given.kind],
                    ["--game", given.game],
                    ["--id", given.id],
                ]) {
                    if (!value)
                        throw new RovesError(
                            `${flag} is required without a terminal (or drop --yes)`,
                        );
                }
                create = { ...given, kind: given.kind, game: given.game, id: given.id };
            } else {
                create = await deps.askCreateOptions(given);
            }
            const result = await deps.createMod({ ...create, log });
            for (const warning of result.warnings) log(`warning: ${warning}`);
            deps.stdout(`${result.dir}\n`);
        });
    mod.command("init")
        .description(
            "create a mod (package.json, index.js, overrides/) or add the roves section to a package.json",
        )
        .argument("[dir]", "the mod folder", ".")
        .option("--game <package>", "an unzipped package of the game: fills roves.game")
        .option("--game-name <name>", "the game's package name, without a package at hand")
        .addOption(
            new Option("--kind <kind>", "mod, or dlc (the game's developer only)")
                .choices(["mod", "dlc"])
                .default("mod"),
        )
        .option("--name <name>", "package name (the mod's id), e.g. @me/new-ending")
        .action(async (dir: string, options) => {
            const result = await deps.initMod({
                dir,
                game: options.game,
                gameName: options.gameName,
                kind: options.kind,
                name: options.name,
            });
            deps.stdout(`${result.manifest}\n`);
            if (result.created.length) log(`created ${result.created.join(", ")}`);
            const shared = Object.entries(result.shared);
            if (shared.length) {
                log(
                    `the game shares: ${shared.map(([lib, v]) => `${lib}@${v}`).join(", ")} (to use one, add it to peerDependencies and mark it external; see the roves-mods skill)`,
                );
            }
        });
    mod.command("dev")
        .description(
            "run the packaged game with this mod folder loaded unpacked; restarts on changes outside overrides/",
        )
        .argument("[dir]", "the mod folder", ".")
        .requiredOption("--game <package>", "an unzipped package of the game (folder or .app)")
        .option("--no-watch", "do not restart the game on changes")
        .action(async (dir: string, options) => {
            const code = await deps.devMod({
                modDir: dir,
                game: options.game,
                watch: options.watch,
                log,
            });
            process.exitCode = code;
        });
    mod.command("check")
        .description("check a mod folder or .rovesmod file against a packaged game")
        .argument("[mod]", "the mod folder or .rovesmod file", ".")
        .requiredOption("--game <package>", "an unzipped package of the game (folder or .app)")
        .option("--json", "print the result as JSON")
        .action(async (path: string, options) => {
            const result = await deps.checkMod({ mod: path, game: options.game });
            if (options.json) {
                deps.stdout(`${JSON.stringify(result, null, 2)}\n`);
            } else {
                deps.stdout(
                    [
                        `${result.id}@${result.version} (${result.kind}): ${result.compatible ? "compatible" : "incompatible"}`,
                        ...result.problems.map((p) => `  - ${p}`),
                        ...result.notChecked.map((p) => `  (checked by the player: ${p})`),
                        "",
                    ].join("\n"),
                );
            }
            if (!result.compatible) process.exitCode = 1;
        });
    mod.command("pack")
        .description(
            "pack a mod into <id>-<version>.rovesmod, or a DLC into <id>.rovesmod and register it in the game's roves-dlc.json",
        )
        .argument("[dir]", "the mod folder", ".")
        .option("-o, --out-dir <dir>", "where the .rovesmod file is written", ".")
        .option(
            "--project-dir <dir>",
            "a DLC's game project, where it is registered (default: found above the DLC)",
        )
        .option("--json", "print the result as JSON")
        .action(async (dir: string, options) => {
            const result = await deps.packMod({
                modDir: dir,
                outDir: options.outDir,
                projectDir: options.projectDir,
                log,
            });
            deps.stdout(options.json ? `${JSON.stringify(result, null, 2)}\n` : `${result.path}\n`);
        });
}

function safeHost(): string {
    try {
        return hostPlatform();
    } catch {
        return "unsupported";
    }
}

function printMobile(
    deps: CliDependencies,
    result: { platform: string; bundleDir: string; archivePath: string },
    json: boolean | undefined,
): void {
    if (json) {
        deps.stdout(`${JSON.stringify(result, null, 2)}\n`);
        return;
    }
    deps.stdout(
        `${result.platform}:\n  archive-path: ${result.archivePath}\n  bundle-dir: ${result.bundleDir}\n`,
    );
}

/** Runs the CLI; returns the process exit code. */
export async function runCli(
    argv: string[] = process.argv,
    overrides: Partial<CliDependencies> = {},
): Promise<number> {
    const program = createProgram(overrides);
    const stderr = overrides.stderr ?? defaultDependencies.stderr;
    try {
        await program.parseAsync(argv);
        return 0;
    } catch (error) {
        const code = (error as { code?: string }).code;
        if (typeof code === "string" && code.startsWith("commander.")) {
            return (error as { exitCode?: number }).exitCode ?? 1;
        }
        if (error instanceof RovesError) {
            stderr(`roves: error: ${error.message}\n`);
        } else {
            stderr(`roves: unexpected error: ${(error as Error)?.stack ?? String(error)}\n`);
        }
        return 1;
    }
}
