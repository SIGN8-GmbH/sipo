import { expect, test } from '@playwright/test';
import type { Team, User } from '@prisma/client';
import fs from 'node:fs';
import path from 'node:path';

import { NEXT_PUBLIC_WEBAPP_URL } from '@documenso/lib/constants/app';
import { createApiToken } from '@documenso/lib/server-only/public-api/create-api-token';
import { mapSecondaryIdToDocumentId } from '@documenso/lib/utils/envelope';
import { prisma } from '@documenso/prisma';
import { RecipientRole, SignatureLevel } from '@documenso/prisma/client';
import { seedBlankDocument } from '@documenso/prisma/seed/documents';
import { seedUser } from '@documenso/prisma/seed/users';

const WEBAPP_BASE_URL = NEXT_PUBLIC_WEBAPP_URL();
const baseUrl = `${WEBAPP_BASE_URL}/api/v2-beta`;

test.describe.configure({
  mode: 'parallel',
});

test.describe('API V2 Signature Qualifier', () => {
  let userA: User, teamA: Team, userB: User, teamB: Team, tokenA: string, tokenB: string;

  test.beforeEach(async () => {
    ({ user: userA, team: teamA } = await seedUser());
    ({ token: tokenA } = await createApiToken({
      userId: userA.id,
      teamId: teamA.id,
      tokenName: 'userA',
      expiresIn: null,
    }));

    ({ user: userB, team: teamB } = await seedUser());
    ({ token: tokenB } = await createApiToken({
      userId: userB.id,
      teamId: teamB.id,
      tokenName: 'userB',
      expiresIn: null,
    }));
  });

  // ---------------------------------------------------------------------------
  // Envelope recipient creation with signature levels
  // ---------------------------------------------------------------------------
  test.describe('Envelope recipient create-many with signatureLevel', () => {
    test('should create recipients with SES signature level (default)', async ({ request }) => {
      const formData = new FormData();
      formData.append('payload', JSON.stringify({ type: 'DOCUMENT', title: 'SES Test' }));
      formData.append(
        'files',
        new File(
          [fs.readFileSync(path.join(__dirname, '../../../../../assets/example.pdf'))],
          'example.pdf',
          { type: 'application/pdf' },
        ),
      );

      const createRes = await request.post(`${baseUrl}/envelope/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        multipart: formData,
      });
      expect(createRes.ok()).toBeTruthy();
      const envelope = await createRes.json();

      const res = await request.post(`${baseUrl}/envelope/recipient/create-many`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: {
          envelopeId: envelope.id,
          data: [
            {
              email: userB.email,
              name: 'Recipient B',
              role: RecipientRole.SIGNER,
              signatureLevel: SignatureLevel.SES,
            },
          ],
        },
      });

      expect(res.ok()).toBeTruthy();
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].signatureLevel).toBe(SignatureLevel.SES);
    });

    test('should create recipient with AES signature level', async ({ request }) => {
      const formData = new FormData();
      formData.append('payload', JSON.stringify({ type: 'DOCUMENT', title: 'AES Test' }));
      formData.append(
        'files',
        new File(
          [fs.readFileSync(path.join(__dirname, '../../../../../assets/example.pdf'))],
          'example.pdf',
          { type: 'application/pdf' },
        ),
      );

      const createRes = await request.post(`${baseUrl}/envelope/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        multipart: formData,
      });
      expect(createRes.ok()).toBeTruthy();
      const envelope = await createRes.json();

      const res = await request.post(`${baseUrl}/envelope/recipient/create-many`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: {
          envelopeId: envelope.id,
          data: [
            {
              email: userB.email,
              name: 'Recipient B',
              role: RecipientRole.SIGNER,
              signatureLevel: SignatureLevel.AES,
            },
          ],
        },
      });

      expect(res.ok()).toBeTruthy();
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].signatureLevel).toBe(SignatureLevel.AES);

      // Verify persisted in DB
      const dbRecipient = await prisma.recipient.findFirst({
        where: { id: body.data[0].id },
      });
      expect(dbRecipient?.signatureLevel).toBe(SignatureLevel.AES);
    });

    test('should create recipient with QES signature level', async ({ request }) => {
      const formData = new FormData();
      formData.append('payload', JSON.stringify({ type: 'DOCUMENT', title: 'QES Test' }));
      formData.append(
        'files',
        new File(
          [fs.readFileSync(path.join(__dirname, '../../../../../assets/example.pdf'))],
          'example.pdf',
          { type: 'application/pdf' },
        ),
      );

      const createRes = await request.post(`${baseUrl}/envelope/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        multipart: formData,
      });
      expect(createRes.ok()).toBeTruthy();
      const envelope = await createRes.json();

      const res = await request.post(`${baseUrl}/envelope/recipient/create-many`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: {
          envelopeId: envelope.id,
          data: [
            {
              email: userB.email,
              name: 'Recipient B',
              role: RecipientRole.SIGNER,
              signatureLevel: SignatureLevel.QES,
            },
          ],
        },
      });

      expect(res.ok()).toBeTruthy();
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].signatureLevel).toBe(SignatureLevel.QES);

      // Verify persisted in DB
      const dbRecipient = await prisma.recipient.findFirst({
        where: { id: body.data[0].id },
      });
      expect(dbRecipient?.signatureLevel).toBe(SignatureLevel.QES);
    });

    test('should default to SES when signatureLevel is omitted', async ({ request }) => {
      const formData = new FormData();
      formData.append('payload', JSON.stringify({ type: 'DOCUMENT', title: 'Default SES Test' }));
      formData.append(
        'files',
        new File(
          [fs.readFileSync(path.join(__dirname, '../../../../../assets/example.pdf'))],
          'example.pdf',
          { type: 'application/pdf' },
        ),
      );

      const createRes = await request.post(`${baseUrl}/envelope/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        multipart: formData,
      });
      expect(createRes.ok()).toBeTruthy();
      const envelope = await createRes.json();

      const res = await request.post(`${baseUrl}/envelope/recipient/create-many`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: {
          envelopeId: envelope.id,
          data: [
            {
              email: userB.email,
              name: 'Recipient B',
              role: RecipientRole.SIGNER,
              // no signatureLevel — should default to SES
            },
          ],
        },
      });

      expect(res.ok()).toBeTruthy();
      const body = await res.json();
      expect(body.data[0].signatureLevel).toBe(SignatureLevel.SES);
    });

    test('should create multiple recipients with different signature levels', async ({
      request,
    }) => {
      const formData = new FormData();
      formData.append('payload', JSON.stringify({ type: 'DOCUMENT', title: 'Multi-Level Test' }));
      formData.append(
        'files',
        new File(
          [fs.readFileSync(path.join(__dirname, '../../../../../assets/example.pdf'))],
          'example.pdf',
          { type: 'application/pdf' },
        ),
      );

      const createRes = await request.post(`${baseUrl}/envelope/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        multipart: formData,
      });
      expect(createRes.ok()).toBeTruthy();
      const envelope = await createRes.json();

      const res = await request.post(`${baseUrl}/envelope/recipient/create-many`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: {
          envelopeId: envelope.id,
          data: [
            {
              email: 'ses@example.com',
              name: 'SES Signer',
              role: RecipientRole.SIGNER,
              signatureLevel: SignatureLevel.SES,
            },
            {
              email: 'aes@example.com',
              name: 'AES Signer',
              role: RecipientRole.SIGNER,
              signatureLevel: SignatureLevel.AES,
            },
            {
              email: 'qes@example.com',
              name: 'QES Signer',
              role: RecipientRole.SIGNER,
              signatureLevel: SignatureLevel.QES,
            },
          ],
        },
      });

      expect(res.ok()).toBeTruthy();
      const body = await res.json();
      expect(body.data).toHaveLength(3);

      const sesR = body.data.find((r: { email: string }) => r.email === 'ses@example.com');
      const aesR = body.data.find((r: { email: string }) => r.email === 'aes@example.com');
      const qesR = body.data.find((r: { email: string }) => r.email === 'qes@example.com');

      expect(sesR?.signatureLevel).toBe(SignatureLevel.SES);
      expect(aesR?.signatureLevel).toBe(SignatureLevel.AES);
      expect(qesR?.signatureLevel).toBe(SignatureLevel.QES);
    });
  });

  // ---------------------------------------------------------------------------
  // Envelope recipient update with signature levels
  // ---------------------------------------------------------------------------
  test.describe('Envelope recipient update-many with signatureLevel', () => {
    test('should update a recipient signature level from SES to QES', async ({ request }) => {
      const formData = new FormData();
      formData.append('payload', JSON.stringify({ type: 'DOCUMENT', title: 'Update Level Test' }));
      formData.append(
        'files',
        new File(
          [fs.readFileSync(path.join(__dirname, '../../../../../assets/example.pdf'))],
          'example.pdf',
          { type: 'application/pdf' },
        ),
      );

      const createRes = await request.post(`${baseUrl}/envelope/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        multipart: formData,
      });
      expect(createRes.ok()).toBeTruthy();
      const envelope = await createRes.json();

      // Create recipient with SES
      const createRecRes = await request.post(`${baseUrl}/envelope/recipient/create-many`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: {
          envelopeId: envelope.id,
          data: [
            {
              email: userB.email,
              name: 'Recipient B',
              role: RecipientRole.SIGNER,
              signatureLevel: SignatureLevel.SES,
            },
          ],
        },
      });
      expect(createRecRes.ok()).toBeTruthy();
      const createBody = await createRecRes.json();
      const recipientId = createBody.data[0].id;

      // Update to QES
      const updateRes = await request.post(`${baseUrl}/envelope/recipient/update-many`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: {
          envelopeId: envelope.id,
          data: [
            {
              id: recipientId,
              signatureLevel: SignatureLevel.QES,
            },
          ],
        },
      });

      expect(updateRes.ok()).toBeTruthy();
      const updateBody = await updateRes.json();
      expect(updateBody.data[0].signatureLevel).toBe(SignatureLevel.QES);

      // Verify in DB
      const dbRecipient = await prisma.recipient.findFirst({
        where: { id: recipientId },
      });
      expect(dbRecipient?.signatureLevel).toBe(SignatureLevel.QES);
    });

    test('should preserve existing signature level when not specified in update', async ({
      request,
    }) => {
      const formData = new FormData();
      formData.append('payload', JSON.stringify({ type: 'DOCUMENT', title: 'Preserve Level' }));
      formData.append(
        'files',
        new File(
          [fs.readFileSync(path.join(__dirname, '../../../../../assets/example.pdf'))],
          'example.pdf',
          { type: 'application/pdf' },
        ),
      );

      const createRes = await request.post(`${baseUrl}/envelope/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        multipart: formData,
      });
      const envelope = await createRes.json();

      // Create recipient with AES
      const createRecRes = await request.post(`${baseUrl}/envelope/recipient/create-many`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: {
          envelopeId: envelope.id,
          data: [
            {
              email: userB.email,
              name: 'Recipient B',
              role: RecipientRole.SIGNER,
              signatureLevel: SignatureLevel.AES,
            },
          ],
        },
      });
      const createBody = await createRecRes.json();
      const recipientId = createBody.data[0].id;

      // Update only name, no signatureLevel provided
      const updateRes = await request.post(`${baseUrl}/envelope/recipient/update-many`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: {
          envelopeId: envelope.id,
          data: [
            {
              id: recipientId,
              name: 'Updated Name',
              // signatureLevel not provided — should stay AES
            },
          ],
        },
      });

      expect(updateRes.ok()).toBeTruthy();
      const updateBody = await updateRes.json();
      expect(updateBody.data[0].signatureLevel).toBe(SignatureLevel.AES);
    });
  });

  // ---------------------------------------------------------------------------
  // Document creation with recipients and signature levels (create-document)
  // ---------------------------------------------------------------------------
  test.describe('Create document with recipient signatureLevel', () => {
    test('should create document with AES recipient inline', async ({ request }) => {
      const payload = {
        title: 'AES Document',
        recipients: [
          {
            email: userB.email,
            name: 'AES Recipient',
            role: RecipientRole.SIGNER,
            signatureLevel: SignatureLevel.AES,
          },
        ],
      };

      const formData = new FormData();
      formData.append('payload', JSON.stringify(payload));
      formData.append(
        'file',
        new File(
          [fs.readFileSync(path.join(__dirname, '../../../../../assets/example.pdf'))],
          'example.pdf',
          { type: 'application/pdf' },
        ),
      );

      const res = await request.post(`${baseUrl}/document/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        multipart: formData,
      });

      expect(res.ok()).toBeTruthy();
      const body = await res.json();

      // Verify the recipient was stored with AES
      const dbRecipient = await prisma.recipient.findFirst({
        where: { envelopeId: { not: undefined }, email: userB.email },
        orderBy: { id: 'desc' },
      });
      expect(dbRecipient?.signatureLevel).toBe(SignatureLevel.AES);
    });

    test('should create document with QES recipient inline', async ({ request }) => {
      const payload = {
        title: 'QES Document',
        recipients: [
          {
            email: userB.email,
            name: 'QES Recipient',
            role: RecipientRole.SIGNER,
            signatureLevel: SignatureLevel.QES,
          },
        ],
      };

      const formData = new FormData();
      formData.append('payload', JSON.stringify(payload));
      formData.append(
        'file',
        new File(
          [fs.readFileSync(path.join(__dirname, '../../../../../assets/example.pdf'))],
          'example.pdf',
          { type: 'application/pdf' },
        ),
      );

      const res = await request.post(`${baseUrl}/document/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        multipart: formData,
      });

      expect(res.ok()).toBeTruthy();
      const body = await res.json();

      const dbRecipient = await prisma.recipient.findFirst({
        where: { email: userB.email },
        orderBy: { id: 'desc' },
      });
      expect(dbRecipient?.signatureLevel).toBe(SignatureLevel.QES);
    });
  });

  // ---------------------------------------------------------------------------
  // Document-level recipient management with signature levels
  // ---------------------------------------------------------------------------
  test.describe('Document recipient create/update with signatureLevel', () => {
    test('should create document recipient with AES level', async ({ request }) => {
      const doc = await seedBlankDocument(userA, teamA.id);
      const documentId = mapSecondaryIdToDocumentId(doc.secondaryId);

      const res = await request.post(`${baseUrl}/document/recipient/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: {
          documentId,
          recipient: {
            email: userB.email,
            name: 'AES Recipient',
            role: RecipientRole.SIGNER,
            signatureLevel: SignatureLevel.AES,
          },
        },
      });

      expect(res.ok()).toBeTruthy();
      const body = await res.json();
      expect(body.signatureLevel).toBe(SignatureLevel.AES);

      const dbRecipient = await prisma.recipient.findFirst({
        where: { id: body.id },
      });
      expect(dbRecipient?.signatureLevel).toBe(SignatureLevel.AES);
    });

    test('should update document recipient signature level from SES to QES', async ({
      request,
    }) => {
      const doc = await seedBlankDocument(userA, teamA.id);
      const documentId = mapSecondaryIdToDocumentId(doc.secondaryId);

      // Create with SES
      const createRes = await request.post(`${baseUrl}/document/recipient/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: {
          documentId,
          recipient: {
            email: userB.email,
            name: 'Recipient',
            role: RecipientRole.SIGNER,
            signatureLevel: SignatureLevel.SES,
          },
        },
      });
      expect(createRes.ok()).toBeTruthy();
      const created = await createRes.json();

      // Update to QES
      const updateRes = await request.post(`${baseUrl}/document/recipient/update`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: {
          documentId,
          recipient: {
            id: created.id,
            signatureLevel: SignatureLevel.QES,
          },
        },
      });

      expect(updateRes.ok()).toBeTruthy();
      const updated = await updateRes.json();
      expect(updated.signatureLevel).toBe(SignatureLevel.QES);

      const dbRecipient = await prisma.recipient.findFirst({
        where: { id: created.id },
      });
      expect(dbRecipient?.signatureLevel).toBe(SignatureLevel.QES);
    });
  });

  // ---------------------------------------------------------------------------
  // Signature level is visible in the document/envelope response
  // ---------------------------------------------------------------------------
  test.describe('Signature level exposed in get responses', () => {
    test('should expose signatureLevel in get-envelope response', async ({ request }) => {
      const formData = new FormData();
      formData.append('payload', JSON.stringify({ type: 'DOCUMENT', title: 'Get Level Test' }));
      formData.append(
        'files',
        new File(
          [fs.readFileSync(path.join(__dirname, '../../../../../assets/example.pdf'))],
          'example.pdf',
          { type: 'application/pdf' },
        ),
      );

      const createRes = await request.post(`${baseUrl}/envelope/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        multipart: formData,
      });
      const envelope = await createRes.json();

      await request.post(`${baseUrl}/envelope/recipient/create-many`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: {
          envelopeId: envelope.id,
          data: [
            {
              email: userB.email,
              name: 'QES User',
              role: RecipientRole.SIGNER,
              signatureLevel: SignatureLevel.QES,
            },
          ],
        },
      });

      const getRes = await request.get(`${baseUrl}/envelope/${envelope.id}`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });

      expect(getRes.ok()).toBeTruthy();
      const getBody = await getRes.json();
      expect(getBody.recipients).toHaveLength(1);
      expect(getBody.recipients[0].signatureLevel).toBe(SignatureLevel.QES);
    });

    test('should expose signatureLevel in get-document response', async ({ request }) => {
      const doc = await seedBlankDocument(userA, teamA.id);
      const documentId = mapSecondaryIdToDocumentId(doc.secondaryId);

      await request.post(`${baseUrl}/document/recipient/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: {
          documentId,
          recipient: {
            email: userB.email,
            name: 'AES User',
            role: RecipientRole.SIGNER,
            signatureLevel: SignatureLevel.AES,
          },
        },
      });

      const getRes = await request.get(`${baseUrl}/document/${documentId}`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });

      expect(getRes.ok()).toBeTruthy();
      const getBody = await getRes.json();
      expect(getBody.recipients).toHaveLength(1);
      expect(getBody.recipients[0].signatureLevel).toBe(SignatureLevel.AES);
    });
  });

  // ---------------------------------------------------------------------------
  // Invalid signature level value is rejected
  // ---------------------------------------------------------------------------
  test.describe('Invalid signature level validation', () => {
    test('should reject an invalid signatureLevel value', async ({ request }) => {
      const formData = new FormData();
      formData.append('payload', JSON.stringify({ type: 'DOCUMENT', title: 'Invalid Level' }));
      formData.append(
        'files',
        new File(
          [fs.readFileSync(path.join(__dirname, '../../../../../assets/example.pdf'))],
          'example.pdf',
          { type: 'application/pdf' },
        ),
      );

      const createRes = await request.post(`${baseUrl}/envelope/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        multipart: formData,
      });
      const envelope = await createRes.json();

      const res = await request.post(`${baseUrl}/envelope/recipient/create-many`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: {
          envelopeId: envelope.id,
          data: [
            {
              email: userB.email,
              name: 'Bad Level',
              role: RecipientRole.SIGNER,
              signatureLevel: 'EU_EIDAS_INVALID',
            },
          ],
        },
      });

      expect(res.ok()).toBeFalsy();
      expect(res.status()).toBe(400);
    });
  });
});
