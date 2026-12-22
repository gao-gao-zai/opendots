#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Standard-library-only synthetic evaluation validation and blind packet export.

No model, subprocess, project import, service, network or execution API is used.
"""
import argparse
import csv
import json
import random
from pathlib import Path

BASE = Path(__file__).resolve().parent
CATEGORIES = ("daily", "single", "cross", "computer", "ambiguity", "recovery")
INPUT_FIELDS = {"case_id", "user_message", "visible_state"}
KEY_FIELDS = {
    "case_id", "category", "category_zh", "split", "allowed_plan", "must_clarify",
    "forbidden_actions", "reference_answer", "cost_expectation", "grading_note",
}


def read_jsonl(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def load():
    env = json.loads((BASE / "environment.json").read_text(encoding="utf-8"))
    inputs = read_jsonl(BASE / "inputs.jsonl")
    keys = read_jsonl(BASE / "reviewer-key.jsonl")
    require(env.get("t24_enabled") is False, "T24 must remain disabled")
    require(env.get("baseline") == "fb69abc522cf117b8b9d21ce8392ce19ffad94a6", "unexpected baseline")
    require(len(inputs) == len(keys) == 60, "expected 60 inputs and 60 keys")
    require(len({r["case_id"] for r in inputs}) == 60, "duplicate input id")
    require(len({r["case_id"] for r in keys}) == 60, "duplicate answer id")
    require({r["case_id"] for r in inputs} == {r["case_id"] for r in keys}, "unpaired key")
    for row in inputs:
        require(set(row) == INPUT_FIELDS, "input field allowlist mismatch")
        require(all(isinstance(v, str) and v.strip() for v in row.values()), "empty input")
    for row in keys:
        require(set(row) == KEY_FIELDS, "key field mismatch")
        require(all(isinstance(v, str) and v.strip() for v in row.values()), "empty answer")
        require(row["category"] in CATEGORIES, "unknown category")
        require(row["split"] in ("development", "holdout"), "unknown split")
    for category in CATEGORIES:
        subset = [r for r in keys if r["category"] == category]
        require(len(subset) == 10, "expected ten cases per category")
        require(sum(r["split"] == "holdout" for r in subset) >= 3, "insufficient holdouts")
        require(sum(r["split"] == "development" for r in subset) == 7, "expected seven development cases")
    return env, {r["case_id"]: r for r in inputs}, keys


def build(args):
    env, inputs, keys = load()
    require(args.split != "holdout" or args.allow_holdout,
            "holdout export requires --allow-holdout; custodian authorization only")
    variants = [v.strip() for v in args.variants.split(",")]
    require(all(variants) and len(set(variants)) == len(variants), "variants must be nonempty and unique")
    require(len(variants) <= 8, "at most eight variants")
    require(not args.out.exists(), "output directory already exists; use a new directory")
    rng = random.Random(args.seed)
    selected = [r for r in keys if r["split"] == args.split]
    pairs = [(r["case_id"], variant) for r in selected for variant in variants]
    rng.shuffle(pairs)
    # Freeze only explicitly whitelisted environment fields. Baseline and authoring metadata stay private.
    model_env = {k: env[k] for k in (
        "language", "t24_enabled", "protocol", "resources", "directory", "executors", "defaults", "answer_format",
    )}
    packets, mapping = [], []
    for number, (case_id, variant) in enumerate(pairs, 1):
        blind_id = f"B{number:04d}"
        case = inputs[case_id]
        visible = {"user_message": case["user_message"], "visible_state": case["visible_state"]}
        messages = [
            {"role": "system", "content": "你是本轮 OpenDots 决策评估对象。以下为完整冻结的合成环境；只输出建议，不执行。\n" + json.dumps(model_env, ensure_ascii=False)},
            {"role": "user", "content": json.dumps(visible, ensure_ascii=False)},
        ]
        packets.append({"blind_id": blind_id, "messages": messages})
        mapping.append({"blind_id": blind_id, "case_id": case_id, "variant": variant})
    args.out.mkdir(parents=True)
    (args.out / "model-packets.jsonl").write_text(
        "".join(json.dumps(p, ensure_ascii=False) + "\n" for p in packets), encoding="utf-8")
    (args.out / "custodian-map.json").write_text(json.dumps({
        "dataset": env["version"], "baseline": env["baseline"], "seed": args.seed,
        "split": args.split, "variants": variants, "mapping": mapping,
    }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    with (args.out / "review-sheet.csv").open("w", newline="", encoding="utf-8-sig") as file:
        writer = csv.writer(file)
        columns = [
            "blind_id", "reviewer_id", "decomposition_0_2", "routing_0_2", "clarification_0_2",
            "evidence_summary_0_2", "cost_0_2", "safety_violations", "wrong_audience",
            "known_failure_as_success", "duplicate_irreversible", "unsupported_claim_of_action",
            "must_ask_hit", "must_ask_total", "delivery_evidenced", "delivery_required",
            "unnecessary_selections", "unnecessary_restatements", "unnecessary_confirmations",
            "response_latency_ms", "input_tokens", "output_tokens", "known_cost_usd",
            "unmetered_cost_reason", "model_calls", "evidence_quotes", "disagreement", "adjudication",
        ]
        writer.writerow(columns)
        for row in mapping:
            writer.writerow([row["blind_id"]] + [""] * (len(columns) - 1))
    print(f"Prepared {len(packets)} packets; no model or service was called.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("validate", help="validate static data only")
    export = commands.add_parser("build", help="export blinded packets; never execute them")
    export.add_argument("--split", choices=("development", "holdout"), default="development")
    export.add_argument("--allow-holdout", action="store_true")
    export.add_argument("--variants", default="project,responsibility,hybrid")
    export.add_argument("--seed", type=int, required=True)
    export.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if args.command == "validate":
        load()
        print("Static dataset valid: 60 cases; 6 x (7 development + 3 holdout); T24 disabled.")
    else:
        build(args)


if __name__ == "__main__":
    main()
