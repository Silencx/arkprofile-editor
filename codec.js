'use strict';
/*
 * ARK: Survival Ascended .arkprofile <-> JSON codec.
 *
 * File layout (little-endian):
 *   header:  int32 version, int32 unkA, int32 unkB, int32 objectCount
 *   objects: objectCount entries:
 *     guid[16], class(UEString), int32 isItem, int32 nameCount, names(UEString[]),
 *     int32 f1, int32 f2, int32 f3, int32 propsOffset (absolute), int32 unk
 *   property blocks (one per object, at propsOffset):
 *     byte leadByte, property list terminated by name "None", trailer bytes
 *
 * Property layout:
 *   name(UEString) -- "None" ends a list
 *   type(UEString)
 *   typeArgs: repeat { int32 flag; flag==1 -> read UEString; else stop }
 *   byte g1, int32 dataSize, byte g2 (bool value lives in g2), payload[dataSize]
 *
 * UEString: int32 n; n>0 utf8 bytes incl NUL; n<0 utf16le (-n) chars incl NUL; n==0 empty.
 *
 * Anything not confidently decodable is kept as a hex blob so re-serialization
 * is byte-exact. Sizes and object offsets are recomputed on encode; header ints
 * are preserved verbatim.
 */

const FORMAT = 'arkprofile-json/1';

/* ---------- reader ---------- */

class Reader {
  constructor(buf) { this.b = buf; this.p = 0; }
  get pos() { return this.p; }
  set pos(v) { this.p = v; }
  need(n) { if (this.p + n > this.b.length) throw new Error(`read past EOF at ${this.p} (+${n})`); }
  u8()  { this.need(1); return this.b.readUInt8(this.p++); }
  i32() { this.need(4); const v = this.b.readInt32LE(this.p); this.p += 4; return v; }
  u32() { this.need(4); const v = this.b.readUInt32LE(this.p); this.p += 4; return v; }
  i64() { this.need(8); const v = this.b.readBigInt64LE(this.p); this.p += 8; return v; }
  u64() { this.need(8); const v = this.b.readBigUInt64LE(this.p); this.p += 8; return v; }
  f32() { this.need(4); const v = this.b.readFloatLE(this.p); this.p += 4; return v; }
  f64() { this.need(8); const v = this.b.readDoubleLE(this.p); this.p += 8; return v; }
  bytes(n) { this.need(n); const v = this.b.subarray(this.p, this.p + n); this.p += n; return v; }
  /* UE string; returns { s, wide } */
  ustr() {
    const n = this.i32();
    if (n === 0) return { s: '', wide: false };
    if (n > 0) {
      if (n > 0x100000) throw new Error(`implausible string length ${n} at ${this.p - 4}`);
      const raw = this.bytes(n);
      if (raw[n - 1] !== 0) throw new Error(`string not NUL-terminated at ${this.p - n}`);
      return { s: raw.toString('utf8', 0, n - 1), wide: false };
    }
    const chars = -n;
    if (chars > 0x100000) throw new Error(`implausible wide string length ${chars}`);
    const raw = this.bytes(chars * 2);
    return { s: raw.toString('utf16le', 0, (chars - 1) * 2), wide: true };
  }
}

/* ---------- writer ---------- */

class Writer {
  constructor() { this.chunks = []; this.len = 0; }
  push(buf) { this.chunks.push(buf); this.len += buf.length; }
  u8(v)  { const b = Buffer.allocUnsafe(1); b.writeUInt8(v & 0xff); this.push(b); }
  i32(v) { const b = Buffer.allocUnsafe(4); b.writeInt32LE(v); this.push(b); }
  u32(v) { const b = Buffer.allocUnsafe(4); b.writeUInt32LE(v >>> 0); this.push(b); }
  i64(v) { const b = Buffer.allocUnsafe(8); b.writeBigInt64LE(BigInt(v)); this.push(b); }
  u64(v) { const b = Buffer.allocUnsafe(8); b.writeBigUInt64LE(BigInt(v)); this.push(b); }
  f32(v) { const b = Buffer.allocUnsafe(4); b.writeFloatLE(v); this.push(b); }
  f64(v) { const b = Buffer.allocUnsafe(8); b.writeDoubleLE(v); this.push(b); }
  bytes(buf) { this.push(buf); }
  ustr(s, wide) {
    if (s === '' && !wide) { this.i32(0); return; }
    const needsWide = wide || /[^\x00-\x7f]/.test(s);
    if (needsWide) {
      this.i32(-(s.length + 1));
      this.push(Buffer.from(s + '\0', 'utf16le'));
    } else {
      const raw = Buffer.from(s + '\0', 'utf8');
      this.i32(raw.length);
      this.push(raw);
    }
  }
  buffer() { return Buffer.concat(this.chunks, this.len); }
}

const hex = (buf) => buf.toString('hex');
const unhex = (h) => Buffer.from(h, 'hex');

/* ---------- property parsing ---------- */

const INT_TYPES = {
  Int8Property:  { size: 1, rd: (r) => r.b.readInt8(r.p),  },
  UInt16Property:{ size: 2, },
  Int16Property: { size: 2, },
  IntProperty:   { size: 4, },
  UInt32Property:{ size: 4, },
  Int64Property: { size: 8, },
  UInt64Property:{ size: 8, },
};

function readScalar(r, type) {
  switch (type) {
    case 'Int8Property':   return r.bytes(1).readInt8(0);
    case 'ByteProperty':   return r.u8();
    case 'Int16Property':  return r.bytes(2).readInt16LE(0);
    case 'UInt16Property': return r.bytes(2).readUInt16LE(0);
    case 'IntProperty':    return r.i32();
    case 'UInt32Property': return r.u32();
    case 'Int64Property':  return r.i64().toString();   // string: no JS precision loss
    case 'UInt64Property': return r.u64().toString();
    case 'FloatProperty':  return r.f32();
    case 'DoubleProperty': return r.f64();
    default: return undefined;
  }
}

function writeScalar(w, type, v) {
  switch (type) {
    case 'Int8Property':   { const b = Buffer.allocUnsafe(1); b.writeInt8(v); w.push(b); return true; }
    case 'ByteProperty':   w.u8(v); return true;
    case 'Int16Property':  { const b = Buffer.allocUnsafe(2); b.writeInt16LE(v); w.push(b); return true; }
    case 'UInt16Property': { const b = Buffer.allocUnsafe(2); b.writeUInt16LE(v); w.push(b); return true; }
    case 'IntProperty':    w.i32(v); return true;
    case 'UInt32Property': w.u32(v); return true;
    case 'Int64Property':  w.i64(v); return true;
    case 'UInt64Property': w.u64(v); return true;
    case 'FloatProperty':  w.f32(v); return true;
    case 'DoubleProperty': w.f64(v); return true;
    default: return false;
  }
}

const SCALAR_SIZES = {
  Int8Property: 1, ByteProperty: 1, Int16Property: 2, UInt16Property: 2,
  IntProperty: 4, UInt32Property: 4, Int64Property: 8, UInt64Property: 8,
  FloatProperty: 4, DoubleProperty: 8,
};

/* raw (non property-list) structs decoded by name; everything else -> hex */
const RAW_STRUCTS = {
  Vector:      { fields: ['x', 'y', 'z'],      elem: 'f64', size: 24 },
  Rotator:     { fields: ['pitch', 'yaw', 'roll'], elem: 'f64', size: 24 },
  Quat:        { fields: ['x', 'y', 'z', 'w'], elem: 'f64', size: 32 },
  Vector2D:    { fields: ['x', 'y'],           elem: 'f64', size: 16 },
  LinearColor: { fields: ['r', 'g', 'b', 'a'], elem: 'f32', size: 16 },
  Color:       { fields: ['b', 'g', 'r', 'a'], elem: 'u8',  size: 4 },
  IntPoint:    { fields: ['x', 'y'],           elem: 'i32', size: 8 },
};

function readUEStringChecked(r) {
  const { s, wide } = r.ustr();
  return wide ? { $str: s, wide: true } : s;
}
const strVal = (v) => (typeof v === 'string' ? v : v.$str);
const strWide = (v) => (typeof v === 'string' ? false : !!v.wide);

/* parse one property; returns null when list terminator "None" reached */
function parseProperty(r) {
  const name = r.ustr().s;
  if (name === 'None') return null;
  const type = r.ustr().s;
  if (!/^[A-Za-z0-9_]+$/.test(type)) throw new Error(`bad property type "${type}" at ${r.pos}`);

  const typeArgs = [];
  for (;;) {
    const flag = r.i32();
    if (flag === 0) break;
    if (flag !== 1) throw new Error(`bad typeArgs flag ${flag} at ${r.pos - 4}`);
    typeArgs.push(r.ustr().s);
  }
  const size = r.i32();
  const flags = r.u8(); // bit 0x01: int32 array index follows; for bools the remaining bits carry the value
  const index = (flags & 0x01) ? r.i32() : undefined;
  if (size < 0 || r.pos + size > r.b.length) throw new Error(`bad dataSize ${size} at ${r.pos - 5}`);
  const payload = r.bytes(size);

  const prop = { name, type };
  if (typeArgs.length) prop.typeArgs = typeArgs;
  if (index !== undefined) prop.index = index;
  const g2 = flags & ~0x01;

  if (type === 'BoolProperty') {
    prop.value = g2 !== 0;
    if (g2 !== 0 && g2 !== 0x10) prop._boolByte = g2; // preserve unusual encodings
    if (size !== 0) prop._extra = hex(payload);
    return prop;
  }
  if (g2 !== 0) prop._g2 = g2;

  decodePayload(prop, payload);
  return prop;
}

function decodePayload(prop, payload) {
  const r = new Reader(payload);
  const t = prop.type;
  try {
    if (t in SCALAR_SIZES && t !== 'ByteProperty') {
      if (payload.length !== SCALAR_SIZES[t]) throw 0;
      prop.value = readScalar(r, t);
      return;
    }
    if (t === 'ByteProperty') {
      if (prop.typeArgs && prop.typeArgs.length && prop.typeArgs[0] !== 'None') {
        const v = readUEStringChecked(r);            // enum byte: payload is a name string
        if (r.pos !== payload.length) throw 0;
        prop.value = strVal(v);
        prop.enum = prop.typeArgs[0];
        return;
      }
      if (payload.length !== 1) throw 0;
      prop.value = r.u8();
      return;
    }
    if (t === 'StrProperty' || t === 'NameProperty') {
      const v = r.ustr();
      if (r.pos !== payload.length) throw 0;
      prop.value = v.s;
      if (v.wide) prop._wide = true;
      return;
    }
    if (t === 'ObjectProperty') {
      const kind = r.i32();                          // 0 = object index, 1 = path string
      if (kind === 1) { const v = r.ustr(); if (r.pos !== payload.length) throw 0; prop.value = { path: v.s }; return; }
      if (kind === 0) { const idx = r.i32(); if (r.pos !== payload.length) throw 0; prop.value = { index: idx }; return; }
      throw 0;
    }
    if (t === 'StructProperty') {
      const structType = prop.typeArgs && prop.typeArgs[0];
      if (structType === 'UniqueNetIdRepl') {
        // u8 flags, UEString idType (e.g. "RedpointEOS"), u8 idLen, idLen bytes
        const fl = r.u8();
        const idType = r.ustr();
        const idLen = r.u8();
        if (r.pos + idLen !== payload.length) throw 0;
        prop.value = { _netIdFlags: fl, idType: idType.s, id: hex(r.bytes(idLen)) };
        if (idType.wide) prop.value._wide = true;
        return;
      }
      if (RAW_STRUCTS[structType] && payload.length === RAW_STRUCTS[structType].size) {
        const def = RAW_STRUCTS[structType], out = {};
        for (const f of def.fields) out[f] = def.elem === 'f64' ? r.f64() : def.elem === 'f32' ? r.f32() : def.elem === 'i32' ? r.i32() : r.u8();
        prop.value = out;
        return;
      }
      const list = tryParsePropertyList(payload);
      if (list) { prop.value = list.props; if (list.trailer) prop._trailer = list.trailer; return; }
      throw 0;
    }
    if (t === 'ArrayProperty') {
      const inner = prop.typeArgs && prop.typeArgs[0];
      const count = r.i32();
      if (count < 0 || count > payload.length) throw 0;
      if (inner in SCALAR_SIZES) {
        if (payload.length !== 4 + count * SCALAR_SIZES[inner]) throw 0;
        const items = [];
        for (let i = 0; i < count; i++) items.push(readScalar(r, inner));
        prop.value = items; return;
      }
      if (inner === 'StrProperty' || inner === 'NameProperty') {
        const items = [];
        for (let i = 0; i < count; i++) items.push(readUEStringChecked(r));
        if (r.pos !== payload.length) throw 0;
        prop.value = items; return;
      }
      if (inner === 'ObjectProperty') {
        const items = [];
        for (let i = 0; i < count; i++) {
          const kind = r.i32();
          if (kind === 1) items.push({ path: r.ustr().s });
          else if (kind === 0) items.push({ index: r.i32() });
          else throw 0;
        }
        if (r.pos !== payload.length) throw 0;
        prop.value = items; return;
      }
      if (inner === 'BoolProperty') {
        const items = [];
        for (let i = 0; i < count; i++) items.push(r.u8() !== 0);
        if (r.pos !== payload.length) throw 0;
        prop.value = items; return;
      }
      if (inner === 'StructProperty') {
        // each item is a property list terminated by "None"
        const items = [];
        for (let i = 0; i < count; i++) {
          const props = [];
          for (;;) {
            const p = parseProperty(r);
            if (p === null) break;
            props.push(p);
          }
          items.push(props);
        }
        if (r.pos !== payload.length) throw 0;
        prop.value = items; return;
      }
      throw 0; // exotic inners: keep raw
    }
    throw 0;
  } catch {
    prop.raw = hex(payload);                         // undecodable: keep byte-exact blob
    delete prop.value;
    delete prop.enum;
    delete prop._wide;
  }
}

/* trailer after "None": either zero padding (<=8 bytes) or int32 1 + 16-byte GUID */
function validTrailer(rest) {
  if (rest.length === 0) return true;
  if (rest.length >= 4 && rest.readInt32LE(0) === 1) return rest.length === 20;
  return rest.length <= 8 && rest.every((b) => b === 0);
}

/* attempt to parse a payload as a full property list; null if it isn't one */
function tryParsePropertyList(payload) {
  try {
    const r = new Reader(payload);
    const props = [];
    for (;;) {
      const p = parseProperty(r);
      if (p === null) break;
      props.push(p);
    }
    const rest = payload.subarray(r.pos);
    if (!validTrailer(rest)) return null;
    return { props, trailer: rest.length ? hex(rest) : '' };
  } catch {
    return null;
  }
}

/* ---------- property serialization ---------- */

function writeProperty(w, prop) {
  w.ustr(prop.name, false);
  w.ustr(prop.type, false);
  for (const a of prop.typeArgs || []) { w.i32(1); w.ustr(a, false); }
  w.i32(0);

  const idxBit = prop.index !== undefined ? 0x01 : 0;

  if (prop.type === 'BoolProperty') {
    const payload = prop._extra ? unhex(prop._extra) : Buffer.alloc(0);
    w.i32(payload.length);
    w.u8((prop.value ? (prop._boolByte || 0x10) : 0) | idxBit);
    if (idxBit) w.i32(prop.index);
    w.bytes(payload);
    return;
  }

  const payload = encodePayload(prop);
  w.i32(payload.length);
  w.u8((prop._g2 || 0) | idxBit);
  if (idxBit) w.i32(prop.index);
  w.bytes(payload);
}

function encodePayload(prop) {
  if (prop.raw !== undefined) return unhex(prop.raw);
  const w = new Writer();
  const t = prop.type;

  if (t === 'ByteProperty' && prop.enum) { w.ustr(prop.value, false); return w.buffer(); }
  if (t in SCALAR_SIZES) { writeScalar(w, t, prop.value); return w.buffer(); }
  if (t === 'StrProperty' || t === 'NameProperty') { w.ustr(prop.value, !!prop._wide); return w.buffer(); }
  if (t === 'ObjectProperty') {
    if ('path' in prop.value) { w.i32(1); w.ustr(prop.value.path, false); }
    else { w.i32(0); w.i32(prop.value.index); }
    return w.buffer();
  }
  if (t === 'StructProperty') {
    const structType = prop.typeArgs && prop.typeArgs[0];
    if (structType === 'UniqueNetIdRepl' && !Array.isArray(prop.value)) {
      const v = prop.value;
      const id = unhex(v.id);
      w.u8(v._netIdFlags);
      w.ustr(v.idType, !!v._wide);
      w.u8(id.length);
      w.bytes(id);
      return w.buffer();
    }
    if (RAW_STRUCTS[structType] && !Array.isArray(prop.value)) {
      const def = RAW_STRUCTS[structType];
      for (const f of def.fields) {
        const v = prop.value[f];
        if (def.elem === 'f64') w.f64(v); else if (def.elem === 'f32') w.f32(v); else if (def.elem === 'i32') w.i32(v); else w.u8(v);
      }
      return w.buffer();
    }
    for (const p of prop.value) writeProperty(w, p);
    w.ustr('None', false);
    if (prop._trailer) w.bytes(unhex(prop._trailer));
    return w.buffer();
  }
  if (t === 'ArrayProperty') {
    const inner = prop.typeArgs && prop.typeArgs[0];
    const items = prop.value;
    w.i32(items.length);
    for (const it of items) {
      if (inner in SCALAR_SIZES) writeScalar(w, inner, it);
      else if (inner === 'StrProperty' || inner === 'NameProperty') w.ustr(strVal(it), strWide(it));
      else if (inner === 'ObjectProperty') { if ('path' in it) { w.i32(1); w.ustr(it.path, false); } else { w.i32(0); w.i32(it.index); } }
      else if (inner === 'BoolProperty') w.u8(it ? 1 : 0);
      else if (inner === 'StructProperty') { for (const p of it) writeProperty(w, p); w.ustr('None', false); }
      else throw new Error(`cannot encode array inner type ${inner} without raw blob`);
    }
    return w.buffer();
  }
  throw new Error(`cannot encode property type ${t} without raw blob`);
}

/* ---------- top level ---------- */

function decode(buf) {
  const r = new Reader(buf);
  const header = { version: r.i32(), unkA: r.i32(), unkB: r.i32() };
  const count = r.i32();
  const objects = [];
  for (let i = 0; i < count; i++) {
    const guid = hex(r.bytes(16));
    const cls = r.ustr().s;
    const isItem = r.i32();
    const nameCount = r.i32();
    const names = [];
    for (let j = 0; j < nameCount; j++) names.push(r.ustr().s);
    const f1 = r.i32(), f2 = r.i32(), f3 = r.i32();
    const propsOffset = r.i32();
    const unk = r.i32();
    objects.push({ guid, class: cls, isItem, names, _flags: [f1, f2, f3], _propsOffset: propsOffset, _unk: unk });
  }
  /* property blocks: each runs from its offset to the next offset (or EOF) */
  const order = objects.map((o, i) => i).sort((a, b) => objects[a]._propsOffset - objects[b]._propsOffset);
  if (objects.length && objects[order[0]]._propsOffset !== r.pos) {
    throw new Error(`gap between object table (${r.pos}) and first property block (${objects[order[0]]._propsOffset})`);
  }
  order.forEach((oi, k) => {
    const start = objects[oi]._propsOffset;
    const end = k + 1 < order.length ? objects[order[k + 1]]._propsOffset : buf.length;
    const br = new Reader(buf.subarray(start, end));
    const lead = br.u8();
    const props = [];
    for (;;) {
      const p = parseProperty(br);
      if (p === null) break;
      props.push(p);
    }
    const trailer = buf.subarray(start + br.pos, end);
    if (!validTrailer(trailer)) {
      throw new Error(`unexpected trailer after object ${oi} property list (${trailer.length} bytes)`);
    }
    const o = objects[oi];
    o._lead = lead;
    o.properties = props;
    o._trailer = hex(trailer);
    o._order = k;
    delete o._propsOffset;
  });
  return { format: FORMAT, header, objects };
}

function encode(doc) {
  if (doc.format !== FORMAT) throw new Error(`unknown format field: ${doc.format}`);
  /* build each object's property block */
  const order = doc.objects.map((o, i) => i).sort((a, b) => (doc.objects[a]._order ?? a) - (doc.objects[b]._order ?? b));
  const blocks = new Array(doc.objects.length);
  for (const i of order) {
    const o = doc.objects[i];
    const w = new Writer();
    w.u8(o._lead ?? 0);
    for (const p of o.properties) writeProperty(w, p);
    w.ustr('None', false);
    if (o._trailer) w.bytes(unhex(o._trailer));
    blocks[i] = w.buffer();
  }
  /* object table size is needed to compute offsets: write with placeholder offsets, then patch */
  const w = new Writer();
  w.i32(doc.header.version); w.i32(doc.header.unkA); w.i32(doc.header.unkB); w.i32(doc.objects.length);
  const patch = [];
  doc.objects.forEach((o) => {
    w.bytes(unhex(o.guid));
    w.ustr(o.class, false);
    w.i32(o.isItem);
    w.i32(o.names.length);
    for (const n of o.names) w.ustr(n, false);
    const [f1, f2, f3] = o._flags || [0, 0, 0];
    w.i32(f1); w.i32(f2); w.i32(f3);
    patch.push(w.len);          // record where propsOffset lives
    w.i32(0);                   // placeholder
    w.i32(o._unk || 0);
  });
  const out = [w.buffer()];
  let cursor = out[0].length;
  const offsets = new Array(doc.objects.length);
  for (const i of order) { offsets[i] = cursor; out.push(blocks[i]); cursor += blocks[i].length; }
  const buf = Buffer.concat(out, cursor);
  doc.objects.forEach((o, i) => buf.writeInt32LE(offsets[i], patch[i]));
  return buf;
}

module.exports = { decode, encode, FORMAT };
