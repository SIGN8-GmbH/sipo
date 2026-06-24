import type { PDFDict } from '@cantoo/pdf-lib';
import { PDFName, PDFRef } from '@cantoo/pdf-lib';
import zlib from 'node:zlib';

import { BYTE_RANGE_PLACEHOLDER } from '../constants/byte-range';
import type { DssData } from './add-dss-incremental';
import type { SignatureFieldPosition } from './add-signing-placeholder';
import {
  buildIncrementalUpdate,
  buildModifiedDict,
  findStartXref,
  formatPdfDate,
  getAnnotRefs,
  getFieldRefs,
  getMaxObjectNumber,
  getObjectNumberFromRef,
  parsePdfStructure,
} from './incremental-pdf-utils';

export type SignatureAppearance = {
  imageRgba: Buffer; // Raw RGBA pixel data
  imageWidth: number; // Pixel width
  imageHeight: number; // Pixel height
};

export type AddSigningPlaceholderIncrementalOptions = {
  pdf: Buffer;
  signatureFields?: SignatureFieldPosition[];
  appearance?: SignatureAppearance;
  appearances?: SignatureAppearance[];
  useCadesSubFilter?: boolean;
  /**
   * When provided, the DSS dictionary (cert chains + OCSP responses) is written
   * into the same incremental revision as the signature placeholder. This ensures
   * that all DSS objects are within the signature's ByteRange and Adobe does not
   * see unsigned trailing bytes after the last signature.
   *
   * Collect this with `collectDssData(pdf)` before calling this function.
   */
  dssData?: DssData;
};

/**
 * Add a signing placeholder to a PDF using incremental update.
 * The original PDF bytes are preserved unmodified - new objects are appended.
 * This preserves any existing CMS/PKCS#7 signatures in the PDF.
 *
 * When `appearance` is provided, the widget annotation gets an /AP (appearance stream)
 * containing the rendered signature image. This is the standard PDF mechanism for
 * showing visual content on a signature widget without modifying the page's content
 * streams (which would invalidate prior signatures).
 */
export const addSigningPlaceholderIncremental = async ({
  pdf,
  signatureFields,
  appearance,
  appearances,
  useCadesSubFilter,
  dssData,
}: AddSigningPlaceholderIncrementalOptions): Promise<Buffer> => {
  const maxObjNum = await getMaxObjectNumber(pdf);
  const prevStartXref = findStartXref(pdf);

  // Resolve the effective appearances array: prefer `appearances`, fall back to single `appearance`
  const effectiveAppearances = appearances ?? (appearance ? [appearance] : []);

  // Determine field positions - use all provided fields, or a default invisible one
  const positions =
    signatureFields && signatureFields.length > 0
      ? signatureFields
      : [{ page: 1, x: 0, y: 0, width: 0, height: 0 }];

  // We need page structures for each unique page referenced by field positions
  const uniquePages = [...new Set(positions.map((p) => Math.max(0, p.page - 1)))];

  // Parse structure for the first page (needed for catalog/AcroForm)
  const structure = await parsePdfStructure(pdf, uniquePages[0]);

  // Parse additional pages if widgets span multiple pages
  const pageStructures = new Map<number, { pageRef: PDFRef; pageDict: PDFDict }>();
  pageStructures.set(uniquePages[0], {
    pageRef: structure.pageRef,
    pageDict: structure.pageDict,
  });

  for (const pageIdx of uniquePages.slice(1)) {
    const pageStruct = await parsePdfStructure(pdf, pageIdx);
    pageStructures.set(pageIdx, {
      pageRef: pageStruct.pageRef,
      pageDict: pageStruct.pageDict,
    });
  }

  // Assign new object numbers
  let nextObj = maxObjNum + 1;
  const sigObjNum = nextObj++;

  // Build the signature dictionary content
  const byteRangePlaceholder = `[ 0 /${BYTE_RANGE_PLACEHOLDER} /${BYTE_RANGE_PLACEHOLDER} /${BYTE_RANGE_PLACEHOLDER} ]`;
  // 65536 hex chars = 32768 bytes of signature space
  // AdES-B-T CMS: ~12-20KB (signing cert chain + TSA token + TSA cert chain)
  const contentsPlaceholder = '<' + '0'.repeat(65536) + '>';
  const dateStr = formatPdfDate(new Date());

  const sigContent = [
    '<<',
    '  /Type /Sig',
    '  /Filter /Adobe.PPKLite',
    `  /SubFilter ${useCadesSubFilter ? '/ETSI.CAdES.detached' : '/adbe.pkcs7.detached'}`,
    `  /ByteRange ${byteRangePlaceholder}`,
    `  /Contents ${contentsPlaceholder}`,
    '  /Reason (Signed with SIGN8)',
    `  /M (${dateStr})`,
    '>>',
  ].join('\n');

  const objects: Array<{ objectNumber: number; content: string; stream?: Buffer }> = [
    { objectNumber: sigObjNum, content: sigContent },
  ];

  // Create a widget annotation for each signature field position
  const widgetObjNums: number[] = [];
  const widgetPageIndices: number[] = [];

  for (let i = 0; i < positions.length; i++) {
    const pos = positions[i];
    const fieldAppearance = effectiveAppearances[i] ?? null;
    const widgetObjNum = nextObj++;
    widgetObjNums.push(widgetObjNum);
    widgetPageIndices.push(Math.max(0, pos.page - 1));

    // Build appearance stream objects for this widget
    // When appearance data is provided, embed the rendered signature image.
    // When no appearance data exists but the widget has non-zero dimensions,
    // create a transparent /AP so the widget doesn't hide page content underneath.
    let apLine = '';

    if (fieldAppearance) {
      const { imageRgba, imageWidth, imageHeight } = fieldAppearance;
      const pixelCount = imageWidth * imageHeight;

      // Separate RGBA into RGB and Alpha
      const rgbData = Buffer.alloc(pixelCount * 3);
      const alphaData = Buffer.alloc(pixelCount);
      let hasAlpha = false;

      for (let j = 0; j < pixelCount; j++) {
        rgbData[j * 3] = imageRgba[j * 4];
        rgbData[j * 3 + 1] = imageRgba[j * 4 + 1];
        rgbData[j * 3 + 2] = imageRgba[j * 4 + 2];
        const a = imageRgba[j * 4 + 3];
        alphaData[j] = a;
        if (a < 255) hasAlpha = true;
      }

      const rgbCompressed = zlib.deflateSync(rgbData);

      // Create SMask (alpha) if needed
      let smaskObjNum: number | null = null;

      if (hasAlpha) {
        const alphaCompressed = zlib.deflateSync(alphaData);
        smaskObjNum = nextObj++;
        objects.push({
          objectNumber: smaskObjNum,
          content: [
            '<<',
            '  /Type /XObject',
            '  /Subtype /Image',
            `  /Width ${imageWidth}`,
            `  /Height ${imageHeight}`,
            '  /ColorSpace /DeviceGray',
            '  /BitsPerComponent 8',
            '  /Filter /FlateDecode',
            `  /Length ${alphaCompressed.length}`,
            '>>',
          ].join('\n'),
          stream: alphaCompressed,
        });
      }

      // Create Image XObject (RGB)
      const imageObjNum = nextObj++;
      const smaskLine = smaskObjNum !== null ? `\n  /SMask ${smaskObjNum} 0 R` : '';
      objects.push({
        objectNumber: imageObjNum,
        content: [
          '<<',
          '  /Type /XObject',
          '  /Subtype /Image',
          `  /Width ${imageWidth}`,
          `  /Height ${imageHeight}`,
          '  /ColorSpace /DeviceRGB',
          '  /BitsPerComponent 8',
          '  /Filter /FlateDecode',
          `  /Length ${rgbCompressed.length}${smaskLine}`,
          '>>',
        ].join('\n'),
        stream: rgbCompressed,
      });

      // Create Form XObject (appearance stream) that draws the image
      const bboxW = pos.width;
      const bboxH = pos.height;
      const apStreamText = `q\n${bboxW} 0 0 ${bboxH} 0 0 cm\n/Img Do\nQ\n`;
      const apStreamData = Buffer.from(apStreamText, 'latin1');
      const apFormObjNum = nextObj++;
      objects.push({
        objectNumber: apFormObjNum,
        content: [
          '<<',
          '  /Type /XObject',
          '  /Subtype /Form',
          `  /BBox [ 0 0 ${bboxW} ${bboxH} ]`,
          `  /Resources << /XObject << /Img ${imageObjNum} 0 R >> >>`,
          `  /Length ${apStreamData.length}`,
          '>>',
        ].join('\n'),
        stream: apStreamData,
      });

      apLine = `\n  /AP << /N ${apFormObjNum} 0 R >>`;
    } else if (pos.width > 0 && pos.height > 0) {
      // No appearance data but visible widget — create transparent Form XObject
      // so the widget doesn't hide page content rendered underneath
      const emptyStreamText = 'q Q\n';
      const emptyStreamData = Buffer.from(emptyStreamText, 'latin1');
      const emptyFormObjNum = nextObj++;
      objects.push({
        objectNumber: emptyFormObjNum,
        content: [
          '<<',
          '  /Type /XObject',
          '  /Subtype /Form',
          `  /BBox [ 0 0 ${pos.width} ${pos.height} ]`,
          '  /Resources << /ProcSet [ /PDF ] >>',
          `  /Length ${emptyStreamData.length}`,
          '>>',
        ].join('\n'),
        stream: emptyStreamData,
      });

      apLine = `\n  /AP << /N ${emptyFormObjNum} 0 R >>`;
    }

    // Build the widget annotation
    const pageIdx = Math.max(0, pos.page - 1);
    const pageInfo = pageStructures.get(pageIdx)!;
    const rect = `[ ${pos.x} ${pos.y} ${pos.x + pos.width} ${pos.y + pos.height} ]`;
    const fieldName = `Signature_Org_${Date.now()}_${i}`;

    const widgetContent = [
      '<<',
      '  /Type /Annot',
      '  /Subtype /Widget',
      '  /FT /Sig',
      `  /Rect ${rect}`,
      `  /V ${sigObjNum} 0 R`,
      `  /T (${fieldName})`,
      `  /F 4${apLine}`,
      `  /P ${pageInfo.pageRef.toString()}`,
      '>>',
    ].join('\n');

    objects.push({ objectNumber: widgetObjNum, content: widgetContent });
  }

  // Each widget is a standalone merged Field+Widget object (ISO 32000-1 §12.7.4.5).
  // Multiple visual positions for one signature = N independent Field+Widget objects,
  // all sharing the same /V (sig dict) but each with a unique /T name.
  // No parent-kids hierarchy — validators require exactly one widget per field.
  const acroFormFieldObjNums: number[] = [...widgetObjNums];

  // Update page Annots arrays for each affected page
  for (const pageIdx of uniquePages) {
    const pageInfo = pageStructures.get(pageIdx)!;
    const pageObjNum = getObjectNumberFromRef(pageInfo.pageRef);

    // Collect widget refs that belong to this page
    const pageWidgetRefs = widgetObjNums
      .filter((_, idx) => widgetPageIndices[idx] === pageIdx)
      .map((num) => `${num} 0 R`);

    objects.push({
      objectNumber: pageObjNum,
      content: buildModifiedDict(pageInfo.pageDict, {
        replace: {
          '/Annots': `[ ${[...getAnnotRefs(pageInfo.pageDict), ...pageWidgetRefs].join(' ')} ]`,
        },
      }),
    });
  }

  // Handle AcroForm
  let acroFormObjNum: number;

  if (structure.acroFormRef) {
    acroFormObjNum = getObjectNumberFromRef(structure.acroFormRef);
  } else {
    // AcroForm is inline or doesn't exist - create a new object
    acroFormObjNum = nextObj++;
  }

  const existingFieldRefs = structure.acroFormDict ? getFieldRefs(structure.acroFormDict) : [];
  const allFieldRefs = [...existingFieldRefs, ...acroFormFieldObjNums.map((n) => `${n} 0 R`)];
  const fieldsStr = `[ ${allFieldRefs.join(' ')} ]`;

  const acroFormContent = buildModifiedDict(structure.acroFormDict, {
    replace: {
      '/Fields': fieldsStr,
      '/SigFlags': '3',
    },
  });

  objects.push({ objectNumber: acroFormObjNum, content: acroFormContent });

  // Build the Catalog update — needed when AcroForm was inline/new.
  const catalogReplace: Record<string, string> = {};

  if (!structure.acroFormRef) {
    catalogReplace['/AcroForm'] = `${acroFormObjNum} 0 R`;
  }

  // Always create a DSS object in the signature revision so the Catalog has /DSS from Rev 2.
  // This prevents Rev 3+ from needing to modify the Catalog (which Adobe flags as "altered").
  // If dssData is provided, populate with certs/OCSPs. Otherwise create an empty DSS.
  const certRefs: string[] = [];
  if (dssData) {
    for (const certDer of dssData.certDers) {
      const objNum = nextObj++;
      certRefs.push(`${objNum} 0 R`);
      objects.push({
        objectNumber: objNum,
        content: `<< /Length ${certDer.length} >>`,
        stream: certDer,
      });
    }
  }

  const ocspRefs: string[] = [];
  if (dssData) {
    for (const ocspResp of dssData.ocspResponses) {
      const objNum = nextObj++;
      ocspRefs.push(`${objNum} 0 R`);
      objects.push({
        objectNumber: objNum,
        content: `<< /Length ${ocspResp.length} >>`,
        stream: ocspResp,
      });
    }
  }

  // Reuse existing DSS object number if present (chaining). Otherwise allocate new.
  const existingDssValue = structure.catalogDict.get(PDFName.of('DSS'));
  const existingDssObjNum =
    existingDssValue instanceof PDFRef ? existingDssValue.objectNumber : null;
  const dssDictObjNum = existingDssObjNum ?? nextObj++;

  const dssParts: string[] = ['<<', '  /Type /DSS'];
  if (certRefs.length > 0) dssParts.push(`  /Certs [ ${certRefs.join(' ')} ]`);
  if (ocspRefs.length > 0) dssParts.push(`  /OCSPs [ ${ocspRefs.join(' ')} ]`);
  dssParts.push('>>');

  objects.push({
    objectNumber: dssDictObjNum,
    content: dssParts.join('\n'),
  });

  if (existingDssObjNum === null) {
    catalogReplace['/DSS'] = `${dssDictObjNum} 0 R`;
  }

  // Write Catalog only if there are changes AND this is the first signature revision.
  // If /DSS already exists in the Catalog, Rev 2 already set it up — touching the Catalog
  // in Rev 3+ causes Adobe to flag prior signatures as "altered".
  const hasDssInCatalog = !!structure.catalogDict.get(PDFName.of('DSS'));
  if (Object.keys(catalogReplace).length > 0 && !hasDssInCatalog) {
    const rootObjNum = getObjectNumberFromRef(structure.rootRef);
    objects.push({
      objectNumber: rootObjNum,
      content: buildModifiedDict(structure.catalogDict, { replace: catalogReplace }),
    });
  }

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
