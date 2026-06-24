import { Trans } from '@lingui/react/macro';
import { ShieldAlert } from 'lucide-react';
import { redirect } from 'react-router';

import { authClient } from '@documenso/auth/client';
import { getOptionalSession } from '@documenso/auth/server/lib/utils/get-session';
import { getTeams } from '@documenso/lib/server-only/team/get-teams';
import { Button } from '@documenso/ui/primitives/button';

import { appMetaTags } from '~/utils/meta';

import type { Route } from './+types/no-organisation';

export function meta() {
  return appMetaTags('No organisation assigned');
}

export async function loader({ request }: Route.LoaderArgs) {
  const session = await getOptionalSession(request);

  if (!session.isAuthenticated) {
    throw redirect('/login');
  }

  const teams = await getTeams({ userId: session.user.id });

  if (teams.length > 0) {
    throw redirect('/');
  }

  return null;
}

export default function NoOrganisation() {
  return (
    <div className="w-screen max-w-lg px-4">
      <div className="flex items-start">
        <div className="mr-4 mt-1 hidden md:block">
          <ShieldAlert className="h-10 w-10 text-primary" strokeWidth={2} />
        </div>
        <div>
          <p className="font-semibold text-muted-foreground">
            <Trans>Account not linked</Trans>
          </p>

          <h2 className="mt-2 text-2xl font-bold md:text-4xl">
            <Trans>No organisation assigned</Trans>
          </h2>

          <p className="mt-4 text-muted-foreground">
            <Trans>
              Your account is not associated with any organisation. Please contact your
              administrator to request access.
            </Trans>
          </p>

          <Button className="mt-6" onClick={async () => authClient.signOut()}>
            <Trans>Sign out and try again</Trans>
          </Button>
        </div>
      </div>
    </div>
  );
}
