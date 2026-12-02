/**
 * client/src/lib/imageCompress.ts
 * 2026-12-02 W18: Client-side image compression for claim photos.
 *
 * Canvas resize + WebP conversion with tiered quality based on
 * navigator.connection.effectiveType. Strips ALL EXIF including GPS.
 * Orientation is read before canvas export and applied via transform.
 *
 * Fallback: if canvas is unavailable (e.g. jsdom, headless), returns
 * the original file untouched with a console warning.
 */

export interface CompressionOptions {
  maxDim?: number;
  quality?: number;
  effectiveType?: string;
  saveData?: boolean;
}

export interface CompressionResult {
  blob: Blob;
  dataUrl: string;
  originalSize: number;
  compressedSize: number;
  width: number;
  height: number;
  mimeType: string;
}

export interface CompressionTier {
  quality: number;
  maxDim: number;
  targetKib: number;
}

export function resolveCompressionTier(
  effectiveType: string,
  saveData: boolean
): CompressionTier {
  if (saveData) {
    return { quality: 0.4, maxDim: 1200, targetKib: 300 };
  }
  switch (effectiveType) {
    case "4g":
      return { quality: 0.8, maxDim: 1600, targetKib: 500 };
    case "3g":
      return { quality: 0.6, maxDim: 1400, targetKib: 400 };
    case "2g":
    case "slow-2g":
      return { quality: 0.4, maxDim: 1200, targetKib: 300 };
    default:
      return { quality: 0.8, maxDim: 1600, targetKib: 500 };
  }
}

function readOrientation(buffer: ArrayBuffer): number {
  const view = new DataView(buffer);
  if (view.getUint16(0, false) !== 0xffd8) return 1;
  let offset = 2;
  while (offset < view.byteLength) {
    const marker = view.getUint16(offset, false);
    if (marker === 0xffe1) {
      const segmentLength = view.getUint16(offset + 2, false);
      const exifOffset = offset + 4;
      const exifId = String.fromCharCode(
        view.getUint8(exifOffset),
        view.getUint8(exifOffset + 1),
        view.getUint8(exifOffset + 2),
        view.getUint8(exifOffset + 3)
      );
      if (exifId === "Exif") {
        const tiffOffset = exifOffset + 6;
        const littleEndian = view.getUint16(tiffOffset, false) === 0x4949;
        const ifdOffset = view.getUint32(tiffOffset + 4, littleEndian);
        const tagCount = view.getUint16(tiffOffset + ifdOffset, littleEndian);
        for (let i = 0; i < tagCount; i++) {
          const tagOffset = tiffOffset + ifdOffset + 2 + i * 12;
          const tag = view.getUint16(tagOffset, littleEndian);
          if (tag === 0x0112) {
            return view.getUint16(tagOffset + 8, littleEndian);
          }
        }
      }
      offset += 2 + segmentLength;
    } else if ((marker & 0xff00) === 0xff00 && marker !== 0xff00 && marker !== 0xffff) {
      const segmentLength = view.getUint16(offset + 2, false);
      offset += 2 + segmentLength;
    } else {
      break;
    }
  }
  return 1;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

function readFileAsArrayBuffer(file: File): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = reject;
    reader.readAsArrayBuffer(file);
  });
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

export async function compressImage(
  file: File,
  options: CompressionOptions = {}
): Promise<CompressionResult> {
  const conn = (navigator as Navigator & { connection?: NetworkInformation }).connection;
  const effectiveType = options.effectiveType ?? conn?.effectiveType ?? "4g";
  const saveData = options.saveData ?? conn?.saveData ?? false;
  const tier = resolveCompressionTier(effectiveType, saveData);

  const maxDim = options.maxDim ?? tier.maxDim;
  const quality = options.quality ?? tier.quality;

  const arrayBuffer = await readFileAsArrayBuffer(file);
  const orientation = readOrientation(arrayBuffer);

  if (typeof document === "undefined" || !document.createElement) {
    console.warn("[imageCompress] Canvas unavailable — returning original file");
    const dataUrl = await readFileAsDataUrl(file);
    return {
      blob: file,
      dataUrl,
      originalSize: file.size,
      compressedSize: file.size,
      width: 0,
      height: 0,
      mimeType: file.type,
    };
  }

  const dataUrl = await readFileAsDataUrl(file);
  const img = await loadImage(dataUrl);

  let { width, height } = img;
  if (width > maxDim || height > maxDim) {
    if (width > height) {
      height = Math.round((height * maxDim) / width);
      width = maxDim;
    } else {
      width = Math.round((width * maxDim) / height);
      height = maxDim;
    }
  }

  const swap = orientation >= 5 && orientation <= 8;
  const canvasWidth = swap ? height : width;
  const canvasHeight = swap ? width : height;

  const canvas = document.createElement("canvas");
  canvas.width = canvasWidth;
  canvas.height = canvasHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    console.warn("[imageCompress] 2D context unavailable — returning original file");
    return {
      blob: file,
      dataUrl,
      originalSize: file.size,
      compressedSize: file.size,
      width: img.width,
      height: img.height,
      mimeType: file.type,
    };
  }

  ctx.save();
  if (orientation === 2) ctx.transform(-1, 0, 0, 1, canvasWidth, 0);
  else if (orientation === 3) ctx.transform(-1, 0, 0, -1, canvasWidth, canvasHeight);
  else if (orientation === 4) ctx.transform(1, 0, 0, -1, 0, canvasHeight);
  else if (orientation === 5) ctx.transform(0, 1, 1, 0, 0, 0);
  else if (orientation === 6) ctx.transform(0, 1, -1, 0, canvasHeight, 0);
  else if (orientation === 7) ctx.transform(0, -1, -1, 0, canvasHeight, canvasWidth);
  else if (orientation === 8) ctx.transform(0, -1, 1, 0, 0, canvasWidth);

  ctx.drawImage(img, 0, 0, swap ? height : width, swap ? width : height);
  ctx.restore();

  const outputType =
    canvas.toDataURL("image/webp", 0.1).startsWith("data:image/webp")
      ? "image/webp"
      : "image/jpeg";

  const compressedDataUrl = canvas.toDataURL(outputType, quality);
  const blob = await new Promise<Blob>((resolve) => {
    canvas.toBlob((b) => resolve(b ?? file), outputType, quality);
  });

  return {
    blob,
    dataUrl: compressedDataUrl,
    originalSize: file.size,
    compressedSize: blob.size,
    width: canvasWidth,
    height: canvasHeight,
    mimeType: outputType,
  };
}

interface NetworkInformation {
  effectiveType?: string;
  saveData?: boolean;
  downlink?: number;
  rtt?: number;
}
