import { PDFDict, PDFName, PDFRef } from '@cantoo/pdf-lib';

import type { DssData } from './add-dss-incremental';
import {
  buildIncrementalUpdate,
  buildModifiedDict,
  findStartXref,
  getMaxObjectNumber,
  getObjectNumberFromRef,
  isSafeToSerialize,
  parsePdfStructure,
} from './incremental-pdf-utils';

/**
 * Add a DSS-only Catalog update as an incremental revision.
 *
 * Rewrites the Catalog with an inline DSS dictionary containing cert/OCSP refs.
 * Used after all signatures are complete to populate the DSS with validation data
 * (cert chains + OCSP responses) that wasn't available at signing time.
 *
 * This follows the reference implementation pattern where the Catalog (with inline
 * AcroForm + DSS) is rewritten in every revision. Adobe accepts Catalog rewrites
 * as long as AcroForm and DSS are inline dictionaries.
 *
 * Only writes: Catalog (with updated inline DSS) + new cert/OCSP stream objects.
 * Does NOT touch: Page, Sig dicts, Widgets, Appearances.
 */
export const addDssCatalogUpdate = async (pdf: Buffer, dssData: DssData): Promise<Buffer> => {
  if (dssData.certDers.length === 0) return pdf;

  const structure = await parsePdfStructure(pdf, 0);
  const maxObjNum = await getMaxObjectNumber(pdf);
  const prevStartXref = findStartXref(pdf);

  let nextObj = maxObjNum + 1;
  const objects: Array<{ objectNumber: number; content: string; stream?: Buffer }> = [];

  // Create cert stream objects
  const certRefs: string[] = [];
  for (const certDer of dssData.certDers) {
    const objNum = nextObj++;
    certRefs.push(`${objNum} 0 R`);
    objects.push({
      objectNumber: objNum,
      content: `<< /Length ${certDer.length} >>`,
      stream: certDer,
    });
  }

  // Create OCSP stream objects (filter out invalid < 100 bytes)
  const ocspRefs: string[] = [];
  for (const ocspResp of dssData.ocspResponses) {
    if (ocspResp.length < 100) continue;
    const objNum = nextObj++;
    ocspRefs.push(`${objNum} 0 R`);
    objects.push({
      objectNumber: objNum,
      content: `<< /Length ${ocspResp.length} >>`,
      stream: ocspResp,
    });
  }

  // Read existing inline DSS and extend it
  let existingCertsStr = '';
  let existingOcspsStr = '';

  const existingDssRaw = structure.catalogDict.get(PDFName.of('DSS'));
  if (existingDssRaw instanceof PDFDict) {
    const certsVal = existingDssRaw.get(PDFName.of('Certs'));
    if (certsVal && isSafeToSerialize(certsVal)) existingCertsStr = certsVal.toString();
    const ocspsVal = existingDssRaw.get(PDFName.of('OCSPs'));
    if (ocspsVal && isSafeToSerialize(ocspsVal)) existingOcspsStr = ocspsVal.toString();
  } else if (existingDssRaw instanceof PDFRef) {
    // Handle indirect ref DSS (backward compat)
    const { PDFDocument } = await import('@cantoo/pdf-lib');
    const doc = await PDFDocument.load(pdf, { ignoreEncryption: true });
    const dssDict = doc.context.lookup(existingDssRaw);
    if (dssDict instanceof PDFDict) {
      const certsVal = dssDict.get(PDFName.of('Certs'));
      if (certsVal && isSafeToSerialize(certsVal)) existingCertsStr = certsVal.toString();
      const ocspsVal = dssDict.get(PDFName.of('OCSPs'));
      if (ocspsVal && isSafeToSerialize(ocspsVal)) existingOcspsStr = ocspsVal.toString();
    }
  }

  const allCertRefs = existingCertsStr
    ? `${existingCertsStr.slice(1, -1).trim()} ${certRefs.join(' ')}`.trim()
    : certRefs.join(' ');
  const allOcspRefs = existingOcspsStr
    ? `${existingOcspsStr.slice(1, -1).trim()} ${ocspRefs.join(' ')}`.trim()
    : ocspRefs.join(' ');

  const dssParts: string[] = ['<<'];
  if (allCertRefs) dssParts.push(`/Certs [ ${allCertRefs} ]`);
  if (allOcspRefs) dssParts.push(`/OCSPs [ ${allOcspRefs} ]`);
  dssParts.push('>>');

  // Rewrite Catalog with updated inline DSS
  const catalogReplace: Record<string, string> = {
    '/DSS': dssParts.join(' '),
  };

  const rootObjNum = getObjectNumberFromRef(structure.rootRef);
  objects.push({
    objectNumber: rootObjNum,
    content: buildModifiedDict(structure.catalogDict, { replace: catalogReplace }),
  });

  const totalObjectCount = nextObj;
  const incrementalSection = buildIncrementalUpdate({
    originalPdfLength: pdf.length,
    prevStartXref,
    rootRef: structure.rootRef.toString(),
    objects,
    totalObjectCount,
    infoRef: structure.infoRef,
    idArray: structure.idArray,
  });

  return Buffer.concat([pdf, incrementalSection]);
};
