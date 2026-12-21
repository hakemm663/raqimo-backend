"""Raqimo tools for the agent.

READ tools call the Raqimo API as the signed-in person (their token, their
business, their role → Postgres RLS decides what they may see).
ACTION tools never write: they become proposals that the person confirms in
Raqimo (POST /ai/confirm/:id), where the backend validates and executes them.
"""
from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass
from typing import Any, Callable

import httpx

API_URL = os.getenv("RAQIMO_API_URL", "").rstrip("/")  # e.g. https://api.raqmio.com/api/v1 — never from a request

ISO_DATE = {"type": "string", "format": "date"}
UUID = {"type": "string"}
TASK_STATUSES = ["backlog", "todo", "in_progress", "review", "blocked", "done", "cancelled"]
TASK_PRIORITIES = ["none", "low", "medium", "high", "urgent"]


def _fn(name: str, description: str, props: dict | None = None, required: list[str] | None = None) -> dict:
    return {"type": "function", "function": {"name": name, "description": description,
            "parameters": {"type": "object", "properties": props or {}, "required": required or []}}}


# name → (definition, path builder(args) → (path, query))
READ: dict[str, tuple[dict, Callable[[dict], tuple[str, dict]]]] = {
    "business_snapshot": (_fn("business_snapshot", "Money this period: invoiced, collected, expenses, net cash, what customers owe, collection rate, trend.",
                              {"period": {"type": "string", "enum": ["month", "30d", "quarter", "ytd", "all"]}}),
                          lambda a: ("/reports/home", {"period": a.get("period", "month")})),
    "list_invoices": (_fn("list_invoices", "Invoices with number, customer, status, total, paid, balance due, due date.",
                          {"status": {"type": "string", "enum": ["open", "draft", "sent", "partial", "paid", "overdue", "void"]},
                           "search": {"type": "string"}, "limit": {"type": "integer", "maximum": 50}}),
                      lambda a: ("/invoices", {"status": a.get("status"), "search": a.get("search"), "limit": min(int(a.get("limit", 20)), 50)})),
    "receivables_aging": (_fn("receivables_aging", "Unpaid balances by how late they are (current, 1-30, 31-60, 61-90, 90+ days)."),
                          lambda a: ("/reports/receivables-aging", {})),
    "top_debtors": (_fn("top_debtors", "Customers who owe the most now: open balance, oldest overdue days.", {"limit": {"type": "integer"}}),
                    lambda a: ("/reports/top-debtors", {"limit": min(max(int(a.get("limit") or 5), 1), 20)})),
    "cash_flow_forecast": (_fn("cash_flow_forecast", "Expected cash in/out for the next N days from open invoices and recurring costs.",
                               {"days": {"type": "integer", "enum": [30, 60, 90]}}),
                           lambda a: ("/reports/cash-flow-forecast", {"days": a.get("days", 30)})),
    "top_customers": (_fn("top_customers", "Customers ranked by revenue in a date range.", {"from": ISO_DATE, "to": ISO_DATE}),
                      lambda a: ("/reports/top-customers", {"from": a.get("from"), "to": a.get("to")})),
    "top_products": (_fn("top_products", "Products/services ranked by revenue in a date range.", {"from": ISO_DATE, "to": ISO_DATE}),
                     lambda a: ("/reports/top-products", {"from": a.get("from"), "to": a.get("to")})),
    "expenses_by_category": (_fn("expenses_by_category", "Spending grouped by category in a date range.", {"from": ISO_DATE, "to": ISO_DATE}),
                             lambda a: ("/reports/expenses-by-category", {"from": a.get("from"), "to": a.get("to")})),
    "list_expenses": (_fn("list_expenses", "Individual expenses (newest first).",
                          {"search": {"type": "string"}, "category": {"type": "string"}, "from": ISO_DATE, "to": ISO_DATE}),
                      lambda a: ("/expenses", {"search": a.get("search"), "category": a.get("category"), "from": a.get("from"), "to": a.get("to"), "limit": 30})),
    "find_customers": (_fn("find_customers", "Search people/customers/leads by name, phone, email or company. Returns ids, stage, what they owe.",
                           {"search": {"type": "string"}, "stage": {"type": "string", "enum": ["lead", "prospect", "customer", "inactive"]}}),
                       lambda a: ("/customers", {"search": a.get("search"), "stage": a.get("stage"), "limit": 20})),
    "customer_statement": (_fn("customer_statement", "One customer's invoices, paid and outstanding totals.", {"customer_id": UUID}, ["customer_id"]),
                           lambda a: (f"/customers/{_uuid(a['customer_id'])}/statement", {})),
    "sales_overview": (_fn("sales_overview", "Sales pipeline: leads funnel, sources, open deals value, won this month, follow-ups due, top deals."),
                       lambda a: ("/crm/overview", {})),
    "list_deals": (_fn("list_deals", "Deals with id, title, customer, value, stage, expected close.",
                       {"status": {"type": "string", "enum": ["open", "closed"]}, "search": {"type": "string"}}),
                   lambda a: ("/crm/deals", {"status": a.get("status", "open"), "search": a.get("search"), "limit": 30})),
    "list_follow_ups": (_fn("list_follow_ups", "Scheduled follow-ups/calls with id, who, due date.",
                            {"state": {"type": "string", "enum": ["overdue", "today", "upcoming", "open"]}}),
                        lambda a: ("/crm/activities", {"state": a.get("state", "open"), "limit": 30})),
    "team_overview": (_fn("team_overview", "Team today: present, late, on leave, pending leave requests, directory."),
                      lambda a: ("/hr/overview", {})),
    "list_leave_requests": (_fn("list_leave_requests", "Leave requests with id, employee, dates, status.",
                                {"status": {"type": "string", "enum": ["pending", "approved", "rejected", "cancelled"]}}),
                            lambda a: ("/hr/leave", {"status": a.get("status", "pending"), "limit": 30})),
    "list_tasks": (_fn("list_tasks", "Tasks with id, title, status, priority, project, assignee, due date. Filter by due window, status, priority, project, mine, tag or text.",
                       {"due": {"type": "string", "enum": ["open", "overdue", "today", "week", "all"]},
                        "status": {"type": "string", "enum": TASK_STATUSES},
                        "priority": {"type": "string", "enum": TASK_PRIORITIES},
                        "project_id": UUID, "mine": {"type": "boolean"}, "tag": {"type": "string"}, "search": {"type": "string"}}),
                   lambda a: ("/work/tasks", {"due": a.get("due", "open"), "status": _enum(a.get("status"), TASK_STATUSES),
                                              "priority": _enum(a.get("priority"), TASK_PRIORITIES),
                                              "projectId": _uuid(a["project_id"]) if a.get("project_id") else None,
                                              "assignee": "me" if a.get("mine") else None, "tag": a.get("tag"),
                                              "search": a.get("search"), "limit": 30})),
    "tasks_overview": (_fn("tasks_overview", "Work at a glance: open, overdue, due today/this week, done this week, my tasks, projects at risk, upcoming milestones."),
                       lambda a: ("/work/overview", {})),
    "list_projects": (_fn("list_projects", "Projects with id, status, due date and progress (% of tasks done).",
                          {"status": {"type": "string", "enum": ["planning", "active", "on_hold", "done", "cancelled", "archived"]},
                           "search": {"type": "string"}}),
                      lambda a: ("/work/projects", {"status": a.get("status"), "search": a.get("search"), "limit": 30})),
    "team_workload": (_fn("team_workload", "Per team member: active and overdue tasks, estimated hours due this week, on leave today."),
                      lambda a: ("/work/workload", {})),
    "list_products": (_fn("list_products", "Products/services with id, price, stock.", {"search": {"type": "string"}}),
                      lambda a: ("/products", {"search": a.get("search"), "limit": 30})),
    "low_stock": (_fn("low_stock", "Products at or below their reorder level."), lambda a: ("/commerce/stock/low", {})),
    "social_channels": (_fn("social_channels", "Connected WhatsApp numbers, Facebook Pages and Instagram accounts: status, whether they need reconnecting and why."),
                        lambda a: ("/social/status", {})),
    "recurring_invoices": (_fn("recurring_invoices", "Recurring invoice schedules: customer, amount lines, frequency, next invoice date, status (active/paused/ended), last error.",
                               {"status": {"type": "string", "enum": ["active", "paused", "ended"]}}),
                           lambda a: ("/recurring-invoices", {"status": _enum(a.get("status"), ("active", "paused", "ended")), "limit": 30})),
    "budget_status": (_fn("budget_status", "Monthly expense budgets: spent, remaining, % used, month-end forecast, status (ok / on_track_to_exceed / warning / exceeded), and spending with no budget.",
                          {"month": ISO_DATE}),
                      lambda a: ("/expense-budgets", {"month": a.get("month")})),
    "unusual_expenses": (_fn("unusual_expenses", "Expenses Raqimo flagged as unusually large for their category (3x the usual or more)."),
                         lambda a: ("/expenses", {"unusual": "true", "limit": 20})),
    "profit_loss": (_fn("profit_loss", "Full income statement: revenue (gross, discounts, net, VAT collected), operating expenses by category, and operating profit. Business currency only.",
                        {"from": ISO_DATE, "to": ISO_DATE,
                         "period": {"type": "string", "enum": ["month", "30d", "quarter", "ytd", "all"]}}),
                   lambda a: ("/reports/profit-loss", {"from": a.get("from"), "to": a.get("to"), "period": a.get("period")})),
    "eta_readiness": (_fn("eta_readiness", "Whether the business is ready to submit e-invoices to the Egyptian Tax Authority (ETA/ITIDA): missing tax-profile fields, and what share of recent invoices have VAT applied, buyer tax IDs, and EGP currency."),
                      lambda a: ("/reports/eta-readiness", {})),
    "payment_reminders": (_fn("payment_reminders", "Automatic payment reminders sent to customers (email/WhatsApp): sent, failed or skipped with the reason, newest first.",
                              {"status": {"type": "string", "enum": ["sent", "failed", "skipped", "pending"]}}),
                          lambda a: ("/invoice-reminders", {"status": _enum(a.get("status"), ("sent", "failed", "skipped", "pending")), "limit": 30})),
    "hot_leads": (_fn("hot_leads", "Open leads ranked by lead score (0-100, hot/warm/cold) with the reasons behind each score: source, recency, engagement, value.",
                      {"band": {"type": "string", "enum": ["hot", "warm", "cold"]}}),
                  lambda a: ("/customers", {"stages": "lead,prospect", "sort": "score", "band": _enum(a.get("band"), ("hot", "warm", "cold")), "limit": 20})),
    "lead_sources": (_fn("lead_sources", "Where leads come from and what they are worth: leads, won deals, won value, invoiced revenue, ad spend, cost per lead and ROAS, by source, ad campaign or ad. Revenue counts invoices of leads whose first ad touch was that campaign.",
                         {"group": {"type": "string", "enum": ["source", "campaign", "ad"]},
                          "from": ISO_DATE, "to": ISO_DATE}),
                     lambda a: ("/social/ads/attribution", {"group": _enum(a.get("group"), ("source", "campaign", "ad")),
                                                           "from": a.get("from"), "to": a.get("to")})),
    "inbox_overview": (_fn("inbox_overview", "Customer chats right now: open, unassigned, waiting for a reply, past the reply target (SLA), per team member."),
                       lambda a: ("/social/inbox/stats", {})),
    "social_inbox": (_fn("social_inbox", "Customer chats from WhatsApp/Messenger/Instagram (unread first).",
                         {"unread_only": {"type": "boolean"}}),
                     lambda a: ("/social/conversations", {"unread": "true" if a.get("unread_only") else None, "limit": 20})),
    "list_orders": (_fn("list_orders", "Customer orders with id, customer, status, items summary, total, and fulfillment status.",
                        {"status": {"type": "string", "enum": ["pending", "confirmed", "shipped", "delivered", "cancelled", "refunded"]},
                         "search": {"type": "string"}}),
                   lambda a: ("/commerce/orders", {"status": a.get("status"), "search": a.get("search"), "limit": 30})),
    "payroll_summary": (_fn("payroll_summary", "Monthly payroll for all active employees: base salary, gross, deductions, net, whether paid. Admin only.",
                            {"month": {"type": "string", "pattern": r"^\d{4}-\d{2}$", "description": "YYYY-MM, default current month"}}),
                        lambda a: ("/hr/payroll/summary", {"month": a.get("month")})),
    "list_deliveries": (_fn("list_deliveries", "Active and recent deliveries: status, courier, customer, address. Good for ops owners tracking fulfillment.",
                            {"status": {"type": "string", "enum": ["pending", "assigned", "picked_up", "in_transit", "delivered", "failed", "cancelled"]}}),
                        lambda a: ("/deliveries", {"status": a.get("status"), "limit": 30})),
    "list_proposals": (_fn("list_proposals", "Proposals/quotations sent to clients: title, status, total, customer, deal link. Use for freelancers and agencies tracking sales pipeline.",
                           {"status": {"type": "string", "enum": ["draft", "sent", "accepted", "rejected", "expired", "converted"]},
                            "customer_id": UUID}),
                       lambda a: ("/proposals", {"status": a.get("status"), "customer_id": a.get("customer_id"), "limit": 30})),
}

ACTIONS: dict[str, dict] = {
    "create_invoice": _fn("create_invoice", "Prepare an invoice (not saved until the owner confirms).", {
        "customer_name": {"type": "string"}, "customer_id": UUID,
        "items": {"type": "array", "items": {"type": "object", "properties": {
            "description": {"type": "string"}, "quantity": {"type": "number", "minimum": 0.001}, "unit_price": {"type": "number", "minimum": 0}},
            "required": ["description", "quantity", "unit_price"]}},
        "due_date": ISO_DATE, "notes": {"type": "string"}, "discount": {"type": "number", "minimum": 0}}, ["customer_name", "items"]),
    "record_expense": _fn("record_expense", "Prepare an expense.", {
        "amount": {"type": "number", "minimum": 0.01}, "category": {"type": "string"}, "description": {"type": "string"}, "spent_at": ISO_DATE},
        ["amount", "category"]),
    "record_payment": _fn("record_payment", "Prepare a payment received against an invoice.", {
        "invoice_number": {"type": "string"}, "amount": {"type": "number", "minimum": 0.01},
        "method": {"type": "string", "enum": ["cash", "bank_transfer", "instapay", "card", "mobile_wallet", "cheque", "other"]}, "paid_at": ISO_DATE},
        ["invoice_number", "amount"]),
    "create_customer": _fn("create_customer", "Prepare a new customer.", {
        "name": {"type": "string"}, "name_ar": {"type": "string"}, "phone": {"type": "string"}, "email": {"type": "string"},
        "company": {"type": "string"}, "notes": {"type": "string"}}, ["name"]),
    "void_invoice": _fn("void_invoice", "Prepare voiding an invoice.", {"invoice_number": {"type": "string"}, "reason": {"type": "string"}}, ["invoice_number"]),
    "edit_invoice": _fn("edit_invoice", "Prepare changing an invoice's due date, notes or discount.", {
        "invoice_number": {"type": "string"}, "due_date": ISO_DATE, "notes": {"type": "string"}, "discount": {"type": "number", "minimum": 0}},
        ["invoice_number"]),
    "send_payment_reminder": _fn("send_payment_reminder", "Prepare a WhatsApp payment reminder for an unpaid invoice.", {
        "invoice_number": {"type": "string"}, "language": {"type": "string", "enum": ["ar", "en"]}, "note": {"type": "string"}}, ["invoice_number"]),
    "create_lead": _fn("create_lead", "Prepare a new sales lead.", {
        "name": {"type": "string"}, "phone": {"type": "string"}, "email": {"type": "string"}, "company": {"type": "string"},
        "source": {"type": "string", "enum": ["instagram", "facebook", "whatsapp", "tiktok", "website", "referral", "walk_in", "phone", "event", "other"]},
        "estimated_value": {"type": "number", "minimum": 0}, "notes": {"type": "string"}}, ["name"]),
    "update_lead_status": _fn("update_lead_status", "Prepare changing a lead's status.", {
        "customer_id": UUID, "status": {"type": "string", "enum": ["new", "contacted", "qualified", "unqualified"]}}, ["customer_id", "status"]),
    "qualify_lead": _fn("qualify_lead", "Prepare qualifying a lead into a prospect, optionally opening a deal.", {
        "customer_id": UUID, "company_name": {"type": "string"}, "deal_title": {"type": "string"}, "deal_value": {"type": "number", "minimum": 0}},
        ["customer_id"]),
    "create_deal": _fn("create_deal", "Prepare a new deal for a customer.", {
        "title": {"type": "string"}, "customer_id": UUID, "value": {"type": "number", "minimum": 0}, "expected_close": ISO_DATE},
        ["title", "customer_id"]),
    "move_deal": _fn("move_deal", "Prepare moving a deal to another stage (lost needs a reason).", {
        "deal_id": UUID, "stage": {"type": "string", "enum": ["new", "qualified", "proposal", "negotiation", "won", "lost"]},
        "lost_reason": {"type": "string"}}, ["deal_id", "stage"]),
    "schedule_follow_up": _fn("schedule_follow_up", "Prepare a follow-up (call/meeting/WhatsApp) at a date and time.", {
        "title": {"type": "string"}, "due_at": {"type": "string", "description": "ISO date-time, Cairo time if no offset"},
        "kind": {"type": "string", "enum": ["follow_up", "call", "meeting", "whatsapp", "email"]},
        "customer_id": UUID, "deal_id": UUID, "notes": {"type": "string"}}, ["title", "due_at"]),
    "log_activity": _fn("log_activity", "Prepare logging something that already happened (a call, meeting, message, note).", {
        "kind": {"type": "string", "enum": ["call", "meeting", "whatsapp", "email", "note"]}, "title": {"type": "string"},
        "notes": {"type": "string"}, "customer_id": UUID, "deal_id": UUID}, ["kind", "title"]),
    "complete_follow_up": _fn("complete_follow_up", "Prepare marking a follow-up as done.", {"activity_id": UUID}, ["activity_id"]),
    "create_task": _fn("create_task", "Prepare a task, optionally in a project, for a team member, with a due date.", {
        "title": {"type": "string"}, "description": {"type": "string"}, "due_date": ISO_DATE, "start_date": ISO_DATE,
        "priority": {"type": "string", "enum": TASK_PRIORITIES}, "project_id": UUID,
        "assignee_user_id": {"type": "string", "description": "user id from team_workload; omit to assign to me"},
        "estimate_minutes": {"type": "integer", "minimum": 0, "maximum": 100000}}, ["title"]),
    "update_task_status": _fn("update_task_status", "Prepare moving a task to another status (e.g. done).", {
        "task_id": UUID, "status": {"type": "string", "enum": TASK_STATUSES}}, ["task_id", "status"]),
    "add_task_comment": _fn("add_task_comment", "Prepare a comment on a task.", {
        "task_id": UUID, "body": {"type": "string"}}, ["task_id", "body"]),
    "decide_leave": _fn("decide_leave", "Prepare approving or rejecting a leave request.", {
        "leave_id": UUID, "decision": {"type": "string", "enum": ["approved", "rejected"]}}, ["leave_id", "decision"]),
    "assign_conversation": _fn("assign_conversation", "Prepare handing a customer chat to a team member (owner, admin or sales).", {
        "conversation_id": UUID, "user_id": {"type": "string", "description": "user id from inbox_overview or team_workload"}},
        ["conversation_id", "user_id"]),
    "reply_to_chat": _fn("reply_to_chat", "Prepare a reply to a customer chat (WhatsApp/Messenger/Instagram).", {
        "conversation_id": UUID, "text": {"type": "string"}}, ["conversation_id", "text"]),
    "create_recurring_invoice": _fn("create_recurring_invoice", "Prepare a recurring invoice for a customer (e.g. a monthly retainer). The first invoice is issued on start_date.", {
        "customer_id": UUID, "name": {"type": "string"},
        "items": {"type": "array", "items": {"type": "object", "properties": {
            "description": {"type": "string"}, "quantity": {"type": "number"}, "unit_price": {"type": "number"}}}},
        "frequency": {"type": "string", "enum": ["weekly", "monthly", "quarterly", "yearly"]},
        "start_date": ISO_DATE, "issue_as": {"type": "string", "enum": ["sent", "draft"]},
        "due_days": {"type": "integer"}, "max_occurrences": {"type": "integer"}},
        ["customer_id", "items", "frequency"]),
    "set_recurring_invoice_status": _fn("set_recurring_invoice_status", "Prepare pausing or resuming a recurring invoice (resuming skips missed periods).", {
        "recurring_id": UUID, "status": {"type": "string", "enum": ["active", "paused"]}}, ["recurring_id", "status"]),
    "set_budget": _fn("set_budget", "Prepare setting a monthly expense budget for a category (or all spending when category is omitted). Updates the existing budget for that category.", {
        "category": {"type": "string"}, "amount": {"type": "number"}, "alert_pct": {"type": "integer", "description": "warn at this % (50-100), default 80"}},
        ["amount"]),
    "set_customer_reminders": _fn("set_customer_reminders", "Prepare turning automatic payment reminders off (or back on) for one customer.", {
        "customer_id": UUID, "enabled": {"type": "boolean"}}, ["customer_id", "enabled"]),
    "start_project_from_deal": _fn("start_project_from_deal", "Prepare starting a project from a deal (usually won): customer, owner and budget carry over. Owner/admin only.", {
        "deal_id": UUID, "name": {"type": "string", "description": "default: the deal title"},
        "start_date": ISO_DATE, "due_date": ISO_DATE}, ["deal_id"]),
    "adjust_stock": _fn("adjust_stock", "Prepare a stock movement: add or remove units for a product (use list_products to get the id). Positive qty_change adds stock (purchase/return), negative removes it (adjustment).", {
        "product_id": UUID,
        "qty_change": {"type": "number", "description": "Units to add (positive) or remove (negative); cannot be 0"},
        "reason": {"type": "string", "enum": ["purchase", "adjustment", "return"]},
        "note": {"type": "string", "description": "Optional short note"}},
        ["product_id", "qty_change"]),
    "create_proposal": _fn("create_proposal", "Prepare a proposal/quotation for a client (not saved until the owner confirms). Freelancers and agencies send these before converting to an invoice.", {
        "title": {"type": "string", "description": "Short title for the proposal, e.g. 'Website redesign Q1 2027'"},
        "customer_id": UUID,
        "deal_id": {**UUID, "description": "Optional deal this proposal is attached to"},
        "currency": {"type": "string", "enum": ["EGP", "USD", "SAR", "AED", "EUR"]},
        "discount": {"type": "number", "minimum": 0, "description": "Flat discount amount"},
        "valid_until": {**ISO_DATE, "description": "Expiry date for the proposal"},
        "notes": {"type": "string"},
        "items": {"type": "array", "items": {"type": "object", "properties": {
            "description": {"type": "string"},
            "quantity": {"type": "number", "minimum": 0.001},
            "unit_price": {"type": "number", "minimum": 0}},
            "required": ["description", "quantity", "unit_price"]},
            "minItems": 1}},
        ["title", "items"]),
}


# Short descriptions: every word here is sent to the model on every call (tokens per minute are capped).
DESC: dict[str, str] = {
    "business_snapshot": "Money this period: invoiced, collected, expenses, net, owed to you, trend.",
    "list_invoices": "Invoices: number, customer, status, total, balance, due date.",
    "receivables_aging": "Unpaid totals by lateness bucket.",
    "cash_flow_forecast": "Expected cash in/out for the next N days.",
    "top_customers": "Customers ranked by revenue.",
    "top_products": "Products ranked by revenue.",
    "expenses_by_category": "Spending per category.",
    "list_expenses": "Expenses, newest first.",
    "find_customers": "Search customers/leads; ids, stage, what they owe.",
    "customer_statement": "One customer's invoices and balance.",
    "sales_overview": "Pipeline: leads funnel, open deals, won this month, follow-ups due.",
    "list_deals": "Deals: id, title, customer, value, stage.",
    "list_follow_ups": "Follow-ups/calls: id, who, due.",
    "team_overview": "Team today: present, late, on leave, pending leave.",
    "list_leave_requests": "Leave requests: id, employee, dates, status.",
    "list_tasks": "Tasks: id, title, status, priority, assignee, due.",
    "tasks_overview": "Work at a glance: open, overdue, due soon, projects at risk.",
    "list_projects": "Projects: id, status, due, progress.",
    "team_workload": "Per member: active/overdue tasks, hours due, on leave; user ids.",
    "list_products": "Products: id, price, stock.",
    "low_stock": "Products at/below reorder level.",
    "social_channels": "Connected WhatsApp/Facebook/Instagram channels and their health.",
    "recurring_invoices": "Recurring invoice schedules.",
    "budget_status": "Monthly budgets: spent, remaining, forecast, status.",
    "unusual_expenses": "Expenses flagged as unusually large.",
    "profit_loss": "Income statement: revenue, VAT, expenses by category, profit.",
    "eta_readiness": "Readiness for Egyptian e-invoicing (ETA).",
    "payment_reminders": "Automatic payment reminders sent/failed/skipped.",
    "hot_leads": "Open leads ranked by score with reasons.",
    "lead_sources": "Leads, won value, revenue, ad spend and ROAS by source/campaign/ad.",
    "inbox_overview": "Chats now: open, unassigned, waiting, past SLA, per member; user ids.",
    "social_inbox": "Customer chats, unread first.",
    "list_orders": "Orders: id, customer, status, total, fulfillment.",
    "payroll_summary": "Monthly payroll: gross, deductions, net, paid.",
    "list_deliveries": "Deliveries: status, courier, customer.",
    "list_proposals": "Proposals/quotes: title, status, total, customer.",
    "create_invoice": "Prepare an invoice.",
    "record_expense": "Prepare an expense.",
    "record_payment": "Prepare a payment against an invoice.",
    "create_customer": "Prepare a new customer.",
    "void_invoice": "Prepare voiding an invoice.",
    "edit_invoice": "Prepare changing an invoice's due date, notes or discount.",
    "send_payment_reminder": "Prepare a WhatsApp payment reminder.",
    "create_lead": "Prepare a new lead.",
    "update_lead_status": "Prepare a lead status change.",
    "qualify_lead": "Prepare qualifying a lead (optionally open a deal).",
    "create_deal": "Prepare a deal.",
    "move_deal": "Prepare moving a deal stage (lost needs a reason).",
    "schedule_follow_up": "Prepare a follow-up at a date/time.",
    "log_activity": "Prepare logging a past call/meeting/message/note.",
    "complete_follow_up": "Prepare marking a follow-up done.",
    "create_task": "Prepare a task.",
    "update_task_status": "Prepare a task status change.",
    "add_task_comment": "Prepare a task comment.",
    "decide_leave": "Prepare approving/rejecting leave.",
    "assign_conversation": "Prepare assigning a chat to a member.",
    "reply_to_chat": "Prepare a reply to a customer chat.",
    "create_recurring_invoice": "Prepare a recurring invoice.",
    "set_recurring_invoice_status": "Prepare pausing/resuming a recurring invoice.",
    "set_budget": "Prepare a monthly budget (category optional).",
    "set_customer_reminders": "Prepare turning a customer's payment reminders on/off.",
    "start_project_from_deal": "Prepare a project from a deal.",
    "adjust_stock": "Prepare a stock change (+ adds, - removes).",
    "create_proposal": "Prepare a proposal/quote.",
}
# The only parameter hints worth their tokens; every other parameter is self-describing.
PARAM_DESC = {"due_at": "ISO date-time, Cairo", "assignee_user_id": "omit = me", "qty_change": "+ adds, - removes",
              "month": "YYYY-MM", "user_id": "from inbox_overview/team_workload"}
_DROP = ("minimum", "maximum", "minItems", "pattern")


def _slim_schema(name: str, schema: Any) -> Any:
    if not isinstance(schema, dict):
        return schema
    out = {k: v for k, v in schema.items() if k not in _DROP and k != "description"}
    if "properties" in out:
        out["properties"] = {p: _slim_schema(p, v) for p, v in out["properties"].items()}
    if isinstance(out.get("items"), dict):
        out["items"] = _slim_schema(name, out["items"])
    if name in PARAM_DESC and out.get("type") != "object" and out.get("format") != "date":
        out["description"] = PARAM_DESC[name]
    return out


def _slim(defn: dict) -> dict:
    f = defn["function"]
    return {"type": "function", "function": {"name": f["name"], "description": DESC.get(f["name"], f["description"]),
                                             "parameters": _slim_schema("", f["parameters"])}}


READ = {n: (_slim(d), path) for n, (d, path) in READ.items()}
ACTIONS = {n: _slim(d) for n, d in ACTIONS.items()}


def _enum(v: Any, allowed: list[str]) -> str | None:
    return v if isinstance(v, str) and v in allowed else None


def _uuid(v: Any) -> str:
    s = str(v)
    if not re.fullmatch(r"[0-9a-fA-F-]{36}", s):
        raise ValueError("invalid id")
    return s


def tool_defs(allowed_actions: list[str] | None) -> list[dict]:
    acts = [d for n, d in ACTIONS.items() if allowed_actions is None or n in allowed_actions]
    return [d for d, _ in READ.values()] + acts


# Bookkeeping fields the model never needs; every character of a tool result is re-sent on the next call.
_NOISE = {"business_id", "created_by", "updated_by", "updated_at", "deleted_at", "metadata", "raw", "search_vector",
          "avatar_url", "logo_url", "user_agent", "tenant_id"}
MAX_ROWS = 12
MAX_CHARS = 2500


def _strip(v: Any, depth: int = 0) -> Any:
    if isinstance(v, dict):
        return {k: _strip(x, depth + 1) for k, x in v.items() if k not in _NOISE and x not in (None, "", [], {})}
    if isinstance(v, list):
        return [_strip(x, depth + 1) for x in v[:MAX_ROWS]]
    return v


def compact(value: Any, limit: int = MAX_CHARS) -> str:
    """Keep tool results small: first rows of lists, no bookkeeping fields or empty values, then a hard cap."""
    if isinstance(value, dict) and isinstance(value.get("data"), list):
        total = len(value["data"])
        value = {**value, "data": value["data"][:MAX_ROWS]}
        if total > MAX_ROWS:
            value["shown"] = f"{MAX_ROWS} of {total}+"
    value = _strip(value)
    text = json.dumps(value, ensure_ascii=False, default=str, separators=(",", ":"))
    return text if len(text) <= limit else text[:limit] + '…"(truncated)"'


@dataclass
class ReadResult:
    """`text` goes back to the model; `value` stays server-side (for the step summary); `error` is a code."""
    text: str
    value: Any = None
    error: str | None = None


def _fail(code: str, legacy: str | None = None) -> ReadResult:
    return ReadResult(json.dumps({"error": legacy or code}), None, code)


async def read(name: str, args: dict, token: str, business_id: str, timeout: float = 15) -> ReadResult:
    """Call one READ tool as the person. Never raises: a failure is a result the model can explain."""
    if not API_URL:
        return _fail("data_unavailable")
    try:
        path, query = READ[name][1](args)
    except (KeyError, ValueError, TypeError):
        return _fail("invalid_arguments")
    params = {k: v for k, v in query.items() if v not in (None, "")}
    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            r = await client.get(f"{API_URL}{path}", params=params,
                                 headers={"Authorization": f"Bearer {token}", "X-Business-Id": business_id})
    except httpx.TimeoutException:
        return _fail("timeout", "unavailable (timeout)")
    except httpx.HTTPError:
        return _fail("data_unavailable", "unavailable (network)")
    if r.status_code == 403:
        return _fail("not_allowed", "not_allowed_for_this_role")
    if r.status_code >= 400:
        return _fail("data_unavailable", f"unavailable ({r.status_code})")
    try:
        body = r.json()
    except ValueError:
        return _fail("data_unavailable", "unavailable (bad response)")
    value = body.get("data", body) if isinstance(body, dict) and "success" in body else body
    return ReadResult(compact(value), value, None)


async def run_read(name: str, args: dict, token: str, business_id: str) -> str:
    return (await read(name, args, token, business_id)).text
