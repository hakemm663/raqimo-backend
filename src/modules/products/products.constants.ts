/** What an item is sold per. */
export const UNITS = ['unit', 'hour', 'day', 'kg', 'litre', 'piece', 'service', 'carton', 'box', 'bag', 'basket', 'pallet', 'ton'] as const;

/** Product photos: the same types and size the storage bucket allows. */
export const IMAGE_CONTENT_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/avif'] as const;
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
