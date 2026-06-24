import { expect, test } from '@playwright/test';
import type { Team, User } from '@prisma/client';
import fs from 'node:fs';
import path from 'node:path';

import { NEXT_PUBLIC_WEBAPP_URL } from '@documenso/lib/constants/app';
import { createApiToken } from '@documenso/lib/server-only/public-api/create-api-token';
import { mapSecondaryIdToTemplateId } from '@documenso/lib/utils/envelope';
import { prisma } from '@documenso/prisma';
import { seedBlankTemplate, seedTemplate } from '@documenso/prisma/seed/templates';
import { seedUser } from '@documenso/prisma/seed/users';

const WEBAPP_BASE_URL = NEXT_PUBLIC_WEBAPP_URL();
const baseUrl = `${WEBAPP_BASE_URL}/api/v2-beta`;

test.describe.configure({
  mode: 'parallel',
});

test.describe('API V2 Templates', () => {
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

  test.describe('Find templates endpoint', () => {
    test('should return templates scoped to the authenticated user', async ({ request }) => {
      await seedBlankTemplate(userA, teamA.id);
      await seedBlankTemplate(userB, teamB.id);

      const res = await request.get(`${baseUrl}/template`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });

      expect(res.ok()).toBeTruthy();
      expect(res.status()).toBe(200);

      const body = await res.json();

      expect(body.data.length).toBeGreaterThan(0);
      expect(body.data.every((t: { userId: number }) => t.userId === userA.id)).toBe(true);
    });

    test('should not return templates belonging to another user', async ({ request }) => {
      await seedBlankTemplate(userA, teamA.id);

      const res = await request.get(`${baseUrl}/template`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });

      expect(res.ok()).toBeTruthy();

      const body = await res.json();

      expect(body.data.every((t: { userId: number }) => t.userId !== userA.id)).toBe(true);
    });

    test('should reject request without authorization', async ({ request }) => {
      const res = await request.get(`${baseUrl}/template`);

      expect(res.ok()).toBeFalsy();
      expect(res.status()).toBe(401);
    });
  });

  test.describe('Get template endpoint', () => {
    test('should return a template owned by the authenticated user', async ({ request }) => {
      const template = await seedBlankTemplate(userA, teamA.id);
      const templateId = mapSecondaryIdToTemplateId(template.secondaryId);

      const res = await request.get(`${baseUrl}/template/${templateId}`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });

      expect(res.ok()).toBeTruthy();
      expect(res.status()).toBe(200);

      const body = await res.json();

      expect(body.id).toBe(templateId);
    });

    test('should return 404 for a template owned by another user', async ({ request }) => {
      const template = await seedBlankTemplate(userA, teamA.id);
      const templateId = mapSecondaryIdToTemplateId(template.secondaryId);

      const res = await request.get(`${baseUrl}/template/${templateId}`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });

      expect(res.ok()).toBeFalsy();
      expect(res.status()).toBe(404);
    });

    test('should return 404 for a non-existent template', async ({ request }) => {
      const res = await request.get(`${baseUrl}/template/999999999`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });

      expect(res.ok()).toBeFalsy();
      expect(res.status()).toBe(404);
    });
  });

  test.describe('Get-many templates endpoint', () => {
    test('should return multiple templates by IDs', async ({ request }) => {
      const templateA = await seedBlankTemplate(userA, teamA.id);
      const templateB = await seedBlankTemplate(userA, teamA.id);
      const idA = mapSecondaryIdToTemplateId(templateA.secondaryId);
      const idB = mapSecondaryIdToTemplateId(templateB.secondaryId);

      const res = await request.post(`${baseUrl}/template/get-many`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { templateIds: [idA, idB] },
      });

      expect(res.ok()).toBeTruthy();
      expect(res.status()).toBe(200);

      const body = await res.json();

      expect(body.data.length).toBe(2);

      const ids = body.data.map((t: { id: number }) => t.id);

      expect(ids).toContain(idA);
      expect(ids).toContain(idB);
    });

    test('should not return templates belonging to another user', async ({ request }) => {
      const template = await seedBlankTemplate(userA, teamA.id);
      const templateId = mapSecondaryIdToTemplateId(template.secondaryId);

      const res = await request.post(`${baseUrl}/template/get-many`, {
        headers: { Authorization: `Bearer ${tokenB}` },
        data: { templateIds: [templateId] },
      });

      expect(res.ok()).toBeTruthy();

      const body = await res.json();

      expect(body.data.length).toBe(0);
    });

    test('should fail with empty templateIds array', async ({ request }) => {
      const res = await request.post(`${baseUrl}/template/get-many`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { templateIds: [] },
      });

      expect(res.ok()).toBeFalsy();
      expect(res.status()).toBe(400);
    });
  });

  test.describe('Update template endpoint', () => {
    test('should update template title', async ({ request }) => {
      const template = await seedBlankTemplate(userA, teamA.id);
      const templateId = mapSecondaryIdToTemplateId(template.secondaryId);
      const newTitle = 'Updated Template Title';

      const res = await request.post(`${baseUrl}/template/update`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { templateId, data: { title: newTitle } },
      });

      expect(res.ok()).toBeTruthy();
      expect(res.status()).toBe(200);

      const updated = await prisma.envelope.findUnique({ where: { id: template.id } });

      expect(updated?.title).toBe(newTitle);
    });

    test('should reject update of another user template', async ({ request }) => {
      const template = await seedBlankTemplate(userA, teamA.id);
      const templateId = mapSecondaryIdToTemplateId(template.secondaryId);

      const res = await request.post(`${baseUrl}/template/update`, {
        headers: { Authorization: `Bearer ${tokenB}` },
        data: { templateId, data: { title: 'Hijacked Title' } },
      });

      expect(res.ok()).toBeFalsy();
    });
  });

  test.describe('Duplicate template endpoint', () => {
    test('should duplicate a template and return the new template', async ({ request }) => {
      const template = await seedBlankTemplate(userA, teamA.id);
      const templateId = mapSecondaryIdToTemplateId(template.secondaryId);

      const res = await request.post(`${baseUrl}/template/duplicate`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { templateId },
      });

      expect(res.ok()).toBeTruthy();
      expect(res.status()).toBe(200);

      const body = await res.json();

      expect(body.id).toBeDefined();
      expect(body.id).not.toBe(templateId);
    });

    test('should reject duplication of another user template', async ({ request }) => {
      const template = await seedBlankTemplate(userA, teamA.id);
      const templateId = mapSecondaryIdToTemplateId(template.secondaryId);

      const res = await request.post(`${baseUrl}/template/duplicate`, {
        headers: { Authorization: `Bearer ${tokenB}` },
        data: { templateId },
      });

      expect(res.ok()).toBeFalsy();
    });
  });

  test.describe('Delete template endpoint', () => {
    test('should delete a template', async ({ request }) => {
      const template = await seedBlankTemplate(userA, teamA.id);
      const templateId = mapSecondaryIdToTemplateId(template.secondaryId);

      const res = await request.post(`${baseUrl}/template/delete`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { templateId },
      });

      expect(res.ok()).toBeTruthy();
      expect(res.status()).toBe(200);

      const deleted = await prisma.envelope.findUnique({ where: { id: template.id } });

      expect(deleted?.deletedAt).not.toBeNull();
    });

    test('should reject deletion of another user template', async ({ request }) => {
      const template = await seedBlankTemplate(userA, teamA.id);
      const templateId = mapSecondaryIdToTemplateId(template.secondaryId);

      const res = await request.post(`${baseUrl}/template/delete`, {
        headers: { Authorization: `Bearer ${tokenB}` },
        data: { templateId },
      });

      expect(res.ok()).toBeFalsy();
    });
  });

  test.describe('Use template endpoint', () => {
    test('should create a document from a template', async ({ request }) => {
      const template = await seedTemplate({
        userId: userA.id,
        teamId: teamA.id,
      });
      const templateId = mapSecondaryIdToTemplateId(template.secondaryId);

      const recipient = template.recipients[0];

      const res = await request.post(`${baseUrl}/template/use`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: {
          templateId,
          recipients: [
            {
              id: recipient.id,
              email: 'signer@example.com',
              name: 'Test Signer',
            },
          ],
        },
      });

      expect(res.ok()).toBeTruthy();
      expect(res.status()).toBe(200);

      const body = await res.json();

      expect(body.id).toBeDefined();
    });

    test('should reject use of another user template', async ({ request }) => {
      const template = await seedTemplate({
        userId: userA.id,
        teamId: teamA.id,
      });
      const templateId = mapSecondaryIdToTemplateId(template.secondaryId);

      const recipient = template.recipients[0];

      const res = await request.post(`${baseUrl}/template/use`, {
        headers: { Authorization: `Bearer ${tokenB}` },
        data: {
          templateId,
          recipients: [
            {
              id: recipient.id,
              email: 'signer@example.com',
              name: 'Test Signer',
            },
          ],
        },
      });

      expect(res.ok()).toBeFalsy();
    });
  });

  test.describe('Create template endpoint', () => {
    const examplePdf = fs.readFileSync(path.join(__dirname, '../../../../../assets/example.pdf'));

    test('should create a template from a PDF file', async ({ request }) => {
      const payload = { title: 'Test Template Created via API' };

      const formData = new FormData();
      formData.append('payload', JSON.stringify(payload));
      formData.append('file', new File([examplePdf], 'example.pdf', { type: 'application/pdf' }));

      const res = await request.post(`${baseUrl}/template/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        multipart: formData,
      });

      expect(res.ok()).toBeTruthy();
      expect(res.status()).toBe(200);

      const body = await res.json();

      expect(body.id).toBeDefined();
      expect(typeof body.id).toBe('number');

      const template = await prisma.envelope.findUnique({ where: { id: body.envelopeId } });

      expect(template?.title).toBe('Test Template Created via API');
      expect(template?.userId).toBe(userA.id);
    });

    test('should fail when no file is provided', async ({ request }) => {
      const formData = new FormData();
      formData.append('payload', JSON.stringify({ title: 'No File' }));

      const res = await request.post(`${baseUrl}/template/create`, {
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

      const res = await request.post(`${baseUrl}/template/create`, {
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

      const res = await request.post(`${baseUrl}/template/create`, {
        multipart: formData,
      });

      expect(res.ok()).toBeFalsy();
      expect(res.status()).toBe(401);
    });
  });

  test.describe('Template direct link endpoints', () => {
    test('should create a direct link for a template', async ({ request }) => {
      const template = await seedBlankTemplate(userA, teamA.id);
      const templateId = mapSecondaryIdToTemplateId(template.secondaryId);

      const res = await request.post(`${baseUrl}/template/direct/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { templateId },
      });

      expect(res.ok()).toBeTruthy();
      expect(res.status()).toBe(200);

      const body = await res.json();

      expect(body.token).toBeDefined();
      expect(body.enabled).toBe(true);
    });

    test('should toggle a direct link enabled state', async ({ request }) => {
      const template = await seedBlankTemplate(userA, teamA.id);
      const templateId = mapSecondaryIdToTemplateId(template.secondaryId);

      // Create direct link first
      await request.post(`${baseUrl}/template/direct/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { templateId },
      });

      const toggleRes = await request.post(`${baseUrl}/template/direct/toggle`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { templateId, enabled: false },
      });

      expect(toggleRes.ok()).toBeTruthy();
      expect(toggleRes.status()).toBe(200);

      const body = await toggleRes.json();

      expect(body.enabled).toBe(false);
    });

    test('should delete a direct link', async ({ request }) => {
      const template = await seedBlankTemplate(userA, teamA.id);
      const templateId = mapSecondaryIdToTemplateId(template.secondaryId);

      // Create direct link first
      await request.post(`${baseUrl}/template/direct/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { templateId },
      });

      const deleteRes = await request.post(`${baseUrl}/template/direct/delete`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { templateId },
      });

      expect(deleteRes.ok()).toBeTruthy();
      expect(deleteRes.status()).toBe(200);

      const directLink = await prisma.templateDirectLink.findFirst({
        where: { envelopeId: template.id },
      });

      expect(directLink).toBeNull();
    });

    test('should reject creating a direct link for another user template', async ({ request }) => {
      const template = await seedBlankTemplate(userA, teamA.id);
      const templateId = mapSecondaryIdToTemplateId(template.secondaryId);

      const res = await request.post(`${baseUrl}/template/direct/create`, {
        headers: { Authorization: `Bearer ${tokenB}` },
        data: { templateId },
      });

      expect(res.ok()).toBeFalsy();
    });
  });
});
