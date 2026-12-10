import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bundleDesktop } from "../src/desktop";
import { EFFECTS_FILE, extractEffects, MAX_EFFECTS } from "../src/effects";
import { dist, linuxBase, readZip, tempDir, write } from "./helpers";

/** What Tailwind v4 emits for `backdrop-blur-xs`, `shadow-xl` and their theme variables. */
const TAILWIND = `
@property --tw-inset-shadow { syntax: "*"; inherits: false; initial-value: 0 0 #0000; }
@property --tw-unused { syntax: "*"; inherits: false; initial-value: 1px; }
@layer theme { :root, :host { --blur-xs: 4px; --color-red-500: oklch(63.7% .237 25.331); } }
@layer utilities {
  .fixed { position: fixed; }
  .backdrop-blur-xs {
    --tw-backdrop-blur: blur(var(--blur-xs));
    -webkit-backdrop-filter: var(--tw-backdrop-blur,) var(--tw-backdrop-brightness,);
    backdrop-filter: var(--tw-backdrop-blur,) var(--tw-backdrop-brightness,);
  }
  @supports (backdrop-filter: var(--tw)) {
    .supports-backdrop-filter\\:backdrop-blur-xs {
      --tw-backdrop-blur: blur(var(--blur-xs));
      backdrop-filter: var(--tw-backdrop-blur,) var(--tw-backdrop-brightness,);
    }
  }
  .shadow-xl {
    --tw-shadow: 0 20px 25px -5px var(--tw-shadow-color, rgb(0 0 0 / .1));
    box-shadow: var(--tw-inset-shadow), var(--tw-shadow);
    display: block;
  }
  .bg-hero { background: url(hero.png), linear-gradient(red, blue); }
  .bg-grad { background-image: linear-gradient(red, blue); }
  .no-filter { filter: none; }
  .plain { background: red; }
}
`;

describe("precompiled CSS effects", () => {
    it("reads the build's effects and the variables they reference", async () => {
        const root = await tempDir();
        await write(root, "dist/index.html", "<p>x</p>");
        await write(root, "dist/assets/index-Ab12.css", TAILWIND);
        await write(root, "dist/assets/broken.css", "a { color: red");
        const effects = await extractEffects(join(root, "dist"));
        expect(effects?.format).toBe(1);
        expect(effects?.effects).toEqual([
            {
                "--tw-backdrop-blur": "blur(var(--blur-xs))",
                "-webkit-backdrop-filter":
                    "var(--tw-backdrop-blur,) var(--tw-backdrop-brightness,)",
                "backdrop-filter": "var(--tw-backdrop-blur,) var(--tw-backdrop-brightness,)",
            },
            {
                "--tw-backdrop-blur": "blur(var(--blur-xs))",
                "backdrop-filter": "var(--tw-backdrop-blur,) var(--tw-backdrop-brightness,)",
            },
            {
                "--tw-shadow": "0 20px 25px -5px var(--tw-shadow-color, rgb(0 0 0 / .1))",
                "box-shadow": "var(--tw-inset-shadow), var(--tw-shadow)",
            },
            { "background-image": "linear-gradient(red, blue)" },
        ]);
        // Only what the effects reference: theme variables and `@property` initial values.
        expect(effects?.root).toEqual({ "--blur-xs": "4px", "--tw-inset-shadow": "0 0 #0000" });
    });

    it("is null without effects and capped to what the player draws", async () => {
        const root = await tempDir();
        await write(root, "a/index.html", "<p>x</p>");
        await write(root, "a/style.css", ".x { color: red; filter: none }");
        expect(await extractEffects(join(root, "a"))).toBeNull();
        const many = Array.from(
            { length: MAX_EFFECTS + 10 },
            (_, i) => `.b${i}{filter:blur(${i}px)}`,
        );
        await write(root, "b/index.html", "<p>x</p>");
        await write(root, "b/style.css", many.join("\n"));
        expect((await extractEffects(join(root, "b")))?.effects).toHaveLength(MAX_EFFECTS);
    });

    it("is written next to the game by bundle only when asked", async () => {
        const tmp = await tempDir();
        const content = await dist(join(tmp, "dist"));
        await write(content, "assets/app.css", ".m { backdrop-filter: blur(8px) }");
        const bundle = async (out: string, precompileEffects?: boolean) => {
            const [result] = await bundleDesktop({
                contentDir: content,
                platforms: ["linux"],
                shellZip: await linuxBase(tmp),
                outDir: join(tmp, out),
                precompileEffects,
            });
            const zip = await readZip(result?.archivePath as string);
            return { zip, name: [...zip.keys()].find((n) => n.endsWith(`/game/${EFFECTS_FILE}`)) };
        };
        expect((await bundle("off")).name).toBeUndefined();
        const { zip, name } = await bundle("on", true);
        expect(name).toBeDefined();
        expect(JSON.parse(zip.get(name as string)?.bytes.toString("utf8") ?? "")).toEqual({
            format: 1,
            root: {},
            effects: [{ "backdrop-filter": "blur(8px)" }],
        });
    });
});
