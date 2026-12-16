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
  cashier: { en: 'Cashier (sales register)', ar: 'كاشير (شاشة البيع)' },
};

/** Raqimo branded shell — same design as the auth emails (logo, brand gradient, white card). */
export function brandShell(inner: string, dir: 'ltr' | 'rtl' = 'ltr'): string {
  return `<div style="margin:0;padding:0;background:#F4F6F8;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F4F6F8;padding:32px 0;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
    <tr><td align="center">
      <table role="presentation" width="520" cellpadding="0" cellspacing="0" style="max-width:520px;width:100%;background:#FFFFFF;border-radius:16px;overflow:hidden;border:1px solid #E6EAEE;">
        <tr><td style="background:#1FA6C9;background:linear-gradient(135deg,#2680EB 0%,#1FA6C9 50%,#10B981 100%);padding:28px 32px;text-align:center;">
          <img src="https://app.raqmio.com/raqimo_logo.png" alt="Raqimo" width="48" height="48" style="border-radius:12px;display:block;margin:0 auto 10px;" />
          <div style="color:#ffffff;font-size:20px;font-weight:800;letter-spacing:-0.3px;">Raqimo</div>
        </td></tr>
        <tr><td dir="${dir}" style="padding:32px;">${inner}</td></tr>
        <tr><td style="padding:18px 32px;border-top:1px solid #EEF1F4;text-align:center;color:#A0AAB8;font-size:11px;">© Raqimo — app.raqmio.com</td></tr>
      </table>
    </td></tr>
  </table>
</div>`;
}

export function employeeWelcome(input: {
  name: string; businessName: string; ownerName: string; role: string; jobTitle?: string | null;
  email: string; password: string | null; loginUrl: string;
}): { subject: string; html: string } {
  const r = ROLE[input.role] ?? { en: input.role, ar: input.role };
  const row = (k: string, v: string, mono = false) =>
    `<tr><td style="padding:9px 14px;color:#8A94A6;font-size:13px;border-bottom:1px solid #EEF1F4;">${k}</td><td style="padding:9px 14px;font-size:14px;font-weight:700;color:#0B1220;border-bottom:1px solid #EEF1F4;${mono ? 'font-family:Menlo,Consolas,monospace;letter-spacing:0.5px;' : ''}">${v}</td></tr>`;
  const table = (lang: 'en' | 'ar') => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F4F6F8;border:1px solid #E6EAEE;border-radius:12px;margin:18px 0;border-collapse:separate;overflow:hidden;">
    ${row(lang === 'en' ? 'Business' : 'النشاط', esc(input.businessName))}
    ${row(lang === 'en' ? 'Added by' : 'أضافك', esc(input.ownerName))}
    ${row(lang === 'en' ? 'Your role' : 'دورك', esc(lang === 'en' ? r.en : r.ar) + (input.jobTitle ? ` · ${esc(input.jobTitle)}` : ''))}
    ${row(lang === 'en' ? 'Login email' : 'بريد الدخول', esc(input.email), true)}
    ${input.password ? row(lang === 'en' ? 'Temporary password' : 'كلمة المرور المؤقتة', esc(input.password), true) : ''}
  </table>`;
  const button = (label: string) => `<div style="text-align:center;margin:22px 0 6px;"><a href="${esc(input.loginUrl)}" style="display:inline-block;background:#2680EB;background:linear-gradient(135deg,#2680EB 0%,#1FA6C9 50%,#10B981 100%);color:#ffffff;text-decoration:none;font-weight:800;font-size:14px;padding:13px 30px;border-radius:12px;">${label}</a></div>`;
  const note = (t: string) => `<p style="margin:14px 0 0;font-size:12px;line-height:1.6;color:#8A94A6;text-align:center;">${t}</p>`;
  const en = `<h1 style="margin:0 0 10px;font-size:20px;color:#0B1220;text-align:center;">Welcome to ${esc(input.businessName)}</h1>
    <p style="margin:0;font-size:14px;line-height:1.6;color:#4A5568;text-align:center;">Hi ${esc(input.name)}, <strong>${esc(input.ownerName)}</strong> added you to the team on Raqimo. Here are your sign-in details:</p>
    ${table('en')}${button('Sign in to Raqimo')}
    ${note(input.password
      ? 'You will be asked to choose your own password after your first sign-in. Never share this password with anyone.'
      : 'You already have a Raqimo account — sign in with your existing password, or use “Forgot password” on the sign-in page.')}`;
  const ar = `<h1 style="margin:0 0 10px;font-size:20px;color:#0B1220;text-align:center;">مرحبًا بك في ${esc(input.businessName)}</h1>
    <p style="margin:0;font-size:14px;line-height:1.8;color:#4A5568;text-align:center;">أهلًا ${esc(input.name)}، أضافك <strong>${esc(input.ownerName)}</strong> إلى الفريق على رقيمو. هذه بيانات الدخول:</p>
    ${table('ar')}${button('تسجيل الدخول إلى رقيمو')}
    ${note(input.password
      ? 'سيُطلب منك اختيار كلمة مرور خاصة بك بعد أول تسجيل دخول. لا تشارك كلمة المرور مع أي أحد.'
      : 'لديك حساب في رقيمو بالفعل — سجّل الدخول بكلمة مرورك الحالية، أو استخدم «نسيت كلمة المرور».')}`;
  const html = brandShell(`${en}<div style="height:1px;background:#EEF1F4;margin:28px 0;"></div><div dir="rtl">${ar}</div>`);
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

/** Branded "set your password" link, sent when an owner re-sends sign-in details. */
export function loginLinkEmail(input: { name: string; businessName: string; email: string; link: string }): { subject: string; html: string } {
  const btn = (label: string) => `<div style="text-align:center;margin:22px 0 6px;"><a href="${esc(input.link)}" style="display:inline-block;background:#2680EB;background:linear-gradient(135deg,#2680EB 0%,#1FA6C9 50%,#10B981 100%);color:#ffffff;text-decoration:none;font-weight:800;font-size:14px;padding:13px 30px;border-radius:12px;">${label}</a></div>`;
  const small = (t: string) => `<p style="margin:14px 0 0;font-size:12px;line-height:1.6;color:#8A94A6;text-align:center;">${t}</p>`;
  const en = `<h1 style="margin:0 0 10px;font-size:20px;color:#0B1220;text-align:center;">Set your Raqimo password</h1>
    <p style="margin:0;font-size:14px;line-height:1.6;color:#4A5568;text-align:center;">Hi ${esc(input.name)}, ${esc(input.businessName)} sent you a link to sign in to Raqimo as <strong>${esc(input.email)}</strong>.</p>
    ${btn('Set password & sign in')}${small('This link expires in 1 hour and works once. If you did not expect it, ignore this email.')}`;
  const ar = `<h1 style="margin:0 0 10px;font-size:20px;color:#0B1220;text-align:center;">عيّن كلمة مرورك في رقيمو</h1>
    <p style="margin:0;font-size:14px;line-height:1.8;color:#4A5568;text-align:center;">أهلًا ${esc(input.name)}، أرسل لك ${esc(input.businessName)} رابطًا لتسجيل الدخول إلى رقيمو بالبريد <strong>${esc(input.email)}</strong>.</p>
    ${btn('تعيين كلمة المرور والدخول')}${small('ينتهي الرابط خلال ساعة ويعمل مرة واحدة. إذا لم تتوقعه، تجاهل الرسالة.')}`;
  return {
    subject: `Set your Raqimo password · عيّن كلمة مرورك`,
    html: brandShell(`${en}<div style="height:1px;background:#EEF1F4;margin:28px 0;"></div><div dir="rtl">${ar}</div>`),
  };
}
