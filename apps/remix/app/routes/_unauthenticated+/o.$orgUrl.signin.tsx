import { useEffect, useRef, useState } from 'react';

import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { Loader2Icon } from 'lucide-react';
import { Link, redirect, useSearchParams } from 'react-router';

import { authClient } from '@documenso/auth/client';
import { getOptionalSession } from '@documenso/auth/server/lib/utils/get-session';
import { AppError, AppErrorCode } from '@documenso/lib/errors/app-error';
import { prisma } from '@documenso/prisma';
import { Button } from '@documenso/ui/primitives/button';
import { useToast } from '@documenso/ui/primitives/use-toast';

import { GenericErrorLayout } from '~/components/general/generic-error-layout';
import { appMetaTags } from '~/utils/meta';

import type { Route } from './+types/o.$orgUrl.signin';

export function meta() {
  return appMetaTags('Sign In');
}

export function ErrorBoundary() {
  return (
    <GenericErrorLayout
      errorCode={404}
      errorCodeMap={{
        404: {
          heading: msg`Authentication Portal Not Found`,
          subHeading: msg`404 Not Found`,
          message: msg`The organisation authentication portal does not exist, or is not configured`,
        },
      }}
      primaryButton={
        <Button asChild>
          <Link to={`/`}>
            <Trans>Go back</Trans>
          </Link>
        </Button>
      }
      secondaryButton={null}
    />
  );
}

export async function loader({ request, params }: Route.LoaderArgs) {
  const { isAuthenticated, user } = await getOptionalSession(request);

  const orgUrl = params.orgUrl;

  const organisation = await prisma.organisation.findFirst({
    where: {
      url: orgUrl,
    },
    select: {
      name: true,
      organisationClaim: true,
      organisationAuthenticationPortal: {
        select: {
          enabled: true,
        },
      },
      members: {
        select: {
          userId: true,
        },
      },
    },
  });

  if (
    !organisation ||
    !organisation.organisationAuthenticationPortal.enabled ||
    !organisation.organisationClaim.flags.authenticationPortal
  ) {
    throw new AppError(AppErrorCode.NOT_FOUND, {
      message: 'Organisation not found',
    });
  }

  if (
    isAuthenticated &&
    user &&
    organisation.members.find((member) => member.userId === user.id)
  ) {
    throw redirect(`/o/${orgUrl}`);
  }

  return {
    organisationName: organisation.name,
    orgUrl,
  };
}

export default function OrganisationSignIn({ loaderData }: Route.ComponentProps) {
  const [searchParams] = useSearchParams();

  const { organisationName, orgUrl } = loaderData;

  const { t } = useLingui();
  const { toast } = useToast();

  const [isSubmitting, setIsSubmitting] = useState(false);
  const autoRedirectStartedRef = useRef(false);

  const oidcError = searchParams.get('error');
  const oidcErrorDescription = searchParams.get('error_description');

  // Map known error_description values from the OAuth backend to friendly,
  // translatable strings. Falls back to the raw description (or a generic
  // message) when the value isn't one we recognise.
  const oidcErrorMessage = (() => {
    if (!oidcError) {
      return null;
    }
    if (oidcErrorDescription === 'tenant_mismatch_reauth_required') {
      return t`You're signed in with an account that isn't a member of ${organisationName}. Sign out of SIGN8 and try again with a different account.`;
    }
    if (oidcError === 'access_denied') {
      return t`Sign-in was cancelled. Please try again.`;
    }
    return oidcErrorDescription ?? t`Sign-in failed. Please try again.`;
  })();

  const onSignInWithOIDCClick = async () => {
    setIsSubmitting(true);

    try {
      await authClient.oidc.org.signIn({
        orgUrl,
      });
    } catch (err) {
      toast({
        title: t`An unknown error occurred`,
        description: t`We encountered an unknown error while attempting to sign you In. Please try again later.`,
        variant: 'destructive',
      });
      setIsSubmitting(false);
    }
  };

  // Auto-redirect to the OIDC provider on the default branch. Skip when there's
  // an inbound OIDC error (e.g. the user denied consent on the OAuth side) so
  // the fallback card below is shown instead of looping back into the IdP.
  useEffect(() => {
    if (oidcError) {
      return;
    }
    if (autoRedirectStartedRef.current) {
      return;
    }
    autoRedirectStartedRef.current = true;
    void onSignInWithOIDCClick();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [oidcError]);

  // Normal sign-in path: the OIDC redirect is triggered automatically (see the
  // effect above). The sign-in card is intentionally not rendered here — the
  // organisation portal is just a pass-through to the OIDC provider, so we show
  // a minimal loading state instead of a redundant login screen.
  if (!oidcError) {
    return (
      <div className="flex w-screen max-w-lg items-center justify-center px-4">
        <Loader2Icon className="text-muted-foreground h-8 w-8 animate-spin" />
        <span className="sr-only">
          <Trans>Redirecting to {organisationName}</Trans>
        </span>
      </div>
    );
  }

  // OIDC error path (e.g. the user denied consent): show the card so the user
  // can retry manually or return to the SIGN8 sign-in page.
  return (
    <div className="w-screen max-w-lg px-4">
      <div className="z-10 rounded-xl border border-border bg-neutral-100 p-6 dark:bg-background">
        <h1 className="text-2xl font-semibold">
          <Trans>Welcome to {organisationName}</Trans>
        </h1>

        <p className="mt-2 text-sm text-muted-foreground">
          <Trans>Sign in to your account</Trans>
        </p>

        <hr className="-mx-6 my-4" />

        {oidcErrorMessage && (
          <p className="mb-4 text-sm text-destructive">{oidcErrorMessage}</p>
        )}

        <Button
          type="button"
          size="lg"
          variant="outline"
          className="w-full bg-background"
          loading={isSubmitting}
          onClick={onSignInWithOIDCClick}
        >
          <Trans>Sign In</Trans>
        </Button>

        <div className="relative mt-2 flex items-center justify-center gap-x-4 py-2 text-xs uppercase">
          <div className="h-px flex-1 bg-border" />
          <span className="bg-transparent text-muted-foreground">
            <Trans>OR</Trans>
          </span>
          <div className="h-px flex-1 bg-border" />
        </div>

        <div className="mt-1 flex items-center justify-center text-xs text-muted-foreground">
          <Link to="/login">
            <Trans>Return to SIGN8 sign in page here</Trans>
          </Link>
        </div>
      </div>
    </div>
  );
}
