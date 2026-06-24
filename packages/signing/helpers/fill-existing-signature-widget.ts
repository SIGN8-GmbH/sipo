import zlib from 'node:zlib';

import { BYTE_RANGE_PLACEHOLDER } from '../constants/byte-range';
import {
  MAX_PDF_OBJECT_NUMBER,
  MAX_WIDGET_SEARCH_INDEX,
  PDF_OBJECT_SEARCH_DISTANCE,
  SIGNATURE_PLACEHOLDER_HEX_SIZE,
} from '../constants/pdf-limits';
import {
  buildIncrementalUpdate,
  findStartXref,
  formatPdfDate,
  getMaxObjectNumber,
  parsePdfStructure,
} from './incremental-pdf-utils';
import { compositeRgbaOnWhite } from './rgba-to-rgb';

export type WidgetAppearanceImage = {
  /** Raw RGBA pixel data for the signature image */
  imageRgba: Buffer;
  imageWidth: number;
  imageHeight: number;
};

export type FillExistingSignatureWidgetOptions = {
  pdf: Buffer;
  recipientId: number;
  useCadesSubFilter?: boolean;
  /**
   * One image per widget (matched by index). When provided, the existing AP
   * Form XObject pointed to by each widget's `/AP /N` is overwritten in the
   * incremental update with a Form XObject that draws this image. The widget
   * dict itself stays byte-identical (no /NM, /AP reference, or /Rect change),
   * so the prior signature's modification-analysis pass is unaffected.
   */
  appearanceImages?: WidgetAppearanceImage[];
};

type WidgetInfo = {
  index: number;
  objNum: number;
  originalDict: string;
  apObjNum: number | null;
  width: number;
  height: number;
};

/**
 * Fill in ALL pre-allocated signature widgets for a subsequent signer.
 *
 * Finds every widget named `Sig_Recipient_${recipientId}_N` in the PDF and
 * sets /V on each one (all pointing to a single shared Sig dict).
 *
 * If `appearanceImages` is provided, the existing AP Form XObject for each
 * widget is also overwritten with one that renders the supplied image. The
 * widget dict bytes are NOT modified beyond injecting `/V` before the closing
 * `>>` — `/NM`, the `/AP` reference number, `/Rect`, `/T`, `/P`, `/DA`, `/F`
 * are all preserved verbatim so Adobe sees the prior signature as untouched.
 *
 * NO new annotations, NO Page /Annots modification, NO Catalog /Fields change.
 * This is a "form fill-in" operation, permitted under DocMDP P=2.
 */
export const fillExistingSignatureWidget = async ({
  pdf,
  recipientId,
  useCadesSubFilter = true,
  appearanceImages,
}: FillExistingSignatureWidgetOptions): Promise<Buffer> => {
  const maxObjNum = await getMaxObjectNumber(pdf);
  const prevStartXref = findStartXref(pdf);
  const structure = await parsePdfStructure(pdf, 0);

  let nextObj = maxObjNum + 1;
  if (nextObj > MAX_PDF_OBJECT_NUMBER) {
    throw new Error(`PDF object number limit exceeded (${nextObj} > ${MAX_PDF_OBJECT_NUMBER})`);
  }

  const objects: Array<{ objectNumber: number; content: string; stream?: Buffer }> = [];

  // Find ALL pre-allocated widgets for this recipient using Buffer search (no regex on full PDF)
  const widgetInfos: WidgetInfo[] = [];

  for (let fieldIdx = 0; fieldIdx < MAX_WIDGET_SEARCH_INDEX; fieldIdx++) {
    const fieldNameBuf = Buffer.from(`(Sig_Recipient_${recipientId}_${fieldIdx})`);
    const fieldNameIdx = pdf.indexOf(fieldNameBuf);
    if (fieldNameIdx === -1) break;

    // Scan backwards in a limited window to find the object number
    const searchStart = Math.max(0, fieldNameIdx - PDF_OBJECT_SEARCH_DISTANCE);
    const before = pdf.subarray(searchStart, fieldNameIdx).toString('latin1');
    const lines = before.split('\n');
    let objNum = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = lines[i].trim().match(/^(\d+)\s+0\s+obj/);
      if (m) {
        objNum = parseInt(m[1], 10);
        break;
      }
    }
    if (objNum === -1) continue;

    // Extract widget dict using string search (not regex on full PDF)
    const objHeader = `${objNum} 0 obj`;
    const objHeaderIdx = pdf.indexOf(Buffer.from(objHeader), searchStart);
    if (objHeaderIdx === -1) continue;

    const endobjBuf = Buffer.from('endobj');
    const endobjIdx = pdf.indexOf(endobjBuf, objHeaderIdx + objHeader.length);
    if (endobjIdx === -1) continue;

    const rawContent = pdf
      .subarray(objHeaderIdx + objHeader.length, endobjIdx)
      .toString('latin1')
      .trim();
    const dictStart = rawContent.indexOf('<<');
    const dictEnd = rawContent.lastIndexOf('>>');
    if (dictStart === -1 || dictEnd === -1) continue;

    const originalDict = rawContent.substring(dictStart, dictEnd + 2);

    // Extract the existing /AP /N <N> 0 R object number so we can overwrite it
    // in the incremental update without changing the widget dict's reference.
    const apMatch = originalDict.match(/\/AP\s*<<\s*\/N\s+(\d+)\s+0\s+R\s*>>/);
    const apObjNum = apMatch ? parseInt(apMatch[1], 10) : null;

    // Extract /Rect to get widget pixel dimensions for the new AP BBox.
    const rectMatch = originalDict.match(
      /\/Rect\s*\[\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s*\]/,
    );
    let width = 0;
    let height = 0;
    if (rectMatch) {
      const x1 = parseFloat(rectMatch[1]);
      const y1 = parseFloat(rectMatch[2]);
      const x2 = parseFloat(rectMatch[3]);
      const y2 = parseFloat(rectMatch[4]);
      width = Math.round(Math.abs(x2 - x1));
      height = Math.round(Math.abs(y2 - y1));
    }

    widgetInfos.push({ index: fieldIdx, objNum, originalDict, apObjNum, width, height });
  }

  if (widgetInfos.length === 0) {
    throw new Error(
      `No pre-allocated widgets found for recipient ${recipientId}. ` +
        `Ensure embedSigPlaceholderInPdf was called with additionalSignerWidgets.`,
    );
  }

  // Create ONE Sig dict shared by all widgets
  const sigObjNum = nextObj++;
  const contentsPlaceholder = '<' + '0'.repeat(SIGNATURE_PLACEHOLDER_HEX_SIZE) + '>';
  const byteRangePlaceholder = `[ 0 /${BYTE_RANGE_PLACEHOLDER} /${BYTE_RANGE_PLACEHOLDER} /${BYTE_RANGE_PLACEHOLDER} ]`;
  const dateStr = formatPdfDate(new Date());

  objects.push({
    objectNumber: sigObjNum,
    content: `<< /Filter /Adobe.PPKLite /SubFilter ${useCadesSubFilter ? '/ETSI.CAdES.detached' : '/adbe.pkcs7.detached'} /Contents ${contentsPlaceholder} /ByteRange ${byteRangePlaceholder} /M (${dateStr}) /Name (Signer ${recipientId}) /Prop_Build<</App<</Name/SIGN8/REx(2.0.0)>>>> >>`,
  });

  // Overwrite each widget's existing AP Form XObject with one that draws the
  // supplied image. We re-use the SAME object number, so the widget dict's
  // `/AP /N <N> 0 R` reference does not need to change — the widget bytes stay
  // identical except for the /V injection below.
  //
  // Pattern: Form XObject content stream uses a PDF inline image (BI/ID/EI) so
  // there is no separate indirect Image XObject. This mirrors
  // add-signature-revision-inline.ts, which is already validated against Adobe.
  if (appearanceImages && appearanceImages.length > 0) {
    for (let i = 0; i < widgetInfos.length; i++) {
      const widget = widgetInfos[i];
      const img = appearanceImages[i];

      if (!img || widget.apObjNum === null || widget.width <= 0 || widget.height <= 0) {
        continue;
      }
      if (img.imageWidth <= 0 || img.imageHeight <= 0 || img.imageRgba.length === 0) {
        continue;
      }

      const pixelCount = img.imageWidth * img.imageHeight;
      const rgbData = compositeRgbaOnWhite(img.imageRgba, pixelCount);
      const rgbCompressed = zlib.deflateSync(rgbData);

      const w = widget.width;
      const h = widget.height;
      const biHeader = `BI\n/W ${img.imageWidth} /H ${img.imageHeight} /CS /RGB /BPC 8 /F /Fl\nID\n`;
      const prefix = Buffer.from(`q\n${w} 0 0 ${h} 0 0 cm\n${biHeader}`, 'latin1');
      const suffix = Buffer.from(`\nEI\nQ\n`, 'latin1');
      const apData = Buffer.concat([prefix, rgbCompressed, suffix]);

      objects.push({
        objectNumber: widget.apObjNum,
        content: `<< /Type /XObject /Subtype /Form /BBox [0 0 ${w} ${h}] /Resources << >> /Length ${apData.length} >>`,
        stream: apData,
      });
    }
  }

  // Patch each widget by inserting ONLY /V before the closing >>.
  //
  // The widget object lives inside the prior signer's signed byte range. Any
  // byte-level change beyond what form fill-in permits (i.e. /V and a
  // same-object-number /AP stream overwrite) causes Adobe's modification
  // analysis to flag the prior signature as "altered". In particular /NM is
  // the widget's stable identity and must not change. The original /AP
  // reference number, /T, /P, /Rect, /DA, /F, key order and whitespace are
  // all preserved verbatim.
  for (const widget of widgetInfos) {
    const { originalDict } = widget;

    const closeIdx = originalDict.lastIndexOf('>>');
    if (closeIdx === -1) continue;

    const patched =
      originalDict.slice(0, closeIdx) + ` /V ${sigObjNum} 0 R ` + originalDict.slice(closeIdx);

    objects.push({
      objectNumber: widget.objNum,
      content: patched,
    });
  }

  if (nextObj > MAX_PDF_OBJECT_NUMBER) {
    throw new Error(`PDF object number limit exceeded after widget creation (${nextObj})`);
  }

  // Build incremental update
  const totalObjectCount = nextObj;
  const incrementalSection = buildIncrementalUpdate({
    originalPdfLength: pdf.length,
    prevStartXref,
    rootRef: structure.rootRef.toString(),
    objects,
    totalObjectCount,
    infoRef: structure.infoRef,
  });

  return Buffer.concat([pdf, incrementalSection]);
};
