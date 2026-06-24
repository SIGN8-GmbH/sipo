import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFRef } from '@cantoo/pdf-lib';
import forge from 'node-forge';
import crypto from 'node:crypto';

import {
  buildIncrementalUpdate,
  buildModifiedDict,
  findStartXref,
  getMaxObjectNumber,
  isSafeToSerialize,
  parsePdfStructure,
} from './incremental-pdf-utils';

/**
 * Trim a DER-encoded buffer to the exact byte length declared in its TLV header.
 * The /Contents placeholder is always a fixed size (32768 bytes), but the actual
 * CMS data is shorter — trailing zero-padding causes forge.asn1.fromDer to throw
 * "Unparsed DER bytes remain" unless we trim first.
 */
const trimToDerLength = (buf: Buffer): Buffer => {
  if (buf.length < 2) return buf;

  if (buf[1] < 0x80) {
    // Short-form length: one byte
    return buf.subarray(0, 2 + buf[1]);
  }

  // Long-form length: buf[1] & 0x7f = number of subsequent length bytes
  const numLenBytes = buf[1] & 0x7f;

  if (buf.length < 2 + numLenBytes) return buf;

  let contentLen = 0;

  for (let i = 0; i < numLenBytes; i++) {
    contentLen = (contentLen << 8) | buf[2 + i];
  }

  return buf.subarray(0, 2 + numLenBytes + contentLen);
};

/**
 * Extract all DER-encoded certificates from a CMS SignedData blob.
 * Returns an array of raw DER cert Buffers (one per certificate in the chain).
 *
 * Tries two approaches:
 * 1. Raw ASN.1 walk (preserves exact DER bytes, preferred)
 * 2. forge.pkcs7 high-level parser (handles variant CMS structures from Sign8 CSC API)
 *
 * Zero-padded trailing bytes (from the fixed-size /Contents placeholder) are
 * ignored — DER length encoding limits parsing to the declared byte count.
 */
export const extractCertsFromCms = (cmsBytes: Buffer): Buffer[] => {
  const trimmed = trimToDerLength(cmsBytes);

  // Approach 1: Raw ASN.1 walk — preserves exact DER encoding
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const asn1 = forge.asn1.fromDer(trimmed.toString('binary'), false as any);

    // ContentInfo.value = [ contentType OID, [0] EXPLICIT content ]
    const contentInfoValue = asn1.value;

    if (Array.isArray(contentInfoValue) && contentInfoValue.length >= 2) {
      const explicitWrapper = contentInfoValue[1] as forge.asn1.Asn1;
      const wrapperValue = explicitWrapper.value;

      if (Array.isArray(wrapperValue) && wrapperValue.length >= 1) {
        const signedDataAsn1 = wrapperValue[0] as forge.asn1.Asn1;
        const signedDataValue = signedDataAsn1.value;

        if (Array.isArray(signedDataValue)) {
          const certs: Buffer[] = [];

          for (const item of signedDataValue as forge.asn1.Asn1[]) {
            if (
              item.tagClass === forge.asn1.Class.CONTEXT_SPECIFIC &&
              item.type === 0 &&
              item.constructed
            ) {
              const certSetValue = item.value;

              if (Array.isArray(certSetValue)) {
                for (const certAsn1 of certSetValue as forge.asn1.Asn1[]) {
                  try {
                    const derBytes = forge.asn1.toDer(certAsn1).getBytes();
                    certs.push(Buffer.from(derBytes, 'binary'));
                  } catch {
                    // Skip malformed entries
                  }
                }
              }
              break;
            }
          }

          if (certs.length > 0) {
            return certs;
          }
        }
      }
    }
  } catch {
    // Fall through to approach 2
  }

  // Approach 2: forge.pkcs7 high-level parser — handles variant CMS structures
  // (re-encodes certs through forge's pki layer, may alter complex extensions)
  // node-forge only exposes messageFromPem, not messageFromAsn1 — convert DER → PEM first
  try {
    const b64 = forge.util.encode64(trimmed.toString('binary'));
    const pemStr = `-----BEGIN PKCS7-----\n${b64}\n-----END PKCS7-----`;
    const p7 = forge.pkcs7.messageFromPem(pemStr);
    const certificates = (p7 as { certificates?: forge.pki.Certificate[] }).certificates ?? [];

    return certificates.map((cert) => {
      const der = forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes();
      return Buffer.from(der, 'binary');
    });
  } catch {
    return [];
  }
};

/**
 * Read the OCSP URI from a certificate's Authority Information Access extension.
 * Returns null if no OCSP URI is present (e.g. root CA, SES self-signed cert).
 */
const getOcspUri = (cert: forge.pki.Certificate): string | null => {
  for (const ext of cert.extensions ?? []) {
    // id-pe-authorityInfoAccess OID: 1.3.6.1.5.5.7.1.1
    if (ext.id === '1.3.6.1.5.5.7.1.1') {
      const value = ext.value as string;
      // AIA value is a raw DER string from forge — re-parse as ASN.1
      try {
        const aiaAsn1 = forge.asn1.fromDer(value);
        const accessDescriptions = aiaAsn1.value as forge.asn1.Asn1[];

        for (const desc of accessDescriptions) {
          const fields = desc.value as forge.asn1.Asn1[];
          if (!Array.isArray(fields) || fields.length < 2) continue;

          const oidAsn1 = fields[0];
          const locationAsn1 = fields[1];

          // id-ad-ocsp OID: 1.3.6.1.5.5.7.48.1
          const oid = forge.asn1.derToOid(oidAsn1.value as string);
          if (oid === '1.3.6.1.5.5.7.48.1') {
            // uniformResourceIdentifier [6] — IA5String context tag
            return locationAsn1.value as string;
          }
        }
      } catch {
        // AIA parse failed — no OCSP URI
      }
    }
  }
  return null;
};

/**
 * Fetch an OCSP response for a certificate from its AIA OCSP endpoint.
 *
 * Builds an OCSPRequest DER manually using forge.asn1 (no external library needed).
 * Returns raw DER bytes of the OCSPResponse, or null on any failure.
 *
 * OCSP is non-fatal — UAT endpoints may be unreliable. Callers must handle null.
 */
const fetchOcspResponse = async (certDer: Buffer, issuerDer: Buffer): Promise<Buffer | null> => {
  try {
    const cert = forge.pki.certificateFromAsn1(forge.asn1.fromDer(certDer.toString('binary')));
    const issuer = forge.pki.certificateFromAsn1(forge.asn1.fromDer(issuerDer.toString('binary')));

    const ocspUri = getOcspUri(cert);
    if (!ocspUri) return null;

    // Compute CertID fields per RFC 6960 §4.1.1
    // issuerNameHash: SHA-1(DER encoding of issuer's subject DN)
    const issuerSubjectDer = forge.asn1
      .toDer(forge.pki.distinguishedNameToAsn1(issuer.subject))
      .getBytes();
    const issuerNameHash = forge.md.sha1.create().update(issuerSubjectDer).digest().getBytes();

    // issuerKeyHash: SHA-1(BIT STRING value of issuer's subjectPublicKey)
    // Extract SubjectPublicKeyInfo directly from issuer DER (works for RSA, ECDSA, EdDSA, etc.)
    // forge.pki.publicKeyToAsn1() only supports RSA — this approach is algorithm-agnostic.
    const issuerAsn1 = forge.asn1.fromDer(issuerDer.toString('binary'));
    const tbsCert = (issuerAsn1.value as forge.asn1.Asn1[])[0];
    const tbsFields = tbsCert.value as forge.asn1.Asn1[];
    // Find SubjectPublicKeyInfo: SEQUENCE with exactly 2 children where [1] is BIT STRING
    const spki = tbsFields.find((field) => {
      if (
        field.tagClass === forge.asn1.Class.UNIVERSAL &&
        field.type === forge.asn1.Type.SEQUENCE &&
        field.constructed
      ) {
        const children = field.value as forge.asn1.Asn1[];
        return children.length === 2 && children[1].type === forge.asn1.Type.BITSTRING;
      }
      return false;
    });
    if (!spki) return null;
    const bitString = (spki.value as forge.asn1.Asn1[])[1];
    const issuerKeyHash = forge.md.sha1
      .create()
      .update(bitString.value as string)
      .digest()
      .getBytes();

    // serialNumber as integer bytes
    const serial = cert.serialNumber; // hex string
    const serialBytes = Buffer.from(serial, 'hex');

    // Build OCSPRequest DER structure
    // SHA-1 AlgorithmIdentifier: SEQUENCE { OID 1.3.14.3.2.26, NULL }
    const sha1AlgId = forge.asn1.create(
      forge.asn1.Class.UNIVERSAL,
      forge.asn1.Type.SEQUENCE,
      true,
      [
        forge.asn1.create(
          forge.asn1.Class.UNIVERSAL,
          forge.asn1.Type.OID,
          false,
          forge.asn1.oidToDer('1.3.14.3.2.26').getBytes(),
        ),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.NULL, false, ''),
      ],
    );

    const certId = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
      sha1AlgId,
      forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.OCTETSTRING,
        false,
        issuerNameHash,
      ),
      forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.OCTETSTRING,
        false,
        issuerKeyHash,
      ),
      // serialNumber as INTEGER — needs to be raw bytes with proper sign handling
      forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.INTEGER,
        false,
        // Prepend 0x00 if high bit set to avoid negative interpretation
        serialBytes[0] >= 0x80
          ? Buffer.concat([Buffer.from([0x00]), serialBytes]).toString('binary')
          : serialBytes.toString('binary'),
      ),
    ]);

    const request = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
      certId,
    ]);
    const requestList = forge.asn1.create(
      forge.asn1.Class.UNIVERSAL,
      forge.asn1.Type.SEQUENCE,
      true,
      [request],
    );
    const tbsRequest = forge.asn1.create(
      forge.asn1.Class.UNIVERSAL,
      forge.asn1.Type.SEQUENCE,
      true,
      [requestList],
    );
    const ocspRequest = forge.asn1.create(
      forge.asn1.Class.UNIVERSAL,
      forge.asn1.Type.SEQUENCE,
      true,
      [tbsRequest],
    );

    const ocspRequestDer = Buffer.from(forge.asn1.toDer(ocspRequest).getBytes(), 'binary');

    const response = await fetch(ocspUri, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/ocsp-request',
        Accept: 'application/ocsp-response',
      },
      body: ocspRequestDer,
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) return null;

    const responseBytes = Buffer.from(await response.arrayBuffer());
    return responseBytes;
  } catch {
    return null;
  }
};

/**
 * The cert/OCSP data needed to populate a DSS dictionary.
 * Produced by `collectDssData` or `buildDssDataFromCerts`, consumed by
 * `addSigningPlaceholderIncremental` (to embed DSS in the same revision as the
 * last signature) or by `addDssIncremental` (fallback).
 */
export type DssData = {
  certDers: Buffer[];
  ocspResponses: Buffer[];
};

/**
 * Read the caIssuers URL from a certificate's Authority Information Access extension.
 * Returns null if no caIssuers URL is present.
 */
const getCaIssuersUrl = (cert: forge.pki.Certificate): string | null => {
  for (const ext of cert.extensions ?? []) {
    // id-pe-authorityInfoAccess OID: 1.3.6.1.5.5.7.1.1
    if (ext.id === '1.3.6.1.5.5.7.1.1') {
      const value = ext.value as string;
      try {
        const aiaAsn1 = forge.asn1.fromDer(value);
        const accessDescriptions = aiaAsn1.value as forge.asn1.Asn1[];

        for (const desc of accessDescriptions) {
          const fields = desc.value as forge.asn1.Asn1[];
          if (!Array.isArray(fields) || fields.length < 2) continue;

          const oidAsn1 = fields[0];
          const locationAsn1 = fields[1];

          // id-ad-caIssuers OID: 1.3.6.1.5.5.7.48.2
          const oid = forge.asn1.derToOid(oidAsn1.value as string);
          if (oid === '1.3.6.1.5.5.7.48.2') {
            return locationAsn1.value as string;
          }
        }
      } catch {
        // AIA parse failed — no caIssuers URL
      }
    }
  }
  return null;
};

/**
 * Fetch the issuer certificate from the AIA caIssuers URL embedded in the cert.
 * Returns the DER-encoded issuer cert as a Buffer, or null on any failure.
 *
 * Used as a fallback when the issuer cert is not present in the locally stored
 * cert chain (e.g. only end-entity cert was stored due to a 'PROCESSING' fallback).
 */
const fetchIssuerFromAia = async (certDer: Buffer): Promise<Buffer | null> => {
  try {
    const cert = forge.pki.certificateFromAsn1(forge.asn1.fromDer(certDer.toString('binary')));
    const caIssuersUrl = getCaIssuersUrl(cert);
    if (!caIssuersUrl) return null;

    const response = await fetch(caIssuersUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) return null;

    return Buffer.from(await response.arrayBuffer());
  } catch {
    return null;
  }
};

/**
 * Deduplicate, then fetch OCSP for a set of DER-encoded certificate Buffers.
 *
 * Use this when the cert chain is already known (e.g. stored from Sign8 callback)
 * instead of `collectDssData` which re-extracts certs from embedded CMS blobs.
 */
export const buildDssDataFromCerts = async (certDers: Buffer[]): Promise<DssData> => {
  // Deduplicate by SHA-256 fingerprint
  const certsByFingerprint = new Map<string, Buffer>();
  for (const certDer of certDers) {
    const fp = crypto.createHash('sha256').update(certDer).digest('hex');
    if (!certsByFingerprint.has(fp)) certsByFingerprint.set(fp, certDer);
  }

  const certList = [...certsByFingerprint.values()];

  // Build subjectDN → certDer lookup for issuer matching
  const subjectDnToCert = new Map<string, Buffer>();
  for (const certDer of certList) {
    try {
      const cert = forge.pki.certificateFromAsn1(forge.asn1.fromDer(certDer.toString('binary')));
      const subjectDn = forge.asn1
        .toDer(forge.pki.distinguishedNameToAsn1(cert.subject))
        .getBytes();
      subjectDnToCert.set(subjectDn, certDer);
    } catch {
      // Skip unparseable cert
    }
  }

  // Fetch OCSP for each non-root cert whose issuer is in our set (or fetchable via AIA)
  const ocspResponses: Buffer[] = [];
  for (const certDer of certList) {
    try {
      const cert = forge.pki.certificateFromAsn1(forge.asn1.fromDer(certDer.toString('binary')));
      const issuerDn = forge.asn1.toDer(forge.pki.distinguishedNameToAsn1(cert.issuer)).getBytes();
      let issuerDer = subjectDnToCert.get(issuerDn);

      // If issuer is not in our stored set, try fetching it from AIA caIssuers
      if (!issuerDer) {
        const fetched = await fetchIssuerFromAia(certDer);
        if (fetched) {
          issuerDer = fetched;
          const fp = crypto.createHash('sha256').update(fetched).digest('hex');
          if (!certsByFingerprint.has(fp)) {
            certsByFingerprint.set(fp, fetched);
            certList.push(fetched);
            try {
              const issuerCert = forge.pki.certificateFromAsn1(
                forge.asn1.fromDer(fetched.toString('binary')),
              );
              const issuerSubjectDn = forge.asn1
                .toDer(forge.pki.distinguishedNameToAsn1(issuerCert.subject))
                .getBytes();
              subjectDnToCert.set(issuerSubjectDn, fetched);
            } catch {
              // Skip if issuer cert is unparseable
            }
          }
        }
      }

      if (!issuerDer || issuerDer === certDer) continue; // self-signed or issuer unavailable
      const ocspResp = await fetchOcspResponse(certDer, issuerDer);
      if (ocspResp) ocspResponses.push(ocspResp);
    } catch {
      // OCSP is non-fatal — node-forge can't handle ECDSA keys, UAT responders may be offline
    }
  }

  return { certDers: certList, ocspResponses };
};

/**
 * Extract certificate chains and fetch OCSP responses from all CAdES signatures
 * present in `pdf`. Returns the raw DER bytes needed to populate a DSS dictionary.
 *
 * Call this BEFORE the final signing step so the data can be embedded in the same
 * incremental revision as the signature (preventing Adobe from seeing unsigned bytes
 * after the last signature).
 *
 * Returns `null` when no CAdES signatures are found, or when cert extraction fails
 * for all found signatures (no DSS needed / not possible).
 */
export const collectDssData = async (pdf: Buffer): Promise<DssData | null> => {
  const doc = await PDFDocument.load(pdf, { ignoreEncryption: true });

  const allCmsBytes: Buffer[] = [];

  for (const [, pdfObject] of doc.context.enumerateIndirectObjects()) {
    if (!(pdfObject instanceof PDFDict)) continue;

    const subFilter = pdfObject.get(PDFName.of('SubFilter'));
    if (!subFilter || subFilter.toString() !== '/ETSI.CAdES.detached') continue;

    const contents = pdfObject.get(PDFName.of('Contents'));
    if (!(contents instanceof PDFHexString)) continue;

    allCmsBytes.push(Buffer.from(contents.asBytes()));
  }

  if (allCmsBytes.length === 0) return null;

  // Extract certs from all CMS blobs
  const allCertDers: Buffer[] = [];
  for (const cmsBytes of allCmsBytes) {
    try {
      allCertDers.push(...extractCertsFromCms(cmsBytes));
    } catch {
      // Skip unparseable CMS blobs
    }
  }

  // Return null (not empty DssData) so callers skip creating an empty DSS revision
  if (allCertDers.length === 0) return null;

  return buildDssDataFromCerts(allCertDers);
};

/**
 * Add a DSS (Document Security Store) dictionary to a PDF as an incremental update.
 *
 * Fallback for flows where the last signature is externally controlled (e.g. QES-only
 * via Sign8 with no subsequent org SES). For flows where sipo applies the last
 * signature, prefer passing `dssData` to `addSigningPlaceholderIncremental` so the
 * DSS is inside the signed ByteRange and Adobe does not flag unsigned trailing bytes.
 *
 * @param certDers - Optional pre-built cert chain DERs from the DB (preferred over
 *   re-parsing CMS blobs from the PDF). When provided, skips `collectDssData`.
 *
 * If no CAdES signatures are found, the original PDF is returned unchanged.
 */
export const addDssIncremental = async (pdf: Buffer, knownCertDers?: Buffer[]): Promise<Buffer> => {
  const structure = await parsePdfStructure(pdf, 0);

  // Detect existing /DSS object number. If present, we reuse it (override its content)
  // rather than creating a new object and modifying the Catalog. Modifying the Catalog
  // after a QES signature causes Adobe to flag the document as altered.
  const existingDssValue = structure.catalogDict.get(PDFName.of('DSS'));
  const existingDssObjNum =
    existingDssValue instanceof PDFRef ? existingDssValue.objectNumber : null;

  const dssData =
    knownCertDers && knownCertDers.length > 0
      ? await buildDssDataFromCerts(knownCertDers)
      : await collectDssData(pdf);

  if (!dssData || dssData.certDers.length === 0) return pdf; // No CAdES signatures or no certs — no-op

  const { certDers, ocspResponses } = dssData;

  const maxObjNum = await getMaxObjectNumber(pdf);
  const prevStartXref = findStartXref(pdf);

  let nextObj = maxObjNum + 1;
  const objects: Array<{ objectNumber: number; content: string; stream?: Buffer }> = [];

  const certRefs: string[] = [];
  for (const certDer of certDers) {
    const objNum = nextObj++;
    certRefs.push(`${objNum} 0 R`);
    objects.push({
      objectNumber: objNum,
      content: `<< /Length ${certDer.length} >>`,
      stream: certDer,
    });
  }

  const ocspRefs: string[] = [];
  for (const ocspResp of ocspResponses) {
    const objNum = nextObj++;
    ocspRefs.push(`${objNum} 0 R`);
    objects.push({
      objectNumber: objNum,
      content: `<< /Length ${ocspResp.length} >>`,
      stream: ocspResp,
    });
  }

  const dssDictObjNum = existingDssObjNum ?? nextObj++;

  // Note: /VRI is handled separately by addVriIncremental(), called after signing.
  // This function creates the base /DSS with flat /Certs and /OCSPs arrays.
  objects.push({
    objectNumber: dssDictObjNum,
    content: [
      '<<',
      '  /Type /DSS',
      `  /Certs [ ${certRefs.join(' ')} ]`,
      `  /OCSPs [ ${ocspRefs.join(' ')} ]`,
      '>>',
    ].join('\n'),
  });

  if (existingDssObjNum === null) {
    // First time /DSS is added — must update Catalog once
    objects.push({
      objectNumber: structure.rootRef.objectNumber,
      content: buildModifiedDict(structure.catalogDict, {
        replace: { '/DSS': `${dssDictObjNum} 0 R` },
      }),
    });
  }
  // else: Catalog already points to dssDictObjNum — no Catalog update needed

  const increment = buildIncrementalUpdate({
    originalPdfLength: pdf.length,
    prevStartXref,
    rootRef: structure.rootRef.toString(),
    objects,
    totalObjectCount: nextObj,
    infoRef: structure.infoRef,
    idArray: structure.idArray,
  });

  return Buffer.concat([pdf, increment]);
};

/**
 * Compute VRI dictionary key per PAdES (ETSI EN 319 142-1 Annex A).
 * Key = uppercase hex SHA-1 of the signature's /Contents DER bytes (trimmed to actual DER length).
 */
const computeVriKey = (contentsBytes: Buffer): string => {
  const trimmed = trimToDerLength(contentsBytes);
  return crypto.createHash('sha1').update(trimmed).digest('hex').toUpperCase();
};

/**
 * Extract the TSA timestamp token from a CMS SignedData's unsigned attributes.
 *
 * The timestamp is in SignerInfo → unsignedAttrs → id-aa-signatureTimeStampToken
 * (OID 1.2.840.113549.1.9.16.2.14). The token itself is a CMS ContentInfo (SignedData)
 * containing the TSA cert chain.
 *
 * Returns the raw DER bytes of the timestamp token, or null if not found.
 */
const extractTsaTokenFromCms = (cmsBytes: Buffer): Buffer | null => {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const asn1 = forge.asn1.fromDer(cmsBytes.toString('binary'), false as any);
    const contentInfoValue = asn1.value as forge.asn1.Asn1[];
    if (!Array.isArray(contentInfoValue) || contentInfoValue.length < 2) return null;

    // ContentInfo → [0] EXPLICIT → SignedData SEQUENCE
    const explicitWrapper = contentInfoValue[1];
    const signedData = (explicitWrapper.value as forge.asn1.Asn1[])[0];
    const signedDataSeq = signedData.value as forge.asn1.Asn1[];

    // SignedData last element is signerInfos SET
    const signerInfosSet = signedDataSeq[signedDataSeq.length - 1];
    const signerInfos = signerInfosSet.value as forge.asn1.Asn1[];
    if (!Array.isArray(signerInfos) || signerInfos.length === 0) return null;

    const signerInfo = signerInfos[0];
    const signerInfoFields = signerInfo.value as forge.asn1.Asn1[];

    // Find unsignedAttrs [1] IMPLICIT CONSTRUCTED in SignerInfo
    for (const field of signerInfoFields) {
      if (
        field.tagClass === forge.asn1.Class.CONTEXT_SPECIFIC &&
        field.type === 1 &&
        field.constructed
      ) {
        const attrs = field.value as forge.asn1.Asn1[];
        for (const attr of attrs) {
          const attrSeq = attr.value as forge.asn1.Asn1[];
          if (!Array.isArray(attrSeq) || attrSeq.length < 2) continue;

          const oid = forge.asn1.derToOid(attrSeq[0].value as string);
          // id-aa-signatureTimeStampToken: 1.2.840.113549.1.9.16.2.14
          if (oid === '1.2.840.113549.1.9.16.2.14') {
            const valueSet = attrSeq[1].value as forge.asn1.Asn1[];
            if (Array.isArray(valueSet) && valueSet.length > 0) {
              const der = forge.asn1.toDer(valueSet[0]).getBytes();
              return Buffer.from(der, 'binary');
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
 * Add/update DSS dictionary with /VRI entries as an incremental update.
 *
 * Hybrid approach:
 * - Signing chain certs come from `knownCertDers` (reliable, from DB certChainJson)
 * - TSA chain certs are extracted from the CMS blobs in the PDF (from the TSA timestamp token)
 * - OCSP is fetched for ALL certs via `buildDssDataFromCerts` (AIA-based)
 * - Builds VRI entries for both signature and timestamp (B-T)
 *
 * Per ISO 32000-2 §12.8.4.3: top-level /Certs and /OCSPs are the primary store,
 * /VRI provides per-signature association. Adobe requires both.
 *
 * @param pdf - PDF buffer with embedded CAdES signatures
 * @param knownCertDers - Signing chain cert DERs from DB (certChainJson). These are used
 *   as the primary source for signing chain certs since CMS extraction may fail for some formats.
 * @param additionalOcspResponses - OCSP responses from Sign8 validationInfo (B-T).
 *   These supplement AIA-based OCSP fetching which may fail for ECDSA certs or UAT environments.
 */
export const addVriIncremental = async (
  pdf: Buffer,
  knownCertDers?: Buffer[],
  additionalOcspResponses?: Buffer[],
): Promise<Buffer> => {
  const structure = await parsePdfStructure(pdf, 0);

  // Detect existing /DSS object number
  const existingDssValue = structure.catalogDict.get(PDFName.of('DSS'));
  const existingDssObjNum =
    existingDssValue instanceof PDFRef ? existingDssValue.objectNumber : null;

  // Find all CAdES signatures and extract CMS blobs
  const doc = await PDFDocument.load(pdf, { ignoreEncryption: true });
  const sigInfos: Array<{
    contentsBytes: Buffer;
    tsaTokenDer: Buffer | null;
  }> = [];

  for (const [, pdfObject] of doc.context.enumerateIndirectObjects()) {
    if (!(pdfObject instanceof PDFDict)) continue;
    const subFilter = pdfObject.get(PDFName.of('SubFilter'));
    if (!subFilter || subFilter.toString() !== '/ETSI.CAdES.detached') continue;
    const contents = pdfObject.get(PDFName.of('Contents'));
    if (!(contents instanceof PDFHexString)) continue;

    const contentsBytes = Buffer.from(contents.asBytes());
    const cmsBytes = trimToDerLength(contentsBytes);
    const tsaTokenDer = extractTsaTokenFromCms(cmsBytes);
    sigInfos.push({ contentsBytes, tsaTokenDer });
  }

  if (sigInfos.length === 0) return pdf;

  // Build signing chain DssData from known certs (DB) + CMS-extracted certs (fallback)
  // knownCertDers comes from certChainJson stored by the callback — reliable source
  const signingChainCerts: Buffer[] = [];
  if (knownCertDers && knownCertDers.length > 0) {
    signingChainCerts.push(...knownCertDers);
  }
  // Also try extracting from CMS as supplement (may find certs not in certChainJson)
  for (const sig of sigInfos) {
    const cmsBytes = trimToDerLength(sig.contentsBytes);
    signingChainCerts.push(...extractCertsFromCms(cmsBytes));
  }

  const sigDss =
    signingChainCerts.length > 0
      ? await buildDssDataFromCerts(signingChainCerts)
      : { certDers: [], ocspResponses: [] };

  // Build TSA chain DssData from certs extracted from the TSA timestamp token
  const tsaCerts: Buffer[] = [];
  for (const sig of sigInfos) {
    if (sig.tsaTokenDer) {
      tsaCerts.push(...extractCertsFromCms(sig.tsaTokenDer));
    }
  }

  const tsaDss = tsaCerts.length > 0 ? await buildDssDataFromCerts(tsaCerts) : null;

  // Merge additional OCSP responses from Sign8 validationInfo (B-T) into signing chain only.
  // These cover the signing cert (e.g. ERIKA MUSTERMANN), NOT TSA certs — adding them to the
  // TSA VRI would cause Adobe to reject the DSS due to OCSP/cert mismatch.
  if (additionalOcspResponses && additionalOcspResponses.length > 0) {
    const validOcsps = additionalOcspResponses.filter((o) => o.length >= 100);
    sigDss.ocspResponses.push(...validOcsps);
  }

  // Filter out tiny AIA-fetched OCSP responses (< 100 bytes = likely error responses)
  sigDss.ocspResponses = sigDss.ocspResponses.filter((o) => o.length >= 100);
  if (tsaDss) tsaDss.ocspResponses = tsaDss.ocspResponses.filter((o) => o.length >= 100);

  const maxObjNum = await getMaxObjectNumber(pdf);
  const prevStartXref = findStartXref(pdf);
  let nextObj = maxObjNum + 1;
  const objects: Array<{ objectNumber: number; content: string; stream?: Buffer }> = [];

  // Deduplicate cert and OCSP stream objects by SHA-256 fingerprint.
  // Same cert/OCSP appearing in multiple VRI entries shares one PDF stream object.
  const certFpToRef = new Map<string, string>();
  const ocspFpToRef = new Map<string, string>();

  const getOrCreateCertRef = (certDer: Buffer): string => {
    const fp = crypto.createHash('sha256').update(certDer).digest('hex');
    let ref = certFpToRef.get(fp);
    if (!ref) {
      const objNum = nextObj++;
      ref = `${objNum} 0 R`;
      certFpToRef.set(fp, ref);
      objects.push({
        objectNumber: objNum,
        content: `<< /Length ${certDer.length} >>`,
        stream: certDer,
      });
    }
    return ref;
  };

  const getOrCreateOcspRef = (ocspResp: Buffer): string => {
    const fp = crypto.createHash('sha256').update(ocspResp).digest('hex');
    let ref = ocspFpToRef.get(fp);
    if (!ref) {
      const objNum = nextObj++;
      ref = `${objNum} 0 R`;
      ocspFpToRef.set(fp, ref);
      objects.push({
        objectNumber: objNum,
        content: `<< /Length ${ocspResp.length} >>`,
        stream: ocspResp,
      });
    }
    return ref;
  };

  // Build VRI entries for each signature + its timestamp (if B-T)
  const vriEntries: string[] = [];

  for (const sig of sigInfos) {
    // VRI for the signature (signing chain certs + OCSP)
    const sigVriKey = computeVriKey(sig.contentsBytes);
    const sigCertRefs = sigDss.certDers.map(getOrCreateCertRef);
    const sigOcspRefs = sigDss.ocspResponses.map(getOrCreateOcspRef);

    const sigVriParts: string[] = ['<<'];
    if (sigCertRefs.length > 0) sigVriParts.push(`      /Cert [ ${sigCertRefs.join(' ')} ]`);
    if (sigOcspRefs.length > 0) sigVriParts.push(`      /OCSP [ ${sigOcspRefs.join(' ')} ]`);
    sigVriParts.push('    >>');
    vriEntries.push(`    /${sigVriKey} ${sigVriParts.join('\n')}`);

    // VRI for the timestamp (TSA chain certs + OCSP)
    if (sig.tsaTokenDer && tsaDss) {
      const tsaVriKey = computeVriKey(sig.tsaTokenDer);
      const tsaCertRefs = tsaDss.certDers.map(getOrCreateCertRef);
      const tsaOcspRefs = tsaDss.ocspResponses.map(getOrCreateOcspRef);

      const tsaVriParts: string[] = ['<<'];
      if (tsaCertRefs.length > 0) tsaVriParts.push(`      /Cert [ ${tsaCertRefs.join(' ')} ]`);
      if (tsaOcspRefs.length > 0) tsaVriParts.push(`      /OCSP [ ${tsaOcspRefs.join(' ')} ]`);
      tsaVriParts.push('    >>');
      vriEntries.push(`    /${tsaVriKey} ${tsaVriParts.join('\n')}`);
    }
  }

  // Preserve existing /Certs, /OCSPs, and /VRI from the current DSS.
  // Per ETSI EN 319 142-1: existing entries must NEVER be removed or modified,
  // only extended. The DSS update revision must ONLY contain DSS + new stream objects.
  let existingCertsStr = '';
  let existingOcspsStr = '';
  const existingVriEntries: string[] = [];
  const existingVriKeys = new Set<string>();

  if (existingDssObjNum !== null) {
    const existingDssDict = doc.context.lookup(PDFRef.of(existingDssObjNum));
    if (existingDssDict instanceof PDFDict) {
      const certsVal = existingDssDict.get(PDFName.of('Certs'));
      if (certsVal && isSafeToSerialize(certsVal)) existingCertsStr = certsVal.toString();
      const ocspsVal = existingDssDict.get(PDFName.of('OCSPs'));
      if (ocspsVal && isSafeToSerialize(ocspsVal)) existingOcspsStr = ocspsVal.toString();

      // Preserve existing /VRI entries (from prior DSS updates)
      const vriVal = existingDssDict.get(PDFName.of('VRI'));
      if (vriVal instanceof PDFDict) {
        for (const [key, value] of vriVal.entries()) {
          if (isSafeToSerialize(value)) {
            const keyStr = key.toString(); // e.g. "/AABB..."
            existingVriKeys.add(keyStr);
            existingVriEntries.push(`    ${keyStr} ${value.toString()}`);
          }
        }
      }
    }
  }

  // Filter new VRI entries: skip any that already exist (don't modify existing VRI)
  const filteredVriEntries = vriEntries.filter((entry) => {
    // Extract the VRI key from the entry string "    /AABB... <<"
    const match = entry.match(/^\s*(\/[A-F0-9]+)\s/);
    return !match || !existingVriKeys.has(match[1]);
  });

  const newCertRefs = [...certFpToRef.values()];
  const newOcspRefs = [...ocspFpToRef.values()];

  // EXTEND (never replace) top-level arrays
  const topLevelCertRefs = existingCertsStr
    ? `${existingCertsStr.slice(1, -1).trim()} ${newCertRefs.join(' ')}`
    : newCertRefs.join(' ');
  const topLevelOcspRefs = existingOcspsStr
    ? `${existingOcspsStr.slice(1, -1).trim()} ${newOcspRefs.join(' ')}`
    : newOcspRefs.join(' ');

  // Build DSS dictionary — reuse existing object number (no Catalog update needed)
  const dssDictObjNum = existingDssObjNum ?? nextObj++;
  const dssParts: string[] = ['<<', '  /Type /DSS'];

  if (topLevelCertRefs.trim()) dssParts.push(`  /Certs [ ${topLevelCertRefs.trim()} ]`);
  if (topLevelOcspRefs.trim()) dssParts.push(`  /OCSPs [ ${topLevelOcspRefs.trim()} ]`);

  const allVriEntries = [...existingVriEntries, ...filteredVriEntries];
  if (allVriEntries.length > 0) {
    dssParts.push('  /VRI <<');
    dssParts.push(...allVriEntries);
    dssParts.push('  >>');
  }

  dssParts.push('>>');

  objects.push({
    objectNumber: dssDictObjNum,
    content: dssParts.join('\n'),
  });

  if (existingDssObjNum === null) {
    objects.push({
      objectNumber: structure.rootRef.objectNumber,
      content: buildModifiedDict(structure.catalogDict, {
        replace: { '/DSS': `${dssDictObjNum} 0 R` },
      }),
    });
  }

  const increment = buildIncrementalUpdate({
    originalPdfLength: pdf.length,
    prevStartXref,
    rootRef: structure.rootRef.toString(),
    objects,
    totalObjectCount: nextObj,
    infoRef: structure.infoRef,
    idArray: structure.idArray,
  });

  return Buffer.concat([pdf, increment]);
};
