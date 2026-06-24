import { PDFDocument } from '@cantoo/pdf-lib';
import { groupBy } from 'remeda';

import type { FieldWithSignature } from '@documenso/prisma/types/field-with-signature';
import { embedImageIncremental } from '@documenso/signing/helpers/embed-image-incremental';

import { getPageSize } from './get-page-size';
import { renderFieldsToImage } from './render-fields-to-image';

/**
 * Render fields into a PDF preserving existing CMS signatures.
 *
 * Uses the SAME rendering approach as insertFieldsIntoPdf:
 * - Full page canvas (595×842 points)
 * - Fields positioned at their original coordinates
 * - High quality Konva/skia-canvas rendering
 *
 * But embeds the result as a Content Stream overlay (via embedImageIncremental)
 * instead of re-serializing the PDF (which would destroy existing signatures).
 *
 * Result: Identical visual quality to insertFieldsIntoPdf, safe for signed PDFs.
 */
export const renderAndAddFieldsIncremental = async (
  pdf: Buffer,
  fields: FieldWithSignature[],
): Promise<Buffer> => {
  if (fields.length === 0) {
    return pdf;
  }

  const pdfDoc = await PDFDocument.load(pdf);
  let result = pdf;

  // Group fields by page (like insertFieldsIntoPdf)
  const fieldsGroupedByPage = groupBy(fields, (field) => field.page);

  for (const [pageNumber, pageFields] of Object.entries(fieldsGroupedByPage)) {
    const pageIdx = Number(pageNumber) - 1;
    if (pageIdx < 0 || pageIdx >= pdfDoc.getPageCount()) continue;

    const page = pdfDoc.getPage(pageIdx);
    const { width: pageWidth, height: pageHeight } = getPageSize(page);

    // Render on FULL PAGE canvas at 4x resolution for crisp appearance.
    // insertFieldsIntoPdf exports as vector PDF (infinitely sharp), but we export
    // as raster image so we need higher pixel density to match visual quality.
    // The scale parameter is passed through to renderFieldsToImage which handles
    // canvas sizing AND font/layout scaling internally.
    const renderScale = 4;
    const imageData = await renderFieldsToImage({
      pageWidth,
      pageHeight,
      fields: pageFields,
      scale: renderScale,
    });

    if (!imageData || imageData.width <= 0 || imageData.height <= 0) {
      continue;
    }

    // Embed as full-page Content Stream overlay (preserves existing signatures)
    result = await embedImageIncremental({
      pdf: result,
      imageRgba: imageData.rgba,
      imageWidth: imageData.width,
      imageHeight: imageData.height,
      pageIndex: pageIdx,
      drawX: 0,
      drawY: 0,
      drawWidth: pageWidth,
      drawHeight: pageHeight,
    });
  }

  return result;
};
