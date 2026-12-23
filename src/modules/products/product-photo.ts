import { safeFetch, UnsafeUrlError } from '../businesses/knowledge/safe-fetch';
import { IMAGE_MAX_BYTES } from './products.constants';

export type PhotoType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/avif';

/** What the bytes really are. A server's Content-Type header is only a claim. */
export function sniffImage(b: Buffer): PhotoType | null {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (b.toString('latin1', 4, 8) === 'ftyp' && ['avif', 'avis'].includes(b.toString('latin1', 8, 12))) return 'image/avif';
  return null;
}

/** Fetch a photo from a public website through the SSRF guards. Throws UnsafeUrlError with a stable code. */
export async function fetchPhoto(url: string, fetcher: typeof safeFetch = safeFetch): Promise<{ bytes: Buffer; type: PhotoType }> {
  // Old catalogues still link over http; the same address on https is the only one we open.
  const r = await fetcher(url.replace(/^http:/i, 'https:'), { accept: 'image/avif,image/webp,image/png,image/jpeg', maxBytes: IMAGE_MAX_BYTES });
  if (r.status !== 200) throw new UnsafeUrlError('photo_not_found', 'The photo was not found at that address.');
  if (r.truncated) throw new UnsafeUrlError('photo_big', 'That photo is over 5 MB.');
  const type = sniffImage(r.bytes);
  if (!type) throw new UnsafeUrlError('photo_type', 'That address is not a JPG, PNG, WebP or AVIF photo.');
  return { bytes: r.bytes, type };
}
