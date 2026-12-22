// Checks the scoring and the mid-game resume of the harness, with bots and recorded games only (no model is called):
//   npx tsx --no-deprecation scripts/harness-check.ts
// 1. shared places share the mean of the places they cover;
// 2. the paired test gives the value worked out by hand for a known series;
// 3. a game cut off halfway and resumed ends exactly as the same game played in one go;
// 4. the counters and notes rebuilt from a run file are the ones the live game had.
// 5. a recorded model game, its replies served again by a stand-in for the gateway, is the same game when played in one go
//    and when cut off mid-game and resumed (same prompts, same moves, same end, same counters).
//    This part fails when the prompt of today is not the prompt of the newest recorded game: play one game on the new prompt first.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { rankScore } from '../src/game';
import { parseReply, restore } from '../src/llm';
import { GAMES, playOne } from '../src/play';
import { replayFile } from '../src/replay';
import { signFlip } from '../src/score';

const RUNS = `${__dirname}/../runs`;
const read = (f: string) => readFileSync(f, 'utf8').trim().split('\n');
// A game this check played itself (part 5) and left behind when it failed: never the recorded game, never counted.
const standIn = (s: string) => s.startsWith('llm:rec/');

async function main() {
    // 1
    assert.deepEqual([0, 1, 2, 3].map((s) => rankScore([0, 1, 2, 3], s)), [1, 2 / 3, 1 / 3, 0]);
    assert.deepEqual([0, 1, 2, 3].map((s) => rankScore([0, 0, 2, 3], s)), [2.5 / 3, 2.5 / 3, 1 / 3, 0]);
    assert.deepEqual([0, 1, 2, 3].map((s) => rankScore([0, 1, 1, 1], s)), [1, 1 / 3, 1 / 3, 1 / 3]);

    // 2: grok-4.7 minus grok-4.6, Power Grid vs hard, seeds pilot-0..9, in thirds of a rank score. 8 of the 64 sign choices reach the sum.
    assert.equal(signFlip([2, 0, 1, 0, 1, 2, 0, 3, -1, 0].map((x) => x / 3)), 0.125);

    // 3
    for (const def of Object.values(GAMES)) {
        const lineup = ['random', def.levels[1], def.levels[1], def.levels[1]];
        const whole = await playOne(def, lineup, 'resume-check', def.opts(0));
        const lines = read(whole.file);
        const end = JSON.parse(lines.at(-1)!);
        writeFileSync(whole.file, lines.slice(0, lines.length >> 1).join('\n') + '\n{"type":"move","i":'); // cut in half, the last line half-written
        const again = await playOne(def, lineup, 'resume-check', def.opts(0), true);
        const after = read(again.file).map((l) => JSON.parse(l));
        assert.equal(after.at(-1).hash, end.hash, `${def.name}: the resumed game ended differently`);
        assert.deepEqual(after.filter((l) => l.type === 'move').map((l) => l.move), lines.map((l) => JSON.parse(l)).filter((l) => l.type === 'move').map((l) => l.move));
        assert.equal(after.filter((l) => l.type === 'resume').length, 1);
        assert.ok(replayFile(again.file).ok);
        unlinkSync(whole.file);
    }

    // 4: every finished model game on the current notes rule (bench stamp present)
    let seats = 0;
    for (const f of readdirSync(RUNS).filter((f) => f.endsWith('.jsonl'))) {
        const lines = read(`${RUNS}/${f}`).map((l) => JSON.parse(l));
        const head = lines[0], end = lines.at(-1);
        if (end.type !== 'end' || !head.versions?.bench || head.seats.some(standIn)) continue;
        head.seats.forEach((s: string, seat: number) => {
            if (!s.startsWith('llm:')) return;
            const got = restore(lines, seat);
            assert.deepEqual(got.stats, end.stats[seat], `${f} seat ${seat} counters`);
            const lastMove = lines.findLast((l: any) => l.type === 'move' && l.seat === seat && l.by === 'llm');
            const reply = lines.findLast((l: any) => l.type === 'llm' && l.seat === seat && l.i === lastMove.i);
            assert.equal(got.notes, (parseReply(reply.reply) as any).notes, `${f} seat ${seat} notes`);
            seats++;
        });
    }
    assert.ok(seats > 0, 'no finished model game to check the rebuilt counters against');

    // 5
    const rec = readdirSync(RUNS).filter((f) => f.endsWith('.jsonl')).map((f) => read(`${RUNS}/${f}`).map((l) => JSON.parse(l)))
        .filter((ls) => ls.at(-1).type === 'end' && ls[0].versions?.bench && ls[0].seats.some((s: string) => s.startsWith('llm:')) && !ls[0].seats.some(standIn) && !ls[0].seats.some((s: string) => s.startsWith('llm:gdecide/'))) // the stand-in speaks chat, not the Decisions API
        .sort((a, b) => (a[0].at < b[0].at ? 1 : -1))[0];
    // One prompt can have several recorded replies (a model rejected twice for the same reason is asked the same text twice):
    // they are served in the recorded order. `asked` counts the requests per prompt in the current run.
    const replies = new Map<string, any[]>();
    for (const l of rec) if (l.type === 'llm') replies.set(l.user, [...(replies.get(l.user) ?? []), l]);
    let asked = new Map<string, number>();
    const server = createServer((q, s) => {
        let body = '';
        q.on('data', (c) => (body += c));
        q.on('end', () => {
            const user = JSON.parse(body).messages[1].content, k = asked.get(user) ?? 0;
            asked.set(user, k + 1);
            const l = replies.get(user)?.[k];
            if (!l) return s.writeHead(400).end('the recorded game has no reply to this prompt');
            s.end(JSON.stringify({ choices: [{ message: { content: l.reply } }], usage: l.usage }));
        });
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    process.env.LLM_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.LLM_KEY = 'stand-in';
    const head = rec[0], want = rec.at(-1);
    const lineup = head.seats.map((s: string) => s.replace(/^llm:/, 'llm:rec/'));
    const counters = (stats: any[]) => stats.map((s) => s && { ...s, ms: 0 });
    const same = (file: string, what: string) => {
        const end = JSON.parse(read(file).at(-1)!);
        assert.equal(end.hash, want.hash, `${what}: not the recorded game (${head.seed})`);
        assert.deepEqual(counters(end.stats), counters(want.stats), `${what}: counters`);
    };
    const whole = await playOne(GAMES[head.game], lineup, head.seed, head.opts);
    process.on('exit', () => existsSync(whole.file) && unlinkSync(whole.file)); // also when an assert below fails
    same(whole.file, 'played in one go');
    const raw = read(whole.file), out = raw.map((l) => JSON.parse(l));
    // Cut after a bot's move that the model answers next (the model has no planned moves left there), one model call into that decision.
    let cut = out.length >> 1;
    while (!(out[cut].type === 'move' && !out[cut].by && out[cut + 1].type === 'llm')) cut++;
    writeFileSync(whole.file, raw.slice(0, cut + 2).join('\n') + '\n{"type":"move","i":');
    asked = new Map(); // the resumed game has already had the replies up to the cut
    for (const l of out.slice(0, cut + 1)) if (l.type === 'llm') asked.set(l.user, (asked.get(l.user) ?? 0) + 1);
    same((await playOne(GAMES[head.game], lineup, head.seed, head.opts, true)).file, 'cut off and resumed');
    assert.equal(read(whole.file).filter((l) => l.startsWith('{"type":"resume"')).length, 1);
    server.close();
    console.log(`HARNESS CHECK PASSED: shared places, paired test, resume in ${Object.keys(GAMES).length} games, counters and notes of ${seats} model seats, recorded game ${head.game} ${head.seed} played again and resumed`);
}
main();
