// Elo for every agent in a set of finished runs: each 4-player result is split into its 6 pairwise
// outcomes, a Bradley-Terry model is fit (MM algorithm), normal is pinned to 1500.
// The 90% intervals come from resampling whole games (pairs from one game are not independent).
//   npm run elo -- [file prefix ...]       e.g. npm run elo -- powergrid-elo- powergrid-pilot- powergrid-gate-
import { readdirSync, readFileSync } from 'node:fs';
import { rng } from './game';

const RUNS = `${__dirname}/../runs`;
export type G = { seats: string[]; ranks: number[]; file: string; seed: string; at: string; versions: Record<string, string>; stats: any[]; done: boolean };

// all: also the unfinished games (done false, no ranks) and the games with a hunt bot. The board lists them; Elo and score must not use them.
export function load(prefixes: string[], all = false): G[] {
    const out: G[] = [];
    for (const f of readdirSync(RUNS)) {
        if (!f.endsWith('.jsonl') || !prefixes.some((p) => f.startsWith(p))) continue;
        const lines = readFileSync(`${RUNS}/${f}`, 'utf8').trim().split('\n');
        const head = JSON.parse(lines[0]);
        let end: any = {};
        try {
            end = JSON.parse(lines.at(-1)!);
        } catch {} // a half-written last line: the game was cut off
        const done = end.type === 'end';
        // a team bot (hunt) does not play for its own rank: pairwise results say nothing about solo strength
        if (!all && (!done || head.seats.includes('hunt'))) continue;
        out.push({ seats: head.seats, ranks: done ? end.ranks : [], file: f, seed: head.seed, at: head.at, versions: head.versions ?? {}, stats: done ? end.stats : [], done });
    }
    return out;
}

export function fit(games: G[], anchor = 'normal'): Map<string, number> {
    const names = [...new Set(games.flatMap((g) => g.seats))];
    const ix = new Map(names.map((n, i) => [n, i]));
    const k = names.length;
    const wins = Array(k).fill(0);
    const n = Array.from({ length: k }, () => Array(k).fill(0)); // games played between i and j
    for (const g of games)
        for (let a = 0; a < g.seats.length; a++)
            for (let b = a + 1; b < g.seats.length; b++) {
                const i = ix.get(g.seats[a])!, j = ix.get(g.seats[b])!;
                if (i === j) continue; // same agent in two seats tells nothing
                n[i][j]++, n[j][i]++;
                if (g.ranks[a] === g.ranks[b]) (wins[i] += 0.5), (wins[j] += 0.5); // a shared place
                else wins[g.ranks[a] < g.ranks[b] ? i : j]++;
            }
    // Prior: half a win and half a loss on every pairing seen, so an agent that never wins (random) stays finite.
    for (let i = 0; i < k; i++) for (let j = 0; j < k; j++) if (n[i][j]) (wins[i] += 0.5), (n[i][j] += 1);
    let p = Array(k).fill(1);
    for (let it = 0; it < 2000; it++) {
        p = p.map((pi, i) => wins[i] / n[i].reduce((s, nij, j) => (nij ? s + nij / (pi + p[j]) : s), 0));
        const g = Math.exp(p.reduce((s, x) => s + Math.log(x), 0) / k);
        p = p.map((x) => x / g);
    }
    const base = p[ix.get(anchor) ?? 0];
    return new Map(names.map((nm, i) => [nm, 1500 + 400 * Math.log10(p[i] / base)]));
}

// Every agent's Elo with its 90% interval, best first.
export function table(games: G[]) {
    const est = fit(games);
    const r = rng('elo-bootstrap');
    const boots: Map<string, number>[] = [];
    for (let b = 0; b < 200; b++) boots.push(fit(games.map(() => games[Math.floor(r() * games.length)])));
    const q = (xs: number[], f: number) => xs.sort((a, b) => a - b)[Math.floor(f * (xs.length - 1))];
    return [...est].sort((a, b) => b[1] - a[1]).map(([name, elo]) => {
        const xs = boots.map((m) => m.get(name)).filter((x): x is number => x !== undefined);
        return { name, elo, lo: q(xs, 0.05), hi: q(xs, 0.95), games: games.filter((g) => g.seats.includes(name)).length };
    });
}

if (require.main === module) {
    const prefixes = process.argv.slice(2);
    const games = load(prefixes.length ? prefixes : ['powergrid-']);
    console.log(`${games.length} games`);
    for (const t of table(games)) console.log(`${t.name.padEnd(26)} ${t.elo.toFixed(0).padStart(5)}   90% [${t.lo.toFixed(0)}, ${t.hi.toFixed(0)}]   games ${t.games}`);
}
