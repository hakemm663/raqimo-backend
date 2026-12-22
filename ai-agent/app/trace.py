"""What the agent did, in words a person can read.

Every tool call becomes an ordered step (read / action / answer) with a label in
the answer's language, its timing, the arguments it used (never the session
token or business id), and a one-line summary computed from the result — never
the raw rows. Read tools also become citations: the Raqimo page behind the data.
"""
from __future__ import annotations

import re
import time
from datetime import datetime, timezone
from typing import Any, Optional

# tool → (English label, Arabic label)
LABELS: dict[str, tuple[str, str]] = {
    "business_snapshot": ("Checking this period's money", "أراجع أرقام الفترة"),
    "list_invoices": ("Reading your invoices", "أراجع فواتيرك"),
    "receivables_aging": ("Checking who owes you and for how long", "أراجع المستحقات وأعمارها"),
    "top_debtors": ("Finding who owes you the most", "أشوف مين عليه فلوس أكتر"),
    "cash_flow_forecast": ("Forecasting your cash flow", "أتوقع التدفق النقدي"),
    "top_customers": ("Ranking your customers by revenue", "أرتب عملاءك حسب الإيراد"),
    "top_products": ("Ranking your products by revenue", "أرتب منتجاتك حسب الإيراد"),
    "expenses_by_category": ("Grouping your expenses by category", "أجمع مصروفاتك حسب الفئة"),
    "list_expenses": ("Reading your expenses", "أراجع مصروفاتك"),
    "find_customers": ("Looking up customers", "أبحث في العملاء"),
    "customer_statement": ("Reading the customer's statement", "أراجع كشف حساب العميل"),
    "sales_overview": ("Checking your sales pipeline", "أراجع مسار المبيعات"),
    "list_deals": ("Reading your deals", "أراجع الصفقات"),
    "list_follow_ups": ("Reading your follow-ups", "أراجع المتابعات"),
    "team_overview": ("Checking your team today", "أراجع فريقك اليوم"),
    "list_leave_requests": ("Reading leave requests", "أراجع طلبات الإجازة"),
    "list_tasks": ("Reading your tasks", "أراجع المهام"),
    "tasks_overview": ("Checking your work at a glance", "أراجع نظرة عامة على العمل"),
    "list_projects": ("Reading your projects", "أراجع المشاريع"),
    "team_workload": ("Checking your team's workload", "أراجع ضغط عمل الفريق"),
    "list_products": ("Reading your products", "أراجع المنتجات"),
    "low_stock": ("Checking low stock", "أراجع المخزون المنخفض"),
    "social_channels": ("Checking your connected channels", "أراجع القنوات المتصلة"),
    "recurring_invoices": ("Reading recurring invoices", "أراجع الفواتير المتكررة"),
    "budget_status": ("Checking your budgets", "أراجع الميزانيات"),
    "unusual_expenses": ("Looking for unusual expenses", "أبحث عن مصروفات غير معتادة"),
    "profit_loss": ("Building your profit and loss", "أجهّز قائمة الأرباح والخسائر"),
    "eta_readiness": ("Checking e-invoice (ETA) readiness", "أراجع جاهزية الفاتورة الإلكترونية"),
    "payment_reminders": ("Reading payment reminders", "أراجع تذكيرات الدفع"),
    "hot_leads": ("Ranking your leads", "أرتب العملاء المحتملين"),
    "lead_sources": ("Checking where your leads come from", "أراجع مصادر العملاء المحتملين"),
    "inbox_overview": ("Checking your chats", "أراجع المحادثات"),
    "social_inbox": ("Reading customer chats", "أراجع محادثات العملاء"),
    "list_orders": ("Reading your orders", "أراجع الطلبات"),
    "payroll_summary": ("Reading this month's payroll", "أراجع رواتب الشهر"),
    "list_deliveries": ("Reading your deliveries", "أراجع التوصيلات"),
    "list_proposals": ("Reading your proposals", "أراجع عروض الأسعار"),
    "get_business_profile": ("Reading your business profile", "أقرأ ملف نشاطك"),
    "search_knowledge": ("Searching what your business sells", "أبحث فيما يبيعه نشاطك"),
    "web_research": ("Researching on the web", "أبحث على الإنترنت"),
    # actions — prepared only, the person confirms in Raqimo
    "create_invoice": ("Preparing an invoice", "أجهّز فاتورة"),
    "record_expense": ("Preparing an expense", "أجهّز مصروفًا"),
    "record_payment": ("Preparing a payment", "أجهّز دفعة"),
    "create_customer": ("Preparing a new customer", "أجهّز عميلًا جديدًا"),
    "void_invoice": ("Preparing to void an invoice", "أجهّز إلغاء فاتورة"),
    "edit_invoice": ("Preparing an invoice change", "أجهّز تعديل فاتورة"),
    "send_payment_reminder": ("Preparing a payment reminder", "أجهّز تذكير دفع"),
    "create_lead": ("Preparing a new lead", "أجهّز عميلًا محتملًا"),
    "update_lead_status": ("Preparing a lead status change", "أجهّز تغيير حالة العميل المحتمل"),
    "qualify_lead": ("Preparing to qualify a lead", "أجهّز تأهيل عميل محتمل"),
    "create_deal": ("Preparing a new deal", "أجهّز صفقة جديدة"),
    "move_deal": ("Preparing a deal stage change", "أجهّز نقل صفقة"),
    "schedule_follow_up": ("Preparing a follow-up", "أجهّز متابعة"),
    "log_activity": ("Preparing an activity log", "أجهّز تسجيل نشاط"),
    "complete_follow_up": ("Preparing to complete a follow-up", "أجهّز إنهاء متابعة"),
    "create_task": ("Preparing a task", "أجهّز مهمة"),
    "update_task_status": ("Preparing a task status change", "أجهّز تغيير حالة مهمة"),
    "add_task_comment": ("Preparing a task comment", "أجهّز تعليقًا على مهمة"),
    "decide_leave": ("Preparing a leave decision", "أجهّز قرار إجازة"),
    "assign_conversation": ("Preparing a chat assignment", "أجهّز تحويل محادثة"),
    "reply_to_chat": ("Preparing a chat reply", "أجهّز ردًا على محادثة"),
    "create_recurring_invoice": ("Preparing a recurring invoice", "أجهّز فاتورة متكررة"),
    "set_recurring_invoice_status": ("Preparing a recurring invoice change", "أجهّز تعديل فاتورة متكررة"),
    "set_budget": ("Preparing a budget", "أجهّز ميزانية"),
    "set_customer_reminders": ("Preparing a reminder setting", "أجهّز إعداد التذكيرات"),
    "start_project_from_deal": ("Preparing a project from a deal", "أجهّز مشروعًا من صفقة"),
    "adjust_stock": ("Preparing a stock change", "أجهّز تعديل مخزون"),
    "create_proposal": ("Preparing a proposal", "أجهّز عرض سعر"),
    "draft_social_post": ("Preparing a social post", "أجهّز منشورًا"),
    "send_payment_link": ("Preparing a payment link", "أجهّز رابط دفع"),
}

# Labels/citations for the tools A3 added (tools.NEW_TOOL_*); entries above win if both define one.
try:
    from .tools import NEW_TOOL_CITATIONS as _NEW_CITATIONS, NEW_TOOL_LABELS as _NEW_LABELS
except ImportError:  # an older tools.py
    _NEW_LABELS, _NEW_CITATIONS = {}, {}
LABELS = {**_NEW_LABELS, **LABELS}

ANSWER_LABEL = ("Writing the answer", "أكتب الإجابة")

# tool → (English noun, Arabic noun) for "12 expenses found" / "المصروفات: 12"
NOUNS: dict[str, tuple[str, str]] = {
    "list_invoices": ("invoices", "الفواتير"), "list_expenses": ("expenses", "المصروفات"),
    "unusual_expenses": ("unusual expenses", "المصروفات غير المعتادة"), "find_customers": ("customers", "العملاء"),
    "list_deals": ("deals", "الصفقات"), "list_follow_ups": ("follow-ups", "المتابعات"),
    "list_leave_requests": ("leave requests", "طلبات الإجازة"), "list_tasks": ("tasks", "المهام"),
    "list_projects": ("projects", "المشاريع"), "team_workload": ("team members", "أعضاء الفريق"),
    "list_products": ("products", "المنتجات"), "low_stock": ("low-stock products", "منتجات منخفضة المخزون"),
    "social_channels": ("channels", "القنوات"), "recurring_invoices": ("recurring invoices", "الفواتير المتكررة"),
    "budget_status": ("budgets", "الميزانيات"), "payment_reminders": ("reminders", "التذكيرات"),
    "hot_leads": ("leads", "العملاء المحتملون"), "lead_sources": ("sources", "المصادر"),
    "social_inbox": ("chats", "المحادثات"), "list_orders": ("orders", "الطلبات"),
    "list_deliveries": ("deliveries", "التوصيلات"), "list_proposals": ("proposals", "عروض الأسعار"),
    "top_customers": ("customers", "العملاء"), "top_products": ("products", "المنتجات"),
    "expenses_by_category": ("categories", "الفئات"), "receivables_aging": ("aging buckets", "فئات الأعمار"),
    "payroll_summary": ("employees", "الموظفون"),
    "top_debtors": ("debtors", "العملاء المدينون"),
    "search_knowledge": ("knowledge entries", "معلومات النشاط"),
}

# READ tool → (in-app path, English title, Arabic title). Paths are raqimo-web
# routes: /app/<section> where <section> is a case in src/os/OsApp.tsx.
CITATIONS: dict[str, tuple[str, str, str]] = {
    "business_snapshot": ("/app", "Home", "الرئيسية"),
    "list_invoices": ("/app/invoices", "Invoices", "الفواتير"),
    "receivables_aging": ("/app/reports", "Reports", "التقارير"),
    "top_debtors": ("/app/customers", "Customers", "العملاء"),
    "cash_flow_forecast": ("/app/reports", "Reports", "التقارير"),
    "top_customers": ("/app/reports", "Reports", "التقارير"),
    "top_products": ("/app/reports", "Reports", "التقارير"),
    "profit_loss": ("/app/reports", "Reports", "التقارير"),
    "eta_readiness": ("/app/reports", "Reports", "التقارير"),
    "expenses_by_category": ("/app/expenses", "Expenses", "المصروفات"),
    "list_expenses": ("/app/expenses", "Expenses", "المصروفات"),
    "unusual_expenses": ("/app/expenses", "Expenses", "المصروفات"),
    "budget_status": ("/app/expenses", "Expenses", "المصروفات"),
    "recurring_invoices": ("/app/invoices", "Invoices", "الفواتير"),
    "payment_reminders": ("/app/invoices", "Invoices", "الفواتير"),
    "find_customers": ("/app/customers", "Customers", "العملاء"),
    "customer_statement": ("/app/customers", "Customers", "العملاء"),
    "sales_overview": ("/app/crm-overview", "Sales overview", "نظرة على المبيعات"),
    "list_deals": ("/app/crm-deals", "Deals", "الصفقات"),
    "list_follow_ups": ("/app/crm-followups", "Follow-ups", "المتابعات"),
    "hot_leads": ("/app/crm-leads", "Leads", "العملاء المحتملون"),
    "lead_sources": ("/app/crm-leads", "Leads", "العملاء المحتملون"),
    "list_proposals": ("/app/proposals", "Proposals", "عروض الأسعار"),
    "team_overview": ("/app/hr-overview", "Team", "الفريق"),
    "list_leave_requests": ("/app/hr-leave", "Leave", "الإجازات"),
    "payroll_summary": ("/app/hr-employees", "Employees", "الموظفون"),
    "list_tasks": ("/app/tasks-my", "My tasks", "مهامي"),
    "tasks_overview": ("/app/tasks-overview", "Work overview", "نظرة على العمل"),
    "list_projects": ("/app/tasks-projects", "Projects", "المشاريع"),
    "team_workload": ("/app/tasks-workload", "Workload", "ضغط العمل"),
    "list_products": ("/app/products", "Products", "المنتجات"),
    "low_stock": ("/app/ops-inventory", "Inventory", "المخزون"),
    "list_orders": ("/app/ops-orders", "Orders", "الطلبات"),
    "list_deliveries": ("/app/ops-deliveries", "Deliveries", "التوصيلات"),
    "social_channels": ("/app/social-channels", "Channels & AI", "القنوات والذكاء الاصطناعي"),
    "inbox_overview": ("/app/social-inbox", "Social Inbox", "صندوق المحادثات"),
    "social_inbox": ("/app/social-inbox", "Social Inbox", "صندوق المحادثات"),
    "get_business_profile": ("/app/settings", "Settings", "الإعدادات"),
    "search_knowledge": ("/app/settings", "Settings", "الإعدادات"),
}
CITATIONS = {**_NEW_CITATIONS, **CITATIONS}

# Error codes the agent may put on a step → user-safe text (en, ar).
ERRORS: dict[str, tuple[str, str]] = {
    "not_allowed": ("Your role can't see this data.", "صلاحيتك لا تسمح برؤية هذه البيانات."),
    "invalid_arguments": ("That lookup had a detail Raqimo couldn't use.", "طلب البحث فيه تفصيلة غير صالحة."),
    "data_unavailable": ("This data isn't available right now.", "هذه البيانات غير متاحة الآن."),
    "timeout": ("This took too long.", "استغرق هذا وقتًا طويلًا."),
    "unknown_tool": ("That isn't something Raqimo AI can do for your role.", "هذا الإجراء غير متاح لصلاحيتك."),
    "rate_limited": ("Raqimo AI is at capacity right now — try again in a minute.", "رقيمو مشغول الآن — جرّب بعد دقيقة."),
    "research_unavailable": ("Web research isn't available right now.", "البحث على الإنترنت غير متاح الآن."),
    "budget": ("Stopped early to stay within the AI budget.", "توقفت مبكرًا للبقاء ضمن ميزانية الذكاء الاصطناعي."),
    "action_limit": ("Too many actions in one go — only the first ones were prepared.", "إجراءات كثيرة مرة واحدة — تم تجهيز الأولى فقط."),
}

_SECRET_KEY = re.compile(r"token|business_?id|secret|password|authorization|api_?key|cookie", re.I)


def pick(lang: Optional[str], pair: tuple[str, str]) -> str:
    return pair[1] if lang == "ar" else pair[0]


def label(tool: str, lang: Optional[str]) -> str:
    pair = LABELS.get(tool)
    if pair:
        return pick(lang, pair)
    words = tool.replace("_", " ")
    return f"أستخدم {words}" if lang == "ar" else f"Using {words}"


def error(code: str, lang: Optional[str]) -> dict:
    return {"code": code, "message": pick(lang, ERRORS.get(code, ERRORS["data_unavailable"]))}


def sanitize_input(args: Any, secrets: tuple[str, ...] = ()) -> dict:
    """The tool arguments, safe to show: no secret-looking keys or values, short strings, shallow."""
    if not isinstance(args, dict):
        return {}

    def clean(v: Any, depth: int) -> Any:
        if isinstance(v, str):
            if any(s and s in v for s in secrets):
                return "[hidden]"
            return v if len(v) <= 200 else v[:200] + "…"
        if isinstance(v, (int, float, bool)) or v is None:
            return v
        if depth >= 2:
            return "…"
        if isinstance(v, list):
            return [clean(x, depth + 1) for x in v[:10]]
        if isinstance(v, dict):
            return {str(k): clean(x, depth + 1) for k, x in list(v.items())[:20] if not _SECRET_KEY.search(str(k))}
        return str(v)[:200]

    # Empty keys/values carry nothing to show (gpt-oss sometimes sends {"": ""} for a no-argument tool).
    return {str(k): clean(v, 0) for k, v in list(args.items())[:20]
            if str(k).strip() and v not in ("", None) and not _SECRET_KEY.search(str(k))}


def _count(value: Any) -> Optional[int]:
    if isinstance(value, list):
        return len(value)
    if isinstance(value, dict):
        page = value.get("pagination")
        if isinstance(page, dict) and isinstance(page.get("total"), int):
            return page["total"]
        for key in ("data", "items", "rows", "results"):
            if isinstance(value.get(key), list):
                return len(value[key])
    return None


def _singular(noun: str) -> str:
    if noun.endswith("ies"):
        return noun[:-3] + "y"
    return noun[:-1] if noun.endswith("s") else noun


def summarize(tool: str, value: Any, lang: Optional[str]) -> str:
    """One short line from the result: a count for lists, else that the data was read."""
    n = _count(value)
    if n is not None:
        en, ar = NOUNS.get(tool, ("results", "النتائج"))
        if lang == "ar":
            return f"لا توجد {ar}" if n == 0 else f"{ar}: {n}"
        if n == 0:
            return f"No {en} found"
        return f"{n} {_singular(en) if n == 1 else en} found"
    return "تمت قراءة البيانات" if lang == "ar" else "Data read"


def citation(tool: str, lang: Optional[str]) -> Optional[dict]:
    c = CITATIONS.get(tool)
    if not c:
        return None
    href, en, ar = c
    return {"id": f"page:{href}", "tool": tool, "title": ar if lang == "ar" else en, "href": href}


def citations(tools_used: list[str], lang: Optional[str]) -> list[dict]:
    """One citation per Raqimo page, in the order the data was first read."""
    out, seen = [], set()
    for t in tools_used:
        c = citation(t, lang)
        if c and c["href"] not in seen:
            seen.add(c["href"])
            out.append(c)
    return out


class Clock:
    """Start time (ISO, UTC) and a monotonic timer for one step."""

    def __init__(self) -> None:
        self.started_at = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        self._t0 = time.monotonic()

    def ms(self) -> int:
        return int((time.monotonic() - self._t0) * 1000)


FOLLOWUPS_RE = re.compile(r"^\W*FOLLOW-?UPS?\W*:\s*(.*)$", re.I | re.M)


def split_followups(text: str) -> tuple[str, list[str]]:
    """Strip the model's `FOLLOWUPS: a | b | c` tail; return (answer, up to 3 suggestions).

    The marker line may hold the questions itself, or be followed by one per line.
    No marker → the whole text is the answer and there are no suggestions.
    """
    if not text:
        return "", []
    matches = list(FOLLOWUPS_RE.finditer(text))
    if not matches:
        return text.strip(), []
    m = matches[-1]
    answer = text[:m.start()].rstrip()
    after = text[m.end():]
    tail = m.group(1).strip(" *_`")
    if tail:
        raw = re.split(r"\s*\|\s*", tail)
    else:
        raw = [ln for ln in after.splitlines() if ln.strip()]
    items = [re.sub(r"^\s*(?:[-•*]|\d+[.)])\s*", "", s).strip(" \"'`*").strip() for s in raw]
    return answer, [s for s in items if 3 <= len(s) <= 140][:3]
