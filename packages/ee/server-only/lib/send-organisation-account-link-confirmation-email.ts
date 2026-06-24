import { createElement } from 'react';

import { msg } from '@lingui/core/macro';
import crypto from 'crypto';
import { DateTime } from 'luxon';

import { mailer } from '@documenso/email/mailer';
import { OrganisationAccountLinkConfirmationTemplate } from '@documenso/email/templates/organisation-account-link-confirmation';
import { getI18nInstance } from '@documenso/lib/client-only/providers/i18n-server';
import { NEXT_PUBLIC_WEBAPP_URL } from '@documenso/lib/constants/app';
import { DOCUMENSO_INTERNAL_EMAIL } from '@documenso/lib/constants/email';
import { ORGANISATION_ACCOUNT_LINK_VERIFICATION_TOKEN_IDENTIFIER } from '@documenso/lib/constants/organisations';
import { AppError, AppErrorCode } from '@documenso/lib/errors/app-error';
import { getEmailContext } from '@documenso/lib/server-only/email/get-email-context';
import type { TOrganisationAccountLinkMetadata } from '@documenso/lib/types/organisation';
import { formatOrganisationAccountLinkPath } from '@documenso/lib/utils/organisation-authentication-portal';
import { renderEmailWithI18N } from '@documenso/lib/utils/render-email-with-i18n';
import { prisma } from '@documenso/prisma';

const RESEND_COOLDOWN_MINUTES = 5;

export type CreateOrganisationAccountLinkTokenResult = {
  token: string;
  resendAvailableAt: Date;
  reused: boolean;
};

// Mint (or reuse, within the cooldown window) a VerificationToken for the
// organisation account-link flow. Splitting this out from the email helper
// lets the OIDC callback skip the email entirely and redirect the user
// in-app to the confirmation dialog with the token in the URL.
export const createOrganisationAccountLinkToken = async ({
  type,
  userId,
  organisationId,
  oauthConfig,
}: TOrganisationAccountLinkMetadata): Promise<CreateOrganisationAccountLinkTokenResult> => {
  const user = await prisma.user.findFirst({
    where: {
      id: userId,
    },
    include: {
      verificationTokens: {
        where: {
          identifier: ORGANISATION_ACCOUNT_LINK_VERIFICATION_TOKEN_IDENTIFIER,
        },
        orderBy: {
          createdAt: 'desc',
        },
        take: 1,
      },
    },
  });

  if (!user) {
    throw new AppError(AppErrorCode.NOT_FOUND, {
      message: 'User not found',
    });
  }

  const [previousVerificationToken] = user.verificationTokens;

  // Within cooldown — reuse the still-valid token so the caller always has
  // a usable URL to redirect to. The cooldown only suppresses a duplicate
  // email send.
  if (
    previousVerificationToken?.createdAt &&
    DateTime.fromJSDate(previousVerificationToken.createdAt).diffNow('minutes').minutes >
      -RESEND_COOLDOWN_MINUTES
  ) {
    return {
      token: previousVerificationToken.token,
      resendAvailableAt: DateTime.fromJSDate(previousVerificationToken.createdAt)
        .plus({ minutes: RESEND_COOLDOWN_MINUTES })
        .toJSDate(),
      reused: true,
    };
  }

  const token = crypto.randomBytes(20).toString('hex');

  const createdToken = await prisma.verificationToken.create({
    data: {
      identifier: ORGANISATION_ACCOUNT_LINK_VERIFICATION_TOKEN_IDENTIFIER,
      token,
      expires: DateTime.now().plus({ minutes: 30 }).toJSDate(),
      metadata: {
        type,
        userId,
        organisationId,
        oauthConfig,
      } satisfies TOrganisationAccountLinkMetadata,
      userId,
    },
  });

  return {
    token: createdToken.token,
    resendAvailableAt: DateTime.fromJSDate(createdToken.createdAt)
      .plus({ minutes: RESEND_COOLDOWN_MINUTES })
      .toJSDate(),
    reused: false,
  };
};

export type SendOrganisationAccountLinkConfirmationEmailProps = TOrganisationAccountLinkMetadata & {
  organisationName: string;
};

export const sendOrganisationAccountLinkConfirmationEmail = async ({
  type,
  userId,
  organisationId,
  organisationName,
  oauthConfig,
}: SendOrganisationAccountLinkConfirmationEmailProps) => {
  const { token, resendAvailableAt, reused } = await createOrganisationAccountLinkToken({
    type,
    userId,
    organisationId,
    oauthConfig,
  });

  // Reused a still-valid token: surface the cooldown to the caller but
  // don't send a duplicate email.
  if (reused) {
    return { resendAvailableAt };
  }

  const user = await prisma.user.findFirstOrThrow({
    where: { id: userId },
    select: { email: true, name: true },
  });

  const { emailLanguage } = await getEmailContext({
    emailType: 'INTERNAL',
    source: {
      type: 'organisation',
      organisationId,
    },
    meta: null,
  });

  const assetBaseUrl = NEXT_PUBLIC_WEBAPP_URL() || 'http://localhost:3000';
  const confirmationLink = `${assetBaseUrl}${formatOrganisationAccountLinkPath(token)}`;

  const confirmationTemplate = createElement(OrganisationAccountLinkConfirmationTemplate, {
    type,
    assetBaseUrl,
    confirmationLink,
    organisationName,
  });

  const [html, text] = await Promise.all([
    renderEmailWithI18N(confirmationTemplate, { lang: emailLanguage }),
    renderEmailWithI18N(confirmationTemplate, { lang: emailLanguage, plainText: true }),
  ]);

  const i18n = await getI18nInstance(emailLanguage);

  await mailer.sendMail({
    to: {
      address: user.email,
      name: user.name || '',
    },
    from: DOCUMENSO_INTERNAL_EMAIL,
    subject:
      type === 'create'
        ? i18n._(msg`Account creation request`)
        : i18n._(msg`Account linking request`),
    html,
    text,
  });

  return { resendAvailableAt };
};
