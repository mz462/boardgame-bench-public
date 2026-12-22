// Every legal move's text must parse back to that move, in every phase, at 3, 4 and 5 players; bad mayor text must get a reason.
//   npx tsx --no-deprecation scripts/puertorico-check.ts [dumpPromptsDir]
import { mkdirSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual as same } from 'node:util';
import { randomMove, rng } from '../src/game';
import { moveText, puertorico } from '../src/games/puertorico';

const dump = process.argv[2];
if (dump) mkdirSync(dump, { recursive: true });
const seenPhases = new Set<string>();
let steps = 0, moves = 0, mayors = 0;
for (const players of [3, 4, 5]) for (let g = 0; g < 20; g++) {
    const seed = `check-${players}-${g}`;
    const game: any = puertorico.create(seed, players, puertorico.opts(g));
    const r = rng(seed);
    while (!game.done()) {
        const seat = game.actors()[0];
        const s = game.state;
        const legal = game.legal(seat);
        const texts = legal.map((m: any) => moveText(s, m));
        if (new Set(texts).size !== texts.length) throw new Error(`duplicate text in ${s.phase}: ${texts}`);
        for (const [i, m] of legal.entries()) {
            const back = game.parse(seat, texts[i] + ' (cost 3)');
            if (!same(back, m)) throw new Error(`${s.phase}: "${texts[i]}" parsed to ${JSON.stringify(back)}, want ${JSON.stringify(m)}`);
            const why = game.check(seat, m);
            if (why) throw new Error(`${s.phase}: "${texts[i]}" fails check: ${why}`);
            moves++;
        }
        const p = game.prompt(seat);
        if (/"rng"|"seed"|"deck"/.test(p.state)) throw new Error('prompt leaks hidden state');
        if (dump && players === 4 && g === 0 && (!seenPhases.has(s.phase) || s.round === 8)) {
            writeFileSync(`${dump}/${String(steps).padStart(4, '0')}-${s.phase}.txt`, `${p.state}\n`);
            if (!seenPhases.size) writeFileSync(`${dump}/rules.txt`, p.rules);
        }
        seenPhases.add(s.phase);
        if (s.phase === 'store' && legal.length > 1 && typeof game.parse(seat, 'store') !== 'string') throw new Error('bare "store" should be ambiguous');
        if (s.phase === 'mayor') {
            mayors++;
            for (const bad of ['mayor island corn=99', 'mayor city nosuch=1', 'mayor corn=1'])
                if (typeof game.parse(seat, bad) !== 'string') throw new Error(`"${bad}" should be refused`);
        }
        // A bot move half the time reaches the later game (buildings, warehouses, wharf) that random play rarely does.
        const m = g % 2 ? game.bot('normal', seat) : randomMove(legal, r);
        game.apply(seat, m);
        steps++;
    }
    if (game.ranks().length !== players || Math.min(...game.ranks()) !== 0) throw new Error('bad ranks');
}
const want = ['role', 'settler', 'mayor', 'builder', 'bonus', 'trader', 'captain', 'store'];
for (const ph of want) if (!seenPhases.has(ph)) throw new Error(`phase ${ph} never seen`);
console.log(`OK ${steps} steps, ${moves} moves round-tripped, ${mayors} mayor turns, phases: ${[...seenPhases].join(' ')}`);
