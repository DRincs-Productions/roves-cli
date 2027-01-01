# roves-cli

`@drincs/roves-cli` packages your already-built web game as a native
[Roves](https://github.com/DRincs-Productions/roves) app, from the command line (`roves`) or from
Node.js:

- **Desktop (Windows, macOS, Linux)**: the prebuilt Roves CEF player (Chromium Embedded
  Framework, SDL3, wgpu) of a pinned engine release, with your game in its `game/` folder and
  your icon applied. Standard, Steam and MCP (development) variants. Nothing is compiled, and
  **any host builds any desktop platform** (pure JavaScript; Unix modes, the setuid
  `chrome-sandbox` and macOS framework symlinks are preserved).
- **Android and iOS (experimental)**: the native WebView tooling of the engine at `v0.7.15`
  (`mach bundle --android`, `support/ios/bundle.py` + XcodeGen, `mach bundle --ios --ios-release`).
  These need the platform toolchains.

It does what the [`roves-action`](https://github.com/DRincs-Productions/roves-action) GitHub
Action and Roves Packmaster do, so it works on a developer machine and in any CI.

## Install

```bash
npm install -g @drincs/roves-cli
roves --help
```

Requires Node.js 20.19 or newer. `npx @drincs/roves-cli <command>` works without installing.

## Usage

Build your game first (e.g. `npm run build` producing `dist/` with `index.html` at its root),
then:

### `roves bundle` (desktop)

```bash
roves bundle -c dist                                   # host platform -> ./my-game.zip + ./my-game/
roves bundle -c dist -p windows,macos,linux -n my-game -o release   # release/my-game_<platform>.zip
roves bundle -c dist --steam --steam-app-id 480        # Steam variant + steam_appid.txt
roves bundle -c dist --enable-mcp -n my-game_mcp       # MCP-enabled desktop package for testing or release
roves bundle -c dist --icon-png icon.png --icon-ico icon.ico
roves bundle -c dist -p linux --json                   # machine-readable result
roves bundle -c dist --compression-level 6 --max-archive-size 500MB   # smaller download
roves bundle -c dist --content-layout files            # loose files instead of archives
```

| Option                      | Description                                                                                                                                                                                      |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `-c, --content-dir <dir>`   | Built web game with `index.html` at its root (required).                                                                                                                                         |
| `-p, --platform <platform>` | `windows`, `macos`, `linux`; repeatable or comma separated. Default: host.                                                                                                                       |
| `--content-layout <layout>` | `archive` (default with player v0.9.1+) or `files` (loose copy). See "Packed game content".                                                                                                      |
| `--compression-level <0-9>` | Archive compression: `0` (default, stored: fastest in game) to `9` (smallest download). Media are always stored.                                                                                 |
| `--max-archive-size <size>` | Largest asset archive, e.g. `300MB` (default), `1GiB`; bigger folders are split. At least `1MB`.                                                                                                 |
| `--icon-png <file>`         | Square PNG project icon (16-2048 px, at most 8 MiB). Default: `<content-dir>/icon.png`.                                                                                                          |
| `--icon-ico <file>`         | `.ico` for `play.exe`. Default: generated from the PNG, else `icon.ico`/`favicon.ico`.                                                                                                           |
| `--steam`                   | Steam variant (Steamworks redistributable next to the executable).                                                                                                                               |
| `--steam-app-id <id>`       | Writes `steam_appid.txt` next to the executable (development). Requires `--steam`.                                                                                                               |
| `--enable-mcp`              | MCP-enabled player. Not with `--steam`.                                                                                                                                                          |
| `--precompile-effects`      | Writes `game/roves-effects.json` so the Windows player precompiles the game's CSS effects at every launch. Default off; see "Precompiled effects".                                               |
| `--no-convert-mp4`          | Leave the MP4 files the player cannot play (H.264, HEVC, AAC) as they are. Default: they are converted to VP9 and Opus in the package, with the same names. See "MP4 files".                     |
| `--install-ffmpeg`          | When that conversion needs ffmpeg and there is none, download it into the cache without asking.                                                                                                  |
| `--no-splash`               | Ignore the custom startup screen of the game's `package.json`.                                                                                                                                   |
| `--splash <file>`           | JS/TS module (`defineSplash` from `@drincs/roves-api/splash`) that controls the startup screen; bundled with its images into `game/roves-splash/`. Player v0.10.1+. See "Custom startup screen". |
| `--no-mods`                 | Do not load third-party mods (default: the game's `package.json` `roves.mods`, else allowed). DLC still load. See "Mods and DLC".                                                                |
| `--dlc <path>`              | Ship an official DLC in `dlc/` next to `game/`: a DLC folder (packed and registered in the project's `roves-dlc.json`) or a registered `.rovesmod`. Repeatable.                                  |
| `--project-dir <dir>`       | The game's project folder with its `package.json`. Default: the nearest one above the content dir.                                                                                               |
| `-n, --name <name>`         | Zip/folder base name (default: the `name` in the game's `package.json`, without its scope; else `roves-game`).                                                                                   |
| `-o, --out-dir <dir>`       | Output directory (default `.`).                                                                                                                                                                  |
| `--no-extract`              | Only the zip, no unzipped folder.                                                                                                                                                                |
| `--shell-version <tag>`     | Engine release of the player (default: pinned, see below).                                                                                                                                       |
| `--shell-zip <file>`        | Local player zip instead of a download (one platform).                                                                                                                                           |
| `--no-cache` / `--refresh`  | Skip the cache / re-download.                                                                                                                                                                    |
| `--json`                    | JSON results on stdout.                                                                                                                                                                          |
| `--progress <format>`       | `plain` (default; download percentages on a terminal) or `json`: one `{"type":"progress","platform","stage","fraction"}` line per event on stderr, for tools.                                    |

Outputs: one platform gives `<name>.zip` (one `<name>/` folder inside, or `<name>.app/` at the
root on macOS) and the unzipped `<name>/` (`<name>.app`); several platforms give
`<name>_<platform>.zip` and `<name>_<platform>/`. Each result reports `archive-path`,
`bundle-dir`, `mcp-enabled` and `icon-source`, like roves-action's outputs (`--json` adds
`topFolder`, `executable`, `asset`, `base`, `shellVersion`, `contentLayout`, `mods`, `dlc` and
`warnings`).

### MP4 files

The desktop player has no decoders for the codecs of most MP4 files (H.264, HEVC, AAC: patent
licences). `roves bundle` finds those `.mp4`, `.m4v` and `.m4a` files, warns, and converts them
with ffmpeg to VP9 and Opus in the same container, so names and code stay the same. Only the
package gets the converted files, never the build folder. Each one is converted once: the
result is kept in the cache (`media/`) and reused until the source changes. MP4 files with AV1
or VP9 and Opus are left alone; Android and iOS play the usual ones and are not touched.

ffmpeg is the one on the `PATH` (with `libvpx-vp9` and `libopus`) or a download kept in the cache
([ffmpeg-static](https://github.com/eugeneware/ffmpeg-static), checked against its SHA-256). On
a terminal the command asks before downloading it; `--install-ffmpeg` downloads without asking;
otherwise (scripts, `--json`) the files are packaged as they are, with a warning. It is a tool
for the developer's machine and is never shipped with the game.

`roves check-media -c dist [--json]` lists those files and the ffmpeg found.

The conversion is a fallback: it loses some quality and takes time. Convert the media when you
build the game, for example with [AssetPack](https://pixijs.io/assetpack/):

```ts
import { ffmpeg } from "@assetpack/core/ffmpeg";

// in the `pipes` of .assetpack.ts
ffmpeg({
    inputs: [".mp4"],
    outputs: [
        {
            formats: [".webm"],
            recompress: false,
            options: {
                videoCodec: "libvpx-vp9",
                audioCodec: "libopus",
                outputOptions: ["-crf 30", "-b:v 0", "-row-mt 1"],
            },
        },
    ],
}),
```

### Mods and DLC

`roves bundle` writes `game/roves-game.json` from the game's `package.json` (found above the
content dir, or `--project-dir`): its `name` and `version` (what add-ons are checked against),
whether mods are allowed (`roves.mods`, or `--no-mods`), the libraries the game shares
(entry chunks named after the game's `dependencies`, e.g. `assets/pixi.js-<hash>.js`, made
with `preserveEntrySignatures: "strict"`; a warning names single-instance libraries without
one) and the official DLC from the project's `roves-dlc.json`. Without a
`package.json` the package has no mod or DLC support (a warning). The player loads add-ons from
player v0.9.2: it lists a DLC only when its `.rovesmod` file is the registered build (same
SHA-256), and enables it by default; with the same id twice, the highest version wins.

| Command                                                                                                                                                             | What it does                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `roves mod create [dir] [--kind mod\|dlc] [--game <path>] [--id <name>] [--name ...] [--description ...] [--author ...] [--shared <list>] [--install] [--git] [-y]` | New TypeScript project (tsup, Biome, Vitest) for one game; asks for whatever is not given. Mod: `--game` is the unzipped package; DLC: the game's source project (created in `<game>/dlc-src/<id>`). The libraries the game shares become `peerDependencies`, and the generated `tsup.config.ts` points them at the game's copy. Its `.npmrc` sets `legacy-peer-deps` (npm 10 crashes on vitest 4.1's peers, npm/cli#8261).               |
| `roves mod init [dir] --game <package> \| --game-name <name> [--kind dlc]`                                                                                          | Creates `package.json` (`name`, `version`, `main`, `files`, `roves.game` with `^<game version>`), `index.js` (a `defineMod` starter) and `overrides/`; in an existing project only adds the `roves` section.                                                                                                                                                                                                                              |
| `roves mod dev [dir] --game <package>`                                                                                                                              | Runs an unzipped package of the game with the folder loaded unpacked (`--roves-dev-mod`; a DLC there needs no registration). `overrides/` is read live; other changes restart the game (`--no-watch` to turn it off).                                                                                                                                                                                                                     |
| `roves mod check [mod] --game <package> [--json]`                                                                                                                   | The player's checks against that package: game name and version range, shared libraries, `main`, and for a DLC whether that `.rovesmod` is registered. Exit code 1 when incompatible.                                                                                                                                                                                                                                                     |
| `roves mod pack [dir] [-o <dir>] [--project-dir <game>] [--json]`                                                                                                   | Writes the files `npm pack` would take (`files`, plus `package.json` and `cover.*`; never `node_modules` or `.git`), `dependencies` rewritten to the installed versions, deterministic. A mod becomes `<id>-<version>.rovesmod`; a DLC becomes `<id>.rovesmod` and is registered (id, version, SHA-256) in the game project's `roves-dlc.json` (found above the DLC folder, or `--project-dir`). Keep `roves-dlc.json` in the repository. |
| `roves bundle --dlc <path>`                                                                                                                                         | Ships an official DLC in `dlc/` next to `game/`: a DLC folder (packed and registered first) or a `.rovesmod` already registered. Repeatable. A new DLC, or a new version, is recognized only by game builds made after it was registered.                                                                                                                                                                                                 |

An add-on's `package.json`: `name` (id), `displayName`, `description`, `author`, `version`,
`main`, `files`, `peerDependencies` (libraries reused from the game), `dependencies` (bundled),
and `roves`: `kind` (`mod`/`dlc`), `game: {name, version}` (npm range), `mods` (required
add-ons), `steamAppId` (DLC). The cover is `cover.png`/`cover.jpg`/`cover.webp`; files in
`overrides/` replace the game's.

#### Precompiled effects

The first time a game draws a new combination of heavy CSS effects (blurs, `backdrop-filter`,
shadows, gradients, masks, blend modes), the GPU compiles the pipelines it needs and a frame
can stall. `--precompile-effects` writes `game/roves-effects.json`, the effects found in the
build's stylesheets, and the Windows player hands them to the GPU to compile at every launch,
before the game draws. It is off by default: the precompilation costs CPU work at every launch,
more with more distinct effects and most at the first launch after an install,
so enable it only for a game with heavy effects that shows that stall. Without the file the
player precompiles nothing. macOS and Linux players ignore the file for now.

#### Custom startup screen

`--splash <file>` bundles a JavaScript or TypeScript module written with `defineSplash`
(`@drincs/roves-api/splash`, 0.13.0 or later, installed in the game project) with
[esbuild](https://esbuild.github.io/): ESM for Chromium, imported images, fonts and media
copied as `game/roves-splash/assets/<name>-<hash>.<ext>` (served from `/roves-splash/`). The
module is first evaluated in Node (`node:vm`, 2 s limit, no DOM) to read `native` (`roves`,
`background` with a `#rrggbb` colour and `bar`, or `image` with a PNG) and `holdNative`; they
go to `game/roves-game.json` `splash` (`module`, `mode`, `background`, `image`, `bar`, `hold`).
For `image` the PNG (at most 8 MiB, scaled to at most 1024 px) is written as
`game/roves-splash/native.png` and stays a loose file with the archive layout too, because the
player draws it before its game server starts. Refused: a module whose top-level code uses the
DOM, an unknown mode, a build that already has a `roves-splash/` folder, a player older than
v0.10.1, a project without `package.json`. The runtime contract and the context the module
receives are documented in `@drincs/roves-api` (`splash` module) and the wiki.

A project can declare it once in its `package.json`, next to `roves.mods`, so that every build
has it, whatever tool calls the CLI: `"roves": { "splash": "./splash/splash.ts" }` (relative to
that `package.json`). `--splash` replaces it and `--no-splash` ignores it.

esbuild is a dependency of the npm package. The standalone executable cannot embed its native
binary: on first use it downloads `@esbuild/<platform>-<arch>` of the same version from the npm
registry, checks the tarball against the registry's SHA-512 integrity and caches the binary in
`<cache dir>/esbuild/<version>/<platform>-<arch>/` (`ESBUILD_BINARY_PATH`).

#### Packed game content

By default `game/` holds `roves-content.json`, `code.pack` (every code file: JS chunks, CSS,
HTML, JSON, WASM, source maps) and one archive per folder for all other files, named after its
first two levels (`assets/images/bg/a.png` goes to `assets-images.pack`, `sounds/a.ogg` to
`sounds.pack`, root files to `root.pack`; a folder that takes a used name, such as `root` or
`code`, gets `~2`), split at `--max-archive-size` (`assets-images-2.pack`, ...).
They are ZIP archives the player memory-maps and serves straight from memory, reading ahead the
next files of the same folder; stored (level 0) is the fastest in game, a level 1-9 makes the
download smaller and costs CPU the first time each file is read (compressed code is inflated
once at startup). Images, audio, video, fonts and archives are always stored. Packing is done
once for all platforms and is deterministic. With a `--shell-version` older than v0.9.1 the
default falls back to loose files (a warning says so); `--content-layout archive` then fails.
Symlinks inside the game folder can only be shipped with `--content-layout files`.

Windows packages are verified against the player's `SHA256SUMS.txt` and get a regenerated one
(players up to v0.9.2 also get a "game replaced" note in `PROVENANCE.txt`); `play.exe`'s icon is
patched in pure JS. The player's `licenses/` folder (macOS: `Contents/Resources/licenses/`) is
kept as it is: it must ship with the game.

The libraries the game shares with mods (`game/roves-game.json` `shared`) take their version from
`node_modules/<lib>/package.json` or, without `node_modules` (a `dist/` built in another job),
from the project's `package-lock.json`.
macOS `.app` bundles are not signed or notarized; on Linux hosts that restrict user namespaces
run `sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox` after unzipping.

### `roves android`

```bash
roves android -c dist --app-name "My Game" --orientation landscape
ROVES_ANDROID_KEYSTORE_PASSWORD=... ROVES_ANDROID_KEY_PASSWORD=... \
  roves android -c dist --release --keystore release.jks --key-alias upload
```

Needs a JDK 17+, the Android SDK packages, uv and git (see [Mobile prerequisites](#mobile-prerequisites)).
Options: `--icon-png`, `--app-name`, `--orientation`, `--theme-color`,
`--release`, `--keystore`/`--keystore-base64`, `--keystore-password`, `--key-alias`,
`--key-password` (each signing value also from `ROVES_ANDROID_*` environment variables),
`--no-bootstrap`, `-n`, `-o`, `--engine-dir`, `--json`.

### `roves ios` (macOS only)

```bash
roves ios -c dist --app-name "My Game" --bundle-id com.example.mygame      # .xcodeproj + Simulator .app
roves ios -c dist --release --certificate-p12 dist.p12 --provisioning-profile app.mobileprovision --team-id ABCDE12345
```

Needs Xcode, XcodeGen and Python (default mode) or uv (`--release`), see
[Mobile prerequisites](#mobile-prerequisites). Signing values can come from `ROVES_IOS_*`
environment variables, and certificate/profile also as base64.

### Mobile prerequisites

`roves android` and `roves ios` do not install toolchains: they detect them first and stop with
the full list of what is missing and how to install it. The detected settings (`JAVA_HOME`,
`ANDROID_SDK_ROOT`/`ANDROID_HOME`) are passed only to the processes `roves` starts.

| Path            | Needs                                                                                                                                                                                                                                                                           |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Android         | a JDK 17+ (`JAVA_HOME`, else `java` on PATH), the Android SDK with `platform-tools`, `platforms;android-37` and `build-tools;36.0.0` (`ANDROID_SDK_ROOT`, `ANDROID_HOME` or Android Studio's default folder), [uv](https://docs.astral.sh/uv/), and git (unless `--engine-dir`) |
| iOS (default)   | macOS, Xcode, XcodeGen, `python3` (or uv), git (unless `--engine-dir`)                                                                                                                                                                                                          |
| iOS `--release` | macOS, Xcode, uv, git (unless `--engine-dir`)                                                                                                                                                                                                                                   |

The [roves-action](https://github.com/DRincs-Productions/roves-action) GitHub Action installs
all of them on its runners before calling this CLI.

### `roves download`

```bash
roves download -p linux --steam            # prints the cached zip path
roves download -p windows --output base.zip --no-cache
```

The cache is the user cache directory (`ROVES_CACHE_DIR` overrides it), keyed by release and
asset.

### Shell version pin

`src/shell-version.txt` pins the desktop player to a patch range (currently **v0.10.x**): every
run uses the newest published `v0.10.N` release, so player fixes reach games without a new CLI
release. The range is resolved through the GitHub release list (with `GITHUB_TOKEN`/`GH_TOKEN`
when set, cached for an hour; offline, the newest cached player of the range).
`--shell-version` overrides it with an exact tag (`v0.9.2`) or another range. Android/iOS use
the engine at `v0.7.15`.

The full reference, with every option and the common errors, is the agent skill in
[`skills/core/SKILL.md`](https://github.com/DRincs-Productions/roves/blob/main/skills/core/SKILL.md)
in the Roves engine repository (installable with `npx skills add DRincs-Productions/roves`).

## Standalone executable

Every GitHub Release of roves-cli also attaches `roves-<target-triple>[.exe]`
(`x86_64-pc-windows-msvc`, `aarch64-apple-darwin`, `x86_64-unknown-linux-gnu`): the CLI as a
single executable with Node.js inside (a Node.js
[Single Executable Application](https://nodejs.org/api/single-executable-applications.html),
about 85 MB), so it runs where Node.js is not installed. Roves Packmaster bundles it as its
Tauri sidecar. It behaves exactly like `roves`:

```bash
./roves-x86_64-unknown-linux-gnu bundle -c dist -p linux --json
```

The binaries are not code-signed (macOS: ad hoc signature only).

## Programmatic API

```ts
import { bundleDesktop, buildAndroid, ensureShellAsset, assetName } from "@drincs/roves-cli";

const [windows] = await bundleDesktop({
    contentDir: "dist",
    platforms: ["windows"],
    name: "my-game",
    outDir: "release",
    log: (message) => console.error(message),
});
console.log(windows.archivePath, windows.iconSource);

const shell = await ensureShellAsset(assetName("linux", true)); // cached roves_shell_linux_steam.zip
```

Main exports: `bundleDesktop`, `installGame` (puts a build in an unzipped player, without writing
a package), `buildAndroid`, `buildIos`, `ensureShellAsset`, `assetName`,
`assetUrl`, `PINNED_SHELL_VERSION`, `MOBILE_ENGINE_VERSION`; lower level: `PlayerBase`,
`assemble`, `resolveProjectIcon`, `setExeIcon`, `generateIco`, `generateIcns`, the mobile
argument builders (`androidBundleArgs`, `machCommand`, ...), `runCli`/`createProgram`. Expected
failures throw `RovesError`. The package is ESM; Node.js 20.19+ can also `require()` it.

## Development

```bash
npm install
npm run build            # tsup -> dist/ (cli.mjs with shebang, index.mjs, index.d.ts)
npm run check            # Biome lint + format check (npm run format to fix formatting)
npm run typecheck        # tsc --noEmit
npm test -- --run        # Vitest (synthetic player zips, no network)
node dist/cli.mjs --help
npm run build:sea        # standalone executable for this host: dist-sea/roves-<target-triple>[.exe]
```

`build:sea` (`scripts/build-sea.mjs`) bundles the CLI and all its dependencies into one CommonJS
file (`tsup.sea.config.ts`, entry `src/sea.ts`), makes a SEA blob with
`node --experimental-sea-config` and injects it into a copy of the running `node` with postject
(macOS: signature removed and re-added ad hoc). The executable embeds the Node.js that ran the
script; the Release workflow uses Node.js 22 LTS. On Windows postject warns that the copied
`node.exe` signature is now invalid: expected.

CI: `Test: build, lint and unit tests` runs on every push on Windows only; Linux and macOS run at
release time in the `Release` workflow. `Validate Agent Skills` checks the skill on every push.

## Releasing

Bump `version` in `package.json`, commit, then push a tag `v<version>` (e.g. `v0.1.0`). The
`Release` workflow tests on Node 20.19/22.18/24, publishes to npm (needs the `NPM_TOKEN`
repository secret), creates a GitHub Release and attaches the standalone executables for
Windows (x64), macOS (arm64) and Linux (x64).

A new engine patch release (`v0.10.N`) needs nothing here: the `v0.10.x` range picks it up. Bump
`src/shell-version.txt` (and release the CLI) only for a new minor or major player
(`v0.10.x`), whose package layout or rules may differ.

## License

[MPL-2.0](LICENSE)
