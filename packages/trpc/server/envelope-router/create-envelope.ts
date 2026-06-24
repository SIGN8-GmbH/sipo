import { EnvelopeType } from '@prisma/client';

import { getServerLimits } from '@documenso/ee/server-only/limits/server';
import { AppError, AppErrorCode } from '@documenso/lib/errors/app-error';
import { createEnvelope } from '@documenso/lib/server-only/envelope/create-envelope';
import { extractPdfPlaceholders } from '@documenso/lib/server-only/pdf/auto-place-fields';
import {
  isOfficeFile,
  maybeConvertOfficeToPdf,
} from '@documenso/lib/server-only/pdf/convert-to-pdf';
import { normalizePdf } from '@documenso/lib/server-only/pdf/normalize-pdf';
import { putPdfFileServerSide } from '@documenso/lib/universal/upload/put-file.server';

import { insertFormValuesInPdf } from '../../../lib/server-only/pdf/insert-form-values-in-pdf';
import { authenticatedProcedure } from '../trpc';
import {
  ZCreateEnvelopeRequestSchema,
  ZCreateEnvelopeResponseSchema,
  createEnvelopeMeta,
} from './create-envelope.types';

export const createEnvelopeRoute = authenticatedProcedure
  .meta(createEnvelopeMeta)
  .input(ZCreateEnvelopeRequestSchema)
  .output(ZCreateEnvelopeResponseSchema)
  .mutation(async ({ input, ctx }) => {
    const { user, teamId } = ctx;

    const { payload, files } = input;

    const {
      title,
      type,
      externalId,
      visibility,
      globalAccessAuth,
      globalActionAuth,
      formValues,
      recipients,
      folderId,
      meta,
      attachments,
      delegatedDocumentOwner,
    } = payload;

    ctx.logger.info({
      input: {
        folderId,
      },
    });

    const { remaining, maximumEnvelopeItemCount } = await getServerLimits({
      userId: user.id,
      teamId,
    });

    if (remaining.documents <= 0) {
      throw new AppError(AppErrorCode.LIMIT_EXCEEDED, {
        message: 'You have reached your document limit for this month. Please upgrade your plan.',
        statusCode: 400,
      });
    }

    if (files.length > maximumEnvelopeItemCount) {
      throw new AppError('ENVELOPE_ITEM_LIMIT_EXCEEDED', {
        message: `You cannot upload more than ${maximumEnvelopeItemCount} envelope items per envelope`,
        statusCode: 400,
      });
    }

    if (files.some((file) => !file.type.startsWith('application/pdf') && !isOfficeFile(file))) {
      throw new AppError('INVALID_DOCUMENT_FILE', {
        message: 'You cannot upload files other than PDF, DOC, or DOCX',
        statusCode: 400,
      });
    }

    // For each file: optionally convert Office → PDF, normalize, extract & clean
    // placeholders, then upload.
    const envelopeItems = await Promise.all(
      files.map(async (originalFile) => {
        const file = await maybeConvertOfficeToPdf(originalFile);

        let pdf = Buffer.from(await file.arrayBuffer());

        if (formValues) {
          // eslint-disable-next-line require-atomic-updates
          pdf = await insertFormValuesInPdf({
            pdf,
            formValues,
          });
        }

        // Detect existing CMS signatures by scanning for signature filter types.
        // Skip normalization for signed PDFs — flattenAnnotations() + save() would
        // invalidate embedded CMS/PKCS#7 signatures by rewriting the PDF structure.
        const hasExistingSignatures =
          pdf.includes(Buffer.from('Adobe.PPKLite')) ||
          pdf.includes(Buffer.from('adbe.pkcs7')) ||
          pdf.includes(Buffer.from('ETSI.CAdES'));

        const normalized = hasExistingSignatures
          ? pdf
          : await normalizePdf(pdf, {
              flattenForm: type !== EnvelopeType.TEMPLATE,
            });

        const { cleanedPdf, placeholders } = await extractPdfPlaceholders(normalized);

        const { id: documentDataId } = await putPdfFileServerSide({
          name: file.name,
          type: 'application/pdf',
          arrayBuffer: async () => Promise.resolve(cleanedPdf),
        });

        return {
          title: file.name,
          documentDataId,
          placeholders,
        };
      }),
    );

    const recipientsToCreate = recipients?.map((recipient) => ({
      email: recipient.email,
      name: recipient.name,
      role: recipient.role,
      signingOrder: recipient.signingOrder,
      accessAuth: recipient.accessAuth,
      actionAuth: recipient.actionAuth,
      fields: recipient.fields?.map((field) => {
        let documentDataId: string | undefined = undefined;

        if (typeof field.identifier === 'string') {
          documentDataId = envelopeItems.find(
            (item) => item.title === field.identifier,
          )?.documentDataId;
        }

        if (typeof field.identifier === 'number') {
          documentDataId = envelopeItems.at(field.identifier)?.documentDataId;
        }

        if (field.identifier === undefined) {
          documentDataId = envelopeItems.at(0)?.documentDataId;
        }

        if (!documentDataId) {
          throw new AppError(AppErrorCode.NOT_FOUND, {
            message: 'Document data not found',
          });
        }

        return {
          ...field,
          documentDataId,
        };
      }),
    }));

    const envelope = await createEnvelope({
      userId: user.id,
      teamId,
      internalVersion: 2,
      data: {
        type,
        title,
        externalId,
        formValues,
        visibility,
        globalAccessAuth,
        globalActionAuth,
        recipients: recipientsToCreate,
        folderId,
        envelopeItems,
        delegatedDocumentOwner,
      },
      attachments,
      meta,
      requestMetadata: ctx.metadata,
    });

    return {
      id: envelope.id,
    };
  });
