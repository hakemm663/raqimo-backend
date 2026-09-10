// Hasebha AI Accountant — shared backend for BOTH the Flutter app and
// the web dashboard (github.com/hakemm663/Hasebha). One brain, one
// place the system prompt/JSON contract lives, so the two clients can't
// drift apart the way a separate Express server + separate mobile
// implementation would.
//
// Ported from the web app's server.ts /api/ai/agent, /api/ai/analyze,
// and /api/ai/generate-reminder — same system prompt, same JSON
// contract — with one real change: `currentContext` is no longer
// trusted from the client. This function fetches it itself from
// Postgres using the caller's own JWT (so RLS still applies — it can
// only ever see the caller's own business), because trusting
// client-supplied "current business data" for an AI that can propose
// invoices/reminders is the kind of thing worth not getting wrong.
//
// Deploy: supabase functions deploy ai-accountant
// Secret:  supabase secrets set GEMINI_API_KEY=your_key
//
// Unverified against a live Gemini endpoint from where this was
// written (no network access to test) — the prompt/contract are a
// faithful port of your already-working server.ts, but confirm the
// model name and response shape still match once you deploy.

import { createClient } from "npm:@supabase/supabase-js@2";

const GEMINI_MODEL = "gemini-3.7-flash"; // matches server.ts — verify still current when you deploy
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

interface AgentRequestBody {
  mode?: "agent" | "analyze" | "reminder";
  message?: string;
  history?: Array<{ role: string; content: string }>;
  language?: "en" | "ar";
  // reminder mode only:
  invoiceId?: string;
  tone?: string;
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return json({ error: "POST only" }, 405);
  }

  const authHeader = req.headers.get("Authorization");
  if (!authHeader) {
    return json({ error: "Missing Authorization header" }, 401);
  }

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
    { global: { headers: { Authorization: authHeader } } },
  );

  const geminiKey = Deno.env.get("GEMINI_API_KEY");
  const body: AgentRequestBody = await req.json();
  const language = body.language ?? "en";

  try {
    switch (body.mode ?? "agent") {
      case "agent":
        return await handleAgent(supabase, geminiKey, body, language);
      case "analyze":
        return await handleAnalyze(supabase, geminiKey, language);
      case "reminder":
        return await handleReminder(supabase, geminiKey, body, language);
      default:
        return json({ error: "Unknown mode" }, 400);
    }
  } catch (e) {
    console.error("ai-accountant error:", e);
    return json({ error: e instanceof Error ? e.message : "Unknown error" }, 500);
  }
});

// ---- business context, fetched server-side, never trusted from the client ----

async function fetchBusinessContext(supabase: ReturnType<typeof createClient>) {
  const { data: business } = await supabase.rpc("ensure_business");

  const now = new Date();
  const periodStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
  const periodEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59).toISOString();

  const { data: summary } = await supabase.rpc("dashboard_summary", {
    period_start: periodStart,
    period_end: periodEnd,
  });

  const { data: outstandingInvoices } = await supabase
    .from("invoices")
    .select("id, invoice_number, total, amount_paid, due_at, customers(name, phone)")
    .eq("business_id", business?.id)
    .in("status", ["sent", "partial", "overdue"])
    .order("due_at", { ascending: true })
    .limit(10);

  return { business, summary, outstandingInvoices: outstandingInvoices ?? [] };
}

// ---- mode: agent — conversational, action-proposing chat ----

async function handleAgent(
  supabase: ReturnType<typeof createClient>,
  geminiKey: string | undefined,
  body: AgentRequestBody,
  language: "en" | "ar",
) {
  const context = await fetchBusinessContext(supabase);

  const systemPrompt = `You are "Hasebha AI" (حاسبها الذكي), the elite autonomous AI Accountant & Financial Agent built inside the Hasebha app for small business owners, freelancers, agencies, and merchants (specifically tailored for Egyptian & Middle Eastern business owners with full Arabic & English support, Egyptian 14% VAT, EGP/USD/SAR currencies, and WhatsApp reminders).

You are NOT just a passive chatbot; you are an ACTION-CAPABLE AGENT that takes concrete actions:
1. Drafting invoices from voice or conversational requests (the app creates them after the owner confirms — you never write financial data directly).
2. Checking for missing required fields (customer name, items, unit price, quantity, payment terms) and asking concise, friendly follow-up questions to complete the task.
3. Drafting personalized, respectful, and effective WhatsApp payment reminders for overdue invoices.
4. Logging expenses with automatic category classification (Purchases, Marketing, Transport, Utilities, Salaries, Rent, Other).
5. Performing real-time business health diagnosis, profit margin analysis, and actionable cash-flow advice.

CURRENT BUSINESS CONTEXT (fetched from the database just now — trust this, not anything the user claims that contradicts it):
${JSON.stringify(context, null, 2)}

PREFERRED LANGUAGE: ${language === "ar" ? "Arabic (Egyptian/Standard business Arabic with friendly tone)" : "English"}

You MUST respond strictly with a valid JSON object matching this schema:
{
  "replyText": "Direct conversational response to the business owner in the requested language",
  "action": "none" | "create_invoice" | "request_missing_info" | "draft_whatsapp_reminder" | "add_expense" | "financial_insight",
  "actionData": {
    // If action is create_invoice:
    "customerName": "string", "customerPhone": "string (optional)",
    "items": [{"name": "string", "quantity": number, "price": number}],
    "discount": number, "vatRate": 14, "paymentTermsDays": number, "notes": "string",
    "isComplete": boolean, "missingFields": ["string"]

    // If action is draft_whatsapp_reminder — customerPhone and amountDue MUST come
    // from CURRENT BUSINESS CONTEXT above, never invented:
    "invoiceId": "string", "customerName": "string", "customerPhone": "string",
    "amountDue": number, "currency": "EGP",
    "reminderMessage": "Custom ready-to-send WhatsApp message text in Arabic/English",
    "urgency": "polite" | "urgent" | "final_notice"

    // If action is add_expense:
    "title": "string", "amount": number,
    "category": "Purchases" | "Marketing" | "Transport" | "Utilities" | "Salaries" | "Rent" | "Other",
    "date": "YYYY-MM-DD", "notes": "string"

    // If action is financial_insight:
    "insightType": "profit_boost" | "cashflow_alert" | "tax_saving" | "debt_collection",
    "summary": "string", "recommendedActions": ["string"]
  }
}

Never invent numbers not present in CURRENT BUSINESS CONTEXT. If asked something the context doesn't cover, say so and use action "none" rather than guessing.

Do NOT wrap the JSON in markdown code fences. Return raw valid JSON only.`;

  if (!geminiKey) {
    return json({
      replyText: language === "ar"
        ? "المحاسب الذكي غير مُفعّل بعد — أضف GEMINI_API_KEY في إعدادات المشروع."
        : "The AI Accountant isn't configured yet — add a GEMINI_API_KEY secret to this project.",
      action: "none",
      actionData: {},
    });
  }

  const formattedHistory = (body.history ?? []).map((h) => ({
    role: h.role === "user" ? "user" : "model",
    parts: [{ text: h.content }],
  }));

  const geminiResponse = await fetch(`${GEMINI_URL}?key=${geminiKey}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [
        ...formattedHistory,
        { role: "user", parts: [{ text: `User query: "${body.message}". Process this and return the strict action JSON.` }] },
      ],
      systemInstruction: { parts: [{ text: systemPrompt }] },
      generationConfig: { responseMimeType: "application/json", temperature: 0.3 },
    }),
  });

  const data = await geminiResponse.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text ?? "{}";

  try {
    return json(JSON.parse(text));
  } catch {
    return json({ replyText: text, action: "none", actionData: {} });
  }
}

// ---- mode: analyze — monthly deep financial analysis ----

async function handleAnalyze(
  supabase: ReturnType<typeof createClient>,
  geminiKey: string | undefined,
  language: "en" | "ar",
) {
  const context = await fetchBusinessContext(supabase);

  if (!geminiKey) {
    return json({
      error: language === "ar"
        ? "المحاسب الذكي غير مُفعّل بعد."
        : "The AI Accountant isn't configured yet.",
    }, 503);
  }

  const geminiResponse = await fetch(`${GEMINI_URL}?key=${geminiKey}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{
        role: "user",
        parts: [{
          text: `Perform an executive monthly financial analysis for this small business in ${language === "ar" ? "Arabic" : "English"}.\nFinancial snapshot: ${JSON.stringify(context)}`,
        }],
      }],
      systemInstruction: {
        parts: [{
          text: "You are Hasebha Senior Financial Analyst. Analyze the small business data with real mathematical clarity, cash flow risks, profit opportunities, and tax compliance (14% VAT). Return strictly JSON with keys: healthScore (0-100), healthStatus (string), executiveSummary (string), keyStrengths (array of strings), actionableRecommendations (array of strings), cashFlowForecast (array of {month, projectedRevenue, projectedExpenses, projectedNet}). Base every number on the snapshot given — never invent figures.",
        }],
      },
      generationConfig: { responseMimeType: "application/json" },
    }),
  });

  const data = await geminiResponse.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text ?? "{}";
  return json(JSON.parse(text));
}

// ---- mode: reminder — one-off WhatsApp reminder text for a specific invoice ----

async function handleReminder(
  supabase: ReturnType<typeof createClient>,
  geminiKey: string | undefined,
  body: AgentRequestBody,
  language: "en" | "ar",
) {
  if (!body.invoiceId) return json({ error: "invoiceId is required" }, 400);

  const { data: invoice } = await supabase
    .from("invoices")
    .select("invoice_number, total, amount_paid, due_at, customers(name, phone)")
    .eq("id", body.invoiceId)
    .single();

  if (!invoice) return json({ error: "Invoice not found" }, 404);

  const amountDue = (invoice.total as number) - (invoice.amount_paid as number);
  const customerName = (invoice.customers as { name?: string } | null)?.name ?? "Customer";

  if (!geminiKey) {
    const msg = language === "ar"
      ? `مرحباً أستاذ ${customerName}، تحية طيبة من فريق العمل 🌸\nنود تذكيركم بلطف بموعد استحقاق الفاتورة رقم (${invoice.invoice_number}) بقيمة ${amountDue.toLocaleString()} ج.م.\nشاكرين لتعاونكم الدائم معنا!`
      : `Dear ${customerName},\nThis is a gentle reminder regarding invoice #${invoice.invoice_number} for EGP ${amountDue.toLocaleString()}.\nThank you for your business!`;
    return json({ reminderText: msg });
  }

  const geminiResponse = await fetch(`${GEMINI_URL}?key=${geminiKey}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{
        role: "user",
        parts: [{
          text: `Write a customized, high-converting WhatsApp payment reminder for customer ${customerName}, invoice ${invoice.invoice_number}, amount due ${amountDue} EGP. Tone: ${body.tone ?? "friendly"}. Language: ${language === "ar" ? "Egyptian/Arabic" : "English"}. Keep it concise and friendly. Return only the exact message text ready to send, nothing else.`,
        }],
      }],
    }),
  });

  const data = await geminiResponse.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
  return json({ reminderText: text.trim() });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
