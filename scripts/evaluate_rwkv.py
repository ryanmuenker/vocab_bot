"""Personal memory research only. No network access, scheduling changes or row-level output.

Read https://github.com/JSchoreels/anki-rwkv/blob/main/WEIGHTS-NOTICE.md first.
Do not ship the package. From the repository root, with Python 3.11+ and NumPy 2:

    curl -fL https://github.com/JSchoreels/anki-rwkv/releases/download/rwkv-family-2026-11-28/rwkv-tiny-instant-only.zip -o /tmp/tiny.zip
    PYTHONPATH=src python3 scripts/evaluate_rwkv.py /tmp/tiny.zip /tmp/hermes-vocab-export.json

Tiny Instant-Only SM130, FP32 reference weights and recurrent state, not the fork's
compressed cache, ensemble or interval model. See INTEGRATION.md sections 6 and 13
in that release and https://github.com/JSchoreels/anki/blob/main/RWKV_FAQ.md.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import random
import sys
import tempfile
import zipfile
from collections import Counter
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np

from hermes_vocab.cloudflare_snapshot import load_envelope
from hermes_vocab.models import PARAMETER_FINGERPRINT, SCHEDULER_VERSION, CardSchedule, CardScheduleState
from hermes_vocab.scheduling import retrievability

PACKAGE_SHA256 = "8aede4745783c0a1b8d1718697e2c515ea444a1ee1e61e6cf343bdb90a239814"
LOCAL = ZoneInfo("Asia/Kuala_Lumpur")
RATING = {"again": 1, "hard": 2, "good": 3, "easy": 4}
SECOND = timedelta(seconds=1)
CALENDAR_PERIODS = (3, 7, 30, 100, 365, 3650, 36500)
ENTITY_CODES = (("card_id", 24, 12), ("note_id", 36, 12),
                ("deck_id", 48, 8), ("preset_id", 56, 8))


def load_model(archive: Path, directory: str):
    with archive.open("rb") as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != PACKAGE_SHA256:
            raise ValueError("Expected the pinned 2026-11-28 Tiny Instant-Only release")
        source.seek(0)
        with zipfile.ZipFile(source) as package:
            for name in ("architecture.json", "weights.f32.bin", "reference/weights_io.py",
                         "reference/small_model_recurrent.py", "testvectors/user_900001.npz",
                         "testvectors/user_900002.npz"):
                package.extract(f"rwkv-tiny-instant-only/{name}", directory)
    root = Path(directory) / "rwkv-tiny-instant-only"
    sys.path.insert(0, str(root / "reference"))
    try:
        from small_model_recurrent import RecurrentModel
        from weights_io import load_package
    finally:
        sys.path.pop(0)
    return RecurrentModel(*load_package(root, "fp32")), root / "testvectors"


def cycle(value: int, period: int) -> tuple[float, float]:
    angle = math.tau * (value % period) / period
    return math.sin(angle), math.cos(angle)


def interval(value: int) -> float:
    return 0 if value == -1 else math.log(1.00001 + value)


@dataclass(frozen=True)
class CardHistory:
    first_day: int
    last_day: int
    seconds: int
    new_cards: int
    reviews: int


class Features:
    """Upstream 92-column schema. Queries read but never advance any counters."""

    def __init__(self, calendar_offsets=(0,) * len(CALENDAR_PERIODS)):
        self.calendar_offsets = calendar_offsets
        self.cards: dict[int, CardHistory] = {}
        self.day = self.new_today = self.reviews_today = self.reviews = 0
        self.codes = {}
        self.rng = random.Random(42)

    def row(self, ids, day: int, seconds: int, rating: int = 0, duration_ms: int | None = None,
            state: int | None = None):
        cid = ids["card_id"]
        prev = self.cards.get(cid)
        days = day - prev.last_day if prev else -1
        first = prev.first_day if prev else day
        total_seconds = seconds + (prev.seconds if prev else 0)
        new_since = len(self.cards) - prev.new_cards if prev else 0
        seen_since = self.reviews - prev.reviews if prev else 0
        new_today = (self.new_today if day == self.day else 0) + (prev is None)
        reviews_today = self.reviews_today if day == self.day else 0
        x = np.zeros(92, dtype=np.float32)
        x[:8] = ((interval(days) - 1.51) / 1.62, (interval(day - first - 1) - 2.14) / 2.25,
                 (interval(seconds) - 9.96) / 5.21, *cycle(seconds, 86400),
                 (interval(total_seconds) - 10.86) / 5.80, *cycle(total_seconds, 86400))
        x[16:22] = (math.log(math.log(math.e + day - self.day)), (day % 7 - 3) / 3,
                    (math.log(3 + new_since) - 2.945) / 2.011,
                    (math.log(3 + seen_since) - 4.64) / 2.59,
                    (math.log(3 + new_today) - 2.55) / 1.41,
                    (math.log(3 + reviews_today) - 4.59) / 1.30)
        if rating:
            if duration_ms is not None:
                x[8] = (math.log(10 + duration_ms) - 8.9) / 1.07
            x[8 + rating] = 1
            if state is not None:
                x[22] = state - 2
            self.day, self.new_today, self.reviews_today = day, new_today, reviews_today + 1
            self.reviews += 1
            self.cards[cid] = CardHistory(first, day, total_seconds,
                                          len(self.cards) + (prev is None), self.reviews)
        else:
            x[23] = 1
        for key, start, size in ENTITY_CODES:
            entity = key, ids[key]
            if entity not in self.codes:
                self.codes[entity] = [self.rng.randrange(4) - 1.5 for _ in range(size)]
            x[start:start + size] = self.codes[entity]
        for i, period in enumerate(CALENDAR_PERIODS):
            offset = self.calendar_offsets[i]
            x[64 + 4*i:68 + 4*i] = *cycle(day + offset, period), *cycle(first + offset, period)
        return x


def parity(model, directory: Path) -> dict:
    """Check both the input adapter and the reference Instant head before replay."""
    rows = 0
    max_input = max_output = 0.0
    for path in sorted(directory.glob("user_*.npz")):
        with np.load(path, allow_pickle=False) as data:
            v = {k: data[k] for k in data.files if k.startswith(("raw_", "id_"))
                 or k in ("skip", "features", "fp32_p_imm")}
        first = v["features"][0]
        offsets = [
            round(math.atan2(first[64 + 4*i], first[65 + 4*i]) * period / math.tau)
            - int(v["raw_day_offset"][0])
            for i, period in enumerate(CALENDAR_PERIODS)
        ]
        features, store = Features(offsets), model.new_store()
        for i, expected in enumerate(v["features"]):
            ids = {s["name"]: int(v["id_" + s["name"]][i]) for s in model.spec["streams"]}
            for key, start, size in ENTITY_CODES:
                features.codes.setdefault((key, ids[key]), expected[start:start + size])
            x = features.row(ids, int(v["raw_day_offset"][i]), int(v["raw_elapsed_seconds"][i]),
                             int(v["raw_rating"][i]), int(v["raw_duration"][i]), int(v["raw_state"][i]))
            error = float(np.max(np.abs(x - expected)))
            if not error < 1e-5:
                raise ValueError(f"Synthetic input parity failed: {path.name} row {i}, {error=}")
            max_input = max(max_input, error)
            heads = model.step(x, ids, bool(v["skip"][i]), store)
            p, _ = model.instant(heads)
            error = abs(p - float(v["fp32_p_imm"][i]))
            if not error < 1e-5:
                raise ValueError(f"Synthetic Instant parity failed: {path.name} row {i}, {error=}")
            max_output = max(max_output, error)
            rows += 1
    if not rows:
        raise ValueError("No synthetic parity rows")
    return dict(rows=rows, max_input_error=max_input, max_instant_error=max_output,
                fixture_only={
                    "24-63": "Random entity codes taken on first occurrence; reuse checked",
                    "64-91": "Only random calendar offsets inferred from row 0; both cycles checked",
                })


def fsrs(attempt, shown: datetime) -> float:
    if (attempt["parameterFingerprint"] != PARAMETER_FINGERPRINT or
            attempt["schedulerVersion"] != SCHEDULER_VERSION):
        raise ValueError("Incompatible FSRS state")
    before = CardSchedule(
        state=CardScheduleState(attempt["beforeState"]),
        due=datetime.fromisoformat(attempt["beforeDueAt"]),
        stability=float(attempt["beforeStability"]), difficulty=float(attempt["beforeDifficulty"]),
        last_review=datetime.fromisoformat(attempt["beforeLastReviewAt"]),
        repetitions=attempt["beforeRepetitions"], lapses=attempt["beforeLapses"],
    )
    return retrievability(before, shown)


@dataclass(frozen=True)
class Prediction:
    day: date
    direction: str
    fsrs: float
    rwkv: float
    recalled: bool
    clean: bool


def _broken_cards(attempts, cards, counts):
    fields = (
        ("afterState", "beforeState", "state"),
        ("afterStability", "beforeStability", "stability"),
        ("afterDifficulty", "beforeDifficulty", "difficulty"),
        ("afterRepetitions", "beforeRepetitions", "repetitions"),
        ("afterLapses", "beforeLapses", "lapses"),
        ("afterLastReviewAt", "beforeLastReviewAt", "lastReviewAt"),
        ("afterRawDueAt", "beforeDueAt", "dueAt"),
        ("afterEffectiveDueAt", "beforeEffectiveDueAt", "effectiveDueAt"),
    )
    following, broken = {}, set()
    for attempt in reversed(attempts):
        cid = attempt["cardId"]
        successor = following.get(cid)
        for after, before, card_field in fields:
            recorded = attempt[after]
            current = successor[before] if successor else cards[cid][card_field]
            if recorded == current:
                continue
            if after.endswith("At") and current is not None:
                if (datetime.fromisoformat(recorded).isoformat(timespec="milliseconds") ==
                        datetime.fromisoformat(current).isoformat(timespec="milliseconds")):
                    continue
            counts["state_discontinuities" if successor else "final_card_mismatches"] += 1
            broken.add(cid)
            break
        following[cid] = attempt
    return broken


def replay(model, snapshot):
    cards = {c["id"]: c for c in snapshot["cards"]}
    prompts = {p["id"]: p for p in snapshot["studyPrompts"]}
    modes = {s["id"]: s["mode"] for s in snapshot["studySessions"]}
    queue = {q["id"]: q for q in snapshot["studyQueue"]}
    attempts = sorted(snapshot["reviewAttempts"],
                      key=lambda a: (datetime.fromisoformat(a["reviewedAt"]), a["id"]))
    features, store = Features(), model.new_store()
    counts, predictions = Counter(), []
    broken = _broken_cards(attempts, cards, counts)
    last_answer = {}
    origin = previous = None
    for a in attempts:
        cid = a["cardId"]
        card = cards[cid]
        ids = dict(card_id=cid, note_id=card["entryId"], deck_id=1, preset_id=1, user_id=1)
        if a["source"] == "migration":
            mode = "migration"
        elif a["sessionId"] is None or a["queueItemId"] is None or a["promptId"] is None:
            mode = "incomplete"
        else:
            mode = modes[a["sessionId"]]
        reviewed = datetime.fromisoformat(a["reviewedAt"])
        prompt = prompts.get(a["promptId"])
        shown = datetime.fromisoformat(prompt["deliveredAt"]) if prompt else reviewed
        if previous is not None and shown < previous:
            raise ValueError("Overlapping prompts: cannot use a future answer in a query")
        day = shown.astimezone(LOCAL).date()
        origin = origin or day
        last = last_answer.get(cid)
        if mode != "review":
            counts[mode] += 1
        elif (a["isSameSessionRetry"] or a["retryOfAttemptId"] is not None or
              queue[a["queueItemId"]]["retryOfQueueItemId"] is not None):
            counts["retry"] += 1
        elif not last or a["beforeState"] == "new":
            counts["first"] += 1
        else:
            query = features.row(ids, (day - origin).days, (shown - last) // SECOND)
            prob, _ = model.instant(model.step(query, ids, True, store))
            baseline = fsrs(a, shown)
            predictions.append(Prediction(day, card["direction"], baseline, prob,
                                          a["rating"] != "again", cid not in broken))
            counts["eligible"] += 1

        answered = datetime.fromisoformat(prompt["answeredAt"]) if prompt else reviewed
        if not shown <= answered <= reviewed:
            raise ValueError("Invalid review timing")
        duration = (answered - shown) // timedelta(milliseconds=1) if prompt else None
        if duration is not None and duration > 60_000:
            counts["capped_durations"] += 1
            duration = 60_000
        update = features.row(ids, (answered.astimezone(LOCAL).date() - origin).days,
                              (answered - last) // SECOND if last else -1,
                              RATING[a["rating"]], duration)
        model.step(update, ids, False, store)
        last_answer[cid], previous = answered, reviewed
    return predictions, counts


def score(rows: list[Prediction]) -> dict:
    days, groups = np.unique([r.day for r in rows], return_inverse=True)
    y = np.array([r.recalled for r in rows], dtype=float)
    result = dict(n=len(rows), days=len(days), observed=float(y.mean()))
    loss = {}
    for key in ("fsrs", "rwkv"):
        p = np.array([getattr(r, key) for r in rows])
        loss[key] = -np.log(np.clip(np.where(y, p, 1 - p), 1e-5, 1 - 1e-5))
        bins = np.minimum((10 * p).astype(int), 9)
        result[key] = dict(mean=float(p.mean()), log_loss=float(loss[key].mean()),
                           brier=float(np.mean((p - y)**2)),
                           ece10=float(np.abs(np.bincount(bins, weights=p-y)).sum() / len(y)))
    delta = loss["rwkv"] - loss["fsrs"]
    result["delta_log_loss"] = float(delta.mean())
    if len(days) > 1:
        draws = np.random.default_rng(42).integers(len(days), size=(5000, len(days)))
        bootstrap = (np.bincount(groups, weights=delta)[draws].sum(axis=1) /
                     np.bincount(groups)[draws].sum(axis=1))
        result["day_bootstrap_95"] = np.quantile(bootstrap, [0.025, 0.975]).tolist()
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("package", type=Path)
    parser.add_argument("export", type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as directory:
        model, vectors = load_model(args.package, directory)
        check = parity(model, vectors)
    envelope = load_envelope(args.export)
    predictions, counts = replay(model, envelope["snapshot"])
    days = sorted({row.day for row in predictions})
    if len(days) < 2:
        raise ValueError("Need at least two study days for a chronological split")
    cutoff = days[len(days) * 4 // 5]
    holdout = [row for row in predictions if row.day >= cutoff]
    cohorts = {"holdout": holdout, "forward": [r for r in holdout if r.direction == "forward"],
               "reverse": [r for r in holdout if r.direction == "reverse"],
               "without_known_breaks": [r for r in holdout if r.clean], "all_prequential": predictions}
    print(json.dumps(dict(snapshot_sha256=envelope["sha256"], package_sha256=PACKAGE_SHA256,
                          synthetic=check, counts=counts, first_eligible=str(days[0]),
                          holdout_from=str(cutoff), last_eligible=str(days[-1]),
                          scores={name: score(rows) for name, rows in cohorts.items() if rows}),
                     allow_nan=False, indent=2))


if __name__ == "__main__":
    main()
