"""The scorecard: what shop owners really ask, in English and Egyptian Arabic.

Raqimo AI can only answer from the business data it is handed, so each question
names the reading it must get and, for an instruction, the action it must be able
to prepare. A plain question must never be handed a write action. No model and no
key are needed, so it runs on every change. To add a question the AI got wrong,
add a line to scorecard.json: [question, reading, action or null].
"""
import json
from pathlib import Path

import pytest

from app import router, tools

CASES = json.loads(Path(__file__).with_name("scorecard.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("question,reading,action", CASES, ids=[c[0] for c in CASES])
def test_owner_question(question, reading, action):
    reads, actions, _ = router.select(question)
    reads = reads + router.intent_tools(router.intent_for(question))
    assert reading in reads
    if action:
        assert action in actions
    else:
        assert actions == [], "a question was offered a write action"


def test_scorecard_names_real_tools():
    assert {c[1] for c in CASES} <= set(tools.READ)
    assert {c[2] for c in CASES if c[2]} <= set(tools.ACTIONS)
