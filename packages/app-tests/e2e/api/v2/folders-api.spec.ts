import { expect, test } from '@playwright/test';
import type { Team, User } from '@prisma/client';

import { NEXT_PUBLIC_WEBAPP_URL } from '@documenso/lib/constants/app';
import { createApiToken } from '@documenso/lib/server-only/public-api/create-api-token';
import { prisma } from '@documenso/prisma';
import { FolderType } from '@documenso/prisma/client';
import { seedBlankFolder } from '@documenso/prisma/seed/folders';
import { seedUser } from '@documenso/prisma/seed/users';

const WEBAPP_BASE_URL = NEXT_PUBLIC_WEBAPP_URL();
const baseUrl = `${WEBAPP_BASE_URL}/api/v2-beta`;

test.describe.configure({
  mode: 'parallel',
});

test.describe('API V2 Folders', () => {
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

  test.describe('Find folders endpoint', () => {
    test('should return folders scoped to the authenticated user', async ({ request }) => {
      await seedBlankFolder(userA, teamA.id);
      await seedBlankFolder(userB, teamB.id);

      const res = await request.get(`${baseUrl}/folder`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });

      expect(res.ok()).toBeTruthy();
      expect(res.status()).toBe(200);

      const body = await res.json();

      expect(body.data.length).toBeGreaterThan(0);
      expect(body.data.every((f: { userId: number }) => f.userId === userA.id)).toBe(true);
    });

    test('should not return folders belonging to another user', async ({ request }) => {
      await seedBlankFolder(userA, teamA.id);

      const res = await request.get(`${baseUrl}/folder`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });

      expect(res.ok()).toBeTruthy();

      const body = await res.json();

      expect(body.data.every((f: { userId: number }) => f.userId !== userA.id)).toBe(true);
    });

    test('should reject request without authorization', async ({ request }) => {
      const res = await request.get(`${baseUrl}/folder`);

      expect(res.ok()).toBeFalsy();
      expect(res.status()).toBe(401);
    });
  });

  test.describe('Create folder endpoint', () => {
    test('should create a folder at root level', async ({ request }) => {
      const res = await request.post(`${baseUrl}/folder/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { name: 'My New Folder', type: FolderType.DOCUMENT },
      });

      expect(res.ok()).toBeTruthy();
      expect(res.status()).toBe(200);

      const body = await res.json();

      expect(body.name).toBe('My New Folder');
      expect(body.userId).toBe(userA.id);
      expect(body.parentId).toBeNull();

      const folder = await prisma.folder.findUnique({ where: { id: body.id } });

      expect(folder).not.toBeNull();
    });

    test('should create a folder inside a parent folder', async ({ request }) => {
      const parent = await seedBlankFolder(userA, teamA.id);

      const res = await request.post(`${baseUrl}/folder/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { name: 'Child Folder', parentId: parent.id, type: FolderType.DOCUMENT },
      });

      expect(res.ok()).toBeTruthy();
      expect(res.status()).toBe(200);

      const body = await res.json();

      expect(body.parentId).toBe(parent.id);
    });

    test('should reject creating a folder inside another user parent folder', async ({
      request,
    }) => {
      const parent = await seedBlankFolder(userA, teamA.id);

      const res = await request.post(`${baseUrl}/folder/create`, {
        headers: { Authorization: `Bearer ${tokenB}` },
        data: { name: 'Hijacked Child', parentId: parent.id, type: FolderType.DOCUMENT },
      });

      expect(res.ok()).toBeFalsy();
    });

    test('should fail with missing name', async ({ request }) => {
      const res = await request.post(`${baseUrl}/folder/create`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { type: FolderType.DOCUMENT },
      });

      expect(res.ok()).toBeFalsy();
      expect(res.status()).toBe(400);
    });
  });

  test.describe('Update folder endpoint', () => {
    test('should rename a folder', async ({ request }) => {
      const folder = await seedBlankFolder(userA, teamA.id);

      const res = await request.post(`${baseUrl}/folder/update`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { folderId: folder.id, data: { name: 'Renamed Folder' } },
      });

      expect(res.ok()).toBeTruthy();
      expect(res.status()).toBe(200);

      const updated = await prisma.folder.findUnique({ where: { id: folder.id } });

      expect(updated?.name).toBe('Renamed Folder');
    });

    test('should reject rename of another user folder', async ({ request }) => {
      const folder = await seedBlankFolder(userA, teamA.id);

      const res = await request.post(`${baseUrl}/folder/update`, {
        headers: { Authorization: `Bearer ${tokenB}` },
        data: { folderId: folder.id, data: { name: 'Hijacked Name' } },
      });

      expect(res.ok()).toBeFalsy();
    });

    test('should move a folder into another folder', async ({ request }) => {
      const target = await seedBlankFolder(userA, teamA.id);
      const folder = await seedBlankFolder(userA, teamA.id);

      const res = await request.post(`${baseUrl}/folder/update`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { folderId: folder.id, data: { parentId: target.id } },
      });

      expect(res.ok()).toBeTruthy();

      const updated = await prisma.folder.findUnique({ where: { id: folder.id } });

      expect(updated?.parentId).toBe(target.id);
    });
  });

  test.describe('Delete folder endpoint', () => {
    test('should delete a folder', async ({ request }) => {
      const folder = await seedBlankFolder(userA, teamA.id);

      const res = await request.post(`${baseUrl}/folder/delete`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { folderId: folder.id },
      });

      expect(res.ok()).toBeTruthy();
      expect(res.status()).toBe(200);

      const deleted = await prisma.folder.findUnique({ where: { id: folder.id } });

      expect(deleted).toBeNull();
    });

    test('should reject deletion of another user folder', async ({ request }) => {
      const folder = await seedBlankFolder(userA, teamA.id);

      const res = await request.post(`${baseUrl}/folder/delete`, {
        headers: { Authorization: `Bearer ${tokenB}` },
        data: { folderId: folder.id },
      });

      expect(res.ok()).toBeFalsy();
    });
  });
});
