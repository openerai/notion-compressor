// Renders the app icon SVG to PNGs at standard Windows sizes,
// then assembles them into a multi-resolution PNG-in-ICO file.
const fs = require('fs/promises');
const path = require('path');
const sharp = require('sharp');

const SIZES = [16, 32, 48, 64, 128, 256];
const OUT = path.join(__dirname, '..', 'build', 'icon.ico');

// Design: rounded blue square with two arrows compressing toward the center.
// Drawn in a 256-unit viewBox so it scales cleanly to every output size.
const SVG = `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#5b8df0"/>
      <stop offset="1" stop-color="#3a6ad8"/>
    </linearGradient>
    <filter id="sh" x="-10%" y="-10%" width="120%" height="120%">
      <feGaussianBlur stdDeviation="2"/>
    </filter>
  </defs>
  <rect width="256" height="256" rx="52" fill="url(#bg)"/>
  <!-- Top arrow pointing down (tip near center) -->
  <path d="M 128 116 L 88 76 L 114 76 L 114 44 L 142 44 L 142 76 L 168 76 Z" fill="white"/>
  <!-- Bottom arrow pointing up (tip near center) -->
  <path d="M 128 140 L 88 180 L 114 180 L 114 212 L 142 212 L 142 180 L 168 180 Z" fill="white"/>
  <!-- Thin compression line in the middle -->
  <rect x="56" y="124" width="144" height="8" rx="4" fill="white" opacity="0.55"/>
</svg>
`;

function buildIco(images) {
  const count = images.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);

  const entries = Buffer.alloc(count * 16);
  const headerTotal = 6 + count * 16;
  let dataOffset = headerTotal;

  for (let i = 0; i < count; i++) {
    const { size, buffer } = images[i];
    const off = i * 16;
    entries.writeUInt8(size === 256 ? 0 : size, off);
    entries.writeUInt8(size === 256 ? 0 : size, off + 1);
    entries.writeUInt8(0, off + 2);
    entries.writeUInt8(0, off + 3);
    entries.writeUInt16LE(1, off + 4);
    entries.writeUInt16LE(32, off + 6);
    entries.writeUInt32LE(buffer.length, off + 8);
    entries.writeUInt32LE(dataOffset, off + 12);
    dataOffset += buffer.length;
  }

  return Buffer.concat([header, entries, ...images.map((i) => i.buffer)]);
}

async function main() {
  await fs.mkdir(path.dirname(OUT), { recursive: true });
  const svgBuf = Buffer.from(SVG);
  const images = [];
  for (const size of SIZES) {
    const buffer = await sharp(svgBuf)
      .resize(size, size)
      .png({ compressionLevel: 9 })
      .toBuffer();
    images.push({ size, buffer });
  }
  const ico = buildIco(images);
  await fs.writeFile(OUT, ico);
  // Also write a 512x512 PNG for reference / non-Windows targets.
  await sharp(svgBuf).resize(512, 512).png().toFile(path.join(path.dirname(OUT), 'icon.png'));
  console.log(`wrote ${OUT} (${(ico.length / 1024).toFixed(1)} KB, ${SIZES.length} sizes)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
