import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFString,
} from '@cantoo/pdf-lib';
import crypto from 'node:crypto';

import { BYTE_RANGE_PLACEHOLDER } from '../constants/byte-range';
import {
  MAX_ADDITIONAL_SIGNERS,
  MAX_FIELDS_PER_SIGNER,
  SIGNATURE_PLACEHOLDER_HEX_SIZE,
} from '../constants/pdf-limits';

export type SignatureFieldPosition = {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
};

export type AdditionalSignerWidget = {
  recipientId: number;
  fields: SignatureFieldPosition[];
};

export type EmbedSigPlaceholderOptions = {
  pdf: Buffer;
  recipientId: number;
  signatureFields: SignatureFieldPosition[];
  useCadesSubFilter?: boolean;
  /**
   * Pre-allocate empty widgets for future signers (no /V, just grey border /AP).
   * These widgets are included in Rev 1 so that future signers can "fill in"
   * their existing widget instead of creating new annotations.
   * This is the key to Adobe accepting multi-sig as "permitted changes" (DocMDP P=2).
   */
  additionalSignerWidgets?: AdditionalSignerWidget[];
};

/**
 * Embed signature placeholder directly into the PDF via pdf-lib.
 *
 * Unlike addSignatureRevisionInline (which appends an incremental update),
 * this function uses pdf-lib to add Widget, AcroForm, and Sig dict as part
 * of the base PDF serialization. The result is a PDF where the signature
 * infrastructure is in Rev 1 — not an incremental update.
 *
 * This matches the bcd.pdf pattern where Sig 1 is part of the base PDF.
 * The /Contents placeholder (65536 hex zeros) will be filled later via
 * updateSigningPlaceholder + embedSignatureInPdf.
 */
export const embedSigPlaceholderInPdf = async ({
  pdf,
  recipientId,
  signatureFields,
  useCadesSubFilter = true,
  additionalSignerWidgets,
}: EmbedSigPlaceholderOptions): Promise<Buffer> => {
  if (signatureFields.length === 0) {
    throw new Error('At least one signature field position is required');
  }

  const pdfDoc = await PDFDocument.load(pdf);
  const context = pdfDoc.context;

  // Validate additionalSignerWidgets bounds
  if (additionalSignerWidgets) {
    if (additionalSignerWidgets.length > MAX_ADDITIONAL_SIGNERS) {
      throw new Error(
        `Too many additional signers (${additionalSignerWidgets.length} > ${MAX_ADDITIONAL_SIGNERS})`,
      );
    }
    for (const signer of additionalSignerWidgets) {
      if (signer.fields.length > MAX_FIELDS_PER_SIGNER) {
        throw new Error(
          `Too many fields for signer ${signer.recipientId} (${signer.fields.length} > ${MAX_FIELDS_PER_SIGNER})`,
        );
      }
    }
  }

  // Create Sig dict with placeholder /Contents
  const contentsHex = '0'.repeat(SIGNATURE_PLACEHOLDER_HEX_SIZE);

  const sigDict = context.obj({
    Filter: PDFName.of('Adobe.PPKLite'),
    SubFilter: PDFName.of(useCadesSubFilter ? 'ETSI.CAdES.detached' : 'adbe.pkcs7.detached'),
    Contents: PDFHexString.of(contentsHex),
    Name: PDFString.of(`Signer ${recipientId}`),
    M: PDFString.of(formatPdfDate(new Date())),
    Prop_Build: context.obj({
      App: context.obj({
        Name: PDFName.of('SIGN8'),
        REx: PDFString.of('2.0.0'),
      }),
    }),
    ByteRange: context.obj([
      PDFNumber.of(0),
      PDFName.of(BYTE_RANGE_PLACEHOLDER),
      PDFName.of(BYTE_RANGE_PLACEHOLDER),
      PDFName.of(BYTE_RANGE_PLACEHOLDER),
    ]),
  });
  const sigRef = context.register(sigDict);

  // Create or get Helvetica font
  let helveticaRef = findExistingHelvetica(pdfDoc);
  if (!helveticaRef) {
    const fontDict = context.obj({
      Type: PDFName.of('Font'),
      Subtype: PDFName.of('Type1'),
      BaseFont: PDFName.of('Helvetica'),
    });
    helveticaRef = context.register(fontDict);
  }

  // Create Widget annotations for each signature field
  const widgetRefs: { ref: ReturnType<typeof context.register>; pageIdx: number }[] = [];

  for (let i = 0; i < signatureFields.length; i++) {
    const field = signatureFields[i];
    const pageIdx = Math.max(0, field.page - 1);
    const page = pdfDoc.getPage(pageIdx);

    // Visible widget with clickable area at the field position
    const x1 = Math.round(field.x);
    const y1 = Math.round(field.y);
    const x2 = Math.round(field.x + field.width);
    const y2 = Math.round(field.y + field.height);
    const w = x2 - x1;
    const h = y2 - y1;

    // Empty appearance stream. The signature image is rendered separately via
    // insertFieldsIntoPdf into page content for higher fidelity (vector rendering).
    const apStream = `% empty appearance`;
    const apStreamBytes = Buffer.from(apStream, 'latin1');
    const apStreamObj = context.stream(apStreamBytes, {
      Type: 'XObject',
      Subtype: 'Form',
      BBox: [0, 0, w, h],
      Resources: {},
    });
    const apRef = context.register(apStreamObj);

    const widgetDict = context.obj({
      Subtype: PDFName.of('Widget'),
      FT: PDFName.of('Sig'),
      Rect: context.obj([PDFNumber.of(x1), PDFNumber.of(y1), PDFNumber.of(x2), PDFNumber.of(y2)]),
      V: sigRef,
      T: PDFString.of(`Sig_Recipient_${recipientId}_${i}`),
      P: page.ref,
      DA: PDFString.of('/Helvetica 10 Tf'),
      NM: PDFString.of(`${recipientId}-${i}-${crypto.randomUUID()}`),
      F: PDFNumber.of(4), // Print flag
      AP: context.obj({ N: apRef }), // Normal appearance — makes widget visible
    });
    const widgetRef = context.register(widgetDict);
    widgetRefs.push({ ref: widgetRef, pageIdx });
  }

  // Pre-allocate widgets for additional signers (no /V, just grey border).
  // These are "empty" signature fields that future signers will fill in.
  if (additionalSignerWidgets && additionalSignerWidgets.length > 0) {
    for (const signer of additionalSignerWidgets) {
      for (let i = 0; i < signer.fields.length; i++) {
        const field = signer.fields[i];
        const pageIdx = Math.max(0, field.page - 1);
        const page = pdfDoc.getPage(pageIdx);

        const x1 = Math.round(field.x);
        const y1 = Math.round(field.y);
        const x2 = Math.round(field.x + field.width);
        const y2 = Math.round(field.y + field.height);
        const w = x2 - x1;
        const h = y2 - y1;

        const apStream = `q 0.5 0.5 0.5 RG 0.5 w 0 0 ${w} ${h} re S Q`;
        const apStreamObj = context.stream(Buffer.from(apStream, 'latin1'), {
          Type: 'XObject',
          Subtype: 'Form',
          BBox: [0, 0, w, h],
          Resources: {},
        });
        const apRef = context.register(apStreamObj);

        // Widget WITHOUT /V — will be filled in when this signer signs
        const widgetDict = context.obj({
          Subtype: PDFName.of('Widget'),
          FT: PDFName.of('Sig'),
          Rect: context.obj([
            PDFNumber.of(x1),
            PDFNumber.of(y1),
            PDFNumber.of(x2),
            PDFNumber.of(y2),
          ]),
          T: PDFString.of(`Sig_Recipient_${signer.recipientId}_${i}`),
          P: page.ref,
          DA: PDFString.of('/Helvetica 10 Tf'),
          NM: PDFString.of(`${signer.recipientId}-${i}-${crypto.randomUUID()}`),
          F: PDFNumber.of(4),
          AP: context.obj({ N: apRef }),
        });
        const widgetRef = context.register(widgetDict);
        widgetRefs.push({ ref: widgetRef, pageIdx });
      }
    }
  }

  // Add widgets to Page /Annots
  const pageAnnotsMap = new Map<number, Array<(typeof widgetRefs)[0]['ref']>>();
  for (const { ref, pageIdx } of widgetRefs) {
    const arr = pageAnnotsMap.get(pageIdx) ?? [];
    arr.push(ref);
    pageAnnotsMap.set(pageIdx, arr);
  }

  for (const [pageIdx, refs] of pageAnnotsMap) {
    const page = pdfDoc.getPage(pageIdx);
    const annots = page.node.get(PDFName.of('Annots'));

    if (annots instanceof PDFArray) {
      // Extend existing Annots
      for (const ref of refs) {
        annots.push(ref);
      }
    } else {
      // Create new Annots array
      const annotsArray = context.obj(refs);
      page.node.set(PDFName.of('Annots'), annotsArray);
    }
  }

  // Set up AcroForm
  const allWidgetRefs = widgetRefs.map((w) => w.ref);

  // Check if AcroForm already exists
  const catalog = pdfDoc.catalog;
  const existingAcroForm = catalog.get(PDFName.of('AcroForm'));

  if (existingAcroForm instanceof PDFDict) {
    // Extend existing Fields
    const fields = existingAcroForm.get(PDFName.of('Fields'));
    if (fields instanceof PDFArray) {
      for (const ref of allWidgetRefs) {
        fields.push(ref);
      }
    }
    // Ensure SigFlags is set
    existingAcroForm.set(PDFName.of('SigFlags'), PDFNumber.of(3));
  } else {
    // Create new AcroForm
    const fieldsArray = context.obj(allWidgetRefs);
    const drDict = context.obj({
      Font: context.obj({
        Helvetica: helveticaRef,
      }),
    });
    const acroFormDict = context.obj({
      Fields: fieldsArray,
      SigFlags: PDFNumber.of(3),
      DR: drDict,
    });
    catalog.set(PDFName.of('AcroForm'), acroFormDict);
  }

  // Add Extensions if not present
  if (!catalog.get(PDFName.of('Extensions'))) {
    catalog.set(
      PDFName.of('Extensions'),
      context.obj({
        ADBE: context.obj({
          BaseVersion: PDFName.of('1.7'),
          ExtensionLevel: PDFNumber.of(8),
        }),
      }),
    );
  }

  // Remove empty /Annots arrays (from prior pdf-lib save)
  for (const page of pdfDoc.getPages()) {
    const annotsRaw = page.node.get(PDFName.of('Annots'));
    if (annotsRaw instanceof PDFArray && annotsRaw.size() === 0) {
      page.node.delete(PDFName.of('Annots'));
    }
  }

  // Save with traditional xref (no object streams)
  const savedBytes = await pdfDoc.save({ useObjectStreams: false });
  return Buffer.from(savedBytes);
};

function formatPdfDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const y = date.getUTCFullYear();
  const m = pad(date.getUTCMonth() + 1);
  const d = pad(date.getUTCDate());
  const h = pad(date.getUTCHours());
  const min = pad(date.getUTCMinutes());
  const sec = pad(date.getUTCSeconds());
  return `D:${y}${m}${d}${h}${min}${sec}+00'00'`;
}

function findExistingHelvetica(
  pdfDoc: PDFDocument,
): ReturnType<typeof pdfDoc.context.register> | null {
  const catalog = pdfDoc.catalog;
  const acroForm = catalog.get(PDFName.of('AcroForm'));
  if (!(acroForm instanceof PDFDict)) return null;
  const dr = acroForm.get(PDFName.of('DR'));
  if (!(dr instanceof PDFDict)) return null;
  const font = dr.get(PDFName.of('Font'));
  if (!(font instanceof PDFDict)) return null;
  const helvetica = font.get(PDFName.of('Helvetica'));
  if (helvetica) return helvetica as ReturnType<typeof pdfDoc.context.register>;
  return null;
}
