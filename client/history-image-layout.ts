export interface ImageDimensions {
  width: number;
  height: number;
}

export function hasImageDimensions(
  size: ImageDimensions | null | undefined,
): size is ImageDimensions {
  return Boolean(
    size &&
    Number.isFinite(size.width) &&
    Number.isFinite(size.height) &&
    size.width > 0 &&
    size.height > 0,
  );
}

export function fitImageToBounds(
  size: ImageDimensions | null,
  maxWidth: number,
  maxHeight: number,
): ImageDimensions {
  const width = Number.isFinite(maxWidth) && maxWidth > 0 ? maxWidth : 1;
  const height = Number.isFinite(maxHeight) && maxHeight > 0 ? maxHeight : 1;
  if (!hasImageDimensions(size))
    return { width: Math.min(width, 160), height: Math.min(height, 96) };
  const scale = Math.min(1, width / size.width, height / size.height);
  return { width: size.width * scale, height: size.height * scale };
}
