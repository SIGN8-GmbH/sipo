import { BYTE_RANGE_PLACEHOLDER } from '../constants/byte-range';

export type UpdateSigningPlaceholderOptions = {
  pdf: Buffer;
  /** 0-based index among UNFILLED /ByteRange placeholders. Defaults to 0 (first unfilled). */
  placeholderIndex?: number;
};

export const updateSigningPlaceholder = ({
  pdf,
  placeholderIndex = 0,
}: UpdateSigningPlaceholderOptions) => {
  const length = pdf.length;

  // Find the Nth unfilled /ByteRange (one that still contains the placeholder pattern)
  const placeholderBuf = Buffer.from(BYTE_RANGE_PLACEHOLDER);
  let count = 0;
  let searchStart = 0;
  let byteRangePos = -1;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const pos = pdf.indexOf(placeholderBuf, searchStart);
    if (pos === -1) break;
    if (count === placeholderIndex) {
      byteRangePos = pdf.lastIndexOf('/ByteRange', pos);
      break;
    }
    // Skip past all 3 occurrences of the placeholder in this /ByteRange entry
    searchStart = pos + placeholderBuf.length;
    const pos2 = pdf.indexOf(placeholderBuf, searchStart);
    if (pos2 !== -1) searchStart = pos2 + placeholderBuf.length;
    const pos3 = pdf.indexOf(placeholderBuf, searchStart);
    if (pos3 !== -1) searchStart = pos3 + placeholderBuf.length;
    count++;
  }

  if (byteRangePos === -1) {
    throw new Error(`Unfilled placeholder index ${placeholderIndex} not found`);
  }

  const byteRangeStart = pdf.indexOf(0x5b /* '[' */, byteRangePos);
  const byteRangeEnd = pdf.indexOf(0x5d /* ']' */, byteRangePos);
  const byteRangeSlice = pdf.subarray(byteRangeStart, byteRangeEnd + 1);

  // Find /Contents hex placeholder for THIS sig dict.
  // The /Contents <hex> is typically BEFORE /ByteRange in the dict.
  // The hex block is exactly 65538 bytes: '<' + 65536 hex chars + '>'.
  //
  // Search backwards from /ByteRange for the '>' that ends the hex block,
  // then find the matching '<' 65537 bytes before it.
  //
  // Also handle /Contents AFTER /ByteRange (search forward up to 200 bytes).
  let signatureEnd = -1;
  let signatureStart = -1;

  // Try AFTER /ByteRange first (within 200 bytes)
  const contentsAfter = pdf.indexOf('/Contents', byteRangeEnd);
  if (contentsAfter !== -1 && contentsAfter < byteRangeEnd + 200) {
    signatureStart = pdf.indexOf(0x3c /* '<' */, contentsAfter);
    signatureEnd = pdf.indexOf(0x3e /* '>' */, signatureStart) + 1;
  }

  // Try BEFORE /ByteRange — /Contents is ~65540 bytes before /ByteRange
  if (signatureEnd === -1) {
    const contentsBefore = pdf.lastIndexOf('/Contents', byteRangePos);
    if (contentsBefore !== -1 && contentsBefore > byteRangePos - 66000) {
      signatureStart = pdf.indexOf(0x3c /* '<' */, contentsBefore);
      // Skip past the large hex to find the closing '>'
      // The hex block is 65538 bytes total, so search from signatureStart + 65530
      signatureEnd = pdf.indexOf(0x3e /* '>' */, signatureStart + 65530) + 1;
    }
  }

  if (signatureStart === -1 || signatureEnd === -1) {
    throw new Error('Could not find /Contents hex placeholder for signature dict');
  }

  const signatureSlice = pdf.subarray(signatureStart, signatureEnd);

  const byteRange = [0, 0, 0, 0];
  byteRange[1] = signatureStart;
  byteRange[2] = byteRange[1] + signatureSlice.length;
  byteRange[3] = length - byteRange[2];

  const newByteRange = `[${byteRange.join(' ')}]`.padEnd(byteRangeSlice.length, ' ');

  const updatedPdf = Buffer.concat([
    new Uint8Array(pdf.subarray(0, byteRangeStart)),
    new Uint8Array(Buffer.from(newByteRange)),
    new Uint8Array(pdf.subarray(byteRangeEnd + 1)),
  ]);

  if (updatedPdf.length !== length) {
    throw new Error('Updated PDF length does not match original length');
  }

  return { pdf: updatedPdf, byteRange };
};
