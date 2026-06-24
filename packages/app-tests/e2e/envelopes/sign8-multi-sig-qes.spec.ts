/**
 * Multi-Sig QES E2E Test — self-contained.
 *
 * Duplicates a template envelope with correct IDs, registers fresh Sign8 accounts,
 * and completes both signing flows automatically.
 *
 * Usage:
 *   cd packages/app-tests && npx playwright test e2e/envelopes/sign8-multi-sig-qes.spec.ts --project=ui
 *
 * Or ask Claude: "Fahr den sign8-multi-sig-qes Test"
 */
import { expect, test } from '@playwright/test';
import { SignatureLevel } from '@prisma/client';
import { nanoid } from 'nanoid';

import { prefixedId } from '@documenso/lib/universal/id';
import { mapDocumentIdToSecondaryId } from '@documenso/lib/utils/envelope';
import { prisma } from '@documenso/prisma';

import { setupVirtualAuthenticator } from '../fixtures/webauthn';

const BASE_URL = 'http://135.225.105.52:3000';
const TEMPLATE_ENVELOPE_ID = 'envelope_xkfvivbrnvceydfk';

test('multi-sig: two QES signers via Sign8', async ({ page }) => {
  test.setTimeout(600_000);

  // ═══ Duplicate envelope ═══
  const { signerUrls, recipientIds } = await duplicateEnvelope();
  console.log('Signer 1:', signerUrls[0]);
  console.log('Signer 2:', signerUrls[1]);

  // ═══ Virtual authenticator ═══
  const auth = await setupVirtualAuthenticator(page);

  console.log('=== SIGNER 1 ===');
  await registerAndSign(page, auth, signerUrls[0], 'S1');
  console.log('=== SIGNER 2 ===');
  await registerAndSign(page, auth, signerUrls[1], 'S2');

  // ═══ Verify ═══
  for (let i = 0; i < recipientIds.length; i++) {
    const r = await prisma.recipient.findUniqueOrThrow({ where: { id: recipientIds[i] } });
    console.log(`Signer ${i + 1}: ${r.signingStatus}`);
    expect(r.signingStatus).toBe('SIGNED');
  }

  console.log('');
  console.log('=== DEBUG PDFs ===');
  console.log(`Signer 1: ${BASE_URL}/api/debug-pdf/${recipientIds[0]}`);
  console.log(`Signer 2: ${BASE_URL}/api/debug-pdf/${recipientIds[1]}`);
  console.log('BOTH SIGNERS DONE!');
});

async function duplicateEnvelope() {
  const template = await prisma.envelope.findFirstOrThrow({
    where: { id: TEMPLATE_ENVELOPE_ID },
    select: {
      userId: true,
      teamId: true,
      title: true,
      internalVersion: true,
      envelopeItems: {
        select: {
          title: true,
          documentData: { select: { initialData: true, type: true } },
        },
        take: 1,
      },
      recipients: {
        select: {
          name: true,
          email: true,
          fields: {
            select: {
              type: true,
              page: true,
              positionX: true,
              positionY: true,
              width: true,
              height: true,
            },
          },
        },
      },
    },
  });

  // Use a unique test secondaryId that won't collide with real documents
  const newDocId = 900000 + Math.floor(Math.random() * 99999);

  const docData = await prisma.documentData.create({
    data: {
      type: template.envelopeItems[0].documentData.type,
      data: template.envelopeItems[0].documentData.initialData,
      initialData: template.envelopeItems[0].documentData.initialData,
    },
  });

  const docMeta = await prisma.documentMeta.create({ data: {} });

  const envelopeId = prefixedId('envelope');
  const envelopeItemId = prefixedId('envelope_item');

  await prisma.envelope.create({
    data: {
      id: envelopeId,
      secondaryId: mapDocumentIdToSecondaryId(newDocId),
      type: 'DOCUMENT',
      status: 'PENDING',
      internalVersion: template.internalVersion,
      source: 'DOCUMENT',
      title: `${template.title} (E2E test)`,
      teamId: template.teamId,
      userId: template.userId,
      documentMetaId: docMeta.id,
      envelopeItems: {
        create: {
          id: envelopeItemId,
          title: template.envelopeItems[0].title,
          documentDataId: docData.id,
          order: 1,
        },
      },
    },
  });

  const signerUrls: string[] = [];
  const recipientIds: number[] = [];

  for (const [i, tmplR] of template.recipients.entries()) {
    const token = nanoid();
    const recipient = await prisma.recipient.create({
      data: {
        email: tmplR.email,
        name: tmplR.name,
        token,
        envelopeId,
        signatureLevel: SignatureLevel.QES,
        signingStatus: 'NOT_SIGNED',
        readStatus: 'OPENED',
        sendStatus: 'SENT',
        signingOrder: i + 1,
        fields: {
          createMany: {
            data: tmplR.fields.map((f) => ({
              type: f.type,
              page: f.page,
              positionX: f.positionX,
              positionY: f.positionY,
              width: f.width,
              height: f.height,
              envelopeId,
              envelopeItemId,
              inserted: false,
              customText: '',
            })),
          },
        },
      },
    });

    signerUrls.push(`${BASE_URL}/sign/${token}`);
    recipientIds.push(recipient.id);
  }

  return { signerUrls, recipientIds };
}

async function registerAndSign(
  page: import('@playwright/test').Page,
  auth: Awaited<ReturnType<typeof setupVirtualAuthenticator>>,
  url: string,
  label: string,
) {
  // Fresh Sign8 account
  await page.context().clearCookies({ domain: '.sign8.eu' });
  await page.context().clearCookies({ domain: 'auth.uat.sign8.eu' });
  await page.goto('https://auth.uat.sign8.eu');
  await page.waitForLoadState('networkidle');
  await page.getByText("I don't have an account yet").click();
  await page.waitForTimeout(500);
  await auth.enableAutoPresence();
  await page.getByText('Register with passkey').click();
  await page.waitForTimeout(3000);
  const regBtn = page.getByRole('button', { name: 'Register' });
  if (await regBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
    await regBtn.click();
    await page.waitForTimeout(3000);
  }
  await auth.disableAutoPresence();
  console.log(`${label}: Sign8 registered`);

  // Signing page
  await page.goto(url);
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(3000);
  await page.screenshot({ path: `/tmp/sign8-e2e-${label}-page.png` });
  console.log(`${label}: Page loaded`);

  // Signature pad → Type → TEST → confirm
  await page.waitForTimeout(2000); // Extra wait for PDF rendering
  await page.getByTestId('signature-pad-dialog-button').click({ timeout: 30_000 });
  await page.waitForTimeout(1000);
  await page.getByRole('tab', { name: /Type|Tippen/i }).click();
  await page.waitForTimeout(500);
  await page.getByTestId('signature-pad-type-input').fill('TEST');
  await page.getByRole('button', { name: /Unterschreiben|Next/i }).click();
  await page.waitForTimeout(2000);
  console.log(`${label}: Signature set`);

  // Navigate to field + click it
  const nextFieldBtn = page.getByRole('button', { name: /Next Field/i });
  if (await nextFieldBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
    await nextFieldBtn.click();
    await page.waitForTimeout(1000);
  }

  await page.mouse.click(1150, 310);
  await page.waitForTimeout(2000);

  let completeBtn = page.getByRole('button', { name: /Complete|Abschließen/i });
  if (!(await completeBtn.isVisible({ timeout: 5000 }).catch(() => false))) {
    const tooltip = page.locator('#field-tooltip');
    if (await tooltip.isVisible({ timeout: 2000 }).catch(() => false)) {
      const box = await tooltip.boundingBox();
      if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await page.waitForTimeout(2000);
    }
  }

  // Complete → Name/Email → Sign
  completeBtn = page.getByRole('button', { name: /Complete|Abschließen/i });
  await expect(completeBtn).toBeVisible({ timeout: 10_000 });
  console.log(`${label}: Clicking Complete`);
  await completeBtn.click();
  await page.waitForTimeout(2000);

  const nameInput = page.locator('input[name="name"]').first();
  const emailInput = page.locator('input[type="email"], input[name="email"]').first();
  if (await nameInput.isVisible({ timeout: 2000 }).catch(() => false)) await nameInput.fill(label);
  if (await emailInput.isVisible({ timeout: 2000 }).catch(() => false))
    await emailInput.fill('e2e@sign8.eu');

  await auth.enableAutoPresence();
  await page.getByRole('button', { name: /^Sign$|^Unterschreiben$/i }).click();
  console.log(`${label}: Sign clicked`);

  // Sign8 → Consent → Nect
  await page.waitForURL(/auth\.uat\.sign8\.eu/, { timeout: 20_000 }).catch(() => null);
  await page.waitForTimeout(3000);

  const consentBtn = page.getByRole('button', { name: /Give Consent/i });
  if (await consentBtn.isVisible({ timeout: 10_000 }).catch(() => false)) {
    await consentBtn.click();
    await page.waitForTimeout(3000);
  }

  const nectOption = page.getByText('Nect');
  if (await nectOption.isVisible({ timeout: 10_000 }).catch(() => false)) {
    await nectOption.click();
    await page.waitForTimeout(500);
    const nectNext = page.getByRole('button', { name: /Next/i });
    if (await nectNext.isVisible({ timeout: 3000 }).catch(() => false)) await nectNext.click();
    for (let i = 0; i < 24; i++) {
      await page.waitForTimeout(5000);
      const u = page.url();
      if (
        u.includes('credential') ||
        u.includes('callback') ||
        (!u.includes('sign8.eu') && !u.includes('nect.com'))
      ) {
        console.log(`${label}: Nect done at ${i}`);
        break;
      }
      if (i % 4 === 0) console.log(`${label}: Nect wait ${i}`);
    }
  }

  // Back
  await auth.disableAutoPresence();
  await page
    .waitForURL((u) => u.toString().includes('/sign/'), { timeout: 60_000 })
    .catch(() => null);
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(10000);
  await page.screenshot({ path: `/tmp/sign8-e2e-${label}-done.png` });
  console.log(`${label}: DONE - ${page.url().substring(0, 80)}`);
}
