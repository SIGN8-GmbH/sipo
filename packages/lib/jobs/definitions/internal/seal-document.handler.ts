import {
  PDFDocument,
  RotationTypes,
  popGraphicsState,
  pushGraphicsState,
  radiansToDegrees,
  rotateDegrees,
  translate,
} from '@cantoo/pdf-lib';
import { PDF } from '@libpdf/core';
import type { DocumentData, Envelope, EnvelopeItem, Field, Recipient } from '@prisma/client';
import {
  DocumentStatus,
  EnvelopeType,
  FieldType,
  Prisma,
  RecipientRole,
  SignatureLevel,
  SigningStatus,
  WebhookTriggerEvents,
} from '@prisma/client';
import { nanoid } from 'nanoid';
import path from 'node:path';
import { groupBy } from 'remeda';
import { match } from 'ts-pattern';

import { generateCertificatePdf } from '@documenso/lib/server-only/pdf/generate-certificate-pdf';
import { prisma } from '@documenso/prisma';
import { collectDssData, signPdfFillIn, signPdfIncremental } from '@documenso/signing';
import { addDssCatalogUpdate } from '@documenso/signing/helpers/add-dss-catalog-update';
import { buildDssDataFromCerts } from '@documenso/signing/helpers/add-dss-incremental';
import { extractQESSignatures } from '@documenso/signing/helpers/embed-external-signature';

import { NEXT_PRIVATE_USE_PLAYWRIGHT_PDF } from '../../../constants/app';
import { PDF_SIZE_A4_72PPI } from '../../../constants/pdf';
import { AppError, AppErrorCode } from '../../../errors/app-error';
import { sendCompletedEmail } from '../../../server-only/document/send-completed-email';
import { getCertificatePdf } from '../../../server-only/htmltopdf/get-certificate-pdf';
import { addRejectionStampToPdf } from '../../../server-only/pdf/add-rejection-stamp-to-pdf';
import { flattenAnnotations } from '../../../server-only/pdf/flatten-annotations';
import { flattenForm } from '../../../server-only/pdf/flatten-form';
import { getPageSize } from '../../../server-only/pdf/get-page-size';
import { insertFieldInPDFV1 } from '../../../server-only/pdf/insert-field-in-pdf-v1';
import { insertFieldInPDFV2 } from '../../../server-only/pdf/insert-field-in-pdf-v2';
import { legacy_insertFieldInPDF } from '../../../server-only/pdf/legacy-insert-field-in-pdf';
import { normalizeSignatureAppearances } from '../../../server-only/pdf/normalize-signature-appearances';
import { getTeamSettings } from '../../../server-only/team/get-team-settings';
import { triggerWebhook } from '../../../server-only/webhooks/trigger/trigger-webhook';
import { DOCUMENT_AUDIT_LOG_TYPE } from '../../../types/document-audit-logs';
import {
  ZWebhookDocumentSchema,
  mapEnvelopeToWebhookDocumentPayload,
} from '../../../types/webhook-payload';
import { prefixedId } from '../../../universal/id';
import { getFileServerSide } from '../../../universal/upload/get-file.server';
import { putPdfFileServerSide } from '../../../universal/upload/put-file.server';
import { fieldsContainUnsignedRequiredField } from '../../../utils/advanced-fields-helpers';
import { isDocumentCompleted } from '../../../utils/document';
import { createDocumentAuditLogData } from '../../../utils/document-audit-logs';
import { mapDocumentIdToSecondaryId } from '../../../utils/envelope';
import type { JobRunIO } from '../../client/_internal/job';
import type { TSealDocumentJobDefinition } from './seal-document';

export const run = async ({
  payload,
  io,
}: {
  payload: TSealDocumentJobDefinition;
  io: JobRunIO;
}) => {
  const { documentId, sendEmail = true, isResealing = false, requestMetadata } = payload;

  const { envelopeId, envelopeStatus, isRejected } = await io.runTask('seal-document', async () => {
    const envelope = await prisma.envelope.findFirstOrThrow({
      where: {
        type: EnvelopeType.DOCUMENT,
        secondaryId: mapDocumentIdToSecondaryId(documentId),
      },
      include: {
        user: {
          select: {
            name: true,
            email: true,
          },
        },
        documentMeta: true,
        recipients: true,
        fields: {
          include: {
            signature: true,
          },
        },
        envelopeItems: {
          include: {
            documentData: true,
            field: {
              include: {
                signature: true,
              },
            },
          },
        },
      },
    });

    if (envelope.envelopeItems.length === 0) {
      throw new Error('At least one envelope item required');
    }

    const settings = await getTeamSettings({
      userId: envelope.userId,
      teamId: envelope.teamId,
    });

    // Ensure all CC recipients are marked as signed
    await prisma.recipient.updateMany({
      where: {
        envelopeId: envelope.id,
        role: RecipientRole.CC,
      },
      data: {
        signingStatus: SigningStatus.SIGNED,
      },
    });

    const isComplete =
      envelope.recipients.some((recipient) => recipient.signingStatus === SigningStatus.REJECTED) ||
      envelope.recipients.every(
        (recipient) =>
          recipient.signingStatus === SigningStatus.SIGNED || recipient.role === RecipientRole.CC,
      );

    if (!isComplete) {
      throw new AppError(AppErrorCode.UNKNOWN_ERROR, {
        message: 'Document is not complete',
      });
    }

    let { envelopeItems } = envelope;

    const fields = envelope.fields;

    if (envelopeItems.length < 1) {
      throw new Error(`Document ${envelope.id} has no envelope items`);
    }

    const recipientsWithoutCCers = envelope.recipients.filter(
      (recipient) => recipient.role !== RecipientRole.CC,
    );

    // Determine if the document has been rejected by checking if any recipient has rejected it
    const rejectedRecipient = recipientsWithoutCCers.find(
      (recipient) => recipient.signingStatus === SigningStatus.REJECTED,
    );

    const isRejected = Boolean(rejectedRecipient);

    // Get the rejection reason from the rejected recipient
    const rejectionReason = rejectedRecipient?.rejectionReason ?? '';

    // Skip the field check if the document is rejected
    if (!isRejected && fieldsContainUnsignedRequiredField(fields)) {
      throw new Error(`Document ${envelope.id} has unsigned required fields`);
    }

    if (isResealing) {
      // If we're resealing we want to use the initial data for the document
      // so we aren't placing fields on top of eachother.
      envelopeItems = envelopeItems.map((envelopeItem) => ({
        ...envelopeItem,
        documentData: {
          ...envelopeItem.documentData,
          data: envelopeItem.documentData.initialData,
        },
      }));
    }

    if (!envelope.qrToken) {
      await prisma.envelope.update({
        where: {
          id: envelope.id,
        },
        data: {
          qrToken: prefixedId('qr'),
        },
      });
    }

    let certificateDoc: PDFDocument | null = null;

    if (settings.includeSigningCertificate) {
      const certificatePayload = {
        envelope,
        recipients: envelope.recipients, // Need to use the recipients from envelope which contains ALL recipients.
        fields,
        language: envelope.documentMeta.language,
        envelopeOwner: {
          email: envelope.user.email,
          name: envelope.user.name || '',
        },
        envelopeItems: envelopeItems.map((item) => item.title),
        pageWidth: PDF_SIZE_A4_72PPI.width,
        pageHeight: PDF_SIZE_A4_72PPI.height,
      };

      // Use Playwright-based PDF generation if enabled, otherwise use Konva-based generation.
      // This is a temporary toggle while we validate the Konva-based approach.
      const usePlaywrightPdf = NEXT_PRIVATE_USE_PLAYWRIGHT_PDF();

      certificateDoc = usePlaywrightPdf
        ? await getCertificatePdf({
            documentId,
            language: envelope.documentMeta.language,
          }).then(async (buffer) => PDFDocument.load(buffer))
        : await generateCertificatePdf(certificatePayload).then(async (pdf) =>
            PDFDocument.load(await pdf.save()),
          );
    }

    const newDocumentData: Array<{ oldDocumentDataId: string; newDocumentDataId: string }> = [];

    // Query for Sign8 pending signatures that contain signed PDFs (QES or AES)
    const sign8RecipientIds = envelope.recipients
      .filter(
        (r) => r.signatureLevel === SignatureLevel.QES || r.signatureLevel === SignatureLevel.AES,
      )
      .map((r) => r.id);

    const sign8PendingSignatures = await prisma.sign8QESPendingSignature.findMany({
      where: {
        recipientId: {
          in: sign8RecipientIds,
        },
      },
      select: {
        id: true,
        recipientId: true,
        preparedPdfData: true,
        certChainJson: true,
        validationInfoJson: true,
        createdAt: true,
      },
      orderBy: {
        createdAt: 'desc',
      },
    });

    // Warn if any Sign8 recipient is missing their pending signature
    const missingPending = sign8RecipientIds.filter(
      (id) => !sign8PendingSignatures.some((sig) => sig.recipientId === id),
    );

    if (missingPending.length > 0) {
      console.error(
        `Sign8 pending signatures missing for recipient IDs: ${missingPending.join(', ')}. ` +
          'CMS signatures for these recipients will be lost.',
      );
    }

    // Get the first Sign8-signed PDF if available (there should only be one per document)
    // Note: this may be updated below if fields need to be rendered incrementally
    const qesSignedPdfData =
      sign8PendingSignatures.length > 0 ? sign8PendingSignatures[0].preparedPdfData : null;

    // Determine if all non-QES/AES recipients signed BEFORE the QES PDF was prepared.
    // sign8.authorize renders only fields that were inserted at that time.
    // If any non-QES recipient signed AFTER QES preparation, their visual fields
    // are NOT in the QES PDF and must be rendered incrementally.
    const qesPreparedAt =
      sign8PendingSignatures.length > 0 ? sign8PendingSignatures[0].createdAt : null;

    let hasUnrenderedFieldsInQesPdf =
      qesPreparedAt !== null &&
      envelope.recipients.some(
        (r) =>
          r.role !== RecipientRole.CC &&
          !sign8RecipientIds.includes(r.id) &&
          r.signingStatus === SigningStatus.SIGNED &&
          r.signedAt !== null &&
          r.signedAt > qesPreparedAt,
      );

    // SES visual fields are rendered via Widget /AP appearance streams in signPdfFillIn
    // below (form fill-in, DocMDP P=2 permitted). Page /Contents is never modified after
    // signing, which preserves existing QES/AES CMS signatures.
    if (hasUnrenderedFieldsInQesPdf) {
      // SES fields will be rendered via signPdfFillIn below
      hasUnrenderedFieldsInQesPdf = false;
    }

    // Skip org SES when ALL non-CC recipients are Sign8 (AES/QES) — their CMS signatures
    // are already legally binding, and an additional org SES would be redundant.
    const allRecipientsAreSign8 = recipientsWithoutCCers.every(
      (r) => r.signatureLevel === SignatureLevel.QES || r.signatureLevel === SignatureLevel.AES,
    );

    for (const envelopeItem of envelopeItems) {
      const envelopeItemFields = envelope.envelopeItems.find(
        (item) => item.id === envelopeItem.id,
      )?.field;

      if (!envelopeItemFields) {
        throw new Error(`Envelope item fields not found for envelope item ${envelopeItem.id}`);
      }

      const qesCertChainDers = sign8PendingSignatures
        .filter((s) => s.certChainJson && s.certChainJson !== 'PROCESSING')
        .flatMap<Buffer>((s) => {
          try {
            const parsed = JSON.parse(s.certChainJson!);
            if (!Array.isArray(parsed) || parsed.length > 100) return [];
            const certs: string[] = parsed.filter(
              (b64: unknown): b64 is string => typeof b64 === 'string' && b64.length < 100_000,
            );
            return certs.map((b64) => Buffer.from(b64, 'base64'));
          } catch (e) {
            console.error(`Failed to parse certChainJson for recipient ${s.recipientId}:`, e);
            return [];
          }
        });

      // Collect OCSP responses from Sign8 validationInfo (for PAdES-B-LT / DSS)
      const sign8OcspResponses = sign8PendingSignatures
        .filter((s) => s.validationInfoJson)
        .flatMap<Buffer>((s) => {
          try {
            const parsed = JSON.parse(s.validationInfoJson!);
            if (typeof parsed !== 'object' || parsed === null) return [];
            const ocspList: string[] = Array.isArray(parsed.ocsp)
              ? parsed.ocsp.filter(
                  (b64: unknown): b64 is string => typeof b64 === 'string' && b64.length < 100_000,
                )
              : [];
            return ocspList.map((b64) => Buffer.from(b64, 'base64'));
          } catch (e) {
            console.error(`Failed to parse validationInfoJson for recipient ${s.recipientId}:`, e);
            return [];
          }
        });

      const result = await decorateAndSignPdf({
        envelope,
        envelopeItem,
        envelopeItemFields,
        isRejected,
        rejectionReason,
        certificateDoc,
        qesSignedPdfData: hasUnrenderedFieldsInQesPdf ? null : qesSignedPdfData,
        qesRecipientIds: sign8RecipientIds,
        skipOrgSes: allRecipientsAreSign8,
        qesCertChainDers,
        sign8OcspResponses,
      });

      newDocumentData.push(result);
    }

    await prisma.$transaction(async (tx) => {
      for (const { oldDocumentDataId, newDocumentDataId } of newDocumentData) {
        const newData = await tx.documentData.findFirstOrThrow({
          where: {
            id: newDocumentDataId,
          },
        });

        await tx.documentData.update({
          where: {
            id: oldDocumentDataId,
          },
          data: {
            data: newData.data,
          },
        });
      }

      await tx.envelope.update({
        where: {
          id: envelope.id,
        },
        data: {
          status: isRejected ? DocumentStatus.REJECTED : DocumentStatus.COMPLETED,
          completedAt: new Date(),
        },
      });

      // Extract Sign8 signatures (QES, AES) for audit logging
      const recipientsWithFields = await tx.recipient.findMany({
        where: {
          envelopeId: envelope.id,
          signatureLevel: {
            in: [SignatureLevel.QES, SignatureLevel.AES],
          },
        },
        include: {
          fields: {
            include: {
              signature: true,
            },
          },
        },
      });

      const qesSignatures = extractQESSignatures(recipientsWithFields);

      await tx.documentAuditLog.create({
        data: createDocumentAuditLogData({
          type: DOCUMENT_AUDIT_LOG_TYPE.DOCUMENT_COMPLETED,
          envelopeId: envelope.id,
          requestMetadata,
          user: null,
          data: {
            transactionId: nanoid(),
            ...(isRejected ? { isRejected: true, rejectionReason: rejectionReason } : {}),
            ...(qesSignatures.length > 0
              ? {
                  qesSignatures: qesSignatures.map((sig) => ({
                    recipientName: sig.recipientName,
                    recipientEmail: sig.recipientEmail,
                    signatureLevel: sig.signatureLevel,
                    signedAt: sig.signedAt.toISOString(),
                  })),
                }
              : {}),
          },
        }),
      });

      // Clean up Sign8 pending signatures after successful sealing
      if (sign8PendingSignatures.length > 0) {
        await tx.sign8QESPendingSignature.deleteMany({
          where: {
            id: {
              in: sign8PendingSignatures.map((sig) => sig.id),
            },
          },
        });
      }
    });

    return {
      envelopeId: envelope.id,
      envelopeStatus: envelope.status,
      isRejected,
    };
  });

  await io.runTask('send-completed-email', async () => {
    let shouldSendCompletedEmail = sendEmail && !isResealing && !isRejected;

    if (isResealing && !isDocumentCompleted(envelopeStatus)) {
      shouldSendCompletedEmail = sendEmail;
    }

    if (shouldSendCompletedEmail) {
      await sendCompletedEmail({
        id: { type: 'envelopeId', id: envelopeId },
        requestMetadata,
      });
    }
  });

  const updatedEnvelope = await prisma.envelope.findFirstOrThrow({
    where: {
      id: envelopeId,
    },
    include: {
      documentMeta: true,
      recipients: true,
    },
  });

  await triggerWebhook({
    event: isRejected
      ? WebhookTriggerEvents.DOCUMENT_REJECTED
      : WebhookTriggerEvents.DOCUMENT_COMPLETED,
    data: ZWebhookDocumentSchema.parse(mapEnvelopeToWebhookDocumentPayload(updatedEnvelope)),
    userId: updatedEnvelope.userId,
    teamId: updatedEnvelope.teamId ?? undefined,
  });
};

type DecorateAndSignPdfOptions = {
  envelope: Pick<Envelope, 'id' | 'title' | 'useLegacyFieldInsertion' | 'internalVersion'> & {
    recipients: Recipient[];
    fields: Field[];
  };
  envelopeItem: EnvelopeItem & { documentData: DocumentData };
  envelopeItemFields: Field[];
  isRejected: boolean;
  rejectionReason: string;
  certificateDoc: PDFDocument | null;
  qesSignedPdfData: string | null;
  qesRecipientIds: number[];
  skipOrgSes: boolean;
  /** DER-encoded cert buffers collected from all QES pending signature records */
  qesCertChainDers: Buffer[];
  /** DER-encoded OCSP responses from Sign8 validationInfo (for PAdES-B-LT DSS) */
  sign8OcspResponses: Buffer[];
};

/**
 * Fetch, normalize, flatten and insert fields into a PDF document.
 */
const decorateAndSignPdf = async ({
  envelope,
  envelopeItem,
  envelopeItemFields,
  isRejected,
  rejectionReason,
  certificateDoc,
  qesSignedPdfData,
  qesRecipientIds,
  skipOrgSes,
  qesCertChainDers,
  sign8OcspResponses,
}: DecorateAndSignPdfOptions) => {
  // When a QES/AES-signed PDF exists, use it directly (optionally adding org SES).
  if (qesSignedPdfData !== null && qesRecipientIds.length > 0) {
    const qesPdfBuffer = Buffer.from(qesSignedPdfData, 'base64');

    let finalPdf: Buffer;

    if (skipOrgSes) {
      // All signers used Sign8 (AES/QES) — no org SES needed.
      // Add final DSS revision with the last signer's cert chain + OCSP responses.
      // DSS updates are explicitly allowed modifications (ISO 32000-2 §12.8.3.3).

      let qesFinal = qesPdfBuffer;

      if (qesCertChainDers.length > 0) {
        try {
          const dssData = await buildDssDataFromCerts(qesCertChainDers);
          // Merge Sign8 OCSP responses (from validationInfo) into DSS for B-LT
          if (sign8OcspResponses.length > 0) {
            dssData.ocspResponses.push(...sign8OcspResponses);
          }
          qesFinal = await addDssCatalogUpdate(qesFinal, dssData);
        } catch (dssErr) {
          console.warn('[seal-document] Final DSS update failed (non-fatal):', dssErr);
        }
      }
      finalPdf = qesFinal;
    } else {
      // Mixed signers — sign SES fields by filling in pre-allocated widgets.
      // Widgets were pre-allocated in Rev 1 by embedSigPlaceholderInPdf.
      // This is a "form fill-in" (DocMDP P=2 permitted) that preserves QES/AES signatures.
      console.log('QES-signed PDF found - signing SES fields via form fill-in');

      // Find SES recipients who need their widgets filled in
      // DSS is added AFTER all fill-ins (as the very last revision) to avoid
      // Catalog rewrites between signatures which would cause "altered".
      const sesRecipients = envelope.recipients.filter(
        (r) =>
          !qesRecipientIds.includes(r.id) &&
          r.role !== RecipientRole.CC &&
          r.signingStatus === SigningStatus.SIGNED,
      );

      // Sign each SES recipient's pre-allocated widgets with org certificate + appearance images
      let currentPdf = qesPdfBuffer;
      for (const sesRecipient of sesRecipients) {
        const sesFields = envelopeItemFields.filter(
          (f) =>
            (f.type === FieldType.SIGNATURE || f.type === FieldType.FREE_SIGNATURE) &&
            f.inserted &&
            f.recipientId === sesRecipient.id,
        );

        // Fill in pre-allocated signature widgets (only when the recipient has signature fields)
        if (sesFields.length > 0) {
          // Render appearance images for each SES signature field
          const appearanceImages: Array<{
            imageRgba: Buffer;
            imageWidth: number;
            imageHeight: number;
          }> = [];

          try {
            const { renderFieldsToImage } =
              await import('../../../server-only/pdf/render-fields-to-image');

            // Get signature fields for this recipient
            const allRecipientFields = envelope.fields.filter(
              (f) => f.inserted && f.recipientId === sesRecipient.id,
            );

            const tempDoc = await PDFDocument.load(currentPdf);
            for (const field of sesFields) {
              const pageIdx = field.page - 1;
              if (pageIdx < 0 || pageIdx >= tempDoc.getPageCount()) continue;
              const page = tempDoc.getPage(pageIdx);
              const { width: pw, height: ph } = getPageSize(page);
              const fw = (Number(field.width) / 100) * pw;
              const fh = (Number(field.height) / 100) * ph;
              const fieldW = Math.round(fw);
              const fieldH = Math.round(fh);

              if (fieldW > 0 && fieldH > 0) {
                const widgetFields = allRecipientFields
                  .filter(
                    (f) => f.type === FieldType.SIGNATURE || f.type === FieldType.FREE_SIGNATURE,
                  )
                  .map((f) => ({
                    ...f,
                    positionX: new Prisma.Decimal(0),
                    positionY: new Prisma.Decimal(0),
                    width: new Prisma.Decimal(100),
                    height: new Prisma.Decimal(100),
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
                }
              }
            }
          } catch (renderErr) {
            console.warn('SES appearance rendering failed (non-fatal):', renderErr);
          }

          try {
            currentPdf = await signPdfFillIn({
              pdf: currentPdf,
              recipientId: sesRecipient.id,
              useCadesSubFilter: true,
              appearanceImages: appearanceImages.length > 0 ? appearanceImages : undefined,
            });
          } catch (signErr) {
            console.error(`Failed to sign SES for recipient ${sesRecipient.id}:`, signErr);
            // Fall back to signPdfIncremental (creates new widgets — may cause "altered")
            currentPdf = await signPdfIncremental({
              pdf: currentPdf,
              signatureFields: [],
              useCadesSubFilter: true,
            });
          }
        }

        // Render non-signature annotation fields (text, date, name, email, checkbox, etc.) as
        // Button Widget annotations via incremental update. These fields have no pre-allocated
        // signature widget slots, so they must be added as new form field annotations —
        // a permitted change under DocMDP P=2 (form field additions).
        const nonSigFields = envelopeItemFields.filter(
          (f) =>
            f.type !== FieldType.SIGNATURE &&
            f.type !== FieldType.FREE_SIGNATURE &&
            f.inserted &&
            f.recipientId === sesRecipient.id,
        );

        if (nonSigFields.length > 0) {
          try {
            const { addFieldAppearancesIncremental } =
              await import('@documenso/signing/helpers/add-field-appearances-incremental');
            const { renderFieldsToImage } =
              await import('../../../server-only/pdf/render-fields-to-image');

            const tempDoc = await PDFDocument.load(currentPdf);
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

            for (const field of nonSigFields) {
              const pageIdx = field.page - 1;
              if (pageIdx < 0 || pageIdx >= tempDoc.getPageCount()) continue;
              const page = tempDoc.getPage(pageIdx);
              const { width: pw, height: ph } = getPageSize(page);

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
              currentPdf = await addFieldAppearancesIncremental({
                pdf: currentPdf,
                appearances,
              });
            }
          } catch (renderErr) {
            console.warn('SES non-signature field rendering failed (non-fatal):', renderErr);
          }
        }
      }

      // Add DSS as the FINAL revision (after all signatures) — includes Sign8 OCSP for B-LT
      if (qesCertChainDers.length > 0) {
        try {
          const dssData = await buildDssDataFromCerts(qesCertChainDers);
          if (sign8OcspResponses.length > 0) {
            dssData.ocspResponses.push(...sign8OcspResponses);
          }
          currentPdf = await addDssCatalogUpdate(currentPdf, dssData);
        } catch (e) {
          console.warn('[seal-document] addDssCatalogUpdate failed (non-fatal):', e);
        }
      }

      finalPdf = currentPdf;
    }

    const { name } = path.parse(envelopeItem.title);
    const suffix = isRejected ? '_rejected.pdf' : '_signed.pdf';

    const newDocumentData = await putPdfFileServerSide({
      name: `${name}${suffix}`,
      type: 'application/pdf',
      arrayBuffer: async () => Promise.resolve(finalPdf),
    });

    return {
      oldDocumentDataId: envelopeItem.documentData.id,
      newDocumentDataId: newDocumentData.id,
    };
  }

  const fieldsToInsert = envelopeItemFields;

  const pdfDoc = await (async () => {
    const pdfData = await getFileServerSide(envelopeItem.documentData);
    const doc = await PDFDocument.load(pdfData);

    normalizeSignatureAppearances(doc);
    await flattenForm(doc);
    flattenAnnotations(doc);

    if (isRejected && rejectionReason) {
      const stampedPdf = await addRejectionStampToPdf(
        await PDF.load(new Uint8Array(await doc.save())),
        rejectionReason,
      );
      return PDFDocument.load(await stampedPdf.save());
    }

    return doc;
  })();

  if (certificateDoc) {
    const certificatePages = await pdfDoc.copyPages(
      certificateDoc,
      certificateDoc.getPageIndices(),
    );

    certificatePages.forEach((page) => {
      pdfDoc.addPage(page);
    });
  }

  // Handle V1 and legacy insertions.
  if (envelope.internalVersion === 1) {
    for (const field of fieldsToInsert) {
      if (field.inserted) {
        if (envelope.useLegacyFieldInsertion) {
          await legacy_insertFieldInPDF(pdfDoc, field);
        } else {
          await insertFieldInPDFV1(pdfDoc, field);
        }
      }
    }
  }

  // Handle V2 envelope insertions.
  if (envelope.internalVersion === 2) {
    const fieldsGroupedByPage = groupBy(fieldsToInsert, (field) => field.page);

    for (const [pageNumber, fields] of Object.entries(fieldsGroupedByPage)) {
      const page = pdfDoc.getPage(Number(pageNumber) - 1);
      const pageRotation = page.getRotation();

      let { width: pageWidth, height: pageHeight } = getPageSize(page);

      let pageRotationInDegrees = match(pageRotation.type)
        .with(RotationTypes.Degrees, () => pageRotation.angle)
        .with(RotationTypes.Radians, () => radiansToDegrees(pageRotation.angle))
        .exhaustive();

      // Round to the closest multiple of 90 degrees.
      pageRotationInDegrees = Math.round(pageRotationInDegrees / 90) * 90;

      // PDFs can have pages that are rotated, which are correctly rendered in the frontend.
      // However when we load the PDF in the backend, the rotation is applied.
      // To account for this, we swap the width and height for pages that are rotated by 90/270
      // degrees. This is so we can calculate the virtual position the field was placed if it
      // was correctly oriented in the frontend.
      if (pageRotationInDegrees === 90 || pageRotationInDegrees === 270) {
        [pageWidth, pageHeight] = [pageHeight, pageWidth];
      }

      // Rotate the page to the orientation that the react-pdf renders on the frontend.
      // Note: These transformations are undone at the end of the function.
      // If you change this if statement, update the if statement at the end as well
      if (pageRotationInDegrees !== 0) {
        let translateX = 0;
        let translateY = 0;

        switch (pageRotationInDegrees) {
          case 90:
            translateX = pageHeight;
            translateY = 0;
            break;
          case 180:
            translateX = pageWidth;
            translateY = pageHeight;
            break;
          case 270:
            translateX = 0;
            translateY = pageWidth;
            break;
          case 0:
          default:
            translateX = 0;
            translateY = 0;
        }

        page.pushOperators(pushGraphicsState());
        page.pushOperators(translate(translateX, translateY), rotateDegrees(pageRotationInDegrees));
      }

      const renderedPdfOverlay = await insertFieldInPDFV2({
        pageWidth,
        pageHeight,
        fields,
      });

      const [embeddedPage] = await pdfDoc.embedPdf(renderedPdfOverlay);

      // Draw the SVG on the page
      page.drawPage(embeddedPage, {
        x: 0,
        y: 0,
        width: pageWidth,
        height: pageHeight,
      });

      // Remove the transformations applied to the page if any were applied.
      if (pageRotationInDegrees !== 0) {
        page.pushOperators(popGraphicsState());
      }
    }
  }

  // Re-flatten the form to handle our checkbox and radio fields that
  // create native arcoFields
  await flattenForm(pdfDoc);

  const pdfBytes = await pdfDoc.save({ useObjectStreams: false });

  // Collect all inserted signature field positions for clickable widgets
  const signatureFields: Array<{
    page: number;
    x: number;
    y: number;
    width: number;
    height: number;
  }> = [];

  try {
    const sigFields = envelopeItemFields.filter(
      (field) =>
        (field.type === FieldType.SIGNATURE || field.type === FieldType.FREE_SIGNATURE) &&
        field.inserted,
    );

    for (const field of sigFields) {
      const widthPercent = Number(field.width);
      const heightPercent = Number(field.height);

      // Skip fields with invalid dimensions (default is -1)
      if (widthPercent <= 0 || heightPercent <= 0) {
        continue;
      }

      const pageIndex = field.page - 1;
      if (pageIndex < 0 || pageIndex >= pdfDoc.getPageCount()) {
        continue;
      }

      const page = pdfDoc.getPage(pageIndex);
      const { width: pageWidth, height: pageHeight } = getPageSize(page);

      // Field dimensions are stored as percentages (0-100)
      const fieldWidth = (widthPercent / 100) * pageWidth;
      const fieldHeight = (heightPercent / 100) * pageHeight;

      // Convert from frontend coordinates (origin top-left) to PDF coordinates (origin bottom-left)
      const fieldX = (Number(field.positionX) / 100) * pageWidth;
      const fieldY = pageHeight - (Number(field.positionY) / 100) * pageHeight - fieldHeight;

      signatureFields.push({
        page: field.page,
        x: fieldX,
        y: fieldY,
        width: fieldWidth,
        height: fieldHeight,
      });
    }
  } catch (error) {
    console.error('Error collecting signature field positions:', error);
    // Continue with empty signatureFields - will use fallback invisible widget
  }

  // Sign with organization certificate.
  // Use incremental signing so the DSS can be embedded in the same revision,
  // preventing Adobe from seeing unsigned trailing bytes after the last signature.
  const sesPdfInput = Buffer.from(pdfBytes);
  let sesDssData = null;
  try {
    sesDssData = await collectDssData(sesPdfInput);
  } catch (e) {
    console.warn('[seal-document] collectDssData failed (non-fatal):', e);
  }

  const pdfBuffer = await signPdfIncremental({
    pdf: sesPdfInput,
    signatureFields,
    useCadesSubFilter: true,
    dssData: sesDssData ?? undefined,
  });

  const { name } = path.parse(envelopeItem.title);

  // Add suffix based on document status
  const suffix = isRejected ? '_rejected.pdf' : '_signed.pdf';

  const newDocumentData = await putPdfFileServerSide({
    name: `${name}${suffix}`,
    type: 'application/pdf',
    arrayBuffer: async () => Promise.resolve(pdfBuffer),
  });

  return {
    oldDocumentDataId: envelopeItem.documentData.id,
    newDocumentDataId: newDocumentData.id,
  };
};
