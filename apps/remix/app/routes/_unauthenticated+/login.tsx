import { Trans } from '@lingui/react/macro';
import { redirect } from 'react-router';

import { getOptionalSession } from '@documenso/auth/server/lib/utils/get-session';
import { isValidReturnTo, normalizeReturnTo } from '@documenso/lib/utils/is-valid-return-to';
import { Alert, AlertDescription } from '@documenso/ui/primitives/alert';

import { LoginEmailEntryForm } from '~/components/forms/login-email-entry';
import { appMetaTags } from '~/utils/meta';

import type { Route } from './+types/login';

export function meta() {
  return appMetaTags('Sign In');
}

export async function loader({ request }: Route.LoaderArgs) {
  const { isAuthenticated } = await getOptionalSession(request);

  let returnTo = new URL(request.url).searchParams.get('returnTo') ?? undefined;

  returnTo = isValidReturnTo(returnTo) ? normalizeReturnTo(returnTo) : undefined;

  const error = new URL(request.url).searchParams.get('error') ?? undefined;

  if (isAuthenticated) {
    throw redirect(returnTo || '/');
  }

  return { returnTo, error };
}

export default function Login({ loaderData }: Route.ComponentProps) {
  const { error } = loaderData;

  return (
    <div className="w-screen max-w-lg px-4">
      <div className="z-10 rounded-xl border border-border bg-neutral-100 p-6 dark:bg-background">
        <h1 className="text-2xl font-semibold">
          <Trans>Sign in</Trans>
        </h1>

        <p className="mt-2 text-sm text-muted-foreground">
          <Trans>Enter your email to continue.</Trans>
        </p>

        <hr className="-mx-6 my-4" />

        {error === 'no-organisation' && (
          <Alert variant="destructive" className="mb-4">
            <AlertDescription>
              <Trans>
                Your account is not linked to any organisation. Please contact your administrator.
              </Trans>
            </AlertDescription>
          </Alert>
        )}

        <LoginEmailEntryForm />
      </div>
    </div>
  );
}
