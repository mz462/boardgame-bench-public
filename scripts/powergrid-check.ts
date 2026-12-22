// Checks three facts the Power Grid prompt states against what the engine then does, over 4 bot games (both maps, both variants):
//   npx tsx --no-deprecation scripts/powergrid-check.ts
// 1. the opening price written next to each "choose N" is the price the engine charges or sets;
// 2. "powered last round" is the count each seat was paid for;
// 3. auction results reach RECENT EVENTS.
import assert from 'node:assert/strict';
import { move } from '../../电力工厂/server/node_modules/powergrid-engine';
import { powergrid } from '../src/games/powergrid';

let choices = 0, discounts = 0, rounds = 0;
for (let g = 0; g < 4; g++) {
    const game: any = powergrid.create(`prompt-check-${g}`, 4, powergrid.opts(g));
    let income: number[] = [], shown = game.powered, sawAuctionResult = false;
    while (!game.done()) {
        const seat = game.actors()[0];
        const G = game.G;
        const state: string = game.prompt(seat).state;
        sawAuctionResult ||= state.includes('wins the bid and pays');
        if (game.powered) assert.ok(state.includes(`(you): `) && new RegExp(`P${seat} \\(you\\):[^\\n]*\\n[^\\n]*powered last round: ${game.powered[seat]}\\b`).test(state), 'own powered count missing');

        for (const m of game.legal(seat).filter((m: any) => m.name === 'ChoosePowerPlant')) {
            const said = Number(state.match(new RegExp(`\\n  choose ${m.data} .*\\$(\\d+)\\)`))?.[1]);
            const after: any = move(structuredClone(G), { ...m, time: game.clock + 1000 }, seat);
            const bought = !after.chosenPowerPlant; // alone in the auction: the engine sells at once
            assert.equal(said, bought ? G.players[seat].money - after.players[seat].money : after.minimunBid, `choose ${m.data} price`);
            choices++;
            if (said === 1) discounts++;
        }

        const m = game.bot('normal', seat);
        const before = G.players[seat].money;
        const paying = G.phase === 'Bureaucracy' && m.name === 'Pass';
        game.apply(seat, m);
        if (paying) income[seat] = game.G.players[seat].money - before;
        if (game.powered !== shown) {
            shown = game.powered;
            shown.forEach((n: number, i: number) => assert.equal(game.G.paymentTable[n], income[i], `P${i} powered ${n} but was paid ${income[i]}`));
            income = [];
            rounds++;
        }
    }
    assert.ok(sawAuctionResult, 'no auction result in RECENT EVENTS');
}
assert.ok(discounts > 0 && rounds > 20, 'the check never saw a discount or a paid round');
console.log(`POWERGRID PROMPT CHECK PASSED: ${choices} opening prices (${discounts} at the $1 discount), ${rounds} paid rounds`);
