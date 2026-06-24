import forge from 'node-forge';
import crypto from 'node:crypto';

// sign8Logger is not available in the signing package (no @documenso/lib dependency)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sign8Logger = { warn: console.warn, debug: console.debug };

// OID for id-aa-signingCertificateV2 (RFC 5035 / ETSI EN 319 122)
const ESS_SIGNING_CERT_V2_OID = '1.2.840.113549.1.9.16.2.47';

// Common signature algorithm OIDs
const SIGNATURE_ALGORITHM_OIDS: Record<string, string> = {
  // RSA algorithms
  // Map raw RSA key OID (rsaEncryption) to the combined sha256WithRSAEncryption OID.
  // CAdES (ETSI EN 319 122-1) and Adobe PAdES validation require an explicit
  // combined signature+hash OID in SignerInfo.signatureAlgorithm, not the bare key OID.
  '1.2.840.113549.1.1.1': '1.2.840.113549.1.1.11', // rsaEncryption → sha256WithRSAEncryption
  '1.2.840.113549.1.1.11': '1.2.840.113549.1.1.11', // sha256WithRSAEncryption
  '1.2.840.113549.1.1.12': '1.2.840.113549.1.1.12', // sha384WithRSAEncryption
  '1.2.840.113549.1.1.13': '1.2.840.113549.1.1.13', // sha512WithRSAEncryption
  // ECDSA algorithms
  '1.2.840.10045.2.1': '1.2.840.10045.4.3.2', // ecPublicKey -> map to ecdsa-with-SHA256
  '1.2.840.10045.4.3.2': '1.2.840.10045.4.3.2', // ecdsa-with-SHA256
  '1.2.840.10045.4.3.3': '1.2.840.10045.4.3.3', // ecdsa-with-SHA384
  '1.2.840.10045.4.3.4': '1.2.840.10045.4.3.4', // ecdsa-with-SHA512
};

// Check if an OID represents an ECDSA algorithm
const isECDSA = (oid: string): boolean => {
  return oid.startsWith('1.2.840.10045');
};

/**
 * Create a CMS/PKCS#7 SignedData structure for PDF signing
 * This creates a detached signature compatible with PDF digital signatures
 *
 * @param content - The ByteRange content that was signed (PDF minus signature placeholder)
 * @param signature - The raw RSA/ECDSA signature value
 * @param certificates - Certificate chain (Base64 encoded DER)
 * @param signingTime - When the signature was created
 * @param signatureAlgorithmOID - Optional signature algorithm OID (defaults to RSA)
 * @param precomputedDigest - Optional pre-computed message digest (Base64). Use when rebuilding CMS
 *                            with an already-signed signature to avoid hash mismatch.
 */
export const createCMSSignedData = (options: {
  content: Buffer;
  signature: Buffer;
  certificates: string[];
  signingTime: Date;
  signatureAlgorithmOID?: string;
  precomputedDigest?: string;
}): Buffer => {
  const {
    content,
    signature,
    certificates,
    signingTime,
    signatureAlgorithmOID,
    precomputedDigest,
  } = options;

  // Parse all certificates
  const parsedCerts: forge.pki.Certificate[] = [];
  for (const certBase64 of certificates) {
    try {
      const certDer = forge.util.decode64(certBase64);
      const certAsn1 = forge.asn1.fromDer(certDer);
      parsedCerts.push(forge.pki.certificateFromAsn1(certAsn1));
    } catch (e) {
      sign8Logger.warn('Failed to parse certificate:', e);
    }
  }

  if (parsedCerts.length === 0) {
    throw new Error('No valid certificates provided for CMS signature');
  }

  const signingCert = parsedCerts[0];

  // Get or compute message digest
  // When rebuilding CMS with pre-signed signature, use the pre-computed digest
  // to avoid hash mismatch (the signature was computed over this exact digest)
  let messageDigest: string;
  if (precomputedDigest) {
    // Decode Base64 digest to binary string
    messageDigest = forge.util.decode64(precomputedDigest);
    sign8Logger.debug('Using pre-computed message digest for CMS rebuild');
  } else {
    // Compute fresh digest from content
    const md = forge.md.sha256.create();
    md.update(content.toString('binary'));
    messageDigest = md.digest().bytes();
  }

  // Determine signature algorithm OID
  const sigAlgoOID = signatureAlgorithmOID
    ? SIGNATURE_ALGORITHM_OIDS[signatureAlgorithmOID] || signatureAlgorithmOID
    : forge.pki.oids.rsaEncryption;

  const isECDSASignature = isECDSA(sigAlgoOID);
  sign8Logger.debug('CMS signature algorithm:', sigAlgoOID, isECDSASignature ? '(ECDSA)' : '(RSA)');

  // Build signed attributes.
  // NOTE: signingTime (1.2.840.113549.1.9.5) is PROHIBITED in CAdES signed attributes
  // per ETSI EN 319 122-1 §5.2.1. It must not appear here regardless of SubFilter.
  const signedAttrsAsn1 = forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, true, [
    // Content Type attribute
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
      forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.OID,
        false,
        forge.asn1.oidToDer(forge.pki.oids.contentType).getBytes(),
      ),
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, [
        forge.asn1.create(
          forge.asn1.Class.UNIVERSAL,
          forge.asn1.Type.OID,
          false,
          forge.asn1.oidToDer(forge.pki.oids.data).getBytes(),
        ),
      ]),
    ]),
    // Message Digest attribute
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
      forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.OID,
        false,
        forge.asn1.oidToDer(forge.pki.oids.messageDigest).getBytes(),
      ),
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, [
        forge.asn1.create(
          forge.asn1.Class.UNIVERSAL,
          forge.asn1.Type.OCTETSTRING,
          false,
          messageDigest,
        ),
      ]),
    ]),
  ]);

  // Build certificate sequence
  const certSequence: forge.asn1.Asn1[] = parsedCerts.map((cert) =>
    forge.pki.certificateToAsn1(cert),
  );

  // Get issuer and serial number from signing certificate
  const issuerAsn1 = forge.pki.distinguishedNameToAsn1(signingCert.issuer);
  const serialNumber = signingCert.serialNumber;

  // Build SignerInfo
  const signerInfo = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
    // Version
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.INTEGER, false, '\x01'),
    // IssuerAndSerialNumber
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
      issuerAsn1,
      forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.INTEGER,
        false,
        forge.util.hexToBytes(serialNumber),
      ),
    ]),
    // DigestAlgorithm (SHA-256)
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
      forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.OID,
        false,
        forge.asn1.oidToDer(forge.pki.oids.sha256).getBytes(),
      ),
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.NULL, false, ''),
    ]),
    // Signed Attributes
    signedAttrsAsn1,
    // Signature Algorithm (RSA or ECDSA based on key type)
    forge.asn1.create(
      forge.asn1.Class.UNIVERSAL,
      forge.asn1.Type.SEQUENCE,
      true,
      isECDSASignature
        ? [
            // ECDSA algorithms don't include NULL parameter
            forge.asn1.create(
              forge.asn1.Class.UNIVERSAL,
              forge.asn1.Type.OID,
              false,
              forge.asn1.oidToDer(sigAlgoOID).getBytes(),
            ),
          ]
        : [
            // RSA algorithms include NULL parameter
            forge.asn1.create(
              forge.asn1.Class.UNIVERSAL,
              forge.asn1.Type.OID,
              false,
              forge.asn1.oidToDer(sigAlgoOID).getBytes(),
            ),
            forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.NULL, false, ''),
          ],
    ),
    // Signature Value
    forge.asn1.create(
      forge.asn1.Class.UNIVERSAL,
      forge.asn1.Type.OCTETSTRING,
      false,
      signature.toString('binary'),
    ),
  ]);

  // Build SignedData
  const signedData = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
    // Version
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.INTEGER, false, '\x01'),
    // DigestAlgorithms
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, [
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        forge.asn1.create(
          forge.asn1.Class.UNIVERSAL,
          forge.asn1.Type.OID,
          false,
          forge.asn1.oidToDer(forge.pki.oids.sha256).getBytes(),
        ),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.NULL, false, ''),
      ]),
    ]),
    // ContentInfo (encapContentInfo - empty for detached signature)
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
      forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.OID,
        false,
        forge.asn1.oidToDer(forge.pki.oids.data).getBytes(),
      ),
    ]),
    // Certificates [0] IMPLICIT
    forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, true, certSequence),
    // SignerInfos
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, [signerInfo]),
  ]);

  // Wrap in ContentInfo
  const contentInfo = forge.asn1.create(
    forge.asn1.Class.UNIVERSAL,
    forge.asn1.Type.SEQUENCE,
    true,
    [
      // ContentType (signedData)
      forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.OID,
        false,
        forge.asn1.oidToDer(forge.pki.oids.signedData).getBytes(),
      ),
      // Content [0] EXPLICIT
      forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, true, [signedData]),
    ],
  );

  const der = forge.asn1.toDer(contentInfo);
  return Buffer.from(der.getBytes(), 'binary');
};

/**
 * Check if a CMS/PKCS#7 signature contains certificates
 */
export const cmsContainsCertificates = (cmsData: Buffer): boolean => {
  try {
    const asn1 = forge.asn1.fromDer(cmsData.toString('binary'));

    // Navigate to SignedData content
    if (asn1.value && Array.isArray(asn1.value) && asn1.value.length >= 2) {
      const signedDataWrapper = asn1.value[1];
      if (signedDataWrapper.value && Array.isArray(signedDataWrapper.value)) {
        const signedData = signedDataWrapper.value[0];
        if (signedData && signedData.value && Array.isArray(signedData.value)) {
          // Look for certificates [0] IMPLICIT (context-specific tag 0)
          for (const element of signedData.value) {
            if (element.tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && element.type === 0) {
              // Found certificates section
              return Array.isArray(element.value) && element.value.length > 0;
            }
          }
        }
      }
    }
    return false;
  } catch {
    return false;
  }
};

/**
 * Extract the raw signature value from a CMS/PKCS#7 structure
 */
export const extractSignatureFromCMS = (cmsData: Buffer): Buffer | null => {
  try {
    const asn1 = forge.asn1.fromDer(cmsData.toString('binary'));

    // Navigate: ContentInfo -> SignedData -> SignerInfos -> SignerInfo -> signature
    if (asn1.value && Array.isArray(asn1.value) && asn1.value.length >= 2) {
      const signedDataWrapper = asn1.value[1];
      if (signedDataWrapper.value && Array.isArray(signedDataWrapper.value)) {
        const signedData = signedDataWrapper.value[0];
        if (signedData && signedData.value && Array.isArray(signedData.value)) {
          // Find SignerInfos (last element, SET)
          const signerInfos = signedData.value[signedData.value.length - 1];
          if (signerInfos && signerInfos.value && Array.isArray(signerInfos.value)) {
            const signerInfo = signerInfos.value[0];
            if (signerInfo && signerInfo.value && Array.isArray(signerInfo.value)) {
              // Signature is the last element in SignerInfo (OCTET STRING)
              const signatureElement = signerInfo.value[signerInfo.value.length - 1];
              if (
                signatureElement &&
                signatureElement.value &&
                typeof signatureElement.value === 'string'
              ) {
                return Buffer.from(signatureElement.value, 'binary');
              }
            }
          }
        }
      }
    }
    return null;
  } catch {
    return null;
  }
};

/**
 * Build CAdES-compliant signed attributes for use with signHash.
 *
 * Per ETSI EN 319 122-1 §5.2.1, signed attrs MUST contain:
 *   - contentType
 *   - messageDigest  (SHA-256 of the ByteRange content)
 *   - essSigningCertificateV2  (SHA-256 hash of the DER-encoded signing cert)
 * and MUST NOT contain signingTime.
 *
 * The returned `signedAttrsHashBase64` is the SHA-256 of the DER-SET encoding
 * of the signed attributes — this is what must be passed to Sign8's signHash.
 */
export const buildCadesSignedAttrs = (options: {
  documentHashBase64: string; // SHA-256 of ByteRange content, Base64
  signingCertBase64: string; // DER-encoded signing cert, Base64
}): { signedAttrsAsn1: forge.asn1.Asn1; signedAttrsHashBase64: string } => {
  const { documentHashBase64, signingCertBase64 } = options;

  // Decode document hash (messageDigest value)
  const messageDigest = forge.util.decode64(documentHashBase64);

  // Compute SHA-256 of the signing certificate (for ESSSigningCertificateV2)
  const certDer = Buffer.from(signingCertBase64, 'base64');
  const certHash = crypto.createHash('sha256').update(certDer).digest();
  const certHashBinary = certHash.toString('binary');

  // ESSSigningCertificateV2 ::= SEQUENCE {
  //   certs  SEQUENCE OF ESSCertIDv2
  // }
  // ESSCertIDv2 ::= SEQUENCE {
  //   hashAlgorithm AlgorithmIdentifier DEFAULT { algorithm id-sha256 },
  //   certHash      OCTET STRING
  // }
  // When using SHA-256 (default), hashAlgorithm may be omitted per RFC 5035.
  // But for clarity we include it explicitly.
  const essCertIDv2 = forge.asn1.create(
    forge.asn1.Class.UNIVERSAL,
    forge.asn1.Type.SEQUENCE,
    true,
    [
      // hashAlgorithm (SHA-256) — explicit because non-default algorithms must be present
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        forge.asn1.create(
          forge.asn1.Class.UNIVERSAL,
          forge.asn1.Type.OID,
          false,
          forge.asn1.oidToDer(forge.pki.oids.sha256).getBytes(),
        ),
      ]),
      // certHash OCTET STRING
      forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.OCTETSTRING,
        false,
        certHashBinary,
      ),
    ],
  );

  const essSigningCertV2Value = forge.asn1.create(
    forge.asn1.Class.UNIVERSAL,
    forge.asn1.Type.SEQUENCE,
    true,
    [forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [essCertIDv2])],
  );

  // Build signed attributes SET (CONTEXT_SPECIFIC [0] IMPLICIT)
  const signedAttrsAsn1 = forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, true, [
    // 1. contentType
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
      forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.OID,
        false,
        forge.asn1.oidToDer(forge.pki.oids.contentType).getBytes(),
      ),
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, [
        forge.asn1.create(
          forge.asn1.Class.UNIVERSAL,
          forge.asn1.Type.OID,
          false,
          forge.asn1.oidToDer(forge.pki.oids.data).getBytes(),
        ),
      ]),
    ]),
    // 2. messageDigest
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
      forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.OID,
        false,
        forge.asn1.oidToDer(forge.pki.oids.messageDigest).getBytes(),
      ),
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, [
        forge.asn1.create(
          forge.asn1.Class.UNIVERSAL,
          forge.asn1.Type.OCTETSTRING,
          false,
          messageDigest,
        ),
      ]),
    ]),
    // 3. id-aa-signingCertificateV2
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
      forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.OID,
        false,
        forge.asn1.oidToDer(ESS_SIGNING_CERT_V2_OID).getBytes(),
      ),
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, [
        essSigningCertV2Value,
      ]),
    ]),
  ]);

  // Compute SHA-256 of the DER-SET encoding of signed attrs.
  // Per CMS/CAdES, the signature is computed over a SET OF (not CONTEXT_SPECIFIC [0]).
  // We re-tag to UNIVERSAL SET for the hash computation.
  const signedAttrsSet = forge.asn1.create(
    forge.asn1.Class.UNIVERSAL,
    forge.asn1.Type.SET,
    true,
    signedAttrsAsn1.value as forge.asn1.Asn1[],
  );
  const signedAttrsDer = Buffer.from(forge.asn1.toDer(signedAttrsSet).getBytes(), 'binary');
  const signedAttrsHashBase64 = crypto.createHash('sha256').update(signedAttrsDer).digest('base64');

  sign8Logger.debug('buildCadesSignedAttrs: signedAttrs hash (Base64):', signedAttrsHashBase64);

  return { signedAttrsAsn1, signedAttrsHashBase64 };
};

/**
 * Build a full CAdES CMS/PKCS#7 SignedData structure from pre-built signed attrs
 * and a raw signature returned by Sign8's signHash endpoint.
 *
 * The signedAttrsAsn1 must be the one produced by buildCadesSignedAttrs —
 * the exact same structure whose hash was passed to signHash.
 */
export const buildCadesFullCms = (options: {
  signedAttrsAsn1: forge.asn1.Asn1;
  rawSignature: Buffer;
  certificates: string[]; // DER-encoded certs, Base64
  signatureAlgorithmOID?: string;
}): Buffer => {
  const { signedAttrsAsn1, rawSignature, certificates, signatureAlgorithmOID } = options;

  // Parse certificates — keep raw ASN1 nodes to preserve original DER bytes.
  // Re-encoding via certificateToAsn1(certificateFromAsn1(...)) alters complex
  // extensions (QC Statements, AIA, ECDSA params), which would break the
  // essSigningCertificateV2 hash that was computed over the original DER.
  const certAsn1Nodes: forge.asn1.Asn1[] = [];
  let signingCert: forge.pki.Certificate | null = null;
  for (const certBase64 of certificates) {
    try {
      const certDer = forge.util.decode64(certBase64);
      const certAsn1 = forge.asn1.fromDer(certDer);
      certAsn1Nodes.push(certAsn1);
      if (!signingCert) {
        signingCert = forge.pki.certificateFromAsn1(certAsn1); // only for issuer/serial
      }
    } catch (e) {
      sign8Logger.warn('buildCadesFullCms: Failed to parse certificate:', e);
    }
  }

  if (certAsn1Nodes.length === 0 || !signingCert) {
    throw new Error('buildCadesFullCms: No valid certificates provided');
  }

  // Determine signature algorithm OID
  const sigAlgoOID = signatureAlgorithmOID
    ? SIGNATURE_ALGORITHM_OIDS[signatureAlgorithmOID] || signatureAlgorithmOID
    : forge.pki.oids.rsaEncryption;
  const isECDSASignature = isECDSA(sigAlgoOID);

  // Embed raw ASN1 nodes — no re-encoding, DER bytes stay identical to what
  // Sign8 returned, so essSigningCertificateV2 hash matches.
  const certSequence: forge.asn1.Asn1[] = certAsn1Nodes;

  const issuerAsn1 = forge.pki.distinguishedNameToAsn1(signingCert.issuer);
  const serialNumber = signingCert.serialNumber;

  // Build SignerInfo
  const signerInfo = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.INTEGER, false, '\x01'),
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
      issuerAsn1,
      forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.INTEGER,
        false,
        forge.util.hexToBytes(serialNumber),
      ),
    ]),
    // DigestAlgorithm SHA-256
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
      forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.OID,
        false,
        forge.asn1.oidToDer(forge.pki.oids.sha256).getBytes(),
      ),
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.NULL, false, ''),
    ]),
    // Signed Attributes (CONTEXT_SPECIFIC [0] IMPLICIT as stored)
    signedAttrsAsn1,
    // Signature Algorithm
    forge.asn1.create(
      forge.asn1.Class.UNIVERSAL,
      forge.asn1.Type.SEQUENCE,
      true,
      isECDSASignature
        ? [
            forge.asn1.create(
              forge.asn1.Class.UNIVERSAL,
              forge.asn1.Type.OID,
              false,
              forge.asn1.oidToDer(sigAlgoOID).getBytes(),
            ),
          ]
        : [
            forge.asn1.create(
              forge.asn1.Class.UNIVERSAL,
              forge.asn1.Type.OID,
              false,
              forge.asn1.oidToDer(sigAlgoOID).getBytes(),
            ),
            forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.NULL, false, ''),
          ],
    ),
    // Signature Value
    forge.asn1.create(
      forge.asn1.Class.UNIVERSAL,
      forge.asn1.Type.OCTETSTRING,
      false,
      rawSignature.toString('binary'),
    ),
  ]);

  // Build SignedData
  const signedData = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.INTEGER, false, '\x01'),
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, [
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        forge.asn1.create(
          forge.asn1.Class.UNIVERSAL,
          forge.asn1.Type.OID,
          false,
          forge.asn1.oidToDer(forge.pki.oids.sha256).getBytes(),
        ),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.NULL, false, ''),
      ]),
    ]),
    // encapContentInfo (detached — no content)
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
      forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.OID,
        false,
        forge.asn1.oidToDer(forge.pki.oids.data).getBytes(),
      ),
    ]),
    // Certificates [0] IMPLICIT
    forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, true, certSequence),
    // SignerInfos
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, [signerInfo]),
  ]);

  // Wrap in ContentInfo
  const contentInfo = forge.asn1.create(
    forge.asn1.Class.UNIVERSAL,
    forge.asn1.Type.SEQUENCE,
    true,
    [
      forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.OID,
        false,
        forge.asn1.oidToDer(forge.pki.oids.signedData).getBytes(),
      ),
      forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, true, [signedData]),
    ],
  );

  const der = forge.asn1.toDer(contentInfo);
  return Buffer.from(der.getBytes(), 'binary');
};
