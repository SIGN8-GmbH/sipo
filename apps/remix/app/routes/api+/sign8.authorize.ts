import { PDFDocument, PDFName } from '@cantoo/pdf-lib';
import { FieldType, Prisma } from '@prisma/client';
import crypto from 'node:crypto';
import { redirect } from 'react-router';

import { insertFieldsIntoPdf } from '@documenso/lib/server-only/pdf/insert-fields-into-pdf';
import { getSign8AuthorizationUrl } from '@documenso/lib/server-only/sign8/sign8-oauth';
import { getFileServerSide } from '@documenso/lib/universal/upload/get-file.server';
import { env } from '@documenso/lib/utils/env';
import { prisma } from '@documenso/prisma';
import type { FieldWithSignature } from '@documenso/prisma/types/field-with-signature';
import { embedSigPlaceholderInPdf } from '@documenso/signing/helpers/embed-sig-placeholder-in-pdf';
import { fillExistingSignatureWidget } from '@documenso/signing/helpers/fill-existing-signature-widget';
import { updateSigningPlaceholder } from '@documenso/signing/helpers/update-signing-placeholder';

import type { Route } from './+types/sign8.authorize';

/**
 * API endpoint to initiate Sign8 OAuth flow for QES/AES signing.
 *
 * Multi-signature approach:
 * - First signer: Creates a fresh PDF structure (via copyPages), renders visual fields,
 *   and pre-allocates empty signature widgets for ALL recipients (SES, AES, QES).
 * - Subsequent signers: Fill in their pre-allocated widget (form fill-in, DocMDP P=2).
 *   This avoids creating new annotations or modifying Page/Catalog, which Adobe's
 *   modification analysis would flag as unauthorized changes to the signed document.
 * - Already-signed PDFs: Use incremental updates to add signatures without destroying
 *   existing CMS signatures.
 */
export const action = async ({ request }: Route.ActionArgs) => {
  const formData = await request.formData();
  const token = formData.get('token') as string | null;
  const returnUrl = formData.get('returnUrl') as string | null;
  const fullName = formData.get('fullName') as string | null;
  const signatureParam = formData.get('signature') as string | null;

  if (!token) {
    return Response.json({ error: 'Missing recipient token' }, { status: 400 });
  }

  if (!returnUrl) {
    return Response.json({ error: 'Missing return URL' }, { status: 400 });
  }

  // Validate returnUrl to prevent open redirect attacks
  try {
    const allowedOrigin = new URL(env('NEXT_PUBLIC_WEBAPP_URL') ?? '').origin;
    const parsedReturnUrl = new URL(returnUrl);
    if (parsedReturnUrl.origin !== allowedOrigin) {
      return Response.json({ error: 'Invalid return URL' }, { status: 400 });
    }
  } catch {
    return Response.json({ error: 'Invalid return URL' }, { status: 400 });
  }

  // Get the recipient with envelope, document data, and fields
  const recipient = await prisma.recipient.findFirst({
    where: { token },
    select: {
      id: true,
      name: true,
      signatureLevel: true,
      signingStatus: true,
      fields: {
        include: {
          signature: true,
        },
      },
      envelope: {
        select: {
          id: true,
          teamId: true,
          team: {
            select: {
              organisationId: true,
            },
          },
          recipients: {
            select: {
              id: true,
              name: true,
              role: true,
              signatureLevel: true,
              signingStatus: true,
              fields: {
                where: { type: FieldType.SIGNATURE },
                select: {
                  page: true,
                  positionX: true,
                  positionY: true,
                  width: true,
                  height: true,
                },
              },
            },
          },
          envelopeItems: {
            select: {
              id: true,
              documentData: true,
            },
            orderBy: {
              order: 'asc',
            },
            take: 1,
          },
        },
      },
    },
  });

  if (!recipient) {
    return Response.json({ error: 'Recipient not found' }, { status: 404 });
  }

  if (recipient.signatureLevel !== 'QES' && recipient.signatureLevel !== 'AES') {
    return Response.json(
      { error: 'This recipient is not configured for QES or AES signing' },
      { status: 400 },
    );
  }

  if (recipient.signingStatus === 'SIGNED') {
    return Response.json({ error: 'Document already signed' }, { status: 400 });
  }

  const firstEnvelopeItem = recipient.envelope?.envelopeItems[0];
  if (!firstEnvelopeItem?.documentData) {
    return Response.json({ error: 'Document data not found' }, { status: 404 });
  }

  // Check if another Sign8 signer has already completed — chain on their signed PDF
  const otherSign8Recipients = (recipient.envelope?.recipients ?? []).filter(
    (r) =>
      r.id !== recipient.id &&
      (r.signatureLevel === 'QES' || r.signatureLevel === 'AES') &&
      r.signingStatus === 'SIGNED',
  );

  let chainBasePdf: Buffer | null = null;
  if (otherSign8Recipients.length > 0) {
    const existingPending = await prisma.sign8QESPendingSignature.findFirst({
      where: { recipientId: { in: otherSign8Recipients.map((r) => r.id) } },
      select: { preparedPdfData: true, certChainJson: true },
      orderBy: { createdAt: 'desc' },
    });
    if (existingPending) {
      chainBasePdf = Buffer.from(existingPending.preparedPdfData, 'base64');

      // NOTE: DSS (Document Security Store) is NOT added between signatures here.
      // Adding DSS as a separate revision between signers causes Adobe to flag
      // "altered" because the Catalog rewrite is seen as unauthorized modification.
      // Instead, DSS is added AFTER all signatures in seal-document.handler.ts
      // where it's part of the final sealing process.
    }
  }

  // Block if another Sign8 signer is currently in progress
  const inProgressSign8Recipients = (recipient.envelope?.recipients ?? []).filter(
    (r) =>
      r.id !== recipient.id &&
      (r.signatureLevel === 'QES' || r.signatureLevel === 'AES') &&
      r.signingStatus !== 'SIGNED',
  );

  if (inProgressSign8Recipients.length > 0 && chainBasePdf === null) {
    const activePending = await prisma.sign8QESPendingSignature.findFirst({
      where: {
        recipientId: { in: inProgressSign8Recipients.map((r) => r.id) },
        expiresAt: { gt: new Date() },
      },
      select: { id: true },
    });

    if (activePending) {
      return Response.json(
        {
          error:
            'Another signer is currently completing their signature. Please try again shortly.',
        },
        { status: 409 },
      );
    }
  }

  // Build visual signature fields for current recipient
  const isBase64Signature = signatureParam?.startsWith('data:image/');
  const signatureValue = signatureParam || fullName || recipient.name || 'Digital Signature';

  const fieldsToRender: FieldWithSignature[] = recipient.fields
    .filter((field) => field.type === FieldType.SIGNATURE)
    .map((field) => ({
      ...field,
      inserted: true,
      customText: isBase64Signature ? '' : signatureValue,
      signature: {
        id: 0,
        created: new Date(),
        recipientId: recipient.id,
        fieldId: field.id,
        signatureImageAsBase64: isBase64Signature ? signatureParam : null,
        typedSignature: isBase64Signature ? null : signatureValue,
        signatureLevel: recipient.signatureLevel,
        sign8SignatureData: null,
        sign8PendingSignatureId: null,
        sign8CredentialId: null,
      },
    }));

  try {
    let pdfBuffer: Buffer;

    if (chainBasePdf !== null) {
      // === CHAINING PATH ===
      // Prior signer's signed PDF — Signer 2+ fills in pre-allocated widget.
      pdfBuffer = chainBasePdf;

      // Render the current signer's own non-signature annotation fields (TEXT, DATE,
      // NAME, EMAIL, CHECKBOX) as incremental Button Widget annotations.
      // DocMDP P=2 explicitly permits "form field additions" as a change type, so
      // these incremental widgets do not invalidate the prior QES/AES signature.
      // They are added BEFORE the signature placeholder so the ByteRange covers them.
      const myAnnotationFields = recipient.fields.filter(
        (f) => f.type !== FieldType.SIGNATURE && f.inserted,
      );

      if (myAnnotationFields.length > 0) {
        try {
          const { addFieldAppearancesIncremental } =
            await import('@documenso/signing/helpers/add-field-appearances-incremental');
          const { renderFieldsToImage } =
            await import('@documenso/lib/server-only/pdf/render-fields-to-image');

          const tempDoc = await PDFDocument.load(pdfBuffer);
          const appearances: Array<{
            page: number;
            x: number;
            y: number;
            width: number;
            height: number;
            imageRgba: Buffer;
            imageWidth: number;
            imageHeight: number;
          }> = [];

          for (const field of myAnnotationFields) {
            const pageIdx = field.page - 1;
            if (pageIdx < 0 || pageIdx >= tempDoc.getPageCount()) continue;
            const page = tempDoc.getPage(pageIdx);
            const { width: pw, height: ph } = page.getSize();
            const fw = (Number(field.width) / 100) * pw;
            const fh = (Number(field.height) / 100) * ph;
            const fieldW = Math.round(fw);
            const fieldH = Math.round(fh);
            if (fieldW <= 0 || fieldH <= 0) continue;

            const fieldX = (Number(field.positionX) / 100) * pw;
            const fieldY = ph - (Number(field.positionY) / 100) * ph - fh;

            const imgData = await renderFieldsToImage({
              pageWidth: fieldW,
              pageHeight: fieldH,
              fields: [
                {
                  ...field,
                  inserted: true,
                  positionX: new Prisma.Decimal(0),
                  positionY: new Prisma.Decimal(0),
                  width: new Prisma.Decimal(100),
                  height: new Prisma.Decimal(100),
                },
              ],
              scale: 4,
            });

            if (imgData && imgData.width > 0) {
              appearances.push({
                page: field.page,
                x: fieldX,
                y: fieldY,
                width: fw,
                height: fh,
                imageRgba: imgData.rgba,
                imageWidth: imgData.width,
                imageHeight: imgData.height,
              });
            }
          }

          if (appearances.length > 0) {
            pdfBuffer = await addFieldAppearancesIncremental({ pdf: pdfBuffer, appearances });
          }
        } catch (annotErr) {
          console.warn(
            'sign8.authorize - annotation field rendering failed (non-fatal):',
            annotErr,
          );
        }
      }
    } else {
      // === FIRST SIGNER PATH ===
      // Use documentData.data (current version) which preserves existing signatures.
      // getFileServerSide may use initialData which strips signatures from re-uploaded PDFs.
      const pdfContent = await getFileServerSide(firstEnvelopeItem.documentData);
      let rawPdfBuffer = Buffer.isBuffer(pdfContent) ? pdfContent : Buffer.from(pdfContent);

      // If the decoded data doesn't have signatures but documentData.data is larger,
      // re-decode from the data field directly (handles re-uploaded signed PDFs)
      if (
        firstEnvelopeItem.documentData.data &&
        firstEnvelopeItem.documentData.type === 'BYTES_64'
      ) {
        const fullData = Buffer.from(firstEnvelopeItem.documentData.data, 'base64');
        if (fullData.length > rawPdfBuffer.length) {
          rawPdfBuffer = fullData;
        }
      }

      // Check if the uploaded PDF already has signatures (various filter formats)
      const pdfText = rawPdfBuffer.toString('latin1');
      const hasExistingSignatures =
        pdfText.includes('Adobe.PPKLite') ||
        pdfText.includes('adbe.pkcs7') ||
        pdfText.includes('ETSI.CAdES') ||
        pdfText.includes('/ByteRange');

      if (hasExistingSignatures) {
        // Already-signed PDF: treat like Signer 2 — use incremental update only.
        // Do NOT re-serialize via pdf-lib save() — would destroy existing sigs.
        // Skip visual field rendering (would require Page /Contents modification).
        pdfBuffer = rawPdfBuffer;

        // Use addSignatureRevisionInline for the signature (creates new Widget + Sig dict)
        const { addSignatureRevisionInline } =
          await import('@documenso/signing/helpers/add-signature-revision-inline');

        const tempDoc = await PDFDocument.load(rawPdfBuffer);
        const sigFields = recipient.fields.filter((f) => f.type === FieldType.SIGNATURE);
        const fieldPositions: Array<{
          page: number;
          x: number;
          y: number;
          width: number;
          height: number;
        }> = [];
        for (const f of sigFields) {
          const pg = tempDoc.getPage(f.page - 1);
          const { width: pw, height: ph } = pg.getSize();
          const fw = Number(f.width);
          const fh = Number(f.height);
          if (fw <= 0 || fh <= 0) continue;
          fieldPositions.push({
            page: f.page,
            x: (Number(f.positionX) / 100) * pw,
            y: ph - (Number(f.positionY) / 100) * ph - (fh / 100) * ph,
            width: (fw / 100) * pw,
            height: (fh / 100) * ph,
          });
        }

        // Render signature images for ALL widget /AP appearances
        const widgetAppearanceImgs: Array<{
          imageRgba: Buffer;
          imageWidth: number;
          imageHeight: number;
        }> = [];

        if (fieldsToRender.length > 0 && fieldPositions.length > 0) {
          const { renderFieldsToImage } =
            await import('@documenso/lib/server-only/pdf/render-fields-to-image');
          for (const fp of fieldPositions) {
            const fieldW = Math.round(fp.width);
            const fieldH = Math.round(fp.height);
            if (fieldW > 0 && fieldH > 0) {
              const widgetFields = fieldsToRender.map((f) => ({
                ...f,
                positionX: 0 as never,
                positionY: 0 as never,
                width: 100 as never,
                height: 100 as never,
              }));
              const imgData = await renderFieldsToImage({
                pageWidth: fieldW,
                pageHeight: fieldH,
                fields: widgetFields,
                scale: 4,
              });
              if (imgData && imgData.width > 0) {
                widgetAppearanceImgs.push({
                  imageRgba: imgData.rgba,
                  imageWidth: imgData.width,
                  imageHeight: imgData.height,
                });
              }
            }
          }
        }

        const pdfWithPlaceholderEarly = await addSignatureRevisionInline({
          pdf: rawPdfBuffer,
          recipientId: recipient.id,
          signatureFields: fieldPositions,
          useCadesSubFilter: true,
          widgetAppearanceImage: widgetAppearanceImgs[0],
          additionalSignerWidgets: (recipient.envelope?.recipients ?? [])
            .filter((r) => r.id !== recipient.id && r.fields.length > 0 && r.role !== 'CC')
            .map((r) => ({
              recipientId: r.id,
              fields: r.fields
                .map((f) => {
                  try {
                    const pg = tempDoc.getPage(f.page - 1);
                    const { width: pw, height: ph } = pg.getSize();
                    const fw = Number(f.width);
                    const fh = Number(f.height);
                    if (fw <= 0 || fh <= 0) return null;
                    return {
                      page: f.page,
                      x: (Number(f.positionX) / 100) * pw,
                      y: ph - (Number(f.positionY) / 100) * ph - (fh / 100) * ph,
                      width: (fw / 100) * pw,
                      height: (fh / 100) * ph,
                    } as const;
                  } catch {
                    return null;
                  }
                })
                .filter(Boolean) as typeof fieldPositions,
            })),
        });

        // Skip the rest of the first-signer flow — go directly to ByteRange
        const { pdf: preparedPdf, byteRange } = updateSigningPlaceholder({
          pdf: pdfWithPlaceholderEarly,
        });
        const contentToSign = Buffer.concat([
          preparedPdf.subarray(0, byteRange[1]),
          preparedPdf.subarray(byteRange[2]),
        ]);
        const documentHash = crypto.createHash('sha256').update(contentToSign).digest('base64');

        await prisma.sign8QESPendingSignature.deleteMany({ where: { recipientId: recipient.id } });
        const pendingSignature = await prisma.sign8QESPendingSignature.create({
          data: {
            recipientId: recipient.id,
            preparedPdfData: preparedPdf.toString('base64'),
            documentHash,
            byteRange: JSON.stringify(byteRange),
            expiresAt: new Date(Date.now() + 10 * 60 * 1000),
          },
        });

        // Organisation ID required to fetch the client credentials from the sipo-connector
        const organisationId = recipient.envelope?.team?.organisationId;

        const authorizationUrl = await getSign8AuthorizationUrl({
          recipientToken: token,
          documentHash,
          returnUrl,
          pendingSignatureId: pendingSignature.id,
          signatureLevel: (recipient.signatureLevel as 'QES' | 'AES') || 'QES',
          organisationId,
        });

        return redirect(authorizationUrl);
      } else {
        // Create a FRESH PDF structure by copying pages from the uploaded document.
        // This is critical for multi-sig: PDFs from Word/other tools have internal
        // structures (StructTreeRoot, Metadata, object graph) that cause Adobe's
        // modification analysis to flag subsequent signature fill-ins as "altered".
        // copyPages() produces a clean pdf-lib structure with the real content.
        {
          const sourceDoc = await PDFDocument.load(rawPdfBuffer);
          const freshDoc = await PDFDocument.create();
          const pageIndices = sourceDoc.getPageIndices();
          const copiedPages = await freshDoc.copyPages(sourceDoc, pageIndices);
          for (const page of copiedPages) {
            freshDoc.addPage(page);
          }
          pdfBuffer = Buffer.from(await freshDoc.save({ useObjectStreams: false }));
        }

        // Render visual fields via pdf-lib (safe, no signatures to preserve).
        // Include the current signer's own non-signature annotation fields (TEXT, DATE, NAME,
        // EMAIL, CHECKBOX) — they are excluded from `fieldsToRender` which only covers SIGNATURE.
        const allInsertedFields = await prisma.field.findMany({
          where: {
            envelopeId: recipient.envelope!.id,
            inserted: true,
            NOT: {
              AND: [{ recipientId: recipient.id }, { type: FieldType.SIGNATURE }],
            },
          },
          include: { signature: true },
        });

        if (allInsertedFields.length > 0) {
          pdfBuffer = await insertFieldsIntoPdf({ pdf: pdfBuffer, fields: allInsertedFields });
        }

        // Render current signer's signature fields into page content (large, high quality)
        if (fieldsToRender.length > 0) {
          pdfBuffer = await insertFieldsIntoPdf({ pdf: pdfBuffer, fields: fieldsToRender });
        }

        // Normalize: remove empty /Annots added by pdf-lib's save()
        {
          const normalizedDoc = await PDFDocument.load(pdfBuffer);
          for (const page of normalizedDoc.getPages()) {
            const annotsRaw = page.node.get(PDFName.of('Annots'));
            if (annotsRaw && annotsRaw.toString().replace(/\s/g, '') === '[]') {
              page.node.delete(PDFName.of('Annots'));
            }
          }
          pdfBuffer = Buffer.from(await normalizedDoc.save({ useObjectStreams: false }));
        }
      }
    }

    // Compute signature field positions for ALL QES/AES recipients
    const pdfDoc = await PDFDocument.load(pdfBuffer);

    const computeFieldPositions = (
      fields: Array<{
        page: number;
        positionX: unknown;
        positionY: unknown;
        width: unknown;
        height: unknown;
      }>,
    ) => {
      const positions: Array<{
        page: number;
        x: number;
        y: number;
        width: number;
        height: number;
      }> = [];
      for (const f of fields) {
        const page = pdfDoc.getPage(f.page - 1);
        const { width: pw, height: ph } = page.getSize();
        const fw = Number(f.width);
        const fh = Number(f.height);
        if (fw <= 0 || fh <= 0) continue;
        positions.push({
          page: f.page,
          x: (Number(f.positionX) / 100) * pw,
          y: ph - (Number(f.positionY) / 100) * ph - (fh / 100) * ph,
          width: (fw / 100) * pw,
          height: (fh / 100) * ph,
        });
      }
      return positions;
    };

    const mySignatureFields = recipient.fields.filter((f) => f.type === FieldType.SIGNATURE);
    const myFieldPositions = computeFieldPositions(mySignatureFields);

    let pdfWithPlaceholder: Buffer;

    if (chainBasePdf !== null) {
      // SUBSEQUENT SIGNER: Fill in ALL pre-allocated widgets (form fill-in, DocMDP P=2).
      // Render a signature image for EACH field into the widget's /AP /N appearance.
      const appearanceImages: Array<{
        imageRgba: Buffer;
        imageWidth: number;
        imageHeight: number;
      }> = [];

      if (fieldsToRender.length > 0) {
        const { renderFieldsToImage } =
          await import('@documenso/lib/server-only/pdf/render-fields-to-image');

        // Render one appearance image per signature field position
        for (const sigField of myFieldPositions) {
          const fieldW = Math.round(sigField.width);
          const fieldH = Math.round(sigField.height);
          if (fieldW <= 0 || fieldH <= 0) {
            appearanceImages.push({ imageRgba: Buffer.alloc(0), imageWidth: 0, imageHeight: 0 });
            continue;
          }

          // Render all fieldsToRender at (0,0) filling 100% of widget canvas
          const widgetFields = fieldsToRender.map((f) => ({
            ...f,
            positionX: 0 as never,
            positionY: 0 as never,
            width: 100 as never,
            height: 100 as never,
          }));

          const imgData = await renderFieldsToImage({
            pageWidth: fieldW,
            pageHeight: fieldH,
            fields: widgetFields,
            scale: 4,
          });

          if (imgData && imgData.width > 0) {
            appearanceImages.push({
              imageRgba: imgData.rgba,
              imageWidth: imgData.width,
              imageHeight: imgData.height,
            });
          } else {
            appearanceImages.push({ imageRgba: Buffer.alloc(0), imageWidth: 0, imageHeight: 0 });
          }
        }
      }

      pdfWithPlaceholder = await fillExistingSignatureWidget({
        pdf: pdfBuffer,
        recipientId: recipient.id,
        useCadesSubFilter: true,
        appearanceImages: appearanceImages.length > 0 ? appearanceImages : undefined,
      });
    } else {
      // FIRST SIGNER: Embed signature infrastructure + pre-allocate widgets for ALL other signers.
      // This includes QES, AES, AND SES recipients — all get pre-allocated widgets in Rev 1
      // so that future signers (and the seal-document handler for SES) can "fill in"
      // their existing widget via form fill-in (permitted under DocMDP P=2).
      const otherSigningRecipients = (recipient.envelope?.recipients ?? []).filter(
        (r) => r.id !== recipient.id && r.fields.length > 0 && r.role !== 'CC',
      );

      const additionalSignerWidgets = otherSigningRecipients.map((r) => ({
        recipientId: r.id,
        fields: computeFieldPositions(r.fields),
      }));

      pdfWithPlaceholder = await embedSigPlaceholderInPdf({
        pdf: pdfBuffer,
        recipientId: recipient.id,
        signatureFields: myFieldPositions,
        useCadesSubFilter: true,
        additionalSignerWidgets:
          additionalSignerWidgets.length > 0 ? additionalSignerWidgets : undefined,
      });
    }

    // Compute ByteRange
    const { pdf: preparedPdf, byteRange } = updateSigningPlaceholder({
      pdf: pdfWithPlaceholder,
    });

    // Hash the signed content
    const contentToSign = Buffer.concat([
      preparedPdf.subarray(0, byteRange[1]),
      preparedPdf.subarray(byteRange[2]),
    ]);

    const documentHash = crypto.createHash('sha256').update(contentToSign).digest('base64');

    // Delete any existing pending signature for this recipient
    await prisma.sign8QESPendingSignature.deleteMany({
      where: { recipientId: recipient.id },
    });

    // Store prepared PDF, hash, and ByteRange for callback
    const pendingSignature = await prisma.sign8QESPendingSignature.create({
      data: {
        recipientId: recipient.id,
        preparedPdfData: preparedPdf.toString('base64'),
        documentHash,
        byteRange: JSON.stringify(byteRange),
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      },
    });

    // Organisation ID required to fetch the client credentials from the sipo-connector
    const organisationId = recipient.envelope?.team?.organisationId;

    const authorizationUrl = await getSign8AuthorizationUrl({
      recipientToken: token,
      documentHash,
      returnUrl,
      pendingSignatureId: pendingSignature.id,
      signatureLevel: recipient.signatureLevel as 'QES' | 'AES',
      organisationId,
    });

    return redirect(authorizationUrl);
  } catch (error) {
    console.error('Sign8 authorization error:', error);
    console.error('Error stack:', error instanceof Error ? error.stack : 'No stack');
    return Response.json(
      {
        error: 'Failed to initiate Sign8 authentication',
      },
      { status: 500 },
    );
  }
};
