import forge from 'node-forge';
import crypto from 'node:crypto';
import * as fs from 'node:fs';

import { getCertificateStatus } from '@documenso/lib/server-only/cert/cert-status';
import { env } from '@documenso/lib/utils/env';

import type { DssData } from '../helpers/add-dss-incremental';
import type { SignatureFieldPosition } from '../helpers/add-signing-placeholder';
import { addSigningPlaceholder } from '../helpers/add-signing-placeholder';
import { addSigningPlaceholderIncremental } from '../helpers/add-signing-placeholder-incremental';
import type { SignatureAppearance } from '../helpers/add-signing-placeholder-incremental';
import { buildCadesFullCms, buildCadesSignedAttrs } from '../helpers/create-cms-signed-data';
import { updateSigningPlaceholder } from '../helpers/update-signing-placeholder';

export type SignWithLocalCertOptions = {
  pdf: Buffer;
  signatureFields?: SignatureFieldPosition[];
  useCadesSubFilter?: boolean;
  appearances?: SignatureAppearance[];
  dssData?: DssData;
};

/**
 * Load the local P12 certificate for signing.
 */
const loadLocalCert = (): Buffer => {
  const certStatus = getCertificateStatus();

  if (!certStatus.isAvailable) {
    console.error('Certificate error: Certificate not available for document signing');
    throw new Error('Document signing failed: Certificate not available');
  }

  const localFileContents = env('NEXT_PRIVATE_SIGNING_LOCAL_FILE_CONTENTS');

  if (localFileContents) {
    try {
      return Buffer.from(localFileContents, 'base64');
    } catch {
      throw new Error('Failed to decode certificate contents');
    }
  }

  let certPath = env('NEXT_PRIVATE_SIGNING_LOCAL_FILE_PATH') || '/opt/documenso/cert.p12';

  if (env('NODE_ENV') !== 'production') {
    certPath = env('NEXT_PRIVATE_SIGNING_LOCAL_FILE_PATH') || './example/cert.p12';
  }

  try {
    return Buffer.from(fs.readFileSync(certPath));
  } catch {
    console.error('Certificate error: Failed to read certificate file');
    throw new Error('Document signing failed: Certificate file not accessible');
  }
};

/**
 * Sign the prepared PDF (with placeholder and updated byte range) using the local cert.
 * Uses CAdES-compliant signing (no signingTime, includes essSigningCertificateV2).
 */
const signPdfWithCert = (pdfWithPlaceholder: Buffer, byteRange: number[]): Buffer => {
  const pdfWithoutSignature = Buffer.concat([
    new Uint8Array(pdfWithPlaceholder.subarray(0, byteRange[1])),
    new Uint8Array(pdfWithPlaceholder.subarray(byteRange[2])),
  ]);

  const signatureLength = byteRange[2] - byteRange[1];
  const certP12Buffer = loadLocalCert();
  const password = env('NEXT_PRIVATE_SIGNING_PASSPHRASE') || '';

  // Parse P12 — extract private key + certificate chain
  const p12Asn1 = forge.asn1.fromDer(certP12Buffer.toString('binary'));
  const p12 = forge.pkcs12.pkcs12FromAsn1(p12Asn1, password);

  // Extract private key from shrouded key bag
  const shroudedBags = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag });
  const keyBags = shroudedBags[forge.pki.oids.pkcs8ShroudedKeyBag] ?? [];
  if (keyBags.length === 0) throw new Error('No private key found in P12');
  const privateKey = keyBags[0].key!;

  // Extract certificates
  const certBagList = p12.getBags({ bagType: forge.pki.oids.certBag });
  const certs = (certBagList[forge.pki.oids.certBag] ?? []).map((b) => b.cert!).filter(Boolean);
  if (certs.length === 0) throw new Error('No certificates found in P12');

  // Build DER-encoded cert list (Base64) — signing cert first
  const certsDerBase64 = certs.map((c) =>
    Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(c)).getBytes(), 'binary').toString(
      'base64',
    ),
  );
  const signingCertBase64 = certsDerBase64[0];

  // Compute document hash (SHA-256 of ByteRange content)
  const documentHashBase64 = crypto
    .createHash('sha256')
    .update(pdfWithoutSignature)
    .digest('base64');

  // Build CAdES signed attributes (contentType + messageDigest + essSigningCertV2)
  const { signedAttrsAsn1 } = buildCadesSignedAttrs({ documentHashBase64, signingCertBase64 });

  // Re-encode as DER SET for signing
  const signedAttrsSet = forge.asn1.create(
    forge.asn1.Class.UNIVERSAL,
    forge.asn1.Type.SET,
    true,
    signedAttrsAsn1.value as forge.asn1.Asn1[],
  );
  const signedAttrsDer = Buffer.from(forge.asn1.toDer(signedAttrsSet).getBytes(), 'binary');

  // Sign with RSA private key (PKCS#1 v1.5, SHA-256)
  const privateKeyPem = forge.pki.privateKeyToPem(privateKey);
  const rawSignature = crypto.sign('sha256', signedAttrsDer, privateKeyPem);

  // Build full CAdES CMS (sha256WithRSAEncryption)
  const cmsDer = buildCadesFullCms({
    signedAttrsAsn1,
    rawSignature,
    certificates: certsDerBase64,
    signatureAlgorithmOID: '1.2.840.113549.1.1.11', // sha256WithRSAEncryption
  });

  const signatureAsHex = cmsDer.toString('hex');

  return Buffer.concat([
    new Uint8Array(pdfWithPlaceholder.subarray(0, byteRange[1])),
    new Uint8Array(Buffer.from(`<${signatureAsHex.padEnd(signatureLength - 2, '0')}>`)),
    new Uint8Array(pdfWithPlaceholder.subarray(byteRange[2])),
  ]);
};

/**
 * Standard signing: rewrites the entire PDF (destroys existing signatures).
 */
export const signWithLocalCert = async ({
  pdf,
  signatureFields,
  useCadesSubFilter,
}: SignWithLocalCertOptions) => {
  const pdfWithPlaceholder = await addSigningPlaceholder({
    pdf,
    signatureFields,
    useCadesSubFilter,
  });
  const { pdf: updatedPdf, byteRange } = updateSigningPlaceholder({ pdf: pdfWithPlaceholder });

  return signPdfWithCert(updatedPdf, byteRange);
};

/**
 * Incremental signing: appends signature without modifying existing PDF bytes.
 * Preserves any existing CMS/PKCS#7 signatures.
 */
export const signWithLocalCertIncremental = async ({
  pdf,
  signatureFields,
  useCadesSubFilter,
  appearances,
  dssData,
}: SignWithLocalCertOptions) => {
  const pdfWithPlaceholder = await addSigningPlaceholderIncremental({
    pdf,
    signatureFields,
    useCadesSubFilter,
    appearances,
    dssData,
  });
  const { pdf: updatedPdf, byteRange } = updateSigningPlaceholder({ pdf: pdfWithPlaceholder });

  return signPdfWithCert(updatedPdf, byteRange);
};

/**
 * Sign a PDF by filling in pre-allocated signature widgets with a local certificate.
 * Uses fillExistingSignatureWidget (form fill-in) instead of creating new widgets.
 * This is a "permitted change" that preserves existing QES/AES CMS signatures.
 */
export const signWithLocalCertFillIn = async ({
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
  const { fillExistingSignatureWidget } = await import('../helpers/fill-existing-signature-widget');

  const pdfWithPlaceholder = await fillExistingSignatureWidget({
    pdf,
    recipientId,
    useCadesSubFilter,
    appearanceImages,
  });

  const { pdf: updatedPdf, byteRange } = updateSigningPlaceholder({ pdf: pdfWithPlaceholder });

  return signPdfWithCert(updatedPdf, byteRange);
};
