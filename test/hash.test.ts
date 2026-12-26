import { test } from "node:test";
import assert from "node:assert/strict";
import { fnv64 } from "../src/parser.ts";

/** The original implementation. Card IDs in everyone's review history came from it. */
function reference(s: string): string {
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < s.length; i++) {
    h ^= BigInt(s.charCodeAt(i));
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, "0");
}

test("fnv64 gives exactly the IDs the BigInt version gave", () => {
  let seed = 7;
  const rnd = (n: number) => (seed = (seed * 16807) % 2147483647) % n;
  for (const s of ["", "a", "basic\u0000what is atp?\u0000energy", "café – naïve 🧬 日本語", "\uffff".repeat(50)]) assert.equal(fnv64(s), reference(s));
  for (let n = 0; n < 3000; n++) {
    const s = String.fromCharCode(...Array.from({ length: rnd(120) }, () => rnd(n % 2 ? 128 : 65536)));
    assert.equal(fnv64(s), reference(s));
  }
});
