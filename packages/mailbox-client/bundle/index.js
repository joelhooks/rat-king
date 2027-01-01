// packages/envelope/src/envelope.ts
import { Aes128Gcm, CipherSuite, HkdfSha256 } from "@hpke/core";

// packages/lexicon/src/defs.ts
import * as Schema3 from "effect/Schema";

// packages/lexicon/src/edge.pass.ts
import * as Schema2 from "effect/Schema";

// packages/lexicon/src/runtime.ts
import {
  graphemeLen,
  utf8Len,
  isCid,
  parseCid,
  parseCidSafe
} from "@atproto/lex-data";
import * as Syntax from "@atproto/syntax";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaParser from "effect/SchemaParser";

// node_modules/.pnpm/multiformats@13.4.2/node_modules/multiformats/dist/src/bytes.js
var empty = new Uint8Array(0);
function equals(aa, bb) {
  if (aa === bb) {
    return true;
  }
  if (aa.byteLength !== bb.byteLength) {
    return false;
  }
  for (let ii = 0; ii < aa.byteLength; ii++) {
    if (aa[ii] !== bb[ii]) {
      return false;
    }
  }
  return true;
}
function coerce(o) {
  if (o instanceof Uint8Array && o.constructor.name === "Uint8Array") {
    return o;
  }
  if (o instanceof ArrayBuffer) {
    return new Uint8Array(o);
  }
  if (ArrayBuffer.isView(o)) {
    return new Uint8Array(o.buffer, o.byteOffset, o.byteLength);
  }
  throw new Error("Unknown type, must be binary type");
}

// node_modules/.pnpm/multiformats@13.4.2/node_modules/multiformats/dist/src/vendor/base-x.js
function base(ALPHABET, name) {
  if (ALPHABET.length >= 255) {
    throw new TypeError("Alphabet too long");
  }
  var BASE_MAP = new Uint8Array(256);
  for (var j = 0; j < BASE_MAP.length; j++) {
    BASE_MAP[j] = 255;
  }
  for (var i = 0; i < ALPHABET.length; i++) {
    var x = ALPHABET.charAt(i);
    var xc = x.charCodeAt(0);
    if (BASE_MAP[xc] !== 255) {
      throw new TypeError(x + " is ambiguous");
    }
    BASE_MAP[xc] = i;
  }
  var BASE = ALPHABET.length;
  var LEADER = ALPHABET.charAt(0);
  var FACTOR = Math.log(BASE) / Math.log(256);
  var iFACTOR = Math.log(256) / Math.log(BASE);
  function encode7(source) {
    if (source instanceof Uint8Array)
      ;
    else if (ArrayBuffer.isView(source)) {
      source = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
    } else if (Array.isArray(source)) {
      source = Uint8Array.from(source);
    }
    if (!(source instanceof Uint8Array)) {
      throw new TypeError("Expected Uint8Array");
    }
    if (source.length === 0) {
      return "";
    }
    var zeroes = 0;
    var length2 = 0;
    var pbegin = 0;
    var pend = source.length;
    while (pbegin !== pend && source[pbegin] === 0) {
      pbegin++;
      zeroes++;
    }
    var size = (pend - pbegin) * iFACTOR + 1 >>> 0;
    var b58 = new Uint8Array(size);
    while (pbegin !== pend) {
      var carry = source[pbegin];
      var i2 = 0;
      for (var it1 = size - 1; (carry !== 0 || i2 < length2) && it1 !== -1; it1--, i2++) {
        carry += 256 * b58[it1] >>> 0;
        b58[it1] = carry % BASE >>> 0;
        carry = carry / BASE >>> 0;
      }
      if (carry !== 0) {
        throw new Error("Non-zero carry");
      }
      length2 = i2;
      pbegin++;
    }
    var it2 = size - length2;
    while (it2 !== size && b58[it2] === 0) {
      it2++;
    }
    var str = LEADER.repeat(zeroes);
    for (; it2 < size; ++it2) {
      str += ALPHABET.charAt(b58[it2]);
    }
    return str;
  }
  function decodeUnsafe(source) {
    if (typeof source !== "string") {
      throw new TypeError("Expected String");
    }
    if (source.length === 0) {
      return new Uint8Array();
    }
    var psz = 0;
    if (source[psz] === " ") {
      return;
    }
    var zeroes = 0;
    var length2 = 0;
    while (source[psz] === LEADER) {
      zeroes++;
      psz++;
    }
    var size = (source.length - psz) * FACTOR + 1 >>> 0;
    var b256 = new Uint8Array(size);
    while (source[psz]) {
      var carry = BASE_MAP[source.charCodeAt(psz)];
      if (carry === 255) {
        return;
      }
      var i2 = 0;
      for (var it3 = size - 1; (carry !== 0 || i2 < length2) && it3 !== -1; it3--, i2++) {
        carry += BASE * b256[it3] >>> 0;
        b256[it3] = carry % 256 >>> 0;
        carry = carry / 256 >>> 0;
      }
      if (carry !== 0) {
        throw new Error("Non-zero carry");
      }
      length2 = i2;
      psz++;
    }
    if (source[psz] === " ") {
      return;
    }
    var it4 = size - length2;
    while (it4 !== size && b256[it4] === 0) {
      it4++;
    }
    var vch = new Uint8Array(zeroes + (size - it4));
    var j2 = zeroes;
    while (it4 !== size) {
      vch[j2++] = b256[it4++];
    }
    return vch;
  }
  function decode10(string) {
    var buffer = decodeUnsafe(string);
    if (buffer) {
      return buffer;
    }
    throw new Error(`Non-${name} character`);
  }
  return {
    encode: encode7,
    decodeUnsafe,
    decode: decode10
  };
}
var src = base;
var _brrp__multiformats_scope_baseX = src;
var base_x_default = _brrp__multiformats_scope_baseX;

// node_modules/.pnpm/multiformats@13.4.2/node_modules/multiformats/dist/src/bases/base.js
var Encoder = class {
  name;
  prefix;
  baseEncode;
  constructor(name, prefix, baseEncode) {
    this.name = name;
    this.prefix = prefix;
    this.baseEncode = baseEncode;
  }
  encode(bytes2) {
    if (bytes2 instanceof Uint8Array) {
      return `${this.prefix}${this.baseEncode(bytes2)}`;
    } else {
      throw Error("Unknown type, must be binary type");
    }
  }
};
var Decoder = class {
  name;
  prefix;
  baseDecode;
  prefixCodePoint;
  constructor(name, prefix, baseDecode) {
    this.name = name;
    this.prefix = prefix;
    const prefixCodePoint = prefix.codePointAt(0);
    if (prefixCodePoint === void 0) {
      throw new Error("Invalid prefix character");
    }
    this.prefixCodePoint = prefixCodePoint;
    this.baseDecode = baseDecode;
  }
  decode(text) {
    if (typeof text === "string") {
      if (text.codePointAt(0) !== this.prefixCodePoint) {
        throw Error(`Unable to decode multibase string ${JSON.stringify(text)}, ${this.name} decoder only supports inputs prefixed with ${this.prefix}`);
      }
      return this.baseDecode(text.slice(this.prefix.length));
    } else {
      throw Error("Can only multibase decode strings");
    }
  }
  or(decoder) {
    return or(this, decoder);
  }
};
var ComposedDecoder = class {
  decoders;
  constructor(decoders) {
    this.decoders = decoders;
  }
  or(decoder) {
    return or(this, decoder);
  }
  decode(input) {
    const prefix = input[0];
    const decoder = this.decoders[prefix];
    if (decoder != null) {
      return decoder.decode(input);
    } else {
      throw RangeError(`Unable to decode multibase string ${JSON.stringify(input)}, only inputs prefixed with ${Object.keys(this.decoders)} are supported`);
    }
  }
};
function or(left, right) {
  return new ComposedDecoder({
    ...left.decoders ?? { [left.prefix]: left },
    ...right.decoders ?? { [right.prefix]: right }
  });
}
var Codec = class {
  name;
  prefix;
  baseEncode;
  baseDecode;
  encoder;
  decoder;
  constructor(name, prefix, baseEncode, baseDecode) {
    this.name = name;
    this.prefix = prefix;
    this.baseEncode = baseEncode;
    this.baseDecode = baseDecode;
    this.encoder = new Encoder(name, prefix, baseEncode);
    this.decoder = new Decoder(name, prefix, baseDecode);
  }
  encode(input) {
    return this.encoder.encode(input);
  }
  decode(input) {
    return this.decoder.decode(input);
  }
};
function from({ name, prefix, encode: encode7, decode: decode10 }) {
  return new Codec(name, prefix, encode7, decode10);
}
function baseX({ name, prefix, alphabet: alphabet2 }) {
  const { encode: encode7, decode: decode10 } = base_x_default(alphabet2, name);
  return from({
    prefix,
    name,
    encode: encode7,
    decode: (text) => coerce(decode10(text))
  });
}
function decode(string, alphabetIdx, bitsPerChar, name) {
  let end = string.length;
  while (string[end - 1] === "=") {
    --end;
  }
  const out = new Uint8Array(end * bitsPerChar / 8 | 0);
  let bits = 0;
  let buffer = 0;
  let written = 0;
  for (let i = 0; i < end; ++i) {
    const value = alphabetIdx[string[i]];
    if (value === void 0) {
      throw new SyntaxError(`Non-${name} character`);
    }
    buffer = buffer << bitsPerChar | value;
    bits += bitsPerChar;
    if (bits >= 8) {
      bits -= 8;
      out[written++] = 255 & buffer >> bits;
    }
  }
  if (bits >= bitsPerChar || (255 & buffer << 8 - bits) !== 0) {
    throw new SyntaxError("Unexpected end of data");
  }
  return out;
}
function encode(data, alphabet2, bitsPerChar) {
  const pad = alphabet2[alphabet2.length - 1] === "=";
  const mask = (1 << bitsPerChar) - 1;
  let out = "";
  let bits = 0;
  let buffer = 0;
  for (let i = 0; i < data.length; ++i) {
    buffer = buffer << 8 | data[i];
    bits += 8;
    while (bits > bitsPerChar) {
      bits -= bitsPerChar;
      out += alphabet2[mask & buffer >> bits];
    }
  }
  if (bits !== 0) {
    out += alphabet2[mask & buffer << bitsPerChar - bits];
  }
  if (pad) {
    while ((out.length * bitsPerChar & 7) !== 0) {
      out += "=";
    }
  }
  return out;
}
function createAlphabetIdx(alphabet2) {
  const alphabetIdx = {};
  for (let i = 0; i < alphabet2.length; ++i) {
    alphabetIdx[alphabet2[i]] = i;
  }
  return alphabetIdx;
}
function rfc4648({ name, prefix, bitsPerChar, alphabet: alphabet2 }) {
  const alphabetIdx = createAlphabetIdx(alphabet2);
  return from({
    prefix,
    name,
    encode(input) {
      return encode(input, alphabet2, bitsPerChar);
    },
    decode(input) {
      return decode(input, alphabetIdx, bitsPerChar, name);
    }
  });
}

// node_modules/.pnpm/multiformats@13.4.2/node_modules/multiformats/dist/src/bases/base32.js
var base32 = rfc4648({
  prefix: "b",
  name: "base32",
  alphabet: "abcdefghijklmnopqrstuvwxyz234567",
  bitsPerChar: 5
});
var base32upper = rfc4648({
  prefix: "B",
  name: "base32upper",
  alphabet: "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567",
  bitsPerChar: 5
});
var base32pad = rfc4648({
  prefix: "c",
  name: "base32pad",
  alphabet: "abcdefghijklmnopqrstuvwxyz234567=",
  bitsPerChar: 5
});
var base32padupper = rfc4648({
  prefix: "C",
  name: "base32padupper",
  alphabet: "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567=",
  bitsPerChar: 5
});
var base32hex = rfc4648({
  prefix: "v",
  name: "base32hex",
  alphabet: "0123456789abcdefghijklmnopqrstuv",
  bitsPerChar: 5
});
var base32hexupper = rfc4648({
  prefix: "V",
  name: "base32hexupper",
  alphabet: "0123456789ABCDEFGHIJKLMNOPQRSTUV",
  bitsPerChar: 5
});
var base32hexpad = rfc4648({
  prefix: "t",
  name: "base32hexpad",
  alphabet: "0123456789abcdefghijklmnopqrstuv=",
  bitsPerChar: 5
});
var base32hexpadupper = rfc4648({
  prefix: "T",
  name: "base32hexpadupper",
  alphabet: "0123456789ABCDEFGHIJKLMNOPQRSTUV=",
  bitsPerChar: 5
});
var base32z = rfc4648({
  prefix: "h",
  name: "base32z",
  alphabet: "ybndrfg8ejkmcpqxot1uwisza345h769",
  bitsPerChar: 5
});

// node_modules/.pnpm/multiformats@13.4.2/node_modules/multiformats/dist/src/bases/base36.js
var base36 = baseX({
  prefix: "k",
  name: "base36",
  alphabet: "0123456789abcdefghijklmnopqrstuvwxyz"
});
var base36upper = baseX({
  prefix: "K",
  name: "base36upper",
  alphabet: "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"
});

// node_modules/.pnpm/multiformats@13.4.2/node_modules/multiformats/dist/src/bases/base58.js
var base58btc = baseX({
  name: "base58btc",
  prefix: "z",
  alphabet: "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
});
var base58flickr = baseX({
  name: "base58flickr",
  prefix: "Z",
  alphabet: "123456789abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ"
});

// node_modules/.pnpm/multiformats@13.4.2/node_modules/multiformats/dist/src/vendor/varint.js
var encode_1 = encode2;
var MSB = 128;
var REST = 127;
var MSBALL = ~REST;
var INT = Math.pow(2, 31);
function encode2(num, out, offset) {
  out = out || [];
  offset = offset || 0;
  var oldOffset = offset;
  while (num >= INT) {
    out[offset++] = num & 255 | MSB;
    num /= 128;
  }
  while (num & MSBALL) {
    out[offset++] = num & 255 | MSB;
    num >>>= 7;
  }
  out[offset] = num | 0;
  encode2.bytes = offset - oldOffset + 1;
  return out;
}
var decode2 = read;
var MSB$1 = 128;
var REST$1 = 127;
function read(buf, offset) {
  var res = 0, offset = offset || 0, shift = 0, counter = offset, b, l = buf.length;
  do {
    if (counter >= l) {
      read.bytes = 0;
      throw new RangeError("Could not decode varint");
    }
    b = buf[counter++];
    res += shift < 28 ? (b & REST$1) << shift : (b & REST$1) * Math.pow(2, shift);
    shift += 7;
  } while (b >= MSB$1);
  read.bytes = counter - offset;
  return res;
}
var N1 = Math.pow(2, 7);
var N2 = Math.pow(2, 14);
var N3 = Math.pow(2, 21);
var N4 = Math.pow(2, 28);
var N5 = Math.pow(2, 35);
var N6 = Math.pow(2, 42);
var N7 = Math.pow(2, 49);
var N8 = Math.pow(2, 56);
var N9 = Math.pow(2, 63);
var length = function(value) {
  return value < N1 ? 1 : value < N2 ? 2 : value < N3 ? 3 : value < N4 ? 4 : value < N5 ? 5 : value < N6 ? 6 : value < N7 ? 7 : value < N8 ? 8 : value < N9 ? 9 : 10;
};
var varint = {
  encode: encode_1,
  decode: decode2,
  encodingLength: length
};
var _brrp_varint = varint;
var varint_default = _brrp_varint;

// node_modules/.pnpm/multiformats@13.4.2/node_modules/multiformats/dist/src/varint.js
function decode3(data, offset = 0) {
  const code = varint_default.decode(data, offset);
  return [code, varint_default.decode.bytes];
}
function encodeTo(int, target, offset = 0) {
  varint_default.encode(int, target, offset);
  return target;
}
function encodingLength(int) {
  return varint_default.encodingLength(int);
}

// node_modules/.pnpm/multiformats@13.4.2/node_modules/multiformats/dist/src/hashes/digest.js
function create(code, digest) {
  const size = digest.byteLength;
  const sizeOffset = encodingLength(code);
  const digestOffset = sizeOffset + encodingLength(size);
  const bytes2 = new Uint8Array(digestOffset + size);
  encodeTo(code, bytes2, 0);
  encodeTo(size, bytes2, sizeOffset);
  bytes2.set(digest, digestOffset);
  return new Digest(code, size, digest, bytes2);
}
function decode4(multihash) {
  const bytes2 = coerce(multihash);
  const [code, sizeOffset] = decode3(bytes2);
  const [size, digestOffset] = decode3(bytes2.subarray(sizeOffset));
  const digest = bytes2.subarray(sizeOffset + digestOffset);
  if (digest.byteLength !== size) {
    throw new Error("Incorrect length");
  }
  return new Digest(code, size, digest, bytes2);
}
function equals2(a, b) {
  if (a === b) {
    return true;
  } else {
    const data = b;
    return a.code === data.code && a.size === data.size && data.bytes instanceof Uint8Array && equals(a.bytes, data.bytes);
  }
}
var Digest = class {
  code;
  size;
  digest;
  bytes;
  /**
   * Creates a multihash digest.
   */
  constructor(code, size, digest, bytes2) {
    this.code = code;
    this.size = size;
    this.digest = digest;
    this.bytes = bytes2;
  }
};

// node_modules/.pnpm/multiformats@13.4.2/node_modules/multiformats/dist/src/cid.js
function format(link, base2) {
  const { bytes: bytes2, version } = link;
  switch (version) {
    case 0:
      return toStringV0(bytes2, baseCache(link), base2 ?? base58btc.encoder);
    default:
      return toStringV1(bytes2, baseCache(link), base2 ?? base32.encoder);
  }
}
var cache = /* @__PURE__ */ new WeakMap();
function baseCache(cid) {
  const baseCache2 = cache.get(cid);
  if (baseCache2 == null) {
    const baseCache3 = /* @__PURE__ */ new Map();
    cache.set(cid, baseCache3);
    return baseCache3;
  }
  return baseCache2;
}
var CID = class _CID {
  code;
  version;
  multihash;
  bytes;
  "/";
  /**
   * @param version - Version of the CID
   * @param code - Code of the codec content is encoded in, see https://github.com/multiformats/multicodec/blob/master/table.csv
   * @param multihash - (Multi)hash of the of the content.
   */
  constructor(version, code, multihash, bytes2) {
    this.code = code;
    this.version = version;
    this.multihash = multihash;
    this.bytes = bytes2;
    this["/"] = bytes2;
  }
  /**
   * Signalling `cid.asCID === cid` has been replaced with `cid['/'] === cid.bytes`
   * please either use `CID.asCID(cid)` or switch to new signalling mechanism
   *
   * @deprecated
   */
  get asCID() {
    return this;
  }
  // ArrayBufferView
  get byteOffset() {
    return this.bytes.byteOffset;
  }
  // ArrayBufferView
  get byteLength() {
    return this.bytes.byteLength;
  }
  toV0() {
    switch (this.version) {
      case 0: {
        return this;
      }
      case 1: {
        const { code, multihash } = this;
        if (code !== DAG_PB_CODE) {
          throw new Error("Cannot convert a non dag-pb CID to CIDv0");
        }
        if (multihash.code !== SHA_256_CODE) {
          throw new Error("Cannot convert non sha2-256 multihash CID to CIDv0");
        }
        return _CID.createV0(multihash);
      }
      default: {
        throw Error(`Can not convert CID version ${this.version} to version 0. This is a bug please report`);
      }
    }
  }
  toV1() {
    switch (this.version) {
      case 0: {
        const { code, digest } = this.multihash;
        const multihash = create(code, digest);
        return _CID.createV1(this.code, multihash);
      }
      case 1: {
        return this;
      }
      default: {
        throw Error(`Can not convert CID version ${this.version} to version 1. This is a bug please report`);
      }
    }
  }
  equals(other) {
    return _CID.equals(this, other);
  }
  static equals(self, other) {
    const unknown = other;
    return unknown != null && self.code === unknown.code && self.version === unknown.version && equals2(self.multihash, unknown.multihash);
  }
  toString(base2) {
    return format(this, base2);
  }
  toJSON() {
    return { "/": format(this) };
  }
  link() {
    return this;
  }
  [Symbol.toStringTag] = "CID";
  // Legacy
  [/* @__PURE__ */ Symbol.for("nodejs.util.inspect.custom")]() {
    return `CID(${this.toString()})`;
  }
  /**
   * Takes any input `value` and returns a `CID` instance if it was
   * a `CID` otherwise returns `null`. If `value` is instanceof `CID`
   * it will return value back. If `value` is not instance of this CID
   * class, but is compatible CID it will return new instance of this
   * `CID` class. Otherwise returns null.
   *
   * This allows two different incompatible versions of CID library to
   * co-exist and interop as long as binary interface is compatible.
   */
  static asCID(input) {
    if (input == null) {
      return null;
    }
    const value = input;
    if (value instanceof _CID) {
      return value;
    } else if (value["/"] != null && value["/"] === value.bytes || value.asCID === value) {
      const { version, code, multihash, bytes: bytes2 } = value;
      return new _CID(version, code, multihash, bytes2 ?? encodeCID(version, code, multihash.bytes));
    } else if (value[cidSymbol] === true) {
      const { version, multihash, code } = value;
      const digest = decode4(multihash);
      return _CID.create(version, code, digest);
    } else {
      return null;
    }
  }
  /**
   * @param version - Version of the CID
   * @param code - Code of the codec content is encoded in, see https://github.com/multiformats/multicodec/blob/master/table.csv
   * @param digest - (Multi)hash of the of the content.
   */
  static create(version, code, digest) {
    if (typeof code !== "number") {
      throw new Error("String codecs are no longer supported");
    }
    if (!(digest.bytes instanceof Uint8Array)) {
      throw new Error("Invalid digest");
    }
    switch (version) {
      case 0: {
        if (code !== DAG_PB_CODE) {
          throw new Error(`Version 0 CID must use dag-pb (code: ${DAG_PB_CODE}) block encoding`);
        } else {
          return new _CID(version, code, digest, digest.bytes);
        }
      }
      case 1: {
        const bytes2 = encodeCID(version, code, digest.bytes);
        return new _CID(version, code, digest, bytes2);
      }
      default: {
        throw new Error("Invalid version");
      }
    }
  }
  /**
   * Simplified version of `create` for CIDv0.
   */
  static createV0(digest) {
    return _CID.create(0, DAG_PB_CODE, digest);
  }
  /**
   * Simplified version of `create` for CIDv1.
   *
   * @param code - Content encoding format code.
   * @param digest - Multihash of the content.
   */
  static createV1(code, digest) {
    return _CID.create(1, code, digest);
  }
  /**
   * Decoded a CID from its binary representation. The byte array must contain
   * only the CID with no additional bytes.
   *
   * An error will be thrown if the bytes provided do not contain a valid
   * binary representation of a CID.
   */
  static decode(bytes2) {
    const [cid, remainder] = _CID.decodeFirst(bytes2);
    if (remainder.length !== 0) {
      throw new Error("Incorrect length");
    }
    return cid;
  }
  /**
   * Decoded a CID from its binary representation at the beginning of a byte
   * array.
   *
   * Returns an array with the first element containing the CID and the second
   * element containing the remainder of the original byte array. The remainder
   * will be a zero-length byte array if the provided bytes only contained a
   * binary CID representation.
   */
  static decodeFirst(bytes2) {
    const specs = _CID.inspectBytes(bytes2);
    const prefixSize = specs.size - specs.multihashSize;
    const multihashBytes = coerce(bytes2.subarray(prefixSize, prefixSize + specs.multihashSize));
    if (multihashBytes.byteLength !== specs.multihashSize) {
      throw new Error("Incorrect length");
    }
    const digestBytes2 = multihashBytes.subarray(specs.multihashSize - specs.digestSize);
    const digest = new Digest(specs.multihashCode, specs.digestSize, digestBytes2, multihashBytes);
    const cid = specs.version === 0 ? _CID.createV0(digest) : _CID.createV1(specs.codec, digest);
    return [cid, bytes2.subarray(specs.size)];
  }
  /**
   * Inspect the initial bytes of a CID to determine its properties.
   *
   * Involves decoding up to 4 varints. Typically this will require only 4 to 6
   * bytes but for larger multicodec code values and larger multihash digest
   * lengths these varints can be quite large. It is recommended that at least
   * 10 bytes be made available in the `initialBytes` argument for a complete
   * inspection.
   */
  static inspectBytes(initialBytes) {
    let offset = 0;
    const next = () => {
      const [i, length2] = decode3(initialBytes.subarray(offset));
      offset += length2;
      return i;
    };
    let version = next();
    let codec = DAG_PB_CODE;
    if (version === 18) {
      version = 0;
      offset = 0;
    } else {
      codec = next();
    }
    if (version !== 0 && version !== 1) {
      throw new RangeError(`Invalid CID version ${version}`);
    }
    const prefixSize = offset;
    const multihashCode = next();
    const digestSize = next();
    const size = offset + digestSize;
    const multihashSize = size - prefixSize;
    return { version, codec, multihashCode, digestSize, multihashSize, size };
  }
  /**
   * Takes cid in a string representation and creates an instance. If `base`
   * decoder is not provided will use a default from the configuration. It will
   * throw an error if encoding of the CID is not compatible with supplied (or
   * a default decoder).
   */
  static parse(source, base2) {
    const [prefix, bytes2] = parseCIDtoBytes(source, base2);
    const cid = _CID.decode(bytes2);
    if (cid.version === 0 && source[0] !== "Q") {
      throw Error("Version 0 CID string must not include multibase prefix");
    }
    baseCache(cid).set(prefix, source);
    return cid;
  }
};
function parseCIDtoBytes(source, base2) {
  switch (source[0]) {
    // CIDv0 is parsed differently
    case "Q": {
      const decoder = base2 ?? base58btc;
      return [
        base58btc.prefix,
        decoder.decode(`${base58btc.prefix}${source}`)
      ];
    }
    case base58btc.prefix: {
      const decoder = base2 ?? base58btc;
      return [base58btc.prefix, decoder.decode(source)];
    }
    case base32.prefix: {
      const decoder = base2 ?? base32;
      return [base32.prefix, decoder.decode(source)];
    }
    case base36.prefix: {
      const decoder = base2 ?? base36;
      return [base36.prefix, decoder.decode(source)];
    }
    default: {
      if (base2 == null) {
        throw Error("To parse non base32, base36 or base58btc encoded CID multibase decoder must be provided");
      }
      return [source[0], base2.decode(source)];
    }
  }
}
function toStringV0(bytes2, cache2, base2) {
  const { prefix } = base2;
  if (prefix !== base58btc.prefix) {
    throw Error(`Cannot string encode V0 in ${base2.name} encoding`);
  }
  const cid = cache2.get(prefix);
  if (cid == null) {
    const cid2 = base2.encode(bytes2).slice(1);
    cache2.set(prefix, cid2);
    return cid2;
  } else {
    return cid;
  }
}
function toStringV1(bytes2, cache2, base2) {
  const { prefix } = base2;
  const cid = cache2.get(prefix);
  if (cid == null) {
    const cid2 = base2.encode(bytes2);
    cache2.set(prefix, cid2);
    return cid2;
  } else {
    return cid;
  }
}
var DAG_PB_CODE = 112;
var SHA_256_CODE = 18;
function encodeCID(version, code, multihash) {
  const codeOffset = encodingLength(version);
  const hashOffset = codeOffset + encodingLength(code);
  const bytes2 = new Uint8Array(hashOffset + multihash.byteLength);
  encodeTo(version, bytes2, 0);
  encodeTo(code, bytes2, codeOffset);
  bytes2.set(multihash, hashOffset);
  return bytes2;
}
var cidSymbol = /* @__PURE__ */ Symbol.for("@ipld/js-cid/CID");

// node_modules/.pnpm/multiformats@13.4.2/node_modules/multiformats/dist/src/link.js
function parse(source, base2) {
  return CID.parse(source, base2);
}

// packages/lexicon/src/runtime.ts
var Cid = Schema.declare(
  (value) => isCid(value, { flavor: "dasl" })
);
var CidText = Schema.String.check(
  Schema.makeFilter(
    (value) => parseCidSafe(value, { flavor: "dasl" }) !== null,
    { expected: "CIDv1, raw or DAG-CBOR, SHA-256" }
  )
);
var rejectExtra = (input, options, key) => Effect.fail(
  new SchemaIssue.InvalidValue(
    {
      message: key === void 0 ? "Unexpected object key" : `Unexpected object key: ${key}`
    },
    input,
    options
  )
);
var wrapper = (schema) => Schema.declareConstructor()([schema], ([inner]) => {
  const parse3 = SchemaParser.decodeUnknownEffect(inner);
  return (input, _, options) => Predicate.isObject(input) && Object.keys(input).length !== 1 ? rejectExtra(input, options) : parse3(input, options);
});
var Link = wrapper(Schema.Struct({ $link: CidText })).pipe(
  Schema.decodeTo(Cid, {
    decode: SchemaGetter.transform(
      (value) => parseCid(value.$link, { flavor: "dasl" })
    ),
    encode: SchemaGetter.transform((value) => ({ $link: value.toString() }))
  })
);
var Bytes = wrapper(Schema.Struct({ $bytes: Schema.String })).pipe(Schema.decodeTo(Schema.Struct({ $bytes: Schema.Uint8ArrayFromBase64 }))).pipe(
  Schema.decodeTo(Schema.Uint8Array, {
    decode: SchemaGetter.transform((value) => value.$bytes),
    encode: SchemaGetter.transform((value) => ({ $bytes: value }))
  })
);
var Data = Schema.suspend(
  () => Schema.Union([
    Schema.Null,
    Schema.Boolean,
    Schema.Int,
    Schema.String,
    Bytes,
    Link,
    Schema.Array(Data),
    Schema.Record(Schema.String, Data).check(
      Schema.makeFilter(
        (value) => !("$bytes" in value) && !("$link" in value),
        { expected: "data map, not a malformed byte or link wrapper" }
      )
    )
  ])
);
var DataMap = Schema.Record(Schema.String, Data).check(
  Schema.makeFilter((value) => !("$bytes" in value) && !("$link" in value), {
    expected: "data-model map"
  })
);
var nested = /* @__PURE__ */ Symbol("nested Lexicon map");
var Extensions = Schema.Record(Schema.String, Data);
var lexObject = (schema, strict = false) => {
  const keys = new Set(Object.keys(schema.fields));
  const codec = Schema.declareConstructor()([schema, Extensions], ([fields, rest]) => {
    const parse3 = SchemaParser.decodeUnknownEffect(fields);
    const parseRest = SchemaParser.decodeUnknownEffect(rest);
    return (input, self, options) => {
      if (!Predicate.isObject(input)) {
        return Effect.fail(new SchemaIssue.InvalidType(self, input, options));
      }
      const extras = Object.keys(input).filter((key) => !keys.has(key));
      const fieldOptions = nested in options ? options : { ...options, [nested]: true };
      if (extras.length === 0) {
        return parse3(input, fieldOptions);
      }
      if (strict || nested in options && (extras.includes("$bytes") || extras.includes("$link"))) {
        return rejectExtra(
          input,
          options,
          strict ? extras[0] : extras.find((key) => key === "$bytes" || key === "$link")
        );
      }
      const declared = options.onExcessProperty === "error" ? Object.fromEntries(
        Object.keys(input).filter((key) => keys.has(key)).map((key) => [key, input[key]])
      ) : input;
      return Effect.flatMapEager(
        parse3(declared, fieldOptions),
        (value) => Effect.mapEager(
          parseRest(
            Object.fromEntries(extras.map((key) => [key, input[key]])),
            options
          ),
          (extensions) => ({ ...value, ...extensions })
        )
      );
    };
  });
  return Schema.make(codec.ast, { schema });
};
var TaggedMap = lexObject(Schema.Struct({ $type: Schema.String }));
var validCid = (value) => {
  if (value.length > 128) {
    return false;
  }
  try {
    parse(value);
    return true;
  } catch {
    return false;
  }
};
var formats = {
  "at-identifier": Syntax.isAtIdentifierString,
  "at-uri": Syntax.isAtUriString,
  cid: validCid,
  datetime: Syntax.isDatetimeStringLenient,
  did: Syntax.isValidDid,
  handle: Syntax.isValidHandle,
  language: Syntax.isValidLanguage,
  nsid: Syntax.isValidNsid,
  "record-key": Syntax.isValidRecordKey,
  tid: Syntax.isValidTid,
  uri: Syntax.isValidUri
};
var parseFormat = Schema.decodeUnknownSync(
  Schema.Literals(Object.keys(formats))
);
var lexString = (definition) => {
  const {
    format: format2,
    minLength = 0,
    maxLength = Infinity,
    minGraphemes = 0,
    maxGraphemes = Infinity
  } = definition;
  if (format2 !== void 0) {
    parseFormat(format2);
  }
  const validate = format2 === void 0 ? void 0 : formats[format2];
  if (validate === void 0 && definition.const === void 0 && definition.enum === void 0 && minLength === 0 && maxLength === Infinity && minGraphemes === 0 && maxGraphemes === Infinity) {
    return Schema.String;
  }
  return Schema.String.check(
    Schema.makeFilter(
      (value) => {
        if (definition.const !== void 0 && definition.const !== value) {
          return false;
        }
        if (definition.enum !== void 0 && !definition.enum.includes(value)) {
          return false;
        }
        if (value.length < minLength || value.length * 3 > maxLength) {
          const size = utf8Len(value);
          if (size < minLength || size > maxLength) {
            return false;
          }
        }
        if (minGraphemes > 0 || value.length > maxGraphemes) {
          const count = graphemeLen(value);
          if (count < minGraphemes || count > maxGraphemes) {
            return false;
          }
        }
        return validate === void 0 || validate(value);
      },
      { expected: "Lexicon string constraints" }
    )
  );
};
var Blob = lexObject(
  Schema.Struct({
    $type: Schema.Literal("blob"),
    mimeType: Schema.String,
    ref: Link,
    size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
  })
);
var XrpcErrorBody = lexObject(
  Schema.Struct({
    error: Schema.String,
    message: Schema.optionalKey(Schema.String)
  })
);

// packages/lexicon/src/edge.pass.ts
var Main = lexObject(
  Schema2.Struct({
    $type: Schema2.Literal("sh.ratking.pass"),
    desk: lexString({ maxLength: 256, minLength: 1, type: "string" }),
    deskDid: lexString({ format: "did", type: "string" }).pipe(
      Schema2.brand("Lexicon:did")
    ),
    exp: Schema2.Int.check(
      Schema2.isGreaterThanOrEqualTo(0),
      Schema2.isLessThanOrEqualTo(9007199254740991)
    ),
    iat: Schema2.Int.check(
      Schema2.isGreaterThanOrEqualTo(0),
      Schema2.isLessThanOrEqualTo(9007199254740991)
    ),
    nonce: lexString({ maxLength: 256, minLength: 1, type: "string" }),
    run: lexString({ maxLength: 256, minLength: 1, type: "string" }),
    scope: Schema2.Array(
      lexString({ maxLength: 512, minLength: 1, type: "string" })
    ).check(Schema2.isMinLength(1), Schema2.isMaxLength(64)),
    v: Schema2.Literal(1).check(
      Schema2.isGreaterThanOrEqualTo(-9007199254740991),
      Schema2.isLessThanOrEqualTo(9007199254740991)
    ),
    worker: lexString({ format: "did", type: "string" }).pipe(
      Schema2.brand("Lexicon:did")
    )
  })
);

// packages/lexicon/src/defs.ts
var Aad = lexObject(
  Schema3.Struct({
    expiresAt: Schema3.optionalKey(
      lexString({
        description: "Absent means no expiry; never infer expiry from the TID.",
        format: "datetime",
        type: "string"
      }).pipe(Schema3.brand("Lexicon:datetime"))
    ),
    messageId: lexString({
      description: "Sender DID plus TID is the immutable idempotency key.",
      format: "tid",
      type: "string"
    }).pipe(Schema3.brand("Lexicon:tid")),
    recipientDid: lexString({ format: "did", type: "string" }).pipe(
      Schema3.brand("Lexicon:did")
    ),
    recipientKeyId: lexString({
      description: "DID URL of recipient's keyAgreement key; checked against recipientDid.",
      format: "uri",
      type: "string"
    }).pipe(Schema3.brand("Lexicon:uri")),
    senderDid: lexString({ format: "did", type: "string" }).pipe(
      Schema3.brand("Lexicon:did")
    )
  })
);
var AppSignature = lexObject(
  Schema3.Struct({
    algorithm: lexString({
      knownValues: ["ES256", "ES256K"],
      type: "string"
    }),
    keyId: lexString({
      description: "DID URL of sender's authorized signing key at send time.",
      format: "uri",
      type: "string"
    }).pipe(Schema3.brand("Lexicon:uri")),
    publicKeyMultibase: Schema3.optionalKey(
      lexString({
        description: "Optional historical key hint, never authority without verified key history.",
        type: "string"
      })
    ),
    signature: Bytes.check(
      Schema3.makeFilter(
        (value) => value.length >= 0 && value.length <= 9007199254740991,
        { expected: "byte length constraints" }
      )
    )
  })
);
var BirthContext = lexObject(
  Schema3.Struct({
    createdAt: Schema3.optionalKey(
      lexString({ format: "datetime", type: "string" }).pipe(
        Schema3.brand("Lexicon:datetime")
      )
    ),
    operator: lexString({
      description: "Public operator namespace label, not a private person name.",
      type: "string"
    }),
    project: lexString({
      description: "Public project namespace at birth, not the current assignment.",
      type: "string"
    })
  })
);
var DelegationReceipt = lexObject(
  Schema3.Struct({
    to: Schema3.String,
    until: Schema3.optionalKey(
      lexString({ format: "datetime", type: "string" }).pipe(
        Schema3.brand("Lexicon:datetime")
      )
    )
  })
);
var DeliveryState = lexString({
  description: "Open values: accepted = durable admission; queued = awaiting runtime; delivered = injected into leased runtime, not processed; acked = recipient acknowledgment; expired = sender-set expiry reached; failed = terminal failure with a receipt. Unknown values are not success.",
  knownValues: [
    "accepted",
    "queued",
    "delivered",
    "acked",
    "expired",
    "failed"
  ],
  type: "string"
});
var PublicJwk = lexObject(
  Schema3.Struct({
    crv: lexString({ const: "P-256", type: "string" }).pipe(
      Schema3.decodeTo(Schema3.Literal("P-256"))
    ),
    kty: lexString({ const: "EC", type: "string" }).pipe(
      Schema3.decodeTo(Schema3.Literal("EC"))
    ),
    x: Schema3.String,
    y: Schema3.String
  })
);
var DidVerificationMethod = lexObject(
  Schema3.Struct({
    controller: Schema3.String,
    id: Schema3.String,
    publicKeyJwk: PublicJwk
  })
);
var DidDocument = lexObject(
  Schema3.Struct({
    authentication: Schema3.Array(Schema3.String).check(
      Schema3.isMinLength(0),
      Schema3.isMaxLength(9007199254740991)
    ),
    id: lexString({ format: "did", type: "string" }).pipe(
      Schema3.brand("Lexicon:did")
    ),
    keyAgreement: Schema3.Array(Schema3.String).check(
      Schema3.isMinLength(0),
      Schema3.isMaxLength(9007199254740991)
    ),
    verificationMethod: Schema3.Array(DidVerificationMethod).check(
      Schema3.isMinLength(0),
      Schema3.isMaxLength(9007199254740991)
    )
  })
);
var HpkeSuite = lexObject(
  Schema3.Struct({
    aeadId: Schema3.Int.check(
      Schema3.isGreaterThanOrEqualTo(0),
      Schema3.isLessThanOrEqualTo(65535)
    ),
    kdfId: Schema3.Int.check(
      Schema3.isGreaterThanOrEqualTo(0),
      Schema3.isLessThanOrEqualTo(65535)
    ),
    kemId: Schema3.Int.check(
      Schema3.isGreaterThanOrEqualTo(0),
      Schema3.isLessThanOrEqualTo(65535)
    )
  })
);
var EncryptedEnvelope = lexObject(
  Schema3.Struct({
    aad: Aad,
    ciphertext: Bytes.check(
      Schema3.makeFilter(
        (value) => value.length >= 1 && value.length <= 9007199254740991,
        { expected: "byte length constraints" }
      )
    ),
    enc: Bytes.check(
      Schema3.makeFilter(
        (value) => value.length >= 1 && value.length <= 9007199254740991,
        { expected: "byte length constraints" }
      )
    ),
    suite: HpkeSuite,
    version: Schema3.Int.check(
      Schema3.isGreaterThanOrEqualTo(1),
      Schema3.isLessThanOrEqualTo(9007199254740991)
    )
  })
);
var MessageRef = lexObject(
  Schema3.Struct({
    cid: Schema3.optionalKey(
      lexString({
        description: "Optional CID of that exact persisted record, not a hash of JSON.",
        format: "cid",
        type: "string"
      }).pipe(Schema3.brand("Lexicon:cid"))
    ),
    messageId: lexString({ format: "tid", type: "string" }).pipe(
      Schema3.brand("Lexicon:tid")
    ),
    senderDid: lexString({ format: "did", type: "string" }).pipe(
      Schema3.brand("Lexicon:did")
    ),
    uri: Schema3.optionalKey(
      lexString({
        description: "Optional actual persisted record URI; never fabricate a phase-0 record locator.",
        format: "at-uri",
        type: "string"
      }).pipe(Schema3.brand("Lexicon:at-uri"))
    )
  })
);
var SignedPass = lexObject(
  Schema3.Struct({
    record: Main,
    signature: Schema3.String.check(Schema3.isPattern(/^[A-Za-z0-9_-]{86}$/u))
  })
);
var PassRun = lexString({
  description: "Launcher-minted run handle '<label>:<id>'. The label is a lowercase agent label; the id is the worker's session UUID or 32 lowercase hex characters.",
  maxLength: 69,
  type: "string"
}).check(
  Schema3.isPattern(
    /^[a-z][a-z0-9_-]{0,31}:(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u
  )
);
var Via = lexObject(
  Schema3.Struct({
    desk: lexString({ maxLength: 256, minLength: 1, type: "string" }),
    deskDid: lexString({ format: "did", type: "string" }).pipe(
      Schema3.brand("Lexicon:did")
    ),
    pass: SignedPass,
    run: PassRun,
    worker: lexString({ format: "did", type: "string" }).pipe(
      Schema3.brand("Lexicon:did")
    )
  })
);
var Receipt = lexObject(
  Schema3.Struct({
    delegated: Schema3.optionalKey(DelegationReceipt),
    delegatedFor: Schema3.optionalKey(Schema3.String),
    delegatedTo: Schema3.optionalKey(Schema3.String),
    detail: Schema3.optionalKey(
      lexString({
        description: "Optional public-safe failure or expiry explanation.",
        type: "string"
      })
    ),
    message: MessageRef,
    originalId: Schema3.optionalKey(
      lexString({ format: "tid", type: "string" }).pipe(
        Schema3.brand("Lexicon:tid")
      )
    ),
    recipientDid: lexString({ format: "did", type: "string" }).pipe(
      Schema3.brand("Lexicon:did")
    ),
    recordedAt: Schema3.optionalKey(
      lexString({ format: "datetime", type: "string" }).pipe(
        Schema3.brand("Lexicon:datetime")
      )
    ),
    resolvedFrom: Schema3.optionalKey(
      lexString({
        description: "The name the sender addressed when the issuer resolved it to this recipient through a role or a successor.",
        maxLength: 128,
        type: "string"
      })
    ),
    seq: Schema3.Int.check(
      Schema3.isGreaterThanOrEqualTo(1),
      Schema3.isLessThanOrEqualTo(9007199254740991)
    ),
    state: DeliveryState,
    via: Schema3.optionalKey(Via),
    wakeReason: Schema3.optionalKey(Schema3.String),
    woke: Schema3.optionalKey(Schema3.Boolean)
  })
);
var MessageEvent = lexObject(
  Schema3.Struct({
    admittedAt: Schema3.optionalKey(
      lexString({
        description: "On pass redelivery, the mailbox's original admission time for checking the pass, not the time of delivery.",
        format: "datetime",
        type: "string"
      }).pipe(Schema3.brand("Lexicon:datetime"))
    ),
    envelope: EncryptedEnvelope,
    previousSeq: Schema3.optionalKey(
      Schema3.Int.check(
        Schema3.isGreaterThanOrEqualTo(0),
        Schema3.isLessThanOrEqualTo(9007199254740991)
      )
    ),
    receipt: Receipt,
    seq: Schema3.Int.check(
      Schema3.isGreaterThanOrEqualTo(1),
      Schema3.isLessThanOrEqualTo(9007199254740991)
    )
  })
);
var PassIntent = lexObject(
  Schema3.Struct({
    wakeReason: lexString({
      enum: ["to", "quiet"],
      type: "string"
    }).pipe(Schema3.decodeTo(Schema3.Literals(["to", "quiet"]))),
    woke: Schema3.Boolean
  }),
  true
);
var PassRequest = lexObject(
  Schema3.Struct({
    aud: lexString({
      description: "The mailbox service DID URL, such as <SERVICE_DID>#mailbox. ASCII only, so no two audiences share signing bytes.",
      maxLength: 512,
      type: "string"
    }).check(
      Schema3.isPattern(/^did:[a-z]+:[A-Za-z0-9._:%-]+#[A-Za-z0-9._~-]+$/u)
    ),
    envelopeDigest: Schema3.String.check(
      Schema3.isPattern(/^[A-Za-z0-9_-]{43}$/u)
    ),
    exp: Schema3.Int.check(
      Schema3.isGreaterThanOrEqualTo(0),
      Schema3.isLessThanOrEqualTo(9007199254740991)
    ),
    iat: Schema3.Int.check(
      Schema3.isGreaterThanOrEqualTo(0),
      Schema3.isLessThanOrEqualTo(9007199254740991)
    ),
    intent: PassIntent,
    jti: Schema3.String.check(Schema3.isPattern(/^[A-Za-z0-9_-]{16,128}$/u)),
    lxm: lexString({ format: "nsid", type: "string" }).pipe(
      Schema3.brand("Lexicon:nsid")
    ),
    passDigest: Schema3.String.check(Schema3.isPattern(/^[A-Za-z0-9_-]{43}$/u))
  }),
  true
);
var ReceiptEvent = lexObject(
  Schema3.Struct({
    previousSeq: Schema3.optionalKey(
      Schema3.Int.check(
        Schema3.isGreaterThanOrEqualTo(0),
        Schema3.isLessThanOrEqualTo(9007199254740991)
      )
    ),
    receipt: Receipt,
    seq: Schema3.Int.check(
      Schema3.isGreaterThanOrEqualTo(1),
      Schema3.isLessThanOrEqualTo(9007199254740991)
    )
  })
);
var SignedMessage = lexObject(
  Schema3.Struct({
    appSignature: AppSignature,
    canonicalSigningBytes: Bytes.check(
      Schema3.makeFilter(
        (value) => value.length >= 0 && value.length <= 9007199254740991,
        { expected: "byte length constraints" }
      )
    )
  })
);
var SigningPayload = lexObject(
  Schema3.Struct({
    aad: Aad,
    body: Bytes.check(
      Schema3.makeFilter(
        (value) => value.length >= 0 && value.length <= 9007199254740991,
        { expected: "byte length constraints" }
      )
    ),
    createdAt: Schema3.optionalKey(
      lexString({ format: "datetime", type: "string" }).pipe(
        Schema3.brand("Lexicon:datetime")
      )
    ),
    replyTo: Schema3.optionalKey(MessageRef),
    suite: HpkeSuite,
    urgent: Schema3.optionalKey(Schema3.Literal(true)),
    version: Schema3.Int.check(
      Schema3.isGreaterThanOrEqualTo(1),
      Schema3.isLessThanOrEqualTo(9007199254740991)
    )
  })
);

// packages/envelope/src/envelope.ts
import * as Effect6 from "effect/Effect";
import * as Predicate3 from "effect/Predicate";
import * as Schema7 from "effect/Schema";

// packages/envelope/src/canonical.ts
import { decode as decode5, encode as encode3 } from "@ipld/dag-cbor";
import * as Effect2 from "effect/Effect";
import * as Schema5 from "effect/Schema";

// packages/envelope/src/bytes.ts
var concatenate = (...parts) => {
  const result2 = new Uint8Array(
    parts.reduce((length2, part) => length2 + part.length, 0)
  );
  let offset = 0;
  for (const part of parts) {
    result2.set(part, offset);
    offset += part.length;
  }
  return result2;
};

// packages/envelope/src/failure.ts
import * as Schema4 from "effect/Schema";
var EnvelopeFailure = class extends Schema4.TaggedError()(
  "EnvelopeFailure",
  { reason: Schema4.String }
) {
};

// packages/envelope/src/canonical.ts
var suite = Object.freeze({ aeadId: 1, kdfId: 1, kemId: 16 });
var plaintextSuite = Object.freeze({
  aeadId: 0,
  kdfId: 0,
  kemId: 0
});
var plaintextEnc = () => Uint8Array.of(0);
var signatureDomain = new TextEncoder().encode(
  "sh.mschf.ratking.signature.v1\0"
);
var aadDomain = new TextEncoder().encode("sh.mschf.ratking.aad.v1\0");
var equalBytes = (left, right) => {
  if (left.length !== right.length) {
    return false;
  }
  let offset = 0;
  if (left.length >= 16) {
    const a = new DataView(left.buffer, left.byteOffset, left.byteLength);
    const b = new DataView(right.buffer, right.byteOffset, right.byteLength);
    for (; offset + 4 <= left.length; offset += 4) {
      if (a.getUint32(offset) !== b.getUint32(offset)) {
        return false;
      }
    }
  }
  for (; offset < left.length; offset += 1) {
    if (left[offset] !== right[offset]) {
      return false;
    }
  }
  return true;
};
var parseData = Schema5.decodeUnknownEffect(Schema5.toType(Data));
var canonical = (value) => encode3(value);
var empty2 = new Uint8Array(0);
var single = new Uint8Array(1);
var canonicalWithByteField = (bytes2, value, key, field) => {
  const short = canonical({ ...value, [key]: empty2 });
  const probe = canonical({ ...value, [key]: single });
  const start = short.findIndex((byte, index) => byte !== probe[index]);
  const header = canonical(field.length);
  header[0] = (header[0] ?? 0) + 64;
  const body = start + header.length;
  const end = body + field.length;
  return start !== -1 && short[start] === 64 && probe[start] === 65 && bytes2.length === short.length - 1 + header.length + field.length && equalBytes(bytes2.subarray(0, start), short.subarray(0, start)) && equalBytes(bytes2.subarray(start, body), header) && equalBytes(bytes2.subarray(body, end), field) && equalBytes(bytes2.subarray(end), short.subarray(start + 1));
};
var isMap = (value) => value !== null && !(value instanceof Uint8Array) && Schema5.is(Schema5.ObjectKeyword)(value) && !Array.isArray(value) && !Schema5.is(Cid)(value);
var isCanonical = (bytes2, value) => {
  if (bytes2.length >= 32768 && isMap(value)) {
    for (const key of ["canonicalSigningBytes", "body"]) {
      const field = value[key];
      if (field instanceof Uint8Array && field.length > bytes2.length / 2) {
        return canonicalWithByteField(bytes2, value, key, field);
      }
    }
  }
  return equalBytes(bytes2, canonical(value));
};
var canonicalDecode = Effect2.fn("Envelope.canonicalDecode")(
  function* canonicalDecode2(bytes2) {
    const value = yield* Effect2.try({
      catch: () => new EnvelopeFailure({ reason: "Invalid CBOR" }),
      try: () => decode5(bytes2)
    });
    const parsed = yield* parseData(value).pipe(
      Effect2.mapError(
        () => new EnvelopeFailure({ reason: "Invalid data model" })
      )
    );
    if (!isCanonical(bytes2, parsed)) {
      return yield* Effect2.fail(
        new EnvelopeFailure({ reason: "Noncanonical CBOR" })
      );
    }
    return parsed;
  }
);
var signingBytes = (payload) => concatenate(signatureDomain, canonical(payload));
var aadBytes = (envelope) => concatenate(
  aadDomain,
  canonical({
    aad: envelope.aad,
    enc: envelope.enc,
    suite: envelope.suite,
    version: envelope.version
  })
);
var plaintext = (envelope) => envelope.version === 1 && equalBytes(canonical(envelope.suite), canonical(plaintextSuite));
var supported = (envelope) => plaintext(envelope) || envelope.version === 1 && equalBytes(canonical(envelope.suite), canonical(suite));

// packages/envelope/src/es256.ts
import * as Effect4 from "effect/Effect";
import * as Predicate2 from "effect/Predicate";

// packages/envelope/src/webcrypto.ts
import * as Effect3 from "effect/Effect";
var cryptoOperation = (operation) => Effect3.tryPromise({
  catch: () => new EnvelopeFailure({ reason: "Cryptographic operation rejected" }),
  try: operation
});

// packages/envelope/src/es256.ts
var p256Order = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
var scalar = (bytes2) => BigInt(
  `0x${Array.from(bytes2, (byte) => byte.toString(16).padStart(2, "0")).join("")}`
);
var scalarBytes = (value) => Uint8Array.from(
  value.toString(16).padStart(64, "0").match(/../gu) ?? [],
  (pair) => Number.parseInt(pair, 16)
);
var normalizeSignature = (signature3) => {
  if (signature3.length !== 64) {
    throw new EnvelopeFailure({ reason: "ES256 requires 64 bytes" });
  }
  const s = scalar(signature3.subarray(32));
  return concatenate(
    signature3.subarray(0, 32),
    scalarBytes(s > p256Order / 2n ? p256Order - s : s)
  );
};
var lowS = (signature3) => signature3.length === 64 && scalar(signature3.subarray(0, 32)) > 0n && scalar(signature3.subarray(0, 32)) < p256Order && scalar(signature3.subarray(32)) > 0n && scalar(signature3.subarray(32)) <= p256Order / 2n;
var sign = Effect4.fn("Envelope.sign")(function* sign2(key, bytes2) {
  if (Predicate2.isFunction(key)) {
    const signature4 = yield* key(bytes2);
    if (!lowS(signature4)) {
      return yield* new EnvelopeFailure({
        reason: "Invalid ES256 signature from signer"
      });
    }
    return signature4;
  }
  const signature3 = yield* cryptoOperation(
    () => crypto.subtle.sign(
      { hash: "SHA-256", name: "ECDSA" },
      key,
      new Uint8Array(bytes2)
    )
  );
  return normalizeSignature(new Uint8Array(signature3));
});
var verify = Effect4.fn("Envelope.verify")(function* verify2(key, bytes2, signature3) {
  if (!lowS(signature3)) {
    return false;
  }
  return yield* cryptoOperation(
    () => crypto.subtle.verify(
      { hash: "SHA-256", name: "ECDSA" },
      key,
      new Uint8Array(signature3),
      new Uint8Array(bytes2)
    )
  );
});

// packages/envelope/src/hpke-p256.ts
import { DhkemP256HkdfSha256 } from "@hpke/core";
var spkiPrefix = Uint8Array.from([
  48,
  89,
  48,
  19,
  6,
  7,
  42,
  134,
  72,
  206,
  61,
  2,
  1,
  6,
  8,
  42,
  134,
  72,
  206,
  61,
  3,
  1,
  7,
  3,
  66,
  0
]);
var p256PublicPoint = (raw) => {
  const bytes2 = new Uint8Array(raw);
  if (bytes2.length === 65 && bytes2[0] === 4) {
    return raw;
  }
  if (bytes2.length === 91 && spkiPrefix.every((byte, index) => bytes2[index] === byte) && bytes2[26] === 4) {
    return raw.slice(26);
  }
  throw new EnvelopeFailure({ reason: "Invalid raw P-256 public key export" });
};
var p256Prime = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
var p256B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
var coordinate = (bytes2) => bytes2.reduce((value, byte) => value * 256n + BigInt(byte), 0n);
var base64url = (bytes2) => btoa(String.fromCodePoint(...bytes2)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
var p256PublicJwk = (raw) => {
  const bytes2 = ArrayBuffer.isView(raw) ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength) : new Uint8Array(raw);
  if (bytes2.length !== 65 || bytes2[0] !== 4) {
    throw new EnvelopeFailure({ reason: "Invalid SEC1 P-256 public key" });
  }
  const xBytes = bytes2.subarray(1, 33);
  const yBytes = bytes2.subarray(33);
  const x = coordinate(xBytes);
  const y = coordinate(yBytes);
  const rhs = ((x * x * x - 3n * x + p256B) % p256Prime + p256Prime) % p256Prime;
  if (x >= p256Prime || y >= p256Prime || y * y % p256Prime !== rhs) {
    throw new EnvelopeFailure({ reason: "Off-curve P-256 public key" });
  }
  return {
    crv: "P-256",
    kty: "EC",
    x: base64url(xBytes),
    y: base64url(yBytes)
  };
};
var CompatibleP256Kem = class extends DhkemP256HkdfSha256 {
  constructor() {
    super();
    const serialize = this._prim.serializePublicKey.bind(this._prim);
    this._prim.deserializePublicKey = async (raw) => await this._prim.importKey("jwk", p256PublicJwk(raw), true);
    this._prim.serializePublicKey = async (key) => {
      const raw = await serialize(key);
      if (key.type === "public" && "namedCurve" in key.algorithm && key.algorithm.namedCurve === "P-256") {
        return p256PublicPoint(raw);
      }
      return raw;
    };
  }
};

// packages/envelope/src/signed.ts
import * as Effect5 from "effect/Effect";
import * as Schema6 from "effect/Schema";
var parseSigned = Schema6.decodeUnknownEffect(
  Schema6.toType(SignedMessage)
);
var parsePayload = Schema6.decodeUnknownEffect(
  Schema6.toType(SigningPayload)
);
var decodeSigned = Effect5.fn("Envelope.decodeSigned")(function* decodeSigned2(signedBytes) {
  const value = yield* canonicalDecode(signedBytes).pipe(
    Effect5.mapError(
      () => new EnvelopeFailure({ reason: "Missing application signature" })
    )
  );
  const signed = yield* parseSigned(value).pipe(
    Effect5.mapError(
      () => new EnvelopeFailure({
        reason: Schema6.is(Schema6.Record(Schema6.String, Schema6.Unknown))(value) && Object.hasOwn(value, "appSignature") ? "Invalid application signature" : "Missing application signature"
      })
    )
  );
  const bytes2 = signed.canonicalSigningBytes;
  if (!equalBytes(bytes2.subarray(0, signatureDomain.length), signatureDomain)) {
    return yield* Effect5.fail(
      new EnvelopeFailure({ reason: "Wrong signature domain" })
    );
  }
  const payload = yield* parsePayload(
    yield* canonicalDecode(bytes2.subarray(signatureDomain.length))
  );
  return { bytes: bytes2, payload, signed };
});
var verifySigned = Effect5.fn("Envelope.verifySigned")(
  function* verifySigned2(envelope, signedBytes, resolveSigningKey) {
    const { bytes: bytes2, payload, signed } = yield* decodeSigned(signedBytes);
    if (!equalBytes(
      canonical({
        aad: payload.aad,
        suite: payload.suite,
        version: payload.version
      }),
      canonical({
        aad: envelope.aad,
        suite: envelope.suite,
        version: envelope.version
      })
    )) {
      return yield* Effect5.fail(
        new EnvelopeFailure({ reason: "Inner metadata mismatch" })
      );
    }
    const app = signed.appSignature;
    if (app.algorithm !== "ES256" || !app.keyId.startsWith(`${envelope.aad.senderDid}#`)) {
      return yield* Effect5.fail(
        new EnvelopeFailure({ reason: "Unauthorized signing key" })
      );
    }
    const key = yield* resolveSigningKey(envelope.aad.senderDid, app.keyId);
    if (!(yield* verify(key, bytes2, app.signature))) {
      return yield* Effect5.fail(
        new EnvelopeFailure({ reason: "Invalid application signature" })
      );
    }
    return payload;
  }
);
var openPlaintext = Effect5.fn("Envelope.openPlaintext")(
  function* openPlaintext2(envelope, resolveSigningKey) {
    if (!plaintext(envelope) || !equalBytes(envelope.enc, plaintextEnc())) {
      return yield* Effect5.fail(
        new EnvelopeFailure({ reason: "Not a signed plaintext envelope" })
      );
    }
    return yield* verifySigned(
      envelope,
      envelope.ciphertext,
      resolveSigningKey
    );
  }
);
var plaintextBody = Effect5.fn("Envelope.plaintextBody")(
  function* plaintextBody2(envelope) {
    if (!plaintext(envelope)) {
      return yield* Effect5.fail(
        new EnvelopeFailure({ reason: "Not a signed plaintext envelope" })
      );
    }
    const { payload } = yield* decodeSigned(envelope.ciphertext);
    return yield* Effect5.try({
      catch: () => new EnvelopeFailure({ reason: "Invalid UTF-8 body" }),
      try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
        payload.body
      )
    });
  }
);

// packages/envelope/src/envelope.ts
var hpke = new CipherSuite({
  aead: new Aes128Gcm(),
  kdf: new HkdfSha256(),
  kem: new CompatibleP256Kem()
});
var info = new TextEncoder().encode("sh.mschf.ratking.hpke.v1");
var signEnvelopeInner = Effect6.fn("Envelope.signInner")(
  function* signEnvelopeInner2(request) {
    const { payload } = request;
    if (!supported(payload) || request.recipientKeyId !== payload.aad.recipientKeyId || !request.recipientKeyId.startsWith(`${payload.aad.recipientDid}#`) || !request.signingKeyId.startsWith(`${payload.aad.senderDid}#`)) {
      return yield* Effect6.fail(
        new EnvelopeFailure({
          reason: "Unsupported envelope or unauthorized key id"
        })
      );
    }
    const validated = yield* Schema7.decodeUnknownEffect(
      Schema7.toType(SigningPayload)
    )(payload);
    const bytes2 = signingBytes(validated);
    const signature3 = yield* sign(request.signingKey, bytes2);
    const signed = yield* Schema7.decodeUnknownEffect(
      Schema7.toType(SignedMessage)
    )({
      appSignature: {
        algorithm: "ES256",
        keyId: request.signingKeyId,
        signature: signature3
      },
      canonicalSigningBytes: bytes2
    });
    return canonical(signed);
  }
);
var sealEnvelopeInner = Effect6.fn("Envelope.sealInner")(
  function* sealEnvelopeInner2(payload, inner, recipientPublicKey, cipher = hpke) {
    const context = yield* cryptoOperation(
      () => cipher.createSenderContext({ info, recipientPublicKey })
    );
    const header = {
      aad: payload.aad,
      enc: new Uint8Array(context.enc),
      suite: payload.suite,
      version: payload.version
    };
    const ciphertext = yield* cryptoOperation(
      () => context.seal(inner, aadBytes(header))
    );
    return yield* Schema7.decodeUnknownEffect(
      Schema7.toType(EncryptedEnvelope)
    )({ ...header, ciphertext: new Uint8Array(ciphertext) });
  }
);
var seal = Effect6.fn("Envelope.seal")(function* seal2(request) {
  const { payload } = request;
  const inner = yield* signEnvelopeInner(request);
  if (plaintext(payload)) {
    return yield* Schema7.decodeUnknownEffect(
      Schema7.toType(EncryptedEnvelope)
    )({
      aad: payload.aad,
      ciphertext: inner,
      enc: plaintextEnc(),
      suite: payload.suite,
      version: payload.version
    });
  }
  const recipientPublicKey = request.recipientKey;
  if (recipientPublicKey === void 0) {
    return yield* new EnvelopeFailure({
      reason: "Encryption requires a recipient key"
    });
  }
  return yield* sealEnvelopeInner(payload, inner, recipientPublicKey);
});
var openCiphertext = Effect6.fn("Envelope.openCiphertext")(
  function* openCiphertext2(key, envelope) {
    const context = yield* cryptoOperation(
      () => hpke.createRecipientContext({
        enc: envelope.enc,
        info,
        recipientKey: key
      })
    );
    const opened = yield* cryptoOperation(
      () => context.open(envelope.ciphertext, aadBytes(envelope))
    );
    return new Uint8Array(opened);
  }
);
var open = Effect6.fn("Envelope.open")(function* open2(request) {
  const envelope = yield* Schema7.decodeUnknownEffect(
    Schema7.toType(EncryptedEnvelope)
  )(request.envelope);
  if (!supported(envelope) || envelope.aad.recipientDid !== request.recipientDid || envelope.aad.recipientKeyId !== request.recipientKeyId || !request.recipientKeyId.startsWith(`${request.recipientDid}#`)) {
    return yield* Effect6.fail(
      new EnvelopeFailure({ reason: "Unsupported envelope or wrong recipient" })
    );
  }
  if (plaintext(envelope)) {
    return yield* openPlaintext(envelope, request.resolveSigningKey);
  }
  const key = request.recipientKey;
  const opened = yield* Predicate3.isFunction(key) ? key(envelope) : openCiphertext(key, envelope);
  return yield* verifySigned(envelope, opened, request.resolveSigningKey);
});

// packages/lexicon/src/admin.putDidDocument.ts
import * as Schema8 from "effect/Schema";
var Params = Schema8.Undefined;
var Input = lexObject(
  Schema8.Struct({ document: DidDocument })
);
var Output = lexObject(
  Schema8.Struct({
    did: lexString({ format: "did", type: "string" }).pipe(
      Schema8.brand("Lexicon:did")
    )
  })
);
var ErrorBody = XrpcErrorBody;
var Method = {
  defaults: {},
  error: ErrorBody,
  input: Input,
  inputEncoding: "application/json",
  method: "POST",
  nsid: "sh.mschf.ratking.admin.putDidDocument",
  output: Output,
  outputEncoding: "application/json",
  params: Params,
  path: "/xrpc/sh.mschf.ratking.admin.putDidDocument"
};

// packages/lexicon/src/mailbox-client.ts
import { Context as Context2, Effect as Effect11, Layer, Result, Schema as Schema26 } from "effect";

// packages/lexicon/src/attention.getPreferences.ts
import * as Effect7 from "effect/Effect";
import * as Schema11 from "effect/Schema";

// packages/lexicon/src/attention.prefs.ts
import * as Schema9 from "effect/Schema";
var Name = lexString({
  maxLength: 128,
  minLength: 1,
  type: "string"
}).check(Schema9.isPattern(/^[a-z][a-z0-9_-]*(?:\/[a-z][a-z0-9_-]*)*$/u));
var Digest2 = lexObject(
  Schema9.Struct({
    minutes: Schema9.Int.check(
      Schema9.isGreaterThanOrEqualTo(1),
      Schema9.isLessThanOrEqualTo(1440)
    ),
    name: Name
  }),
  true
);
var Group = lexObject(
  Schema9.Struct({
    group: lexString({ maxLength: 256, minLength: 1, type: "string" })
  }),
  true
);
var Jev = lexObject(
  Schema9.Struct({
    judgment: lexString({
      maxLength: 280,
      minLength: 1,
      type: "string"
    }),
    laterBp: Schema9.Int.check(
      Schema9.isGreaterThanOrEqualTo(0),
      Schema9.isLessThanOrEqualTo(1e4)
    ),
    nowBp: Schema9.Int.check(
      Schema9.isGreaterThanOrEqualTo(0),
      Schema9.isLessThanOrEqualTo(1e4)
    )
  }),
  true
);
var Model = lexObject(
  Schema9.Struct({
    body: lexString({
      enum: ["never", "summary", "full"],
      type: "string"
    }).pipe(Schema9.decodeTo(Schema9.Literals(["never", "summary", "full"]))),
    jev: Schema9.optionalKey(Jev),
    kind: lexString({
      enum: ["none", "jev", "service"],
      type: "string"
    }).pipe(Schema9.decodeTo(Schema9.Literals(["none", "jev", "service"]))),
    service: Schema9.optionalKey(
      lexString({ maxLength: 256, minLength: 1, type: "string" }).check(
        Schema9.isPattern(
          /^(?:did:[a-z]+:[^\s]+|[a-z][a-z0-9_-]*(?:\/[a-z][a-z0-9_-]*)*)$/u
        )
      )
    ),
    timeoutMs: Schema9.Int.check(
      Schema9.isGreaterThanOrEqualTo(1),
      Schema9.isLessThanOrEqualTo(6e5)
    )
  }),
  true
).check(
  Schema9.makeFilter(
    (value) => value.kind !== "jev" || value.jev !== void 0,
    { expected: "jev: required when kind is jev" }
  )
);
var Match = lexObject(
  Schema9.Struct({
    from: Schema9.optionalKey(
      lexString({ maxLength: 129, minLength: 1, type: "string" }).check(
        Schema9.isPattern(
          /^(?:[a-z][a-z0-9_-]*(?:\/[a-z][a-z0-9_-]*)*|[a-z][a-z0-9_/-]*\*|\*)$/u
        )
      )
    ),
    project: Schema9.optionalKey(
      lexString({ maxLength: 128, minLength: 1, type: "string" }).check(
        Schema9.isPattern(/^[a-z][a-z0-9_-]*$/u)
      )
    ),
    type: Schema9.optionalKey(
      lexString({ maxLength: 256, minLength: 1, type: "string" })
    )
  }),
  true
);
var Rule = lexObject(
  Schema9.Struct({
    id: lexString({
      maxLength: 64,
      minLength: 1,
      type: "string"
    }).check(Schema9.isPattern(/^[a-zA-Z0-9_-]+$/u)),
    match: Match,
    minutes: Schema9.optionalKey(
      Schema9.Int.check(
        Schema9.isGreaterThanOrEqualTo(1),
        Schema9.isLessThanOrEqualTo(1440)
      )
    ),
    note: Schema9.optionalKey(
      lexString({ maxLength: 280, type: "string" })
    ),
    route: lexString({
      enum: ["wake", "quiet", "digest", "hide"],
      type: "string"
    }).pipe(
      Schema9.decodeTo(Schema9.Literals(["wake", "quiet", "digest", "hide"]))
    ),
    until: Schema9.optionalKey(
      lexString({ format: "datetime", type: "string" }).pipe(
        Schema9.brand("Lexicon:datetime")
      )
    )
  }),
  true
).check(
  Schema9.makeFilter(
    (value) => value.route !== "digest" || value.minutes !== void 0,
    { expected: "minutes: required when route is digest" }
  )
).check(
  Schema9.makeFilter(
    (value) => !("minutes" in value) || value.route === "digest",
    { expected: "minutes: allowed only when route is digest" }
  )
);
var Main2 = lexObject(
  Schema9.Struct({
    allow: Schema9.Array(Name).check(
      Schema9.isMinLength(0),
      Schema9.isMaxLength(256)
    ),
    digest: Schema9.optionalKey(
      Schema9.Array(Digest2).check(Schema9.isMinLength(0), Schema9.isMaxLength(256))
    ),
    forward: Schema9.Array(Name).check(
      Schema9.isMinLength(0),
      Schema9.isMaxLength(256)
    ),
    log: Schema9.Boolean,
    model: Model,
    mute: Schema9.Array(
      Schema9.Union([
        lexObject(
          Schema9.Struct({
            $type: Schema9.Literal("sh.mschf.ratking.attention.prefs#thread"),
            thread: lexString({
              maxLength: 256,
              minLength: 1,
              type: "string"
            })
          }),
          true
        ),
        lexObject(
          Schema9.Struct({
            $type: Schema9.Literal("sh.mschf.ratking.attention.prefs#group"),
            group: lexString({
              maxLength: 256,
              minLength: 1,
              type: "string"
            })
          }),
          true
        )
      ])
    ).check(Schema9.isMinLength(0), Schema9.isMaxLength(256)),
    refuse: Schema9.Array(Name).check(
      Schema9.isMinLength(0),
      Schema9.isMaxLength(256)
    ),
    rules: Schema9.optionalKey(
      Schema9.Array(Rule).check(Schema9.isMinLength(0), Schema9.isMaxLength(32))
    ),
    version: lexString({ const: "0.1", type: "string" }).pipe(
      Schema9.decodeTo(Schema9.Literal("0.1"))
    )
  }),
  true
);
var Thread = lexObject(
  Schema9.Struct({
    thread: lexString({ maxLength: 256, minLength: 1, type: "string" })
  }),
  true
);

// packages/lexicon/src/query.ts
import * as Schema10 from "effect/Schema";
import * as SchemaGetter2 from "effect/SchemaGetter";
var BooleanFromQuery = Schema10.Literals(["true", "false"]).pipe(
  Schema10.decodeTo(Schema10.Boolean, {
    decode: SchemaGetter2.transform((value) => value === "true"),
    encode: SchemaGetter2.transform((value) => value ? "true" : "false")
  })
);
var Value = Schema10.Union([Schema10.String, Schema10.Array(Schema10.String)]);
var Params2 = Schema10.Record(Schema10.String, Value);
var entries = (params) => [...Object.entries(params)].sort(([a], [b]) => a.localeCompare(b)).flatMap(([key, value]) => {
  if (Schema10.is(Schema10.String)(value)) {
    return [[key, value]];
  }
  return value.map(
    (item) => [key, item]
  );
});
var parameters = (pairs) => {
  const grouped = /* @__PURE__ */ new Map();
  for (const [key, value] of pairs) {
    const previous = grouped.get(key);
    if (previous === void 0) {
      grouped.set(key, value);
    } else if (Schema10.is(Schema10.String)(previous)) {
      grouped.set(key, [previous, value]);
    } else {
      grouped.set(key, [...previous, value]);
    }
  }
  return Object.fromEntries(grouped);
};

// packages/lexicon/src/attention.getPreferences.ts
var Params3 = lexObject(
  Schema11.Struct({
    did: lexString({ format: "did", type: "string" }).pipe(
      Schema11.brand("Lexicon:did")
    )
  })
);
var Input2 = Schema11.Undefined;
var Output2 = lexObject(
  Schema11.Struct({ prefs: Main2 })
);
var ParamsFromQuery = lexObject(
  Schema11.Struct({ did: Schema11.String })
).pipe(Schema11.decodeTo(Params3));
var encodeParams = Effect7.fn("lexicon.encodeParams")(
  function* encodeParams2(params) {
    return entries(
      yield* Schema11.decodeUnknownEffect(Params2)(
        yield* Schema11.encodeEffect(ParamsFromQuery)(params)
      )
    );
  }
);
var decodeParams = Effect7.fn("lexicon.decodeParams")(
  function* decodeParams2(entries2) {
    return yield* Schema11.decodeUnknownEffect(ParamsFromQuery)(
      parameters(entries2)
    );
  }
);
var ErrorBody2 = XrpcErrorBody;
var Method2 = {
  defaults: {},
  error: ErrorBody2,
  input: Input2,
  inputEncoding: "",
  method: "GET",
  nsid: "sh.mschf.ratking.attention.getPreferences",
  output: Output2,
  outputEncoding: "application/json",
  params: Params3,
  path: "/xrpc/sh.mschf.ratking.attention.getPreferences"
};

// packages/lexicon/src/attention.getStatus.ts
import * as Effect8 from "effect/Effect";
import * as Schema13 from "effect/Schema";

// packages/lexicon/src/attention.status.ts
import * as Schema12 from "effect/Schema";
var Main3 = lexObject(
  Schema12.Struct({
    $type: Schema12.Literal("sh.mschf.ratking.attention.status"),
    delegate: Schema12.optionalKey(
      Schema12.String.check(
        Schema12.isPattern(
          /^(?:[a-z0-9]+(?:-[a-z0-9]+)*\/)?[a-z][a-z0-9_-]{0,31}$/u
        )
      )
    ),
    exempt: Schema12.optionalKey(
      Schema12.Array(
        Schema12.String.check(
          Schema12.isPattern(
            /^(?:[a-z0-9]+(?:-[a-z0-9]+)*\/)?[a-z][a-z0-9_-]{0,31}$/u
          )
        )
      ).check(Schema12.isMinLength(0), Schema12.isMaxLength(16))
    ),
    note: Schema12.optionalKey(
      lexString({ maxLength: 120, type: "string" })
    ),
    state: lexString({
      enum: ["available", "busy", "dnd"],
      type: "string"
    }).pipe(Schema12.decodeTo(Schema12.Literals(["available", "busy", "dnd"]))),
    until: Schema12.optionalKey(
      lexString({ format: "datetime", type: "string" }).pipe(
        Schema12.brand("Lexicon:datetime")
      )
    ),
    version: lexString({ const: "0.1", type: "string" }).pipe(
      Schema12.decodeTo(Schema12.Literal("0.1"))
    )
  })
);

// packages/lexicon/src/attention.getStatus.ts
var Params4 = lexObject(
  Schema13.Struct({
    did: lexString({ format: "did", type: "string" }).pipe(
      Schema13.brand("Lexicon:did")
    )
  })
);
var Input3 = Schema13.Undefined;
var Output3 = lexObject(
  Schema13.Struct({ status: Main3 })
);
var ParamsFromQuery2 = lexObject(
  Schema13.Struct({ did: Schema13.String })
).pipe(Schema13.decodeTo(Params4));
var encodeParams3 = Effect8.fn("lexicon.encodeParams")(
  function* encodeParams4(params) {
    return entries(
      yield* Schema13.decodeUnknownEffect(Params2)(
        yield* Schema13.encodeEffect(ParamsFromQuery2)(params)
      )
    );
  }
);
var decodeParams3 = Effect8.fn("lexicon.decodeParams")(
  function* decodeParams4(entries2) {
    return yield* Schema13.decodeUnknownEffect(ParamsFromQuery2)(
      parameters(entries2)
    );
  }
);
var ErrorBody3 = XrpcErrorBody;
var Method3 = {
  defaults: {},
  error: ErrorBody3,
  input: Input3,
  inputEncoding: "",
  method: "GET",
  nsid: "sh.mschf.ratking.attention.getStatus",
  output: Output3,
  outputEncoding: "application/json",
  params: Params4,
  path: "/xrpc/sh.mschf.ratking.attention.getStatus"
};

// packages/lexicon/src/attention.putPreferences.ts
import * as Schema14 from "effect/Schema";
var Params5 = Schema14.Undefined;
var Input4 = lexObject(
  Schema14.Struct({
    did: lexString({ format: "did", type: "string" }).pipe(
      Schema14.brand("Lexicon:did")
    ),
    keyId: Schema14.String,
    prefs: Main2,
    signature: Bytes.check(
      Schema14.makeFilter(
        (value) => value.length >= 0 && value.length <= 9007199254740991,
        { expected: "byte length constraints" }
      )
    )
  })
);
var Output4 = lexObject(
  Schema14.Struct({ prefs: Main2 })
);
var ErrorBody4 = XrpcErrorBody;
var Method4 = {
  defaults: {},
  error: ErrorBody4,
  input: Input4,
  inputEncoding: "application/json",
  method: "POST",
  nsid: "sh.mschf.ratking.attention.putPreferences",
  output: Output4,
  outputEncoding: "application/json",
  params: Params5,
  path: "/xrpc/sh.mschf.ratking.attention.putPreferences"
};

// packages/lexicon/src/attention.putStatus.ts
import * as Schema15 from "effect/Schema";
var Params6 = Schema15.Undefined;
var Input5 = lexObject(
  Schema15.Struct({
    did: lexString({ format: "did", type: "string" }).pipe(
      Schema15.brand("Lexicon:did")
    ),
    keyId: Schema15.String,
    signature: Bytes.check(
      Schema15.makeFilter(
        (value) => value.length >= 0 && value.length <= 9007199254740991,
        { expected: "byte length constraints" }
      )
    ),
    status: Main3
  })
);
var Output5 = lexObject(
  Schema15.Struct({ status: Main3 })
);
var ErrorBody5 = XrpcErrorBody;
var Method5 = {
  defaults: {},
  error: ErrorBody5,
  input: Input5,
  inputEncoding: "application/json",
  method: "POST",
  nsid: "sh.mschf.ratking.attention.putStatus",
  output: Output5,
  outputEncoding: "application/json",
  params: Params6,
  path: "/xrpc/sh.mschf.ratking.attention.putStatus"
};

// packages/lexicon/src/mailbox.ack.ts
import * as Schema16 from "effect/Schema";
var Params7 = Schema16.Undefined;
var Input6 = lexObject(
  Schema16.Struct({
    generation: Schema16.Int.check(
      Schema16.isGreaterThanOrEqualTo(1),
      Schema16.isLessThanOrEqualTo(9007199254740991)
    ),
    leaseId: lexString({ format: "tid", type: "string" }).pipe(
      Schema16.brand("Lexicon:tid")
    ),
    message: MessageRef,
    recipientDid: lexString({ format: "did", type: "string" }).pipe(
      Schema16.brand("Lexicon:did")
    )
  })
);
var Output6 = lexObject(
  Schema16.Struct({ receipt: Receipt })
);
var ErrorBody6 = XrpcErrorBody;
var Method6 = {
  defaults: {},
  error: ErrorBody6,
  input: Input6,
  inputEncoding: "application/json",
  method: "POST",
  nsid: "sh.mschf.ratking.mailbox.ack",
  output: Output6,
  outputEncoding: "application/json",
  params: Params7,
  path: "/xrpc/sh.mschf.ratking.mailbox.ack"
};

// packages/lexicon/src/mailbox.deliver.ts
import * as Schema17 from "effect/Schema";
var Params8 = Schema17.Undefined;
var Input7 = lexObject(
  Schema17.Struct({
    generation: Schema17.Int.check(
      Schema17.isGreaterThanOrEqualTo(1),
      Schema17.isLessThanOrEqualTo(9007199254740991)
    ),
    leaseId: lexString({ format: "tid", type: "string" }).pipe(
      Schema17.brand("Lexicon:tid")
    ),
    message: MessageRef,
    recipientDid: lexString({ format: "did", type: "string" }).pipe(
      Schema17.brand("Lexicon:did")
    )
  })
);
var Output7 = lexObject(
  Schema17.Struct({ receipt: Receipt })
);
var ErrorBody7 = XrpcErrorBody;
var Method7 = {
  defaults: {},
  error: ErrorBody7,
  input: Input7,
  inputEncoding: "application/json",
  method: "POST",
  nsid: "sh.mschf.ratking.mailbox.deliver",
  output: Output7,
  outputEncoding: "application/json",
  params: Params8,
  path: "/xrpc/sh.mschf.ratking.mailbox.deliver"
};

// packages/lexicon/src/mailbox.list.ts
import * as Effect9 from "effect/Effect";
import * as Schema18 from "effect/Schema";
var Params9 = lexObject(
  Schema18.Struct({
    afterSeq: Schema18.optionalKey(
      Schema18.Int.check(
        Schema18.isGreaterThanOrEqualTo(0),
        Schema18.isLessThanOrEqualTo(9007199254740991)
      )
    ),
    cursor: Schema18.optionalKey(
      lexString({
        description: "Opaque snapshot cursor; keep all other parameters fixed while paginating.",
        type: "string"
      })
    ),
    limit: Schema18.optionalKey(
      Schema18.Int.check(
        Schema18.isGreaterThanOrEqualTo(1),
        Schema18.isLessThanOrEqualTo(100)
      )
    ),
    recipientDid: lexString({ format: "did", type: "string" }).pipe(
      Schema18.brand("Lexicon:did")
    )
  })
);
var Input8 = Schema18.Undefined;
var Output8 = lexObject(
  Schema18.Struct({
    cursor: Schema18.optionalKey(
      lexString({
        description: "Present only while more entries remain. Checkpoint throughSeq after processing every page.",
        type: "string"
      })
    ),
    events: Schema18.Array(
      Schema18.Union([
        lexObject(
          Schema18.Struct({
            $type: Schema18.Literal("sh.mschf.ratking.defs#messageEvent"),
            admittedAt: Schema18.optionalKey(
              lexString({
                description: "On pass redelivery, the mailbox's original admission time for checking the pass, not the time of delivery.",
                format: "datetime",
                type: "string"
              }).pipe(Schema18.brand("Lexicon:datetime"))
            ),
            envelope: EncryptedEnvelope,
            previousSeq: Schema18.optionalKey(
              Schema18.Int.check(
                Schema18.isGreaterThanOrEqualTo(0),
                Schema18.isLessThanOrEqualTo(9007199254740991)
              )
            ),
            receipt: Receipt,
            seq: Schema18.Int.check(
              Schema18.isGreaterThanOrEqualTo(1),
              Schema18.isLessThanOrEqualTo(9007199254740991)
            )
          })
        ),
        lexObject(
          Schema18.Struct({
            $type: Schema18.Literal("sh.mschf.ratking.defs#receiptEvent"),
            previousSeq: Schema18.optionalKey(
              Schema18.Int.check(
                Schema18.isGreaterThanOrEqualTo(0),
                Schema18.isLessThanOrEqualTo(9007199254740991)
              )
            ),
            receipt: Receipt,
            seq: Schema18.Int.check(
              Schema18.isGreaterThanOrEqualTo(1),
              Schema18.isLessThanOrEqualTo(9007199254740991)
            )
          })
        ),
        lexObject(
          Schema18.Struct({
            $type: Schema18.Literal("sh.mschf.ratking.attention.receipt"),
            operation: lexString({
              enum: ["putPreferences", "putStatus"],
              type: "string"
            }).pipe(
              Schema18.decodeTo(Schema18.Literals(["putPreferences", "putStatus"]))
            ),
            previousSeq: Schema18.optionalKey(
              Schema18.Int.check(
                Schema18.isGreaterThanOrEqualTo(0),
                Schema18.isLessThanOrEqualTo(9007199254740991)
              )
            ),
            seq: Schema18.Int.check(
              Schema18.isGreaterThanOrEqualTo(1),
              Schema18.isLessThanOrEqualTo(9007199254740991)
            )
          })
        ),
        TaggedMap.check(
          Schema18.makeFilter(
            (value) => ![
              "sh.mschf.ratking.defs#messageEvent",
              "sh.mschf.ratking.defs#receiptEvent",
              "sh.mschf.ratking.attention.receipt"
            ].includes(value.$type),
            { expected: "unknown union tag only" }
          )
        )
      ])
    ).check(Schema18.isMinLength(0), Schema18.isMaxLength(100)),
    throughSeq: Schema18.Int.check(
      Schema18.isGreaterThanOrEqualTo(0),
      Schema18.isLessThanOrEqualTo(9007199254740991)
    )
  })
);
var ParamsFromQuery3 = lexObject(
  Schema18.Struct({
    afterSeq: Schema18.optionalKey(Schema18.FiniteFromString),
    cursor: Schema18.optionalKey(Schema18.String),
    limit: Schema18.optionalKey(Schema18.FiniteFromString),
    recipientDid: Schema18.String
  })
).pipe(Schema18.decodeTo(Params9));
var encodeParams5 = Effect9.fn("lexicon.encodeParams")(
  function* encodeParams6(params) {
    return entries(
      yield* Schema18.decodeUnknownEffect(Params2)(
        yield* Schema18.encodeEffect(ParamsFromQuery3)(params)
      )
    );
  }
);
var decodeParams5 = Effect9.fn("lexicon.decodeParams")(
  function* decodeParams6(entries2) {
    return yield* Schema18.decodeUnknownEffect(ParamsFromQuery3)(
      parameters(entries2)
    );
  }
);
var ErrorBody8 = XrpcErrorBody;
var Method8 = {
  defaults: { limit: 50 },
  error: ErrorBody8,
  input: Input8,
  inputEncoding: "",
  method: "GET",
  nsid: "sh.mschf.ratking.mailbox.list",
  output: Output8,
  outputEncoding: "application/json",
  params: Params9,
  path: "/xrpc/sh.mschf.ratking.mailbox.list"
};

// packages/lexicon/src/mailbox.send.ts
import * as Schema19 from "effect/Schema";
var Params10 = Schema19.Undefined;
var Input9 = lexObject(
  Schema19.Struct({
    critical: Schema19.optionalKey(Schema19.Boolean),
    envelope: EncryptedEnvelope,
    generation: Schema19.optionalKey(
      Schema19.Int.check(
        Schema19.isGreaterThanOrEqualTo(1),
        Schema19.isLessThanOrEqualTo(9007199254740991)
      )
    ),
    leaseId: Schema19.optionalKey(
      lexString({ format: "tid", type: "string" }).pipe(
        Schema19.brand("Lexicon:tid")
      )
    ),
    resolvedFrom: Schema19.optionalKey(
      lexString({
        description: "The name the sender addressed, from identity.resolveRecipient. The mailbox resolves it again at accept time and refuses RoleUnresolved unless it still resolves to the envelope's recipient. Recorded on the receipt and traffic entry.",
        maxLength: 128,
        type: "string"
      })
    ),
    wakeReason: Schema19.optionalKey(
      lexString({
        enum: ["to", "ask", "reply", "cc", "quiet", "data"],
        type: "string"
      }).pipe(
        Schema19.decodeTo(
          Schema19.Literals(["to", "ask", "reply", "cc", "quiet", "data"])
        )
      )
    ),
    woke: Schema19.optionalKey(Schema19.Boolean)
  })
);
var Output9 = lexObject(
  Schema19.Struct({
    lastAckAt: Schema19.optionalKey(
      lexString({
        description: "When the recipient last acknowledged mail. Present only with quietWaiting, on a new admission that wakes nobody, for a sender named by the mailbox's own issuer, when the oldest such mail has waited over two hours.",
        format: "datetime",
        type: "string"
      }).pipe(Schema19.brand("Lexicon:datetime"))
    ),
    quietWaiting: Schema19.optionalKey(
      Schema19.Int.check(
        Schema19.isGreaterThanOrEqualTo(1),
        Schema19.isLessThanOrEqualTo(1e3)
      )
    ),
    receipt: Receipt
  })
);
var ErrorBody9 = XrpcErrorBody;
var Method9 = {
  defaults: {},
  error: ErrorBody9,
  input: Input9,
  inputEncoding: "application/json",
  method: "POST",
  nsid: "sh.mschf.ratking.mailbox.send",
  output: Output9,
  outputEncoding: "application/json",
  params: Params10,
  path: "/xrpc/sh.mschf.ratking.mailbox.send"
};

// packages/lexicon/src/runtime.acquireLease.ts
import * as Schema21 from "effect/Schema";

// packages/lexicon/src/runtime.lease.ts
import * as Schema20 from "effect/Schema";
var Claude = lexObject(
  Schema20.Struct({
    executionId: Schema20.optionalKey(
      lexString({
        description: "Optional run inside the bound session.",
        type: "string"
      })
    ),
    paneId: Schema20.optionalKey(
      lexString({
        description: "Opaque adapter-local pane identifier, never a host address.",
        type: "string"
      })
    ),
    sessionId: Schema20.optionalKey(
      lexString({
        description: "Opaque adapter-local session identifier, never identity.",
        type: "string"
      })
    )
  })
);
var Codex = lexObject(
  Schema20.Struct({
    executionId: Schema20.optionalKey(
      lexString({
        description: "Optional run inside the bound session.",
        type: "string"
      })
    ),
    paneId: Schema20.optionalKey(
      lexString({
        description: "Opaque adapter-local pane identifier, never a host address.",
        type: "string"
      })
    ),
    sessionId: Schema20.optionalKey(
      lexString({
        description: "Opaque adapter-local session identifier, never identity.",
        type: "string"
      })
    )
  })
);
var Main4 = lexObject(
  Schema20.Struct({
    did: lexString({ format: "did", type: "string" }).pipe(
      Schema20.brand("Lexicon:did")
    ),
    expiresAt: lexString({ format: "datetime", type: "string" }).pipe(
      Schema20.brand("Lexicon:datetime")
    ),
    generation: Schema20.Int.check(
      Schema20.isGreaterThanOrEqualTo(1),
      Schema20.isLessThanOrEqualTo(9007199254740991)
    ),
    harness: Schema20.Union([
      lexObject(
        Schema20.Struct({
          $type: Schema20.Literal("sh.mschf.ratking.runtime.lease#pi"),
          executionId: Schema20.optionalKey(
            lexString({
              description: "Optional run inside the bound session.",
              type: "string"
            })
          ),
          paneId: Schema20.optionalKey(
            lexString({
              description: "Opaque adapter-local pane identifier, never a host address.",
              type: "string"
            })
          ),
          sessionId: Schema20.optionalKey(
            lexString({
              description: "Opaque adapter-local session identifier, never identity.",
              type: "string"
            })
          )
        })
      ),
      lexObject(
        Schema20.Struct({
          $type: Schema20.Literal("sh.mschf.ratking.runtime.lease#claude"),
          executionId: Schema20.optionalKey(
            lexString({
              description: "Optional run inside the bound session.",
              type: "string"
            })
          ),
          paneId: Schema20.optionalKey(
            lexString({
              description: "Opaque adapter-local pane identifier, never a host address.",
              type: "string"
            })
          ),
          sessionId: Schema20.optionalKey(
            lexString({
              description: "Opaque adapter-local session identifier, never identity.",
              type: "string"
            })
          )
        })
      ),
      lexObject(
        Schema20.Struct({
          $type: Schema20.Literal("sh.mschf.ratking.runtime.lease#codex"),
          executionId: Schema20.optionalKey(
            lexString({
              description: "Optional run inside the bound session.",
              type: "string"
            })
          ),
          paneId: Schema20.optionalKey(
            lexString({
              description: "Opaque adapter-local pane identifier, never a host address.",
              type: "string"
            })
          ),
          sessionId: Schema20.optionalKey(
            lexString({
              description: "Opaque adapter-local session identifier, never identity.",
              type: "string"
            })
          )
        })
      ),
      lexObject(
        Schema20.Struct({
          $type: Schema20.Literal("sh.mschf.ratking.runtime.lease#opencode"),
          executionId: Schema20.optionalKey(
            lexString({
              description: "Optional run inside the bound session.",
              type: "string"
            })
          ),
          paneId: Schema20.optionalKey(
            lexString({
              description: "Opaque adapter-local pane identifier, never a host address.",
              type: "string"
            })
          ),
          sessionId: Schema20.optionalKey(
            lexString({
              description: "Opaque adapter-local session identifier, never identity.",
              type: "string"
            })
          )
        })
      ),
      lexObject(
        Schema20.Struct({
          $type: Schema20.Literal("sh.mschf.ratking.runtime.lease#other"),
          executionId: Schema20.optionalKey(
            lexString({
              description: "Optional run inside the bound session.",
              type: "string"
            })
          ),
          kind: lexString({
            description: "Harness adapter identifier.",
            type: "string"
          }),
          paneId: Schema20.optionalKey(
            lexString({
              description: "Opaque adapter-local pane identifier, never a host address.",
              type: "string"
            })
          ),
          sessionId: Schema20.optionalKey(
            lexString({
              description: "Opaque adapter-local session identifier, never identity.",
              type: "string"
            })
          )
        })
      ),
      TaggedMap.check(
        Schema20.makeFilter(
          (value) => ![
            "sh.mschf.ratking.runtime.lease#pi",
            "sh.mschf.ratking.runtime.lease#claude",
            "sh.mschf.ratking.runtime.lease#codex",
            "sh.mschf.ratking.runtime.lease#opencode",
            "sh.mschf.ratking.runtime.lease#other"
          ].includes(value.$type),
          { expected: "unknown union tag only" }
        )
      )
    ]),
    issuedAt: Schema20.optionalKey(
      lexString({ format: "datetime", type: "string" }).pipe(
        Schema20.brand("Lexicon:datetime")
      )
    ),
    leaseId: lexString({ format: "tid", type: "string" }).pipe(
      Schema20.brand("Lexicon:tid")
    ),
    renders: Schema20.optionalKey(
      Schema20.Array(Schema20.String).check(
        Schema20.isMinLength(0),
        Schema20.isMaxLength(9007199254740991)
      )
    )
  })
);
var Opencode = lexObject(
  Schema20.Struct({
    executionId: Schema20.optionalKey(
      lexString({
        description: "Optional run inside the bound session.",
        type: "string"
      })
    ),
    paneId: Schema20.optionalKey(
      lexString({
        description: "Opaque adapter-local pane identifier, never a host address.",
        type: "string"
      })
    ),
    sessionId: Schema20.optionalKey(
      lexString({
        description: "Opaque adapter-local session identifier, never identity.",
        type: "string"
      })
    )
  })
);
var Other = lexObject(
  Schema20.Struct({
    executionId: Schema20.optionalKey(
      lexString({
        description: "Optional run inside the bound session.",
        type: "string"
      })
    ),
    kind: lexString({
      description: "Harness adapter identifier.",
      type: "string"
    }),
    paneId: Schema20.optionalKey(
      lexString({
        description: "Opaque adapter-local pane identifier, never a host address.",
        type: "string"
      })
    ),
    sessionId: Schema20.optionalKey(
      lexString({
        description: "Opaque adapter-local session identifier, never identity.",
        type: "string"
      })
    )
  })
);
var Pi = lexObject(
  Schema20.Struct({
    executionId: Schema20.optionalKey(
      lexString({
        description: "Optional run inside the bound session.",
        type: "string"
      })
    ),
    paneId: Schema20.optionalKey(
      lexString({
        description: "Opaque adapter-local pane identifier, never a host address.",
        type: "string"
      })
    ),
    sessionId: Schema20.optionalKey(
      lexString({
        description: "Opaque adapter-local session identifier, never identity.",
        type: "string"
      })
    )
  })
);

// packages/lexicon/src/runtime.acquireLease.ts
var Params11 = Schema21.Undefined;
var Input10 = lexObject(
  Schema21.Struct({
    attempt: Schema21.optionalKey(
      lexString({
        description: "Private 128-bit acquire-attempt credential, encoded as lowercase hex. Replays only its own current lease; never authorizes takeover.",
        maxLength: 32,
        minLength: 32,
        type: "string"
      })
    ),
    did: lexString({ format: "did", type: "string" }).pipe(
      Schema21.brand("Lexicon:did")
    ),
    expiresAt: lexString({ format: "datetime", type: "string" }).pipe(
      Schema21.brand("Lexicon:datetime")
    ),
    generation: Schema21.optionalKey(
      Schema21.Int.check(
        Schema21.isGreaterThanOrEqualTo(1),
        Schema21.isLessThanOrEqualTo(9007199254740991)
      )
    ),
    harness: Schema21.Union([
      lexObject(
        Schema21.Struct({
          $type: Schema21.Literal("sh.mschf.ratking.runtime.lease#pi"),
          executionId: Schema21.optionalKey(
            lexString({
              description: "Optional run inside the bound session.",
              type: "string"
            })
          ),
          paneId: Schema21.optionalKey(
            lexString({
              description: "Opaque adapter-local pane identifier, never a host address.",
              type: "string"
            })
          ),
          sessionId: Schema21.optionalKey(
            lexString({
              description: "Opaque adapter-local session identifier, never identity.",
              type: "string"
            })
          )
        })
      ),
      lexObject(
        Schema21.Struct({
          $type: Schema21.Literal("sh.mschf.ratking.runtime.lease#claude"),
          executionId: Schema21.optionalKey(
            lexString({
              description: "Optional run inside the bound session.",
              type: "string"
            })
          ),
          paneId: Schema21.optionalKey(
            lexString({
              description: "Opaque adapter-local pane identifier, never a host address.",
              type: "string"
            })
          ),
          sessionId: Schema21.optionalKey(
            lexString({
              description: "Opaque adapter-local session identifier, never identity.",
              type: "string"
            })
          )
        })
      ),
      lexObject(
        Schema21.Struct({
          $type: Schema21.Literal("sh.mschf.ratking.runtime.lease#codex"),
          executionId: Schema21.optionalKey(
            lexString({
              description: "Optional run inside the bound session.",
              type: "string"
            })
          ),
          paneId: Schema21.optionalKey(
            lexString({
              description: "Opaque adapter-local pane identifier, never a host address.",
              type: "string"
            })
          ),
          sessionId: Schema21.optionalKey(
            lexString({
              description: "Opaque adapter-local session identifier, never identity.",
              type: "string"
            })
          )
        })
      ),
      lexObject(
        Schema21.Struct({
          $type: Schema21.Literal("sh.mschf.ratking.runtime.lease#opencode"),
          executionId: Schema21.optionalKey(
            lexString({
              description: "Optional run inside the bound session.",
              type: "string"
            })
          ),
          paneId: Schema21.optionalKey(
            lexString({
              description: "Opaque adapter-local pane identifier, never a host address.",
              type: "string"
            })
          ),
          sessionId: Schema21.optionalKey(
            lexString({
              description: "Opaque adapter-local session identifier, never identity.",
              type: "string"
            })
          )
        })
      ),
      lexObject(
        Schema21.Struct({
          $type: Schema21.Literal("sh.mschf.ratking.runtime.lease#other"),
          executionId: Schema21.optionalKey(
            lexString({
              description: "Optional run inside the bound session.",
              type: "string"
            })
          ),
          kind: lexString({
            description: "Harness adapter identifier.",
            type: "string"
          }),
          paneId: Schema21.optionalKey(
            lexString({
              description: "Opaque adapter-local pane identifier, never a host address.",
              type: "string"
            })
          ),
          sessionId: Schema21.optionalKey(
            lexString({
              description: "Opaque adapter-local session identifier, never identity.",
              type: "string"
            })
          )
        })
      ),
      TaggedMap.check(
        Schema21.makeFilter(
          (value) => ![
            "sh.mschf.ratking.runtime.lease#pi",
            "sh.mschf.ratking.runtime.lease#claude",
            "sh.mschf.ratking.runtime.lease#codex",
            "sh.mschf.ratking.runtime.lease#opencode",
            "sh.mschf.ratking.runtime.lease#other"
          ].includes(value.$type),
          { expected: "unknown union tag only" }
        )
      )
    ]),
    leaseId: Schema21.optionalKey(
      lexString({ format: "tid", type: "string" }).pipe(
        Schema21.brand("Lexicon:tid")
      )
    ),
    renders: Schema21.optionalKey(
      Schema21.Array(Schema21.String).check(
        Schema21.isMinLength(0),
        Schema21.isMaxLength(9007199254740991)
      )
    )
  })
);
var Output10 = lexObject(
  Schema21.Struct({ lease: Main4 })
);
var ErrorBody10 = XrpcErrorBody;
var Method10 = {
  defaults: {},
  error: ErrorBody10,
  input: Input10,
  inputEncoding: "application/json",
  method: "POST",
  nsid: "sh.mschf.ratking.runtime.acquireLease",
  output: Output10,
  outputEncoding: "application/json",
  params: Params11,
  path: "/xrpc/sh.mschf.ratking.runtime.acquireLease"
};

// packages/lexicon/src/runtime.releaseLease.ts
import * as Schema22 from "effect/Schema";
var Params12 = Schema22.Undefined;
var Input11 = lexObject(
  Schema22.Struct({
    did: lexString({ format: "did", type: "string" }).pipe(
      Schema22.brand("Lexicon:did")
    ),
    generation: Schema22.Int.check(
      Schema22.isGreaterThanOrEqualTo(1),
      Schema22.isLessThanOrEqualTo(9007199254740991)
    ),
    leaseId: lexString({ format: "tid", type: "string" }).pipe(
      Schema22.brand("Lexicon:tid")
    )
  })
);
var Output11 = Schema22.Undefined;
var ErrorBody11 = XrpcErrorBody;
var Method11 = {
  defaults: {},
  error: ErrorBody11,
  input: Input11,
  inputEncoding: "application/json",
  method: "POST",
  nsid: "sh.mschf.ratking.runtime.releaseLease",
  output: Output11,
  outputEncoding: "",
  params: Params12,
  path: "/xrpc/sh.mschf.ratking.runtime.releaseLease"
};

// packages/lexicon/src/runtime.renewLease.ts
import * as Schema23 from "effect/Schema";
var Params13 = Schema23.Undefined;
var Input12 = lexObject(
  Schema23.Struct({
    did: lexString({ format: "did", type: "string" }).pipe(
      Schema23.brand("Lexicon:did")
    ),
    expiresAt: lexString({ format: "datetime", type: "string" }).pipe(
      Schema23.brand("Lexicon:datetime")
    ),
    generation: Schema23.Int.check(
      Schema23.isGreaterThanOrEqualTo(1),
      Schema23.isLessThanOrEqualTo(9007199254740991)
    ),
    leaseId: lexString({ format: "tid", type: "string" }).pipe(
      Schema23.brand("Lexicon:tid")
    ),
    renders: Schema23.optionalKey(
      Schema23.Array(Schema23.String).check(
        Schema23.isMinLength(0),
        Schema23.isMaxLength(9007199254740991)
      )
    )
  })
);
var Output12 = lexObject(
  Schema23.Struct({ lease: Main4 })
);
var ErrorBody12 = XrpcErrorBody;
var Method12 = {
  defaults: {},
  error: ErrorBody12,
  input: Input12,
  inputEncoding: "application/json",
  method: "POST",
  nsid: "sh.mschf.ratking.runtime.renewLease",
  output: Output12,
  outputEncoding: "application/json",
  params: Params13,
  path: "/xrpc/sh.mschf.ratking.runtime.renewLease"
};

// packages/lexicon/src/runtime.resolveLease.ts
import * as Effect10 from "effect/Effect";
import * as Schema24 from "effect/Schema";
var Params14 = lexObject(
  Schema24.Struct({
    did: lexString({ format: "did", type: "string" }).pipe(
      Schema24.brand("Lexicon:did")
    )
  })
);
var Input13 = Schema24.Undefined;
var Output13 = lexObject(
  Schema24.Struct({ lease: Main4 })
);
var ParamsFromQuery4 = lexObject(
  Schema24.Struct({ did: Schema24.String })
).pipe(Schema24.decodeTo(Params14));
var encodeParams7 = Effect10.fn("lexicon.encodeParams")(
  function* encodeParams8(params) {
    return entries(
      yield* Schema24.decodeUnknownEffect(Params2)(
        yield* Schema24.encodeEffect(ParamsFromQuery4)(params)
      )
    );
  }
);
var decodeParams7 = Effect10.fn("lexicon.decodeParams")(
  function* decodeParams8(entries2) {
    return yield* Schema24.decodeUnknownEffect(ParamsFromQuery4)(
      parameters(entries2)
    );
  }
);
var ErrorBody13 = XrpcErrorBody;
var Method13 = {
  defaults: {},
  error: ErrorBody13,
  input: Input13,
  inputEncoding: "",
  method: "GET",
  nsid: "sh.mschf.ratking.runtime.resolveLease",
  output: Output13,
  outputEncoding: "application/json",
  params: Params14,
  path: "/xrpc/sh.mschf.ratking.runtime.resolveLease"
};

// packages/lexicon/src/transport.ts
import * as Context from "effect/Context";
var Transport = class extends Context.Service()("@rat-king/lexicon/Transport") {
};

// packages/lexicon/src/xrpc-failure.ts
import * as Schema25 from "effect/Schema";
var XrpcFailure = class extends Schema25.TaggedError()(
  "XrpcFailure",
  {
    error: Schema25.String,
    message: Schema25.optionalKey(Schema25.String),
    response: Schema25.Union([Schema25.String, DataMap]),
    status: Schema25.Int
  }
) {
};

// packages/lexicon/src/mailbox-client.ts
var responseBody = Effect11.fn("lexicon.responseBody")(function* responseBody2(response) {
  if (response.kind !== "json") {
    return yield* new XrpcFailure({
      error: "NonJsonResponse",
      response: response.body,
      status: response.status
    });
  }
  if (response.status < 200 || response.status >= 300) {
    const result2 = yield* Schema26.decodeUnknownEffect(XrpcErrorBody)(
      response.body
    ).pipe(Effect11.result);
    if (Result.isSuccess(result2)) {
      return yield* new XrpcFailure({
        error: result2.success.error,
        status: response.status,
        ...result2.success.message === void 0 ? { response: result2.success } : { message: result2.success.message, response: result2.success }
      });
    }
    return yield* new XrpcFailure({
      error: "InvalidErrorResponse",
      response: { body: response.body },
      status: response.status
    });
  }
  return response.body;
});
var MailboxClient = class extends Context2.Service()("@rat-king/lexicon/MailboxClient") {
};
var clientLayer = Layer.effect(
  MailboxClient,
  Effect11.gen(function* clientLayer2() {
    const transport = yield* Transport;
    return MailboxClient.of({
      ack: Effect11.fn("lexicon.ack")(function* invoke(input) {
        const body = yield* Schema26.encodeEffect(Input6)(input);
        const response = yield* transport.request({
          input: body,
          method: Method6.method,
          nsid: Method6.nsid,
          params: void 0
        });
        return yield* Schema26.decodeUnknownEffect(Output6)(
          yield* responseBody(response)
        );
      }),
      acquireLease: Effect11.fn("lexicon.acquireLease")(function* invoke(input) {
        const encoded = yield* Schema26.encodeEffect(Input10)(input);
        const response = yield* transport.request({
          input: encoded,
          method: Method10.method,
          nsid: Method10.nsid,
          params: void 0
        });
        return yield* Schema26.decodeUnknownEffect(Output10)(
          yield* responseBody(response)
        );
      }),
      deliver: Effect11.fn("lexicon.deliver")(function* invoke(input) {
        const encoded = yield* Schema26.encodeEffect(Input7)(input);
        const response = yield* transport.request({
          input: encoded,
          method: Method7.method,
          nsid: Method7.nsid,
          params: void 0
        });
        return yield* Schema26.decodeUnknownEffect(Output7)(
          yield* responseBody(response)
        );
      }),
      getPreferences: Effect11.fn("lexicon.getPreferences")(
        function* invoke(params) {
          const encoded = yield* Schema26.encodeEffect(Params3)(
            params
          );
          const response = yield* transport.request({
            input: void 0,
            method: Method2.method,
            nsid: Method2.nsid,
            params: encoded
          });
          return yield* Schema26.decodeUnknownEffect(Output2)(
            yield* responseBody(response)
          );
        }
      ),
      getStatus: Effect11.fn("lexicon.getStatus")(function* invoke(params) {
        const encoded = yield* Schema26.encodeEffect(Params4)(params);
        const response = yield* transport.request({
          input: void 0,
          method: Method3.method,
          nsid: Method3.nsid,
          params: encoded
        });
        return yield* Schema26.decodeUnknownEffect(Output3)(
          yield* responseBody(response)
        );
      }),
      list: Effect11.fn("lexicon.list")(function* invoke(params) {
        const encoded = yield* Schema26.encodeEffect(Params9)({
          ...Method8.defaults,
          ...params
        });
        const response = yield* transport.request({
          input: void 0,
          method: Method8.method,
          nsid: Method8.nsid,
          params: encoded
        });
        return yield* Schema26.decodeUnknownEffect(Output8)(
          yield* responseBody(response)
        );
      }),
      putDidDocument: Effect11.fn("lexicon.putDidDocument")(
        function* invoke(input) {
          const encoded = yield* Schema26.encodeEffect(Input)(
            input
          );
          const response = yield* transport.request({
            input: encoded,
            method: Method.method,
            nsid: Method.nsid,
            params: void 0
          });
          return yield* Schema26.decodeUnknownEffect(Output)(
            yield* responseBody(response)
          );
        }
      ),
      putPreferences: Effect11.fn("lexicon.putPreferences")(
        function* invoke(input) {
          const encoded = yield* Schema26.encodeEffect(Input4)(
            input
          );
          const response = yield* transport.request({
            input: encoded,
            method: Method4.method,
            nsid: Method4.nsid,
            params: void 0
          });
          return yield* Schema26.decodeUnknownEffect(Output4)(
            yield* responseBody(response)
          );
        }
      ),
      putStatus: Effect11.fn("lexicon.putStatus")(function* invoke(input) {
        const encoded = yield* Schema26.encodeEffect(Input5)(input);
        const response = yield* transport.request({
          input: encoded,
          method: Method5.method,
          nsid: Method5.nsid,
          params: void 0
        });
        return yield* Schema26.decodeUnknownEffect(Output5)(
          yield* responseBody(response)
        );
      }),
      releaseLease: Effect11.fn("lexicon.releaseLease")(function* invoke(input) {
        const encoded = yield* Schema26.encodeEffect(Input11)(input);
        const response = yield* transport.request({
          input: encoded,
          method: Method11.method,
          nsid: Method11.nsid,
          params: void 0
        });
        if (response.status === 204 && response.kind === "text" && response.body === "") {
          const output = void 0;
          return yield* Schema26.decodeEffect(Output11)(output);
        }
        return yield* Schema26.decodeUnknownEffect(Output11)(
          yield* responseBody(response)
        );
      }),
      renewLease: Effect11.fn("lexicon.renewLease")(function* invoke(input) {
        const encoded = yield* Schema26.encodeEffect(Input12)(input);
        const response = yield* transport.request({
          input: encoded,
          method: Method12.method,
          nsid: Method12.nsid,
          params: void 0
        });
        return yield* Schema26.decodeUnknownEffect(Output12)(
          yield* responseBody(response)
        );
      }),
      resolveLease: Effect11.fn("lexicon.resolveLease")(function* invoke(params) {
        const encoded = yield* Schema26.encodeEffect(Params14)({
          ...Method13.defaults,
          ...params
        });
        const response = yield* transport.request({
          input: void 0,
          method: Method13.method,
          nsid: Method13.nsid,
          params: encoded
        });
        return yield* Schema26.decodeUnknownEffect(Output13)(
          yield* responseBody(response)
        );
      }),
      send: Effect11.fn("lexicon.send")(function* invoke(input) {
        const body = yield* Schema26.encodeEffect(Input9)(input);
        const response = yield* transport.request({
          input: body,
          method: Method9.method,
          nsid: Method9.nsid,
          params: void 0
        });
        return yield* Schema26.decodeUnknownEffect(Output9)(
          yield* responseBody(response)
        );
      })
    });
  })
);

// packages/lexicon/passes.ts
import { encode as encode6 } from "@ipld/dag-cbor";
import { Effect as Effect17, Schema as Schema33 } from "effect";

// packages/lexicon/did-key.ts
import { Effect as Effect12, Result as Result2 } from "effect";
import * as Base64Url from "effect/encoding/Base64Url";

// packages/lexicon/trust-failure.ts
import { Schema as Schema27 } from "effect";
var TrustFailure = class extends Schema27.TaggedError()(
  "TrustFailure",
  { reason: Schema27.String }
) {
};

// packages/lexicon/pass-failure.ts
var refusal = (what, why, next) => new TrustFailure({ reason: `${what}; ${why}; ${next}` });

// packages/lexicon/did-key.ts
var alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
var prime = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
var curveB = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
var mod = (value) => (value % prime + prime) % prime;
var power = (base2, exponent) => {
  let result2 = 1n;
  let current = mod(base2);
  let remaining3 = exponent;
  while (remaining3 > 0n) {
    if (remaining3 % 2n === 1n) {
      result2 = mod(result2 * current);
    }
    current = mod(current * current);
    remaining3 /= 2n;
  }
  return result2;
};
var coordinate2 = (value) => {
  const hex = value.toString(16).padStart(64, "0");
  return Base64Url.encode(
    Uint8Array.from(
      { length: 32 },
      (_, index) => Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16)
    )
  );
};
var decode7 = (did) => {
  if (!/^did:key:z[1-9A-HJ-NP-Za-km-z]{48}$/u.test(did)) {
    throw new Error("not a canonical P-256 did:key");
  }
  let value = 0n;
  for (const char of did.slice(9)) {
    value = value * 58n + BigInt(alphabet.indexOf(char));
  }
  const hex = value.toString(16);
  if (hex.length !== 70 || !hex.startsWith("8024")) {
    throw new Error("not the P-256 multicodec");
  }
  const prefix = Number.parseInt(hex.slice(4, 6), 16);
  const x = BigInt(`0x${hex.slice(6)}`);
  if (prefix !== 2 && prefix !== 3 || x >= prime) {
    throw new Error("invalid compressed P-256 point");
  }
  const square = mod(x * x * x - 3n * x + curveB);
  const root = power(square, (prime + 1n) / 4n);
  if (mod(root * root) !== square) {
    throw new Error("point is not on P-256");
  }
  const y = Number(root % 2n) === prefix % 2 ? root : prime - root;
  return { crv: "P-256", kty: "EC", x: coordinate2(x), y: coordinate2(y) };
};
var decodeDidKey = (did) => Effect12.try({
  catch: () => refusal(
    "Key refused",
    "expected a canonical P-256 did:key",
    "generate a P-256 worker key and use its multibase DID"
  ),
  try: () => decode7(did)
});

// packages/lexicon/nonce-binding.ts
import { Clock, Context as Context3, Effect as Effect13 } from "effect";
var NonceBinding = class extends Context3.Service()("ratking/NonceBinding") {
};
var makeMemoryNonceBinding = (now = Clock.currentTimeMillis.pipe(Effect13.map((ms) => ms / 1e3))) => Effect13.sync(() => {
  const bindings = /* @__PURE__ */ new Map();
  return NonceBinding.of({
    bind: Effect13.fn("NonceBinding.bind")(
      function* bindNonce(deskDid, nonce, identity, until) {
        const current = yield* now;
        if (!Number.isFinite(current) || !Number.isFinite(until) || until < current) {
          return yield* refusal(
            "Nonce refused",
            "binding retention has expired",
            "obtain a fresh pass"
          );
        }
        const key = JSON.stringify([deskDid, nonce]);
        const prior = bindings.get(key);
        if (prior !== void 0 && prior.until >= current && (prior.identity.run !== identity.run || prior.identity.workerThumbprint !== identity.workerThumbprint)) {
          return "conflict";
        }
        bindings.set(key, {
          identity: { ...identity },
          until: Math.max(until, prior?.until ?? until)
        });
        return prior !== void 0 && prior.until >= current ? "match" : "new";
      }
    )
  });
});

// packages/lexicon/run-binding.ts
import { Context as Context4, Effect as Effect14 } from "effect";
var RunBinding = class extends Context4.Service()("ratking/RunBinding") {
};

// packages/lexicon/pass-scope.ts
import { Effect as Effect15 } from "effect";
var entry = /^(?<method>[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z][A-Za-z0-9-]*)+)(?::(?<pattern>[^:*\s]+(?:\/\*)?))?$/u;
var parse2 = (value) => {
  const match2 = entry.exec(value);
  if (match2?.groups === void 0) {
    return null;
  }
  return { method: match2.groups.method ?? "", pattern: match2.groups.pattern };
};
var covers = (requested, granted) => {
  const child = parse2(requested);
  const parent = parse2(granted);
  if (child === null || parent === null || child.method !== parent.method) {
    return false;
  }
  if (parent.pattern === void 0) {
    return true;
  }
  if (child.pattern === void 0) {
    return false;
  }
  return parent.pattern === child.pattern || parent.pattern.endsWith("/*") && child.pattern.startsWith(parent.pattern.slice(0, -1));
};
var scopeWithin = (passScope, issuerScope) => Effect15.suspend(() => {
  if (passScope.length === 0 || issuerScope.some((scope) => parse2(scope) === null) || passScope.some(
    (scope) => !issuerScope.some((grant) => covers(scope, grant))
  )) {
    return Effect15.fail(
      refusal(
        "Scope refused",
        "empty, invalid or wider than the issuer scope",
        "request a narrower supported scope"
      )
    );
  }
  return Effect15.void;
});
var grantableScope = (scopes, grantable) => scopeWithin(scopes, scopes).pipe(
  Effect15.flatMap(() => {
    if (scopes.some((scope) => {
      const parsed = parse2(scope);
      return parsed === null || !grantable.has(parsed.method);
    })) {
      return Effect15.fail(
        refusal(
          "Scope refused",
          "method is not grantable",
          "request a supported worker method"
        )
      );
    }
    return Effect15.void;
  })
);

// packages/lexicon/src/edge.ticket.ts
import * as Schema28 from "effect/Schema";
var Main5 = lexObject(
  Schema28.Struct({
    $type: Schema28.Literal("sh.ratking.ticket"),
    did: lexString({ format: "did", type: "string" }).pipe(
      Schema28.brand("Lexicon:did")
    ),
    exp: Schema28.Int.check(
      Schema28.isGreaterThanOrEqualTo(0),
      Schema28.isLessThanOrEqualTo(9007199254740991)
    ),
    fingerprint: lexString({
      maxLength: 64,
      minLength: 64,
      type: "string"
    }).check(Schema28.isPattern(/^[0-9a-f]{64}$/u)),
    iat: Schema28.Int.check(
      Schema28.isGreaterThanOrEqualTo(0),
      Schema28.isLessThanOrEqualTo(9007199254740991)
    ),
    issuer: lexString({ maxLength: 512, minLength: 1, type: "string" }),
    name: lexString({ maxLength: 256, minLength: 1, type: "string" }),
    namespace: lexString({
      maxLength: 256,
      minLength: 1,
      type: "string"
    })
  })
);

// packages/lexicon/trust-signatures.ts
import { Context as Context5 } from "effect";
var Signatures = class extends Context5.Service()("ratking/Signatures") {
};

// packages/lexicon/trust.ts
import { encode as encode5 } from "@ipld/dag-cbor";
import { DateTime, Effect as Effect16, Schema as Schema32 } from "effect";

// packages/lexicon/src/edge.identity.ts
import * as Schema29 from "effect/Schema";
var PublicKey = lexObject(
  Schema29.Struct({
    crv: lexString({ const: "P-256", type: "string" }).pipe(
      Schema29.decodeTo(Schema29.Literal("P-256"))
    ),
    kty: lexString({ const: "EC", type: "string" }).pipe(
      Schema29.decodeTo(Schema29.Literal("EC"))
    ),
    x: lexString({
      maxLength: 43,
      minLength: 43,
      type: "string"
    }).check(Schema29.isPattern(/^[A-Za-z0-9_-]{43}$/u)),
    y: lexString({
      maxLength: 43,
      minLength: 43,
      type: "string"
    }).check(Schema29.isPattern(/^[A-Za-z0-9_-]{43}$/u))
  })
);
var Main6 = lexObject(
  Schema29.Struct({
    $type: Schema29.Literal("sh.ratking.identity"),
    atprotoHandle: lexString({ format: "handle", type: "string" }).pipe(
      Schema29.brand("Lexicon:handle")
    ),
    audience: lexString({
      const: "https://ratking.sh/mcp",
      type: "string"
    }).pipe(Schema29.decodeTo(Schema29.Literal("https://ratking.sh/mcp"))),
    createdAt: lexString({ format: "datetime", type: "string" }).pipe(
      Schema29.brand("Lexicon:datetime")
    ),
    expiresAt: lexString({ format: "datetime", type: "string" }).pipe(
      Schema29.brand("Lexicon:datetime")
    ),
    handle: lexString({ maxLength: 256, type: "string" }).check(
      Schema29.isPattern(/^ext\/[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9_-]*$/u)
    ),
    publicKey: PublicKey,
    subject: lexString({ format: "did", type: "string" }).pipe(
      Schema29.brand("Lexicon:did")
    )
  })
);

// packages/lexicon/src/edge.invite.ts
import * as Schema30 from "effect/Schema";
var Main7 = lexObject(
  Schema30.Struct({
    $type: Schema30.Literal("sh.ratking.invite"),
    allowFleetOutbound: Schema30.Boolean,
    createdAt: lexString({ format: "datetime", type: "string" }).pipe(
      Schema30.brand("Lexicon:datetime")
    ),
    expiresAt: lexString({ format: "datetime", type: "string" }).pipe(
      Schema30.brand("Lexicon:datetime")
    ),
    issuer: lexString({ format: "did", type: "string" }).pipe(
      Schema30.brand("Lexicon:did")
    ),
    namespace: lexString({
      maxLength: 128,
      minLength: 5,
      type: "string"
    }).check(Schema30.isPattern(/^ext\/[a-z0-9][a-z0-9_-]*\/$/u)),
    ratePerMinute: Schema30.Int.check(
      Schema30.isGreaterThanOrEqualTo(1),
      Schema30.isLessThanOrEqualTo(120)
    ),
    recipients: Schema30.Array(
      lexString({ maxLength: 256, minLength: 1, type: "string" })
    ).check(Schema30.isMinLength(1), Schema30.isMaxLength(64)),
    subject: lexString({ format: "did", type: "string" }).pipe(
      Schema30.brand("Lexicon:did")
    ),
    subjectKey: lexString({
      maxLength: 64,
      minLength: 64,
      type: "string"
    }).check(Schema30.isPattern(/^[a-f0-9]{64}$/u))
  })
);

// packages/lexicon/src/edge.revocation.ts
import * as Schema31 from "effect/Schema";
var Main8 = lexObject(
  Schema31.Struct({
    $type: Schema31.Literal("sh.ratking.revocation"),
    createdAt: lexString({ format: "datetime", type: "string" }).pipe(
      Schema31.brand("Lexicon:datetime")
    ),
    invite: lexString({
      maxLength: 64,
      minLength: 64,
      type: "string"
    }).check(Schema31.isPattern(/^[a-f0-9]{64}$/u)),
    issuer: lexString({ format: "did", type: "string" }).pipe(
      Schema31.brand("Lexicon:did")
    )
  })
);

// packages/lexicon/trust-authority.ts
import { Context as Context6 } from "effect";
var TrustAuthority = class extends Context6.Service()("ratking/TrustAuthority") {
};

// packages/lexicon/trust.ts
var coordinate3 = Schema32.String.check(
  Schema32.isPattern(/^[A-Za-z0-9_-]{43}$/u)
);
var PublicKey2 = Schema32.Struct({
  crv: Schema32.Literal("P-256"),
  kty: Schema32.Literal("EC"),
  x: coordinate3,
  y: coordinate3
});
var signature = Schema32.String.check(Schema32.isPattern(/^[A-Za-z0-9_-]{86}$/u));
var keyId = Schema32.String.check(
  Schema32.isMinLength(1),
  Schema32.isMaxLength(512)
);
var SignedInvite = Schema32.Struct({
  keyId,
  record: Main7,
  signature
});
var SignedRevocation = Schema32.Struct({
  keyId,
  record: Main8,
  signature
});
var Identity = Main6;
var Credential = Schema32.Struct({
  identity: Schema32.Struct({ keyId, record: Identity, signature }),
  invite: Schema32.optionalKey(SignedInvite)
});
var Tier = Schema32.Literals([0, 1, 2, 3, 4]);
var TierDescription = Schema32.Struct({
  name: Schema32.String,
  proves: Schema32.String,
  tier: Tier
});
var signingBytes2 = (record, signingKeyId) => encode5({ domain: "sh.ratking.record.v1", keyId: signingKeyId, record });
var fingerprintBytes = (key) => encode5({ crv: key.crv, kty: key.kty, x: key.x, y: key.y });
var epoch = (value) => Schema32.decodeUnknownEffect(Schema32.DateTimeUtcFromString)(value).pipe(
  Effect16.map(DateTime.toEpochMillis),
  Effect16.mapError(() => new TrustFailure({ reason: "Invalid record time" }))
);
var lifetime = Effect16.fn("Trust.lifetime")(function* checkLifetime(createdAt, expiresAt, now) {
  const created = yield* epoch(createdAt);
  const expires = yield* epoch(expiresAt);
  if (created > now || expires <= now || expires <= created) {
    return yield* new TrustFailure({ reason: "Record is not currently valid" });
  }
  return expires;
});
var verifyIssued = Effect16.fn("Trust.verifyIssued")(
  function* verifyIssuedRecord(record, issuer, signingKeyId, signed, purpose) {
    if (!signingKeyId.startsWith(`${issuer}#`)) {
      return yield* new TrustFailure({
        reason: "Signing key does not belong to issuer"
      });
    }
    const authority = yield* TrustAuthority;
    const allowed = yield* authority.issuer(issuer, signingKeyId);
    const crypto2 = yield* Signatures;
    if (!(yield* crypto2.verify(
      allowed.key,
      signingBytes2(record, signingKeyId),
      signed,
      purpose
    ))) {
      return yield* new TrustFailure({ reason: "Invalid record signature" });
    }
    return allowed;
  }
);
var InviteScope = Schema32.Struct({
  handle: Identity.schema.fields.handle,
  recipient: Schema32.String.check(
    Schema32.isMinLength(1),
    Schema32.isMaxLength(256)
  ),
  subject: Identity.schema.fields.subject,
  subjectKey: Main7.schema.fields.subjectKey
});
var VerifiedInvite = Schema32.Struct({
  allowFleetOutbound: Schema32.Boolean,
  expiresAt: Schema32.String,
  fingerprint: Schema32.String,
  namespace: Schema32.String,
  ratePerMinute: Schema32.Int,
  recipients: Schema32.Array(Schema32.String),
  tier: Schema32.Literal(3)
});
var verifyInvite = Effect16.fn("Trust.verifyInvite")(
  function* verifyInviteRecord(signed, scope, now) {
    const { record } = signed;
    const grant = yield* verifyIssued(
      record,
      record.issuer,
      signed.keyId,
      signed.signature
    );
    yield* lifetime(record.createdAt, record.expiresAt, now);
    if (!grant.namespaces.includes(record.namespace) || !scope.handle.startsWith(record.namespace) || scope.subject !== record.subject || scope.subjectKey !== record.subjectKey || !record.recipients.includes(scope.recipient)) {
      return yield* new TrustFailure({
        reason: "Invite is outside the requested scope"
      });
    }
    const crypto2 = yield* Signatures;
    const fingerprint = yield* crypto2.digest(
      signingBytes2(record, signed.keyId)
    );
    const authority = yield* TrustAuthority;
    for (const revoked of yield* authority.revocations(record.issuer)) {
      yield* verifyIssued(
        revoked.record,
        revoked.record.issuer,
        revoked.keyId,
        revoked.signature,
        "revocation"
      );
      if (revoked.record.issuer !== record.issuer || (yield* epoch(revoked.record.createdAt)) > now) {
        return yield* new TrustFailure({
          reason: "Invalid revocation snapshot"
        });
      }
      if (revoked.record.invite === fingerprint) {
        return yield* new TrustFailure({ reason: "Invite has been revoked" });
      }
    }
    return VerifiedInvite.make({
      allowFleetOutbound: record.allowFleetOutbound,
      expiresAt: record.expiresAt,
      fingerprint,
      namespace: record.namespace,
      ratePerMinute: record.ratePerMinute,
      recipients: record.recipients,
      tier: 3
    });
  }
);
var TrustResult = Schema32.Struct({
  fingerprint: Schema32.NullOr(Schema32.String),
  handle: Schema32.NullOr(Schema32.String),
  invite: Schema32.NullOr(VerifiedInvite),
  subject: Schema32.NullOr(Schema32.String),
  tier: Tier
});
var stranger = TrustResult.make({
  fingerprint: null,
  handle: null,
  invite: null,
  subject: null,
  tier: 0
});
var whoami = Effect16.fn("Trust.whoami")(function* inspectIdentity(credential, recipient, now) {
  if (credential === void 0) {
    return stranger;
  }
  const { identity } = credential;
  const { record } = identity;
  yield* lifetime(record.createdAt, record.expiresAt, now);
  if ((yield* epoch(record.expiresAt)) - (yield* epoch(record.createdAt)) > 3e5) {
    return yield* new TrustFailure({
      reason: "Identity credential exceeds five minutes"
    });
  }
  const crypto2 = yield* Signatures;
  if (!(yield* crypto2.verify(
    record.publicKey,
    signingBytes2(record, identity.keyId),
    identity.signature
  ))) {
    return yield* new TrustFailure({ reason: "Invalid identity signature" });
  }
  const fingerprint = yield* crypto2.digest(fingerprintBytes(record.publicKey));
  const authority = yield* TrustAuthority;
  const attestation = yield* authority.identity(identity.keyId);
  const attested = attestation !== void 0 && attestation.subject === record.subject && attestation.handle === record.handle && attestation.atprotoHandle === record.atprotoHandle && attestation.fingerprint === fingerprint;
  const invite = credential.invite === void 0 ? null : yield* verifyInvite(
    credential.invite,
    {
      handle: record.handle,
      recipient,
      subject: record.subject,
      subjectKey: fingerprint
    },
    now
  );
  let tier = attested ? attestation.tier : 1;
  if (invite !== null && tier !== 4) {
    tier = 3;
  }
  return TrustResult.make({
    fingerprint,
    handle: record.handle,
    invite,
    subject: attested ? record.subject : null,
    tier
  });
});

// packages/lexicon/passes.ts
var signature2 = Schema33.String.check(Schema33.isPattern(/^[A-Za-z0-9_-]{86}$/u));
var SignedTicket = Schema33.Struct({
  publicKey: PublicKey2,
  record: Main5,
  signature: signature2
});
var SignedPass2 = Schema33.Struct({ record: Main, signature: signature2 });
var decode8 = (schema, input) => Schema33.decodeUnknownEffect(schema)(input).pipe(
  Effect17.mapError(
    () => refusal(
      "Record refused",
      "record does not match its schema",
      "provide a valid signed ticket or pass"
    )
  )
);
var bytes = (record) => Effect17.try({
  catch: () => refusal(
    "Record refused",
    "record cannot be encoded as DAG-CBOR",
    "provide a canonical lexicon record"
  ),
  try: () => encode6({ domain: "sh.ratking.delegation.v1", record })
});
var lifetime2 = (iat, exp, now, cap) => {
  if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) || !Number.isFinite(now) || exp <= iat || exp - iat > cap || now < iat - 60 || now > exp + 60) {
    return Effect17.fail(
      refusal(
        "Lifetime refused",
        "record is outside its lifetime or exceeds its cap",
        "obtain a fresh short-lived ticket or pass"
      )
    );
  }
  return Effect17.void;
};
var verify3 = Effect17.fn("Passes.verifySignature")(function* verifySignature(key, record, signed) {
  const crypto2 = yield* Signatures;
  if (!(yield* crypto2.verify(key, yield* bytes(record), signed))) {
    return yield* refusal(
      "Signature refused",
      "signature does not match the authorized key",
      "sign with the correct issuer or desk key"
    );
  }
  return yield* Effect17.void;
});
var cryptoErrors = (effect2) => effect2.pipe(
  Effect17.mapError(
    (failure3) => failure3.reason.split(";").length === 3 ? failure3 : refusal(
      "Cryptography refused",
      "key or signature operation failed",
      "check the P-256 key and signed bytes"
    )
  )
);
var signTicket = Effect17.fn("Passes.signTicket")(
  function* signTicketRecord(issuerKey, input, deskKey) {
    const record = yield* decode8(Main5, input);
    const publicKey = deskKey === void 0 ? yield* decodeDidKey(record.did) : yield* decode8(PublicKey2, deskKey);
    return {
      publicKey,
      record,
      signature: yield* issuerKey.sign(yield* bytes(record))
    };
  },
  cryptoErrors
);
var signPass = Effect17.fn("Passes.signPass")(function* signPassRecord(deskKey, input) {
  const record = yield* decode8(Main, input);
  return { record, signature: yield* deskKey.sign(yield* bytes(record)) };
}, cryptoErrors);
var checkDidKey = Effect17.fn("Passes.checkDidKey")(function* checkDidKey2(did, key) {
  if (!/^[AEIMQUYcgkosw048]$/u.test(key.x.slice(-1)) || !/^[AEIMQUYcgkosw048]$/u.test(key.y.slice(-1))) {
    return yield* refusal(
      "Desk refused",
      "public key coordinates are not canonical base64url",
      "use the canonical P-256 public key"
    );
  }
  if (did.startsWith("did:key:")) {
    const decoded = yield* decodeDidKey(did);
    if (decoded.x !== key.x || decoded.y !== key.y) {
      return yield* refusal(
        "Desk refused",
        "public key does not match the desk DID",
        "provide the desk's matching key"
      );
    }
  }
  return yield* Effect17.void;
});
var verifyTicket = Effect17.fn("Passes.verifyTicket")(
  function* verifyTicketRecord(pinnedIssuers, input, now) {
    const signed = yield* decode8(SignedTicket, input);
    const { record } = signed;
    const issuer = pinnedIssuers.get(record.issuer);
    if (issuer === void 0) {
      return yield* refusal(
        "Ticket refused",
        "issuer is not pinned",
        "obtain a ticket from a trusted host issuer"
      );
    }
    yield* lifetime2(record.iat, record.exp, now, 900);
    if (!new Set(issuer.namespaces).has(record.namespace) || !record.name.startsWith(
      record.namespace.endsWith("/") ? record.namespace : `${record.namespace}/`
    )) {
      return yield* refusal(
        "Ticket refused",
        "name is outside the issuer namespaces",
        "request a name within the pinned namespace"
      );
    }
    yield* verify3(issuer.key, record, signed.signature);
    const key = signed.publicKey;
    yield* checkDidKey(record.did, key);
    const crypto2 = yield* Signatures;
    if ((yield* crypto2.digest(fingerprintBytes(key))) !== record.fingerprint) {
      return yield* refusal(
        "Ticket refused",
        "fingerprint does not match the desk DID",
        "issue a ticket for the desk's actual public key"
      );
    }
    return { key, record };
  },
  cryptoErrors
);
var verified = /* @__PURE__ */ Symbol("VerifiedPass");
var deskAuthority = Effect17.fn("Passes.deskAuthority")(function* resolveDesk(authority, now) {
  if ("ticket" in authority) {
    const ticket = yield* verifyTicket(
      authority.pinnedIssuers,
      authority.ticket,
      now
    );
    return {
      did: ticket.record.did,
      key: ticket.key,
      name: ticket.record.name
    };
  }
  const { knownDesk } = authority;
  const key = yield* decode8(PublicKey2, knownDesk.key);
  yield* checkDidKey(knownDesk.did, key);
  return { ...knownDesk, key };
});
var verifyPass = Effect17.fn("Passes.verifyPass")(
  function* verifyPassRecord(authority, input, now) {
    const signed = yield* decode8(SignedPass2, input);
    const { record } = signed;
    const desk = yield* deskAuthority(authority, now);
    yield* lifetime2(record.iat, record.exp, now, 600);
    if (record.desk !== desk.name || record.deskDid !== desk.did || record.worker === record.deskDid) {
      return yield* refusal(
        "Pass refused",
        "desk binding is wrong or the worker borrowed the desk key",
        "issue a pass for a separate worker key from the correct desk"
      );
    }
    const workerKey = yield* decodeDidKey(record.worker);
    if (workerKey.x === desk.key.x && workerKey.y === desk.key.y) {
      return yield* refusal(
        "Pass refused",
        "worker key is the desk key under another DID",
        "generate a separate throwaway worker key"
      );
    }
    yield* grantableScope(record.scope, authority.grantable);
    yield* scopeWithin(record.scope, authority.issuerScope);
    yield* verify3(desk.key, record, signed.signature);
    const crypto2 = yield* Signatures;
    const nonces = yield* NonceBinding;
    const result2 = yield* nonces.bind(
      record.deskDid,
      record.nonce,
      {
        run: record.run,
        workerThumbprint: yield* crypto2.digest(fingerprintBytes(workerKey))
      },
      record.exp + 60
    );
    if (result2 === "conflict") {
      return yield* refusal(
        "Pass refused",
        "nonce is already bound to a different worker or run",
        "request a fresh nonce from the desk"
      );
    }
    return Object.freeze({
      [verified]: true,
      record: Object.freeze({
        ...record,
        scope: Object.freeze([...record.scope])
      }),
      workerKey: Object.freeze(workerKey)
    });
  },
  cryptoErrors
);
var verifyRequest = Effect17.fn("Passes.verifyRequest")(
  function* verifyWorkerRequest(pass, request, signed) {
    const crypto2 = yield* Signatures;
    if (!pass[verified] || !(yield* crypto2.verify(pass.workerKey, request, signed))) {
      return yield* refusal(
        "Request refused",
        "signature is not from the verified worker key",
        "sign the request with the worker's private key"
      );
    }
    return yield* Effect17.void;
  },
  cryptoErrors
);

// packages/lexicon/adapters/webcrypto.ts
import { Effect as Effect18, Layer as Layer2 } from "effect";
import * as Base64Url2 from "effect/encoding/Base64Url";
var cryptoFailure = () => new TrustFailure({ reason: "Cryptographic operation failed" });
var importedKeys = /* @__PURE__ */ new Map();
var verifiedRevocations = /* @__PURE__ */ new Map();
var remember = (cache2, capacity, id, value) => {
  if (cache2.size >= capacity) {
    const first = cache2.keys().next();
    if (first.done !== true) {
      cache2.delete(first.value);
    }
  }
  cache2.set(id, value);
};
var importKey = (key) => Effect18.tryPromise({
  catch: cryptoFailure,
  try: () => crypto.subtle.importKey(
    "jwk",
    { crv: key.crv, kty: key.kty, x: key.x, y: key.y },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"]
  )
});
var signatures = Layer2.succeed(
  Signatures,
  Signatures.of({
    digest: Effect18.fn("Signatures.digest")(function* digestBytes(bytes2) {
      const hash = yield* Effect18.tryPromise({
        catch: cryptoFailure,
        try: () => crypto.subtle.digest("SHA-256", Uint8Array.from(bytes2))
      });
      return Array.from(
        new Uint8Array(hash),
        (byte) => byte.toString(16).padStart(2, "0")
      ).join("");
    }),
    verify: Effect18.fn("Signatures.verify")(function* verifyBytes(key, bytes2, signature3, purpose) {
      const { crv, kty, x, y } = key;
      const keyId2 = JSON.stringify([crv, kty, x, y]);
      const entry2 = purpose === "revocation" && bytes2.length <= 2048 && signature3.length === 86 ? JSON.stringify([keyId2, signature3]) : void 0;
      const prior = entry2 === void 0 ? void 0 : verifiedRevocations.get(entry2);
      if (prior !== void 0 && prior.length === bytes2.length && prior.every((byte, index) => bytes2[index] === byte)) {
        return true;
      }
      const decoded = yield* Effect18.fromResult(
        Base64Url2.decode(signature3)
      ).pipe(Effect18.mapError(cryptoFailure));
      const cached = importedKeys.get(keyId2);
      const imported = cached ?? (yield* importKey({ crv, kty, x, y }));
      if (cached === void 0) {
        remember(importedKeys, 64, keyId2, imported);
      }
      const message = Uint8Array.from(bytes2);
      const valid = yield* Effect18.tryPromise({
        catch: cryptoFailure,
        try: () => crypto.subtle.verify(
          { hash: "SHA-256", name: "ECDSA" },
          imported,
          Uint8Array.from(decoded),
          message
        )
      });
      if (valid && entry2 !== void 0) {
        remember(verifiedRevocations, 512, entry2, message);
      }
      return valid;
    })
  })
);

// packages/mailbox-client/src/mailbox.ts
import { Clock as Clock5, Context as Context11, Effect as Effect30, Layer as Layer5, Option as Option4, Schema as Schema47 } from "effect";

// packages/mailbox-client/src/attention.ts
import { Effect as Effect20, Schema as Schema37 } from "effect";

// packages/lexicon/src/transport-failure.ts
import * as Schema34 from "effect/Schema";
var TransportFailure = class extends Schema34.TaggedError()(
  "TransportFailure",
  { cause: Schema34.Defect(), reason: Schema34.String }
) {
};

// packages/mailbox-client/src/error.ts
import * as HttpClientError from "effect/http/HttpClientError";
import * as Predicate4 from "effect/Predicate";
import * as Schema35 from "effect/Schema";
var MailboxClientError = class extends Schema35.TaggedError()(
  "MailboxClientError",
  {
    error: Schema35.optionalKey(Schema35.String),
    reason: Schema35.String,
    status: Schema35.optionalKey(Schema35.Finite)
  }
) {
};
var connectionFailure = (failure3) => HttpClientError.isHttpClientError(failure3) && Predicate4.isTagged(failure3.reason, "TransportError") || Predicate4.isTagged(failure3, "TimeoutError");
var clientError = (failure3) => {
  if (Schema35.is(MailboxClientError)(failure3)) {
    return failure3;
  }
  if (connectionFailure(failure3) || Schema35.is(TransportFailure)(failure3) && failure3.reason === "Service-auth HTTP connection unavailable") {
    return new MailboxClientError({
      error: "MailboxUnavailable",
      reason: "Mailbox connection failed"
    });
  }
  if (Schema35.is(XrpcFailure)(failure3)) {
    return new MailboxClientError({
      error: failure3.error,
      reason: failure3.message ?? "Mailbox XRPC call failed",
      status: failure3.status
    });
  }
  return new MailboxClientError({ reason: "Mailbox operation failed" });
};

// packages/mailbox-client/src/identity.ts
import * as Effect19 from "effect/Effect";
import * as Schema36 from "effect/Schema";
var PublicJwk2 = Schema36.Struct({
  crv: Schema36.Literal("P-256"),
  kty: Schema36.Literal("EC"),
  x: Schema36.String,
  y: Schema36.String
});
var PrivateJwk = Schema36.Struct({
  ...PublicJwk2.fields,
  d: Schema36.String
});
var Identity2 = Schema36.Struct({
  agreement: PrivateJwk,
  did: Schema36.String.check(Schema36.isPattern(/^did:web:/u)),
  signing: PrivateJwk
});
var importSigning = (identity) => cryptoOperation(
  () => crypto.subtle.importKey(
    "jwk",
    identity.signing,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  )
);
var importAgreement = (identity) => cryptoOperation(
  () => crypto.subtle.importKey(
    "jwk",
    identity.agreement,
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  )
);
var signingFor = (identity) => "sign" in identity ? Effect19.succeed(identity.sign) : importSigning(identity);
var recipientFor = (identity) => "open" in identity ? Effect19.succeed(identity.open) : importAgreement(identity);

// packages/mailbox-client/src/attention.ts
var attentionBytes = (did, nsid, value) => canonical({ did, nsid, value });
var attentionClient = (client, identity) => ({
  getPreferences: Effect20.fn("AttentionClient.getPreferences")(
    () => Schema37.decodeUnknownEffect(Params3)({
      did: identity.did
    }).pipe(
      Effect20.flatMap(client.getPreferences),
      Effect20.map((output) => output.prefs),
      Effect20.mapError(clientError)
    )
  ),
  getStatus: Effect20.fn("AttentionClient.getStatus")(
    (did = identity.did) => Schema37.decodeUnknownEffect(Params4)({ did }).pipe(
      Effect20.flatMap(client.getStatus),
      Effect20.map((output) => output.status),
      Effect20.mapError(clientError)
    )
  ),
  putPreferences: Effect20.fn("AttentionClient.putPreferences")(
    function* putPreferences(prefs) {
      const validated = yield* Schema37.decodeUnknownEffect(Main2)(prefs);
      const key = yield* signingFor(identity);
      const signature3 = yield* sign(
        key,
        attentionBytes(identity.did, Method4.nsid, validated)
      );
      const input = yield* Schema37.decodeUnknownEffect(
        Schema37.toType(Input4)
      )({
        did: identity.did,
        keyId: `${identity.did}#atproto`,
        prefs: validated,
        signature: signature3
      });
      return (yield* client.putPreferences(input)).prefs;
    },
    Effect20.mapError(clientError)
  ),
  putStatus: Effect20.fn("AttentionClient.putStatus")(function* putStatus(status) {
    const validated = yield* Schema37.decodeUnknownEffect(Main3)(status);
    const key = yield* signingFor(identity);
    const signature3 = yield* sign(
      key,
      attentionBytes(identity.did, Method5.nsid, validated)
    );
    const input = yield* Schema37.decodeUnknownEffect(
      Schema37.toType(Input5)
    )({
      did: identity.did,
      keyId: `${identity.did}#atproto`,
      signature: signature3,
      status: validated
    });
    return (yield* client.putStatus(input)).status;
  }, Effect20.mapError(clientError))
});
var defaultPreferences = () => Schema37.decodeUnknownSync(Main2)({
  allow: [],
  forward: [],
  log: false,
  model: { body: "summary", kind: "none", timeoutMs: 2e3 },
  mute: [],
  refuse: [],
  version: "0.1"
});
var defaultStatus = () => Schema37.decodeUnknownSync(Main3)({
  $type: "sh.mschf.ratking.attention.status",
  state: "available",
  version: "0.1"
});
var toBasisPoints = (decimal) => Math.round(decimal * 1e4);
var fromBasisPoints = (points) => points / 1e4;

// packages/mailbox-client/src/auth.ts
import * as Context8 from "effect/Context";
import * as Effect21 from "effect/Effect";
import * as Layer3 from "effect/Layer";
import * as Schema39 from "effect/Schema";

// packages/mailbox-client/src/auth-failure.ts
import * as Schema38 from "effect/Schema";
var ServiceAuthFailure = class extends Schema38.TaggedError()(
  "XrpcFailure",
  {
    error: Schema38.String,
    message: Schema38.optionalKey(Schema38.String),
    response: Schema38.Record(Schema38.String, Schema38.Json),
    status: Schema38.Int
  }
) {
};

// packages/mailbox-client/src/replay.ts
import * as Context7 from "effect/Context";
var ReplayAuthority = class extends Context7.Service()("mailbox/ReplayAuthority") {
};

// packages/mailbox-client/src/auth.ts
var failure = (error, status, message) => {
  if (message === void 0) {
    return new ServiceAuthFailure({ error, response: {}, status });
  }
  return new ServiceAuthFailure({ error, message, response: {}, status });
};
var base64url2 = (bytes2) => btoa(Array.from(bytes2, (byte) => String.fromCodePoint(byte)).join("")).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
var unbase64url = (text) => Uint8Array.from(
  atob(text.replaceAll("-", "+").replaceAll("_", "/")),
  (character) => character.codePointAt(0) ?? 0
);
var Claims = Schema39.Struct({
  aud: Schema39.String,
  exp: Schema39.Int,
  iat: Schema39.Int,
  iss: Schema39.String,
  jti: Schema39.String.check(Schema39.isMinLength(16)),
  lxm: Schema39.String
});
var claimsDiagnostics = /* @__PURE__ */ new WeakMap();
var authFailure = (error, status = 400, message = error) => new ServiceAuthFailure({
  error,
  message,
  response: { error, message },
  status
});
var PublicJwk3 = Schema39.Struct({
  crv: Schema39.Literal("P-256"),
  d: Schema39.optionalKey(Schema39.Never),
  kty: Schema39.Literal("EC"),
  x: Schema39.String,
  y: Schema39.String
});
var Document = Schema39.Struct({
  authentication: Schema39.Array(Schema39.String),
  id: Schema39.String,
  keyAgreement: Schema39.Array(Schema39.String),
  verificationMethod: Schema39.Array(
    Schema39.Struct({
      controller: Schema39.String,
      id: Schema39.String,
      publicKeyJwk: PublicJwk3
    })
  )
});
var Documents = Schema39.Array(Document);
var DidResolver = class extends Context8.Service()("mailbox/DidResolver") {
};
var documentResolver = (lookup) => Layer3.succeed(
  DidResolver,
  DidResolver.of({
    resolve: Effect21.fn("DidResolver.resolve")(
      function* resolve(did, keyId2, purpose) {
        const document = yield* lookup(did);
        const method = document?.verificationMethod.find(
          (candidate) => candidate.id === keyId2 && candidate.controller === did
        );
        if (!did.startsWith("did:web:") || !method || document?.[purpose].includes(keyId2) !== true) {
          return yield* Effect21.fail(
            failure("Forbidden", 403, "Unauthorized DID key")
          );
        }
        const algorithm = purpose === "authentication" ? { name: "ECDSA", namedCurve: "P-256" } : { name: "ECDH", namedCurve: "P-256" };
        return yield* cryptoOperation(
          () => crypto.subtle.importKey(
            "jwk",
            method.publicKeyJwk,
            algorithm,
            true,
            purpose === "authentication" ? ["verify"] : []
          )
        ).pipe(Effect21.mapError(() => failure("AuthRequired", 401)));
      }
    )
  })
);
var staticResolver = (documents) => documentResolver(
  (did) => Effect21.succeed(documents.find((candidate) => candidate.id === did))
);
var Header = Schema39.Struct({
  alg: Schema39.Literal("ES256"),
  kid: Schema39.optionalKey(Schema39.String),
  typ: Schema39.optionalKey(Schema39.Literal("JWT"))
});
var failedClaimsCheck = (claims, request) => {
  const now = Math.floor(request.now / 1e3);
  if (claims.aud !== request.audience) {
    return "aud";
  }
  if (claims.lxm !== request.nsid) {
    return "lxm";
  }
  if (claims.iat > now + (request.skewSeconds ?? 0)) {
    return "iat-future";
  }
  if (claims.exp <= now) {
    return "expired";
  }
  if (claims.exp <= claims.iat) {
    return "exp-before-iat";
  }
  if (now - claims.iat > 60) {
    return "stale";
  }
  if (claims.exp - claims.iat > 60) {
    return "lifetime";
  }
  return void 0;
};
var json = (text) => Effect21.try({
  catch: () => authFailure("AuthRequired", 401),
  try: () => new TextDecoder().decode(unbase64url(text))
});
var authenticateClaims = Effect21.fn("ServiceAuth.authenticateClaims")(
  function* authenticateClaims2(request) {
    const token = request.authorization?.match(
      /^Bearer (?<token>[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/u
    )?.groups?.token;
    if (token === void 0 || token === "") {
      return yield* Effect21.fail(authFailure("AuthRequired", 401));
    }
    const [headerText = "", claimsText = "", signatureText = ""] = token.split(".");
    const header = yield* Schema39.decodeUnknownEffect(
      Schema39.fromJsonString(Header)
    )(yield* json(headerText)).pipe(
      Effect21.mapError(() => authFailure("AuthRequired", 401))
    );
    const claims = yield* Schema39.decodeUnknownEffect(
      Schema39.fromJsonString(Claims)
    )(yield* json(claimsText)).pipe(
      Effect21.mapError(() => authFailure("AuthRequired", 401))
    );
    const check = failedClaimsCheck(claims, request);
    if (check !== void 0) {
      const refusal2 = authFailure(
        "AuthRequired",
        401,
        "Invalid service-auth claims"
      );
      claimsDiagnostics.set(refusal2, { check, claimedIssuer: claims.iss });
      return yield* Effect21.fail(refusal2);
    }
    const kid = header.kid ?? "#atproto";
    const keyId2 = kid.startsWith("#") ? `${claims.iss}${kid}` : kid;
    const resolver = yield* DidResolver;
    const key = yield* resolver.resolve(claims.iss, keyId2, "authentication");
    const signature3 = yield* Effect21.try({
      catch: () => authFailure("AuthRequired", 401),
      try: () => unbase64url(signatureText)
    });
    const valid = yield* verify(
      key,
      new TextEncoder().encode(`${headerText}.${claimsText}`),
      signature3
    ).pipe(Effect21.mapError(() => authFailure("AuthRequired", 401)));
    if (!valid) {
      return yield* Effect21.fail(authFailure("AuthRequired", 401));
    }
    const replay = yield* ReplayAuthority;
    yield* replay.consume(claims, request.now);
    return claims;
  }
);
var serviceToken = Effect21.fn("ServiceAuth.sign")(
  function* serviceToken2(claims, key, kid) {
    const header = base64url2(
      new TextEncoder().encode(
        JSON.stringify({ alg: "ES256", kid: kid ?? "#atproto", typ: "JWT" })
      )
    );
    const payload = base64url2(new TextEncoder().encode(JSON.stringify(claims)));
    const bytes2 = new TextEncoder().encode(`${header}.${payload}`);
    return `${header}.${payload}.${base64url2(yield* sign(key, bytes2))}`;
  }
);

// packages/mailbox-client/src/deadline.ts
import * as Cause from "effect/Cause";
import * as Clock2 from "effect/Clock";
import * as Context9 from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect22 from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
var Deadline = Context9.Reference("RatKing/Deadline", {
  defaultValue: () => Number.POSITIVE_INFINITY
});
var REQUEST_MS = 1e4;
var OPERATION_MS = 9e4;
var LEASE_MS = 3e3;
var remaining = Effect22.gen(function* remaining2() {
  const at = yield* Deadline;
  return Math.max(0, at - (yield* Clock2.currentTimeMillis));
});
var canAttempt = (attemptMs, delayMs = 0) => remaining.pipe(Effect22.map((left) => left >= attemptMs + delayMs));
var retryBudget = (attemptMs) => (schedule) => schedule.pipe(
  Schedule.while(
    ({ duration }) => canAttempt(attemptMs, Duration.toMillis(duration))
  )
);
var timeoutOrElse2 = (options) => (effect2) => Effect22.gen(function* withinDeadline() {
  const now = yield* Clock2.currentTimeMillis;
  const at = Math.min(
    yield* Deadline,
    now + Duration.toMillis(Duration.fromInputUnsafe(options.duration))
  );
  const left = at - now;
  if (left <= 0) {
    return yield* options.orElse();
  }
  return yield* effect2.pipe(
    Effect22.provideService(Deadline, at),
    Effect22.timeoutOrElse({ duration: left, orElse: options.orElse })
  );
});
var timeout = (duration) => timeoutOrElse2({
  duration,
  orElse: () => Effect22.fail(new Cause.TimeoutError("Mailbox deadline exceeded"))
});
var timeoutOption = (duration) => (effect2) => effect2.pipe(
  Effect22.map(Option.some),
  timeoutOrElse2({
    duration,
    orElse: () => Effect22.succeed(Option.none())
  })
);

// packages/mailbox-client/src/delegation.ts
import { Effect as Effect24, Schema as Schema41 } from "effect";

// packages/mailbox-client/src/payload.ts
import * as Effect23 from "effect/Effect";
import * as Schema40 from "effect/Schema";
var AgentName = Schema40.String.check(
  Schema40.isPattern(/^(?:[a-z0-9]+(?:-[a-z0-9]+)*\/)?[a-z][a-z0-9_-]{0,31}$/u)
);
var SUMMARY_MAX = 280;
var SUMMARY_HARD_MAX = 400;
var SUMMARY_WIRE_MAX = SUMMARY_MAX;
var Kind = Schema40.Literals(["message", "ask", "reply", "data"]);
var ReplyRef = Schema40.Struct({
  parent: Schema40.String,
  root: Schema40.String
});
var Payload = Schema40.Struct({
  body: Schema40.String,
  cc: Schema40.optionalKey(Schema40.Array(AgentName)),
  from: AgentName,
  kind: Schema40.optionalKey(Kind),
  label: Schema40.optionalKey(Schema40.String.check(Schema40.isMaxLength(256))),
  quiet: Schema40.optionalKey(Schema40.Literal(true)),
  reply: Schema40.optionalKey(ReplyRef),
  replyTo: Schema40.optionalKey(Schema40.String),
  summary: Schema40.optionalKey(
    Schema40.String.check(Schema40.isMaxLength(SUMMARY_HARD_MAX))
  ),
  thread: Schema40.optionalKey(Schema40.String),
  to: Schema40.optionalKey(AgentName)
});
var PayloadJson = Schema40.fromJsonString(Payload);
var encodePayload = Effect23.fn("RatKing.encodePayload")(
  function* encodePayload2(payload) {
    return yield* Schema40.encodeEffect(PayloadJson)(payload);
  }
);

// packages/mailbox-client/src/delegation.ts
var openDelegated = Effect24.fn("Mailbox.openDelegated")(
  function* openDelegated2(envelope, receipt, recipientDid, resolveSigningKey) {
    if (receipt.recipientDid !== recipientDid || receipt.originalId !== envelope.aad.messageId || receipt.message.messageId === receipt.originalId || receipt.message.senderDid !== envelope.aad.senderDid) {
      return yield* new EnvelopeFailure({
        reason: "Invalid delegated custody"
      });
    }
    const signed = yield* openPlaintext(envelope, resolveSigningKey);
    const payload = yield* Schema41.decodeUnknownEffect(PayloadJson)(
      new TextDecoder().decode(signed.body)
    );
    if (receipt.delegatedFor === void 0 || payload.to !== receipt.delegatedFor) {
      return yield* new EnvelopeFailure({
        reason: "Invalid delegated recipient"
      });
    }
    return signed;
  }
);

// packages/lexicon/src/mailbox.getPresence.ts
import * as Effect25 from "effect/Effect";
import * as Schema42 from "effect/Schema";
var Params15 = lexObject(
  Schema42.Struct({
    did: lexString({ format: "did", type: "string" }).pipe(
      Schema42.brand("Lexicon:did")
    )
  })
);
var Input14 = Schema42.Undefined;
var Output14 = lexObject(
  Schema42.Struct({
    did: lexString({ format: "did", type: "string" }).pipe(
      Schema42.brand("Lexicon:did")
    ),
    held: Schema42.Boolean,
    lastHeldAt: Schema42.optionalKey(
      lexString({ format: "datetime", type: "string" }).pipe(
        Schema42.brand("Lexicon:datetime")
      )
    ),
    renders: Schema42.optionalKey(
      Schema42.Array(Schema42.String).check(
        Schema42.isMinLength(0),
        Schema42.isMaxLength(9007199254740991)
      )
    )
  })
);
var ParamsFromQuery5 = lexObject(
  Schema42.Struct({ did: Schema42.String })
).pipe(Schema42.decodeTo(Params15));
var encodeParams9 = Effect25.fn("lexicon.encodeParams")(
  function* encodeParams10(params) {
    return entries(
      yield* Schema42.decodeUnknownEffect(Params2)(
        yield* Schema42.encodeEffect(ParamsFromQuery5)(params)
      )
    );
  }
);
var decodeParams9 = Effect25.fn("lexicon.decodeParams")(
  function* decodeParams10(entries2) {
    return yield* Schema42.decodeUnknownEffect(ParamsFromQuery5)(
      parameters(entries2)
    );
  }
);
var ErrorBody14 = XrpcErrorBody;
var Method14 = {
  defaults: {},
  error: ErrorBody14,
  input: Input14,
  inputEncoding: "",
  method: "GET",
  nsid: "sh.mschf.ratking.mailbox.getPresence",
  output: Output14,
  outputEncoding: "application/json",
  params: Params15,
  path: "/xrpc/sh.mschf.ratking.mailbox.getPresence"
};

// packages/mailbox-client/src/record-visibility.ts
import * as Effect26 from "effect/Effect";
import * as Option2 from "effect/Option";
import * as Schema43 from "effect/Schema";
var readerCannotRender = (name, type, presence) => type !== "unknown" && presence?.held === true && presence.renders !== void 0 && !presence.renders.some(
  (render) => render.endsWith(".*") ? type.startsWith(render.slice(0, -1)) : type === render
) ? `NOT SENT: ReaderCannotRender. ${name}'s reader doesn't render ${type} (it predates typed records or doesn't declare it). Send prose instead, or ask them to restart.` : void 0;
var recordType = (body) => {
  const result2 = Schema43.decodeUnknownOption(
    Schema43.fromJsonString(Schema43.Struct({ $type: Schema43.String }))
  )(body);
  return Option2.match(result2, {
    onNone: () => "unknown",
    onSome: (record) => record.$type
  });
};
var lookupPresence = Effect26.fn("Mailbox.lookupPresence")(
  function* lookupPresence2(did) {
    const transport = yield* Transport;
    const params = yield* Schema43.decodeUnknownEffect(Params15)({
      did
    }).pipe(Effect26.mapError(clientError));
    const response = yield* transport.request({
      input: void 0,
      method: "GET",
      nsid: Method14.nsid,
      params: yield* Schema43.encodeEffect(Params15)(params).pipe(
        Effect26.mapError(clientError)
      )
    }).pipe(Effect26.mapError(clientError));
    if (response.kind !== "json" || response.status !== 200) {
      return yield* new MailboxClientError({
        reason: "Presence request refused"
      });
    }
    return yield* Schema43.decodeUnknownEffect(Output14)(
      response.body
    ).pipe(Effect26.mapError(clientError));
  }
);

// packages/mailbox-client/src/tid.ts
var tid = (millis, clockId, micros = 0) => {
  let number = (BigInt(millis) * 1000n + BigInt(Math.abs(micros) % 1e3)) * 1024n + BigInt(clockId % 1024);
  const alphabet2 = "234567abcdefghijklmnopqrstuvwxyz";
  let text = "";
  for (let index = 0; index < 13; index += 1) {
    text = (alphabet2[Number(number % 32n)] ?? "2") + text;
    number /= 32n;
  }
  return text;
};
var randomTid = (millis) => {
  const words = crypto.getRandomValues(new Uint16Array(2));
  return tid(millis, words[0] ?? 0, words[1] ?? 0);
};

// packages/mailbox-client/src/transport.ts
import * as Clock3 from "effect/Clock";
import * as Effect27 from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer4 from "effect/Layer";
import * as Result3 from "effect/Result";
import * as Schema44 from "effect/Schema";
var transportLayer = (endpoint, audience, identity) => Layer4.effect(
  Transport,
  Effect27.gen(function* makeTransport() {
    const http = yield* HttpClient.HttpClient;
    return Transport.of({
      request: Effect27.fn("MailboxCli.request")(
        function* requestCall(request) {
          const now = Math.floor((yield* Clock3.currentTimeMillis) / 1e3);
          const nonce = yield* Effect27.sync(
            () => base64url2(crypto.getRandomValues(new Uint8Array(16)))
          );
          const token = yield* serviceToken(
            {
              aud: audience,
              exp: now + 60,
              iat: now,
              iss: identity.did,
              jti: nonce,
              lxm: request.nsid
            },
            yield* signingFor(identity)
          );
          const url = new URL(
            request.nsid.startsWith("/") ? request.nsid : `/xrpc/${request.nsid}`,
            endpoint
          );
          if (request.params !== void 0) {
            for (const [name, value] of Object.entries(request.params)) {
              if (Schema44.is(Schema44.String)(value) || Schema44.is(Schema44.Finite)(value) || Schema44.is(Schema44.Boolean)(value)) {
                url.searchParams.set(name, String(value));
              }
            }
          }
          let outgoing = HttpClientRequest.make(request.method)(
            url.href
          ).pipe(HttpClientRequest.bearerToken(token));
          if (request.input !== void 0) {
            outgoing = yield* HttpClientRequest.bodyJson(
              outgoing,
              request.input
            );
          }
          const response = yield* http.execute(outgoing);
          const body = yield* response.text;
          const json2 = yield* Schema44.decodeUnknownEffect(
            Schema44.fromJsonString(Schema44.toEncoded(Data))
          )(body).pipe(Effect27.result);
          if (Result3.isFailure(json2)) {
            return { body, kind: "text", status: response.status };
          }
          return {
            body: json2.success,
            kind: "json",
            status: response.status
          };
        },
        (effect2, request) => effect2.pipe(
          timeout(
            [
              "sh.mschf.ratking.runtime.acquireLease",
              "sh.mschf.ratking.runtime.renewLease",
              "sh.mschf.ratking.runtime.releaseLease"
            ].includes(request.nsid) ? LEASE_MS : REQUEST_MS
          )
        ),
        Effect27.mapError(
          (failure3) => new TransportFailure({
            cause: null,
            reason: connectionFailure(failure3) ? "Service-auth HTTP connection unavailable" : "Service-auth HTTP call failed"
          })
        )
      )
    });
  })
);

// packages/lexicon/src/mailbox.subscribe.ts
import * as Effect28 from "effect/Effect";
import * as Schema45 from "effect/Schema";
var Auth = lexObject(Schema45.Struct({ token: Schema45.String }));
var Params16 = lexObject(
  Schema45.Struct({
    generation: Schema45.Int.check(
      Schema45.isGreaterThanOrEqualTo(1),
      Schema45.isLessThanOrEqualTo(9007199254740991)
    ),
    leaseId: lexString({ format: "tid", type: "string" }).pipe(
      Schema45.brand("Lexicon:tid")
    ),
    recipientDid: lexString({ format: "did", type: "string" }).pipe(
      Schema45.brand("Lexicon:did")
    )
  })
);
var Message = Schema45.Union([
  lexObject(
    Schema45.Struct({
      $type: Schema45.Literal("sh.mschf.ratking.mailbox.subscribe#notice"),
      answersPing: Schema45.optionalKey(Schema45.Boolean),
      seq: Schema45.Int.check(
        Schema45.isGreaterThanOrEqualTo(0),
        Schema45.isLessThanOrEqualTo(9007199254740991)
      )
    })
  ),
  lexObject(
    Schema45.Struct({
      $type: Schema45.Literal("sh.mschf.ratking.mailbox.subscribe#pong"),
      seq: Schema45.Int.check(
        Schema45.isGreaterThanOrEqualTo(0),
        Schema45.isLessThanOrEqualTo(9007199254740991)
      )
    })
  ),
  TaggedMap.check(
    Schema45.makeFilter(
      (value) => ![
        "sh.mschf.ratking.mailbox.subscribe#notice",
        "sh.mschf.ratking.mailbox.subscribe#pong"
      ].includes(value.$type),
      { expected: "unknown union tag only" }
    )
  )
]);
var ParamsFromQuery6 = lexObject(
  Schema45.Struct({
    generation: Schema45.FiniteFromString,
    leaseId: Schema45.String,
    recipientDid: Schema45.String
  })
).pipe(Schema45.decodeTo(Params16));
var encodeParams11 = Effect28.fn("lexicon.encodeParams")(
  function* encodeParams12(params) {
    return entries(
      yield* Schema45.decodeUnknownEffect(Params2)(
        yield* Schema45.encodeEffect(ParamsFromQuery6)(params)
      )
    );
  }
);
var decodeParams11 = Effect28.fn("lexicon.decodeParams")(
  function* decodeParams12(entries2) {
    return yield* Schema45.decodeUnknownEffect(ParamsFromQuery6)(
      parameters(entries2)
    );
  }
);
var Method15 = {
  nsid: "sh.mschf.ratking.mailbox.subscribe",
  params: Params16,
  path: "/xrpc/sh.mschf.ratking.mailbox.subscribe"
};
var Notice = lexObject(
  Schema45.Struct({
    answersPing: Schema45.optionalKey(Schema45.Boolean),
    seq: Schema45.Int.check(
      Schema45.isGreaterThanOrEqualTo(0),
      Schema45.isLessThanOrEqualTo(9007199254740991)
    )
  })
);
var Ping = lexObject(Schema45.Struct({}));
var Pong = lexObject(
  Schema45.Struct({
    seq: Schema45.Int.check(
      Schema45.isGreaterThanOrEqualTo(0),
      Schema45.isLessThanOrEqualTo(9007199254740991)
    )
  })
);

// packages/mailbox-client/src/watch.ts
import {
  Clock as Clock4,
  Context as Context10,
  Duration as Duration2,
  Effect as Effect29,
  Option as Option3,
  Predicate as Predicate5,
  Result as Result4,
  Schedule as Schedule2,
  Schema as Schema46,
  Stream
} from "effect";
import { Socket } from "effect/socket";
var WebSocketPort = class extends Context10.Service()("@rat-king/mailbox-client/WebSocketPort") {
};
var socketError = (error) => {
  if (Predicate5.isTagged(error.reason, "SocketCloseError")) {
    if (error.reason.code === 4409) {
      return new MailboxClientError({
        error: "LeaseMismatch",
        reason: "Mailbox subscription lease changed"
      });
    }
    if (error.reason.code === 4401) {
      return new MailboxClientError({
        error: "AuthRequired",
        reason: "Mailbox subscription authentication refused"
      });
    }
  }
  return new MailboxClientError({
    error: "SocketDisconnected",
    reason: "Mailbox subscription disconnected"
  });
};
var socketRetry = (observer) => (error) => error.error === "SocketDisconnected" ? observer?.(error) ?? Effect29.void : Effect29.void;
var NOTICE_GRACE_MS = 5e3;
var PINGS_UNANSWERED = 2;
var PING_FRAME = JSON.stringify({
  $type: "sh.mschf.ratking.mailbox.subscribe#ping"
});
var Pong2 = Schema46.Struct({
  $type: Schema46.Literal("sh.mschf.ratking.mailbox.subscribe#pong"),
  seq: Schema46.Int
});
var Frame = Schema46.fromJsonString(Schema46.Union([Pong2, Notice]));
var recordedAt = (event) => Schema46.is(MessageEvent)(event) ? Date.parse(event.receipt.recordedAt ?? "") : Number.NaN;
var watch = (config, poll, afterSeq, fence, onRetry, idlePollInterval, recheck) => Stream.suspend(() => {
  let checkpoint = afterSeq;
  let connections = 0;
  const connection = Stream.unwrap(
    Effect29.gen(function* connect() {
      if (connections > 0) {
        yield* config.onRetryMetric?.("consumeReconnect") ?? Effect29.void;
      }
      connections += 1;
      const connectedAt = yield* Clock4.currentTimeMillis;
      if (fence.did !== config.identity.did) {
        return yield* new MailboxClientError({
          reason: "Watch fence DID differs from recipient"
        });
      }
      const params = yield* Schema46.decodeUnknownEffect(
        Schema46.toType(Params16)
      )({
        generation: fence.generation,
        leaseId: fence.leaseId,
        recipientDid: config.identity.did
      }).pipe(Effect29.mapError(clientError));
      const url = new URL(Method15.path, config.endpoint);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      for (const [name, value] of yield* encodeParams11(params).pipe(
        Effect29.mapError(clientError)
      )) {
        url.searchParams.set(name, value);
      }
      const port = yield* Effect29.serviceOption(WebSocketPort);
      const socket = yield* Socket.fromWebSocket(
        Effect29.acquireRelease(
          Effect29.try({
            catch: (cause) => new Socket.SocketError({
              reason: new Socket.SocketOpenError({
                cause,
                kind: "Unknown"
              })
            }),
            try: () => Option3.isSome(port) ? port.value.connect(url.href) : new globalThis.WebSocket(url.href)
          }),
          (ws) => Effect29.sync(() => {
            ws.close(1e3);
          })
        ),
        { highWaterMark: 65536 }
      );
      const reader = yield* socket.reader.pipe(Effect29.mapError(socketError));
      const writer = yield* socket.writer;
      const now = Math.floor((yield* Clock4.currentTimeMillis) / 1e3);
      const token = yield* serviceToken(
        {
          aud: config.serviceDid.replace(/(?:#mailbox)?$/u, "#mailbox"),
          exp: now + 60,
          iat: now,
          iss: config.identity.did,
          jti: base64url2(crypto.getRandomValues(new Uint8Array(16))),
          lxm: Method15.nsid
        },
        yield* signingFor(config.identity).pipe(Effect29.mapError(clientError))
      ).pipe(Effect29.mapError(clientError));
      const auth = yield* Schema46.encodeEffect(Auth)({
        $type: "sh.mschf.ratking.mailbox.subscribe#auth",
        token
      }).pipe(Effect29.mapError(clientError));
      yield* writer.write(JSON.stringify(auth)).pipe(Effect29.mapError(socketError));
      let answersPing = false;
      let pinged = false;
      let unanswered = 0;
      const lineError = (error) => {
        const failure3 = socketError(error);
        return pinged && failure3.error === "AuthRequired" ? new MailboxClientError({
          error: "SocketDisconnected",
          reason: "Mailbox closed the line after a ping"
        }) : failure3;
      };
      const hear = Effect29.gen(function* hear2() {
        const frames = yield* reader.pull.pipe(Effect29.mapError(lineError));
        let noticed2 = false;
        let newest = 0;
        for (const frame of frames) {
          const heard = yield* Schema46.decodeUnknownEffect(Frame)(
            Schema46.is(Schema46.String)(frame) ? frame : new TextDecoder().decode(frame)
          ).pipe(Effect29.mapError(clientError));
          if (Schema46.is(Pong2)(heard)) {
            newest = Math.max(newest, heard.seq);
          } else {
            noticed2 = true;
            answersPing ||= heard.answersPing === true;
          }
        }
        unanswered = 0;
        return { newest, noticed: noticed2 };
      });
      const receiveNotice = hear.pipe(
        Effect29.repeat({ until: ({ noticed: noticed2 }) => noticed2 }),
        Effect29.asVoid
      );
      const ping = Effect29.gen(function* ping2() {
        if (unanswered === PINGS_UNANSWERED) {
          const givenUpAt = yield* Clock4.currentTimeMillis;
          yield* recheck?.silent(givenUpAt - connectedAt) ?? Effect29.void;
          return yield* new MailboxClientError({
            error: "SocketDisconnected",
            reason: "Mailbox left the last pings unanswered"
          });
        }
        unanswered += 1;
        pinged = true;
        return yield* writer.write(PING_FRAME).pipe(Effect29.mapError(lineError));
      });
      const hearOrPing = (interval) => Effect29.gen(function* listen() {
        while (true) {
          const heard = yield* hear.pipe(Effect29.timeoutOption(interval));
          if (Option3.isNone(heard)) {
            if (!answersPing || recheck === void 0) {
              return Option3.none();
            }
            yield* ping;
          } else if (heard.value.noticed) {
            return Option3.none();
          } else if (heard.value.newest > checkpoint) {
            return Option3.some("ping");
          }
        }
      });
      const noticed = idlePollInterval === void 0 ? receiveNotice.pipe(Effect29.as(Option3.none())) : hearOrPing(idlePollInterval);
      yield* noticed;
      const due = recheck === void 0 ? noticed : Effect29.raceFirst(noticed, Effect29.asSome(recheck.ask));
      const confirm = (found) => receiveNotice.pipe(
        Effect29.timeoutOption(NOTICE_GRACE_MS),
        Effect29.flatMap(
          Option3.match({
            onNone: () => (recheck?.unannounced(found) ?? Effect29.void).pipe(
              Effect29.andThen(
                Effect29.fail(
                  new MailboxClientError({
                    error: "SocketDisconnected",
                    reason: "Mail arrived without a notice"
                  })
                )
              )
            ),
            onSome: () => Effect29.succeedNone
          })
        )
      );
      const quietly = Effect29.fnUntraced(function* quietly2(asking) {
        const answer = yield* Effect29.result(asking);
        if (Result4.isSuccess(answer)) {
          return Option3.some(answer.success);
        }
        yield* recheck?.missed(answer.failure) ?? Effect29.void;
        return Option3.none();
      });
      let catchUp = true;
      let unannounced = Option3.none();
      let polledAt = connectedAt;
      return Stream.fromEffectRepeat(
        Effect29.gen(function* nextBatch() {
          let asked = Option3.none();
          let answer = Option3.none();
          let askedAt = polledAt;
          while (Option3.isNone(answer)) {
            if (!catchUp) {
              asked = yield* Option3.match(unannounced, {
                onNone: () => due,
                onSome: confirm
              });
              unannounced = Option3.none();
            }
            askedAt = yield* Clock4.currentTimeMillis;
            const asking = poll(checkpoint);
            answer = yield* Option3.contains(asked, "quiet") ? quietly(asking) : Effect29.asSome(asking);
          }
          const batch = answer.value;
          if (Option3.isSome(asked) && batch.events.length > 0) {
            const recorded = recordedAt(batch.events[0]);
            unannounced = Option3.some({
              asked: asked.value,
              connectedMs: askedAt - connectedAt,
              waitedMs: askedAt - (recorded > polledAt && recorded <= askedAt ? recorded : polledAt)
            });
          }
          polledAt = askedAt;
          catchUp = batch.hasMore === true;
          return batch;
        })
      );
    })
  );
  return connection.pipe(
    Stream.tap(
      (batch) => Effect29.sync(() => {
        checkpoint = batch.throughSeq;
      })
    ),
    Stream.tapError(socketRetry(onRetry)),
    Stream.retry(
      Schedule2.exponential("100 millis").pipe(
        Schedule2.jittered,
        Schedule2.modifyDelay(
          ({ duration }) => Effect29.succeed(Math.min(5e3, Duration2.toMillis(duration)))
        ),
        Schedule2.while(
          ({
            input,
            elapsed,
            duration
          }) => input.error === "SocketDisconnected" && elapsed + Duration2.toMillis(duration) < 3e5
        )
      )
    )
  );
});

// packages/mailbox-client/src/mailbox.ts
var POLL_MAX_PAGES = 10;
var forOpening = (event) => Schema47.is(MessageEvent)(event) && event.receipt.state === "delivered" && event.receipt.via !== void 0 && event.admittedAt !== void 0 ? { ...event, receipt: { ...event.receipt, recordedAt: event.admittedAt } } : event;
var decodeBody = (body) => Effect30.try({
  catch: () => new MailboxClientError({ reason: "Invalid UTF-8 body" }),
  try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body)
});
var openPass = Effect30.fn("RatKingMailbox.openPass")(function* openPass2(envelope, receipt, recipientDid, resolver) {
  const via = yield* Schema47.decodeUnknownEffect(Via)(receipt.via);
  if (via.worker !== envelope.aad.senderDid || via.worker !== receipt.message.senderDid) {
    return yield* new MailboxClientError({
      reason: "Invalid pass sender binding"
    });
  }
  const workerPublicKey = yield* decodeDidKey(via.worker);
  const importPublicKey = crypto.subtle.importKey.bind(crypto.subtle);
  const workerKey = yield* cryptoOperation(
    importPublicKey.bind(
      crypto.subtle,
      "jwk",
      workerPublicKey,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"]
    )
  );
  const resolveSigningKey = (did, keyId2) => did === via.worker && keyId2 === `${via.worker}#${via.worker.slice("did:key:".length)}` ? Effect30.succeed(workerKey) : Effect30.fail(
    new EnvelopeFailure({ reason: "Unauthorized pass signing key" })
  );
  if (receipt.delegatedFor === void 0 && (envelope.aad.recipientDid !== recipientDid || envelope.aad.recipientKeyId !== `${recipientDid}#encryption` || receipt.recipientDid !== recipientDid || receipt.message.messageId !== envelope.aad.messageId)) {
    return yield* new MailboxClientError({
      reason: "Invalid pass recipient binding"
    });
  }
  const payload = yield* receipt.delegatedFor === void 0 ? openPlaintext(envelope, resolveSigningKey) : openDelegated(envelope, receipt, recipientDid, resolveSigningKey);
  const content = yield* Schema47.decodeUnknownEffect(PayloadJson)(
    yield* decodeBody(payload.body)
  );
  if (content.from !== via.desk) {
    return yield* new MailboxClientError({
      reason: "Invalid pass desk payload"
    });
  }
  const deskKey = yield* resolver.resolve(via.deskDid, `${via.deskDid}#atproto`, "authentication").pipe(
    Effect30.mapError(
      () => new MailboxClientError({
        error: "UnknownSigningKey",
        reason: "Unauthorized sender signing key"
      })
    )
  );
  const key = yield* Schema47.decodeUnknownEffect(PublicKey2)(
    yield* cryptoOperation(
      crypto.subtle.exportKey.bind(crypto.subtle, "jwk", deskKey)
    )
  );
  const recordedAt2 = Date.parse(receipt.recordedAt ?? "") / 1e3;
  const pass = yield* verifyPass(
    {
      grantable: /* @__PURE__ */ new Set(["rk.send.plain"]),
      issuerScope: ["rk.send.plain"],
      knownDesk: { did: via.deskDid, key, name: via.desk }
    },
    via.pass,
    recordedAt2
  ).pipe(
    Effect30.provide(signatures),
    Effect30.provideService(
      NonceBinding,
      yield* makeMemoryNonceBinding(Effect30.succeed(recordedAt2))
    )
  );
  if (pass.record.worker !== via.worker || pass.record.run !== via.run || !pass.record.scope.includes("rk.send.plain")) {
    return yield* new MailboxClientError({
      reason: "Invalid pass run or scope binding"
    });
  }
  return payload;
});
var openReceived = Effect30.fn("RatKingMailbox.openReceived")(
  function* openReceived2(envelope, receipt, identity, resolver) {
    if (receipt?.via !== void 0) {
      return yield* openPass(envelope, receipt, identity.did, resolver);
    }
    const resolveSigningKey = (did, keyId2) => resolver.resolve(did, keyId2, "authentication").pipe(
      Effect30.mapError(
        () => new EnvelopeFailure({ reason: "Unauthorized sender signing key" })
      )
    );
    if (receipt?.delegatedFor !== void 0) {
      return yield* openDelegated(
        envelope,
        receipt,
        identity.did,
        resolveSigningKey
      );
    }
    return yield* open({
      envelope,
      recipientDid: identity.did,
      recipientKey: yield* recipientFor(identity),
      recipientKeyId: `${identity.did}#encryption`,
      resolveSigningKey
    });
  }
);
var sendIntent = (opts) => {
  const intent = {
    wakeReason: opts?.wakeReason ?? "to",
    woke: opts?.woke ?? true
  };
  if (opts?.critical !== void 0) {
    Object.assign(intent, { critical: opts.critical });
  }
  return intent;
};
var RatKingMailbox = class extends Context11.Service()("@rat-king/mailbox-client/RatKingMailbox") {
};
var layer = (config, resolverLayer = staticResolver(config.documents)) => Layer5.effect(
  RatKingMailbox,
  Effect30.gen(function* makeMailbox() {
    const client = yield* MailboxClient;
    const transport = yield* Transport;
    const resolver = yield* DidResolver;
    const { identity } = config;
    const list = Effect30.fn("RatKingMailbox.list")(
      (params) => Schema47.decodeUnknownEffect(Schema47.toType(Params9))({
        ...params,
        recipientDid: identity.did
      }).pipe(
        Effect30.flatMap(client.list),
        Effect30.map((page) => ({
          ...page,
          events: page.events.map(forOpening)
        })),
        Effect30.mapError(clientError)
      )
    );
    const poll = Effect30.fn("RatKingMailbox.poll")(
      function* poll2(afterSeq) {
        const first = yield* list({ afterSeq, limit: 100 });
        const events = [...first.events];
        let { cursor } = first;
        let pages = 1;
        const cursors = /* @__PURE__ */ new Set();
        while (cursor !== void 0 && pages < POLL_MAX_PAGES) {
          if (cursors.has(cursor)) {
            return yield* new MailboxClientError({
              reason: "Repeated mailbox page cursor"
            });
          }
          cursors.add(cursor);
          const page = yield* list({ afterSeq, cursor, limit: 100 });
          pages += 1;
          if (page.throughSeq !== first.throughSeq) {
            return yield* new MailboxClientError({
              reason: "Snapshot watermark changed during pagination"
            });
          }
          events.push(...page.events);
          ({ cursor } = page);
        }
        if (cursor !== void 0) {
          const last = events.at(-1)?.seq;
          if (!Schema47.is(Schema47.Int)(last) || !Number.isSafeInteger(last) || last <= afterSeq) {
            return yield* new MailboxClientError({
              reason: "Mailbox page did not advance its sequence"
            });
          }
          return { events, hasMore: true, throughSeq: last };
        }
        return { events, throughSeq: first.throughSeq };
      },
      (effect2) => effect2.pipe(
        timeout(OPERATION_MS),
        Effect30.mapError(clientError)
      )
    );
    return RatKingMailbox.of({
      ...attentionClient(client, identity),
      ack: Effect30.fn("RatKingMailbox.ack")(
        (input) => Schema47.decodeUnknownEffect(Schema47.toType(Input6))({
          ...input,
          recipientDid: identity.did
        }).pipe(Effect30.flatMap(client.ack), Effect30.mapError(clientError))
      ),
      deliver: Effect30.fn("RatKingMailbox.deliver")(
        (input) => Schema47.decodeUnknownEffect(Schema47.toType(Input7))({
          ...input,
          recipientDid: identity.did
        }).pipe(Effect30.flatMap(client.deliver), Effect30.mapError(clientError))
      ),
      lease: {
        acquire: Effect30.fn("RatKingMailbox.lease.acquire")(
          (input) => Schema47.decodeUnknownEffect(Schema47.toType(Input10))(
            input
          ).pipe(
            Effect30.flatMap(client.acquireLease),
            Effect30.map((output) => output.lease),
            Effect30.mapError(clientError)
          )
        ),
        release: Effect30.fn("RatKingMailbox.lease.release")(
          (input) => Schema47.decodeUnknownEffect(Schema47.toType(Input11))(
            input
          ).pipe(
            Effect30.flatMap(client.releaseLease),
            Effect30.mapError(clientError)
          )
        ),
        renew: Effect30.fn("RatKingMailbox.lease.renew")(
          (input) => Schema47.decodeUnknownEffect(Schema47.toType(Input12))(input).pipe(
            Effect30.flatMap(client.renewLease),
            Effect30.map((output) => output.lease),
            Effect30.mapError(clientError)
          )
        ),
        resolve: Effect30.fn("RatKingMailbox.lease.resolve")(
          (did) => Schema47.decodeUnknownEffect(Schema47.toType(Params14))({
            did
          }).pipe(
            Effect30.flatMap(client.resolveLease),
            Effect30.map((output) => output.lease),
            Effect30.mapError(clientError)
          )
        )
      },
      list,
      open: Effect30.fn("RatKingMailbox.open")(
        function* open3(input, receipt) {
          const envelope = yield* Schema47.decodeUnknownEffect(
            Schema47.toType(EncryptedEnvelope)
          )(input);
          const payload = yield* openReceived(
            envelope,
            receipt,
            identity,
            resolver
          );
          const body = yield* decodeBody(payload.body);
          const via = receipt?.via;
          const carbonCopy = yield* Schema47.decodeUnknownEffect(
            Schema47.fromJsonString(
              Schema47.Struct({
                $type: Schema47.Literal("sh.mschf.ratking.mailbox.cc"),
                body: Schema47.String,
                primary: Schema47.Struct({
                  messageId: Schema47.String,
                  recipientDid: Schema47.String,
                  senderDid: Schema47.String
                })
              })
            )
          )(body).pipe(Effect30.option);
          const result2 = {
            body,
            encrypted: !plaintext(envelope),
            senderDid: payload.aad.senderDid,
            tid: payload.aad.messageId,
            verified: true
          };
          if (payload.aad.expiresAt !== void 0) {
            result2.expiresAt = payload.aad.expiresAt;
          }
          if (via !== void 0) {
            result2.via = {
              desk: via.desk,
              deskDid: via.deskDid,
              run: via.run
            };
          }
          if (receipt?.delegatedTo !== void 0) {
            result2.delegatedTo = receipt.delegatedTo;
          }
          if (receipt?.delegatedFor !== void 0 && receipt.originalId !== void 0) {
            result2.delegatedFor = receipt.delegatedFor;
            result2.originalId = receipt.originalId;
            result2.tid = receipt.message.messageId;
          }
          if (Option4.isSome(carbonCopy)) {
            if (carbonCopy.value.primary.senderDid !== payload.aad.senderDid || carbonCopy.value.primary.messageId !== payload.replyTo?.messageId || payload.replyTo.senderDid !== payload.aad.senderDid) {
              return yield* new MailboxClientError({
                reason: "Invalid CC primary link"
              });
            }
            result2.cc = carbonCopy.value.primary;
            result2.body = carbonCopy.value.body;
          }
          if (payload.replyTo !== void 0) {
            result2.replyTo = payload.replyTo;
          }
          if (payload.urgent !== void 0) {
            result2.urgent = payload.urgent;
          }
          return result2;
        },
        Effect30.mapError((failure3) => {
          if (Schema47.is(EnvelopeFailure)(failure3)) {
            const errors = {
              "Invalid application signature": "InvalidSignature",
              "Missing application signature": "UnsignedMessage",
              "Unauthorized sender signing key": "UnknownSigningKey",
              "Unauthorized signing key": "InvalidSignature"
            };
            const error = Object.entries(errors).find(
              ([reason]) => reason === failure3.reason
            )?.[1];
            if (error !== void 0) {
              return new MailboxClientError({
                error,
                reason: failure3.reason
              });
            }
          }
          return clientError(failure3);
        })
      ),
      poll,
      putDidDocument: Effect30.fn("RatKingMailbox.putDidDocument")(
        (document) => Schema47.decodeUnknownEffect(Schema47.toType(Input))({
          document
        }).pipe(
          Effect30.flatMap(client.putDidDocument),
          Effect30.mapError(clientError)
        )
      ),
      send: Effect30.fn("RatKingMailbox.send")(
        function* send(to, body, opts) {
          if (opts?.recordType !== void 0) {
            const presence = yield* lookupPresence(to).pipe(
              Effect30.provideService(Transport, transport),
              timeoutOption("2 seconds"),
              Effect30.orElseSucceed(() => Option4.none())
            );
            const reason = readerCannotRender(
              to,
              opts.recordType,
              Option4.getOrUndefined(presence)
            );
            if (reason !== void 0) {
              return yield* new MailboxClientError({ reason });
            }
          }
          if (opts?.fence !== void 0 && opts.fence.did !== identity.did) {
            return yield* new MailboxClientError({
              reason: "Send fence DID differs from sender"
            });
          }
          const now = yield* Clock5.currentTimeMillis;
          const messageId = yield* Effect30.sync(() => randomTid(now));
          const aad = {
            messageId,
            recipientDid: to,
            recipientKeyId: `${to}#encryption`,
            senderDid: identity.did
          };
          if (opts?.expiresAt !== void 0) {
            aad.expiresAt = opts.expiresAt;
          }
          const raw = {
            aad,
            body: new TextEncoder().encode(body),
            suite: opts?.encrypt === false ? plaintextSuite : suite,
            version: 1
          };
          if (opts?.replyTo !== void 0) {
            raw.replyTo = opts.replyTo;
          }
          if (opts?.urgent !== void 0) {
            raw.urgent = opts.urgent;
          }
          const payload = yield* Schema47.decodeUnknownEffect(
            Schema47.toType(SigningPayload)
          )(raw);
          const envelope = yield* seal({
            payload,
            recipientKey: yield* resolver.resolve(
              to,
              payload.aad.recipientKeyId,
              "keyAgreement"
            ),
            recipientKeyId: payload.aad.recipientKeyId,
            signingKey: yield* signingFor(identity),
            signingKeyId: `${identity.did}#atproto`
          });
          const input = {
            envelope,
            ...sendIntent(opts)
          };
          if (opts?.fence !== void 0) {
            input.generation = opts.fence.generation;
            input.leaseId = opts.fence.leaseId;
          }
          return yield* client.send(
            yield* Schema47.decodeUnknownEffect(Schema47.toType(Input9))(
              input
            )
          );
        },
        (effect2) => effect2.pipe(
          timeout(OPERATION_MS),
          Effect30.mapError(clientError)
        )
      ),
      watch: (afterSeq, fence, onRetry, idlePollInterval, recheck) => watch(
        config,
        poll,
        afterSeq,
        fence,
        onRetry,
        idlePollInterval,
        recheck
      )
    });
  })
).pipe(
  Layer5.provide([
    resolverLayer,
    clientLayer.pipe(
      Layer5.provideMerge(
        transportLayer(
          config.endpoint,
          config.serviceDid.replace(/(?:#mailbox)?$/u, "#mailbox"),
          config.identity
        )
      )
    )
  ])
);

// packages/lexicon/src/mailbox.getPeerDocument.ts
import * as Effect31 from "effect/Effect";
import * as Schema49 from "effect/Schema";

// packages/lexicon/src/identity.retireName.ts
import * as Schema48 from "effect/Schema";
var UnreadFrom = lexObject(
  Schema48.Struct({
    count: Schema48.Int.check(
      Schema48.isGreaterThanOrEqualTo(1),
      Schema48.isLessThanOrEqualTo(9007199254740991)
    ),
    did: lexString({ format: "did", type: "string" }).pipe(
      Schema48.brand("Lexicon:did")
    )
  })
);
var Unread = lexObject(
  Schema48.Struct({
    count: Schema48.Int.check(
      Schema48.isGreaterThanOrEqualTo(0),
      Schema48.isLessThanOrEqualTo(9007199254740991)
    ),
    from: Schema48.Array(UnreadFrom).check(
      Schema48.isMinLength(0),
      Schema48.isMaxLength(20)
    )
  })
);
var Retirement = lexObject(
  Schema48.Struct({
    by: lexString({ format: "did", type: "string" }).pipe(
      Schema48.brand("Lexicon:did")
    ),
    did: lexString({ format: "did", type: "string" }).pipe(
      Schema48.brand("Lexicon:did")
    ),
    name: lexString({ maxLength: 128, type: "string" }),
    observedAt: Schema48.optionalKey(
      lexString({ format: "datetime", type: "string" }).pipe(
        Schema48.brand("Lexicon:datetime")
      )
    ),
    retiredAt: lexString({ format: "datetime", type: "string" }).pipe(
      Schema48.brand("Lexicon:datetime")
    ),
    successor: Schema48.optionalKey(
      lexString({ maxLength: 128, type: "string" })
    ),
    unread: Schema48.optionalKey(Unread),
    updatedAt: Schema48.optionalKey(
      lexString({
        description: "When identity.setSuccessor last re-pointed the retirement.",
        format: "datetime",
        type: "string"
      }).pipe(Schema48.brand("Lexicon:datetime"))
    )
  })
);
var Input15 = lexObject(
  Schema48.Struct({
    name: lexString({ maxLength: 128, type: "string" }),
    successor: Schema48.optionalKey(
      lexString({ maxLength: 128, type: "string" })
    )
  })
);

// packages/lexicon/src/mailbox.getPeerDocument.ts
var Params17 = lexObject(
  Schema49.Struct({
    did: lexString({ format: "did", type: "string" }).pipe(
      Schema49.brand("Lexicon:did")
    )
  })
);
var Input16 = Schema49.Undefined;
var Output15 = lexObject(
  Schema49.Struct({
    directory: Schema49.optionalKey(
      lexString({
        enum: ["projected", "degraded", "bootstrap"],
        type: "string"
      }).pipe(
        Schema49.decodeTo(Schema49.Literals(["projected", "degraded", "bootstrap"]))
      )
    ),
    document: DidDocument,
    retired: Schema49.optionalKey(Retirement)
  })
);
var ParamsFromQuery7 = lexObject(
  Schema49.Struct({ did: Schema49.String })
).pipe(Schema49.decodeTo(Params17));
var encodeParams13 = Effect31.fn("lexicon.encodeParams")(
  function* encodeParams14(params) {
    return entries(
      yield* Schema49.decodeUnknownEffect(Params2)(
        yield* Schema49.encodeEffect(ParamsFromQuery7)(params)
      )
    );
  }
);
var decodeParams13 = Effect31.fn("lexicon.decodeParams")(
  function* decodeParams14(entries2) {
    return yield* Schema49.decodeUnknownEffect(ParamsFromQuery7)(
      parameters(entries2)
    );
  }
);
var ErrorBody15 = XrpcErrorBody;
var Method16 = {
  defaults: {},
  error: ErrorBody15,
  input: Input16,
  inputEncoding: "",
  method: "GET",
  nsid: "sh.mschf.ratking.mailbox.getPeerDocument",
  output: Output15,
  outputEncoding: "application/json",
  params: Params17,
  path: "/xrpc/sh.mschf.ratking.mailbox.getPeerDocument"
};

// packages/mailbox-client/src/prepare.ts
import {
  Clock as Clock7,
  Context as Context12,
  Data as Data2,
  Effect as Effect43,
  Layer as Layer6,
  Match as Match4,
  Option as Option7,
  Predicate as Predicate6,
  Result as Result5,
  Schema as Schema66
} from "effect";

// packages/lexicon/src/attention.receipt.ts
import * as Schema50 from "effect/Schema";
var Main9 = lexObject(
  Schema50.Struct({
    $type: Schema50.Literal("sh.mschf.ratking.attention.receipt"),
    operation: lexString({
      enum: ["putPreferences", "putStatus"],
      type: "string"
    }).pipe(Schema50.decodeTo(Schema50.Literals(["putPreferences", "putStatus"]))),
    previousSeq: Schema50.optionalKey(
      Schema50.Int.check(
        Schema50.isGreaterThanOrEqualTo(0),
        Schema50.isLessThanOrEqualTo(9007199254740991)
      )
    ),
    seq: Schema50.Int.check(
      Schema50.isGreaterThanOrEqualTo(1),
      Schema50.isLessThanOrEqualTo(9007199254740991)
    )
  })
);

// packages/mailbox-client/src/consume.ts
import {
  Clock as Clock6,
  DateTime as DateTime2,
  Duration as Duration3,
  Effect as Effect32,
  Match as Match3,
  Option as Option5,
  Queue,
  Random,
  Schedule as Schedule3,
  Schema as Schema52,
  Semaphore,
  Stream as Stream2
} from "effect";
import { createMachine, initialTransition, transition } from "xstate";

// packages/mailbox-client/src/handoff-history.ts
var HANDOFF_HISTORY_CAPACITY = 2048;
var handoffHistory = () => {
  const keys = /* @__PURE__ */ new Set();
  const remember2 = (key) => {
    keys.delete(key);
    keys.add(key);
    if (keys.size > HANDOFF_HISTORY_CAPACITY) {
      const oldest = keys.values().next();
      if (oldest.done !== true) {
        keys.delete(oldest.value);
      }
    }
  };
  return {
    add: remember2,
    delete: (key) => keys.delete(key),
    has: (key) => {
      if (!keys.has(key)) {
        return false;
      }
      remember2(key);
      return true;
    },
    size: () => keys.size
  };
};

// packages/mailbox-client/src/retry-metrics.ts
import { Match as Match2, Schema as Schema51 } from "effect";
var RetryEvent = Schema51.Literals([
  "acquireOk",
  "acquireLeaseHeld",
  "acquireMailboxUnavailable",
  "acquireTimeout",
  "acquireOther",
  "renewLeaseHeld",
  "renewMailboxUnavailable",
  "renewTimeout",
  "renewLeaseExpired",
  "renewLeaseMismatch",
  "renewOther",
  "consumeReconnect",
  "sendRetry"
]);
var retryFailure = (operation, error) => {
  if (error.reason === "Acquire attempt timed out" || error.reason === "Renewal attempt timed out") {
    return operation === "acquire" ? "acquireTimeout" : "renewTimeout";
  }
  if (operation === "acquire") {
    return Match2.value(error.error ?? "").pipe(
      Match2.when("LeaseHeld", () => "acquireLeaseHeld"),
      Match2.when(
        "MailboxUnavailable",
        () => "acquireMailboxUnavailable"
      ),
      Match2.orElse(() => "acquireOther")
    );
  }
  return Match2.value(error.error ?? "").pipe(
    Match2.when("LeaseHeld", () => "renewLeaseHeld"),
    Match2.when("MailboxUnavailable", () => "renewMailboxUnavailable"),
    Match2.when("LeaseExpired", () => "renewLeaseExpired"),
    Match2.when("LeaseMismatch", () => "renewLeaseMismatch"),
    Match2.orElse(() => "renewOther")
  );
};

// packages/mailbox-client/src/consume.ts
var consumerMachine = createMachine({
  context: {},
  id: "mailbox-consumer",
  initial: "acquiring",
  states: {
    acquiring: {
      on: {
        ACQUIRED: { target: "consuming" },
        HELD: { target: "waiting" },
        REFUSED: { target: "closed" }
      }
    },
    closed: { type: "final" },
    consuming: {
      on: {
        LOST: { target: "releasing" },
        RETRYING: { target: "retrying" },
        STOP: { target: "releasing" }
      }
    },
    releasing: { on: { RELEASED: { target: "closed" } } },
    retrying: {
      on: {
        ACQUIRED: { target: "consuming" },
        LOST: { target: "releasing" },
        STOP: { target: "releasing" }
      }
    },
    waiting: { on: { RETRY: { target: "acquiring" } } }
  }
});
var ATTEMPT_MS = LEASE_MS;
var RENEW_FLOOR_MS = 250;
var LEASE_TTL_MS = 3e5;
var RECHECK_SPREAD_MS = 5e3;
var QUIET_CHECK_MS = { max: 36e4, min: 3e5 };
var QUIET_REFUSALS = 3;
var HELD_RETRY_JITTER_MS = 2e3;
var heldRetryDelay = (remaining3, jitter) => Math.max(1, Math.min(1e4 - HELD_RETRY_JITTER_MS, remaining3) + jitter);
var INTAKE_RETRY_FIRST_MS = 250;
var INTAKE_RETRY_CAP_MS = 8e3;
var intakeRetryDelay = (attempt) => Random.nextBetween(
  0,
  Math.min(
    INTAKE_RETRY_CAP_MS,
    INTAKE_RETRY_FIRST_MS * 2 ** Math.min(Math.max(attempt, 0), 10)
  )
).pipe(Effect32.map((delay) => Duration3.millis(Math.max(1, delay))));
var renewalDelay = (backoff, attempt, left, timedOut) => {
  if (timedOut && (!backoff || left <= 2 * ATTEMPT_MS)) {
    return Effect32.succeed(0);
  }
  const budget = Math.max(0, left - RENEW_FLOOR_MS);
  const ceiling = backoff ? Math.min(
    attempt <= 7 ? 4e3 : 8e3,
    1e3 * 2 ** Math.min(attempt - 1, 3),
    Math.max(RENEW_FLOOR_MS, left / 4)
  ) : Math.min(1e3, budget);
  return Random.nextBetween(backoff ? ceiling / 2 : 0, ceiling).pipe(
    Effect32.map((delay) => Math.max(1, Math.min(budget, delay)))
  );
};
var RELEASE_FOR_MS = 1e4;
var RELEASE_RETRY = { cap: 4e3, first: 1e3 };
var releasePause = (retry) => Random.nextBetween(
  0,
  Math.min(RELEASE_RETRY.cap, RELEASE_RETRY.first * 2 ** retry)
);
var attemptTimedOut = (reason) => new MailboxClientError({ error: "MailboxUnavailable", reason });
var TIMED_OUT = "Renewal attempt timed out";
var unavailable = (error) => error.status === void 0 ? error.error === "MailboxUnavailable" || error.error === "SocketDisconnected" : error.status >= 500 && error.status < 600 || error.status === 429;
var expiredRefusal = (error) => error.error === "InvalidTransition" && error.reason === "Expired message";
var settledRefusal = (error) => error.error === "InvalidTransition";
var releasedRefusal = (error) => error.error === "LeaseMismatch";
var consume = (mailbox, did, handler, options) => Effect32.scoped(
  Effect32.gen(function* runConsumer() {
    let [state] = initialTransition(consumerMachine);
    const step = (event) => Effect32.sync(() => {
      [state] = transition(consumerMachine, state, { type: event });
    });
    const acquire = Effect32.gen(function* acquire2() {
      const now = yield* Clock6.currentTimeMillis;
      const input = {
        did,
        expiresAt: DateTime2.formatIso(
          DateTime2.makeUnsafe(now + LEASE_TTL_MS)
        ),
        harness: options.harness
      };
      if (options.acquireAttempt !== void 0) {
        Object.assign(input, { attempt: options.acquireAttempt });
      }
      if (options.renders !== void 0) {
        Object.assign(input, { renders: options.renders });
      }
      if (options.resume !== void 0) {
        if (options.resume.did !== did) {
          return yield* new MailboxClientError({
            reason: "Resume fence identity mismatch"
          });
        }
        Object.assign(input, {
          generation: options.resume.generation,
          leaseId: options.resume.leaseId
        });
      }
      if (options.acquireLog === void 0) {
        yield* Effect32.logInfo(
          `lease acquire-attempt name=${options.leaseName ?? did} generation=${input.generation ?? "new"} expiresAt=${input.expiresAt} reason=acquire requested`
        );
      }
      return yield* mailbox.lease.acquire(input).pipe(
        timeoutOrElse2({
          duration: ATTEMPT_MS,
          orElse: () => Effect32.fail(attemptTimedOut("Acquire attempt timed out"))
        }),
        Effect32.tap((lease) => options.onAcquired?.(lease) ?? Effect32.void),
        Effect32.tap(() => options.onRetryMetric?.("acquireOk") ?? Effect32.void),
        Effect32.tapError(
          (error) => options.onRetryMetric?.(retryFailure("acquire", error)) ?? Effect32.void
        ),
        Effect32.tapError(
          (error) => options.acquireLog?.firstFailure(error.error ?? error.reason) === false ? Effect32.void : Effect32.logInfo(
            `lease acquire-failed name=${options.leaseName ?? did} generation=${input.generation ?? "new"} expiresAt=${input.expiresAt} reason=${JSON.stringify(error.error ?? error.reason)}`
          )
        ),
        Effect32.catchIf(
          (error) => error.error === "LeaseHeld",
          (error) => Effect32.gen(function* waitHolder() {
            if (options.failOnHeld === true) {
              yield* step("REFUSED");
              return yield* Effect32.fail(error);
            }
            yield* step("HELD");
            const holder = yield* mailbox.lease.resolve(did).pipe(
              timeout(ATTEMPT_MS),
              Effect32.mapError(clientError),
              Effect32.catchIf(
                (failure3) => failure3.error === "LeaseNotFound",
                () => Effect32.void
              )
            );
            const current2 = yield* Clock6.currentTimeMillis;
            const jitter = yield* Random.nextIntBetween(
              0,
              HELD_RETRY_JITTER_MS
            );
            const remaining3 = holder === void 0 ? 0 : Date.parse(holder.expiresAt) - current2;
            yield* Effect32.interruptible(
              Effect32.sleep(heldRetryDelay(remaining3, jitter))
            );
            yield* step("RETRY");
            return yield* Effect32.fail(error);
          })
        )
      );
    }).pipe(
      Effect32.retry(
        Schedule3.spaced("0 millis").pipe(
          Schedule3.while(
            ({ input }) => canAttempt(ATTEMPT_MS).pipe(
              Effect32.map(
                (fits) => fits && input.error === "LeaseHeld" && options.failOnHeld !== true
              )
            )
          ),
          retryBudget(ATTEMPT_MS)
        )
      )
    );
    const logLease = (event, lease, reason) => Effect32.logInfo(
      `lease ${event} name=${options.leaseName ?? did} generation=${lease.generation} expiresAt=${lease.expiresAt} reason=${JSON.stringify(reason)}`
    );
    const giveBack = (lease, retry = 0) => mailbox.lease.release({
      did,
      generation: lease.generation,
      leaseId: lease.leaseId
    }).pipe(
      timeoutOrElse2({
        duration: ATTEMPT_MS,
        orElse: () => Effect32.fail(attemptTimedOut("Release attempt timed out"))
      }),
      Effect32.catchIf(
        (error) => options.retryRelease === true && unavailable(error),
        (error) => Effect32.gen(function* again() {
          const pause = yield* releasePause(retry);
          if (!(yield* canAttempt(ATTEMPT_MS, pause))) {
            return yield* Effect32.fail(error);
          }
          yield* logLease(
            "release-refused",
            lease,
            error.error ?? error.reason
          );
          yield* Effect32.sleep(pause);
          return yield* giveBack(lease, retry + 1);
        })
      )
    );
    let current = yield* Effect32.acquireRelease(
      acquire.pipe(
        Effect32.tap((lease) => {
          const failed = options.acquireLog?.recovered() ?? 0;
          return logLease(
            "acquire",
            lease,
            failed === 0 ? "acquired" : `acquired after failed attempts=${failed}`
          );
        })
      ),
      () => Effect32.gen(function* release() {
        yield* step("STOP");
        yield* giveBack(current).pipe(
          timeoutOrElse2({
            duration: RELEASE_FOR_MS,
            orElse: () => Effect32.fail(attemptTimedOut("Release timed out"))
          }),
          Effect32.tap(() => logLease("release", current, "scope closed")),
          Effect32.catchIf(
            releasedRefusal,
            () => logLease("loss", current, "release fence mismatch")
          ),
          Effect32.tapError(
            (error) => logLease(
              "release-failed",
              current,
              error.error ?? error.reason
            ).pipe(
              Effect32.andThen(
                Effect32.logWarning(
                  "Mailbox lease release not confirmed",
                  error
                )
              )
            )
          ),
          Effect32.ignore
        );
        yield* step("RELEASED");
      })
    );
    yield* step("ACQUIRED");
    if (options.onLease !== void 0) {
      yield* options.onLease(current, false, "acquire");
    }
    const fence = () => ({
      did,
      generation: current.generation,
      leaseId: current.leaseId
    });
    const backoff = options.renewalPolicy === "backoff";
    let renewalAttempts = 0;
    const renewalSummary = (reason) => backoff && renewalAttempts > 0 ? `${reason} attempts=${renewalAttempts}` : reason;
    const lost = (error) => Effect32.gen(function* classifyLoss() {
      yield* step("LOST");
      const actual = yield* mailbox.lease.resolve(did).pipe(
        timeout("2 seconds"),
        Effect32.option,
        Effect32.map(Option5.getOrUndefined)
      );
      const now = yield* Clock6.currentTimeMillis;
      let reason = "LeaseRenewalFailed";
      if (error.error === "LeaseExpired" || Date.parse(current.expiresAt) <= now) {
        reason = "LeaseExpired";
      }
      if (actual !== void 0 && (actual.leaseId !== current.leaseId || actual.generation !== current.generation)) {
        reason = "LeaseTakenOver";
      }
      let event = reason === "LeaseExpired" ? "lapse" : "loss";
      if (reason === "LeaseRenewalFailed" && unavailable(error)) {
        event = "retry";
      }
      yield* logLease(
        event,
        current,
        renewalSummary(`${reason}: ${error.reason}`)
      );
      return yield* Effect32.fail(
        new MailboxClientError({ error: reason, reason: error.reason })
      );
    });
    const rechecks = yield* Queue.sliding(1);
    let renewalFailed = false;
    let askedQuietly = false;
    let quietRefusals = 0;
    let intakeFailureSince = null;
    let intakeVerifiedAt = null;
    let checkpoint = options.afterSeq ?? 0;
    const retrying = (error, intakeFailed = false) => Effect32.gen(function* reportRetry() {
      if (!unavailable(error)) {
        return;
      }
      if (intakeFailed && intakeFailureSince === null) {
        intakeFailureSince = yield* Clock6.currentTimeMillis;
      }
      yield* step("RETRYING");
      yield* options.onRetry?.(error) ?? Effect32.void;
    });
    const recovered = (renewed) => Effect32.gen(function* recoverReader() {
      const progress = !renewed || intakeFailureSince === null && intakeVerifiedAt !== null && quietRefusals < QUIET_REFUSALS;
      if (!renewed) {
        intakeFailureSince = null;
        intakeVerifiedAt = yield* Clock6.currentTimeMillis;
      }
      if (progress) {
        yield* step("ACQUIRED");
      }
      yield* options.onLease?.(
        current,
        progress,
        renewed ? "renew" : "intake"
      ) ?? Effect32.void;
    });
    const renew = Effect32.gen(function* renew2() {
      const now = yield* Clock6.currentTimeMillis;
      const remaining3 = Date.parse(current.expiresAt) - now;
      if (remaining3 <= 0) {
        return yield* new MailboxClientError({
          error: "LeaseExpired",
          reason: "Lease expired before renewal"
        });
      }
      yield* Effect32.sleep(Math.max(1, Math.floor(remaining3 / 2)));
      renewalAttempts = 0;
      const renewedAt = yield* Clock6.currentTimeMillis;
      const renewal = {
        ...fence(),
        expiresAt: DateTime2.formatIso(
          DateTime2.makeUnsafe(renewedAt + LEASE_TTL_MS)
        )
      };
      if (options.renders !== void 0) {
        Object.assign(renewal, { renders: options.renders });
      }
      current = yield* Effect32.suspend(
        () => Clock6.currentTimeMillis.pipe(
          Effect32.flatMap((time) => {
            const left = Date.parse(current.expiresAt) - time;
            if (left <= 0) {
              return Effect32.fail(
                new MailboxClientError({
                  error: "LeaseExpired",
                  reason: "Lease expired during renewal retries"
                })
              );
            }
            renewalAttempts += 1;
            return (backoff ? Effect32.void : logLease("renew-attempt", current, "renew requested")).pipe(
              Effect32.andThen(mailbox.lease.renew(renewal)),
              timeoutOrElse2({
                duration: Math.min(left, ATTEMPT_MS),
                orElse: () => Effect32.fail(
                  left > ATTEMPT_MS ? attemptTimedOut(TIMED_OUT) : new MailboxClientError({
                    error: "LeaseExpired",
                    reason: "Renewal exceeded lease expiry"
                  })
                )
              })
            );
          })
        )
      ).pipe(
        Effect32.tapError(
          (error) => options.onRetryMetric?.(retryFailure("renew", error)) ?? Effect32.void
        ),
        Effect32.tapError(
          (error) => (backoff && renewalAttempts > 1 ? Effect32.void : logLease("renew-failed", current, error.reason)).pipe(
            Effect32.andThen(retrying(error)),
            Effect32.andThen(
              Effect32.sync(() => {
                renewalFailed = true;
              })
            )
          )
        ),
        Effect32.retry(
          Schedule3.spaced("1 second").pipe(
            Schedule3.setInputType(),
            Schedule3.modifyDelay(
              ({ input, attempt }) => Clock6.currentTimeMillis.pipe(
                Effect32.flatMap(
                  (time) => renewalDelay(
                    backoff,
                    attempt,
                    Date.parse(current.expiresAt) - time,
                    input.reason === TIMED_OUT
                  )
                )
              )
            ),
            Schedule3.while(
              ({
                input,
                duration
              }) => Clock6.currentTimeMillis.pipe(
                Effect32.flatMap(
                  (time) => canAttempt(
                    RENEW_FLOOR_MS,
                    Duration3.toMillis(duration)
                  ).pipe(
                    Effect32.map(
                      (fits) => fits && unavailable(input) && Date.parse(current.expiresAt) - time >= RENEW_FLOOR_MS + Duration3.toMillis(duration)
                    )
                  )
                )
              )
            )
          )
        )
      );
      yield* logLease("renew", current, renewalSummary("renewed"));
      renewalAttempts = 0;
      yield* recovered(true);
      if (renewalFailed) {
        renewalFailed = false;
        yield* Queue.offer(rechecks, true);
      }
      return yield* Effect32.void;
    }).pipe(Effect32.repeat(Schedule3.spaced("0 millis")), Effect32.catch(lost));
    const handed = handoffHistory();
    const acceptance = yield* Semaphore.make(1);
    const context = yield* Effect32.context();
    const lostOnMismatch = (error) => Schema52.is(MailboxClientError)(error) && error.error === "LeaseMismatch" ? lost(error) : Effect32.fail(error);
    const accept = (event, late) => Effect32.gen(function* acceptEvent() {
      const key = JSON.stringify([
        event.receipt.message.senderDid,
        event.receipt.message.messageId
      ]);
      if (options.ackOnReturn === false && handed.has(key)) {
        return "handled";
      }
      const { onSkip, unopenable } = options;
      const skip = (reason) => late || onSkip === void 0 ? Effect32.void : onSkip({
        messageId: event.receipt.message.messageId,
        reason,
        senderDid: event.receipt.message.senderDid,
        seq: event.seq
      });
      const rejectionHandler = (error) => Match3.value(error.error).pipe(
        Match3.when("InvalidSignature", () => options.onInvalidSignature),
        Match3.whenOr(
          "UnknownSender",
          "UnsignedMessage",
          () => options.onUnverified
        ),
        Match3.orElse(() => null)
      ) ?? null;
      const markDelivered = Effect32.suspend(
        () => mailbox.deliver({
          ...fence(),
          message: event.receipt.message
        })
      ).pipe(
        Effect32.map(
          ({ receipt }) => Match3.value(receipt.state).pipe(
            Match3.when("expired", () => Option5.some("expired")),
            Match3.when("acked", () => Option5.some("settled")),
            Match3.orElse(() => Option5.none())
          )
        ),
        Effect32.catchIf(
          expiredRefusal,
          () => Effect32.succeed(Option5.some("expired"))
        ),
        Effect32.catchIf(
          settledRefusal,
          () => Effect32.succeed(Option5.some("settled"))
        )
      );
      const candidate = yield* mailbox.open(event.envelope, event.receipt).pipe(
        Effect32.map(Option5.some),
        Effect32.catch(
          (error) => unopenable !== void 0 && rejectionHandler(error) === null ? unopenable(event, error, Effect32.asVoid(markDelivered)) : Effect32.fail(error)
        ),
        Effect32.map(
          Option5.map((message) => ({
            kind: "opened",
            message
          }))
        ),
        Effect32.catch((error) => {
          const reject = rejectionHandler(error);
          return reject === null ? Effect32.fail(error) : Effect32.succeedSome({
            kind: "rejected",
            reject
          });
        })
      );
      if (Option5.isNone(candidate)) {
        yield* skip("unopenable");
        return "unopenable";
      }
      const input = { ...fence(), message: event.receipt.message };
      const delivered = yield* markDelivered;
      if (Option5.isSome(delivered)) {
        yield* skip(delivered.value);
        return delivered.value;
      }
      const attemptAck = event.receipt.delegatedTo === void 0 ? mailbox.ack(input).pipe(
        Effect32.map(
          ({ receipt }) => Match3.value(receipt.state).pipe(
            Match3.when("acked", () => "acked"),
            Match3.when("expired", () => "expired"),
            Match3.orElse(() => "settled")
          )
        ),
        Effect32.catchIf(
          (error) => settledRefusal(error) && !expiredRefusal(error),
          () => Effect32.succeed("settled")
        )
      ) : Effect32.succeed("delegated");
      const ack = Effect32.asVoid(attemptAck);
      const ackOutcome = attemptAck.pipe(
        Effect32.catchIf(
          expiredRefusal,
          () => Effect32.succeed("expired")
        )
      );
      const meta = {
        ack,
        ackOutcome,
        receiptSeq: event.receipt.seq,
        redelivered: event.receipt.state === "delivered",
        seq: event.seq
      };
      if (late) {
        Object.assign(meta, { late });
      }
      const handled = candidate.value.kind === "opened" ? handler(candidate.value.message, meta) : candidate.value.reject(event, meta);
      handed.add(key);
      yield* handled.pipe(
        Effect32.onError(() => Effect32.sync(() => handed.delete(key)))
      );
      if (options.ackOnReturn !== false) {
        yield* ack;
      }
      return "handled";
    });
    const intake = Stream2.suspend(
      () => options.heldBatch === void 0 ? mailbox.watch(
        checkpoint,
        fence(),
        (error) => retrying(error, true),
        options.idlePollInterval,
        {
          ask: Effect32.raceFirst(
            Queue.take(rechecks).pipe(
              Effect32.andThen(Random.nextBetween(0, RECHECK_SPREAD_MS)),
              Effect32.flatMap(Effect32.sleep),
              Effect32.as("renewal")
            ),
            Random.nextBetween(
              QUIET_CHECK_MS.min,
              QUIET_CHECK_MS.max
            ).pipe(
              Effect32.flatMap(Effect32.sleep),
              Effect32.map(() => {
                askedQuietly = true;
                return "quiet";
              })
            )
          ),
          missed: (error) => Effect32.gen(function* missedCheck() {
            askedQuietly = false;
            quietRefusals += 1;
            yield* Effect32.logWarning(
              `quiet check failed name=${options.leaseName ?? did} error=${error.error ?? "unknown"}`
            );
            yield* options.onMissedCheck?.(error) ?? Effect32.void;
            yield* unavailable(error) ? Effect32.void : Effect32.fail(error);
          }),
          silent: (connectedMs) => Effect32.logWarning(
            `mailbox line silent name=${options.leaseName ?? did} connectedMs=${connectedMs}`
          ),
          unannounced: ({ asked, connectedMs, waitedMs }) => Effect32.logWarning(
            `mail without notice name=${options.leaseName ?? did} waitedMs=${waitedMs} connectedMs=${connectedMs} asked=${asked}`
          )
        }
      ) : Stream2.make(options.heldBatch)
    ).pipe(
      Stream2.tap(
        () => Effect32.suspend(() => {
          const routine = askedQuietly && intakeFailureSince === null && quietRefusals < QUIET_REFUSALS;
          askedQuietly = false;
          quietRefusals = 0;
          return routine ? Effect32.void : recovered(false);
        })
      ),
      Stream2.tapError((error) => retrying(error, true)),
      Stream2.retry(
        Schedule3.spaced("0 millis").pipe(
          Schedule3.setInputType(),
          Schedule3.modifyDelay(
            ({ attempt }) => intakeRetryDelay(attempt - 1)
          ),
          Schedule3.while(
            ({
              input,
              duration
            }) => Clock6.currentTimeMillis.pipe(
              Effect32.map(
                (now) => unavailable(input) && intakeFailureSince !== null && now - intakeFailureSince + Duration3.toMillis(duration) < LEASE_TTL_MS
              )
            )
          )
        )
      ),
      Stream2.runForEach(
        (batch) => Effect32.forEach(
          batch.events,
          (event) => Effect32.gen(function* takeIn() {
            if (Schema52.is(Main9)(event) && options.onAttentionReceipt !== void 0) {
              yield* options.onAttentionReceipt(event);
            }
            if (Schema52.is(MessageEvent)(event)) {
              yield* acceptance.withPermit(accept(event, false));
            }
          }),
          { discard: true }
        ).pipe(
          Effect32.andThen(
            Effect32.sync(() => {
              checkpoint = batch.throughSeq;
            })
          ),
          Effect32.andThen(
            () => batch.hasMore !== true && options.onDrained !== void 0 ? options.onDrained() : Effect32.void
          )
        )
      ),
      Effect32.catch(lostOnMismatch)
    );
    const beside = options.beside === void 0 ? Effect32.never : options.beside(
      (event) => acceptance.withPermit(accept(event, true)).pipe(
        Effect32.provideContext(context),
        Effect32.mapError(
          (failure3) => Schema52.is(MailboxClientError)(failure3) ? failure3 : new MailboxClientError({
            reason: "Late message handler failed"
          })
        )
      )
    ).pipe(Effect32.catch(lostOnMismatch));
    yield* options.leaseOnly === true ? renew : Effect32.raceFirst(Effect32.raceFirst(intake, beside), renew);
  })
);

// packages/lexicon/src/device.pendingPush.ts
import * as Effect33 from "effect/Effect";
import * as Schema53 from "effect/Schema";
var Notice2 = lexObject(
  Schema53.Struct({
    admissionSeq: Schema53.Int.check(
      Schema53.isGreaterThanOrEqualTo(1),
      Schema53.isLessThanOrEqualTo(9007199254740991)
    ),
    body: lexString({ maxLength: 280, type: "string" }),
    environment: lexString({
      enum: ["sandbox", "production"],
      type: "string"
    }).pipe(Schema53.decodeTo(Schema53.Literals(["sandbox", "production"]))),
    messageId: lexString({ format: "tid", type: "string" }).pipe(
      Schema53.brand("Lexicon:tid")
    ),
    title: lexString({ maxLength: 128, type: "string" }),
    token: lexString({ maxLength: 512, minLength: 2, type: "string" })
  })
);
var Params18 = lexObject(
  Schema53.Struct({
    recipientDid: lexString({ format: "did", type: "string" }).pipe(
      Schema53.brand("Lexicon:did")
    )
  })
);
var Input17 = Schema53.Undefined;
var Output16 = lexObject(
  Schema53.Struct({ notice: Schema53.optionalKey(Notice2) })
);
var ParamsFromQuery8 = lexObject(
  Schema53.Struct({ recipientDid: Schema53.String })
).pipe(Schema53.decodeTo(Params18));
var encodeParams15 = Effect33.fn("lexicon.encodeParams")(
  function* encodeParams16(params) {
    return entries(
      yield* Schema53.decodeUnknownEffect(Params2)(
        yield* Schema53.encodeEffect(ParamsFromQuery8)(params)
      )
    );
  }
);
var decodeParams15 = Effect33.fn("lexicon.decodeParams")(
  function* decodeParams16(entries2) {
    return yield* Schema53.decodeUnknownEffect(ParamsFromQuery8)(
      parameters(entries2)
    );
  }
);
var ErrorBody16 = XrpcErrorBody;
var Method17 = {
  defaults: {},
  error: ErrorBody16,
  input: Input17,
  inputEncoding: "",
  method: "GET",
  nsid: "sh.mschf.ratking.device.pendingPush",
  output: Output16,
  outputEncoding: "application/json",
  params: Params18,
  path: "/xrpc/sh.mschf.ratking.device.pendingPush"
};

// packages/lexicon/src/device.register.ts
import * as Schema54 from "effect/Schema";
var Params19 = Schema54.Undefined;
var Input18 = lexObject(
  Schema54.Struct({
    did: lexString({ format: "did", type: "string" }).pipe(
      Schema54.brand("Lexicon:did")
    ),
    environment: lexString({
      enum: ["sandbox", "production"],
      type: "string"
    }).pipe(Schema54.decodeTo(Schema54.Literals(["sandbox", "production"]))),
    token: lexString({ maxLength: 512, minLength: 2, type: "string" })
  })
);
var Output17 = lexObject(
  Schema54.Struct({ registered: Schema54.Literal(true) })
);
var ErrorBody17 = XrpcErrorBody;
var Method18 = {
  defaults: {},
  error: ErrorBody17,
  input: Input18,
  inputEncoding: "application/json",
  method: "POST",
  nsid: "sh.mschf.ratking.device.register",
  output: Output17,
  outputEncoding: "application/json",
  params: Params19,
  path: "/xrpc/sh.mschf.ratking.device.register"
};

// packages/mailbox-client/src/device.ts
import { Effect as Effect34, Schema as Schema55 } from "effect";
var registerDevice = Effect34.fn("Mailbox.registerDevice")(
  function* registerDevice2(transport, input) {
    const response = yield* transport.request({
      input: yield* Schema55.encodeEffect(Input18)(input),
      method: "POST",
      nsid: Method18.nsid,
      params: void 0
    });
    if (response.status !== 200 || response.kind !== "json") {
      return yield* new MailboxClientError({
        reason: "Device registration refused",
        status: response.status
      });
    }
    return yield* Schema55.decodeUnknownEffect(Output17)(response.body);
  },
  Effect34.mapError(clientError)
);
var readPendingPush = Effect34.fn("Mailbox.readPendingPush")(
  function* readPendingPush2(transport, recipientDid) {
    const params = yield* Schema55.decodeUnknownEffect(
      Schema55.toType(Params18)
    )({ recipientDid });
    const response = yield* transport.request({
      input: void 0,
      method: "GET",
      nsid: Method17.nsid,
      params: yield* Schema55.encodeEffect(Params18)(params)
    });
    if (response.status !== 200 || response.kind !== "json") {
      return yield* new MailboxClientError({
        reason: "Device projection unavailable",
        status: response.status
      });
    }
    return yield* Schema55.decodeUnknownEffect(Output16)(response.body);
  },
  (effect2) => effect2.pipe(
    Effect34.mapError(
      () => new MailboxClientError({ reason: "Device projection unavailable" })
    )
  )
);

// packages/lexicon/src/mailbox.listTraffic.ts
import * as Effect35 from "effect/Effect";
import * as Schema56 from "effect/Schema";
var CriticalCount = lexObject(
  Schema56.Struct({
    count: Schema56.Int.check(
      Schema56.isGreaterThanOrEqualTo(1),
      Schema56.isLessThanOrEqualTo(9007199254740991)
    ),
    day: Schema56.String,
    senderDid: lexString({ format: "did", type: "string" }).pipe(
      Schema56.brand("Lexicon:did")
    )
  })
);
var Via2 = lexObject(
  Schema56.Struct({
    desk: lexString({ maxLength: 256, minLength: 1, type: "string" }),
    deskDid: lexString({ format: "did", type: "string" }).pipe(
      Schema56.brand("Lexicon:did")
    ),
    run: PassRun
  })
);
var Entry = lexObject(
  Schema56.Struct({
    body: Schema56.optionalKey(
      lexString({
        description: "UTF-8 body of a signed plaintext message, verified at admission. Absent for encrypted messages.",
        type: "string"
      })
    ),
    ciphertextSize: Schema56.Int.check(
      Schema56.isGreaterThanOrEqualTo(0),
      Schema56.isLessThanOrEqualTo(9007199254740991)
    ),
    messageId: lexString({ format: "tid", type: "string" }).pipe(
      Schema56.brand("Lexicon:tid")
    ),
    recipientDid: lexString({ format: "did", type: "string" }).pipe(
      Schema56.brand("Lexicon:did")
    ),
    recipientSeq: Schema56.Int.check(
      Schema56.isGreaterThanOrEqualTo(1),
      Schema56.isLessThanOrEqualTo(9007199254740991)
    ),
    resolvedFrom: Schema56.optionalKey(
      lexString({
        description: "The name the sender addressed, when it resolved to this recipient through a role or a successor.",
        maxLength: 128,
        type: "string"
      })
    ),
    senderDid: lexString({ format: "did", type: "string" }).pipe(
      Schema56.brand("Lexicon:did")
    ),
    seq: Schema56.Int.check(
      Schema56.isGreaterThanOrEqualTo(1),
      Schema56.isLessThanOrEqualTo(9007199254740991)
    ),
    state: lexString({
      knownValues: [
        "accepted",
        "queued",
        "delivered",
        "acked",
        "expired",
        "failed"
      ],
      type: "string"
    }),
    time: lexString({ format: "datetime", type: "string" }).pipe(
      Schema56.brand("Lexicon:datetime")
    ),
    via: Schema56.optionalKey(Via2)
  })
);
var Window = lexObject(
  Schema56.Struct({
    discardedThrough: Schema56.Int.check(
      Schema56.isGreaterThanOrEqualTo(0),
      Schema56.isLessThanOrEqualTo(9007199254740991)
    ),
    generation: lexString({
      description: "All logs currently report legacy. A replacement or rollback can go unnoticed. Readers must not store or rely on this value until unique IDs are available. The existing log keeps legacy permanently; only new logs will get fresh IDs.",
      maxLength: 128,
      minLength: 1,
      type: "string"
    }),
    high: Schema56.Int.check(
      Schema56.isGreaterThanOrEqualTo(0),
      Schema56.isLessThanOrEqualTo(9007199254740991)
    ),
    oldest: Schema56.optionalKey(
      Schema56.Int.check(
        Schema56.isGreaterThanOrEqualTo(1),
        Schema56.isLessThanOrEqualTo(9007199254740991)
      )
    ),
    start: Schema56.optionalKey(
      lexString({
        description: "Observation time of the first retained step, not a minimum time or a promise about delayed receipts.",
        format: "datetime",
        type: "string"
      }).pipe(Schema56.brand("Lexicon:datetime"))
    )
  })
);
var Gap = lexObject(
  Schema56.Struct({
    error: lexString({ enum: ["TrafficGap"], type: "string" }).pipe(
      Schema56.decodeTo(Schema56.Literals(["TrafficGap"]))
    ),
    reason: lexString({
      description: "Readers must stop without advancing the checkpoint, even for an unknown reason.",
      knownValues: ["expired", "generation"],
      type: "string"
    }),
    window: Window
  })
);
var Params20 = lexObject(
  Schema56.Struct({
    cursor: Schema56.optionalKey(Schema56.String),
    generation: Schema56.optionalKey(
      lexString({
        description: "Implies window=true. Do not save or rely on generation until new logs receive unique IDs.",
        maxLength: 128,
        minLength: 1,
        type: "string"
      })
    ),
    limit: Schema56.optionalKey(
      Schema56.Int.check(
        Schema56.isGreaterThanOrEqualTo(1),
        Schema56.isLessThanOrEqualTo(100)
      )
    ),
    window: Schema56.optionalKey(Schema56.Boolean)
  })
);
var Input19 = Schema56.Undefined;
var Output18 = lexObject(
  Schema56.Struct({
    criticalCounts: Schema56.optionalKey(
      Schema56.Array(CriticalCount).check(
        Schema56.isMinLength(0),
        Schema56.isMaxLength(100)
      )
    ),
    cursor: Schema56.String,
    events: Schema56.Array(Entry).check(
      Schema56.isMinLength(0),
      Schema56.isMaxLength(100)
    ),
    window: Schema56.optionalKey(Window)
  })
);
var ParamsFromQuery9 = lexObject(
  Schema56.Struct({
    cursor: Schema56.optionalKey(Schema56.String),
    generation: Schema56.optionalKey(Schema56.String),
    limit: Schema56.optionalKey(Schema56.FiniteFromString),
    window: Schema56.optionalKey(BooleanFromQuery)
  })
).pipe(Schema56.decodeTo(Params20));
var encodeParams17 = Effect35.fn("lexicon.encodeParams")(
  function* encodeParams18(params) {
    return entries(
      yield* Schema56.decodeUnknownEffect(Params2)(
        yield* Schema56.encodeEffect(ParamsFromQuery9)(params)
      )
    );
  }
);
var decodeParams17 = Effect35.fn("lexicon.decodeParams")(
  function* decodeParams18(entries2) {
    return yield* Schema56.decodeUnknownEffect(ParamsFromQuery9)(
      parameters(entries2)
    );
  }
);
var ErrorBody18 = XrpcErrorBody;
var Method19 = {
  defaults: { limit: 50 },
  error: ErrorBody18,
  input: Input19,
  inputEncoding: "",
  method: "GET",
  nsid: "sh.mschf.ratking.mailbox.listTraffic",
  output: Output18,
  outputEncoding: "application/json",
  params: Params20,
  path: "/xrpc/sh.mschf.ratking.mailbox.listTraffic"
};

// packages/lexicon/src/mailbox.waitingState.ts
import * as Effect36 from "effect/Effect";
import * as Schema57 from "effect/Schema";
var Params21 = lexObject(
  Schema57.Struct({
    messageId: lexString({ format: "tid", type: "string" }).pipe(
      Schema57.brand("Lexicon:tid")
    ),
    recipientDid: lexString({ format: "did", type: "string" }).pipe(
      Schema57.brand("Lexicon:did")
    ),
    senderDid: lexString({ format: "did", type: "string" }).pipe(
      Schema57.brand("Lexicon:did")
    )
  })
);
var Input20 = Schema57.Undefined;
var Output19 = lexObject(
  Schema57.Struct({
    state: lexString({
      enum: ["waiting", "listed", "settled", "notHere"],
      type: "string"
    }).pipe(
      Schema57.decodeTo(
        Schema57.Literals(["waiting", "listed", "settled", "notHere"])
      )
    )
  })
);
var ParamsFromQuery10 = lexObject(
  Schema57.Struct({
    messageId: Schema57.String,
    recipientDid: Schema57.String,
    senderDid: Schema57.String
  })
).pipe(Schema57.decodeTo(Params21));
var encodeParams19 = Effect36.fn("lexicon.encodeParams")(
  function* encodeParams20(params) {
    return entries(
      yield* Schema57.decodeUnknownEffect(Params2)(
        yield* Schema57.encodeEffect(ParamsFromQuery10)(params)
      )
    );
  }
);
var decodeParams19 = Effect36.fn("lexicon.decodeParams")(
  function* decodeParams20(entries2) {
    return yield* Schema57.decodeUnknownEffect(ParamsFromQuery10)(
      parameters(entries2)
    );
  }
);
var ErrorBody19 = XrpcErrorBody;
var Method20 = {
  defaults: {},
  error: ErrorBody19,
  input: Input20,
  inputEncoding: "",
  method: "GET",
  nsid: "sh.mschf.ratking.mailbox.waitingState",
  output: Output19,
  outputEncoding: "application/json",
  params: Params21,
  path: "/xrpc/sh.mschf.ratking.mailbox.waitingState"
};

// packages/mailbox-client/src/feed.ts
import { Effect as Effect37, Schema as Schema58 } from "effect";
var Page = Schema58.Struct({
  events: Schema58.Array(
    Schema58.Struct({
      messageId: Schema58.String,
      recipientDid: Schema58.String,
      recipientSeq: Schema58.Int,
      senderDid: Schema58.String,
      seq: Schema58.Int,
      state: Schema58.String,
      time: Schema58.String.check(
        Schema58.makeFilter((time) => Number.isFinite(Date.parse(time)))
      )
    })
  )
});
var observations = (events) => events.map((event) => ({
  at: Date.parse(event.time),
  id: event.messageId,
  number: event.recipientSeq,
  recipient: event.recipientDid,
  sender: event.senderDid,
  seq: event.seq,
  state: event.state
}));
var isRefusal = Schema58.is(
  Schema58.Struct({ error: Schema58.Literal("InvalidCursor") })
);
var readFeed = Effect37.fn("Mailbox.readFeed")(
  function* readFeed2(transport, after, limit) {
    const response = yield* transport.request({
      input: void 0,
      method: "GET",
      nsid: Method19.nsid,
      params: { cursor: String(after), limit }
    });
    if (response.kind === "json" && isRefusal(response.body)) {
      return "refused";
    }
    if (response.status !== 200 || response.kind !== "json") {
      return yield* new MailboxClientError({ reason: "Mail feed unavailable" });
    }
    const { events } = yield* Schema58.decodeUnknownEffect(Page)(response.body);
    return observations(events);
  },
  (effect2) => effect2.pipe(
    timeout("10 seconds"),
    Effect37.mapError(
      () => new MailboxClientError({ reason: "Mail feed unavailable" })
    )
  )
);
var boundsOf = ({
  discardedThrough,
  high,
  oldest,
  start
}) => {
  if (oldest === void 0) {
    return discardedThrough === high && start === void 0 ? { discardedThrough, high } : void 0;
  }
  return start !== void 0 && discardedThrough < oldest && oldest <= high ? { discardedThrough, high, oldest } : void 0;
};
var unavailable2 = () => new MailboxClientError({ reason: "Mail feed unavailable" });
var noProgress = Schema58.is(
  Schema58.Struct({
    cursor: Schema58.optionalKey(Schema58.Never),
    events: Schema58.optionalKey(Schema58.Never)
  })
);
var validProgress = ({ cursor, events }, from2, limit) => cursor === String(events.at(-1)?.seq ?? from2) && events.length <= limit && events.every(({ seq }, i) => seq > (events[i - 1]?.seq ?? from2));
var checkedPage = (page, bounds, after, limit) => {
  const from2 = after ?? bounds.discardedThrough;
  const { events } = page;
  const end = events.at(-1)?.seq ?? from2;
  if (from2 < bounds.discardedThrough || from2 > bounds.high || !validProgress(page, from2, limit) || end > bounds.high || events.length < limit && end !== bounds.high || bounds.oldest !== void 0 && from2 < bounds.oldest && events[0]?.seq !== bounds.oldest) {
    return void 0;
  }
  return { bounds, events: observations(events), kind: "page" };
};
var readWindow = Effect37.fn("Mailbox.readWindow")(
  function* readWindow2(transport, after, limit) {
    const response = yield* transport.request({
      input: void 0,
      method: "GET",
      nsid: Method19.nsid,
      params: {
        ...after === void 0 ? void 0 : { cursor: String(after) },
        limit,
        window: true
      }
    });
    if (response.kind !== "json") {
      return yield* unavailable2();
    }
    const { body, status } = response;
    if (status === 400 && isRefusal(body)) {
      return { kind: "refused" };
    }
    if (status === 410) {
      const gap = yield* Schema58.decodeUnknownEffect(Gap)(body);
      const bounds2 = boundsOf(gap.window);
      if (!bounds2 || !noProgress(body) || gap.reason === "expired" && (after === void 0 || after >= bounds2.discardedThrough)) {
        return yield* unavailable2();
      }
      const reason = gap.reason === "expired" || gap.reason === "generation" ? gap.reason : "unknown";
      return { bounds: bounds2, kind: "gap", reason };
    }
    if (status !== 200) {
      return yield* unavailable2();
    }
    const page = yield* Schema58.decodeUnknownEffect(Output18)(body);
    if (page.window === void 0) {
      if (!validProgress(page, after ?? 0, limit)) {
        return yield* unavailable2();
      }
      return { events: observations(page.events), kind: "legacy" };
    }
    const bounds = boundsOf(page.window);
    const checked = bounds === void 0 ? void 0 : checkedPage(page, bounds, after, limit);
    if (checked === void 0) {
      return yield* unavailable2();
    }
    return checked;
  },
  (effect2) => effect2.pipe(timeout("10 seconds"), Effect37.mapError(unavailable2))
);
var readLetterState = Effect37.fn("Mailbox.readLetterState")(
  function* readLetterState2(transport, { id, recipient, sender }) {
    const response = yield* transport.request({
      input: void 0,
      method: "GET",
      nsid: Method20.nsid,
      params: { messageId: id, recipientDid: recipient, senderDid: sender }
    });
    if (response.status !== 200 || response.kind !== "json") {
      return yield* new MailboxClientError({
        reason: "Letter state unavailable"
      });
    }
    const { state } = yield* Schema58.decodeUnknownEffect(Output19)(
      response.body
    );
    return state;
  },
  (effect2) => effect2.pipe(
    timeout("3 seconds"),
    Effect37.mapError(
      () => new MailboxClientError({ reason: "Letter state unavailable" })
    )
  )
);

// packages/lexicon/src/mailbox.nameHealth.ts
import * as Effect38 from "effect/Effect";
import * as Schema59 from "effect/Schema";
var Lease = lexObject(
  Schema59.Struct({
    expiresAt: lexString({ format: "datetime", type: "string" }).pipe(
      Schema59.brand("Lexicon:datetime")
    ),
    generation: Schema59.Int.check(
      Schema59.isGreaterThanOrEqualTo(1),
      Schema59.isLessThanOrEqualTo(9007199254740991)
    ),
    holder: Schema59.String,
    pane: Schema59.optionalKey(Schema59.String)
  })
);
var Wake = lexObject(
  Schema59.Struct({
    id: lexString({ format: "tid", type: "string" }).pipe(
      Schema59.brand("Lexicon:tid")
    ),
    recordedAt: lexString({ format: "datetime", type: "string" }).pipe(
      Schema59.brand("Lexicon:datetime")
    ),
    sender: lexString({ format: "did", type: "string" }).pipe(
      Schema59.brand("Lexicon:did")
    ),
    seq: Schema59.optionalKey(
      Schema59.Int.check(
        Schema59.isGreaterThanOrEqualTo(1),
        Schema59.isLessThanOrEqualTo(9007199254740991)
      )
    ),
    woke: Schema59.Boolean
  })
);
var Params22 = lexObject(
  Schema59.Struct({
    name: lexString({ maxLength: 128, type: "string" }),
    recipientDid: lexString({ format: "did", type: "string" }).pipe(
      Schema59.brand("Lexicon:did")
    )
  })
);
var Input21 = Schema59.Undefined;
var Output20 = lexObject(
  Schema59.Struct({
    complete: Schema59.Boolean,
    lastAck: Schema59.optionalKey(
      lexString({ format: "datetime", type: "string" }).pipe(
        Schema59.brand("Lexicon:datetime")
      )
    ),
    lastTurnStartedAt: Schema59.optionalKey(
      lexString({
        description: "Latest observed working record for the current lease holder.",
        format: "datetime",
        type: "string"
      }).pipe(Schema59.brand("Lexicon:datetime"))
    ),
    lease: Schema59.optionalKey(Lease),
    newestWaitingAt: Schema59.optionalKey(
      Schema59.NullOr(
        lexString({
          description: "Admission time of the last letter in admission order that qualifies for waitingSince, regardless of age. Null when waitingSince is null. This may be earlier than waitingSince if the clock moved backwards.",
          format: "datetime",
          type: "string"
        }).pipe(Schema59.brand("Lexicon:datetime"))
      )
    ),
    oldestUndeliveredAt: Schema59.optionalKey(
      lexString({ format: "datetime", type: "string" }).pipe(
        Schema59.brand("Lexicon:datetime")
      )
    ),
    oldestWake: Schema59.optionalKey(Wake),
    oldestWakeSinceAck: Schema59.optionalKey(Wake),
    quietUnacked: Schema59.Int.check(
      Schema59.isGreaterThanOrEqualTo(0),
      Schema59.isLessThanOrEqualTo(9007199254740991)
    ),
    retired: Schema59.optionalKey(Schema59.Boolean),
    undelivered: Schema59.optionalKey(
      Schema59.Int.check(
        Schema59.isGreaterThanOrEqualTo(0),
        Schema59.isLessThanOrEqualTo(9007199254740991)
      )
    ),
    waitingSince: Schema59.optionalKey(
      Schema59.NullOr(
        lexString({
          description: "Admission time of the first unexpired accepted or queued letter in admission order after the highest admission currently delivered, acknowledged or individually listed and still open. Null means no letter qualifies, not that all letters have been read. Older servers may omit either field. Current servers omit both when they cannot establish the boundary or either endpoint time. If letter 2 was delivered and then failed or expired, an older open letter 1 can surface again, causing an early or false warning. Admission sequence decides order even when the clock runs backwards.",
          format: "datetime",
          type: "string"
        }).pipe(Schema59.brand("Lexicon:datetime"))
      )
    ),
    wakesSinceAck: Schema59.optionalKey(
      Schema59.Int.check(
        Schema59.isGreaterThanOrEqualTo(0),
        Schema59.isLessThanOrEqualTo(9007199254740991)
      )
    )
  })
);
var ParamsFromQuery11 = lexObject(
  Schema59.Struct({ name: Schema59.String, recipientDid: Schema59.String })
).pipe(Schema59.decodeTo(Params22));
var encodeParams21 = Effect38.fn("lexicon.encodeParams")(
  function* encodeParams22(params) {
    return entries(
      yield* Schema59.decodeUnknownEffect(Params2)(
        yield* Schema59.encodeEffect(ParamsFromQuery11)(params)
      )
    );
  }
);
var decodeParams21 = Effect38.fn("lexicon.decodeParams")(
  function* decodeParams22(entries2) {
    return yield* Schema59.decodeUnknownEffect(ParamsFromQuery11)(
      parameters(entries2)
    );
  }
);
var ErrorBody20 = XrpcErrorBody;
var Method21 = {
  defaults: {},
  error: ErrorBody20,
  input: Input21,
  inputEncoding: "",
  method: "GET",
  nsid: "sh.mschf.ratking.mailbox.nameHealth",
  output: Output20,
  outputEncoding: "application/json",
  params: Params22,
  path: "/xrpc/sh.mschf.ratking.mailbox.nameHealth"
};

// packages/mailbox-client/src/health.ts
import { DateTime as DateTime3, Effect as Effect39, Schema as Schema60 } from "effect";
var Wake2 = Schema60.Struct({
  at: Schema60.Finite,
  id: Schema60.String,
  sender: Schema60.String,
  seq: Wake.schema.fields.seq
});
var MailboxHealth = Schema60.Struct({
  complete: Schema60.Boolean,
  lastAck: Schema60.NullOr(Schema60.Finite),
  lastTurnStartedAt: Schema60.optionalKey(Schema60.Finite),
  lease: Schema60.NullOr(
    Schema60.Struct({
      expiresAt: Schema60.Finite,
      generation: Schema60.Int,
      holder: Schema60.String,
      pane: Schema60.NullOr(Schema60.String)
    })
  ),
  newestWaitingAt: Schema60.optionalKey(Schema60.NullOr(Schema60.Finite)),
  oldestUndeliveredAt: Schema60.optionalKey(Schema60.Finite),
  oldestWake: Schema60.NullOr(Wake2),
  oldestWakeSinceAck: Schema60.optionalKey(Schema60.NullOr(Wake2)),
  quietUnacked: Schema60.Int.check(Schema60.isGreaterThanOrEqualTo(0)),
  retired: Schema60.optionalKey(Schema60.Boolean),
  undelivered: Output20.schema.fields.undelivered,
  waitingSince: Schema60.optionalKey(Schema60.NullOr(Schema60.Finite))
});
var LeaseExpiryMillis = Schema60.Int.check(
  Schema60.isGreaterThanOrEqualTo(Date.UTC(2e3, 0, 1))
);
var decodeLeaseExpiry = (value) => Schema60.decodeEffect(Schema60.DateTimeUtcFromString)(value).pipe(
  Effect39.map(DateTime3.toEpochMillis),
  Effect39.flatMap(Schema60.decodeEffect(LeaseExpiryMillis))
);
var readMailboxHealth = Effect39.fn("Mailbox.readHealth")(
  function* readMailboxHealth2(transport, did, name) {
    const params = yield* Schema60.decodeUnknownEffect(
      Schema60.toType(Params22)
    )({ name, recipientDid: did });
    const response = yield* transport.request({
      input: void 0,
      method: "GET",
      nsid: Method21.nsid,
      params: yield* Schema60.encodeEffect(Params22)(params)
    });
    if (response.status !== 200 || response.kind !== "json") {
      return yield* new MailboxClientError({
        reason: "Health projection unavailable (operator or health reader credentials required)"
      });
    }
    const value = yield* Schema60.decodeUnknownEffect(Output20)(
      response.body
    );
    const facts = {
      complete: value.complete,
      ...value.retired === void 0 ? void 0 : { retired: value.retired },
      lastAck: value.lastAck === void 0 ? null : Date.parse(value.lastAck),
      ...value.lastTurnStartedAt === void 0 ? void 0 : { lastTurnStartedAt: Date.parse(value.lastTurnStartedAt) },
      lease: value.lease === void 0 ? null : {
        expiresAt: yield* decodeLeaseExpiry(value.lease.expiresAt),
        generation: value.lease.generation,
        holder: value.lease.holder,
        pane: value.lease.pane ?? null
      },
      ...value.oldestUndeliveredAt === void 0 ? void 0 : { oldestUndeliveredAt: Date.parse(value.oldestUndeliveredAt) },
      ...value.newestWaitingAt === void 0 ? void 0 : {
        newestWaitingAt: value.newestWaitingAt === null ? null : Date.parse(value.newestWaitingAt)
      },
      ...value.waitingSince === void 0 ? void 0 : {
        waitingSince: value.waitingSince === null ? null : Date.parse(value.waitingSince)
      },
      ...value.undelivered === void 0 ? void 0 : { undelivered: value.undelivered },
      oldestWake: value.oldestWake === void 0 ? null : {
        at: Date.parse(value.oldestWake.recordedAt),
        id: value.oldestWake.id,
        sender: value.oldestWake.sender
      },
      quietUnacked: value.quietUnacked
    };
    if (value.wakesSinceAck === void 0) {
      return yield* Schema60.decodeEffect(MailboxHealth)(facts);
    }
    const since = value.oldestWakeSinceAck;
    return yield* Schema60.decodeEffect(MailboxHealth)({
      ...facts,
      oldestWakeSinceAck: since === void 0 ? null : {
        at: Date.parse(since.recordedAt),
        id: since.id,
        sender: since.sender,
        ...since.seq === void 0 ? void 0 : { seq: since.seq }
      }
    });
  },
  (effect2) => effect2.pipe(timeout("10 seconds"), Effect39.mapError(clientError))
);

// packages/lexicon/src/identity.listRetired.ts
import * as Effect40 from "effect/Effect";
import * as Schema61 from "effect/Schema";
var Params23 = lexObject(
  Schema61.Struct({
    cursor: Schema61.optionalKey(
      lexString({ maxLength: 128, type: "string" })
    ),
    limit: Schema61.optionalKey(
      Schema61.Int.check(
        Schema61.isGreaterThanOrEqualTo(1),
        Schema61.isLessThanOrEqualTo(100)
      )
    ),
    snapshot: Schema61.optionalKey(Schema61.Boolean)
  })
);
var Input22 = Schema61.Undefined;
var Output21 = lexObject(
  Schema61.Struct({
    cursor: Schema61.optionalKey(
      lexString({ maxLength: 128, type: "string" })
    ),
    retired: Schema61.Array(Retirement).check(
      Schema61.isMinLength(0),
      Schema61.isMaxLength(100)
    )
  })
);
var ParamsFromQuery12 = lexObject(
  Schema61.Struct({
    cursor: Schema61.optionalKey(Schema61.String),
    limit: Schema61.optionalKey(Schema61.FiniteFromString),
    snapshot: Schema61.optionalKey(BooleanFromQuery)
  })
).pipe(Schema61.decodeTo(Params23));
var encodeParams23 = Effect40.fn("lexicon.encodeParams")(
  function* encodeParams24(params) {
    return entries(
      yield* Schema61.decodeUnknownEffect(Params2)(
        yield* Schema61.encodeEffect(ParamsFromQuery12)(params)
      )
    );
  }
);
var decodeParams23 = Effect40.fn("lexicon.decodeParams")(
  function* decodeParams24(entries2) {
    return yield* Schema61.decodeUnknownEffect(ParamsFromQuery12)(
      parameters(entries2)
    );
  }
);
var ErrorBody21 = XrpcErrorBody;
var Method22 = {
  defaults: { limit: 100 },
  error: ErrorBody21,
  input: Input22,
  inputEncoding: "",
  method: "GET",
  nsid: "sh.mschf.ratking.identity.listRetired",
  output: Output21,
  outputEncoding: "application/json",
  params: Params23,
  path: "/xrpc/sh.mschf.ratking.identity.listRetired"
};

// packages/mailbox-client/src/retirements.ts
import { Effect as Effect41, Schema as Schema62 } from "effect";
var readRetirements = Effect41.fn("Mailbox.readRetirements")(
  function* readRetirements2(transport) {
    let cursor;
    const names = [];
    for (let page = 0; page < 100; page += 1) {
      const response = yield* transport.request({
        input: void 0,
        method: "GET",
        nsid: Method22.nsid,
        params: {
          ...cursor === void 0 ? void 0 : { cursor },
          limit: 100
        }
      });
      if (response.status !== 200 || response.kind !== "json") {
        return yield* new MailboxClientError({
          reason: "Retirement observations unavailable"
        });
      }
      const output = yield* Schema62.decodeUnknownEffect(Output21)(
        response.body
      );
      names.push(...output.retired.map((item) => item.name));
      ({ cursor } = output);
      if (cursor === void 0) {
        return names;
      }
    }
    return yield* new MailboxClientError({
      reason: "Retirement scan exceeded 100 pages"
    });
  },
  (effect2) => effect2.pipe(
    timeout(OPERATION_MS),
    Effect41.mapError(clientError)
  )
);

// packages/lexicon/turns.ts
import { Array as Arr, Schema as Schema64 } from "effect";

// packages/lexicon/src/agentgraph.turn.ts
import * as Schema63 from "effect/Schema";
var Main10 = lexObject(
  Schema63.Struct({
    $type: Schema63.Literal("sh.mschf.agentgraph.turn"),
    agent: Schema63.String.check(
      Schema63.isPattern(
        /^(?:[a-z0-9]+(?:-[a-z0-9]+)*\/)?[a-z][a-z0-9_-]{0,31}$/u
      )
    ),
    at: lexString({ format: "datetime", type: "string" }).pipe(
      Schema63.brand("Lexicon:datetime")
    ),
    generation: Schema63.optionalKey(
      Schema63.Int.check(
        Schema63.isGreaterThanOrEqualTo(0),
        Schema63.isLessThanOrEqualTo(9007199254740991)
      )
    ),
    reason: Schema63.optionalKey(Schema63.String.check(Schema63.isMaxLength(280))),
    session: Schema63.String.check(
      Schema63.isMinLength(1),
      Schema63.isMaxLength(128)
    ),
    state: lexString({
      enum: ["working", "done", "blocked", "idle", "crashed"],
      type: "string"
    }).pipe(
      Schema63.decodeTo(
        Schema63.Literals(["working", "done", "blocked", "idle", "crashed"])
      )
    ),
    stopReason: Schema63.optionalKey(
      lexString({
        enum: ["stop", "aborted", "error", "length"],
        type: "string"
      }).pipe(
        Schema63.decodeTo(Schema63.Literals(["stop", "aborted", "error", "length"]))
      )
    ),
    turnId: Schema63.String.check(
      Schema63.isPattern(/^.+:[0-9]+$/u),
      Schema63.isMaxLength(128)
    ),
    version: lexString({ enum: ["0.1"], type: "string" }).pipe(
      Schema63.decodeTo(Schema63.Literals(["0.1"]))
    )
  }),
  true
).check(
  Schema63.makeFilter(
    (value) => !("generation" in value) || value.state === "crashed",
    { expected: "generation: allowed only when state is crashed" }
  )
);

// packages/lexicon/turns.ts
var Turn = Main10.check(
  Schema64.makeFilter(
    (value) => value.turnId.startsWith(`${value.session}:`) && Number.isSafeInteger(
      Number(value.turnId.slice(value.session.length + 1))
    ) && (value.stopReason === void 0 || value.state === "done") && (value.reason === void 0 || value.state === "blocked" || value.state === "crashed"),
    {
      expected: "session:n turnId; stopReason only on done; reason only on blocked or crashed"
    }
  )
);

// packages/mailbox-client/src/turn-health.ts
import { Effect as Effect42, Option as Option6, Schema as Schema65 } from "effect";
var readTurnHealth = Effect42.fn("Mailbox.readTurnHealth")(
  function* readTurnHealth2(transport, did, name, session, startsOnly) {
    let cursor = "0";
    let last = null;
    for (let page = 0; page < 100; page += 1) {
      const response = yield* transport.request({
        input: void 0,
        method: "GET",
        nsid: Method19.nsid,
        params: { cursor, limit: 100 }
      });
      if (response.status !== 200 || response.kind !== "json") {
        return yield* new MailboxClientError({
          reason: "Turn record observations unavailable"
        });
      }
      const output = yield* Schema65.decodeUnknownEffect(Output18)(
        response.body
      );
      for (const event of output.events) {
        if (event.senderDid !== did) {
          continue;
        }
        const text = event.body ?? "";
        const payload = Schema65.decodeOption(PayloadJson)(text);
        const body = Option6.match(payload, {
          onNone: () => text,
          onSome: (value) => value.body
        });
        const record = Schema65.decodeOption(Schema65.fromJsonString(Turn))(body);
        if (Option6.isSome(record) && record.value.agent === name && record.value.session === session && (startsOnly !== true || record.value.state === "working") && (last === null || record.value.at > last.at)) {
          last = {
            at: record.value.at,
            state: record.value.state,
            turnId: record.value.turnId
          };
        }
      }
      ({ cursor } = output);
      if (output.events.length < 100) {
        return last;
      }
    }
    return yield* new MailboxClientError({
      reason: "Turn record scan exceeded 100 pages"
    });
  },
  (effect2) => effect2.pipe(timeout("10 seconds"), Effect42.mapError(clientError))
);

// packages/mailbox-client/src/prepare.ts
var ownBrand = /* @__PURE__ */ Symbol("OwnIdentity");
var identities = /* @__PURE__ */ new WeakMap();
var ownIdentity = Effect43.fn("Mailbox.ownIdentity")(
  function* ownIdentity2(value) {
    const identity = "sign" in value ? value : yield* Schema66.decodeUnknownEffect(Identity2)(value).pipe(
      Effect43.mapError(clientError)
    );
    yield* signingFor(identity).pipe(Effect43.mapError(clientError));
    const handle = Object.freeze({
      [ownBrand]: true
    });
    identities.set(handle, identity);
    return handle;
  }
);
var SendOutcomes = Data2.taggedEnum();
var PreparedMailbox = class extends Context12.Service()("mailbox/PreparedMailbox") {
};
var seal3 = Effect43.fn("Mailbox.sealPayload")(function* seal4(to, body, opts) {
  const client = yield* PreparedMailbox;
  return yield* client.sealPayload(to, body, opts);
});
var sendSealed = Effect43.fn("Mailbox.sendSealed")(function* sendSealed2(envelope, fence) {
  const client = yield* PreparedMailbox;
  return yield* client.sendSealed(envelope, fence);
});
var failure2 = (reason) => new MailboxClientError({ reason });
var invalidPeer = (reason) => new MailboxClientError({ error: "InvalidPeerDocument", reason });
var directIntent = { wakeReason: "to", woke: true };
var sameDocument = (a, b) => base64url2(canonical(a)) === base64url2(canonical(b));
var neverChanges = (document) => [
  document,
  document.authentication,
  document.keyAgreement,
  document.verificationMethod,
  ...document.verificationMethod.flatMap((method) => [
    method,
    method.publicKeyJwk
  ])
].every((part) => Object.isFrozen(part));
var checkedForever = /* @__PURE__ */ new WeakMap();
var checkPeer = Effect43.fnUntraced(function* checkPeer2(value) {
  const peer = yield* Schema66.decodeUnknownEffect(Document)(value);
  yield* Schema66.decodeUnknownEffect(Schema66.toType(DidDocument))(value);
  if (neverChanges(value)) {
    checkedForever.set(value, peer);
  }
  return peer;
}, Effect43.mapError(clientError));
var prepare = Effect43.fn("Mailbox.prepare")(function* prepare2(options) {
  const identity = identities.get(options.own);
  if (identity === void 0) {
    return yield* failure2("Unknown own identity handle");
  }
  const peers = /* @__PURE__ */ new Map();
  for (const value of options.peers) {
    const peer = checkedForever.get(value) ?? (yield* checkPeer(value));
    const existing = peers.get(peer.id);
    if (existing !== void 0 && !sameDocument(existing, peer)) {
      return yield* failure2("Conflicting peer documents");
    }
    peers.set(peer.id, peer);
  }
  const resolverLayer = documentResolver(
    (did) => Effect43.sync(() => peers.get(did))
  );
  const config = {
    documents: [],
    endpoint: options.endpoint,
    identity,
    serviceDid: options.serviceDid
  };
  if (options.onRetryMetric !== void 0) {
    Object.assign(config, { onRetryMetric: options.onRetryMetric });
  }
  const authLayer = transportLayer(
    options.endpoint,
    `${options.serviceDid.replace(/#mailbox$/u, "")}#mailbox`,
    identity
  );
  const context = yield* Layer6.build(
    clientLayer.pipe(Layer6.provide(authLayer))
  );
  const client = Context12.get(context, MailboxClient);
  const transportContext = yield* Layer6.build(authLayer);
  const transport = Context12.get(transportContext, Transport);
  const resolverContext = yield* Layer6.build(resolverLayer);
  const resolver = Context12.get(resolverContext, DidResolver);
  const mailboxContext = yield* Layer6.build(layer(config, resolverLayer));
  const mailbox = Context12.get(mailboxContext, RatKingMailbox);
  const signingKey = yield* signingFor(identity).pipe(
    Effect43.mapError(clientError)
  );
  const payloads = /* @__PURE__ */ new WeakMap();
  const copies = /* @__PURE__ */ new WeakMap();
  let consuming = false;
  const sealEnvelopeForPeer = Effect43.fn("Mailbox.seal")(
    function* sealEnvelopeForPeer2(to, body, opts) {
      const now = yield* Clock7.currentTimeMillis;
      const messageId = randomTid(now);
      const text = yield* Effect43.try({
        catch: () => new MailboxClientError({ reason: "Invalid message body factory" }),
        try: () => Match4.value(body).pipe(
          Match4.when(Match4.string, (value) => value),
          Match4.orElse((factory) => factory(messageId))
        )
      });
      const raw = {
        aad: {
          messageId,
          recipientDid: to,
          recipientKeyId: `${to}#encryption`,
          senderDid: identity.did
        },
        body: new TextEncoder().encode(text),
        suite: opts?.encrypt === false ? plaintextSuite : suite,
        version: 1
      };
      if (opts?.expiresAt !== void 0) {
        Object.assign(raw.aad, { expiresAt: opts.expiresAt });
      }
      if (opts?.replyTo !== void 0) {
        Object.assign(raw, { replyTo: opts.replyTo });
      }
      if (opts?.urgent !== void 0) {
        Object.assign(raw, { urgent: opts.urgent });
      }
      const payload = yield* Schema66.decodeUnknownEffect(
        Schema66.toType(SigningPayload)
      )(raw).pipe(Effect43.mapError(clientError));
      const recipient = plaintext(payload) ? {} : {
        recipientKey: yield* resolver.resolve(
          to,
          `${to}#encryption`,
          "keyAgreement"
        )
      };
      const envelope = yield* seal({
        ...recipient,
        payload,
        recipientKeyId: `${to}#encryption`,
        signingKey,
        signingKeyId: `${identity.did}#atproto`
      }).pipe(Effect43.mapError(clientError));
      payloads.set(envelope, payload);
      return envelope;
    }
  );
  const submit = Effect43.fn("Mailbox.sendSealed")(function* submit2(envelope, fence, intent = directIntent) {
    if (envelope.aad.senderDid !== identity.did || fence !== void 0 && fence.did !== identity.did) {
      return SendOutcomes.NotAttempted({
        reason: "Sender identity or fence mismatch"
      });
    }
    const raw = { envelope, ...intent };
    if (fence !== void 0) {
      Object.assign(raw, {
        generation: fence.generation,
        leaseId: fence.leaseId
      });
    }
    const decoded = yield* Schema66.decodeUnknownEffect(
      Schema66.toType(Input9)
    )(raw).pipe(Effect43.mapError(clientError), Effect43.result);
    if (Result5.isFailure(decoded)) {
      return SendOutcomes.NotAttempted({ reason: decoded.failure.reason });
    }
    const result2 = yield* client.send(decoded.success).pipe(Effect43.mapError(clientError), Effect43.result);
    if (Result5.isSuccess(result2)) {
      return SendOutcomes.Accepted(result2.success);
    }
    const error = result2.failure;
    return error.status !== void 0 && error.status >= 400 && error.status < 500 ? SendOutcomes.Rejected({ error }) : SendOutcomes.Uncertain({ error });
  });
  const sealCopy = Effect43.fn("Mailbox.sealCopy")(function* sealCopy2(envelope, did) {
    const payload = payloads.get(envelope);
    if (payload === void 0 || !peers.has(did) || did === envelope.aad.recipientDid || plaintext(envelope)) {
      return yield* failure2(
        "CC requires a locally sealed encrypted primary and a distinct known peer"
      );
    }
    const cached = copies.get(envelope) ?? /* @__PURE__ */ new Map();
    const prior = cached.get(did);
    if (prior !== void 0) {
      return prior;
    }
    const body = JSON.stringify({
      $type: "sh.mschf.ratking.mailbox.cc",
      body: new TextDecoder().decode(payload.body),
      primary: {
        messageId: envelope.aad.messageId,
        recipientDid: envelope.aad.recipientDid,
        senderDid: identity.did
      }
    });
    const replyTo = yield* Schema66.decodeUnknownEffect(
      Schema66.toType(MessageRef)
    )({
      messageId: envelope.aad.messageId,
      senderDid: identity.did
    }).pipe(Effect43.mapError(clientError));
    const copy = yield* sealEnvelopeForPeer(did, body, { replyTo });
    cached.set(did, copy);
    copies.set(envelope, cached);
    return copy;
  });
  const send = Effect43.fn("Mailbox.send")(
    function* send2(envelope, opts) {
      if (!peers.has(envelope.aad.recipientDid) && !(plaintext(envelope) && payloads.has(envelope))) {
        return SendOutcomes.NotAttempted({ reason: "Unknown primary peer" });
      }
      const intent = {
        wakeReason: opts?.wakeReason ?? "to",
        woke: opts?.woke ?? true
      };
      if (opts?.critical !== void 0) {
        Object.assign(intent, { critical: opts.critical });
      }
      if (opts?.resolvedFrom !== void 0) {
        Object.assign(intent, { resolvedFrom: opts.resolvedFrom });
      }
      const primary = yield* submit(envelope, opts?.fence, intent);
      if (opts?.cc === void 0) {
        return primary;
      }
      if (plaintext(envelope)) {
        return {
          ...primary,
          cc: SendOutcomes.NotAttempted({
            reason: "Plaintext primary is readable by observers without a CC"
          })
        };
      }
      const payload = payloads.get(envelope);
      const did = opts.cc;
      if (payload === void 0 || !peers.has(did) || did === envelope.aad.recipientDid || !Predicate6.isTagged(primary, "Accepted")) {
        return {
          ...primary,
          cc: SendOutcomes.NotAttempted({
            reason: "CC requires an accepted locally sealed primary and a distinct known peer"
          })
        };
      }
      const ccResult = yield* sealCopy(envelope, did).pipe(
        Effect43.flatMap(
          (copy) => submit(copy, opts?.fence, { wakeReason: "cc", woke: false })
        ),
        Effect43.mapError(clientError),
        Effect43.catch(
          (error) => Effect43.succeed(SendOutcomes.NotAttempted({ reason: error.reason }))
        )
      );
      return { ...primary, cc: ccResult };
    },
    timeoutOrElse2({
      duration: OPERATION_MS,
      orElse: () => Effect43.succeed(
        SendOutcomes.Uncertain({
          error: new MailboxClientError({
            reason: "Send deadline exceeded; admission may have reached the mailbox"
          })
        })
      )
    })
  );
  const sealPayload = Effect43.fn("Mailbox.sealPayload")(function* sealPayload2(to, body, opts) {
    const from2 = options.names?.from;
    const recipient = options.names?.peers[to];
    if (from2 === void 0 || recipient === void 0) {
      return yield* failure2(
        "Payload sealing requires sender and recipient names"
      );
    }
    const envelope = yield* sealEnvelopeForPeer(
      to,
      (id) => {
        const payload = {
          body,
          cc: [],
          from: from2,
          kind: opts?.replyTo === void 0 ? "message" : "reply",
          thread: opts?.thread ?? id,
          to: recipient
        };
        if (opts?.summary !== void 0) {
          Object.assign(payload, { summary: opts.summary });
        }
        if (opts?.replyTo !== void 0) {
          Object.assign(payload, { replyTo: opts.replyTo.messageId });
        }
        return Schema66.encodeSync(PayloadJson)(payload);
      },
      opts
    ).pipe(Effect43.mapError(clientError));
    return { envelope, messageId: envelope.aad.messageId };
  });
  const refresh = Effect43.fn("Mailbox.refresh")(
    function* refresh2(did, purpose = "read") {
      const params = yield* Schema66.decodeUnknownEffect(Params17)({
        did
      }).pipe(Effect43.mapError(clientError));
      const response = yield* transport.request({
        input: void 0,
        method: "GET",
        nsid: Method16.nsid,
        params: yield* Schema66.encodeEffect(Params17)(params).pipe(
          Effect43.mapError(clientError)
        )
      }).pipe(Effect43.mapError(clientError));
      if (response.status !== 200) {
        const result2 = response.kind === "json" ? Schema66.decodeUnknownOption(XrpcErrorBody)(response.body) : Option7.none();
        const refusal2 = {
          reason: Option7.isSome(result2) && result2.value.error === "Retired" ? result2.value.message ?? "Peer is retired" : "Peer directory request refused",
          status: response.status
        };
        if (Option7.isSome(result2)) {
          Object.assign(refusal2, { error: result2.value.error });
        }
        return yield* new MailboxClientError(refusal2);
      }
      if (response.kind !== "json") {
        return yield* invalidPeer("Peer directory response is not JSON");
      }
      const output = yield* Schema66.decodeUnknownEffect(Output15)(
        response.body
      ).pipe(
        Effect43.mapError(
          () => invalidPeer("Peer directory response has an invalid document")
        )
      );
      if (purpose === "send" && output.retired !== void 0) {
        const { name, retiredAt, successor } = output.retired;
        return yield* new MailboxClientError({
          error: "Retired",
          reason: `${name} was retired at ${retiredAt}; ${successor === void 0 ? "no successor" : `current row is ${successor}`}`,
          status: 410
        });
      }
      const peer = yield* Schema66.decodeUnknownEffect(Document)(
        output.document
      ).pipe(
        Effect43.mapError(
          () => invalidPeer("Peer directory returned an invalid DID document")
        )
      );
      const existing = peers.get(did);
      if (peer.id !== did || existing !== void 0 && !sameDocument(existing, peer)) {
        return yield* invalidPeer(
          "Peer directory conflict; retained trusted document"
        );
      }
      peers.set(did, peer);
      return peer;
    },
    (effect2) => effect2.pipe(
      timeout(REQUEST_MS),
      Effect43.mapError(clientError)
    )
  );
  const presence = (did) => lookupPresence(did).pipe(Effect43.provideService(Transport, transport));
  return {
    consume: (handler, opts) => Effect43.suspend(() => {
      if (consuming) {
        return Effect43.fail(failure2("Consumer already active"));
      }
      consuming = true;
      const consumeOptions = { ...opts };
      if (consumeOptions.onRetryMetric === void 0 && options.onRetryMetric !== void 0) {
        Object.assign(consumeOptions, {
          onRetryMetric: options.onRetryMetric
        });
      }
      return consume(mailbox, identity.did, handler, consumeOptions).pipe(
        Effect43.ensuring(
          Effect43.sync(() => {
            consuming = false;
          })
        )
      );
    }),
    feed: (after, limit) => readFeed(transport, after, limit),
    feedWindow: (after, limit) => readWindow(transport, after, limit),
    head: mailbox.list({ afterSeq: 0, limit: 1 }).pipe(Effect43.map(({ throughSeq }) => throughSeq)),
    health: (did, name) => readMailboxHealth(transport, did, name),
    letterState: (letter) => readLetterState(transport, letter),
    mailbox,
    open: mailbox.open,
    pendingPush: (did) => readPendingPush(transport, did),
    presence,
    refresh,
    resolveLease: mailbox.lease.resolve,
    retirements: () => readRetirements(transport),
    seal: sealEnvelopeForPeer,
    sealCopy,
    sealPayload,
    send,
    sendSealed: submit,
    turnHealth: (did, name, session, startsOnly = false) => readTurnHealth(transport, did, name, session, startsOnly)
  };
});

// packages/lexicon/src/mailbox.confirmListing.ts
import * as Schema67 from "effect/Schema";
var Params24 = Schema67.Undefined;
var Input23 = lexObject(
  Schema67.Struct({
    exceptions: Schema67.Array(
      Schema67.Int.check(
        Schema67.isGreaterThanOrEqualTo(1),
        Schema67.isLessThanOrEqualTo(9007199254740991)
      )
    ).check(Schema67.isMinLength(0), Schema67.isMaxLength(1e4)),
    generation: Schema67.Int.check(
      Schema67.isGreaterThanOrEqualTo(1),
      Schema67.isLessThanOrEqualTo(9007199254740991)
    ),
    leaseId: lexString({ format: "tid", type: "string" }).pipe(
      Schema67.brand("Lexicon:tid")
    ),
    recipientDid: lexString({ format: "did", type: "string" }).pipe(
      Schema67.brand("Lexicon:did")
    ),
    throughSeq: Schema67.Int.check(
      Schema67.isGreaterThanOrEqualTo(0),
      Schema67.isLessThanOrEqualTo(9007199254740991)
    )
  })
);
var Output22 = lexObject(
  Schema67.Struct({
    throughSeq: Schema67.Int.check(
      Schema67.isGreaterThanOrEqualTo(0),
      Schema67.isLessThanOrEqualTo(9007199254740991)
    )
  })
);
var ErrorBody22 = XrpcErrorBody;
var Method23 = {
  defaults: {},
  error: ErrorBody22,
  input: Input23,
  inputEncoding: "application/json",
  method: "POST",
  nsid: "sh.mschf.ratking.mailbox.confirmListing",
  output: Output22,
  outputEncoding: "application/json",
  params: Params24,
  path: "/xrpc/sh.mschf.ratking.mailbox.confirmListing"
};

// packages/lexicon/src/mailbox.listPage.ts
import * as Effect44 from "effect/Effect";
import * as Schema68 from "effect/Schema";
var Message2 = lexObject(
  Schema68.Struct({
    admissionSeq: Schema68.Int.check(
      Schema68.isGreaterThanOrEqualTo(1),
      Schema68.isLessThanOrEqualTo(9007199254740991)
    ),
    envelope: EncryptedEnvelope,
    receipt: Receipt
  })
);
var Params25 = lexObject(
  Schema68.Struct({
    afterSeq: Schema68.optionalKey(
      Schema68.Int.check(
        Schema68.isGreaterThanOrEqualTo(0),
        Schema68.isLessThanOrEqualTo(9007199254740991)
      )
    ),
    beforeSeq: Schema68.optionalKey(
      Schema68.Int.check(
        Schema68.isGreaterThanOrEqualTo(1),
        Schema68.isLessThanOrEqualTo(9007199254740991)
      )
    ),
    id: Schema68.optionalKey(
      lexString({
        description: "Exact admission ID lookup. Do not combine with a sequence cursor.",
        format: "tid",
        type: "string"
      }).pipe(Schema68.brand("Lexicon:tid"))
    ),
    limit: Schema68.optionalKey(
      Schema68.Int.check(
        Schema68.isGreaterThanOrEqualTo(1),
        Schema68.isLessThanOrEqualTo(100)
      )
    ),
    recipientDid: lexString({ format: "did", type: "string" }).pipe(
      Schema68.brand("Lexicon:did")
    )
  })
);
var Input24 = Schema68.Undefined;
var Output23 = lexObject(
  Schema68.Struct({
    events: Schema68.Array(
      Schema68.Union([
        lexObject(
          Schema68.Struct({
            $type: Schema68.Literal("sh.mschf.ratking.defs#messageEvent"),
            admittedAt: Schema68.optionalKey(
              lexString({
                description: "On pass redelivery, the mailbox's original admission time for checking the pass, not the time of delivery.",
                format: "datetime",
                type: "string"
              }).pipe(Schema68.brand("Lexicon:datetime"))
            ),
            envelope: EncryptedEnvelope,
            previousSeq: Schema68.optionalKey(
              Schema68.Int.check(
                Schema68.isGreaterThanOrEqualTo(0),
                Schema68.isLessThanOrEqualTo(9007199254740991)
              )
            ),
            receipt: Receipt,
            seq: Schema68.Int.check(
              Schema68.isGreaterThanOrEqualTo(1),
              Schema68.isLessThanOrEqualTo(9007199254740991)
            )
          })
        ),
        lexObject(
          Schema68.Struct({
            $type: Schema68.Literal("sh.mschf.ratking.defs#receiptEvent"),
            previousSeq: Schema68.optionalKey(
              Schema68.Int.check(
                Schema68.isGreaterThanOrEqualTo(0),
                Schema68.isLessThanOrEqualTo(9007199254740991)
              )
            ),
            receipt: Receipt,
            seq: Schema68.Int.check(
              Schema68.isGreaterThanOrEqualTo(1),
              Schema68.isLessThanOrEqualTo(9007199254740991)
            )
          })
        ),
        lexObject(
          Schema68.Struct({
            $type: Schema68.Literal("sh.mschf.ratking.attention.receipt"),
            operation: lexString({
              enum: ["putPreferences", "putStatus"],
              type: "string"
            }).pipe(
              Schema68.decodeTo(Schema68.Literals(["putPreferences", "putStatus"]))
            ),
            previousSeq: Schema68.optionalKey(
              Schema68.Int.check(
                Schema68.isGreaterThanOrEqualTo(0),
                Schema68.isLessThanOrEqualTo(9007199254740991)
              )
            ),
            seq: Schema68.Int.check(
              Schema68.isGreaterThanOrEqualTo(1),
              Schema68.isLessThanOrEqualTo(9007199254740991)
            )
          })
        ),
        TaggedMap.check(
          Schema68.makeFilter(
            (value) => ![
              "sh.mschf.ratking.defs#messageEvent",
              "sh.mschf.ratking.defs#receiptEvent",
              "sh.mschf.ratking.attention.receipt"
            ].includes(value.$type),
            { expected: "unknown union tag only" }
          )
        )
      ])
    ).check(Schema68.isMinLength(0), Schema68.isMaxLength(100)),
    latestSeq: Schema68.Int.check(
      Schema68.isGreaterThanOrEqualTo(0),
      Schema68.isLessThanOrEqualTo(9007199254740991)
    ),
    matchedId: Schema68.optionalKey(
      lexString({
        description: "Present when the exact ID lookup ran, even with no matches. The messages array holds one row for each sender who used the ID, in admission order, up to 100.",
        format: "tid",
        type: "string"
      }).pipe(Schema68.brand("Lexicon:tid"))
    ),
    messages: Schema68.optionalKey(
      Schema68.Array(Message2).check(
        Schema68.isMinLength(0),
        Schema68.isMaxLength(100)
      )
    ),
    nextAfterSeq: Schema68.optionalKey(
      Schema68.Int.check(
        Schema68.isGreaterThanOrEqualTo(1),
        Schema68.isLessThanOrEqualTo(9007199254740991)
      )
    ),
    nextBeforeSeq: Schema68.optionalKey(
      Schema68.Int.check(
        Schema68.isGreaterThanOrEqualTo(1),
        Schema68.isLessThanOrEqualTo(9007199254740991)
      )
    )
  })
);
var ParamsFromQuery13 = lexObject(
  Schema68.Struct({
    afterSeq: Schema68.optionalKey(Schema68.FiniteFromString),
    beforeSeq: Schema68.optionalKey(Schema68.FiniteFromString),
    id: Schema68.optionalKey(Schema68.String),
    limit: Schema68.optionalKey(Schema68.FiniteFromString),
    recipientDid: Schema68.String
  })
).pipe(Schema68.decodeTo(Params25));
var encodeParams25 = Effect44.fn("lexicon.encodeParams")(
  function* encodeParams26(params) {
    return entries(
      yield* Schema68.decodeUnknownEffect(Params2)(
        yield* Schema68.encodeEffect(ParamsFromQuery13)(params)
      )
    );
  }
);
var decodeParams25 = Effect44.fn("lexicon.decodeParams")(
  function* decodeParams26(entries2) {
    return yield* Schema68.decodeUnknownEffect(ParamsFromQuery13)(
      parameters(entries2)
    );
  }
);
var ErrorBody23 = XrpcErrorBody;
var Method24 = {
  defaults: { limit: 50 },
  error: ErrorBody23,
  input: Input24,
  inputEncoding: "",
  method: "GET",
  nsid: "sh.mschf.ratking.mailbox.listPage",
  output: Output23,
  outputEncoding: "application/json",
  params: Params25,
  path: "/xrpc/sh.mschf.ratking.mailbox.listPage"
};

// packages/lexicon/src/mailbox.listWaiting.ts
import * as Effect45 from "effect/Effect";
import * as Schema69 from "effect/Schema";
var Params26 = lexObject(
  Schema69.Struct({
    beforeSeq: Schema69.optionalKey(
      Schema69.Int.check(
        Schema69.isGreaterThanOrEqualTo(1),
        Schema69.isLessThanOrEqualTo(9007199254740991)
      )
    ),
    generation: Schema69.optionalKey(
      Schema69.Int.check(
        Schema69.isGreaterThanOrEqualTo(1),
        Schema69.isLessThanOrEqualTo(9007199254740991)
      )
    ),
    leaseId: Schema69.optionalKey(
      lexString({ format: "tid", type: "string" }).pipe(
        Schema69.brand("Lexicon:tid")
      )
    ),
    limit: Schema69.optionalKey(
      Schema69.Int.check(
        Schema69.isGreaterThanOrEqualTo(1),
        Schema69.isLessThanOrEqualTo(100)
      )
    ),
    recipientDid: lexString({ format: "did", type: "string" }).pipe(
      Schema69.brand("Lexicon:did")
    ),
    throughSeq: Schema69.optionalKey(
      Schema69.Int.check(
        Schema69.isGreaterThanOrEqualTo(0),
        Schema69.isLessThanOrEqualTo(9007199254740991)
      )
    )
  })
);
var Input25 = Schema69.Undefined;
var Output24 = lexObject(
  Schema69.Struct({
    listed: Schema69.Array(
      Schema69.Int.check(
        Schema69.isGreaterThanOrEqualTo(1),
        Schema69.isLessThanOrEqualTo(9007199254740991)
      )
    ).check(Schema69.isMinLength(0), Schema69.isMaxLength(100)),
    messages: Schema69.Array(Message2).check(
      Schema69.isMinLength(0),
      Schema69.isMaxLength(100)
    ),
    nextBeforeSeq: Schema69.optionalKey(
      Schema69.Int.check(
        Schema69.isGreaterThanOrEqualTo(1),
        Schema69.isLessThanOrEqualTo(9007199254740991)
      )
    ),
    throughSeq: Schema69.Int.check(
      Schema69.isGreaterThanOrEqualTo(0),
      Schema69.isLessThanOrEqualTo(9007199254740991)
    )
  })
);
var ParamsFromQuery14 = lexObject(
  Schema69.Struct({
    beforeSeq: Schema69.optionalKey(Schema69.FiniteFromString),
    generation: Schema69.optionalKey(Schema69.FiniteFromString),
    leaseId: Schema69.optionalKey(Schema69.String),
    limit: Schema69.optionalKey(Schema69.FiniteFromString),
    recipientDid: Schema69.String,
    throughSeq: Schema69.optionalKey(Schema69.FiniteFromString)
  })
).pipe(Schema69.decodeTo(Params26));
var encodeParams27 = Effect45.fn("lexicon.encodeParams")(
  function* encodeParams28(params) {
    return entries(
      yield* Schema69.decodeUnknownEffect(Params2)(
        yield* Schema69.encodeEffect(ParamsFromQuery14)(params)
      )
    );
  }
);
var decodeParams27 = Effect45.fn("lexicon.decodeParams")(
  function* decodeParams28(entries2) {
    return yield* Schema69.decodeUnknownEffect(ParamsFromQuery14)(
      parameters(entries2)
    );
  }
);
var ErrorBody24 = XrpcErrorBody;
var Method25 = {
  defaults: { limit: 100 },
  error: ErrorBody24,
  input: Input25,
  inputEncoding: "",
  method: "GET",
  nsid: "sh.mschf.ratking.mailbox.listWaiting",
  output: Output24,
  outputEncoding: "application/json",
  params: Params26,
  path: "/xrpc/sh.mschf.ratking.mailbox.listWaiting"
};

// packages/lexicon/src/mailbox.markRead.ts
import * as Schema70 from "effect/Schema";
var Params27 = Schema70.Undefined;
var Input26 = lexObject(
  Schema70.Struct({
    recipientDid: lexString({ format: "did", type: "string" }).pipe(
      Schema70.brand("Lexicon:did")
    ),
    upToSeq: Schema70.Int.check(
      Schema70.isGreaterThanOrEqualTo(0),
      Schema70.isLessThanOrEqualTo(9007199254740991)
    )
  })
);
var Output25 = lexObject(
  Schema70.Struct({
    marked: Schema70.Int.check(
      Schema70.isGreaterThanOrEqualTo(0),
      Schema70.isLessThanOrEqualTo(9007199254740991)
    ),
    more: Schema70.Boolean
  })
);
var ErrorBody25 = XrpcErrorBody;
var Method26 = {
  defaults: {},
  error: ErrorBody25,
  input: Input26,
  inputEncoding: "application/json",
  method: "POST",
  nsid: "sh.mschf.ratking.mailbox.markRead",
  output: Output25,
  outputEncoding: "application/json",
  params: Params27,
  path: "/xrpc/sh.mschf.ratking.mailbox.markRead"
};

// packages/mailbox-client/src/inbox.ts
import { Effect as Effect46, Option as Option8, Schema as Schema71 } from "effect";
var ErrorBody26 = Schema71.Struct({ error: Schema71.String });
var phoneCall = Effect46.fn("Mailbox.phoneCall")(function* phoneCall2(transport, request, schema) {
  const response = yield* transport.request(request);
  if (response.kind !== "json" || response.status !== 200) {
    const error = Option8.getOrUndefined(
      Schema71.decodeUnknownOption(ErrorBody26)(response.body)
    )?.error;
    return yield* new MailboxClientError({
      ...error === void 0 ? void 0 : { error },
      reason: "Mailbox inbox request refused",
      status: response.status
    });
  }
  return yield* Schema71.decodeUnknownEffect(schema)(response.body);
}, Effect46.mapError(clientError));
var listPage = Effect46.fn("Mailbox.listPage")(function* listPage2(transport, params) {
  return yield* phoneCall(
    transport,
    {
      input: void 0,
      method: "GET",
      nsid: Method24.nsid,
      params: yield* Schema71.encodeEffect(Params25)(params)
    },
    Output23
  );
}, Effect46.mapError(clientError));
var listWaiting = Effect46.fn("Mailbox.listWaiting")(
  function* listWaiting2(transport, params) {
    return yield* phoneCall(
      transport,
      {
        input: void 0,
        method: "GET",
        nsid: Method25.nsid,
        params: yield* Schema71.encodeEffect(Params26)(params)
      },
      Output24
    );
  },
  Effect46.mapError(clientError)
);
var confirmListing = Effect46.fn("Mailbox.confirmListing")(
  function* confirmListing2(transport, input) {
    return yield* phoneCall(
      transport,
      {
        input: yield* Schema71.encodeEffect(Input23)(input),
        method: "POST",
        nsid: Method23.nsid,
        params: void 0
      },
      Output22
    );
  },
  Effect46.mapError(clientError)
);
var markRead = Effect46.fn("Mailbox.markRead")(function* markRead2(transport, input) {
  return yield* phoneCall(
    transport,
    {
      input: yield* Schema71.encodeEffect(Input26)(input),
      method: "POST",
      nsid: Method26.nsid,
      params: void 0
    },
    Output25
  );
}, Effect46.mapError(clientError));
export {
  AgentName,
  Claims,
  DidResolver,
  Document,
  Documents,
  HELD_RETRY_JITTER_MS,
  INTAKE_RETRY_CAP_MS,
  INTAKE_RETRY_FIRST_MS,
  Identity2 as Identity,
  Kind,
  MailboxClientError,
  Payload,
  PayloadJson,
  PreparedMailbox,
  PrivateJwk,
  RatKingMailbox,
  ReplayAuthority,
  SUMMARY_HARD_MAX,
  SUMMARY_MAX,
  SUMMARY_WIRE_MAX,
  SendOutcomes,
  WebSocketPort,
  attentionBytes,
  authenticateClaims,
  base64url2 as base64url,
  confirmListing,
  consumerMachine,
  defaultPreferences,
  defaultStatus,
  documentResolver,
  encodePayload,
  fromBasisPoints,
  heldRetryDelay,
  importAgreement,
  importSigning,
  intakeRetryDelay,
  layer,
  listPage,
  listWaiting,
  lookupPresence,
  markRead,
  ownIdentity,
  prepare,
  readPendingPush,
  readerCannotRender,
  recordType,
  registerDevice,
  seal3 as seal,
  sendSealed,
  serviceToken,
  staticResolver,
  tid,
  toBasisPoints,
  transportLayer,
  unbase64url
};
