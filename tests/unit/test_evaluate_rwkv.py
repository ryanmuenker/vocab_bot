from __future__ import annotations

import runpy
from collections import Counter
from pathlib import Path

import pytest

from hermes_vocab.models import PARAMETER_FINGERPRINT, SCHEDULER_VERSION

np = pytest.importorskip("numpy")
evaluator = runpy.run_path(str(Path(__file__).resolve().parents[2] / "scripts" / "evaluate_rwkv.py"))


class RecallRate:
    spec = {"streams": [{"name": name} for name in ("card_id", "note_id", "deck_id", "preset_id")]}
    new_store = Counter

    def step(self, row, ids, skip, store):
        if not skip:
            store["answers"] += 1
            store["failures"] += int(row[9])
        return store["answers"] - store["failures"], store["answers"]

    def instant(self, heads):
        successes, answers = heads
        return (successes + 1) / (answers + 2), answers


@pytest.mark.parametrize("column", [22, 24, 64, 91])
def test_parity_checks_state_recurring_codes_and_both_calendar_clocks(tmp_path, column):
    model = RecallRate()
    ids = {stream["name"]: 1 for stream in model.spec["streams"]}
    features = evaluator["Features"]()
    rows = np.stack([features.row(ids, 0, -1, 3, 500), features.row(ids, 1, 86400, 3, 500)])
    rows[:, 22] = [-2, 1]
    rows[:, 64:68] = [[np.sqrt(3) / 2, -0.5, np.sqrt(3) / 2, -0.5],
                      [-np.sqrt(3) / 2, -0.5, np.sqrt(3) / 2, -0.5]]
    data = dict(features=rows, raw_day_offset=[0, 1], raw_elapsed_seconds=[-1, 86400],
                raw_rating=[3, 3], raw_duration=[500, 500], raw_state=[0, 3], skip=[0, 0],
                fp32_p_imm=[2 / 3, 3 / 4], **{"id_" + key: [1, 1] for key in ids})
    path = tmp_path / "user_1.npz"
    np.savez(path, **data)
    result = evaluator["parity"](model, tmp_path)
    assert result["max_input_error"] < 1e-5
    assert set(result["fixture_only"]) == {"24-63", "64-91"}
    rows[1, column] += 1
    np.savez(path, **data)
    with pytest.raises(ValueError, match="input parity failed"):
        evaluator["parity"](model, tmp_path)


def history(*ratings):
    def time(day, second=0):
        return f"2026-01-{day:02d}T00:00:{second:02d}Z"

    attempts, prompts, queue = [], [], []
    card = dict(id=1, entryId=1, direction="forward")
    schedule = dict(State="new", Stability=None, Difficulty=None, Repetitions=0, Lapses=0,
                    LastReviewAt=None, DueAt=time(1), EffectiveDueAt=time(1))
    for i, rating in enumerate(ratings, start=1):
        prompts.append(dict(id=i, deliveredAt=time(i), answeredAt=time(i, 1)))
        queue.append(dict(id=i, retryOfQueueItemId=None))
        attempt = dict(id=i, cardId=1, sessionId=1, queueItemId=i, promptId=i, source="review",
                       reviewedAt=time(i, 2), rating=rating, isSameSessionRetry=0, retryOfAttemptId=None,
                       schedulerVersion=SCHEDULER_VERSION, parameterFingerprint=PARAMETER_FINGERPRINT)
        attempt.update(("before" + key, value) for key, value in schedule.items())
        schedule.update(State="relearning" if rating == "again" else "review", Stability="1.0",
                        Difficulty="5.0", Repetitions=i, Lapses=schedule["Lapses"] + (rating == "again"),
                        LastReviewAt=time(i, 2), DueAt=time(i + 1), EffectiveDueAt=time(i + 1))
        attempt.update(("after" + key, value) for key, value in schedule.items())
        attempt["afterRawDueAt"] = attempt.pop("afterDueAt")
        attempts.append(attempt)
    card.update((key[0].lower() + key[1:], value) for key, value in schedule.items())
    return dict(cards=[card], reviewAttempts=attempts, studyPrompts=prompts, studyQueue=queue,
                studySessions=[dict(id=1, mode="review")])


@pytest.mark.parametrize("missing", ["sessionId", "queueItemId", "promptId"])
def test_incomplete_attempt_updates_memory_without_scoring(missing):
    snapshot = history("good", "again", "good")
    snapshot["reviewAttempts"][1][missing] = None
    rows, counts = evaluator["replay"](RecallRate(), snapshot)
    assert counts["incomplete"] == 1
    assert [(row.recalled, row.rwkv) for row in rows] == [(True, 0.5)]


def test_later_correction_excludes_the_original_failure_from_clean_history():
    snapshot = history("good", "again", "good")
    snapshot["reviewAttempts"][2].update(beforeState="review", beforeLapses=0)
    rows, counts = evaluator["replay"](RecallRate(), snapshot)
    assert counts["state_discontinuities"] == 1
    assert [(row.recalled, row.clean) for row in rows] == [(False, False), (True, False)]


def test_final_card_correction_excludes_the_failure_without_a_later_attempt():
    snapshot = history("good", "again")
    snapshot["cards"][0].update(state="review", lapses=0)
    rows, counts = evaluator["replay"](RecallRate(), snapshot)
    assert counts["final_card_mismatches"] == 1
    assert [(row.recalled, row.clean) for row in rows] == [(False, False)]


def test_millisecond_precision_does_not_invalidate_consistent_history():
    snapshot = history("good", "again")
    snapshot["reviewAttempts"][0]["afterLastReviewAt"] = "2026-01-01T00:00:02.123456Z"
    snapshot["reviewAttempts"][1]["beforeLastReviewAt"] = "2026-01-01T00:00:02.123Z"
    rows, _ = evaluator["replay"](RecallRate(), snapshot)
    assert [(row.recalled, row.clean) for row in rows] == [(False, True)]
