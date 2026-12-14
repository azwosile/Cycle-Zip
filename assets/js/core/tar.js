/**
 * POSIX ustar TAR header & entry helpers (512-byte aligned).
 */

const enc = new TextEncoder();

export function padTo512(len) {
  const r = len & 511;
  return r === 0 ? 0 : 512 - r;
}

export function makeTarHeader(name, size, mtime = 1700000000) {
  const nameBytes = enc.encode(name);
  if (nameBytes.length > 100) {
    throw new RangeError(`TAR filename exceeds 100 bytes: ${name}`);
  }
  const hdr = new Uint8Array(512);
  hdr.set(nameBytes, 0);

  const writeOctal = (offset, width, val) => {
    const s = Math.floor(val).toString(8).padStart(width - 1, '0');
    if (s.length > width - 1) {
      throw new RangeError(`Value ${val} overflows octal field width ${width}`);
    }
    for (let i = 0; i < s.length; i++) {
      hdr[offset + i] = s.charCodeAt(i);
    }
    hdr[offset + s.length] = 0;
  };

  writeOctal(100, 8, 0o644);   // mode
  writeOctal(108, 8, 0);       // uid
  writeOctal(116, 8, 0);       // gid
  writeOctal(124, 12, size);   // size
  writeOctal(136, 12, mtime);  // mtime

  // Checksum field filled with spaces during computation
  for (let i = 148; i < 156; i++) hdr[i] = 0x20;

  hdr[156] = 0x30; // '0' regular file

  // ustar magic + version
  hdr.set(enc.encode('ustar\0'), 257);
  hdr.set(enc.encode('00'), 263);

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += hdr[i];

  // 6 octal digits + NUL + space
  const sumStr = sum.toString(8).padStart(6, '0');
  for (let i = 0; i < 6; i++) hdr[148 + i] = sumStr.charCodeAt(i);
  hdr[154] = 0;
  hdr[155] = 0x20;

  return hdr;
}

export function makeTarEntry(name, data, mtime = 1700000000) {
  const hdr = makeTarHeader(name, data.length, mtime);
  const pad = padTo512(data.length);
  const out = new Uint8Array(512 + data.length + pad);
  out.set(hdr, 0);
  out.set(data, 512);
  return out;
}
