// Формат TC/TM и CRC-16/CCITT-FALSE учебного канала (моделирование).
// Зеркало mka-mission/protocol.py. Логический канал, не реальный радиотракт.
export const SYNC_HI = 0x1f;
export const SYNC_LO = 0x2b;
export const APID_TC = 0x002b;
export const APID_TM = 0x002a;
export const CODE_SET_ATTITUDE = 0x10;
export const STATUS_IDLE = 0;
export const STATUS_MOVING = 1;
export const STATUS_HELD = 2;
export const CRC_POLY = 0x1021;
export const CRC_INIT = 0xffff;
export const TC_LEN = 15;
export const TM_LEN = 18;

// CRC-16/CCITT-FALSE: полином 0x1021, init 0xFFFF, без отражения, без финального XOR.
// Эталонный вектор: crc16("123456789") === 0x29b1.
export function crc16(bytes) {
  let crc = CRC_INIT;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ CRC_POLY) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc >>> 0;
}

const writeU16 = (out, offset, value) => {
  out[offset] = (value >>> 8) & 0xff;
  out[offset + 1] = value & 0xff;
};

const writeU32 = (out, offset, value) => {
  out[offset] = (value >>> 24) & 0xff;
  out[offset + 1] = (value >>> 16) & 0xff;
  out[offset + 2] = (value >>> 8) & 0xff;
  out[offset + 3] = value & 0xff;
};

const angleCents = (value) => Math.round(value * 100) & 0xffff;

export function buildTc(sequence, unixTime, valueDeg) {
  const frame = new Uint8Array(TC_LEN);
  frame[0] = SYNC_HI;
  frame[1] = SYNC_LO;
  writeU16(frame, 2, APID_TC);
  writeU16(frame, 4, sequence);
  writeU32(frame, 6, unixTime);
  frame[10] = CODE_SET_ATTITUDE;
  writeU16(frame, 11, angleCents(valueDeg));
  writeU16(frame, 13, crc16(frame.subarray(0, 13)));
  return frame;
}

export function buildTm(sequence, unixTime, angleDeg, targetDeg, status, battery) {
  const frame = new Uint8Array(TM_LEN);
  frame[0] = SYNC_HI;
  frame[1] = SYNC_LO;
  writeU16(frame, 2, APID_TM);
  writeU16(frame, 4, sequence);
  writeU32(frame, 6, unixTime);
  writeU16(frame, 10, angleCents(angleDeg));
  writeU16(frame, 12, angleCents(targetDeg));
  frame[14] = status & 0xff;
  frame[15] = battery & 0xff;
  writeU16(frame, 16, crc16(frame.subarray(0, 16)));
  return frame;
}

export function hexstr(frame) {
  return Array.from(frame, (byte) => byte.toString(16).toUpperCase().padStart(2, "0")).join(" ");
}
