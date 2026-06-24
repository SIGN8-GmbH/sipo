import type { PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';
import { startAuthentication } from '@simplewebauthn/browser';

import { authClient } from '@documenso/auth/client';
import { env } from '@documenso/lib/utils/env';

/**
 * SKELETON — passkey login against the Sign8 OAuth provider's WebAuthn endpoints.
 *
 * The OAuth provider exposes its own WebAuthn endpoints (GET /passkey-login-options,
 * POST /passkey-login-validate). The browser performs the WebAuthn ceremony directly
 * against the OAuth host so the user is authenticated *at the provider* before /authorize
 * is hit — at which point /authorize returns a code without showing login UI.
 *
 * Cross-origin: the OAuth host (e.g. auth.sign8.eu) is a sibling of sipo.sign8.eu;
 * shared cookies on the .sign8.eu parent domain are how the session sticks across the
 * fetch + subsequent /authorize redirect. CORS on the OAuth side must allow
 * credentials: 'include' from the Sipo origin.
 *
 * Not wired into any UI yet.
 */
export const loginWithOAuthPasskey = async ({ orgUrl }: { orgUrl: string }): Promise<void> => {
  const oauthBaseUrl = env('NEXT_PUBLIC_OAUTH_BASE_URL');

  if (!oauthBaseUrl) {
    throw new Error('NEXT_PUBLIC_OAUTH_BASE_URL is not set');
  }

  const optionsResponse = await fetch(`${oauthBaseUrl.replace(/\/$/, '')}/passkey-login-options`, {
    method: 'GET',
    credentials: 'include',
    headers: { Accept: 'application/json' },
  });

  if (!optionsResponse.ok) {
    throw new Error(`Failed to fetch passkey login options: ${optionsResponse.status}`);
  }

  const optionsJSON = (await optionsResponse.json()) as PublicKeyCredentialRequestOptionsJSON;

  const assertion = await startAuthentication({ optionsJSON });

  const validateResponse = await fetch(
    `${oauthBaseUrl.replace(/\/$/, '')}/passkey-login-validate`,
    {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(assertion),
    },
  );

  if (!validateResponse.ok) {
    throw new Error(`Failed to validate passkey assertion: ${validateResponse.status}`);
  }

  await authClient.oidc.org.signIn({ orgUrl });
};
