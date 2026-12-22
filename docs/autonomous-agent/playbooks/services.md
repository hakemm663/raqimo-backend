# Playbook: services (service businesses: clinics, salons, maintenance, cleaning, training, consulting)

Modules on by default: core + proposals, crm, tasks, attendance.
Typical team: 2–15. Roles `staff` (technicians/specialists), `sales`, `accountant`.

## A. Pitch hooks (Raqimo Teck selling to a service business)

- Default plan: **Pro 1,199** (CRM, proposals, attendance, up to 20 members). **Starter 799** for a single person
  with fewer than 50 invoices a month. **Business 2,999** if most bookings come from WhatsApp/Instagram.
- Hooks: "Every WhatsApp enquiry becomes a quote and a booked job." "Technicians check in by location and see
  only their jobs." "Reminders collect what customers owe you."
- Typical objection: "Our work is on the phone." Answer: the social inbox and the AI reply 24/7, then a person takes over.

## B. Day-one automations for a service business

1. An enquiry → a lead. The AI asks C, quotes catalog prices only, and proposes a time slot (a hand-off if no calendar).
2. Booking confirmed → a task assigned to the least-busy technician with the right job title + a reminder the day before.
3. Job done → an invoice + a payment link (approval), and a review request after 1 day.
4. Repeat-service customers (maintenance, sessions) → a follow-up at the service interval.
5. Owner digest: jobs today, overdue invoices, technician attendance.

## C. Qualifying questions for the service business's leads

| Key | EN | AR |
|---|---|---|
| `service_needed` | Which service do you need? | محتاج خدمة إيه؟ |
| `location` | Where are you located (area/city)? | حضرتك في منطقة إيه؟ |
| `preferred_time` | Which day and time suit you? | أنسب يوم ومعاد ليك إمتى؟ |
| `details` | Any details we should know (size, problem, number of people)? | في تفاصيل نعرفها (المساحة/المشكلة/العدد)؟ |
| `contact_phone` | Best number to confirm the booking? | رقم نأكد عليه الحجز؟ |

Fit: the service is in the catalog and the area is inside the service area (owner setting). Hand off for
emergencies, complaints, medical/legal advice, or prices not in the catalog.

## D. Deal-won / booking-confirmed task template (trigger `deal_won`)

| Title | role | job_title hint | due_days |
|---|---|---|---|
| Confirm the booking with the customer | sales | Reception | 0 |
| Assign specialist and prepare materials | staff | Technician | 0 |
| Deliver the service | staff | Technician | 1 |
| Issue the invoice and payment link | accountant | — | 1 |
| Ask for a review / feedback | sales | Reception | 2 |
| Schedule the next service follow-up | sales | Reception | 30 |
