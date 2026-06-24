import forge from 'node-forge';
import crypto from 'node:crypto';
import { redirect } from 'react-router';

import { completeDocumentWithToken } from '@documenso/lib/server-only/document/complete-document-with-token';
import {
  exchangeSign8AuthorizationCode,
  getSign8CertificateInfo,
  parseSign8OAuthState,
  signDocWithDigests,
} from '@documenso/lib/server-only/sign8/sign8-oauth';
import { env } from '@documenso/lib/utils/env';
import { prisma } from '@documenso/prisma';
import { FieldType } from '@documenso/prisma/client';
import { embedSignatureInPdf } from '@documenso/signing/helpers/embed-signature-in-pdf';

import type { Route } from './+types/sign8.callback';

/**
 * Sort a base64-encoded certificate array so the end-entity cert is first.
 *
 * Sign8 CSC API may return certs in any order (CA cert first in some UAT
 * configurations). CAdES requires certificates[0] to be the signing (end-entity)
 * cert for correct issuer/serial and essSigningCertificateV2 hash.
 *
 * Algorithm:
 * 1. Find the cert that is NOT a CA (basicConstraints absent or cA !== true).
 * 2. Secondary check: an end-entity cert's subject is not the issuer of any other cert.
 * 3. Throw if no non-CA cert is found.
 * 4. Return [end-entity, ...rest in issuer→subject chain order].
 */
const sortCertChain = (certsBase64: string[]): string[] => {
  if (certsBase64.length <= 1) return certsBase64;

  const parsed = certsBase64.map((b64, idx) => {
    const cert = forge.pki.certificateFromAsn1(
      forge.asn1.fromDer(Buffer.from(b64, 'base64').toString('binary')),
    );
    const bcExt = cert.extensions?.find(
      (e: { name?: string; id?: string }) => e.name === 'basicConstraints' || e.id === '2.5.29.19',
    ) as { cA?: boolean } | undefined;
    const isCA = bcExt?.cA === true;
    const subjectDn = forge.asn1.toDer(forge.pki.distinguishedNameToAsn1(cert.subject)).getBytes();
    const issuerDn = forge.asn1.toDer(forge.pki.distinguishedNameToAsn1(cert.issuer)).getBytes();
    return { b64, idx, isCA, subjectDn, issuerDn };
  });

  // Build set of subject DNs that appear as issuers of other certs
  const issuerSubjects = new Set(parsed.map((c) => c.issuerDn));

  // End-entity: not a CA AND its subject is not an issuer of any other cert
  let endEntity = parsed.find((c) => !c.isCA && !issuerSubjects.has(c.subjectDn));

  // Fallback: first non-CA cert
  if (!endEntity) {
    endEntity = parsed.find((c) => !c.isCA);
  }

  if (!endEntity) {
    throw new Error(
      'Sign8 certificate chain contains no end-entity cert — all certs have CA:true. ' +
        'Cannot sign: using a CA cert as the signing cert produces an invalid CMS.',
    );
  }

  if (endEntity.idx !== 0) {
    console.warn(
      `Sign8 callback - CA cert detected at index 0 of Sign8 response. ` +
        `End-entity cert found at index ${endEntity.idx}. Reordering chain.`,
    );
  }

  const rest = parsed.filter((c) => c !== endEntity).map((c) => c.b64);
  return [endEntity.b64, ...rest];
};

/**
 * OAuth callback endpoint for Sign8 QES signing (CAdES detached approach)
 *
 * This is called by Sign8 after the user authenticates.
 * Flow (CAdES detached - signHash, per ETSI EN 319 122-1):
 * 1. Exchange authorization code for access token (includes credentialID)
 * 2. Get certificate info from Sign8 (for signAlgo + signing cert)
 * 3. Build CAdES signed attrs: contentType + messageDigest + essSigningCertificateV2 (NO signingTime)
 * 4. Compute SHA-256 of DER_SET(signedAttrs) and call Sign8 signHash with that hash
 * 5. Sign8 returns raw RSA/ECDSA signature value
 * 6. Build full CMS SignedData from our signed attrs + raw signature
 * 7. Embed CMS signature into prepared PDF at placeholder position
 * 8. Store signed PDF and redirect back
 */
export const loader = async ({ request }: Route.LoaderArgs) => {
  const url = new URL(request.url);

  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const error = url.searchParams.get('error');
  const errorDescription = url.searchParams.get('error_description');

  // Handle OAuth errors from Sign8
  if (error) {
    console.error('Sign8 OAuth error:', error, errorDescription);

    // Try to get returnUrl from state if available
    let returnUrl = url.origin;
    if (state) {
      try {
        const parsedState = parseSign8OAuthState(state);
        returnUrl = parsedState.returnUrl;
      } catch {
        // State parsing failed, use origin
      }
    }

    // Redirect back to the signing page with error
    const errorUrl = new URL(returnUrl);
    errorUrl.searchParams.set('sign8_error', 'true');
    errorUrl.searchParams.set('sign8_error_message', errorDescription || error);
    return redirect(errorUrl.toString());
  }

  if (!code || !state) {
    return Response.json({ error: 'Missing authorization code or state' }, { status: 400 });
  }

  let parsedState;
  try {
    parsedState = parseSign8OAuthState(state);
  } catch (e) {
    console.error('Invalid OAuth state:', e);
    return Response.json({ error: 'Invalid OAuth state' }, { status: 400 });
  }

  const { recipientToken, documentHash, returnUrl, codeVerifier, pendingSignatureId } = parsedState;

  // Validate returnUrl to prevent open redirect attacks
  try {
    const allowedOrigin = new URL(env('NEXT_PUBLIC_WEBAPP_URL') ?? '').origin;
    if (new URL(returnUrl).origin !== allowedOrigin) {
      return Response.json({ error: 'Invalid state' }, { status: 400 });
    }
  } catch {
    return Response.json({ error: 'Invalid state' }, { status: 400 });
  }

  // Verify the recipient exists and is pending
  const recipient = await prisma.recipient.findFirst({
    where: { token: recipientToken },
    select: {
      id: true,
      name: true,
      email: true,
      signatureLevel: true,
      signingStatus: true,
      envelopeId: true,
      envelope: {
        select: {
          teamId: true,
          team: {
            select: {
              organisationId: true,
            },
          },
          documentMeta: {
            select: {
              redirectUrl: true,
            },
          },
        },
      },
    },
  });

  if (!recipient) {
    return Response.json({ error: 'Recipient not found' }, { status: 404 });
  }

  // Build the complete-page URL, honouring any custom redirectUrl on the document.
  const completeUrl = recipient.envelope?.documentMeta?.redirectUrl ?? `${returnUrl}/complete`;

  // Helper: sign all unsigned SIGNATURE fields for this recipient server-side, then
  // call completeDocumentWithToken so the client never needs to do it.
  // Returns true on success, false when we should fall back to client-side completion.
  const completeSigningServerSide = async (credentialId: string): Promise<boolean> => {
    try {
      const unsignedSignatureFields = await prisma.field.findMany({
        where: {
          recipientId: recipient.id,
          type: FieldType.SIGNATURE,
          inserted: false,
        },
        select: { id: true },
      });

      if (unsignedSignatureFields.length > 0) {
        await prisma.$transaction(async (tx) => {
          for (const field of unsignedSignatureFields) {
            await tx.field.update({
              where: { id: field.id },
              data: { inserted: true, customText: '' },
            });

            await tx.signature.upsert({
              where: { fieldId: field.id },
              create: {
                fieldId: field.id,
                recipientId: recipient.id,
                typedSignature: recipient.name || 'Digital Signature',
                signatureLevel: recipient.signatureLevel,
                sign8PendingSignatureId: pendingSignatureId,
                sign8CredentialId: credentialId,
              },
              update: {
                typedSignature: recipient.name || 'Digital Signature',
                sign8PendingSignatureId: pendingSignatureId,
                sign8CredentialId: credentialId,
              },
            });
          }
        });
      }

      await completeDocumentWithToken({
        token: recipientToken,
        id: { type: 'envelopeId', id: recipient.envelopeId },
      });

      return true;
    } catch (completionError) {
      const message =
        completionError instanceof Error ? completionError.message : String(completionError);

      // Treat "already signed" as success — a concurrent request finished first.
      if (message.includes('already signed')) {
        return true;
      }

      console.error('Sign8 callback - server-side completion failed, falling back:', message);
      return false;
    }
  };

  if (recipient.signingStatus === 'SIGNED') {
    // Already signed — go straight to the success page.
    return redirect(completeUrl);
  }

  // Verify the pending signature exists and hasn't expired
  const pendingSignature = await prisma.sign8QESPendingSignature.findUnique({
    where: { id: pendingSignatureId },
  });

  if (!pendingSignature) {
    const errorUrl = new URL(returnUrl);
    errorUrl.searchParams.set('sign8_error', 'true');
    errorUrl.searchParams.set('sign8_error_message', 'Signing session not found');
    return redirect(errorUrl.toString());
  }

  if (new Date() > pendingSignature.expiresAt) {
    // Clean up expired pending signature
    await prisma.sign8QESPendingSignature.delete({
      where: { id: pendingSignatureId },
    });

    const errorUrl = new URL(returnUrl);
    errorUrl.searchParams.set('sign8_error', 'true');
    errorUrl.searchParams.set('sign8_error_message', 'Signing session expired. Please try again.');
    return redirect(errorUrl.toString());
  }

  const hashesMatch =
    pendingSignature.documentHash != null &&
    documentHash != null &&
    crypto.timingSafeEqual(Buffer.from(pendingSignature.documentHash), Buffer.from(documentHash));
  if (!hashesMatch) {
    const errorUrl = new URL(returnUrl);
    errorUrl.searchParams.set('sign8_error', 'true');
    errorUrl.searchParams.set('sign8_error_message', 'Document hash mismatch');
    return redirect(errorUrl.toString());
  }

  // If already signed (non-null, non-PROCESSING certChainJson), the PDF is ready.
  // Try to finalise DB state server-side and skip back to the signing page entirely.
  if (pendingSignature.certChainJson && pendingSignature.certChainJson !== 'PROCESSING') {
    // credentialId is not available here (we haven't exchanged the code yet), so pass
    // an empty string — the Signature record may already exist from the first callback.
    const ok = await completeSigningServerSide('');
    if (ok) {
      return redirect(completeUrl);
    }

    // Fallback: let the client handle it as before.
    const redirectUrl = new URL(returnUrl);
    redirectUrl.searchParams.set('sign8_signed_pdf', 'true');
    redirectUrl.searchParams.set('sign8_success', 'true');
    return redirect(redirectUrl.toString());
  }

  // Atomic claim: set certChainJson='PROCESSING' only if it's currently null.
  // This prevents two concurrent callback requests (e.g. browser double-submit or
  // React Router dev double-invoke) from both trying to exchange the single-use code.
  const claimed = await prisma.sign8QESPendingSignature.updateMany({
    where: { id: pendingSignatureId, certChainJson: null },
    data: { certChainJson: 'PROCESSING' },
  });

  if (claimed.count === 0) {
    // Another request already claimed this signing session.
    // Wait briefly for it to finish, then redirect straight to the success page.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 3000);
    });
    return redirect(completeUrl);
  }

  try {
    // Organisation ID required to fetch the client credentials from the sipo-connector
    const organisationId = recipient.envelope?.team?.organisationId;
    // Exchange authorization code for access token (with PKCE code_verifier)
    // According to Sign8 CSC API, the token response includes credentialID when scope=credential
    const tokenResponse = await exchangeSign8AuthorizationCode(code, codeVerifier, organisationId);

    // credentialID comes from the token response in the Optimized Flow
    const credentialId = tokenResponse.credentialID;

    if (!credentialId) {
      throw new Error('No credentialID returned from Sign8 token exchange');
    }

    // Get certificate info from Sign8 for signAlgo
    const certInfo = await getSign8CertificateInfo(tokenResponse.access_token, credentialId);

    // Use keyAlgo from credentials/info response directly as signAlgo
    // Sign8 expects the key algorithm OID (e.g., 1.2.840.113549.1.1.1 for RSA)
    // The hash algorithm is specified separately via hashAlgorithmOID
    const signAlgo = certInfo.keyAlgo || '1.2.840.113549.1.1.1'; // Default to RSA

    // Get the prepared PDF (with placeholder) and ByteRange from pending signature
    const preparedPdfBase64 = pendingSignature.preparedPdfData;
    const preparedPdf = Buffer.from(preparedPdfBase64, 'base64');

    // Parse ByteRange from stored JSON
    if (!pendingSignature.byteRange) {
      throw new Error(
        'ByteRange not found in pending signature - required for CAdES detached signing',
      );
    }
    const byteRange = JSON.parse(pendingSignature.byteRange) as number[];

    // Sort cert chain so end-entity cert is first (Sign8 UAT may return CA cert at [0])
    // const sortedCerts = sortCertChain(certInfo.certificates);
    // console.log(
    //   'Sign8 callback - End-entity cert is at index',
    //   certInfo.certificates.indexOf(sortedCerts[0]),
    //   'in original Sign8 response',
    // );

    // Sign via signDocWithDigests: Sign8 builds complete CMS with TSA timestamp (AdES-B-T)
    const { signatures, validationInfo } = await signDocWithDigests({
      accessToken: tokenResponse.access_token,
      credentialId,
      hashes: [pendingSignature.documentHash],
      hashAlgorithmOID: '2.16.840.1.101.3.4.2.1', // SHA-256
      signAlgo,
    });

    if (!signatures || signatures.length === 0) {
      throw new Error('No signature returned from Sign8 signDocWithDigests');
    }

    const cmsSignature = Buffer.from(signatures[0], 'base64');

    // Embed the CMS signature into the prepared PDF at the placeholder position
    const signedPdf = embedSignatureInPdf({
      pdf: preparedPdf,
      signature: cmsSignature,
      byteRange,
    });

    // Store the signed PDF, certificate chain, and OCSP validation info (for DSS/LTV).
    await prisma.sign8QESPendingSignature.update({
      where: { id: pendingSignatureId },
      data: {
        preparedPdfData: signedPdf.toString('base64'),
        certChainJson: JSON.stringify(certInfo.certificates),
        validationInfoJson: validationInfo ? JSON.stringify(validationInfo) : undefined,
      },
    });

    // Sign fields + complete the document server-side so the client never needs to.
    const completed = await completeSigningServerSide(credentialId);

    if (completed) {
      return redirect(completeUrl);
    }

    // Fallback: redirect to the signing page so the client can finish.
    const redirectUrl = new URL(returnUrl);
    redirectUrl.searchParams.set('sign8_signed_pdf', 'true');
    redirectUrl.searchParams.set('sign8_credential', credentialId);
    redirectUrl.searchParams.set('sign8_pending_id', pendingSignatureId);
    redirectUrl.searchParams.set('sign8_success', 'true');

    return redirect(redirectUrl.toString());
  } catch (error) {
    console.error('Sign8 signing error:', error);
    console.error('Sign8 signing error stack:', error instanceof Error ? error.stack : 'No stack');

    // Reset the claim so the user can retry (revert PROCESSING back to null)
    await prisma.sign8QESPendingSignature
      .updateMany({
        where: { id: pendingSignatureId, certChainJson: 'PROCESSING' },
        data: { certChainJson: null },
      })
      .catch(() => {
        /* ignore — record may already be gone */
      });

    // Redirect back with error
    const errorUrl = new URL(returnUrl);
    errorUrl.searchParams.set('sign8_error', 'true');
    errorUrl.searchParams.set('sign8_error_message', 'Signing failed. Please try again.');

    return redirect(errorUrl.toString());
  }
};
