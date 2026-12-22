// Play games and write one JSONL run file per game to runs/.
//   npm run play -- <game> <lineup> [games=1] [seedPrefix=bench] [parallel=1]
//   lineup: comma list per seat, e.g. random,normal,normal,normal. The first entry is the seat under test;
//   it rotates one seat per game so it never keeps the start seat.
//   npm run check [-- game]  → random vs 3 bots at every level, one game each, then replays every run.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { Game, GameDef } from './game';
import { git, randomMove, rankScore, rng } from './game';
import { Act, llmAgent, Stats } from './llm';
import { powergrid } from './games/powergrid';
import { puertorico } from './games/puertorico';
import { replayFile } from './replay';

export const GAMES: Record<string, GameDef> = { powergrid, puertorico };
const RUNS = `${__dirname}/../runs`;

type Agent = { name: string; act(game: Game, seat: number, i: number): Act | Promise<Act>; stats?: Stats };

// Seeded per move, not per game: a resumed game draws the same moves as one played in one go.
const randomAgent = (seed: string): Agent => ({ name: 'random', act: (game, seat, i) => ({ move: randomMove(game.legal(seat), rng(`${seed}/${i}`)) }) });

const botAgent = (level: string, lineup: string[]): Agent => ({
    name: level,
    act: (game, seat) => ({ move: game.bot(level, seat, lineup.flatMap((s, i) => (s === level ? [] : [i]))) }), // the seats not on this level
});

function agent(spec: string, seat: number, seed: string, def: GameDef, log: (o: object) => void, lineup: string[], past: any[]): Agent {
    if (spec === 'random') return randomAgent(seed);
    if (spec.startsWith('llm:')) return llmAgent(spec.slice(4), seed, log, past, seat);
    if (def.levels.includes(spec)) return botAgent(spec, lineup);
    throw new Error(`unknown agent ${spec}; have random, llm:<model>, ${def.levels.join(', ')}`);
}

export async function playOne(def: GameDef, lineup: string[], seed: string, opts: Record<string, unknown>, resume = false) {
    const n = lineup.length;
    const file = `${RUNS}/${`${def.name}-${seed}-${lineup.join('_')}`.replace(/[^\w.-]/g, '_')}.jsonl`;
    mkdirSync(RUNS, { recursive: true });
    // bench: this repo's code that decides how a game is played and what the model is shown (harness, prompt, parser).
    const versions = { ...def.versions(), bench: git(`${__dirname}/..`, 'src/game.ts', 'src/llm.ts', 'src/play.ts', `src/games/${def.name}.ts`) };
    // Resume: a finished run file (last line is the end record) is reused, not played again.
    const old = resume && existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [];
    const last = old[old.length - 1];
    if (last?.startsWith('{"type":"end"')) {
        // One series, one version: a game finished on another engine or prompt is not counted in, and not overwritten.
        const was = JSON.stringify(JSON.parse(old[0]).versions);
        if (was !== JSON.stringify(versions))
            throw new Error(`${file} was finished on ${was}, the code is now ${JSON.stringify(versions)}. Use a new seed prefix, or move the old files away.`);
        const e = JSON.parse(last);
        return { file, ranks: e.ranks as number[], score: rankScore(e.ranks, 0), ms: e.ms as number, stats: e.stats as (Stats | null)[] };
    }
    // An unfinished file from the same code and the same table is continued after its last recorded move:
    // a game that lost its process, its disk or its quota hours in does not start over.
    // Lines after that move (calls for a decision that was never made, a half-written line) are dropped.
    const lines: any[] = [];
    for (const l of old) {
        try {
            lines.push(JSON.parse(l));
        } catch {
            break;
        }
    }
    const h = lines[0];
    const same = h?.type === 'header' && JSON.stringify([h.seats, h.opts, h.versions]) === JSON.stringify([lineup, opts, versions]);
    const keep = same ? lines.findLastIndex((l) => l.type === 'move') + 1 : 0;
    const past = lines.slice(0, keep);
    const out = (o: object) => appendFileSync(file, JSON.stringify(o) + '\n');
    writeFileSync(file, old.slice(0, keep).map((l) => l + '\n').join('')); // otherwise a rerun with the same seed overwrites, never appends
    const agents = lineup.map((s, i) => agent(s, i, `${seed}/seat${i}`, def, out, lineup, past));
    const moves = past.filter((l) => l.type === 'move');
    if (keep) out({ type: 'resume', i: moves.length, at: new Date().toISOString() });
    else out({ type: 'header', game: def.name, seed, players: n, opts, seats: lineup, versions, at: new Date().toISOString() });

    const game = def.create(seed, n, opts);
    for (const l of moves) game.apply(l.seat, l.move);
    const t0 = Date.now() - moves.reduce((s, l) => s + l.ms, 0);
    for (let i = moves.length; !game.done(); i++) {
        if (i > 50_000) throw new Error(`${file}: game did not end`);
        const seat = game.actors()[0]; // simultaneous phases: engine accepts them one at a time
        const t = Date.now();
        const { move: m, ...how } = await agents[seat].act(game, seat, i);
        const why = game.check(seat, m);
        if (why) throw new Error(`${agents[seat].name} seat ${seat} made an illegal move ${JSON.stringify(m)}: ${why}`);
        game.apply(seat, m);
        out({ type: 'move', i, seat, move: m, ms: Date.now() - t, ...how });
    }
    const ranks = game.ranks();
    const stats = agents.map((a) => a.stats ?? null);
    out({ type: 'end', ranks, scores: game.scores(), hash: game.hash(), ms: Date.now() - t0, stats });
    return { file, ranks, score: rankScore(ranks, 0), ms: Date.now() - t0, stats };
}

// Same seat rotation as 电力工厂/server/src/tournament.ts: seat i plays lineup[(i + g) % n].
const rotate = (lineup: string[], g: number) => lineup.map((_, i) => lineup[(i + g) % lineup.length]);

if (require.main === module) main();

async function main() {
    const args = process.argv.slice(2);
    if (args[0] === '--check') {
        const def = GAMES[args[1] ?? 'powergrid'];
        let ok = 0;
        for (const [g, level] of def.levels.entries()) {
            const lineup = rotate(['random', level, level, level], g);
            const seed = `check-${g}`;
            const r = await playOne(def, lineup, seed, def.opts(g));
            const rep = replayFile(r.file);
            const seatOfRandom = lineup.indexOf('random');
            console.log(`${level.padEnd(7)} random seat ${seatOfRandom} rank ${r.ranks[seatOfRandom] + 1}/4  ${(r.ms / 1000).toFixed(1)}s  replay ${rep.ok ? 'OK' : 'MISMATCH ' + rep.why}`);
            if (rep.ok) ok++;
        }
        console.log(ok === def.levels.length ? 'CHECK PASSED' : 'CHECK FAILED');
        process.exit(ok === def.levels.length ? 0 : 1);
    }
    const [gameName = 'powergrid', lineupArg = 'random,normal,normal,normal', nArg = '1', prefix = 'bench', parArg = '1'] = args;
    const def = GAMES[gameName] ?? (() => { throw new Error(`unknown game ${gameName}`); })();
    const base = lineupArg.split(',');
    const n = Number(nArg);
    let sum = 0, wins = 0, done = 0, next = 0;
    const tot = { decisions: 0, rejected: 0, fallback: 0, promptTokens: 0, outputTokens: 0 };
    const one = async (g: number) => {
        const lineup = rotate(base, g);
        const me = lineup.indexOf(base[0]);
        try {
            const r = await playOne(def, lineup, `${prefix}-${g}`, def.opts(g), true);
            const s = rankScore(r.ranks, me);
            sum += s;
            done++;
            if (r.ranks[me] === 0) wins++;
            const st = r.stats[me];
            if (st) for (const k of Object.keys(tot) as (keyof typeof tot)[]) tot[k] += st[k];
            const llm = st ? `  decisions ${st.decisions} rejected ${st.rejected} fallback ${st.fallback} calls ${st.calls} in ${st.promptTokens} (cached ${st.cachedTokens}) out ${st.outputTokens}` : '';
            console.log(`game ${g}: ${lineup.join(',')} ranks ${r.ranks.map((x) => x + 1).join(',')}  ${base[0]} score ${s.toFixed(2)}  ${(r.ms / 1000).toFixed(1)}s${llm}`);
        } catch (e: any) {
            console.log(`game ${g}: ${lineup.join(',')} FAILED ${e.message ?? e}`); // the run file keeps the moves so far
            if (/usage limit|quota reached/i.test(String(e.message))) next = n; // quota is gone: start no more games; rerun later resumes
        }
    };
    // Games run side by side (only useful when an LLM seat waits on the network).
    await Promise.all(Array.from({ length: Number(parArg) }, async () => { while (next < n) await one(next++); }));
    console.log(`${base[0]} mean rank score ${(sum / done || 0).toFixed(3)}, win ${((100 * wins) / done || 0).toFixed(1)}% over ${done}/${n} finished games`);
    if (tot.decisions)
        console.log(`legality: ${tot.rejected} rejected / ${tot.decisions} decisions = ${((100 * tot.rejected) / tot.decisions).toFixed(1)}%, ${tot.fallback} random fallbacks; tokens in ${tot.promptTokens} out ${tot.outputTokens}`);
}
