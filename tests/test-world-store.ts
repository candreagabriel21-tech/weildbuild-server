// Unit tests for the compressed world format (shared/world-store.ts).
// Run: npm run test:world-store   (no database needed)
import { packWorld, unpackWorld, isPackedWorld, packedWorldHash, WBGZ_MAGIC } from "../src/shared/world-store";
import { gzipSync } from "zlib";
import { createHash } from "crypto";

let pass = 0, fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${detail}`); }
}

const world = {
  version: 1,
  name: "test",
  objects: Array.from({ length: 500 }, (_, i) => ({
    id: `part${i}`, type: "block", position: [i, 1.5, -i], size: [4, 1, 2], color: [255, 0, 0], rotation: [0, 0, 0],
    anchored: true, name: `Part ${i}`, material: "plastic", transparency: 0,
  })),
  joints: [],
  worldSettings: { sky_color_top: [0.2, 0.5, 1], gravity: 196.2 },
};
const json = JSON.stringify(world);

console.log("== pack / unpack ==");
const packed = packWorld(world);
check("packs into bytes", packed !== null && packed.length > 37);
check("starts with the WBGZ magic", packed !== null && Buffer.from(packed).subarray(0, 5).toString("ascii") === WBGZ_MAGIC);
check("is much smaller than the JSON", packed !== null && packed.length * 5 < json.length, `${packed?.length} vs ${json.length}`);
check("isPackedWorld recognises it", isPackedWorld(packed));
const unpacked = unpackWorld(packed);
check("unpacks to the same object", unpacked !== null && JSON.stringify(unpacked.studioState) === json);
check("reports the sha256 of the JSON", unpacked !== null && unpacked.sha256 === createHash("sha256").update(Buffer.from(json, "utf8")).digest("hex"));
check("packedWorldHash reads the header without decompressing", packedWorldHash(packed) === unpacked!.sha256);

console.log("== damage detection ==");
const flipped = Buffer.from(packed!);
flipped[flipped.length - 5] ^= 0x01;
check("a flipped byte in the gzip data is detected", unpackWorld(flipped) === null);
const badHash = Buffer.from(packed!);
badHash[10] ^= 0x01;
check("a wrong checksum is detected", unpackWorld(badHash) === null);
check("a truncated world is rejected", unpackWorld(packed!.subarray(0, 40)) === null);
check("random bytes are not a packed world", !isPackedWorld(Buffer.from("hello world, this is not a world at all")));
check("an array is not accepted as a world", packWorld([1, 2, 3]) !== null && unpackWorld(packWorld([1, 2, 3]) as any) === null);
check("unserialisable input returns null", packWorld({ get x() { throw new Error("boom"); } }) === null);

console.log("== other formats are left alone ==");
const legacy = Buffer.concat([Buffer.from("WBWD1"), gzipSync(Buffer.from("x"))]);
check("a legacy encrypted blob is not mistaken for a packed world", !isPackedWorld(legacy));
check("unpack of a legacy blob returns null (the caller falls back to decrypting)", unpackWorld(legacy) === null);
check("a Uint8Array (what Prisma returns) works too", isPackedWorld(new Uint8Array(packed!)) && unpackWorld(new Uint8Array(packed!)) !== null);

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
