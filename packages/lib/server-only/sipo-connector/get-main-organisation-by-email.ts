import { z } from 'zod';

import { AppError, AppErrorCode } from '../../errors/app-error';
import { env } from '@documenso/lib/utils/env';

const ZMainOrganisationResponseSchema = z.object({
  orgUrl: z.string().min(1),
});

export type GetMainOrganisationByEmailResult = z.infer<typeof ZMainOrganisationResponseSchema>;

export const getMainOrganisationByEmail = async (
  email: string,
): Promise<GetMainOrganisationByEmailResult> => {
  const baseUrl = env('NEXT_PRIVATE_SIPO_CONNECTOR_URL');

  if (!baseUrl) {
    console.error('[sipo-connector] NEXT_PRIVATE_SIPO_CONNECTOR_URL is not set');
    throw new AppError(AppErrorCode.NOT_SETUP, {
      message: 'NEXT_PRIVATE_SIPO_CONNECTOR_URL is not set',
      statusCode: 500,
    });
  }

  const url = `${baseUrl.replace(/\/$/, '')}/v1/users/main-org?email=${encodeURIComponent(email)}`;

  let response: Response;

  try {
    response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
  } catch (err) {
    console.error('[sipo-connector] fetch failed', { url, err });
    throw new AppError(AppErrorCode.UNKNOWN_ERROR, {
      message: `Failed to reach sipo-connector: ${err instanceof Error ? err.message : 'unknown'}`,
      statusCode: 502,
    });
  }

  if (response.status === 404) {
    throw new AppError(AppErrorCode.NOT_FOUND, {
      message: `No main organisation found for email`,
      statusCode: 404,
    });
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '<unreadable>');
    console.error('[sipo-connector] non-ok response', {
      url,
      status: response.status,
      body,
    });
    throw new AppError(AppErrorCode.UNKNOWN_ERROR, {
      message: `sipo-connector returned ${response.status}`,
      statusCode: 502,
    });
  }

  const json = await response.json().catch(() => null);
  const parsed = ZMainOrganisationResponseSchema.safeParse(json);

  if (!parsed.success) {
    console.error('[sipo-connector] response schema mismatch', {
      url,
      json,
      issues: parsed.error.issues,
    });
    throw new AppError(AppErrorCode.SCHEMA_FAILED, {
      message: 'Unexpected sipo-connector response shape',
      statusCode: 502,
    });
  }

  return parsed.data;
};
