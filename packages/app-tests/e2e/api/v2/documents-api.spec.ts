import { expect, test } from '@playwright/test';
import type { Team, User } from '@prisma/client';
import fs from 'node:fs';
import path from 'node:path';

import { NEXT_PUBLIC_WEBAPP_URL } from '@documenso/lib/constants/app';
import { createApiToken } from '@documenso/lib/server-only/public-api/create-api-token';
import { mapSecondaryIdToDocumentId } from '@documenso/lib/utils/envelope';
import { prisma } from '@documenso/prisma';
import {
  seedBlankDocument,
  seedDraftDocument,
  seedPendingDocument,
} from '@documenso/prisma/seed/documents';
import { seedUser } from '@documenso/prisma/seed/users';
import type { TDuplicateDocumentResponse } from '@documenso/trpc/server/document-router/duplicate-document.types';
import type { TFindDocumentsResponse } from '@documenso/trpc/server/document-router/find-documents.types';
import type { TGetDocumentResponse } from '@documenso/trpc/server/document-router/get-document.types';

const WEBAPP_BASE_URL = NEXT_PUBLIC_WEBAPP_URL();
const baseUrl = `${WEBAPP_BASE_URL}/api/v2-beta`;

test.describe.configure({
  mode: 'parallel',
});

test.describe('API V2 Documents', () => {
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

  test.describe('Find documents endpoint', () => {
    test('should return documents scoped to the authenticated user', async ({ request }) => {
      await seedBlankDocument(userA, teamA.id);
      await seedBlankDocument(userB, teamB.id);

      const res = await request.get(`${baseUrl}/document`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });

      expect(res.ok()).toBeTruthy();
      expect(res.status()).toBe(200);

      const body = (await res.json()) as TFindDocumentsResponse;

      expect(body.data.length).toBeGreaterThan(0);
      expect(body.data.every((d) => d.userId === userA.id)).toBe(true);
    });

    test('should not return documents belonging to another user', async ({ request }) => {
      await seedBlankDocument(userA, teamA.id);

      const res = await request.get(`${baseUrl}/document`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });

      expect(res.ok()).toBeTruthy();
      expect(res.status()).toBe(200);

      const body = (await res.json()) as TFindDocumentsResponse;

      expect(body.data.every((d) => d.userId !== userA.id)).toBe(true);
    });

    test('should reject request without authorization', async ({ request }) => {
      const res = await request.get(`${baseUrl}/document`);

      expect(res.ok()).toBeFalsy();
      expect(res.status()).toBe(401);
    });
  });

  test.describe('Get document endpoint', () => {
    test('should return a document owned by the authenticated user', async ({ request }) => {
      const doc = await seedBlankDocument(userA, teamA.id);
      const documentId = mapSecondaryIdToDocumentId(doc.secondaryId);

      const res = await request.get(`${baseUrl}/document/${documentId}`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });

      expect(res.ok()).toBeTruthy();
      expect(res.status()).toBe(200);

      const body = (await res.json()) as TGetDocumentResponse;

      expect(body.id).toBe(documentId);
    });

    test('should return 404 for a document owned by another user', async ({ request }) => {
      const doc = await seedBlankDocument(userA, teamA.id);
      const documentId = mapSecondaryIdToDocumentId(doc.secondaryId);

      const res = await request.get(`${baseUrl}/document/${documentId}`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });

      expect(res.ok()).toBeFalsy();
      expect(res.status()).toBe(404);
    });

    test('should return 404 for a non-existent document', async ({ request }) => {
      const res = await request.get(`${baseUrl}/document/999999999`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });

      expect(res.ok()).toBeFalsy();
      expect(res.status()).toBe(404);
    });
  });

  test.describe('Get-many documents endpoint', () => {
    test('should return multiple documents by IDs', async ({ request }) => {
      const docA = await seedBlankDocument(userA, teamA.id);
      const docB = await seedBlankDocument(userA, teamA.id);
      const idA = mapSecondaryIdToDocumentId(docA.secondaryId);
      const idB = mapSecondaryIdToDocumentId(docB.secondaryId);

      const res = await request.post(`${baseUrl}/document/get-many`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { documentIds: [idA, idB] },
      });

      expect(res.ok()).toBeTruthy();
      expect(res.status()).toBe(200);

      const body = await res.json();

      expect(body.data.length).toBe(2);

      const ids = body.data.map((d: { id: number }) => d.id);

      expect(ids).toContain(idA);
      expect(ids).toContain(idB);
    });

    test('should not return documents belonging to another user', async ({ request }) => {
      const doc = await seedBlankDocument(userA, teamA.id);
      const documentId = mapSecondaryIdToDocumentId(doc.secondaryId);

      const res = await request.post(`${baseUrl}/document/get-many`, {
        headers: { Authorization: `Bearer ${tokenB}` },
        data: { documentIds: [documentId] },
      });

      expect(res.ok()).toBeTruthy();

      const body = await res.json();

      expect(body.data.length).toBe(0);
    });

    test('should fail with empty documentIds array', async ({ request }) => {
      const res = await request.post(`${baseUrl}/document/get-many`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { documentIds: [] },
      });

      expect(res.ok()).toBeFalsy();
      expect(res.status()).toBe(400);
    });
  });

  test.describe('Update document endpoint', () => {
    test('should update document title', async ({ request }) => {
      const doc = await seedBlankDocument(userA, teamA.id);
      const documentId = mapSecondaryIdToDocumentId(doc.secondaryId);
      const newTitle = 'Updated Document Title';

      const res = await request.post(`${baseUrl}/document/update`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { documentId, data: { title: newTitle } },
      });

      expect(res.ok()).toBeTruthy();
      expect(res.status()).toBe(200);

      const updated = await prisma.envelope.findUnique({ where: { id: doc.id } });

      expect(updated?.title).toBe(newTitle);
    });

    test('should reject update of another user document', async ({ request }) => {
      const doc = await seedBlankDocument(userA, teamA.id);
      const documentId = mapSecondaryIdToDocumentId(doc.secondaryId);

      const res = await request.post(`${baseUrl}/document/update`, {
        headers: { Authorization: `Bearer ${tokenB}` },
        data: { documentId, data: { title: 'Hijacked Title' } },
      });

      expect(res.ok()).toBeFalsy();
    });
  });

  test.describe('Duplicate document endpoint', () => {
    test('should duplicate a document and return the new document ID', async ({ request }) => {
      const doc = await seedBlankDocument(userA, teamA.id);
      const documentId = mapSecondaryIdToDocumentId(doc.secondaryId);

      const res = await request.post(`${baseUrl}/document/duplicate`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { documentId },
      });

      expect(res.ok()).toBeTruthy();
      expect(res.status()).toBe(200);

      const body = (await res.json()) as TDuplicateDocumentResponse;

      expect(body.documentId).toBeDefined();
      expect(body.documentId).not.toBe(documentId);
    });

    test('should reject duplicate of another user document', async ({ request }) => {
      const doc = await seedBlankDocument(userA, teamA.id);
      const documentId = mapSecondaryIdToDocumentId(doc.secondaryId);

      const res = await request.post(`${baseUrl}/document/duplicate`, {
        headers: { Authorization: `Bearer ${tokenB}` },
        data: { documentId },
      });

      expect(res.ok()).toBeFalsy();
    });
  });

  test.describe('Delete document endpoint', () => {
    test('should soft-delete a document', async ({ request }) => {
      const doc = await seedBlankDocument(userA, teamA.id);
      const documentId = mapSecondaryIdToDocumentId(doc.secondaryId);

      const res = await request.post(`${baseUrl}/document/delete`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { documentId },
      });

      expect(res.ok()).toBeTruthy();
      expect(res.status()).toBe(200);

      const deleted = await prisma.envelope.findUnique({ where: { id: doc.id } });

      expect(deleted?.deletedAt).not.toBeNull();
    });

    test('should reject deletion of another user document', async ({ request }) => {
      const doc = await seedBlankDocument(userA, teamA.id);
      const documentId = mapSecondaryIdToDocumentId(doc.secondaryId);

      const res = await request.post(`${baseUrl}/document/delete`, {
        headers: { Authorization: `Bearer ${tokenB}` },
        data: { documentId },
      });

      expect(res.ok()).toBeFalsy();
    });
  });

  test.describe('Redistribute document endpoint', () => {
    test('should reject redistribution with no recipients', async ({ request }) => {
      const doc = await seedPendingDocument(userA, teamA.id, [userB.email]);
      const documentId = mapSecondaryIdToDocumentId(doc.secondaryId);

      const res = await request.post(`${baseUrl}/document/redistribute`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { documentId, recipients: [] },
      });

      expect(res.ok()).toBeFalsy();
      expect(res.status()).toBe(400);
    });

    test('should reject redistribution for another user document', async ({ request }) => {
      const doc = await seedPendingDocument(userA, teamA.id, [userB.email]);
      const documentId = mapSecondaryIdToDocumentId(doc.secondaryId);

      const recipient = await prisma.recipient.findFirst({
        where: { envelopeId: doc.id },
      });

      const res = await request.post(`${baseUrl}/document/redistribute`, {
        headers: { Authorization: `Bearer ${tokenB}` },
        data: { documentId, recipients: [recipient?.id] },
      });

      expect(res.ok()).toBeFalsy();
    });
  });

  test.describe('Create document endpoint', () => {
    const examplePdf = fs.readFileSync(path.join(__dirname, '../../../../../assets/example.pdf'));

    test('should create a document from a PDF file', async ({ request }) => {
      const payload = { title: 'Test Document Created via API' };

      const formData = new FormData();
      formData.append('payload', JSON.stringify(payload));
      formData.append('file', new File([examplePdf], 'example.pdf', { type: 'application/pdf' }));

      const res = await request.post(`${baseUrl}/document/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        multipart: formData,
      });

      expect(res.ok()).toBeTruthy();
      expect(res.status()).toBe(200);

      const body = await res.json();

      expect(body.id).toBeDefined();
      expect(typeof body.id).toBe('number');

      const doc = await prisma.envelope.findUnique({ where: { id: body.envelopeId } });

      expect(doc?.title).toBe('Test Document Created via API');
      expect(doc?.userId).toBe(userA.id);
    });

    test('should fail when no file is provided', async ({ request }) => {
      const formData = new FormData();
      formData.append('payload', JSON.stringify({ title: 'No File' }));

      const res = await request.post(`${baseUrl}/document/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        multipart: formData,
      });

      expect(res.ok()).toBeFalsy();
      expect(res.status()).toBe(400);
    });

    test('should fail when no title is provided', async ({ request }) => {
      const formData = new FormData();
      formData.append('payload', JSON.stringify({}));
      formData.append('file', new File([examplePdf], 'example.pdf', { type: 'application/pdf' }));

      const res = await request.post(`${baseUrl}/document/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        multipart: formData,
      });

      expect(res.ok()).toBeFalsy();
      expect(res.status()).toBe(400);
    });

    test('should reject without authorization', async ({ request }) => {
      const formData = new FormData();
      formData.append('payload', JSON.stringify({ title: 'Unauthorized' }));
      formData.append('file', new File([examplePdf], 'example.pdf', { type: 'application/pdf' }));

      const res = await request.post(`${baseUrl}/document/create`, {
        multipart: formData,
      });

      expect(res.ok()).toBeFalsy();
      expect(res.status()).toBe(401);
    });
  });

  test.describe('Distribute document endpoint', () => {
    test('should distribute a draft document to recipients', async ({ request }) => {
      // Create a document with an APPROVER recipient via the API.
      // APPROVER recipients do not require a SIGNATURE field, so distribution succeeds.
      const examplePdf = fs.readFileSync(path.join(__dirname, '../../../../../assets/example.pdf'));

      const payload = {
        title: 'Document To Distribute',
        recipients: [{ email: userB.email, name: 'Recipient B', role: 'APPROVER' }],
      };

      const formData = new FormData();
      formData.append('payload', JSON.stringify(payload));
      formData.append('file', new File([examplePdf], 'example.pdf', { type: 'application/pdf' }));

      const createRes = await request.post(`${baseUrl}/document/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        multipart: formData,
      });

      expect(createRes.ok()).toBeTruthy();
      const { id: documentId } = await createRes.json();

      const res = await request.post(`${baseUrl}/document/distribute`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { documentId },
      });

      expect(res.ok()).toBeTruthy();
      expect(res.status()).toBe(200);

      const body = await res.json();
      expect(body.status).toBe('PENDING');
    });

    test('should reject distributing another user document', async ({ request }) => {
      const doc = await seedDraftDocument(userA, teamA.id, [userB.email]);
      const documentId = mapSecondaryIdToDocumentId(doc.secondaryId);

      const res = await request.post(`${baseUrl}/document/distribute`, {
        headers: { Authorization: `Bearer ${tokenB}` },
        data: { documentId },
      });

      expect(res.ok()).toBeFalsy();
    });
  });

  test.describe('Document attachment endpoints', () => {
    test('should create an attachment for a document', async ({ request }) => {
      const doc = await seedBlankDocument(userA, teamA.id);
      const documentId = mapSecondaryIdToDocumentId(doc.secondaryId);

      const res = await request.post(`${baseUrl}/document/attachment/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: {
          documentId,
          data: { label: 'Terms of Service', data: 'https://example.com/tos.pdf' },
        },
      });

      expect(res.ok()).toBeTruthy();
      expect(res.status()).toBe(200);

      const body = await res.json();

      expect(body.id).toBeDefined();
    });

    test('should find attachments for a document', async ({ request }) => {
      const doc = await seedBlankDocument(userA, teamA.id);
      const documentId = mapSecondaryIdToDocumentId(doc.secondaryId);

      // Create one first
      await request.post(`${baseUrl}/document/attachment/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: {
          documentId,
          data: { label: 'Attachment', data: 'https://example.com/file.pdf' },
        },
      });

      const res = await request.get(
        `${baseUrl}/document/attachment/find?documentId=${documentId}`,
        {
          headers: { Authorization: `Bearer ${tokenA}` },
        },
      );

      expect(res.ok()).toBeTruthy();
      expect(res.status()).toBe(200);

      const body = await res.json();

      expect(Array.isArray(body.data)).toBe(true);
      expect(body.data.length).toBeGreaterThan(0);
    });

    test('should update an attachment label and URL', async ({ request }) => {
      const doc = await seedBlankDocument(userA, teamA.id);
      const documentId = mapSecondaryIdToDocumentId(doc.secondaryId);

      const createRes = await request.post(`${baseUrl}/document/attachment/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: {
          documentId,
          data: { label: 'Old Label', data: 'https://example.com/old.pdf' },
        },
      });

      const { id } = await createRes.json();

      const updateRes = await request.post(`${baseUrl}/document/attachment/update`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { id, data: { label: 'New Label', data: 'https://example.com/new.pdf' } },
      });

      expect(updateRes.ok()).toBeTruthy();
      expect(updateRes.status()).toBe(200);
    });

    test('should delete an attachment', async ({ request }) => {
      const doc = await seedBlankDocument(userA, teamA.id);
      const documentId = mapSecondaryIdToDocumentId(doc.secondaryId);

      const createRes = await request.post(`${baseUrl}/document/attachment/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: {
          documentId,
          data: { label: 'To Delete', data: 'https://example.com/delete.pdf' },
        },
      });

      const { id } = await createRes.json();

      const deleteRes = await request.post(`${baseUrl}/document/attachment/delete`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { id },
      });

      expect(deleteRes.ok()).toBeTruthy();
      expect(deleteRes.status()).toBe(200);
    });

    test('should reject creating attachment for another user document', async ({ request }) => {
      const doc = await seedBlankDocument(userA, teamA.id);
      const documentId = mapSecondaryIdToDocumentId(doc.secondaryId);

      const res = await request.post(`${baseUrl}/document/attachment/create`, {
        headers: { Authorization: `Bearer ${tokenB}` },
        data: {
          documentId,
          data: { label: 'Hijacked', data: 'https://example.com/hijack.pdf' },
        },
      });

      expect(res.ok()).toBeFalsy();
    });
  });
});
