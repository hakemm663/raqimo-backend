/**
 * The language a person wrote in — sent to the AI agent as a hint so the reply
 * matches them, not the (often Arabic) business data. The agent re-checks it.
 * Returns undefined for text with no letters ("?", "👍", "500").
 */
export function replyLanguage(text: string | null | undefined, fallback?: string | null): 'ar' | 'en' | undefined {
  const t = text ?? '';
  const ar = (t.match(/[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/g) ?? []).length;
  const latin = (t.match(/[A-Za-z]/g) ?? []).length;
  if (ar || latin) return ar >= latin ? 'ar' : 'en';
  return fallback === 'ar' || fallback === 'en' ? fallback : undefined;
}
