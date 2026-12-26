import esbuild from "esbuild";
import { ortWasm } from "./scripts/ort-wasm-plugin.mjs";
import { builtinModules } from "node:module";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const prod = process.argv[2] === "production";

// Changes when the code that finds cards does, so saved cards (src/index-cache.ts) are discarded
// exactly then, and other updates don't cost users a full rescan.
const parserHash = createHash("sha256");
for (const f of ["parser", "occlusion", "index", "index-cache"]) parserHash.update(readFileSync(`src/${f}.ts`));

/**
 * The speech engines' Emscripten glue has a Node.js branch (require("fs") etc.) that never runs in
 * Obsidian: the worker hides `process`, so they take the browser path. Replace those requires with
 * `undefined`, so the plugin carries no filesystem access, even unreachable. Handles the
 * escaped quotes of glue that is embedded as a string.
 */
export function stripNodeRequires(code) {
  return code.replace(
    /require\((\\?["'])(fs|path|os|crypto|url|util|worker_threads|child_process)\1\)/g,
    "(void 0)", // no quotes: this text may sit inside a string literal
  ).replace(/import\((\\?["'])(module|worker_threads|fs|path)\1\)/g, "Promise.reject()");
}

// The TTS worker (onnxruntime + piper-phonemize) is built separately and embedded in main.js
// as a string, so Obsidian only parses it when a voice is first used.
const workerSource = {
  name: "worker-source",
  setup(build) {
    build.onResolve({ filter: /^tts-worker-source$/ }, () => ({ path: "tts-worker-source", namespace: "worker" }));
    build.onLoad({ filter: /.*/, namespace: "worker" }, async () => {
      const out = await esbuild.build({
        entryPoints: ["src/tts/worker.ts"],
        bundle: true,
        write: false,
        format: "iife",
        platform: "browser",
        target: "es2022",
        minify: prod,
        loader: { ".wasm": "binary", ".glue.js": "text" },
        logLevel: "warning",
        // onnxruntime's bundle mentions import.meta.url; we hand it the wasm bytes instead.
        define: { "import.meta.url": '""' },
      });
      return { contents: stripNodeRequires(out.outputFiles[0].text), loader: "text", watchFiles: ["src/tts/worker.ts", "src/tts/piper-core.ts"] };
    });
  },
};

const ctx = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: ["obsidian", "electron", "@codemirror/*", "@lezer/*", ...builtinModules],
  format: "cjs",
  target: "es2022",
  logLevel: "info",
  sourcemap: prod ? false : "inline",
  minify: prod,
  treeShaking: true,
  outfile: "main.js",
  define: { PARSER_VERSION: JSON.stringify(parserHash.digest("hex").slice(0, 12)) },
  plugins: [workerSource, ortWasm],
});

if (prod) {
  await ctx.rebuild();
  await ctx.dispose();
} else {
  await ctx.watch();
}
