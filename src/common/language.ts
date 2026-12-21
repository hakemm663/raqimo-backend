/** Franco-Arabic ("3ayez", "ezayak", "bkam") is Arabic written in Latin letters — same list as ai-agent/app/language.py. */
const FRANCO = /\b\w*[2375689]\w*[a-z]\w*\b|\b(ezay|ezayak|ezayek|3ayez|3ayza|keda|kda|ana|enta|enty|mesh|msh|shokran|tamam|ahlan|7aga|ya3ni|leh|feen|fen|emta|bkam|bekam)\b/i;

/**
 * The language a person wrote in — sent to the AI agent as a hint so the reply
 * matches them, not the (often Arabic) business data. The agent re-checks it.
 * Returns undefined for text with no letters ("?", "👍", "500").
 */
export function replyLanguage(text: string | null | undefined, fallback?: string | null): 'ar' | 'en' | undefined {
  const t = text ?? '';
  const ar = (t.match(/[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/g) ?? []).length;
  const latin = (t.match(/[A-Za-z]/g) ?? []).length;
  if (ar || latin) return ar >= latin || FRANCO.test(t) ? 'ar' : 'en';
  return fallback === 'ar' || fallback === 'en' ? fallback : undefined;
}
