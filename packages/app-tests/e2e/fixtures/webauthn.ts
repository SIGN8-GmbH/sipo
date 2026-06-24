import type { CDPSession, Page } from '@playwright/test';

export type VirtualAuthenticator = {
  client: CDPSession;
  authenticatorId: string;
  /** Enable automatic passkey responses (call before triggering WebAuthn) */
  enableAutoPresence: () => Promise<void>;
  /** Disable automatic passkey responses (call after WebAuthn completes) */
  disableAutoPresence: () => Promise<void>;
  /** Get registered credentials */
  getCredentials: () => Promise<Array<{ credentialId: string; signCount: number }>>;
};

/**
 * Set up a virtual WebAuthn authenticator via CDP.
 * Only works with Chromium browsers.
 */
export const setupVirtualAuthenticator = async (page: Page): Promise<VirtualAuthenticator> => {
  const client = await page.context().newCDPSession(page);
  await client.send('WebAuthn.enable');

  const result = await client.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: false,
    },
  });

  const authenticatorId = result.authenticatorId;

  return {
    client,
    authenticatorId,
    enableAutoPresence: async () =>
      client.send('WebAuthn.setAutomaticPresenceSimulation', {
        authenticatorId,
        enabled: true,
      }),
    disableAutoPresence: async () =>
      client.send('WebAuthn.setAutomaticPresenceSimulation', {
        authenticatorId,
        enabled: false,
      }),
    getCredentials: async () => {
      const { credentials } = await client.send('WebAuthn.getCredentials', { authenticatorId });
      return credentials;
    },
  };
};

/**
 * Perform a WebAuthn operation (registration or authentication) with auto-presence.
 * Wraps a trigger action with enable/disable of automatic presence simulation.
 */
export const withPasskeyAutoApprove = async (
  auth: VirtualAuthenticator,
  triggerAction: () => Promise<void>,
) => {
  await auth.enableAutoPresence();
  await triggerAction();
  // Small delay to let the WebAuthn operation complete
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 1000);
  });
  await auth.disableAutoPresence();
};
