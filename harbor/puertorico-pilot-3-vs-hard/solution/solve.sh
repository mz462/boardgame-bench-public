#!/bin/sh
# Reference player: the strongest bot ("master") plays the agent's seat to the end. Scores 1.0 on this seed.
node "$(dirname "$0")/bgb-oracle.min.js" auto master
