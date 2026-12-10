import { deflateSync } from "node:zlib";
import { writeFileSync } from "node:fs";

function png(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    const row = y * (size * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < size; x += 1) {
      const i = row + 1 + x * 4;
      const nx = (x / size) * 64;
      const ny = (y / size) * 64;
      const inMark = (nx - 32) ** 2 / 420 + (ny - 34) ** 2 / 180 < 1 && ny > 22 && ny < 46;
      const wheel = (nx - 22) ** 2 + (ny - 42) ** 2 < 18 || (nx - 42) ** 2 + (ny - 42) ** 2 < 18;
      const bg = 0x1c1915;
      const color = wheel ? 0xef7d4a : inMark ? 0xd7f3e4 : bg;
      raw[i] = (color >> 16) & 255;
      raw[i + 1] = (color >> 8) & 255;
      raw[i + 2] = color & 255;
      raw[i + 3] = 255;
    }
  }
  const compressed = deflateSync(raw);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", compressed), chunk("IEND", Buffer.alloc(0))]);
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc(Buffer.concat([Buffer.from(type), data])), 8 + data.length);
  return out;
}

function crc(buf) {
  let c = ~0;
  for (const byte of buf) {
    c ^= byte;
    for (let i = 0; i < 8; i += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

writeFileSync(new URL("../src/client/public/icon-192.png", import.meta.url), png(192));
writeFileSync(new URL("../src/client/public/icon-512.png", import.meta.url), png(512));
