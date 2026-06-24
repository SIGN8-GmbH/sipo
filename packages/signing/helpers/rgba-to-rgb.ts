/**
 * Convert RGBA pixel data to RGB by compositing onto a white background.
 * Used for PDF inline images which don't support alpha transparency.
 */
export const compositeRgbaOnWhite = (imageRgba: Buffer, pixelCount: number): Buffer => {
  const rgbData = Buffer.alloc(pixelCount * 3);

  for (let px = 0; px < pixelCount; px++) {
    const a = imageRgba[px * 4 + 3] / 255;
    rgbData[px * 3] = Math.round(imageRgba[px * 4] * a + 255 * (1 - a));
    rgbData[px * 3 + 1] = Math.round(imageRgba[px * 4 + 1] * a + 255 * (1 - a));
    rgbData[px * 3 + 2] = Math.round(imageRgba[px * 4 + 2] * a + 255 * (1 - a));
  }

  return rgbData;
};
