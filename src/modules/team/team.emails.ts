/** Bilingual welcome email for a new employee account (Raqimo house style). */
const esc = (s: string | null | undefined) =>
  (s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const ROLE: Record<string, { en: string; ar: string }> = {
  admin: { en: 'Manager (admin)', ar: 'مدير (صلاحيات إدارية)' },
  accountant: { en: 'Accountant', ar: 'محاسب' },
  viewer: { en: 'Viewer', ar: 'مشاهد' },
  sales: { en: 'Sales', ar: 'مبيعات' },
  courier: { en: 'Operations & delivery', ar: 'العمليات والتوصيل' },
  staff: { en: 'Team member', ar: 'عضو فريق' },
};

export function employeeWelcome(input: {
  name: string; businessName: string; ownerName: string; role: string; jobTitle?: string | null;
  email: string; password: string | null; loginUrl: string;
}): { subject: string; html: string } {
  const r = ROLE[input.role] ?? { en: input.role, ar: input.role };
  const row = (k: string, v: string, mono = false) =>
    `<tr><td style="padding:6px 0;color:#64748b;font-size:13px">${k}</td><td style="padding:6px 0;font-weight:600;${mono ? 'font-family:Menlo,Consolas,monospace;' : ''}">${v}</td></tr>`;
  const table = (lang: 'en' | 'ar') => `<table style="width:100%;border-collapse:collapse;background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:12px;margin:14px 0">
    ${row(lang === 'en' ? 'Business' : 'النشاط', esc(input.businessName))}
    ${row(lang === 'en' ? 'Added by' : 'أضافك', esc(input.ownerName))}
    ${row(lang === 'en' ? 'Your role' : 'دورك', esc(lang === 'en' ? r.en : r.ar) + (input.jobTitle ? ` · ${esc(input.jobTitle)}` : ''))}
    ${row(lang === 'en' ? 'Login email' : 'بريد الدخول', esc(input.email), true)}
    ${input.password ? row(lang === 'en' ? 'Temporary password' : 'كلمة المرور المؤقتة', esc(input.password), true) : ''}
  </table>`;
  const button = (label: string) => `<div style="text-align:center;margin:18px 0"><a href="${esc(input.loginUrl)}" style="display:inline-block;background:#0891b2;color:#fff;text-decoration:none;font-weight:700;padding:12px 26px;border-radius:10px">${label}</a></div>`;
  const en = `<p>Hi ${esc(input.name)},</p>
    <p><strong>${esc(input.ownerName)}</strong> added you to <strong>${esc(input.businessName)}</strong> on Raqimo.</p>
    ${table('en')}
    ${button('Sign in to Raqimo')}
    <p style="color:#64748b;font-size:13px">${input.password
      ? 'For your security, change this password after your first sign-in (Settings → Security). Never share it with anyone.'
      : 'You already have a Raqimo account — sign in with your existing password. Forgot it? Use “Forgot password” on the sign-in page.'}</p>`;
  const ar = `<p>مرحبًا ${esc(input.name)}،</p>
    <p>قام <strong>${esc(input.ownerName)}</strong> بإضافتك إلى <strong>${esc(input.businessName)}</strong> على رقيمو.</p>
    ${table('ar')}
    ${button('تسجيل الدخول إلى رقيمو')}
    <p style="color:#64748b;font-size:13px">${input.password
      ? 'لأمانك، غيّر كلمة المرور بعد أول تسجيل دخول (الإعدادات ← الأمان). لا تشاركها مع أي أحد.'
      : 'لديك حساب في رقيمو بالفعل — سجّل الدخول بكلمة مرورك الحالية. نسيتها؟ استخدم «نسيت كلمة المرور» في صفحة الدخول.'}</p>`;
  const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;color:#0f172a;line-height:1.6">
  <div style="padding:20px 0;text-align:center"><span style="font-size:20px;font-weight:700;color:#0f172a">Raqimo</span><span style="color:#64748b"> · رقيمو</span></div>
  <div dir="ltr" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:24px">${en}</div>
  <div dir="rtl" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:24px;margin-top:12px">${ar}</div>
  <div style="padding:16px 0;text-align:center;color:#94a3b8;font-size:12px">Raqimo · رقيمو</div>
</div>`;
  return { subject: `Your Raqimo account for ${input.businessName} · حسابك في رقيمو`, html };
}

/** 14-char password: upper, lower, digit, symbol; no look-alike characters. */
export function tempPassword(rand: (n: number) => number): string {
  const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnpqrstuvwxyz', '23456789', '!@#$%*?'];
  const all = sets.join('');
  const chars = sets.map((s) => s[rand(s.length)]);
  while (chars.length < 14) chars.push(all[rand(all.length)]);
  for (let i = chars.length - 1; i > 0; i--) { const j = rand(i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return chars.join('');
}
