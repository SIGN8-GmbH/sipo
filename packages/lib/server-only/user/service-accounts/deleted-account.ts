import { prisma } from '@documenso/prisma';

import { createPersonalOrganisation } from '../../organisation/create-organisation';

const LEGACY_DELETED_ACCOUNT_EMAIL = 'deleted-account@documenso.com';

export const deletedServiceAccountEmail = () => {
  try {
    // eslint-disable-next-line turbo/no-undeclared-env-vars
    if (process.env.NEXT_PRIVATE_DELETED_SERVICE_ACCOUNT_EMAIL) {
      // eslint-disable-next-line turbo/no-undeclared-env-vars
      return process.env.NEXT_PRIVATE_DELETED_SERVICE_ACCOUNT_EMAIL;
    }

    const { hostname } = new URL(process.env.NEXT_PUBLIC_WEBAPP_URL || 'http://localhost:3000');

    return `deleted-account@${hostname}`;
  } catch (error) {
    return LEGACY_DELETED_ACCOUNT_EMAIL;
  }
};

export const deletedAccountServiceAccount = async () => {
  const selectArgs = {
    id: true,
    email: true,
    ownedOrganisations: {
      select: {
        id: true,
        teams: {
          select: {
            id: true,
          },
        },
      },
    },
  } as const;

  const serviceAccount = await prisma.user.findFirst({
    where: {
      email: deletedServiceAccountEmail(),
    },
    select: selectArgs,
  });

  if (!serviceAccount) {
    throw new Error(
      'Deleted account service account not found, have you ran the appropriate migrations?',
    );
  }

  const hasOrgWithTeam = serviceAccount.ownedOrganisations.some((org) => org.teams.length > 0);

  if (hasOrgWithTeam) {
    return serviceAccount;
  }

  // Self-heal: the migration-seeded service account predates the org/team model,
  // so bootstrap a personal org+team it can own envelopes under.
  await createPersonalOrganisation({
    userId: serviceAccount.id,
    throwErrorOnOrganisationCreationFailure: true,
    inheritMembers: false,
  });

  const refreshed = await prisma.user.findFirst({
    where: {
      email: deletedServiceAccountEmail(),
    },
    select: selectArgs,
  });

  if (!refreshed || !refreshed.ownedOrganisations.some((org) => org.teams.length > 0)) {
    throw new Error('Failed to bootstrap deleted account service account organisation');
  }

  return refreshed;
};

export const migrateDeletedAccountServiceAccount = async () => {
  if (deletedServiceAccountEmail() !== LEGACY_DELETED_ACCOUNT_EMAIL) {
    console.log(
      `Migrating deleted account service account to new email: ${deletedServiceAccountEmail()}`,
    );

    await prisma.user.updateMany({
      where: {
        email: LEGACY_DELETED_ACCOUNT_EMAIL,
      },
      data: {
        email: deletedServiceAccountEmail(),
      },
    });
  }
};
