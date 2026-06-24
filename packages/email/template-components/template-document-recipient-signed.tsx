import { Trans } from '@lingui/react/macro';
import { RecipientRole } from '@prisma/client';
import { match } from 'ts-pattern';

import { Column, Img, Section, Text } from '../components';
import { TemplateDocumentImage } from './template-document-image';

export interface TemplateDocumentRecipientSignedProps {
  documentName: string;
  recipientName: string;
  recipientEmail: string;
  assetBaseUrl: string;
  role: RecipientRole;
}

export const TemplateDocumentRecipientSigned = ({
  documentName,
  recipientName,
  recipientEmail,
  assetBaseUrl,
  role,
}: TemplateDocumentRecipientSignedProps) => {
  const getAssetUrl = (path: string) => {
    return new URL(path, assetBaseUrl).toString();
  };

  const recipientReference = recipientName || recipientEmail;

  return (
    <>
      <TemplateDocumentImage className="mt-6" assetBaseUrl={assetBaseUrl} />

      <Section>
        <Section className="mb-4">
          <Column align="center">
            <Text className="text-base font-semibold text-[#1e6568]">
              <Img
                src={getAssetUrl('/static/completed.png')}
                className="-mt-0.5 mr-2 inline h-7 w-7 align-middle"
              />
              <Trans>Completed</Trans>
            </Text>
          </Column>
        </Section>

        <Text className="mb-0 text-center text-lg font-semibold text-primary">
          {match(role)
            .with(RecipientRole.SIGNER, () => (
              <Trans>
                {recipientReference} has signed &quot;{documentName}&quot;
              </Trans>
            ))
            .with(RecipientRole.VIEWER, () => (
              <Trans>
                {recipientReference} has viewed &quot;{documentName}&quot;
              </Trans>
            ))
            .with(RecipientRole.APPROVER, () => (
              <Trans>
                {recipientReference} has approved &quot;{documentName}&quot;
              </Trans>
            ))
            .with(RecipientRole.ASSISTANT, () => (
              <Trans>
                {recipientReference} has assisted with &quot;{documentName}&quot;
              </Trans>
            ))
            .with(RecipientRole.CC, () => (
              <Trans>
                {recipientReference} has signed &quot;{documentName}&quot;
              </Trans>
            ))
            .exhaustive()}
        </Text>

        <Text className="mx-auto mb-6 mt-1 max-w-[80%] text-center text-base text-slate-400">
          {match(role)
            .with(RecipientRole.SIGNER, () => (
              <Trans>{recipientReference} has completed signing the document.</Trans>
            ))
            .with(RecipientRole.VIEWER, () => (
              <Trans>{recipientReference} has completed viewing the document.</Trans>
            ))
            .with(RecipientRole.APPROVER, () => (
              <Trans>{recipientReference} has completed approving the document.</Trans>
            ))
            .with(RecipientRole.ASSISTANT, () => (
              <Trans>{recipientReference} has completed assisting with the document.</Trans>
            ))
            .with(RecipientRole.CC, () => (
              <Trans>{recipientReference} has completed signing the document.</Trans>
            ))
            .exhaustive()}
        </Text>
      </Section>
    </>
  );
};

export default TemplateDocumentRecipientSigned;
