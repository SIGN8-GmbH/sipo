import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRef } from '@cantoo/pdf-lib';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

import { BYTE_RANGE_PLACEHOLDER } from '../constants/byte-range';
import { MAX_PDF_OBJECT_NUMBER, SIGNATURE_PLACEHOLDER_HEX_SIZE } from '../constants/pdf-limits';
import {
  buildIncrementalUpdate,
  findStartXref,
  formatPdfDate,
  getAnnotRefs,
  getFieldRefs,
  getMaxObjectNumber,
  getObjectNumberFromRef,
  parsePdfStructure,
} from './incremental-pdf-utils';
import { compositeRgbaOnWhite } from './rgba-to-rgb';

export type SignatureFieldPosition = {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
};

export type WidgetAppearanceImage = {
  /** Raw RGBA pixel data for the signature image */
  imageRgba: Buffer;
  imageWidth: number;
  imageHeight: number;
};

export type AddSignatureRevisionInlineOptions = {
  pdf: Buffer;
  recipientId: number;
  signatureFields: SignatureFieldPosition[];
  useCadesSubFilter?: boolean;
  /**
   * Signature image to use as Widget Appearance Stream (/AP /N).
   * The image is rendered into each Widget's appearance — NOT into Page /Contents.
   * This is a "permitted change" under PDF signature modification rules.
   */
  widgetAppearanceImage?: WidgetAppearanceImage;
  /**
   * Pre-allocate empty widgets for future signers (no /V, just grey border /AP)
   * When signing an already-signed PDF we append an incremental update; adding
   * additional empty widgets for other signers in the same incremental update
   * ensures subsequent signers can fill them (matches embedSigPlaceholderInPdf
   * behaviour but performed inline).
   */
  additionalSignerWidgets?: Array<{ recipientId: number; fields: SignatureFieldPosition[] }>;
};

/**
 * Add a signature revision as an incremental update (matching bcd.pdf pattern).
 *
 * Used for SUBSEQUENT signers (signer 2+). The first signer's infrastructure
 * is embedded directly in the base PDF via embedSigPlaceholderInPdf.
 *
 * This function creates an incremental update with:
 * - Sig dict + Widget(s) (new objects)
 * - Catalog rewrite (INLINE AcroForm with extended /Fields)
 * - Page rewrite (INLINE Annots extended)
 *
 * Matches bcd.pdf Rev 3 pattern exactly: inline AcroForm, inline Annots,
 * Catalog + Page rewritten in the incremental update.
 */
export const addSignatureRevisionInline = async ({
  pdf,
  recipientId,
  signatureFields,
  useCadesSubFilter = true,
  widgetAppearanceImage,
  additionalSignerWidgets,
}: AddSignatureRevisionInlineOptions): Promise<Buffer> => {
  if (signatureFields.length === 0) {
    throw new Error('At least one signature field position is required');
  }

  const allPageIndices = new Set(signatureFields.map((f) => Math.max(0, f.page - 1)));
  const pageStructures = new Map<number, { pageRef: PDFRef; pageDict: PDFDict }>();

  for (const pageIdx of allPageIndices) {
    const struct = await parsePdfStructure(pdf, pageIdx);
    pageStructures.set(pageIdx, { pageRef: struct.pageRef, pageDict: struct.pageDict });
  }

  const firstPageIdx = allPageIndices.values().next().value!;
  const structure = await parsePdfStructure(pdf, firstPageIdx);

  const maxObjNum = await getMaxObjectNumber(pdf);
  const prevStartXref = findStartXref(pdf);

  let nextObj = maxObjNum + 1;
  if (nextObj > MAX_PDF_OBJECT_NUMBER) {
    throw new Error(`PDF object number limit exceeded (${nextObj} > ${MAX_PDF_OBJECT_NUMBER})`);
  }
  const objects: Array<{ objectNumber: number; content: string; stream?: Buffer }> = [];

  // --- Sig dict ---
  const sigObjNum = nextObj++;
  const contentsPlaceholder = '<' + '0'.repeat(SIGNATURE_PLACEHOLDER_HEX_SIZE) + '>';
  const byteRangePlaceholder = `[ 0 /${BYTE_RANGE_PLACEHOLDER} /${BYTE_RANGE_PLACEHOLDER} /${BYTE_RANGE_PLACEHOLDER} ]`;
  const dateStr = formatPdfDate(new Date());
  const signerName = `Signer ${recipientId}`;

  objects.push({
    objectNumber: sigObjNum,
    content: `<< /Filter /Adobe.PPKLite /SubFilter ${useCadesSubFilter ? '/ETSI.CAdES.detached' : '/adbe.pkcs7.detached'} /Contents ${contentsPlaceholder} /ByteRange ${byteRangePlaceholder} /M (${dateStr}) /Name (${signerName}) /Prop_Build<</App<</Name/SIGN8/REx(2.0.0)>>>> >>`,
  });

  // --- Font: reuse existing Helvetica ---
  let fontObjNum: number | null = null;

  // Resolve AcroForm (may be inline PDFDict or indirect PDFRef)
  const existingAcroFormRaw = structure.catalogDict.get(PDFName.of('AcroForm'));
  let existingAcroFormDict: PDFDict | null = null;

  if (existingAcroFormRaw instanceof PDFRef) {
    const tempDoc = await PDFDocument.load(pdf, { ignoreEncryption: true });
    const resolved = tempDoc.context.lookup(existingAcroFormRaw);
    if (resolved instanceof PDFDict) existingAcroFormDict = resolved;
  } else if (existingAcroFormRaw instanceof PDFDict) {
    existingAcroFormDict = existingAcroFormRaw;
  }

  if (existingAcroFormDict) {
    const dr = existingAcroFormDict.get(PDFName.of('DR'));
    if (dr instanceof PDFDict) {
      const fontDict = dr.get(PDFName.of('Font'));
      if (fontDict instanceof PDFDict) {
        const helvetica = fontDict.get(PDFName.of('Helvetica'));
        if (helvetica instanceof PDFRef) {
          fontObjNum = helvetica.objectNumber;
        }
      }
    }
  }
  if (fontObjNum === null) {
    fontObjNum = nextObj++;
    objects.push({
      objectNumber: fontObjNum,
      content: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    });
  }

  // --- Widgets ---
  const widgetObjNums: number[] = [];
  const widgetPageMap = new Map<number, number[]>();

  // --- Build shared inline image data for Widget appearance (if provided) ---
  // Uses PDF inline image operators (BI/ID/EI) to embed the image directly in
  // the Form XObject content stream. A separate Image XObject (indirect object)
  // would be flagged by Adobe's modification analysis as an unauthorized change
  // when validating earlier signatures. Inline images live inside the annotation
  // appearance and are recognized as a permitted change under DocMDP P=2.
  let sharedInlineImageData: {
    rgbCompressed: Buffer;
    imageWidth: number;
    imageHeight: number;
  } | null = null;

  if (widgetAppearanceImage) {
    const { imageRgba, imageWidth, imageHeight } = widgetAppearanceImage;
    const pixelCount = imageWidth * imageHeight;
    const rgbData = compositeRgbaOnWhite(imageRgba, pixelCount);
    const rgbCompressed = zlib.deflateSync(rgbData);
    sharedInlineImageData = { rgbCompressed, imageWidth, imageHeight };
  }

  for (let i = 0; i < signatureFields.length; i++) {
    const pageIdx = Math.max(0, signatureFields[i].page - 1);
    const pageInfo = pageStructures.get(pageIdx)!;

    const widgetObjNum = nextObj++;
    const fieldName = `Sig_Recipient_${recipientId}_${i}`;
    const nmUuid = `${recipientId}-${i}-${crypto.randomUUID()}`;

    const field = signatureFields[i];
    const x1 = Math.round(field.x);
    const y1 = Math.round(field.y);
    const x2 = Math.round(field.x + field.width);
    const y2 = Math.round(field.y + field.height);
    const w = x2 - x1;
    const h = y2 - y1;

    // Build Widget appearance stream (/AP /N) using inline image operators.
    // The image is drawn inside a Form XObject that matches the Widget's Rect dimensions.
    // This keeps the visual inside the annotation — no Page /Contents modification needed.
    let apRef = '';
    if (sharedInlineImageData !== null && w > 0 && h > 0) {
      const { rgbCompressed, imageWidth, imageHeight } = sharedInlineImageData;
      // PDF inline image: BI <params> ID <data> EI (no separate XObject needed)
      const biHeader = `BI\n/W ${imageWidth} /H ${imageHeight} /CS /RGB /BPC 8 /F /Fl\nID\n`;
      const prefix = Buffer.from(`q\n${w} 0 0 ${h} 0 0 cm\n${biHeader}`, 'latin1');
      const suffix = Buffer.from(`\nEI\nQ\n`, 'latin1');
      const apData = Buffer.concat([prefix, rgbCompressed, suffix]);
      const apObjNum = nextObj++;
      objects.push({
        objectNumber: apObjNum,
        content: `<< /Type /XObject /Subtype /Form /BBox [0 0 ${w} ${h}] /Resources << >> /Length ${apData.length} >>`,
        stream: apData,
      });
      apRef = ` /AP << /N ${apObjNum} 0 R >>`;
    }

    objects.push({
      objectNumber: widgetObjNum,
      content: `<< /Subtype /Widget /FT /Sig /Rect [${x1} ${y1} ${x2} ${y2}] /V ${sigObjNum} 0 R /T (${fieldName}) /P ${pageInfo.pageRef.toString()} /DA (/Helvetica 10 Tf) /NM (${nmUuid}) /F 4${apRef} >>`,
    });

    widgetObjNums.push(widgetObjNum);
    const pageWidgets = widgetPageMap.get(pageIdx) ?? [];
    pageWidgets.push(widgetObjNum);
    widgetPageMap.set(pageIdx, pageWidgets);
  }

  // --- Additional signer widgets (pre-allocated, WITHOUT /V) ---
  if (additionalSignerWidgets && additionalSignerWidgets.length > 0) {
    for (const signer of additionalSignerWidgets) {
      for (let i = 0; i < signer.fields.length; i++) {
        const field = signer.fields[i];
        const pageIdx = Math.max(0, field.page - 1);
        const pageInfo = pageStructures.get(pageIdx)!;

        const widgetObjNum = nextObj++;
        const fieldName = `Sig_Recipient_${signer.recipientId}_${i}`;
        const nmUuid = `${signer.recipientId}-${i}-${crypto.randomUUID()}`;

        const x1 = Math.round(field.x);
        const y1 = Math.round(field.y);
        const x2 = Math.round(field.x + field.width);
        const y2 = Math.round(field.y + field.height);
        const w = x2 - x1;
        const h = y2 - y1;

        // Create a simple gray border appearance stream (like embedSigPlaceholderInPdf)
        let apRef = '';
        if (w > 0 && h > 0) {
          const apData = Buffer.from(`q 0.5 0.5 0.5 RG 0.5 w 0 0 ${w} ${h} re S Q`, 'latin1');
          const apObjNum = nextObj++;
          objects.push({
            objectNumber: apObjNum,
            content: `<< /Type /XObject /Subtype /Form /BBox [0 0 ${w} ${h}] /Resources << >> /Length ${apData.length} >>`,
            stream: apData,
          });
          apRef = ` /AP << /N ${apObjNum} 0 R >>`;
        }

        // Widget WITHOUT /V (empty placeholder)
        objects.push({
          objectNumber: widgetObjNum,
          content: `<< /Subtype /Widget /FT /Sig /Rect [${x1} ${y1} ${x2} ${y2}] /T (${fieldName}) /P ${pageInfo.pageRef.toString()} /DA (/Helvetica 10 Tf) /NM (${nmUuid}) /F 4${apRef} >>`,
        });

        widgetObjNums.push(widgetObjNum);
        const pageWidgets = widgetPageMap.get(pageIdx) ?? [];
        pageWidgets.push(widgetObjNum);
        widgetPageMap.set(pageIdx, pageWidgets);
      }
    }
  }

  // --- Resolve existing field refs (from AcroForm, handling both inline and indirect) ---
  const existingFieldRefs = existingAcroFormDict ? getFieldRefs(existingAcroFormDict) : [];
  const allFieldRefs = [...existingFieldRefs, ...widgetObjNums.map((n) => `${n} 0 R`)];

  // --- Page rewrite: ONLY add /Annots (NO /Contents or /Resources modification) ---
  // We need a PDFDocument for resolving indirect refs
  const resolverDoc = await PDFDocument.load(pdf, { ignoreEncryption: true });

  for (const [pageIdx, newWidgetObjNums] of widgetPageMap) {
    const pageInfo = pageStructures.get(pageIdx)!;
    const pageObjNum = getObjectNumberFromRef(pageInfo.pageRef);

    // Resolve existing Annots (may be inline array or indirect ref)
    let existingAnnotRefs: string[];
    const existingAnnotsRaw = pageInfo.pageDict.get(PDFName.of('Annots'));

    if (existingAnnotsRaw instanceof PDFRef) {
      const resolved = resolverDoc.context.lookup(existingAnnotsRaw);
      existingAnnotRefs = [];
      if (resolved instanceof PDFArray) {
        for (let i = 0; i < resolved.size(); i++) {
          const item = resolved.get(i);
          if (item) existingAnnotRefs.push(item.toString());
        }
      }
    } else {
      existingAnnotRefs = getAnnotRefs(pageInfo.pageDict);
    }

    const newAnnotRefs = newWidgetObjNums.map((n) => `${n} 0 R`);
    const allAnnotRefs = [...existingAnnotRefs, ...newAnnotRefs];

    // Rebuild page preserving ORIGINAL formatting, only replacing /Annots.
    // Page /Contents and /Resources are NOT modified — signature visuals are
    // in Widget /AP appearance streams, which is a permitted change.
    let pageStr = pageInfo.pageDict.toString();

    const annotsValue = `[ ${allAnnotRefs.join(' ')} ]`;
    if (pageStr.includes('/Annots')) {
      pageStr = pageStr.replace(/\/Annots\s*\[[^\]]*\]/, `/Annots ${annotsValue}`);
      pageStr = pageStr.replace(/\/Annots\s+\d+\s+0\s+R/, `/Annots ${annotsValue}`);
    } else {
      const closingIdx = pageStr.lastIndexOf('>>');
      pageStr =
        pageStr.substring(0, closingIdx) +
        `/Annots ${annotsValue}\n` +
        pageStr.substring(closingIdx);
    }

    objects.push({
      objectNumber: pageObjNum,
      content: pageStr,
    });
  }

  // --- Catalog rewrite preserving ORIGINAL formatting ---
  // Only modify /Fields inside /AcroForm — keep everything else byte-identical.
  let catalogStr = structure.catalogDict.toString();

  // Replace ONLY the /Fields array value inside /AcroForm
  const fieldsValue = `[ ${allFieldRefs.join(' ')} ]`;
  catalogStr = catalogStr.replace(/\/Fields\s*\[[^\]]*\]/, `/Fields ${fieldsValue}`);

  // Ensure /SigFlags exists in AcroForm
  if (!catalogStr.includes('/SigFlags')) {
    catalogStr = catalogStr.replace(/\/Fields\s*\[[^\]]*\]/, `$& /SigFlags 3`);
  }

  // Ensure /Extensions exists
  if (!catalogStr.includes('/Extensions')) {
    const closingIdx = catalogStr.lastIndexOf('>>');
    catalogStr =
      catalogStr.substring(0, closingIdx) +
      `/Extensions <<\n/ADBE <<\n/BaseVersion /1.7\n/ExtensionLevel 8\n>>\n>>\n` +
      catalogStr.substring(closingIdx);
  }

  const rootObjNum = getObjectNumberFromRef(structure.rootRef);
  objects.push({
    objectNumber: rootObjNum,
    content: catalogStr,
  });

  // --- Build incremental update ---
  const totalObjectCount = nextObj;
  const incrementalSection = buildIncrementalUpdate({
    originalPdfLength: pdf.length,
    prevStartXref,
    rootRef: structure.rootRef.toString(),
    objects,
    totalObjectCount,
    infoRef: structure.infoRef,
    idArray: structure.idArray,
  });

  return Buffer.concat([pdf, incrementalSection]);
};
