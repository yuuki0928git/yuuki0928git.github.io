// inflate-raw.js — Pure-JS RFC 1951 raw DEFLATE decompressor with strict maxOutputBytes enforcement.
// Works identically in browsers (Safari/Chrome/Firefox/Workers) and Node.js 18+.
// Zero external dependencies. Guards against compression bombs DURING decompression.

const LEN_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
]);
const LEN_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
]);
const DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
]);
const DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]);
const CODE_LEN_ORDER = new Uint8Array([
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
]);

function makeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Build canonical Huffman lookup table.
 * Returns { counts, symbols, maxBits }.
 * Each table uses canonical RFC 1951 decoding (compact, fast, exact).
 */
function buildHuffman(lengths, numSymbols) {
  const maxBits = 15;
  const counts = new Int32Array(maxBits + 1);
  for (let i = 0; i < numSymbols; i += 1) {
    const len = lengths[i];
    if (len < 0 || len > maxBits) {
      throw makeError('E_ZIP_CORRUPT', '不正なハフマン符号長です。');
    }
    counts[len] += 1;
  }

  // Check for over-subscribed tree (ignoring unused length 0).
  let left = 1;
  for (let bits = 1; bits <= maxBits; bits += 1) {
    left <<= 1;
    left -= counts[bits];
    if (left < 0) {
      throw makeError('E_ZIP_CORRUPT', 'ハフマン木が不正です。');
    }
  }

  const offsets = new Int32Array(maxBits + 1);
  for (let bits = 1; bits < maxBits; bits += 1) {
    offsets[bits + 1] = offsets[bits] + counts[bits];
  }

  const symbols = new Int32Array(numSymbols);
  for (let sym = 0; sym < numSymbols; sym += 1) {
    const len = lengths[sym];
    if (len !== 0) {
      symbols[offsets[len]] = sym;
      offsets[len] += 1;
    }
  }

  // Determine actual highest bit length present
  let actualMaxBits = 0;
  for (let bits = maxBits; bits >= 1; bits -= 1) {
    if (counts[bits] > 0) {
      actualMaxBits = bits;
      break;
    }
  }

  return { counts, symbols, maxBits: actualMaxBits };
}

// Precompute RFC 1951 fixed Huffman tables
const FIXED_LIT_LENGTHS = new Uint8Array(288);
for (let i = 0; i <= 143; i += 1) FIXED_LIT_LENGTHS[i] = 8;
for (let i = 144; i <= 255; i += 1) FIXED_LIT_LENGTHS[i] = 9;
for (let i = 256; i <= 279; i += 1) FIXED_LIT_LENGTHS[i] = 7;
for (let i = 280; i <= 287; i += 1) FIXED_LIT_LENGTHS[i] = 8;
const FIXED_LIT_TREE = buildHuffman(FIXED_LIT_LENGTHS, 288);

const FIXED_DIST_LENGTHS = new Uint8Array(32);
FIXED_DIST_LENGTHS.fill(5);
const FIXED_DIST_TREE = buildHuffman(FIXED_DIST_LENGTHS, 32);

/**
 * Inflate RFC 1951 raw DEFLATE stream with strict output size cap enforced during inflation.
 *
 * @param {Uint8Array} input Compressed raw DEFLATE bytes.
 * @param {object} options
 * @param {number} options.maxOutputBytes Hard limit enforced byte-by-byte during inflation.
 * @param {number} [options.expectedSize] Optional exact uncompressed size hint for initial allocation.
 * @returns {Uint8Array} Decompressed bytes.
 */
export function inflateRaw(input, options = {}) {
  const maxOutputBytes = Number.isFinite(options.maxOutputBytes) ? options.maxOutputBytes : 0;
  if (maxOutputBytes < 0) {
    throw makeError('E_ZIP_LIMIT', '展開サイズ上限が不正です。');
  }

  const inputLen = input.byteLength;
  let bytePos = 0;
  let bitBuf = 0;
  let bitCount = 0;

  function ensureBits(n) {
    while (bitCount < n) {
      if (bytePos >= inputLen) {
        throw makeError('E_ZIP_CORRUPT', '圧縮データが途中で終了しています。');
      }
      bitBuf |= input[bytePos] << bitCount;
      bytePos += 1;
      bitCount += 8;
    }
  }

  function readBits(n) {
    if (n === 0) return 0;
    ensureBits(n);
    const val = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCount -= n;
    return val;
  }

  function alignToByte() {
    const skip = bitCount & 7;
    bitBuf >>>= skip;
    bitCount -= skip;
  }

  function decodeSymbol(tree) {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= tree.maxBits; len += 1) {
      code |= readBits(1);
      const count = tree.counts[len];
      if (code - count < first) {
        return tree.symbols[index + (code - first)];
      }
      index += count;
      first += count;
      first <<= 1;
      code <<= 1;
    }
    throw makeError('E_ZIP_CORRUPT', '無効なハフマン符号が含まれています。');
  }

  // Output buffer management with strict cap
  let initialCap = 1024;
  if (Number.isFinite(options.expectedSize) && options.expectedSize >= 0) {
    initialCap = Math.min(options.expectedSize, maxOutputBytes, 1024 * 1024);
  }
  let out = new Uint8Array(Math.max(initialCap, 0));
  let outPos = 0;

  function ensureOutCapacity(needed) {
    const nextPos = outPos + needed;
    if (nextPos > maxOutputBytes) {
      throw makeError('E_ZIP_BOMB', '展開サイズが上限を超過しました。');
    }
    if (nextPos <= out.byteLength) return;
    let newCap = out.byteLength === 0 ? 1024 : out.byteLength * 2;
    while (newCap < nextPos) newCap *= 2;
    if (newCap > maxOutputBytes) newCap = maxOutputBytes;
    const grown = new Uint8Array(newCap);
    grown.set(out.subarray(0, outPos), 0);
    out = grown;
  }

  let isFinal = 0;
  while (isFinal === 0) {
    isFinal = readBits(1);
    const blockType = readBits(2);

    if (blockType === 0) {
      // Stored (uncompressed) block
      alignToByte();
      if (bytePos + 4 > inputLen) {
        throw makeError('E_ZIP_CORRUPT', '非圧縮ブロックヘッダが不足しています。');
      }
      const len = input[bytePos] | (input[bytePos + 1] << 8);
      const nlen = input[bytePos + 2] | (input[bytePos + 3] << 8);
      bytePos += 4;
      if ((len ^ 0xffff) !== nlen) {
        throw makeError('E_ZIP_CORRUPT', '非圧縮ブロック長チェックに失敗しました。');
      }
      if (bytePos + len > inputLen) {
        throw makeError('E_ZIP_CORRUPT', '非圧縮ブロックデータが不足しています。');
      }
      ensureOutCapacity(len);
      out.set(input.subarray(bytePos, bytePos + len), outPos);
      bytePos += len;
      outPos += len;
    } else if (blockType === 1 || blockType === 2) {
      let litTree;
      let distTree;

      if (blockType === 1) {
        litTree = FIXED_LIT_TREE;
        distTree = FIXED_DIST_TREE;
      } else {
        const hlit = readBits(5) + 257;
        const hdist = readBits(5) + 1;
        const hclen = readBits(4) + 4;
        if (hlit > 286 || hdist > 30) {
          throw makeError('E_ZIP_CORRUPT', '動的ハフマンテーブル数が不正です。');
        }

        const codeLenLengths = new Uint8Array(19);
        for (let i = 0; i < hclen; i += 1) {
          codeLenLengths[CODE_LEN_ORDER[i]] = readBits(3);
        }
        const codeLenTree = buildHuffman(codeLenLengths, 19);

        const totalCodes = hlit + hdist;
        const allLengths = new Uint8Array(totalCodes);
        let idx = 0;
        while (idx < totalCodes) {
          const sym = decodeSymbol(codeLenTree);
          if (sym < 16) {
            allLengths[idx] = sym;
            idx += 1;
          } else {
            let repeat;
            let fillVal = 0;
            if (sym === 16) {
              if (idx === 0) throw makeError('E_ZIP_CORRUPT', '不正な符号長反復です。');
              repeat = 3 + readBits(2);
              fillVal = allLengths[idx - 1];
            } else if (sym === 17) {
              repeat = 3 + readBits(3);
              fillVal = 0;
            } else {
              repeat = 11 + readBits(7);
              fillVal = 0;
            }
            if (idx + repeat > totalCodes) {
              throw makeError('E_ZIP_CORRUPT', '符号長配列の範囲外です。');
            }
            allLengths.fill(fillVal, idx, idx + repeat);
            idx += repeat;
          }
        }

        if (allLengths[256] === 0) {
          throw makeError('E_ZIP_CORRUPT', 'EOBシンボル(256)が存在しません。');
        }

        litTree = buildHuffman(allLengths.subarray(0, hlit), hlit);
        distTree = buildHuffman(allLengths.subarray(hlit, totalCodes), hdist);
      }

      // Decode symbols until end-of-block (256)
      while (true) {
        const sym = decodeSymbol(litTree);
        if (sym < 256) {
          ensureOutCapacity(1);
          out[outPos] = sym;
          outPos += 1;
        } else if (sym === 256) {
          break;
        } else {
          const lenIdx = sym - 257;
          if (lenIdx < 0 || lenIdx >= LEN_BASE.length) {
            throw makeError('E_ZIP_CORRUPT', '不正な長さシンボルです。');
          }
          const copyLen = LEN_BASE[lenIdx] + readBits(LEN_EXTRA[lenIdx]);
          const distSym = decodeSymbol(distTree);
          if (distSym < 0 || distSym >= DIST_BASE.length) {
            throw makeError('E_ZIP_CORRUPT', '不正な距離シンボルです。');
          }
          const dist = DIST_BASE[distSym] + readBits(DIST_EXTRA[distSym]);
          if (dist > outPos) {
            throw makeError('E_ZIP_CORRUPT', '展開ウィンドウ外を参照しました。');
          }
          ensureOutCapacity(copyLen);
          // Byte-by-byte copy preserves overlapping back-references (dist < copyLen)
          let src = outPos - dist;
          for (let i = 0; i < copyLen; i += 1) {
            out[outPos] = out[src];
            outPos += 1;
            src += 1;
          }
        }
      }
    } else {
      throw makeError('E_ZIP_CORRUPT', '予約済みブロックタイプ(3)は不正です。');
    }
  }

  return out.subarray(0, outPos);
}
