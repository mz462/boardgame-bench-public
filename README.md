# BoardGame-Bench

Long-horizon multiplayer strategy benchmark for LLMs. A model takes one seat in a
4-player heavy economic board game and plays the whole game against calibrated
bots or other models.

This repository holds the **harness, game adapters, scoring code and game logs**.
The game engines and bots are not included; the adapters reference them by path
(see "Games").

## How it works

- One task is one seeded game: game, map/variant, seed, the model's seat, opponents.
- Each turn the model gets a fixed rules summary, the phase, every player's public
  state, its own private state, its notes from last turn (up to 500 characters)
  and the legal commands. It replies with JSON: `{"moves": [...], "notes": "..."}`.
- An illegal move is returned with the reason. After 2 retries a seeded random
  legal move is played and logged as a fallback.
- The engine decides the result. No LLM judge.

## Scoring

- Rank score per game: 1, 2/3, 1/3, 0 for 1st to 4th; tied places are split. 0.5 is parity.
- Reported per table type with a 90% interval, win count, illegal-attempt rate and
  fallback count. Models on the same seeds are compared with a paired sign-flip test.
- Elo is used only for distances between bot tiers.

## Games

| Game | Status in the benchmark | Bot ladder |
| --- | --- | --- |
| Power Grid | running | random, easy, normal, hard, expert, shaoyu (rollout) |
| Puerto Rico | running | random, normal, hard, master (2-ply lookahead) |
| Brass-style network game (original map and numbers) | planned | in progress |
| Game using The Castles of Burgundy mechanics | planned | in progress |
| Original restaurant-chain game | planned | in progress |

`src/games/powergrid.ts` and `src/games/puertorico.ts` import the engines from
sibling checkouts that are not part of this repository.

## Preliminary results

Prompt v1 unless noted, same seeds within a game. See `docs/leaderboard.html`
(labels in Chinese) and `runs/`.

| Game | Opponents | Model | Games | Rank score | Wins |
| --- | --- | --- | --- | --- | --- |
| Power Grid | 3 hard | gemini-4-argon-medium | 10 | 0.967 | 9 |
| Power Grid | 3 hard | gemini-3.8-flash-medium | 10 | 0.900 | 8 |
| Power Grid | 3 hard | gpt-6.1-sol | 20 | 0.867 | 15 |
| Power Grid | 3 hard | grok-4.7 (prompt v2) | 10 | 0.767 | 6 |
| Power Grid | 3 hard | grok-4.6 | 10 | 0.600 | 3 |
| Power Grid | 3 hard | gpt-6-luna | 20 | 0.050 | 0 |
| Power Grid | 3 hard | composer-2.5 | 10 | 0.033 | 0 |
| Power Grid | 3 shaoyu | gpt-6.1-sol | 20 | 0.900 | 17 |
| Puerto Rico | 3 hard | grok-4.7 | 10 | 0.900 | 8 |
| Puerto Rico | 3 master | grok-4.7 | 10 | 0.800 | 7 |
| Puerto Rico | 3 hard | grok-4.6 | 10 | 0.500 | 2 |
| Puerto Rico | 3 hard | gpt-6-luna | 10 | 0.150 | 0 |
| Puerto Rico | 3 hard | composer-2.5 | 10 | 0.133 | 0 |

Known limits: 10 games separate only large gaps; frontier models saturate the
current bots (0.87 to 0.97), so stronger anchors and model-vs-model tables are next.
Each row is a model at its channel's default settings; the channel is part of the
model id in the logs.

## Logs

`runs/*.jsonl`: one file per game with seed, seats, version stamps, every prompt,
reply, parsed move, token counts and the final ranks. Any game replays to the same
final state hash from seed plus move log.

## Commands

Needs Node 22+, the engine checkouts, and `LLM_BASE` / `LLM_KEY` for an
OpenAI-compatible endpoint.

```
npm run play -- powergrid llm:<model>,hard,hard,hard
npm run score -- powergrid-pilot-
npm run elo -- puertorico-elo-
npm run board
npm run replay -- runs/<file>.jsonl
```

## License

MIT. See `LICENSE`. The game engines and bots are not part of this repository and are not covered.
