// Timings against a real vault (read-only): node test/bench/run.mjs <vault> <plugin data.json>
import esbuild from "esbuild"; import { spawnSync } from "node:child_process"; import { tmpdir } from "node:os"; import { join, dirname } from "node:path"; import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url)); const out = join(tmpdir(), `tc-bench-${process.pid}.mjs`);
await esbuild.build({ entryPoints: [join(here, "bench.ts")], bundle: true, outfile: out, format: "esm", platform: "node", target: "node22", alias: { obsidian: join(here, "obsidian-stub.ts") }, logLevel: "error" });
process.exit(spawnSync("node", ["--expose-gc", out, ...process.argv.slice(2)], { stdio: "inherit" }).status ?? 1);
