import { UserSecurityAuditLogType } from '@prisma/client';
import type { Context } from 'hono';
import { deleteCookie } from 'hono/cookie';

import { createOrganisationAccountLinkToken } from '@documenso/ee/server-only/lib/send-organisation-account-link-confirmation-email';
import { ORGANISATION_USER_ACCOUNT_TYPE } from '@documenso/lib/constants/organisations';
import { AppError } from '@documenso/lib/errors/app-error';
import { addUserToOrganisation } from '@documenso/lib/server-only/organisation/accept-organisation-invitation';
import { onCreateUserHook } from '@documenso/lib/server-only/user/create-user';
import {
  formatOrganisationAccountLinkPath,
  formatOrganisationLoginPath,
} from '@documenso/lib/utils/organisation-authentication-portal';
import { prisma } from '@documenso/prisma';

import { AuthenticationErrorCode } from '../errors/error-codes';
import { onAuthorize } from './authorizer';
import { validateOauth } from './handle-oauth-callback-url';
import { getOrganisationAuthenticationPortalOptions } from './organisation-portal';

type HandleOAuthOrganisationCallbackUrlOptions = {
  c: Context;
  orgUrl: string;
};

export const handleOAuthOrganisationCallbackUrl = async (
  options: HandleOAuthOrganisationCallbackUrlOptions,
) => {
  const { c, orgUrl } = options;

  // Resolve client options up-front so the error branch below can target the
  // right per-org cookies for cleanup.
  const { organisation, clientOptions } = await getOrganisationAuthenticationPortalOptions({
    type: 'url',
    organisationUrl: orgUrl,
  });

  const oidcError = c.req.query('error');

  if (oidcError) {
    // The IdP returned an error instead of an auth code. The state/code-verifier
    // cookies that validateOauth would normally consume are now stale and would
    // block the next attempt; expire them here.
    deleteCookie(c, `${clientOptions.id}_oauth_state`);
    deleteCookie(c, `${clientOptions.id}_code_verifier`);
    deleteCookie(c, `${clientOptions.id}_redirect_path`);

    const target = new URLSearchParams();
    target.set('error', oidcError);
    const oidcErrorDescription = c.req.query('error_description');
    if (oidcErrorDescription) {
      target.set('error_description', oidcErrorDescription);
    }
    return c.redirect(`${formatOrganisationLoginPath(orgUrl)}?${target.toString()}`, 302);
  }

  const { email, name, sub, accessToken, accessTokenExpiresAt, idToken } = await validateOauth({
    c,
    clientOptions: {
      ...clientOptions,
      bypassEmailVerification: true, // Bypass for organisation OIDC because we manually verify the email.
    },
  });

  const allowedDomains = organisation.organisationAuthenticationPortal.allowedDomains;

  if (allowedDomains.length > 0 && !allowedDomains.some((domain) => email.endsWith(`@${domain}`))) {
    throw new AppError(AuthenticationErrorCode.InvalidRequest, {
      message: 'Email domain not allowed',
    });
  }

  // Find the account if possible.
  const existingAccount = await prisma.account.findFirst({
    where: {
      provider: clientOptions.id,
      providerAccountId: sub,
    },
    include: {
      user: true,
    },
  });

  // Directly log in user if account already exists.
  if (existingAccount) {
    await onAuthorize({ userId: existingAccount.user.id }, c);

    return c.redirect(`/o/${orgUrl}`, 302);
  }

  let userToLink = await prisma.user.findFirst({
    where: {
      email,
    },
  });

  // Handle new user.
  if (!userToLink) {
    userToLink = await prisma.user.create({
      data: {
        email: email,
        name: name,
        emailVerified: null, // Do not verify email.
      },
    });

    await onCreateUserHook(userToLink).catch((err) => {
      // Todo: (RR7) Add logging.
      console.error(err);
    });
  }

  // Branch on existing org membership:
  // - No memberships → silent link (no email, no dialog). The user explicitly
  //   navigated to /o/:orgUrl/signin and authenticated against the trusted IdP,
  //   so clicking through is itself consent.
  // - One or more memberships → in-app dialog at /organisation/sso/confirmation
  //   so the user can decline joining a new org without leaving the app.
  const memberCount = await prisma.organisationMember.count({
    where: { userId: userToLink.id },
  });

  if (memberCount === 0) {
    const requestMetadata = c.get('requestMetadata');

    await prisma.$transaction(
      async (tx) => {
        await tx.account.create({
          data: {
            type: ORGANISATION_USER_ACCOUNT_TYPE,
            provider: clientOptions.id,
            providerAccountId: sub,
            access_token: accessToken,
            expires_at: Math.floor(accessTokenExpiresAt.getTime() / 1000),
            token_type: 'Bearer',
            id_token: idToken,
            userId: userToLink.id,
          },
        });

        await tx.userSecurityAuditLog.create({
          data: {
            userId: userToLink.id,
            ipAddress: requestMetadata.ipAddress,
            userAgent: requestMetadata.userAgent,
            type: UserSecurityAuditLogType.ORGANISATION_SSO_LINK,
          },
        });

        if (!userToLink.emailVerified) {
          await tx.user.update({
            where: { id: userToLink.id },
            data: {
              emailVerified: new Date(),
              password: null,
            },
          });
        }

        await addUserToOrganisation({
          userId: userToLink.id,
          organisationId: organisation.id,
          organisationGroups: organisation.groups,
          organisationMemberRole:
            organisation.organisationAuthenticationPortal.defaultOrganisationRole,
        });
      },
      { timeout: 30_000 },
    );

    await onAuthorize({ userId: userToLink.id }, c);

    return c.redirect(`/o/${orgUrl}`, 302);
  }

  const { token } = await createOrganisationAccountLinkToken({
    type: userToLink.emailVerified ? 'link' : 'create',
    userId: userToLink.id,
    organisationId: organisation.id,
    oauthConfig: {
      accessToken,
      idToken,
      providerAccountId: sub,
      expiresAt: Math.floor(accessTokenExpiresAt.getTime() / 1000),
    },
  });

  return c.redirect(formatOrganisationAccountLinkPath(token), 302);
};
