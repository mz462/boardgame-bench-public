// Power Grid adapter over the patched engine and bots in ../电力工厂/server (not the npm build).
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { ended, GameState, move, playersSortedByScore, setup, stripSecret } from '../../../电力工厂/server/node_modules/powergrid-engine';
import { chooseMove, Level, publicMoney } from '../../../电力工厂/server/src/ai';
import { minimumPlantBid } from '../../../电力工厂/server/node_modules/powergrid-engine/src/auction-pricing';
import { git } from '../game';
import type { Game, GameDef, Move } from '../game';

const ROOT = `${__dirname}/../../../电力工厂`;
// The engine is npm powergrid-engine plus server/patches (installed copy, not in git): say so when the installed copy is not the patched one.
const unpatched = () => {
    try {
        execSync('patch -s -f -R --dry-run -p1 -d node_modules/powergrid-engine < patches/powergrid-engine.patch', { cwd: `${ROOT}/server`, stdio: 'ignore' });
        return '';
    } catch {
        return '+unpatched';
    }
};
const FUELS = ['coal', 'oil', 'garbage', 'uranium'] as const;
const TYPE = ['coal', 'oil', 'garbage', 'uranium', 'coal/oil', 'eco', 'fusion', 'step3', 'garbage/oil'];
const DEFAULT_PRICES: Record<string, number[]> = {
    coal: [1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 5, 6, 6, 6, 7, 7, 7, 8, 8, 8],
    oil: [1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 5, 6, 6, 6, 7, 7, 7, 8, 8, 8],
    garbage: [1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 5, 6, 6, 6, 7, 7, 7, 8, 8, 8],
    uranium: [1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 14, 16],
};

const plant = (p: any) =>
    p.type === 7 ? 'Step 3 card' : p.cost === 0 ? `#${p.number} ${TYPE[p.type]} ->${p.citiesPowered}` : `#${p.number} ${TYPE[p.type]} ${p.cost}->${p.citiesPowered}`;
// The cubes left in a market, cheapest first (the market fills from the expensive end).
const cubes = (G: any, r: string) => {
    const prices: number[] = G[`${r}Prices`] ?? DEFAULT_PRICES[r];
    return prices.slice(prices.length - G[`${r}Market`]);
};
const runs = (xs: number[]) => {
    const out: string[] = [];
    for (let i = 0; i < xs.length; ) {
        let j = i;
        while (j < xs.length && xs[j] === xs[i]) j++;
        out.push(`$${xs[i]}x${j - i}`);
        i = j;
    }
    return out.join(' ') || 'empty';
};
const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim().replace(/\s+/g, ' ');

export function moveText(m: any): string {
    const d = m.data;
    switch (m.name) {
        case 'ChoosePowerPlant': return `choose ${d}`;
        case 'Bid': return `bid ${d}`;
        case 'DiscardPowerPlant': return `discard plant ${d}`;
        case 'DiscardResources': return `discard ${d}`;
        case 'BuyResource': return ['buy', d.resource, d.side, d.fromStorage && 'storage'].filter(Boolean).join(' ');
        case 'Build': return `build ${d.name}`;
        case 'UsePowerPlant': return ['power', d.powerPlant, ...d.resourcesSpent].join(' ');
        case 'ChooseRegion': return `region ${d}`;
        case 'ChooseColor': return `color ${d}`;
        case 'Pass': return 'pass';
        default: return `${m.name} ${JSON.stringify(d)}`;
    }
}

class PowerGrid implements Game {
    G: GameState;
    clock = 1_700_000_000_000; // fake client clock: timers tick the same on replay
    // Simultaneous phases: every seat sees the others as they were when the phase began,
    // so the seat the harness asks last learns nothing from the earlier ones.
    snap?: { key: string; G: GameState };
    // Cities each seat was paid for in the last Bureaucracy. The engine zeroes its own count when a seat is paid,
    // so it is kept here, and shown only once the phase is over (the same rule as the snapshot).
    powered?: number[];
    paid: number[] = [];

    constructor(seed: string, players: number, opts: Record<string, unknown>) {
        this.G = setup(players, opts as any, seed);
        this.G.players.forEach((p, i) => (p.name = `P${i}`)); // log lines read "P2 bids $31", not "undefined bids"
        this.mark();
    }
    actors() {
        return ended(this.G) ? [] : [...this.G.currentPlayers];
    }
    view(seat: number) {
        return stripSecret(this.pub(), seat); // prompt() reads this.G through a field whitelist instead
    }
    legal(seat: number): Move[] {
        const avail: any = this.G.players[seat].availableMoves ?? {};
        // `data` must stay the availableMoves entry verbatim: the engine compares with isEqual.
        return Object.keys(avail).flatMap((name) => (avail[name] ?? []).map((data: unknown) => ({ name, data })));
    }
    check(seat: number, m: Move) {
        try {
            move(structuredClone(this.G), this.stamp(m, this.clock + 1000), seat); // move() mutates its input
            return null;
        } catch (e: any) {
            return String(e.message ?? e);
        }
    }
    apply(seat: number, m: Move) {
        const p = this.G.players[seat];
        if (this.G.phase === 'Bureaucracy' && (m as any).name === 'Pass') this.paid[seat] = Math.min(p.citiesPowered, p.cities.length);
        this.G = move(this.G, this.stamp(m, (this.clock += 1000)), seat);
        if (this.G.phase !== 'Bureaucracy' && this.paid.length) {
            this.powered = this.G.players.map((_, i) => this.paid[i] ?? 0);
            this.paid = [];
        }
        this.mark();
    }
    done() {
        return ended(this.G);
    }
    ranks() {
        const r: number[] = [];
        playersSortedByScore(this.G).forEach((p, i) => (r[p.id] = i));
        return r;
    }
    scores() {
        return this.G.players.map((p) => ({ powered: p.citiesPowered, money: p.money, cities: p.cities.length }));
    }
    bot(level: string, seat: number, targets: number[] = []): Move {
        return chooseMove(this.G, seat, level as Level, targets);
    }
    hash() {
        const c = JSON.parse(JSON.stringify(this.G));
        delete c.pendingMessages;
        return createHash('sha256').update(JSON.stringify(c)).digest('hex').slice(0, 16);
    }
    parse(seat: number, text: string): Move | string {
        const legal = this.legal(seat);
        const want = fold(String(text));
        const texts = legal.map((m) => fold(moveText(m)));
        let i = texts.indexOf(want);
        if (i < 0) {
            // "power 10" for "power 10 coal coal" when the plant has only one way to run.
            const pre = texts.flatMap((t, j) => (t.startsWith(want + ' ') ? [j] : []));
            if (pre.length === 1) i = pre[0];
            else if (pre.length > 1) return `ambiguous, say which: ${pre.map((j) => moveText(legal[j])).join(' | ')}`;
        }
        return i < 0 ? 'not in LEGAL MOVES' : legal[i];
    }

    prompt(seat: number) {
        const G: any = this.G;
        const n = G.players.length;
        const recharged = G.options.variant === 'recharged';
        const regions = new Map<string, string[]>();
        for (const c of G.map.cities) regions.set(c.region, [...(regions.get(c.region) ?? []), c.name]);
        const rules = [
            RULES.replace('{N}', String(n))
                .replace('{LIMIT}', String(n > 2 ? 3 : 4))
                .replace('{END}', String(G.citiesToEndGame))
                .replace('{STEP2}', String(G.citiesToStep2))
                .replace('{PAY}', G.paymentTable.map((x: number, i: number) => `${i}:$${x}`).join(' ')),
            recharged
                ? 'VARIANT recharged: each Auction phase starts with a discount on the lowest plant in the current market. The first player to open an auction on that plant opens at $1 instead of its number (the bidding then goes on as usual), and that uses the discount up. It also ends when a plant with a lower number is drawn (the drawn plant is discarded). If the Auction phase ends with the discount unused, that lowest plant is removed from the game. The state says whether the discount is still there.'
                : 'VARIANT original: when a whole Auction phase passes with nobody buying a plant, the lowest plant in the market is removed and replaced.',
            recharged && G.map.name === 'USA' ? 'USA recharged: when the coal market is empty you may still buy coal from the supply at $8.' : '',
            recharged && G.map.name === 'Germany' ? 'Germany recharged: once plant #39 has been put up for auction, uranium is never refilled again.' : '',
            `MAP ${G.map.name}. Only these ${G.map.cities.length} cities are in play:`,
            ...[...regions].map(([r, cs]) => `  ${r}: ${cs.join(', ')}`),
            `Connections (cost): ${G.map.connections.map((c: any) => `${c.nodes[0]}-${c.nodes[1]} ${c.cost}`).join(', ')}`,
        ]
            .filter(Boolean)
            .join('\n');

        const P = this.pub();
        const me = G.players[seat];
        const pl = (p: any) => {
            const live = p.id === seat ? me : p;
            const fuel = FUELS.filter((r) => live[`${r}Left`] > 0).map((r) => `${r} ${live[`${r}Left`]}`);
            const money = p.id === seat ? `$${me.money}` : `~$${publicMoney(P, P.players[seat], p)}`;
            return (
                `${p.name}${p.id === seat ? ' (you)' : ''}: ${money}, ${live.cities.length} cities [${live.cities.map((c: any) => c.name).join(', ')}]` +
                `\n    plants: ${live.powerPlants.map(plant).join(', ') || 'none'}; fuel held: ${fuel.join(', ') || 'none'}` +
                (this.powered ? `; powered last round: ${this.powered[p.id]}` : '')
            );
        };
        const noUranium = recharged && G.map.name === 'Germany' && G.card39Bought; // the engine's own test for the phase-out
        const resupply = String(G.resourceResupply[G.step - 1]).replace(/[[\]\s]/g, '').split(',').map((x, i) => (FUELS[i] === 'uranium' && noUranium ? 0 : x));
        // Everything since this seat's last move (at least 15 lines, at most 40). Engine events count:
        // who won an auction and for how much, plants drawn or removed, step changes, the refill.
        const mine = P.log.findLastIndex((l: any) => l.type === 'move' && l.player === seat);
        const events = P.log.slice(Math.max(0, Math.min(mine, P.log.length - 15))).slice(-40).map((l: any) => l.simple ?? l.event);
        const lines = [
            `ROUND ${G.round}, STEP ${G.step}, PHASE ${G.phase}. You are P${seat}.`,
            `Turn order: ${G.playerOrder.map((i: number) => `P${i}`).join(' > ')}. Step 2 at ${G.citiesToStep2} cities; game ends at ${G.citiesToEndGame}.`,
            '',
            'PLAYERS (others\' money is estimated from public income and spending):',
            ...P.players.map(pl),
            '',
            `PLANT MARKET current: ${G.actualMarket.map(plant).join(', ')}`,
            `PLANT MARKET future: ${G.futureMarket.map(plant).join(', ') || 'none'}`,
            `Plants left in the deck: ${G.cardsLeft ?? '?'}`,
        ];
        if (G.phase === 'Auction') {
            const done = G.players.filter((p: any) => p.skipAuction).map((p: any) => p.name);
            lines.push(`Already bought (or passed) this round: ${done.join(', ') || 'nobody'}`);
            if (recharged)
                lines.push(
                    G.plantDiscountActive && G.actualMarket[0]
                        ? `Discount: still there. Whoever first opens #${G.actualMarket[0].number} opens it at $1; if nobody does this phase, #${G.actualMarket[0].number} is removed.`
                        : 'Discount: gone for this round.',
                );
            if (G.chosenPowerPlant) {
                const lead = G.currentBid ? G.players.find((p: any) => p.bid === G.currentBid) : undefined;
                const out = G.players.filter((p: any) => p.passed && !p.skipAuction).map((p: any) => p.name);
                lines.push(
                    `AUCTION for ${plant(G.chosenPowerPlant)}, opened by P${G.auctioningPlayer}; ` +
                        (G.currentBid ? `high bid $${G.currentBid} by ${lead?.name ?? '?'}` : `no bid yet, minimum $${G.minimunBid}`) +
                        (out.length ? `; out of this auction: ${out.join(', ')}` : ''),
                );
            }
        }
        lines.push(
            '',
            `RESOURCE MARKET (cubes left, cheapest first): ${FUELS.map((r) => `${r} ${runs(cubes(G, r))}`).join('; ')}`,
            `Refill each Bureaucracy in step ${G.step}: ${FUELS.map((r, i) => `${r} ${resupply[i]}`).join(', ')}` +
                `; never more than the supply holds, now ${FUELS.map((r) => `${r} ${G[`${r}Supply`]}`).join(', ')} (burned fuel goes back to it)`,
            '',
            'RECENT EVENTS:',
            ...events.map((e: string) => `  ${e}`),
            '',
            'LEGAL MOVES:',
            ...this.legalText(seat),
        );
        return { rules, state: lines.join('\n') };
    }

    private legalText(seat: number) {
        const G: any = this.G;
        const me = G.players[seat];
        const legal: any[] = this.legal(seat);
        const by = (name: string) => legal.filter((m) => m.name === name);
        const out: string[] = [];
        const bids = by('Bid').map((m) => m.data as number);
        if (bids.length) out.push(`  bid <amount>, any whole number from ${Math.min(...bids)} to ${Math.max(...bids)}`);
        const builds = by('Build').sort((a, b) => a.data.price - b.data.price);
        if (builds.length)
            out.push(`  build <city>, total cost right now (changes after each build): ${builds.map((m) => `${m.data.name} $${m.data.price}`).join(', ')}`);
        for (const m of by('BuyResource')) {
            const r = m.data.resource;
            const next = m.data.fromStorage || G[`${r}Market`] === 0 ? 8 : cubes(G, r)[0];
            out.push(`  ${moveText(m)}   (one cube, $${next}; you hold ${me[`${r}Left`]})`);
        }
        for (const m of by('UsePowerPlant')) out.push(`  ${moveText(m)}   (powers ${m.data.citiesPowered})`);
        // Alone in the auction (everyone else has bought or passed), choosing a plant buys it at once.
        const alone = G.players.filter((p: any) => !p.skipAuction && !p.isDropped).length === 1;
        for (const m of legal.filter((m) => !['Bid', 'Build', 'BuyResource', 'UsePowerPlant'].includes(m.name))) {
            const pp = m.name === 'ChoosePowerPlant' ? G.actualMarket.find((p: any) => p.number === m.data) : undefined;
            const min = pp && minimumPlantBid(G, pp);
            out.push(`  ${moveText(m)}${pp ? `   (${plant(pp)}; ${alone ? `you buy it at once for $${min}` : `you must then bid at least $${min}`})` : ''}`);
        }
        return out;
    }
    // Public state for this seat to read: a frozen copy while several seats act at once.
    private pub(): GameState {
        return this.snap?.key === this.key() ? this.snap.G : this.G;
    }
    private key() {
        return `${this.G.round}/${this.G.phase}`;
    }
    // Kept until the phase ends, even after the actors thin out to one (the last to finish must not see the rest).
    private mark() {
        const k = this.key();
        if (this.snap?.key !== k) this.snap = this.G.currentPlayers.length > 1 ? { key: k, G: structuredClone(this.G) } : undefined;
    }
    private stamp(m: Move, time: number) {
        return { ...(m as object), time } as any;
    }
}

const RULES = `You are playing the board game Power Grid with {N} players (seats P0, P1, ...).

GOAL. The game ends at the end of the Building phase in which any player owns {END} or more cities. No Bureaucracy follows and no income is paid: each player is scored at once on the most cities their plants can power with the fuel they hold (no more than the cities they own). The most powered cities wins. Ties: most money, then most cities. Money is otherwise only a means.

A ROUND has 5 phases:
1. Player order: most cities first, ties to the higher-numbered biggest plant. Being ahead means you bid first but buy and build last.
2. Auction. Players open in player order. If you have not bought a plant this round you may open an auction on any plant in the CURRENT market, or pass (not allowed in round 1), which means no plant for you this round. To open, play "choose N"; you must then make the first bid yourself, at least the plant number, and cannot pass on your own opening. If everyone else has already bought or passed, "choose N" buys the plant at once for the minimum. The others raise or pass in seat order (P0, P1, ... and round again), not player order; passing takes you out of that auction. The winner pays and is done for the round; a losing opener may open again. You may own at most {LIMIT} plants; buying one more makes you discard one.
3. Buy resources, in reverse player order. Cubes are bought one at a time at the cheapest price left, so each cube may cost more than the last. A plant stores twice its fuel cost (coal/oil hybrids take either).
4. Build, in reverse player order. A city costs the cheapest connection path from your network plus the slot price ($10 first, $15 second, $20 third). In step 1 a city holds one player, step 2 two, step 3 three. The build prices shown already include both.
5. Bureaucracy, everyone at once. Run any of your plants by spending their fuel. Income depends on the cities you power (no more than you own): {PAY}. Then the resource market refills and the plant market changes.

STEPS. Step 2 starts at the end of the Building phase in which someone reaches {STEP2} cities; the lowest plant in the market is then removed. Step 3 starts when the Step 3 card comes up: from then on the market has 6 plants and all of them can be bought.
PLANTS are written "#N fuel cost->cities": "#25 coal 2->5" burns 2 coal to power 5 cities. eco and fusion plants need no fuel.
The state you are shown is exact; trust it over this summary where they differ.

REPLY with one JSON object and nothing else:
{"moves": ["<move>", ...], "notes": "<text>"}
- moves: one or more moves, each written exactly as in LEGAL MOVES. A list is played in order while it stays your turn, e.g. ["buy coal", "buy coal", "pass"], ["build Essen", "build Duisburg", "pass"] or ["power 10", "power 26", "pass"]. If a later move turns illegal the rest is dropped and you are asked again. In an auction give a single bid or pass; the one exception is your own opening, e.g. ["choose 13", "bid 13"].
- notes: up to 500 characters for yourself. You see them next turn; you remember nothing else between turns.`;

export const powergrid: GameDef = {
    name: 'powergrid',
    levels: ['easy', 'normal', 'hard', 'expert', 'shaoyu', 'hunt'], // hunt (组队): shaoyu seats playing as one team against every other seat
    // Same rotation as 电力工厂/server/src/tournament.ts, so calibration numbers compare with docs/ai-levels.md.
    opts: (g) => ({ map: ['Germany', 'USA'][g % 2], variant: ['recharged', 'original'][Math.floor(g / 2) % 2] }),
    create: (seed, players, opts) => new PowerGrid(seed, players, opts),
    versions: () => ({ dianli: git(ROOT, 'server/src', 'server/patches', 'server/package-lock.json') + unpatched() }),
};
