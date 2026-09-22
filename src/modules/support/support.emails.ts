/**
 * Bilingual (en/ar) email bodies for the support flows. Plain, inline-styled
 * HTML that renders in any client. Brand is Raqimo / رقيمو everywhere. No claims
 * the product does not make.
 */

type Locale = 'en' | 'ar';

const esc = (s: string | null | undefined) =>
  (s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function shell(inner: string, dir: 'ltr' | 'rtl'): string {
  return `<div dir="${dir}" style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:520px;margin:0 auto;color:#0f172a;line-height:1.6">
  <div style="padding:20px 0;text-align:center">
    <span style="font-size:20px;font-weight:700;color:#0f172a">Raqimo</span>
    <span style="color:#64748b"> · رقيمو</span>
  </div>
  <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:24px">${inner}</div>
  <div style="padding:16px 0;text-align:center;color:#94a3b8;font-size:12px">Raqimo · رقيمو</div>
</div>`;
}

/** Auto-reply to whoever filled the contact form. */
export function contactAutoReply(name: string, locale: Locale): { subject: string; html: string } {
  if (locale === 'ar') {
    return {
      subject: 'استلمنا رسالتك — رقيمو',
      html: shell(
        `<p>مرحباً ${esc(name)}،</p>
         <p>شكراً لتواصلك مع رقيمو. لقد استلمنا رسالتك وسيقوم فريقنا بالرد عليك في أقرب وقت ممكن.</p>
         <p>هذه رسالة تلقائية للتأكيد فقط — لا حاجة للرد عليها.</p>
         <p>تحياتنا،<br/>فريق رقيمو</p>`,
        'rtl',
      ),
    };
  }
  return {
    subject: 'We got your message — Raqimo',
    html: shell(
      `<p>Hi ${esc(name)},</p>
       <p>Thanks for reaching out to Raqimo. We've received your message and our team will get back to you as soon as we can.</p>
       <p>This is an automatic confirmation — there's no need to reply to it.</p>
       <p>Best,<br/>The Raqimo team</p>`,
      'ltr',
    ),
  };
}

/** Notification to the support inbox with the submission details. */
export function contactSupportNotification(input: {
  name: string; email: string; topicLabel: string; message: string; locale: Locale; ip?: string | null;
}): { subject: string; html: string } {
  return {
    subject: `[Contact · ${input.topicLabel}] ${input.name}`,
    html: shell(
      `<p style="margin:0 0 12px"><strong>New contact form submission</strong></p>
       <table style="width:100%;border-collapse:collapse;font-size:14px">
         <tr><td style="padding:4px 0;color:#64748b;width:120px">Name</td><td>${esc(input.name)}</td></tr>
         <tr><td style="padding:4px 0;color:#64748b">Email</td><td>${esc(input.email)}</td></tr>
         <tr><td style="padding:4px 0;color:#64748b">Topic</td><td>${esc(input.topicLabel)}</td></tr>
         <tr><td style="padding:4px 0;color:#64748b">Locale</td><td>${esc(input.locale)}</td></tr>
         <tr><td style="padding:4px 0;color:#64748b">IP</td><td>${esc(input.ip ?? '—')}</td></tr>
       </table>
       <p style="margin:16px 0 4px;color:#64748b;font-size:13px">Message</p>
       <div style="white-space:pre-wrap;background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:12px;font-size:14px">${esc(input.message)}</div>`,
      'ltr',
    ),
  };
}

/** Acknowledgement to the sender of a privacy/data request. */
export function privacyAck(name: string, locale: Locale): { subject: string; html: string } {
  if (locale === 'ar') {
    return {
      subject: 'استلمنا طلب الخصوصية الخاص بك — رقيمو',
      html: shell(
        `<p>مرحباً ${esc(name)}،</p>
         <p>استلمنا طلبك المتعلق ببياناتك الشخصية (الوصول أو التصدير أو التصحيح). سيقوم فريق الخصوصية بمراجعته والرد عليك خلال المدة التي يحددها القانون.</p>
         <p>تحياتنا،<br/>فريق رقيمو</p>`,
        'rtl',
      ),
    };
  }
  return {
    subject: 'We received your privacy request — Raqimo',
    html: shell(
      `<p>Hi ${esc(name)},</p>
       <p>We've received your request regarding your personal data (access, export, or correction). Our privacy team will review it and respond within the time the law allows.</p>
       <p>Best,<br/>The Raqimo team</p>`,
      'ltr',
    ),
  };
}

/** The 6-digit code that authorises a web-initiated account deletion. */
export function deletionOtp(code: string, locale: Locale): { subject: string; html: string } {
  const codeBox = `<div style="text-align:center;margin:20px 0">
    <span style="display:inline-block;font-size:28px;letter-spacing:8px;font-weight:700;background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:14px 22px">${esc(code)}</span>
  </div>`;
  if (locale === 'ar') {
    return {
      subject: 'رمز تأكيد حذف الحساب — رقيمو',
      html: shell(
        `<p>لقد طلبت حذف حسابك في رقيمو.</p>
         <p>أدخل هذا الرمز لتأكيد الحذف:</p>
         ${codeBox}
         <p style="color:#64748b;font-size:13px">تنتهي صلاحية الرمز خلال 15 دقيقة. إذا لم تطلب ذلك، تجاهل هذه الرسالة ولن يتم حذف أي شيء.</p>`,
        'rtl',
      ),
    };
  }
  return {
    subject: 'Confirm account deletion — Raqimo',
    html: shell(
      `<p>You asked to delete your Raqimo account.</p>
       <p>Enter this code to confirm the deletion:</p>
       ${codeBox}
       <p style="color:#64748b;font-size:13px">This code expires in 15 minutes. If you didn't request this, ignore this email — nothing will be deleted.</p>`,
      'ltr',
    ),
  };
}

/** Final confirmation that the account was deleted. */
export function deletionDone(locale: Locale): { subject: string; html: string } {
  if (locale === 'ar') {
    return {
      subject: 'تم حذف حسابك — رقيمو',
      html: shell(
        `<p>تم حذف حسابك في رقيمو وجميع بيانات الأنشطة التي تملكها بشكل نهائي.</p>
         <p>يتم إزالة النسخ الاحتياطية ضمن دورة التنظيف المعتادة. تُحفظ فقط السجلات التي يلزم القانون بالاحتفاظ بها.</p>
         <p>نأسف لرحيلك. تحياتنا،<br/>فريق رقيمو</p>`,
        'rtl',
      ),
    };
  }
  return {
    subject: 'Your account was deleted — Raqimo',
    html: shell(
      `<p>Your Raqimo account and all the business data you owned have been permanently deleted.</p>
       <p>Backups are removed on the normal cleanup cycle. Only records the law requires us to keep are retained.</p>
       <p>Sorry to see you go. Best,<br/>The Raqimo team</p>`,
      'ltr',
    ),
  };
}
