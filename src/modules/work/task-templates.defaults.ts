import { BUSINESS_TYPES, BusinessType } from '../workspace/workspace.presets';

/** One onboarding step: who does it (member role or job title) and how many days after the trigger it is due. */
export interface TemplateItem {
  title: string;
  /** A member (access) role: admin, sales, staff, accountant, courier, cashier. Null = anyone / the owner. */
  role?: string | null;
  /** Who really does it, matched against business_members.job_title / employees.job_title|department first. */
  job_title?: string | null;
  /** Only create this item when the condition holds (see AutomationService.conditionHolds), e.g. 'wants_social_setup'. */
  condition?: string | null;
  due_days: number;
  priority?: 'none' | 'low' | 'medium' | 'high' | 'urgent';
  description?: string | null;
  estimate_minutes?: number | null;
}
export interface DefaultTemplate { name: string; trigger: 'deal_won' | 'invoice_paid'; items: TemplateItem[] }

/** `who` is 'role' or 'role/Job title' (job title = the assignment hint). */
const i = (title: string, who: string, due_days: number, priority: TemplateItem['priority'] = 'medium', estimate_minutes?: number): TemplateItem => {
  const [role, job_title] = who.split('/');
  return { title, role, ...(job_title ? { job_title } : {}), due_days, priority, ...(estimate_minutes ? { estimate_minutes } : {}) };
};

/**
 * Sensible onboarding checklists per business type, run when a deal is won
 * (or its invoice paid). The owner edits them under /work/task-templates;
 * A1's SPEC/playbooks are the product source for the wording.
 */
export const DEFAULT_TEMPLATES: Record<BusinessType, DefaultTemplate[]> = {
  agency: [{
    name: 'New client onboarding', trigger: 'deal_won', items: [
      i('Welcome call with the client and confirm scope', 'sales', 0, 'high', 30),
      i('Collect brand assets, logins and access', 'staff/Account manager', 1, 'high', 30),
      i('Set up the client account and workspace', 'admin', 1, 'high', 60),
      i('Kick-off plan and timeline shared with the client', 'admin', 2, 'medium', 60),
      i('First deliverable / content plan', 'staff/Creative', 5, 'medium', 240),
      i('Check payment and send the receipt', 'accountant', 1, 'medium', 15),
      i('Seven-day check-in with the client', 'sales', 7, 'medium', 20),
    ],
  }],
  freelancer: [{
    name: 'New client onboarding', trigger: 'deal_won', items: [
      i('Kick-off message and confirm scope', 'admin', 0, 'high', 20),
      i('Collect files and access from the client', 'admin', 1, 'high', 20),
      i('First draft / milestone 1', 'admin', 5, 'medium', 240),
      i('Send the invoice receipt', 'admin', 1, 'low', 10),
    ],
  }],
  services: [{
    name: 'New customer service setup', trigger: 'deal_won', items: [
      i('Confirm the appointment / service date with the customer', 'sales', 0, 'high', 15),
      i('Assign the technician and prepare materials', 'staff/Technician', 1, 'high', 30),
      i('Deliver the service and log notes', 'staff', 3, 'medium', 120),
      i('Collect payment and send the receipt', 'accountant', 3, 'medium', 15),
      i('Follow-up call for feedback', 'sales', 5, 'low', 10),
    ],
  }],
  retail: [{
    name: 'Large order fulfilment', trigger: 'invoice_paid', items: [
      i('Reserve stock for the order', 'staff', 0, 'high', 20),
      i('Pack and quality-check the order', 'staff', 1, 'medium', 30),
      i('Schedule the delivery', 'courier', 1, 'medium', 15),
      i('Thank-you message and review request', 'sales', 3, 'low', 10),
    ],
  }],
  pharmacy: [{
    name: 'Corporate / recurring order setup', trigger: 'deal_won', items: [
      i('Verify prescriptions / order list with the customer', 'staff/Pharmacist', 0, 'high', 20),
      i('Check batches and expiry for the order', 'staff', 0, 'high', 20),
      i('Prepare and deliver the order', 'courier', 1, 'medium', 30),
      i('Confirm payment and file the invoice', 'accountant', 1, 'medium', 10),
    ],
  }],
  furniture: [{
    name: 'Custom order production', trigger: 'deal_won', items: [
      i('Site visit and final measurements', 'staff/Designer', 2, 'high', 90),
      i('Confirm design, materials and colours with the customer', 'sales', 3, 'high', 30),
      i('Collect the deposit and send the receipt', 'accountant', 1, 'high', 15),
      i('Production start and workshop schedule', 'staff/Workshop', 5, 'medium', 60),
      i('Book delivery and installation', 'courier', 20, 'medium', 30),
      i('After-installation check-in', 'sales', 25, 'low', 10),
    ],
  }],
  restaurant: [{
    name: 'Catering / event order', trigger: 'deal_won', items: [
      i('Confirm menu, guest count and event time', 'sales', 0, 'high', 20),
      i('Order ingredients and plan prep', 'staff/Kitchen', 1, 'high', 45),
      i('Collect the deposit', 'accountant', 1, 'medium', 10),
      i('Arrange delivery / setup at the venue', 'courier', 2, 'medium', 30),
    ],
  }],
  ecommerce: [{
    name: 'B2B / bulk order onboarding', trigger: 'deal_won', items: [
      i('Confirm the order details and delivery address', 'sales', 0, 'high', 15),
      i('Reserve stock and pack the order', 'staff', 1, 'high', 45),
      i('Ship the order and share the tracking', 'courier', 2, 'medium', 20),
      i('Check payment and send the receipt', 'accountant', 1, 'medium', 10),
      i('Review request and re-order reminder', 'sales', 7, 'low', 10),
    ],
  }],
  other: [{
    name: 'New customer onboarding', trigger: 'deal_won', items: [
      i('Welcome the customer and confirm what they bought', 'sales', 0, 'high', 15),
      i('Prepare and deliver the work', 'staff', 3, 'medium', 120),
      i('Check payment and send the receipt', 'accountant', 1, 'medium', 10),
      i('Follow-up for feedback', 'sales', 7, 'low', 10),
    ],
  }],
};

export function defaultTemplatesFor(type: string | null | undefined): DefaultTemplate[] {
  const t = (BUSINESS_TYPES as readonly string[]).includes(type ?? '') ? (type as BusinessType) : 'other';
  return DEFAULT_TEMPLATES[t];
}

/**
 * Raqimo Teck (a business that SELLS Raqimo): A1's "Raqimo onboarding" checklist,
 * docs/autonomous-agent/playbooks/raqimo-teck.md §"Deal-won task template".
 * Seeded instead of the generic type default when the business profile is the Raqimo seller.
 */
export const RAQIMO_SELLER_TEMPLATES: DefaultTemplate[] = [{
  name: 'Raqimo onboarding', trigger: 'deal_won', items: [
    i('Confirm payment and send the receipt', 'accountant', 0, 'high', 10),
    i("Create the client's Raqimo workspace with the right business type", 'staff/Onboarding', 0, 'high', 30),
    i('Kick-off call: collect products/services, team list, logo, tax info', 'sales/Sales', 1, 'high', 45),
    i('Import products/services (Excel import) and opening stock', 'staff/Onboarding', 2, 'medium', 60),
    i("Invite the client's team and set their roles", 'staff/Onboarding', 3, 'medium', 30),
    { ...i('Connect WhatsApp / Instagram / Messenger and run the health check', 'staff/Support', 4, 'medium', 60), condition: 'wants_social_setup' },
    { ...i("Design 3 launch posts announcing the client's new channels", 'staff/Creative', 5, 'medium', 120), condition: 'wants_social_setup' },
    i('30-minute training session (invoices, POS/CRM, AI assistant)', 'staff/Support', 5, 'medium', 30),
    i('Day-7 check-in: usage review and upgrade opportunity', 'sales/Sales', 7, 'medium', 20),
  ],
}];

/** Which defaults to seed: the Raqimo seller preset when it applies, else the business type's. */
export function seedTemplatesFor(type: string | null | undefined, raqimoSeller: boolean): { preset: string; templates: DefaultTemplate[] } {
  return raqimoSeller ? { preset: 'raqimo_seller', templates: RAQIMO_SELLER_TEMPLATES } : { preset: type || 'other', templates: defaultTemplatesFor(type) };
}
