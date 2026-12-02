// Generates the app icons (three "feed" bars on a dark background) as PNGs, no dependencies.
import { writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

const CRC = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
const crc32 = (buf) => {
  let c = -1;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
};
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

const BG = [13, 13, 18];
const BARS = [ // [y, width, colour] in units of the icon size
  [0.30, 0.56, [229, 72, 77]],
  [0.47, 0.44, [132, 157, 255]],
  [0.64, 0.30, [76, 195, 138]],
];

function icon(size) {
  const px = Buffer.alloc(size * (size * 3 + 1));
  const h = 0.1 * size, x0 = 0.22 * size, r = h / 2;
  for (let y = 0; y < size; y++) {
    px[y * (size * 3 + 1)] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      let col = BG;
      for (const [by, bw, c] of BARS) {
        const top = by * size, x1 = x0 + bw * size;
        const cy = top + r;
        const cx = Math.min(Math.max(x + 0.5, x0 + r), x1 - r); // rounded-capsule hit test
        if ((x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 <= r * r) col = c;
      }
      px.set(col, y * (size * 3 + 1) + 1 + x * 3);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr), chunk("IDAT", deflateSync(px)), chunk("IEND", Buffer.alloc(0)),
  ]);
}

for (const size of [180, 192, 512]) {
  writeFileSync(new URL(`../public/icons/icon-${size}.png`, import.meta.url), icon(size));
}
console.log("icons written");
