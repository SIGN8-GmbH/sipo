import { AppError } from '../../errors/app-error';
import { env } from '../../utils/env';

export const OFFICE_MIME_TYPES = [
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
] as const;

export const OFFICE_EXTENSIONS = ['.doc', '.docx'] as const;

const CONVERSION_TIMEOUT_MS = 60_000;

type FileLike = {
  name: string;
  type: string;
  arrayBuffer: () => Promise<ArrayBuffer>;
};

export const isOfficeFile = (file: Pick<FileLike, 'name' | 'type'>): boolean => {
  if (OFFICE_MIME_TYPES.includes(file.type as (typeof OFFICE_MIME_TYPES)[number])) {
    return true;
  }

  const lowerName = file.name.toLowerCase();

  return OFFICE_EXTENSIONS.some((ext) => lowerName.endsWith(ext));
};

const replaceExtension = (name: string): string => {
  const lowerName = name.toLowerCase();

  for (const ext of OFFICE_EXTENSIONS) {
    if (lowerName.endsWith(ext)) {
      return `${name.slice(0, -ext.length)}.pdf`;
    }
  }

  return `${name}.pdf`;
};

/**
 * Converts a .doc/.docx file to PDF via the Gotenberg service.
 *
 * Throws DOCUMENT_CONVERSION_FAILED on any failure (network, Gotenberg 4xx/5xx,
 * timeout). The thrown AppError uses status 422 so callers can surface a
 * user-facing message distinct from generic 500s.
 */
export const convertOfficeToPdf = async (file: FileLike): Promise<FileLike> => {
  const gotenbergUrl = env('NEXT_PRIVATE_GOTENBERG_URL');

  if (!gotenbergUrl) {
    throw new AppError('DOCUMENT_CONVERSION_FAILED', {
      message: 'Gotenberg URL is not configured (NEXT_PRIVATE_GOTENBERG_URL).',
      userMessage: 'Document conversion is not configured on this server.',
      statusCode: 422,
    });
  }

  const buffer = await file.arrayBuffer();

  const formData = new FormData();

  formData.append('files', new Blob([buffer], { type: file.type }), file.name);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), CONVERSION_TIMEOUT_MS);

  let response: Response;

  try {
    response = await fetch(`${gotenbergUrl.replace(/\/$/, '')}/forms/libreoffice/convert`, {
      method: 'POST',
      body: formData,
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timeoutId);

    const message = err instanceof Error ? err.message : 'Unknown fetch error';

    throw new AppError('DOCUMENT_CONVERSION_FAILED', {
      message: `Gotenberg request failed: ${message}`,
      userMessage: 'This document could not be converted to PDF. Please try again.',
      statusCode: 422,
    });
  }

  clearTimeout(timeoutId);

  if (!response.ok) {
    const body = await response.text().catch(() => '');

    throw new AppError('DOCUMENT_CONVERSION_FAILED', {
      message: `Gotenberg returned ${response.status}: ${body.slice(0, 500)}`,
      userMessage:
        'This document could not be converted to PDF. Please check the file and try again.',
      statusCode: 422,
    });
  }

  const pdfBytes = await response.arrayBuffer();

  const newName = replaceExtension(file.name);

  return {
    name: newName,
    type: 'application/pdf',
    // eslint-disable-next-line @typescript-eslint/require-await
    arrayBuffer: async () => pdfBytes,
  };
};

/**
 * If the given file is a .doc/.docx, convert it to PDF via Gotenberg.
 * Otherwise return the file unchanged. Safe to call on any uploaded file
 * at user-facing upload entry points.
 */
export const maybeConvertOfficeToPdf = async <T extends FileLike>(
  file: T,
): Promise<T | FileLike> => {
  if (!isOfficeFile(file)) {
    return file;
  }

  return convertOfficeToPdf(file);
};
