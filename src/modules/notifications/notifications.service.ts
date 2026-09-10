import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { initializeApp, getApps, cert, App } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import { SupabaseService } from '../../supabase/supabase.service';
import { loadEnv } from '../../config/env';

/**
 * Firebase Cloud Messaging push notifications.
 *
 * Each device registers its FCM token by calling POST /notifications/token.
 * Tokens are stored on the profiles row so they follow the user, not the device
 * install. Multiple tokens per user are not tracked — last-registered wins,
 * which is fine for most mobile use cases.
 *
 * The module self-disables gracefully when FIREBASE_PROJECT_ID is absent so
 * the server still boots in environments that don't need FCM.
 */
@Injectable()
export class NotificationsService implements OnModuleInit {
  private readonly logger = new Logger(NotificationsService.name);
  private ready = false;
  private app?: App;

  constructor(private readonly supabase: SupabaseService) {}

  onModuleInit() {
    const env = loadEnv();
    if (!env.FIREBASE_PROJECT_ID || !env.FIREBASE_CLIENT_EMAIL || !env.FIREBASE_PRIVATE_KEY) {
      this.logger.warn('FCM disabled — set FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY to enable.');
      return;
    }

    const existing = getApps();
    this.app = existing.length
      ? existing[0]
      : initializeApp({
          credential: cert({
            projectId: env.FIREBASE_PROJECT_ID,
            clientEmail: env.FIREBASE_CLIENT_EMAIL,
            privateKey: env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
          }),
        });

    this.ready = true;
    this.logger.log(`FCM ready (project: ${env.FIREBASE_PROJECT_ID})`);
  }

  /** Save or refresh a device's FCM token. Called by the Flutter app on startup. */
  async saveToken(userId: string, fcmToken: string) {
    const { error } = await this.supabase
      .admin()
      .from('profiles')
      .update({ fcm_token: fcmToken, updated_at: new Date().toISOString() })
      .eq('id', userId);

    if (error) throw new BadRequestException(`Could not save token: ${error.message}`);
    return { saved: true };
  }

  /** Remove the FCM token (call on logout so the device stops receiving notifications). */
  async clearToken(userId: string) {
    await this.supabase
      .admin()
      .from('profiles')
      .update({ fcm_token: null, updated_at: new Date().toISOString() })
      .eq('id', userId);
    return { cleared: true };
  }

  /** Send a push notification to one user. Silently does nothing if FCM is disabled. */
  async sendToUser(
    userId: string,
    notification: { titleEn: string; titleAr: string; bodyEn: string; bodyAr: string },
    data?: Record<string, string>,
  ) {
    if (!this.ready) return;

    const { data: profile } = await this.supabase
      .admin()
      .from('profiles')
      .select('fcm_token, locale')
      .eq('id', userId)
      .maybeSingle();

    const token = profile?.fcm_token;
    if (!token) return;

    const isAr = profile?.locale === 'ar';
    const title = isAr ? notification.titleAr : notification.titleEn;
    const body  = isAr ? notification.bodyAr  : notification.bodyEn;

    try {
      await getMessaging(this.app).send({
        token,
        notification: { title, body },
        data: { ...data, click_action: 'FLUTTER_NOTIFICATION_CLICK' },
        android: { priority: 'high', notification: { channelId: 'raqimo_main' } },
        apns: { payload: { aps: { sound: 'default' } } },
      });
      this.logger.debug(`FCM sent to user ${userId.slice(0, 8)}…`);
    } catch (err) {
      if ((err as any)?.code === 'messaging/registration-token-not-registered') {
        await this.clearToken(userId);
      } else {
        this.logger.warn(`FCM send failed for ${userId.slice(0, 8)}…: ${String(err)}`);
      }
    }
  }

  /** Notify a business owner when a payment is received. */
  async notifyPaymentReceived(params: {
    businessOwnerId: string;
    invoiceNumber: string;
    amount: number;
    currency: string;
  }) {
    return this.sendToUser(
      params.businessOwnerId,
      {
        titleEn: 'Payment Received',
        titleAr: 'تم استلام دفعة',
        bodyEn: `${params.amount} ${params.currency} received for invoice ${params.invoiceNumber}`,
        bodyAr: `تم استلام ${params.amount} ${params.currency} للفاتورة ${params.invoiceNumber}`,
      },
      { type: 'payment_received', invoice_number: params.invoiceNumber },
    );
  }

  /** Notify owner of an overdue invoice. */
  async notifyInvoiceOverdue(params: {
    businessOwnerId: string;
    invoiceNumber: string;
    customerName: string;
    amountDue: number;
    currency: string;
  }) {
    return this.sendToUser(
      params.businessOwnerId,
      {
        titleEn: 'Invoice Overdue',
        titleAr: 'فاتورة متأخرة',
        bodyEn: `${params.customerName} owes ${params.amountDue} ${params.currency} (${params.invoiceNumber})`,
        bodyAr: `${params.customerName} مدين بـ ${params.amountDue} ${params.currency} (${params.invoiceNumber})`,
      },
      { type: 'overdue_alert', invoice_number: params.invoiceNumber },
    );
  }

  /** Notify after subscription activation via Paymob webhook. */
  async notifySubscriptionActivated(params: { businessOwnerId: string; plan: string }) {
    return this.sendToUser(
      params.businessOwnerId,
      {
        titleEn: 'Subscription Activated',
        titleAr: 'تم تفعيل الاشتراك',
        bodyEn: `Your Raqimo ${params.plan} plan is now active. Welcome!`,
        bodyAr: `تم تفعيل خطة ${params.plan} بنجاح. أهلاً بك!`,
      },
      { type: 'subscription_activated', plan: params.plan },
    );
  }
}
