#!/bin/sh
# Replays the move log with the grader's own copy of the engine and task settings, then writes the rank score.
mkdir -p /logs/verifier
node "$(dirname "$0")/bgb.min.js" verify "$(dirname "$0")/task.json" /var/lib/bgb/game.jsonl /logs/verifier/reward.txt \
    | tee /logs/verifier/result.json
[ -s /logs/verifier/reward.txt ] || echo 0 > /logs/verifier/reward.txt
