'use strict';

const crypto = require('crypto');
const fs = require('fs');
const {
  PDFDocument,
  PDFName,
  PDFDict,
  PDFArray,
  PDFRawStream,
  PDFNumber,
  PDFBool,
  PDFHexString,
  PDFString,
  PDFRef,
  PDFParser,
  PDFWriter,
  PDFObjectStreamParser,
  PDFXRefStreamParser,
} = require('pdf-lib');
const { Keywords } = require('pdf-lib/cjs/core/syntax/Keywords');
const { writeTaskOutput } = require('./runner');
const { loadPdfSafe } = require('./pdf-office');

// ISO 32000-1 标准 32 字节密码填充表
const PDF_PADDING = Buffer.from([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41,
  0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
  0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80,
  0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
]);

const ZERO_IV16 = Buffer.alloc(16, 0);
const EMPTY_BUF = Buffer.alloc(0);

// ---------------------------------------------------------------------------
// 密码学原语（纯 Node crypto + 纯 JS RC4，不依赖 OpenSSL legacy provider）
// ---------------------------------------------------------------------------

function md5(buf) {
  return crypto.createHash('md5').update(buf).digest();
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest();
}

function sha384(buf) {
  return crypto.createHash('sha384').update(buf).digest();
}

function sha512(buf) {
  return crypto.createHash('sha512').update(buf).digest();
}

function rc4(keyBuf, dataBuf) {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  const kLen = keyBuf.length;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + s[i] + keyBuf[i % kLen]) & 0xff;
    const tmp = s[i];
    s[i] = s[j];
    s[j] = tmp;
  }
  const out = Buffer.allocUnsafe(dataBuf.length);
  let i = 0;
  j = 0;
  for (let k = 0; k < dataBuf.length; k++) {
    i = (i + 1) & 0xff;
    j = (j + s[i]) & 0xff;
    const tmp = s[i];
    s[i] = s[j];
    s[j] = tmp;
    out[k] = dataBuf[k] ^ s[(s[i] + s[j]) & 0xff];
  }
  return out;
}

function aesCbcEncrypt(key, iv, data, pad = true) {
  const algo = key.length === 16 ? 'aes-128-cbc' : 'aes-256-cbc';
  const cipher = crypto.createCipheriv(algo, key, iv);
  cipher.setAutoPadding(pad);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

function aesCbcDecrypt(key, iv, data, unpad = true) {
  const algo = key.length === 16 ? 'aes-128-cbc' : 'aes-256-cbc';
  const decipher = crypto.createDecipheriv(algo, key, iv);
  decipher.setAutoPadding(unpad);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

function aes256EcbEncrypt(key, block16) {
  const cipher = crypto.createCipheriv('aes-256-ecb', key, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(block16), cipher.final()]);
}

function padPasswordLegacy(pw) {
  const raw = Buffer.from(String(pw || ''), 'latin1');
  if (raw.length >= 32) return raw.subarray(0, 32);
  return Buffer.concat([raw, PDF_PADDING.subarray(0, 32 - raw.length)]);
}

function buildPermissionsInt({ allowPrint = 'high', allowCopy = 'yes', allowModify = 'no' } = {}) {
  let p = 0xfffff0c0 | 0; // -3904（标准保留位）
  if (allowPrint === 'high') {
    p |= 0x0004 | 0x0800;
  } else if (allowPrint === 'low') {
    p |= 0x0004;
  }
  if (allowCopy === 'yes') {
    p |= 0x0010 | 0x0200;
  }
  if (allowModify === 'yes') {
    p |= 0x0008 | 0x0020 | 0x0100 | 0x0400;
  }
  return p | 0;
}

// ISO 32000-2 §7.6.4.3.3 Algorithm 2.B (PDF 2.0 / Acrobat X R=6 密码哈希)
function computeHashR6(passwordBytes, salt8, udata48 = EMPTY_BUF) {
  let k = sha256(Buffer.concat([passwordBytes, salt8, udata48]));
  let round = 0;
  while (true) {
    round++;
    const unit = Buffer.concat([passwordBytes, k, udata48]);
    const k1 = Buffer.allocUnsafe(unit.length * 64);
    for (let i = 0; i < 64; i++) {
      unit.copy(k1, i * unit.length);
    }
    const e = aesCbcEncrypt(k.subarray(0, 16), k.subarray(16, 32), k1, false);
    let mod3 = 0;
    for (let i = 0; i < 16; i++) mod3 += e[i];
    const rem = mod3 % 3;
    if (rem === 0) k = sha256(e);
    else if (rem === 1) k = sha384(e);
    else k = sha512(e);

    if (round >= 64 && e[e.length - 1] <= round - 32) {
      break;
    }
    if (round > 4096) break;
  }
  return k.subarray(0, 32);
}

// ISO 32000-1 Algorithm 3.3（R=3/4 Owner Key O）
function computeLegacyOwnerEntry(ownerPw, userPw, keyLenBytes, rev) {
  const paddedOwner = padPasswordLegacy(ownerPw || userPw);
  let digest = md5(paddedOwner);
  if (rev >= 3) {
    for (let i = 0; i < 50; i++) digest = md5(digest);
  }
  const key = digest.subarray(0, keyLenBytes);
  let res = rc4(key, padPasswordLegacy(userPw));
  if (rev >= 3) {
    const tmpKey = Buffer.allocUnsafe(keyLenBytes);
    for (let i = 1; i <= 19; i++) {
      for (let k = 0; k < keyLenBytes; k++) tmpKey[k] = key[k] ^ i;
      res = rc4(tmpKey, res);
    }
  }
  return res;
}

// ISO 32000-1 Algorithm 3.2（R=2/3/4 File Encryption Key）
function computeLegacyFileKey(userPw, oEntry, pInt, fileId0, keyLenBytes, rev, encryptMetadata = true) {
  const pBuf = Buffer.allocUnsafe(4);
  pBuf.writeInt32LE(pInt | 0, 0);
  const parts = [padPasswordLegacy(userPw), oEntry, pBuf, fileId0];
  if (rev >= 4 && !encryptMetadata) {
    parts.push(Buffer.from([0xff, 0xff, 0xff, 0xff]));
  }
  let digest = md5(Buffer.concat(parts));
  if (rev >= 3) {
    for (let i = 0; i < 50; i++) {
      digest = md5(digest.subarray(0, keyLenBytes));
    }
  }
  return digest.subarray(0, keyLenBytes);
}

// ISO 32000-1 Algorithm 3.5（R=3/4 User Entry U）
function computeLegacyUserEntryR3(fileKey, fileId0) {
  const hash = md5(Buffer.concat([PDF_PADDING, fileId0]));
  let res = rc4(fileKey, hash);
  const tmpKey = Buffer.allocUnsafe(fileKey.length);
  for (let i = 1; i <= 19; i++) {
    for (let k = 0; k < fileKey.length; k++) tmpKey[k] = fileKey[k] ^ i;
    res = rc4(tmpKey, res);
  }
  return Buffer.concat([res, crypto.randomBytes(16)]);
}

function deriveObjectKeyLegacy(fileKey, objNum, genNum, isAes) {
  const suffixLen = isAes ? 9 : 5;
  const input = Buffer.allocUnsafe(fileKey.length + suffixLen);
  fileKey.copy(input, 0);
  const o = fileKey.length;
  input[o] = objNum & 0xff;
  input[o + 1] = (objNum >> 8) & 0xff;
  input[o + 2] = (objNum >> 16) & 0xff;
  input[o + 3] = genNum & 0xff;
  input[o + 4] = (genNum >> 8) & 0xff;
  if (isAes) {
    input[o + 5] = 0x73; // s
    input[o + 6] = 0x41; // A
    input[o + 7] = 0x6c; // l
    input[o + 8] = 0x54; // T
  }
  return md5(input).subarray(0, Math.min(fileKey.length + 5, 16));
}

function transformObjectStrings(context, obj, transformBytes) {
  if (obj instanceof PDFString || obj instanceof PDFHexString) {
    const transformed = transformBytes(Buffer.from(obj.asBytes()));
    return PDFHexString.of(transformed.toString('hex'));
  }
  if (obj instanceof PDFArray) {
    for (let i = 0; i < obj.size(); i++) {
      const item = obj.get(i);
      const next = transformObjectStrings(context, item, transformBytes);
      if (next !== item) obj.set(i, next);
    }
    return obj;
  }
  if (obj instanceof PDFDict) {
    for (const [k, v] of obj.entries()) {
      const next = transformObjectStrings(context, v, transformBytes);
      if (next !== v) obj.set(k, next);
    }
    return obj;
  }
  return obj;
}

// ---------------------------------------------------------------------------
// 1. PDF 加密保护 (AES-256 V=5/R=6 与 AES-128 V=4/R=4)
// ---------------------------------------------------------------------------

async function protectPdfFile(inputPath, outputPath, opts = {}) {
  const userPassword = String(opts.userPassword || '');
  const ownerPassword = String(opts.ownerPassword || '');
  if (!userPassword && !ownerPassword) {
    throw new Error('请至少设置「打开密码」或「权限密码」之一');
  }

  const encryption = opts.encryption === 'aes128' ? 'aes128' : 'aes256';
  const allowPrint = ['high', 'low', 'none'].includes(opts.allowPrint) ? opts.allowPrint : 'high';
  const allowCopy = opts.allowCopy === 'no' ? 'no' : 'yes';
  const allowModify = opts.allowModify === 'yes' ? 'yes' : 'no';
  const onProgress = opts.onProgress || null;

  onProgress?.(0.08);
  const { doc } = await loadPdfSafe(inputPath);
  const pageCount = doc.getPageCount();
  const flatBytes = await doc.save({ useObjectStreams: false });
  onProgress?.(0.28);

  const context = await PDFParser.forBytesWithOptions(flatBytes, Infinity, false).parseDocument();
  const fileId = crypto.randomBytes(16);
  const fileIdHex = fileId.toString('hex');
  context.trailerInfo.ID = context.obj([PDFHexString.of(fileIdHex), PDFHexString.of(fileIdHex)]);

  const pInt = buildPermissionsInt({ allowPrint, allowCopy, allowModify });

  let fileKey;
  let encryptDict;
  let encryptBytes;

  if (encryption === 'aes256') {
    const userPwBytes = Buffer.from(userPassword, 'utf8').subarray(0, 127);
    const effectiveOwner = ownerPassword || crypto.randomBytes(24).toString('hex');
    const ownerPwBytes = Buffer.from(effectiveOwner, 'utf8').subarray(0, 127);
    fileKey = crypto.randomBytes(32);

    const uValSalt = crypto.randomBytes(8);
    const uKeySalt = crypto.randomBytes(8);
    const uHash = computeHashR6(userPwBytes, uValSalt, EMPTY_BUF);
    const uEntry = Buffer.concat([uHash, uValSalt, uKeySalt]);
    const uKey = computeHashR6(userPwBytes, uKeySalt, EMPTY_BUF);
    const ueEntry = aesCbcEncrypt(uKey, ZERO_IV16, fileKey, false);

    const oValSalt = crypto.randomBytes(8);
    const oKeySalt = crypto.randomBytes(8);
    const oHash = computeHashR6(ownerPwBytes, oValSalt, uEntry);
    const oEntry = Buffer.concat([oHash, oValSalt, oKeySalt]);
    const oKey = computeHashR6(ownerPwBytes, oKeySalt, uEntry);
    const oeEntry = aesCbcEncrypt(oKey, ZERO_IV16, fileKey, false);

    const permsPlain = Buffer.allocUnsafe(16);
    permsPlain.writeInt32LE(pInt | 0, 0);
    permsPlain.writeUInt32LE(0xffffffff, 4);
    permsPlain[8] = 0x54; // 'T' (EncryptMetadata = true)
    permsPlain[9] = 0x61; // 'a'
    permsPlain[10] = 0x64; // 'd'
    permsPlain[11] = 0x62; // 'b'
    crypto.randomBytes(4).copy(permsPlain, 12);
    const permsEntry = aes256EcbEncrypt(fileKey, permsPlain);

    encryptDict = context.obj({
      Filter: PDFName.of('Standard'),
      V: 5,
      R: 6,
      Length: 256,
      P: pInt,
      O: PDFHexString.of(oEntry.toString('hex')),
      U: PDFHexString.of(uEntry.toString('hex')),
      OE: PDFHexString.of(oeEntry.toString('hex')),
      UE: PDFHexString.of(ueEntry.toString('hex')),
      Perms: PDFHexString.of(permsEntry.toString('hex')),
      EncryptMetadata: true,
      StmF: PDFName.of('StdCF'),
      StrF: PDFName.of('StdCF'),
      CF: {
        StdCF: {
          AuthEvent: PDFName.of('DocOpen'),
          CFM: PDFName.of('AESV3'),
          Length: 32,
        },
      },
    });

    encryptBytes = (rawBuf) => {
      const iv = crypto.randomBytes(16);
      return Buffer.concat([iv, aesCbcEncrypt(fileKey, iv, rawBuf, true)]);
    };
  } else {
    const effectiveOwner = ownerPassword || crypto.randomBytes(12).toString('hex');
    const oEntry = computeLegacyOwnerEntry(effectiveOwner, userPassword, 16, 4);
    fileKey = computeLegacyFileKey(userPassword, oEntry, pInt, fileId, 16, 4, true);
    const uEntry = computeLegacyUserEntryR3(fileKey, fileId);

    encryptDict = context.obj({
      Filter: PDFName.of('Standard'),
      V: 4,
      R: 4,
      Length: 128,
      P: pInt,
      O: PDFHexString.of(oEntry.toString('hex')),
      U: PDFHexString.of(uEntry.toString('hex')),
      EncryptMetadata: true,
      StmF: PDFName.of('StdCF'),
      StrF: PDFName.of('StdCF'),
      CF: {
        StdCF: {
          AuthEvent: PDFName.of('DocOpen'),
          CFM: PDFName.of('AESV2'),
          Length: 16,
        },
      },
    });

    encryptBytes = (rawBuf, objNum, genNum) => {
      const objKey = deriveObjectKeyLegacy(fileKey, objNum, genNum, true);
      const iv = crypto.randomBytes(16);
      return Buffer.concat([iv, aesCbcEncrypt(objKey, iv, rawBuf, true)]);
    };
  }

  const indirect = context.enumerateIndirectObjects();
  for (let i = 0; i < indirect.length; i++) {
    const [ref, obj] = indirect[i];
    const objNum = ref.objectNumber;
    const genNum = ref.generationNumber;
    const fn = (buf) => encryptBytes(buf, objNum, genNum);

    if (obj instanceof PDFRawStream) {
      transformObjectStrings(context, obj.dict, fn);
      const encContents = fn(Buffer.from(obj.contents));
      obj.dict.set(PDFName.of('Length'), PDFNumber.of(encContents.length));
      context.assign(ref, PDFRawStream.of(obj.dict, encContents));
    } else {
      const nextObj = transformObjectStrings(context, obj, fn);
      if (nextObj !== obj) context.assign(ref, nextObj);
    }
    if (i % 40 === 0) onProgress?.(0.35 + (0.45 * i) / Math.max(1, indirect.length));
  }

  const encRef = context.register(encryptDict);
  context.trailerInfo.Encrypt = encRef;

  const outBytes = await PDFWriter.forContext(context, Infinity).serializeToBuffer();
  writeTaskOutput(outputPath, outBytes);
  onProgress?.(1);

  return {
    output: outputPath,
    pageCount,
    encryption,
    hasUserPassword: Boolean(userPassword),
    allowPrint,
    allowCopy,
    allowModify,
    outputSize: outBytes.length,
  };
}

// ---------------------------------------------------------------------------
// 2. PDF 密码解密（支持 RC4 40/128、AES-128、AES-256 R5/R6 与 ObjStm）
// ---------------------------------------------------------------------------

class DecryptAwarePDFParser extends PDFParser {
  constructor(pdfBytes) {
    super(pdfBytes, Infinity, false);
    this.deferredObjStms = [];
  }

  async parseIndirectObject() {
    const ref = this.parseIndirectObjectHeader();
    this.skipWhitespaceAndComments();
    const object = this.parseObject();
    this.skipWhitespaceAndComments();
    this.matchKeyword(Keywords.endobj);

    if (object instanceof PDFRawStream) {
      const typeName = object.dict.lookup(PDFName.of('Type'));
      if (typeName === PDFName.of('ObjStm')) {
        this.deferredObjStms.push([ref, object]);
        return ref;
      }
      if (typeName === PDFName.of('XRef')) {
        PDFXRefStreamParser.forStream(object).parseIntoContext();
        return ref;
      }
    }
    this.context.assign(ref, object);
    return ref;
  }
}

function readPdfBytesField(dict, key) {
  const val = dict.lookup(PDFName.of(key));
  if (val instanceof PDFString || val instanceof PDFHexString) {
    return Buffer.from(val.asBytes());
  }
  return Buffer.alloc(0);
}

function readPdfIntField(dict, key, fallback = 0) {
  const val = dict.lookup(PDFName.of(key));
  return val instanceof PDFNumber ? val.asNumber() : fallback;
}

function resolveCipherMode(encryptDict, v, r) {
  if (v <= 1 || r <= 2) return { stmMode: 'rc4', strMode: 'rc4', keyLenBytes: 5 };
  if (v === 2 || v === 3 || r === 3) {
    const bits = readPdfIntField(encryptDict, 'Length', 128);
    return { stmMode: 'rc4', strMode: 'rc4', keyLenBytes: Math.max(5, Math.min(16, Math.floor(bits / 8))) };
  }
  const cfDict = encryptDict.lookup(PDFName.of('CF'));
  const resolveFilter = (nameObj) => {
    if (!(nameObj instanceof PDFName)) return r >= 5 ? 'aes256' : 'rc4';
    const keyName = nameObj.decodeText();
    if (keyName === 'Identity') return 'none';
    const sub = cfDict instanceof PDFDict ? cfDict.lookup(PDFName.of(keyName)) : null;
    const cfm = sub instanceof PDFDict ? sub.lookup(PDFName.of('CFM')) : null;
    if (cfm === PDFName.of('AESV3')) return 'aes256';
    if (cfm === PDFName.of('AESV2')) return 'aes128';
    if (cfm === PDFName.of('V2')) return 'rc4';
    return r >= 5 ? 'aes256' : 'aes128';
  };
  const stmF = encryptDict.lookup(PDFName.of('StmF'));
  const strF = encryptDict.lookup(PDFName.of('StrF'));
  return {
    stmMode: resolveFilter(stmF),
    strMode: resolveFilter(strF),
    keyLenBytes: r >= 5 ? 32 : 16,
  };
}

function authenticatePdfPassword(password, encryptDict, fileId0) {
  const v = readPdfIntField(encryptDict, 'V', 0);
  const r = readPdfIntField(encryptDict, 'R', 0);
  const pInt = readPdfIntField(encryptDict, 'P', 0);
  const encMetaVal = encryptDict.lookup(PDFName.of('EncryptMetadata'));
  const encryptMetadata = encMetaVal instanceof PDFBool ? encMetaVal.asBoolean() : true;

  const oEntry = readPdfBytesField(encryptDict, 'O');
  const uEntry = readPdfBytesField(encryptDict, 'U');
  const { stmMode, strMode, keyLenBytes } = resolveCipherMode(encryptDict, v, r);

  // PDF 1.7 Ext3 (R=5) & PDF 2.0 (R=6) AES-256
  if (r === 5 || r === 6) {
    const oeEntry = readPdfBytesField(encryptDict, 'OE');
    const ueEntry = readPdfBytesField(encryptDict, 'UE');
    const pwBuf = Buffer.from(String(password || ''), 'utf8').subarray(0, 127);

    const hashFn = r === 6
      ? computeHashR6
      : (pw, salt, udata) => sha256(Buffer.concat([pw, salt, udata]));

    if (uEntry.length >= 48 && ueEntry.length >= 32) {
      const uHash = hashFn(pwBuf, uEntry.subarray(32, 40), EMPTY_BUF);
      if (uHash.equals(uEntry.subarray(0, 32))) {
        const uKey = hashFn(pwBuf, uEntry.subarray(40, 48), EMPTY_BUF);
        const fileKey = aesCbcDecrypt(uKey, ZERO_IV16, ueEntry.subarray(0, 32), false);
        return { fileKey, r, v, stmMode, strMode, encryptMetadata };
      }
    }
    if (oEntry.length >= 48 && oeEntry.length >= 32 && uEntry.length >= 48) {
      const oHash = hashFn(pwBuf, oEntry.subarray(32, 40), uEntry.subarray(0, 48));
      if (oHash.equals(oEntry.subarray(0, 32))) {
        const oKey = hashFn(pwBuf, oEntry.subarray(40, 48), uEntry.subarray(0, 48));
        const fileKey = aesCbcDecrypt(oKey, ZERO_IV16, oeEntry.subarray(0, 32), false);
        return { fileKey, r, v, stmMode, strMode, encryptMetadata };
      }
    }
    return null;
  }

  // Legacy R=2 / R=3 / R=4 (RC4 40~128 / AES-128)
  const checkUserKey = (candidateUserPw) => {
    const fileKey = computeLegacyFileKey(candidateUserPw, oEntry, pInt, fileId0, keyLenBytes, r, encryptMetadata);
    if (r === 2) {
      const expected = rc4(fileKey, PDF_PADDING);
      return uEntry.subarray(0, 32).equals(expected) ? fileKey : null;
    }
    const hash = md5(Buffer.concat([PDF_PADDING, fileId0]));
    let res = rc4(fileKey, hash);
    const tmpKey = Buffer.allocUnsafe(fileKey.length);
    for (let i = 1; i <= 19; i++) {
      for (let k = 0; k < fileKey.length; k++) tmpKey[k] = fileKey[k] ^ i;
      res = rc4(tmpKey, res);
    }
    return uEntry.subarray(0, 16).equals(res) ? fileKey : null;
  };

  // 1) 尝试作为用户密码（打开密码）
  const asUser = checkUserKey(password);
  if (asUser) return { fileKey: asUser, r, v, stmMode, strMode, encryptMetadata };

  // 2) 尝试作为所有者密码（权限密码）反推用户密码
  let digest = md5(padPasswordLegacy(password));
  if (r >= 3) {
    for (let i = 0; i < 50; i++) digest = md5(digest);
  }
  const key = digest.subarray(0, keyLenBytes);
  let recovered = Buffer.from(oEntry.subarray(0, 32));
  if (r >= 3) {
    const tmpKey = Buffer.allocUnsafe(keyLenBytes);
    for (let i = 19; i >= 1; i--) {
      for (let k = 0; k < keyLenBytes; k++) tmpKey[k] = key[k] ^ i;
      recovered = rc4(tmpKey, recovered);
    }
  }
  recovered = rc4(key, recovered);
  const asOwner = checkUserKey(recovered.toString('latin1'));
  if (asOwner) return { fileKey: asOwner, r, v, stmMode, strMode, encryptMetadata };

  return null;
}

function decryptBytesWithMode(encBuf, mode, fileKey, objNum, genNum) {
  if (!encBuf || !encBuf.length || mode === 'none') return encBuf;
  if (mode === 'aes256') {
    if (encBuf.length <= 16) return Buffer.alloc(0);
    const iv = encBuf.subarray(0, 16);
    return aesCbcDecrypt(fileKey, iv, encBuf.subarray(16), true);
  }
  if (mode === 'aes128') {
    if (encBuf.length <= 16) return Buffer.alloc(0);
    const objKey = deriveObjectKeyLegacy(fileKey, objNum, genNum, true);
    const iv = encBuf.subarray(0, 16);
    return aesCbcDecrypt(objKey, iv, encBuf.subarray(16), true);
  }
  const objKey = deriveObjectKeyLegacy(fileKey, objNum, genNum, false);
  return rc4(objKey, encBuf);
}

function hasIdentityCryptFilter(streamDict) {
  const filter = streamDict.lookup(PDFName.of('Filter'));
  if (filter !== PDFName.of('Crypt')) return false;
  const parms = streamDict.lookup(PDFName.of('DecodeParms'));
  if (!(parms instanceof PDFDict)) return true;
  const name = parms.lookup(PDFName.of('Name'));
  return !name || name === PDFName.of('Identity');
}

async function unlockPdfFile(inputPath, outputPath, opts = {}) {
  const password = String(opts.password || '');
  const onProgress = opts.onProgress || null;

  onProgress?.(0.08);
  const rawBytes = await fs.promises.readFile(inputPath);
  if (rawBytes.length < 8 || rawBytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new Error('无效的 PDF 文件（缺少 %PDF- 文件头）');
  }

  const parser = new DecryptAwarePDFParser(rawBytes);
  const context = await parser.parseDocument();
  onProgress?.(0.28);

  const encryptRef = context.trailerInfo.Encrypt;
  if (!encryptRef) {
    for (const [_ref, objStm] of parser.deferredObjStms) {
      await PDFObjectStreamParser.forStream(objStm, () => false).parseIntoContext();
    }
    const cleanDoc = await PDFDocument.load(rawBytes, { updateMetadata: false });
    const outBuf = await cleanDoc.save({ useObjectStreams: false });
    writeTaskOutput(outputPath, outBuf);
    onProgress?.(1);
    return {
      output: outputPath,
      wasEncrypted: false,
      algorithm: 'none',
      pageCount: cleanDoc.getPageCount(),
      outputSize: outBuf.length,
    };
  }

  const encryptDict = context.lookup(encryptRef);
  if (!(encryptDict instanceof PDFDict)) {
    throw new Error('PDF 加密字典格式异常，无法解密');
  }
  const filterName = encryptDict.lookup(PDFName.of('Filter'));
  if (filterName !== PDFName.of('Standard')) {
    throw new Error('该 PDF 使用了非标准加密算法或证书加密，暂不支持离线解密');
  }

  let fileId0 = Buffer.alloc(0);
  const idArr = context.lookup(context.trailerInfo.ID);
  if (idArr instanceof PDFArray && idArr.size() > 0) {
    const firstId = idArr.lookup(0);
    if (firstId instanceof PDFString || firstId instanceof PDFHexString) {
      fileId0 = Buffer.from(firstId.asBytes());
    }
  }

  const auth = authenticatePdfPassword(password, encryptDict, fileId0);
  if (!auth) {
    throw new Error('密码错误，无法解密该 PDF（请检查打开密码或权限密码是否正确）');
  }

  const isSameRef = (a, b) => a instanceof PDFRef && b instanceof PDFRef
    && a.objectNumber === b.objectNumber && a.generationNumber === b.generationNumber;

  const indirect = context.enumerateIndirectObjects();
  for (let i = 0; i < indirect.length; i++) {
    const [ref, obj] = indirect[i];
    if (isSameRef(ref, encryptRef) || obj === encryptDict) continue;

    const objNum = ref.objectNumber;
    const genNum = ref.generationNumber;
    const fnStr = (buf) => decryptBytesWithMode(buf, auth.strMode, auth.fileKey, objNum, genNum);

    if (obj instanceof PDFRawStream) {
      const isMeta = obj.dict.lookup(PDFName.of('Type')) === PDFName.of('Metadata');
      if (isMeta && !auth.encryptMetadata) continue;
      transformObjectStrings(context, obj.dict, fnStr);
      if (hasIdentityCryptFilter(obj.dict)) {
        obj.dict.delete(PDFName.of('Filter'));
        obj.dict.delete(PDFName.of('DecodeParms'));
        continue;
      }
      const decContents = decryptBytesWithMode(Buffer.from(obj.contents), auth.stmMode, auth.fileKey, objNum, genNum);
      obj.dict.set(PDFName.of('Length'), PDFNumber.of(decContents.length));
      context.assign(ref, PDFRawStream.of(obj.dict, decContents));
    } else {
      const nextObj = transformObjectStrings(context, obj, fnStr);
      if (nextObj !== obj) context.assign(ref, nextObj);
    }
    if (i % 40 === 0) onProgress?.(0.35 + (0.4 * i) / Math.max(1, indirect.length));
  }

  // 延迟解密 /ObjStm（流内子对象本身不再单独加密）
  for (const [ref, objStm] of parser.deferredObjStms) {
    const decStmBytes = decryptBytesWithMode(
      Buffer.from(objStm.contents),
      auth.stmMode,
      auth.fileKey,
      ref.objectNumber,
      ref.generationNumber,
    );
    objStm.dict.set(PDFName.of('Length'), PDFNumber.of(decStmBytes.length));
    const decObjStm = PDFRawStream.of(objStm.dict, decStmBytes);
    await PDFObjectStreamParser.forStream(decObjStm, () => false).parseIntoContext();
  }

  if (encryptRef instanceof PDFRef) {
    for (const [ref] of context.enumerateIndirectObjects()) {
      if (isSameRef(ref, encryptRef)) context.delete(ref);
    }
    context.delete(encryptRef);
  }
  context.trailerInfo.Encrypt = undefined;

  // 若 Catalog 位于刚才解密的 ObjStm 内，确保 Root 引用有效
  const rootObj = context.lookup(context.trailerInfo.Root);
  if (!(rootObj instanceof PDFDict) || rootObj.lookup(PDFName.of('Type')) !== PDFName.of('Catalog')) {
    for (const [ref, obj] of context.enumerateIndirectObjects()) {
      if (obj instanceof PDFDict && obj.lookup(PDFName.of('Type')) === PDFName.of('Catalog')) {
        context.trailerInfo.Root = ref;
        break;
      }
    }
  }

  const outBytes = await PDFWriter.forContext(context, Infinity).serializeToBuffer();
  const verifiedDoc = await PDFDocument.load(outBytes, { updateMetadata: false });
  writeTaskOutput(outputPath, outBytes);
  onProgress?.(1);

  return {
    output: outputPath,
    wasEncrypted: true,
    algorithm: auth.stmMode,
    pageCount: verifiedDoc.getPageCount(),
    outputSize: outBytes.length,
  };
}

module.exports = {
  protectPdfFile,
  unlockPdfFile,
  buildPermissionsInt,
};
