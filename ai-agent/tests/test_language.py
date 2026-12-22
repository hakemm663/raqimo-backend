from app import language
from app.main import ReplyRequest, to_chat


def test_detect():
    assert language.detect("How much is the logo package?") == "en"
    assert language.detect("عايز اعرف خدمات رقيمو") == "ar"
    assert language.detect("3ayez a3raf el as3ar") == "ar"  # Franco-Arabic
    assert language.detect("?") is None
    assert language.detect("500") is None


def test_pick_falls_back_to_earlier_then_hint():
    assert language.pick("?", ["hi, what do you sell?"]) == "en"
    assert language.pick("👍", [None, "ازيك"]) == "ar"
    assert language.pick("?", [], "en") == "en"
    assert language.pick("?", []) is None


def _req(texts, **kw):
    return ReplyRequest(channel="whatsapp", business={"name": "رقيمو"},
                        catalog=[{"name": "تصميم هوية", "price": 15000}],
                        messages=[{"role": r, "text": t} for r, t in texts], **kw)


def test_english_customer_gets_english_pin_despite_arabic_business():
    msgs = to_chat(_req([("customer", "مرحبا"), ("business", "أهلاً بيك!"), ("customer", "Do you build websites?")]))
    assert msgs[-1]["role"] == "system" and "in English" in msgs[-1]["content"]


def test_arabic_customer_gets_arabic_pin():
    msgs = to_chat(_req([("customer", "Hi"), ("business", "Hello!"), ("customer", "بكام الباقة؟")]))
    assert "in Arabic" in msgs[-1]["content"]


def test_no_letters_uses_previous_customer_message():
    msgs = to_chat(_req([("customer", "what are your prices"), ("business", "..."), ("customer", "?")]))
    assert "in English" in msgs[-1]["content"]
