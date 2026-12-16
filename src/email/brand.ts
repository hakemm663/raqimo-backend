/**
 * The Raqimo email look: gradient header with the logo, white card, quiet
 * footer — the same design as the Supabase auth templates
 * (raqimo-web/docs/auth-email-templates). Table-based and inline-styled so it
 * renders in Gmail, Outlook and Apple Mail.
 */

export const esc = (s: string | null | undefined) =>
  (s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const LOGO = 'https://app.raqmio.com/raqimo_logo.png';
const FONT = "'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

export interface BrandSection {
  dir: 'ltr' | 'rtl';
  /** Already-escaped HTML. */
  html: string;
}

/** A primary button. `href` and `label` are escaped here. */
export function button(href: string, label: string, tone: 'primary' | 'quiet' = 'primary'): string {
  const style = tone === 'primary'
    ? 'background:#2680EB;background-image:linear-gradient(135deg,#2680EB 0%,#1FA6C9 50%,#10B981 100%);color:#ffffff;'
    : 'background:#F4F6F8;color:#0B1220;border:1px solid #E6EAEE;';
  return `<a href="${esc(href)}" style="${style}display:inline-block;padding:12px 22px;border-radius:12px;font-weight:700;font-size:14px;text-decoration:none;">${esc(label)}</a>`;
}

/**
 * Wraps one or more sections (e.g. English then Arabic) in the branded card.
 * `preheader` is the grey preview line most inboxes show after the subject.
 */
export function brandEmail(sections: BrandSection[], opts: { preheader?: string } = {}): string {
  const pre = opts.preheader
    ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${esc(opts.preheader)}</div>`
    : '';
  const body = sections
    .map((s, i) => `<tr><td dir="${s.dir}" style="padding:28px 32px;${i ? 'border-top:1px solid #EEF1F4;' : ''}text-align:${s.dir === 'rtl' ? 'right' : 'left'};font-size:14px;line-height:1.65;color:#4A5568;">${s.html}</td></tr>`)
    .join('');
  return `${pre}<div style="margin:0;padding:0;background:#F4F6F8;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F4F6F8;padding:32px 0;font-family:${FONT};">
    <tr><td align="center">
      <table role="presentation" width="520" cellpadding="0" cellspacing="0" style="max-width:520px;width:100%;background:#FFFFFF;border-radius:16px;overflow:hidden;border:1px solid #E6EAEE;">
        <tr><td style="background:#2680EB;background-image:linear-gradient(135deg,#2680EB 0%,#1FA6C9 50%,#10B981 100%);padding:28px 32px;text-align:center;">
          <img src="${LOGO}" alt="Raqimo" width="48" height="48" style="border-radius:12px;display:block;margin:0 auto 10px;" />
          <div style="color:#ffffff;font-size:20px;font-weight:800;letter-spacing:-0.3px;">Raqimo · رقيمو</div>
        </td></tr>
        ${body}
        <tr><td style="padding:18px 32px;border-top:1px solid #EEF1F4;text-align:center;color:#A0AAB8;font-size:11px;">© Raqimo — app.raqmio.com</td></tr>
      </table>
    </td></tr>
  </table>
</div>`;
}

/** Heading inside a section. */
export const h1 = (text: string) => `<h1 style="margin:0 0 12px;font-size:20px;line-height:1.35;color:#0B1220;">${esc(text)}</h1>`;
export const p = (html: string) => `<p style="margin:0 0 14px;">${html}</p>`;
export const strong = (text: string) => `<strong style="color:#0B1220;">${esc(text)}</strong>`;

/** A bulleted list of short items: [title, description]. */
export function list(items: [string, string][], dir: 'ltr' | 'rtl'): string {
  const pad = dir === 'rtl' ? 'padding-right' : 'padding-left';
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin:4px 0 16px;">${items
    .map(([t, d]) => `<tr><td style="vertical-align:top;width:18px;color:#10B981;font-weight:800;padding-top:2px;">✓</td><td style="${pad}:6px;padding-bottom:10px;"><strong style="color:#0B1220;">${esc(t)}</strong><br/><span style="color:#64748B;font-size:13px;">${esc(d)}</span></td></tr>`)
    .join('')}</table>`;
}

/** "Day 3 of 7" bar: `used` filled cells out of `total`. */
export function countdown(used: number, total: number, label: string): string {
  const cells = Array.from({ length: total }, (_, i) =>
    `<td style="height:8px;border-radius:4px;background:${i < used ? '#1FA6C9' : '#E6EAEE'};"></td><td style="width:4px;"></td>`).join('');
  return `<div style="margin:6px 0 18px;"><table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;table-layout:fixed;"><tr>${cells}</tr></table>
  <div style="margin-top:8px;font-size:12px;color:#64748B;">${esc(label)}</div></div>`;
}
