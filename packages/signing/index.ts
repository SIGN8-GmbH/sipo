import { match } from 'ts-pattern';

import { env } from '@documenso/lib/utils/env';

import type { DssData } from './helpers/add-dss-incremental';
import { buildDssDataFromCerts, collectDssData } from './helpers/add-dss-incremental';
import { signWithGoogleCloudHSMIncremental } from './transports/google-cloud-hsm';
import { signWithLocalCertFillIn, signWithLocalCertIncremental } from './transports/local-cert';

export type { DssData };
export { buildDssDataFromCerts, collectDssData };

export type SignatureFieldPosition = {
  page: number; // 1-indexed page number
  x: number; // Position from left (in PDF points)
  y: number; // Position from bottom (in PDF points)
  width: number; // Width in PDF points
  height: number; // Height in PDF points
};

export type SignatureAppearance = {
  imageRgba: Buffer;
  imageWidth: number;
  imageHeight: number;
};

export type SignOptions = {
  pdf: Buffer;
  signatureFields?: SignatureFieldPosition[];
  useCadesSubFilter?: boolean;
  appearances?: SignatureAppearance[];
  dssData?: DssData;
};

/**
 * Sign a PDF by filling in pre-allocated signature widgets with org certificate.
 * Uses form fill-in to preserve existing QES/AES CMS signatures.
 */
export const signPdfFillIn = async ({
  pdf,
  recipientId,
  useCadesSubFilter,
  appearanceImages,
}: {
  pdf: Buffer;
  recipientId: number;
  useCadesSubFilter?: boolean;
  appearanceImages?: Array<{ imageRgba: Buffer; imageWidth: number; imageHeight: number }>;
}) => {
  const transport = env('NEXT_PRIVATE_SIGNING_TRANSPORT') || 'local';

  if (transport !== 'local') {
    throw new Error(`Fill-in signing not yet supported for transport: ${transport}`);
  }

  return await signWithLocalCertFillIn({
    pdf,
    recipientId,
    useCadesSubFilter,
    appearanceImages,
  });
};

/**
 * Sign a PDF incrementally - preserves existing signatures.
 * Supports 'local' and 'gcloud-hsm' transports.
 */
export const signPdfIncremental = async ({
  pdf,
  signatureFields,
  useCadesSubFilter,
  appearances,
  dssData,
}: SignOptions) => {
  const transport = env('NEXT_PRIVATE_SIGNING_TRANSPORT') || 'local';

  return await match(transport)
    .with('local', async () =>
      signWithLocalCertIncremental({
        pdf,
        signatureFields,
        useCadesSubFilter,
        appearances,
        dssData,
      }),
    )
    .with('gcloud-hsm', async () =>
      signWithGoogleCloudHSMIncremental({
        pdf,
        signatureFields,
        useCadesSubFilter,
        appearances,
        dssData,
      }),
    )
    .otherwise(() => {
      throw new Error(`Incremental signing not supported for transport: ${transport}`);
    });
};
