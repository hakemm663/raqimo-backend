import { IsEmail, IsIn, IsOptional, IsString, Length, MaxLength } from 'class-validator';

/**
 * Accepted contact topics — English labels the site sends, plus the Arabic
 * labels, all mapped to a canonical key stored in the database. The web sends
 * the label; the backend normalises it.
 */
export const TOPIC_MAP: Record<string, 'support' | 'sales' | 'privacy' | 'account_deletion' | 'other'> = {
  'Support': 'support',
  'Sales': 'sales',
  'Privacy request': 'privacy',
  'Account deletion': 'account_deletion',
  'Other': 'other',
  // Arabic labels used by the /ar site.
  'الدعم': 'support',
  'المبيعات': 'sales',
  'طلب خصوصية': 'privacy',
  'حذف الحساب': 'account_deletion',
  'أخرى': 'other',
};

export const CONTACT_TOPICS = Object.keys(TOPIC_MAP);

export class ContactDto {
  @IsString()
  @Length(1, 120)
  name!: string;

  @IsEmail({}, { message: 'A valid email is required.' })
  @MaxLength(254)
  email!: string;

  @IsString()
  @IsIn(CONTACT_TOPICS, { message: 'Unknown topic.' })
  topic!: string;

  @IsString()
  @Length(1, 4000)
  message!: string;

  @IsIn(['en', 'ar'])
  locale!: 'en' | 'ar';

  /**
   * Honeypot. The web strips it before posting; a real browser never fills it.
   * If it arrives non-empty the submission is a bot — the backend silently
   * accepts (200) and drops it. Optional so a legitimate (empty/absent) post
   * passes validation.
   */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  company_website?: string;
}

export class AccountDeletionRequestDto {
  @IsEmail({}, { message: 'A valid email is required.' })
  @MaxLength(254)
  email!: string;

  @IsOptional()
  @IsIn(['en', 'ar'])
  locale?: 'en' | 'ar';
}

export class AccountDeletionConfirmDto {
  @IsEmail({}, { message: 'A valid email is required.' })
  @MaxLength(254)
  email!: string;

  /** The 6-digit code emailed to the account holder. */
  @IsString()
  @Length(6, 6, { message: 'Enter the 6-digit code.' })
  code!: string;

  @IsOptional()
  @IsIn(['en', 'ar'])
  locale?: 'en' | 'ar';
}
