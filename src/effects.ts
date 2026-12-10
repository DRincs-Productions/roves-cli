/**
 * The game's CSS effects (`game/roves-effects.json`), written only with `--precompile-effects`
 * (`precompileEffects`, default off).
 *
 * The first time Chromium draws new content on a cold GPU cache it compiles the shaders it
 * needs, which freezes a frame. The Windows player turns every effect into paint cases that
 * the Roves CEF build precompiles when its GPU process starts (engine README, "First-use GPU
 * stalls"; drawing the effects in a hidden browser did not match the pipelines a real screen
 * needs). Without the file the player precompiles nothing. The precompilation runs at every
 * launch and costs GPU-process CPU, so it is meant for games with heavy effects. The game
 * changes nothing: this reads the build's stylesheets.
 *
 * Every rule that sets a shader-picking property becomes an effect (its paint declarations and
 * custom properties); `root` holds the custom properties the effects reference, from `:root`
 * rules and `@property` initial values (Tailwind v4 resolves everything through `var()`).
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import postcss, { type AtRule, type Container, type Rule } from "postcss";
import { walkDirectory } from "./zip";

/** File name next to `roves-game.json` in `game/`. */
export const EFFECTS_FILE = "roves-effects.json";
/** The player draws at most this many effects (one viewport); the rest are dropped. */
export const MAX_EFFECTS = 120;

/** `game/roves-effects.json`. */
export interface EffectsFile {
    format: 1;
    root: Record<string, string>;
    effects: Record<string, string>[];
}

/** Properties whose use makes a rule an effect, most expensive first (they order the list). */
const TRIGGERS = [
    "backdrop-filter",
    "-webkit-backdrop-filter",
    "filter",
    "mask",
    "mask-image",
    "-webkit-mask",
    "-webkit-mask-image",
    "mix-blend-mode",
    "box-shadow",
    "text-shadow",
    "clip-path",
    "background-image",
    "background",
];
/** Properties kept with a trigger: everything else in the rule (layout) is dropped. */
const PAINT = new Set([
    ...TRIGGERS,
    "opacity",
    "background-color",
    "background-blend-mode",
    "isolation",
    "border-radius",
    "transform",
    "color",
]);
const VAR_REFERENCE = /var\(\s*(--[\w-]+)/g;

function triggers(prop: string, value: string): boolean {
    if (!TRIGGERS.includes(prop)) return false;
    const v = value.trim().toLowerCase();
    if (["none", "initial", "unset", "inherit", "revert", "0", "transparent"].includes(v)) {
        return false;
    }
    // Plain colours and images are not effects; gradients are.
    if (prop === "background" || prop === "background-image") return /gradient\(/.test(v);
    return true;
}

/** A value the player accepts: no resource loads, nothing that leaves the declaration. */
function usable(value: string): boolean {
    const v = value.toLowerCase();
    return (
        value.trim() !== "" &&
        value.length <= 1024 &&
        !/[<>{};\\@]/.test(value) &&
        !v.includes("/*") &&
        !/(url|image-set|src|image|element)\(/.test(v)
    );
}

function isRoot(rule: Rule): boolean {
    return rule.selectors.some((s) => /^(:root|:host|html)\b/.test(s.trim()));
}

/**
 * Reads every `.css` file of the build and returns its effects, or `null` when it has none.
 * Effects inlined in JavaScript (CSS-in-JS, `element.style`) are not seen.
 */
export async function extractEffects(contentDir: string): Promise<EffectsFile | null> {
    const root = new Map<string, string>();
    const found = new Map<string, Record<string, string>>();
    for (const rel of await walkDirectory(contentDir)) {
        if (!rel.endsWith(".css")) continue;
        let css: Container;
        try {
            css = postcss.parse(await readFile(join(contentDir, rel), "utf8"));
        } catch {
            continue; // Not our build to fix: a stylesheet postcss cannot read adds nothing.
        }
        css.walkAtRules("property", (at: AtRule) => {
            at.walkDecls("initial-value", (decl) => {
                if (usable(decl.value) && !root.has(at.params.trim())) {
                    root.set(at.params.trim(), decl.value.trim());
                }
            });
        });
        css.walkRules((rule: Rule) => {
            const decls = rule.nodes.filter((n) => n.type === "decl");
            if (isRoot(rule)) {
                for (const d of decls) {
                    if (d.prop.startsWith("--") && usable(d.value))
                        root.set(d.prop, d.value.trim());
                }
            }
            if (!decls.some((d) => triggers(d.prop.toLowerCase(), d.value) && usable(d.value))) {
                return;
            }
            const effect: Record<string, string> = {};
            for (const d of decls) {
                const prop = d.prop.startsWith("--") ? d.prop : d.prop.toLowerCase();
                if ((prop.startsWith("--") || PAINT.has(prop)) && usable(d.value)) {
                    effect[prop] = d.value.trim();
                }
            }
            const key = JSON.stringify(effect);
            if (!found.has(key)) found.set(key, effect);
        });
    }
    if (found.size === 0) return null;
    const rank = (effect: Record<string, string>) => {
        const i = TRIGGERS.findIndex((t) => t in effect && triggers(t, effect[t] as string));
        return i < 0 ? TRIGGERS.length : i;
    };
    const effects = [...found.values()]
        .map((effect, order) => ({ effect, order, rank: rank(effect) }))
        .sort((a, b) => a.rank - b.rank || a.order - b.order)
        .slice(0, MAX_EFFECTS)
        .map((e) => e.effect);
    return { format: 1, root: referencedRoot(root, effects), effects };
}

/** The `root` custom properties the effects reference, directly or through other variables. */
function referencedRoot(
    root: Map<string, string>,
    effects: Record<string, string>[],
): Record<string, string> {
    const wanted = new Set<string>();
    const queue: string[] = [];
    const scan = (value: string) => {
        for (const [, name] of value.matchAll(VAR_REFERENCE)) {
            if (name && !wanted.has(name)) {
                wanted.add(name);
                queue.push(name);
            }
        }
    };
    for (const effect of effects) for (const value of Object.values(effect)) scan(value);
    while (queue.length > 0) {
        const value = root.get(queue.pop() as string);
        if (value !== undefined) scan(value);
    }
    const out: Record<string, string> = {};
    for (const name of [...wanted].sort()) {
        const value = root.get(name);
        if (value !== undefined) out[name] = value;
    }
    return out;
}
