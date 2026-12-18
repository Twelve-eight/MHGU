// SPDX-License-Identifier: MIT
// Clean-room MT Framework XFS\0 v0x10 binary deserializer (MIT License).
// Verified against Switch MHGU 1.4.0 loader (0x82fb14..0x8307bc):
//   - 0x82fbec: major version === 0x10 (observed minors across 3,680 retail XFS: 0, 1, 2, 256/0x100, 509/0x1fd)
//   - 0x82fc84: propCount = u32 & 0x7fff; prop descriptor stride = 0x28 (40 B)
//   - 0x82fe40..0x82fe4c: classIdx = (hdr >>> 1) & 0x7fff; classIdx === 0x7fff => NULL
//   - 0x8302f8: type 0x14 (MtVector4) reads 0x10 (16) bytes = 4 x f32 LE
// Single source of truth shared across MHGU clean-room KB builders.

export const XFS_MAGIC = 'XFS\0';
export const XFS_VER_MAJOR = 0x10;
export const XFS_PROP_STRIDE = 0x28;

function assertRange(buf, offset, length, label, what) {
  if (offset < 0 || length < 0 || offset + length > buf.length) {
    throw new Error(
      `${label}: out of bounds reading ${length} B at 0x${offset.toString(16)} (${what}, len=${buf.length})`,
    );
  }
}

/**
 * Strict fail-closed MT Framework XFS\0 binary parser.
 *
 * @param {Buffer|Uint8Array} input
 * @param {string} [label='<xfs>']
 * @param {{ expectedMinor?: number|null, arrayMode?: 'compact'|'attr'|'ordered', stringEncoding?: 'latin1'|'utf8' }} [opts]
 */
export function parseXfs(input, label = '<xfs>', opts = {}) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const expectedMinor = opts.expectedMinor ?? null;
  const arrayMode = opts.arrayMode ?? 'compact';
  const strEnc = opts.stringEncoding ?? 'latin1';

  if (buf.length < 0x18) {
    throw new Error(`${label}: buffer too small (${buf.length} B) for XFS header`);
  }
  const magic = buf.toString('latin1', 0, 4);
  if (magic !== XFS_MAGIC) {
    throw new Error(`${label}: bad XFS magic ${JSON.stringify(magic)}`);
  }
  const major = buf.readUInt16LE(4);
  const minor = buf.readUInt16LE(6);
  if (major !== XFS_VER_MAJOR) {
    throw new Error(`${label}: unsupported XFS major version 0x${major.toString(16)} (expected 0x10)`);
  }
  if (expectedMinor !== null && minor !== expectedMinor) {
    throw new Error(`${label}: unsupported XFS minor version ${minor} (expected ${expectedMinor})`);
  }

  const objCount = buf.readUInt32LE(8);
  const unk12 = buf.readUInt32LE(12);
  const classCount = buf.readUInt32LE(16);
  const schemaSize = buf.readUInt32LE(20);
  const schemaStart = 0x18;
  const dataStart = schemaStart + schemaSize;
  if (dataStart > buf.length) {
    throw new Error(`${label}: XFS schema ends at 0x${dataStart.toString(16)} > ${buf.length} B`);
  }
  if (classCount * 4 > schemaSize) {
    throw new Error(`${label}: XFS classCount=${classCount} table (${classCount * 4} B) exceeds schemaSize=${schemaSize} B`);
  }

  const classes = [];
  for (let i = 0; i < classCount; i++) {
    const rel = buf.readUInt32LE(schemaStart + i * 4);
    const co = schemaStart + rel;
    if (co < schemaStart || co + 8 > dataStart) {
      throw new Error(`${label}: class[${i}] header @0x${co.toString(16)} out of schema bounds`);
    }
    const hash = buf.readUInt32LE(co);
    const propCount = buf.readUInt32LE(co + 4) & 0x7fff; // ARM32 0x82fc84: bfc r0, #15, #17
    const props = [];
    for (let p = 0; p < propCount; p++) {
      const po = co + 8 + p * XFS_PROP_STRIDE;
      if (po + XFS_PROP_STRIDE > dataStart) {
        throw new Error(`${label}: class[${i}].prop[${p}] out of schema bounds`);
      }
      const nameOff = schemaStart + buf.readUInt32LE(po);
      if (nameOff < schemaStart || nameOff >= dataStart) {
        throw new Error(`${label}: class[${i}].prop[${p}] name offset out of schema bounds`);
      }
      let ne = nameOff;
      while (ne < dataStart && buf[ne] !== 0) ne++;
      if (ne >= dataStart) {
        throw new Error(`${label}: class[${i}].prop[${p}] unterminated name in schema`);
      }
      const name = buf.subarray(nameOff, ne).toString(strEnc);
      const type = buf[po + 4];
      const attr = buf[po + 5];
      const size = buf.readUInt16LE(po + 6);
      props.push({ index: p, name, type, attr, flags: attr, size });
    }
    classes.push({ idx: i, index: i, hash, typeHash: hash, propCount, props });
  }

  let pos = dataStart;
  const objectsById = new Map();

  const readCStr = () => {
    let e = pos;
    while (e < buf.length && buf[e] !== 0) e++;
    if (e >= buf.length) {
      throw new Error(`${label}: unterminated XFS string at 0x${pos.toString(16)}`);
    }
    const s = buf.subarray(pos, e).toString(strEnc);
    pos = e + 1;
    return s;
  };

  function readPrim(type, size, propName) {
    switch (type) {
      case 0x01:
      case 0x02:
        return readObj();
      case 0x03: { assertRange(buf, pos, 1, label, 'bool'); const v = buf[pos++] !== 0; return v; }
      case 0x04: { assertRange(buf, pos, 1, label, 'u8'); const v = buf[pos++]; return v; }
      case 0x05: { assertRange(buf, pos, 2, label, 'u16'); const v = buf.readUInt16LE(pos); pos += 2; return v; }
      case 0x06: { assertRange(buf, pos, 4, label, 'u32'); const v = buf.readUInt32LE(pos); pos += 4; return v; }
      case 0x07: { assertRange(buf, pos, 8, label, 'u64'); const v = Number(buf.readBigUInt64LE(pos)); pos += 8; return v; }
      case 0x08: { assertRange(buf, pos, 1, label, 's8'); const v = buf.readInt8(pos++); return v; }
      case 0x09: { assertRange(buf, pos, 2, label, 's16'); const v = buf.readInt16LE(pos); pos += 2; return v; }
      case 0x0a: { assertRange(buf, pos, 4, label, 's32'); const v = buf.readInt32LE(pos); pos += 4; return v; }
      case 0x0b: { assertRange(buf, pos, 8, label, 's64'); const v = Number(buf.readBigInt64LE(pos)); pos += 8; return v; }
      case 0x0c: { assertRange(buf, pos, 4, label, 'f32'); const v = buf.readFloatLE(pos); pos += 4; return v; }
      case 0x0d: { assertRange(buf, pos, 8, label, 'f64'); const v = buf.readDoubleLE(pos); pos += 8; return v; }
      case 0x0e:
        return readCStr();
      case 0x14: { // MT Framework MtVector4 (ARM32 0x08302f8: mov r2, #0x10 -> 16 B)
        if (size && size !== 16) {
          throw new Error(`${label}: XFS type 0x14 (${propName}) unexpected size=${size}, expected 16`);
        }
        assertRange(buf, pos, 16, label, 'vec4');
        const v = [
          buf.readFloatLE(pos),
          buf.readFloatLE(pos + 4),
          buf.readFloatLE(pos + 8),
          buf.readFloatLE(pos + 12),
        ];
        pos += 16;
        return v;
      }
      case 0x80: { // cResource reference
        assertRange(buf, pos, 1, label, 'cResource.tag');
        const tag = buf[pos++];
        if (tag === 2) {
          const resType = readCStr();
          const resPath = readCStr();
          return { resType, resPath };
        }
        if (tag === 1) {
          const s = readCStr();
          return s === 'null' ? null : { resType: 'ref1', resPath: s };
        }
        if (tag === 0) return null;
        throw new Error(`${label}: unknown cResource tag ${tag} at 0x${(pos - 1).toString(16)}`);
      }
      default:
        throw new Error(`${label}: unsupported XFS prop type 0x${type.toString(16)} (${propName}, size=${size}) at 0x${pos.toString(16)}`);
    }
  }

  function readObj() {
    assertRange(buf, pos, 4, label, 'objHdr');
    const hdr = buf.readUInt32LE(pos);
    pos += 4;
    const hasBody = (hdr & 1) !== 0;
    const classIdx = (hdr >>> 1) & 0x7fff; // ARM32 0x82fe44: ubfx r0, r6, #1, #15
    const objId = hdr >>> 16;

    // ARM32 0x82fe40..0x82fe4c: classIdx === 0x7fff => NULL sentinel
    if (classIdx === 0x7fff) return null;

    if (!hasBody) {
      if (arrayMode === 'ordered') {
        return { $ref: objId, $classIdx: classIdx };
      }
      return objectsById.get(objId) ?? (arrayMode === 'attr' ? { _ref: objId, _classIdx: classIdx } : { _refId: objId, _classIdx: classIdx });
    }

    const cls = classes[classIdx];
    if (!cls) {
      throw new Error(`${label}: invalid XFS classIdx ${classIdx} at 0x${(pos - 4).toString(16)}`);
    }
    const blockStart = pos;
    assertRange(buf, pos, 4, label, 'objSize');
    const byteSize = buf.readUInt32LE(pos);
    pos += 4;
    const endPos = blockStart + byteSize; // includes the 4-byte byteSize field itself
    if (byteSize < 4 || endPos > buf.length) {
      throw new Error(`${label}: invalid XFS object byteSize=${byteSize} at 0x${blockStart.toString(16)}`);
    }

    if (arrayMode === 'ordered') {
      const props = {};
      const orderedProps = [];
      const obj = { $class: classIdx, $hash: cls.hash, $id: objId, $classIdx: classIdx, $typeHash: cls.hash, $objId: objId, props, orderedProps };
      objectsById.set(objId, obj);
      for (const p of cls.props) {
        assertRange(buf, pos, 4, label, `${p.name}.count`);
        const count = buf.readUInt32LE(pos);
        pos += 4;
        const vals = [];
        for (let k = 0; k < count; k++) vals.push(readPrim(p.type, p.size, p.name));
        let val;
        if (p.type === 0x01 || p.type === 0x02) {
          val = (count === 1 && p.type === 0x01) ? vals[0] : vals;
        } else if (count === 1) {
          val = vals[0];
        } else {
          val = vals;
        }
        props[p.name] = val;
        orderedProps.push({ index: p.index, name: p.name, type: p.type, flags: p.attr, size: p.size, count, value: val, values: vals });
      }
      if (pos !== endPos) {
        throw new Error(`${label}: XFS object class[${classIdx}] size mismatch pos=0x${pos.toString(16)} != expected 0x${endPos.toString(16)}`);
      }
      return obj;
    }

    const obj = arrayMode === 'attr'
      ? { _classHash: cls.hash, _id: objId }
      : { _classIdx: classIdx, _hash: '0x' + cls.hash.toString(16).padStart(8, '0'), _objId: objId };
    objectsById.set(objId, obj);

    for (const p of cls.props) {
      assertRange(buf, pos, 4, label, `${p.name}.count`);
      const count = buf.readUInt32LE(pos);
      pos += 4;
      if (arrayMode === 'attr') {
        const vals = [];
        for (let k = 0; k < count; k++) vals.push(readPrim(p.type, p.size, p.name));
        obj[p.name] = (p.attr & 0x20) ? vals : (vals.length === 1 ? vals[0] : vals);
      } else {
        if (count === 0) {
          obj[p.name] = (p.type === 1 || p.type === 2) ? [] : null;
        } else if (count === 1 && p.type !== 2) {
          obj[p.name] = readPrim(p.type, p.size, p.name);
        } else {
          const arr = [];
          for (let k = 0; k < count; k++) arr.push(readPrim(p.type, p.size, p.name));
          obj[p.name] = arr;
        }
      }
    }

    if (pos !== endPos) {
      throw new Error(`${label}: class[${classIdx}] size mismatch pos=0x${pos.toString(16)} != end=0x${endPos.toString(16)}`);
    }
    return obj;
  }

  const root = readObj();
  if (pos !== buf.length) {
    throw new Error(`${label}: trailing bytes after XFS stream (pos=0x${pos.toString(16)}, len=0x${buf.length.toString(16)})`);
  }

  return {
    major,
    minor,
    ver: major,
    verMajor: major,
    verMinor: minor,
    unk6: minor,
    objCount,
    unk12,
    classCount,
    classes,
    bytes: buf.length,
    root,
  };
}
