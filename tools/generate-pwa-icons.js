const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function drawRoundedIconPng(size) {
  // Paleta Cappuccino & Caramelo: fondo #a86b43 (168,107,67), borde #693c1f (105,60,31), monograma/caja #f8f3ed (248,243,237)
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const cornerR = size * 0.18;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < size; x++) {
      const idx = rowStart + 1 + x * 4;
      // Distancia a esquinas redondeadas
      const dx = Math.max(cornerR - x, 0, x - (size - 1 - cornerR));
      const dy = Math.max(cornerR - y, 0, y - (size - 1 - cornerR));
      const dist = Math.hypot(dx, dy);

      if (dist > cornerR + 0.5) {
        raw[idx] = 0;
        raw[idx + 1] = 0;
        raw[idx + 2] = 0;
        raw[idx + 3] = 0;
        continue;
      }

      // Color caramelo base
      let r = 168;
      let g = 107;
      let b = 67;
      const a = 255;

      // Degradado sutil hacia abajo (#a86b43 -> #8f5631)
      const grad = y / size;
      r = Math.round(168 - grad * 25);
      g = Math.round(107 - grad * 21);
      b = Math.round(67 - grad * 18);

      // Marco interior cálido (#f8f3ed) formando una caja registradora / billete estilizado
      const nx = x / size;
      const ny = y / size;
      const inOuterCard = nx >= 0.22 && nx <= 0.78 && ny >= 0.26 && ny <= 0.74;
      const inInnerCut = nx >= 0.29 && nx <= 0.71 && ny >= 0.34 && ny <= 0.66;
      const inCenterBar = nx >= 0.38 && nx <= 0.62 && ny >= 0.45 && ny <= 0.55;
      const inAccentDot = Math.hypot(nx - 0.5, ny - 0.5) <= 0.08;

      if ((inOuterCard && !inInnerCut) || inCenterBar || inAccentDot) {
        r = 248;
        g = 243;
        b = 237;
      }

      raw[idx] = r;
      raw[idx + 1] = g;
      raw[idx + 2] = b;
      raw[idx + 3] = a;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const frontendDir = path.join(__dirname, '..', 'frontend');
fs.writeFileSync(path.join(frontendDir, 'icon-192.png'), drawRoundedIconPng(192));
fs.writeFileSync(path.join(frontendDir, 'icon-512.png'), drawRoundedIconPng(512));
console.log('Generated icon-192.png and icon-512.png in frontend/');
