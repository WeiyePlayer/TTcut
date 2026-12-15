import json
from pathlib import Path

import numpy as np
import pytest

from ttcut_worker.errors import ModelResourceError
from ttcut_worker.mobilenet_decoder import POLICY_SHA256, load_policy, recognize, ttcut_rallies

ROOT = Path(__file__).resolve().parents[2]
POLICY = ROOT / "resources/models/rally_decoder_v5_merged75v_ema_6fps.json"
FIXTURE = ROOT / "macos/Tests/Core/Fixtures/mobilenet-v5-parity.json"
CASES = json.loads(FIXTURE.read_text(encoding="utf-8"))["cases"]


def test_policy_bytes_are_frozen():
    import hashlib
    assert hashlib.sha256(POLICY.read_bytes()).hexdigest() == POLICY_SHA256
    # A CRLF checkout would change the bytes; .gitattributes keeps them exact.
    assert b"\r\n" not in POLICY.read_bytes()


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_decoder_matches_source_repository_exactly(case):
    policy = load_policy(POLICY)
    recognized = recognize(np.asarray(case["scores"], dtype=np.float32), case["fps"], policy)
    assert recognized["segments"] == case["segments"]
    assert recognized["rallies"] == case["rallies"]
    segments, rallies = ttcut_rallies(recognized, case["duration"])
    assert segments == case["ttcut_segments"]
    assert rallies == case["ttcut_rallies"]


def test_retained_rallies_need_two_seconds_of_play():
    for case in CASES:
        for rally in case["ttcut_rallies"]:
            play = sum(min(p["end_sec"], rally["end_time_seconds"]) - max(p["start_sec"], rally["start_time_seconds"])
                       for p in rally["phases"] if p["label"] == "play")
            assert play + 1e-9 >= 2.0


def test_real_video_cases_are_present():
    assert sum(not case["name"].startswith("synthetic-") for case in CASES) >= 5
    assert sum(len(case["ttcut_rallies"]) for case in CASES) >= 10


def test_tampered_policy_is_rejected(tmp_path):
    changed = tmp_path / POLICY.name
    changed.write_bytes(POLICY.read_bytes().replace(b'"switch_cost": 0.3', b'"switch_cost": 0.4'))
    with pytest.raises(ModelResourceError, match="SHA-256"):
        load_policy(changed)
    crlf = tmp_path / "crlf.json"
    crlf.write_bytes(POLICY.read_bytes().replace(b"\n", b"\r\n"))
    with pytest.raises(ModelResourceError):
        load_policy(crlf)


def test_invalid_scores_are_rejected():
    policy = load_policy(POLICY)
    with pytest.raises(ValueError):
        recognize(np.zeros((0, 3)), 6.0, policy)
    with pytest.raises(ValueError):
        recognize(np.full((4, 3), 0.5), 6.0, policy)
