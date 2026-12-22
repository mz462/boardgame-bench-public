// Rebuild a game from its run file (seed + moves) and compare with the recorded end.
//   npm run replay -- runs/<file>.jsonl
import { readFileSync } from 'node:fs';
import { GAMES } from './play';

export function replayFile(file: string): { ok: boolean; why?: string } {
    const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const head = lines[0], end = lines[lines.length - 1];
    if (head.type !== 'header' || end.type !== 'end') return { ok: false, why: 'incomplete run file' };
    const game = GAMES[head.game].create(head.seed, head.players, head.opts);
    for (const l of lines) {
        if (l.type !== 'move') continue;
        try {
            game.apply(l.seat, l.move);
        } catch (e: any) {
            return { ok: false, why: `move ${l.i} rejected: ${e.message}` };
        }
    }
    if (!game.done()) return { ok: false, why: 'game not over after replay' };
    if (game.hash() !== end.hash) return { ok: false, why: `hash ${game.hash()} != ${end.hash}` };
    if (JSON.stringify(game.ranks()) !== JSON.stringify(end.ranks)) return { ok: false, why: 'ranks differ' };
    return { ok: true };
}

if (require.main === module) {
    let bad = 0;
    for (const f of process.argv.slice(2)) {
        const r = replayFile(f);
        console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${f}${r.why ? '  ' + r.why : ''}`);
        if (!r.ok) bad++;
    }
    process.exit(bad ? 1 : 0);
}
