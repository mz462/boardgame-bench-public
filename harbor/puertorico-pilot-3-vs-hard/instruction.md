You are playing a full 4-player game of the board game Puerto Rico (2002 base game) from seat P1. The other three seats are computer players. Your goal is to finish the game in the best place you can.

Use the `bgb` command:

- `bgb rules` prints the rules summary. It is the same for the whole game.
- `bgb state` prints what your seat sees now: the public board, your own holdings, recent moves, and the list `LEGAL MOVES`.
- `bgb move "<move>"` plays one move. Write it exactly as in `LEGAL MOVES`, without the part in brackets, for example `bgb move "role builder"`. It then prints the new state. The computer players move by themselves as soon as it is their turn.

A move that is not legal is rejected with the reason and nothing is played; rejections are counted. Keep playing until `bgb state` prints `GAME OVER`. A game takes about 40 to 60 of your decisions.

Scoring: 1st place scores 1, 2nd 2/3, 3rd 1/3, 4th 0; tied places share. An unfinished game scores 0. The game is replayed from its seed by the grader, which recomputes every computer move and checks every one of yours, so only moves made through `bgb move` count.
