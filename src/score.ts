// The main table: each model's mean rank score at each kind of table, and, when two models sat at the same table,
// which one placed higher game by game.
//   npm run score -- [file prefix ...]       e.g. npm run score -- powergrid-pilot- powergrid-duel-
// A same-table series (the `duel` prefix) is played with the two models in opposite seats, e.g.
//   npm run play -- powergrid llm:A,hard,llm:B,hard 12 duel 4
// so that over the seat rotation each of them sits in every seat and neither always acts just before the other.
import { rankScore, rng } from './game';
import { load } from './elo';

const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;

// 90% interval of the mean by resampling whole games.
export function interval(xs: number[], r = rng('score-bootstrap')): [number, number] {
    const ms = Array.from({ length: 2000 }, () => mean(xs.map(() => xs[Math.floor(r() * xs.length)]))).sort((a, b) => a - b);
    return [ms[Math.floor(0.05 * 1999)], ms[Math.floor(0.95 * 1999)]];
}

// Two-sided paired sign-flip test on per-game differences: how often a random choice of signs gives a mean at least this far from 0.
// Every choice of signs up to 20 games (exact), 100 000 seeded draws beyond.
export function signFlip(d: number[], r = rng('score-signflip')): number {
    const obs = Math.abs(d.reduce((s, x) => s + x, 0)) - 1e-9;
    const exact = d.length <= 20;
    const n = exact ? 2 ** d.length : 100_000;
    let hit = 0;
    for (let k = 0; k < n; k++) {
        let s = 0;
        for (let j = 0; j < d.length; j++) s += (exact ? (k >> j) & 1 : r() < 0.5) ? d[j] : -d[j];
        if (Math.abs(s) >= obs) hit++;
    }
    return hit / n;
}

if (require.main === module) {
    const prefixes = process.argv.slice(2);
    const games = load(prefixes.length ? prefixes : ['powergrid-']);
    const llm = (s: string) => s.startsWith('llm:');
    const series = new Map<string, { score: number[]; wins: number }>();
    const pairs = new Map<string, number[]>(); // "A | B" -> A's score minus B's, per game
    for (const g of games)
        g.seats.forEach((a, i) => {
            if (!llm(a)) return;
            const others = g.seats.filter((_, j) => j !== i).map((s) => s.replace(/^llm:/, '')).sort().join(', ');
            const s = series.get(`${a.slice(4)}  vs  ${others}`) ?? { score: [], wins: 0 };
            s.score.push(rankScore(g.ranks, i));
            if (g.ranks[i] === 0) s.wins++;
            series.set(`${a.slice(4)}  vs  ${others}`, s);
            g.seats.forEach((b, j) => {
                if (!llm(b) || a >= b) return; // each pair once, and never a model against itself
                const k = `${a.slice(4)} | ${b.slice(4)}`;
                pairs.set(k, [...(pairs.get(k) ?? []), rankScore(g.ranks, i) - rankScore(g.ranks, j)]);
            });
        });
    console.log(`${games.length} games\n\nmean rank score (1 = always first, 0 = always last), 90% interval, wins`);
    for (const [k, s] of [...series].sort((a, b) => mean(b[1].score) - mean(a[1].score))) {
        const [lo, hi] = interval(s.score);
        console.log(`  ${mean(s.score).toFixed(3)}  [${lo.toFixed(2)}, ${hi.toFixed(2)}]  ${String(s.wins).padStart(2)}/${String(s.score.length).padEnd(3)} ${k}`);
    }
    if (pairs.size) console.log('\nsame table: games where the first placed higher / same / lower, mean score difference, p');
    for (const [k, d] of pairs)
        console.log(`  ${d.filter((x) => x > 0).length} / ${d.filter((x) => x === 0).length} / ${d.filter((x) => x < 0).length}   ${mean(d) >= 0 ? '+' : ''}${mean(d).toFixed(3)}   p=${signFlip(d).toFixed(3)}   ${k}`);
}
