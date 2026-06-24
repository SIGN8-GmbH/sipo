import { generateOpenApiDocument } from 'trpc-to-openapi';

import { NEXT_PUBLIC_WEBAPP_URL } from '@documenso/lib/constants/app';

import { appRouter } from './router';

const _generated = generateOpenApiDocument(appRouter, {
  title: 'SIGN8 v2 API',
  description:
    'Welcome to the SIGN8 SIPO v2 API.\n\nThis API provides access to the features of our Signature Portal, which you can use to integrate applications, automate workflows, or build custom tools. To use it, create an API token on the API Tokens settings page in your settings, and include it in the Authorization header of your requests.',
  version: '1.0.0',
  baseUrl: `${NEXT_PUBLIC_WEBAPP_URL()}/api/v2`,
  securitySchemes: {
    apiKey: {
      type: 'apiKey',
      in: 'header',
      name: 'Authorization',
    },
  },
});

// Inject a hand-crafted example for the create-many recipients endpoint showing
// all available recipient roles with the correct fields for each role.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const _createManyContent = (_generated.paths as any)?.['/envelope/recipient/create-many']?.post
  ?.requestBody?.content?.['application/json'];

if (_createManyContent) {
  _createManyContent.example = {
    envelopeId: 'env_abc123',
    data: [
      {
        email: 'alice@example.com',
        name: 'Alice Smith',
        role: 'SIGNER',
        signingOrder: 1,
        signatureLevel: 'SES',
      },
      {
        email: 'bob@example.com',
        name: 'Bob Jones',
        role: 'APPROVER',
        signingOrder: 2,
      },
      {
        email: 'carol@example.com',
        name: 'Carol White',
        role: 'VIEWER',
      },
      {
        email: 'dave@example.com',
        name: 'Dave Brown',
        role: 'CC',
      },
      {
        email: 'eve@example.com',
        name: 'Eve Wilson',
        role: 'ASSISTANT',
      },
    ],
  };
}

export const openApiDocument = {
  ..._generated,

  /**
   * Dirty way to pass through the security field.
   */
  security: [
    {
      apiKey: [],
    },
  ],
};
