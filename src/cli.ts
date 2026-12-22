// Shell interface to one seeded game, for agents that work in a container (Harbor task format).
//   bgb rules            the rules summary (same all game)
//   bgb state            what your seat sees now, ending with LEGAL MOVES
//   bgb move "<move>"    play one move, written as in LEGAL MOVES
//   bgb verify <task.json> <log> [rewardFile]   verifier: replays the log and prints the rank score
// The other seats are bots; they move as soon as it is their turn. The game is a JSONL move log:
// the verifier replays it from the seed, recomputes every bot move and checks every agent move,
// so editing the log by hand cannot raise the score.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Game, GameDef } from './game';
import { rankScore } from './game';
import { puertorico } from './games/puertorico';

declare const __ORACLE__: boolean | undefined; // set only in the bundle that ships in solution/
const ORACLE = typeof __ORACLE__ !== 'undefined' || process.env.BGB_ORACLE === '1';

const GAMES: Record<string, GameDef> = { puertorico };
type Task = { game: string; seed: string; seats: string[]; opts?: Record<string, unknown> }; // seats: bot level per seat, "agent" for the seat under test

const readTask = (file: string): Task => JSON.parse(readFileSync(file, 'utf8'));
const create = (t: Task) => {
    const def = GAMES[t.game] ?? (() => { throw new Error(`unknown game ${t.game}`); })();
    return def.create(t.seed, t.seats.length, t.opts ?? def.opts(0));
};
const botMove = (t: Task, game: Game, seat: number) => game.bot(t.seats[seat], seat, t.seats.flatMap((s, i) => (s === t.seats[seat] ? [] : [i])));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// Replays a log. Returns the game and why the log is not a fair game, if it is not.
function replay(t: Task, lines: any[]) {
    const game = create(t);
    for (const l of lines) {
        if (l.type !== 'move') continue;
        if (game.done()) return { game, bad: `move ${l.i} after the game ended` };
        const seat = game.actors()[0];
        if (l.seat !== seat) return { game, bad: `move ${l.i}: seat ${l.seat} moved on seat ${seat}'s turn` };
        if (t.seats[seat] === 'agent') {
            const why = game.check(seat, l.move);
            if (why) return { game, bad: `move ${l.i}: ${why}` };
        } else if (!same(botMove(t, game, seat), l.move)) return { game, bad: `move ${l.i}: not the ${t.seats[seat]} bot's move` };
        game.apply(seat, l.move);
    }
    return { game, bad: null as string | null };
}

const lines = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

function main() {
    const [cmd, ...args] = process.argv.slice(2);
    if (cmd === 'verify') {
        const [taskFile, log, rewardFile] = args;
        const t = readTask(taskFile);
        const me = t.seats.indexOf('agent');
        const ls = lines(log);
        const { game, bad } = replay(t, ls);
        const rejected = ls.filter((l) => l.type === 'reject').length;
        const reward = bad || !game.done() ? 0 : rankScore(game.ranks(), me);
        const out = { reward, finished: game.done(), invalid: bad, rank: game.done() ? game.ranks()[me] + 1 : null, rejected, scores: game.done() ? game.scores() : null };
        console.log(JSON.stringify(out));
        if (rewardFile) {
            mkdirSync(dirname(rewardFile), { recursive: true });
            writeFileSync(rewardFile, String(reward));
        }
        return;
    }
    const t = readTask(process.env.BGB_TASK ?? '/opt/bgb/task.json');
    const log = process.env.BGB_LOG ?? '/var/lib/bgb/game.jsonl';
    const me = t.seats.indexOf('agent');
    mkdirSync(dirname(log), { recursive: true });
    const { game, bad } = replay(t, lines(log));
    if (bad) throw new Error(`the game log is damaged (${bad}); the task cannot be scored`);
    let i = lines(log).filter((l) => l.type === 'move').length;
    const put = (o: object) => appendFileSync(log, JSON.stringify(o) + '\n');
    const bots = () => {
        while (!game.done() && game.actors()[0] !== me) {
            const seat = game.actors()[0];
            const move = botMove(t, game, seat);
            game.apply(seat, move);
            put({ type: 'move', i: i++, seat, move });
        }
    };
    const show = () => {
        if (!game.done()) return console.log(game.prompt(me).state);
        const ranks = game.ranks();
        console.log(`GAME OVER. You are P${me} and placed ${ranks[me] + 1} of ${ranks.length}.\n${JSON.stringify(game.scores())}`);
    };
    bots();
    if (cmd === 'rules') return console.log(game.prompt(me).rules);
    if (cmd === 'state') return show();
    if (cmd === 'move') {
        if (game.done()) return show();
        const text = args.join(' ');
        const m = game.parse(me, text);
        const why = typeof m === 'string' ? m : game.check(me, m);
        if (why) {
            put({ type: 'reject', i, text, why });
            console.log(`REJECTED: ${why}. Nothing was played.\n`);
            show();
            process.exitCode = 1;
            return;
        }
        game.apply(me, m);
        put({ type: 'move', i: i++, seat: me, move: m, text });
        bots();
        return show();
    }
    // Reference player for solution/solve.sh: the agent seat plays a bot level's moves to the end.
    if (cmd === 'auto' && ORACLE) {
        while (!game.done()) {
            const move = game.bot(args[0] ?? 'master', me, t.seats.flatMap((_, s) => (s === me ? [] : [s])));
            game.apply(me, move);
            put({ type: 'move', i: i++, seat: me, move });
            bots();
        }
        return show();
    }
    console.log('usage: bgb rules | bgb state | bgb move "<move as written in LEGAL MOVES>"');
    process.exitCode = 2;
}

main();
