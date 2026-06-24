import { sValidator } from '@hono/standard-validator';
import { Hono } from 'hono';
import { z } from 'zod';

import { getMainOrganisationByEmail } from '@documenso/lib/server-only/sipo-connector/get-main-organisation-by-email';

import type { HonoAuthContext } from '../types/context';

const ZResolveOrganisationSchema = z.object({
  email: z.string().email(),
});

export const loginRoute = new Hono<HonoAuthContext>().post(
  '/resolve-organisation',
  sValidator('json', ZResolveOrganisationSchema),
  async (c) => {
    const { email } = c.req.valid('json');

    const { orgUrl } = await getMainOrganisationByEmail(email);

    return c.json({ orgUrl }, 200);
  },
);
