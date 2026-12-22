// Puerto Rico adapter over ../porto-rico/engine-spike: the 2002 base game, no expansions.
// The bots read every player's shipping VP, so the LLM sees it too (revealVp). It can also be worked out from the public shipments.
import { createHash } from 'node:crypto';
import { apply, buildingCost, canonical, createGame, greedyMayor, isLegal, legalMoves, scorePlayer } from '../../../porto-rico/engine-spike/src/engine.js';
import { aiMove } from '../../../porto-rico/engine-spike/src/ai.js';
import { preview, view } from '../../../porto-rico/engine-spike/src/view.js';
import { BASE_BUILDING_IDS, BUILDINGS, GOODS, SETUP } from '../../../porto-rico/engine-spike/src/catalog.js';
import { BUILDING_EFFECT_EN, RULES_EN } from '../../../porto-rico/engine-spike/src/catalog.en.js';
import { randomMayor } from '../../../porto-rico/engine-spike/scripts/walker.mjs';
import { git } from '../game';
import type { Game, GameDef, Move } from '../game';

const ROOT = `${__dirname}/../../../porto-rico`;
const fold = (s: string) => s.toLowerCase().trim().replace(/\s+/g, ' ');
const countBy = (xs: string[]) => {
    const out: Record<string, number> = {};
    for (const x of xs) out[x] = (out[x] ?? 0) + 1;
    return out;
};
const pairs = (o: Record<string, number>) => Object.keys(o).filter((k) => o[k]).sort().map((k) => `${k}=${o[k]}`).join(' ') || 'none';

// FNV-1a: the engine takes a number, and `'pilot-3' >>> 0` would be 0 for every seed.
const seedNumber = (s: string) => [...s].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261);

const roleKey = (c: any) => (c.key === undefined ? c.id : `${c.id}-${c.key}`);
const colonists = (p: any) => p.island.reduce((s: number, t: any) => s + t.colonists, 0) + p.city.reduce((s: number, b: any) => s + b.colonists, 0) + p.windrose;

// Same-kind tiles are interchangeable, so an assignment is written as counts per kind.
function mayorText(p: any, m: any) {
    const island: Record<string, number> = {};
    m.island.forEach((n: number, i: number) => { if (n) island[p.island[i].kind] = (island[p.island[i].kind] ?? 0) + 1; });
    const city: Record<string, number> = {};
    m.city.forEach((n: number, i: number) => { if (n) city[p.city[i].id] = n; });
    return `mayor island ${pairs(island)} city ${pairs(city)}`;
}

// Text to assignment. Colonists not placed stay in San Juan, which the rules allow only when every circle is full.
function mayorMove(p: any, text: string): Move | string {
    const island = p.island.map(() => 0);
    const city = p.city.map(() => 0);
    const total = colonists(p);
    let section = '';
    let placed = 0;
    for (const tok of text.replace(/,/g, ' ').split(' ').slice(1)) {
        if (tok === 'island' || tok === 'city') { section = tok; continue; }
        if (tok === 'none' || !tok) continue;
        const [name, count = '1'] = tok.split('=');
        const n = Number(count);
        if (!Number.isInteger(n) || n < 0) return `bad count in "${tok}"`;
        if (section === 'island') {
            const free = p.island.flatMap((t: any, i: number) => (t.kind === name && !island[i] ? [i] : []));
            if (free.length < n) return `you have only ${free.length} free ${name} tiles`;
            free.slice(0, n).forEach((i: number) => { island[i] = 1; });
        } else if (section === 'city') {
            const i = p.city.findIndex((b: any) => b.id === name);
            if (i < 0) return `you do not own ${name}`;
            if (n > BUILDINGS[name].circles) return `${name} has only ${BUILDINGS[name].circles} circles`;
            city[i] = n;
        } else return 'write "island" or "city" before the names';
        placed += n;
    }
    if (placed > total) return `you placed ${placed} but have only ${total} colonists`;
    const empty = island.filter((n: number) => !n).length + p.city.reduce((s: number, b: any, i: number) => s + BUILDINGS[b.id].circles - city[i], 0);
    if (placed < total && empty) return `you placed ${placed} of ${total} colonists; the rest must fill empty circles before any may wait in San Juan`;
    return { type: 'mayor', island, city, windrose: total - placed };
}

export function moveText(state: any, m: any): string {
    const p = state.players[state.active];
    switch (m.type) {
        case 'role': return `role ${m.role}${m.privilege === false ? ' no extra colonist' : ''}`;
        case 'settler': return `${m.hacienda ? 'hacienda then ' : ''}settle ${m.pick ?? 'nothing'}${m.hospice === false ? ' without hospice colonist' : ''}`;
        case 'mayor': return mayorText(p, m);
        case 'builder': return `build ${m.building ?? 'nothing'}${m.university === false ? ' without university colonist' : ''}`;
        case 'bonus': return `bonus ${m.good ?? 'nothing'}`;
        case 'trader': return `sell ${m.good ?? 'nothing'}`;
        case 'captain': {
            if (m.skip) return 'skip';
            const where = m.via === 'wharf' ? `wharf ${m.good}` : `load ${m.good} ship ${m.ship}`;
            return `${where}${m.privilege === false ? ' without captain bonus' : ''}`;
        }
        case 'store': return `store single=${m.single ?? 'none'} warehouse=${[...m.kinds].sort().join(',') || 'none'}`;
        default: return JSON.stringify(m); // nothing in the base game reaches this
    }
}

// What a listed move gives, so a model does not lose moves to arithmetic.
function moveInfo(state: any, m: any): string {
    const seat = state.active;
    if (m.type === 'role') {
        const coins = state.roleCards.find((c: any) => roleKey(c) === m.role)?.coins ?? 0;
        return coins ? ` (+${coins} doubloons on the card)` : '';
    }
    if (m.type === 'builder' && m.building) return ` (cost ${buildingCost(state.players[seat], m.building, state.origin === seat)})`;
    if (m.type === 'trader' && m.good) return ` (+${preview(state, m).doubloons} doubloons)`;
    if (m.type === 'captain' && !m.skip) return ` (${m.count} barrels, +${preview(state, m).vp} VP)`;
    return '';
}

class PuertoRico implements Game {
    state: any;
    log: string[] = []; // moves so far, for the prompt only; not part of the hash

    constructor(seed: string, players: number, private opts: Record<string, unknown>) {
        this.state = createGame({ seed: seedNumber(seed), playerCount: players, expansions: opts.expansions });
    }

    actors() { return this.done() ? [] : [this.state.active]; }
    view(seat: number) { return view(this.state, seat, { revealVp: this.opts.revealVp }); }
    done() { return this.state.phase === 'done'; }
    scores() { return this.state.scores; }
    // Tied on points and on doubloons plus goods: a shared place, as the rules say.
    ranks() {
        const s = this.state.scores;
        return s.map((a: any) => s.filter((b: any) => b.total > a.total || (b.total === a.total && b.tiebreak > a.tiebreak)).length);
    }
    bot(level: string): Move { return aiMove(this.state, { level }); }
    hash() { return createHash('sha256').update(canonical(this.state)).digest('hex').slice(0, 16); }

    legal(seat: number): Move[] {
        if (seat !== this.state.active || this.done()) return [];
        if (this.state.phase !== 'mayor') return legalMoves(this.state);
        // ponytail: samples, not every assignment (there can be thousands). parse() takes any assignment; only `random` is limited to these.
        const s = this.state;
        const p = s.players[seat];
        const seen = new Map<string, Move>();
        for (let i = 0; i <= 32; i++) {
            const m = i ? randomMayor(s, { rng: (s.rng ^ Math.imul(i, 2654435761)) >>> 0 }) : greedyMayor(s);
            const text = mayorText(p, m);
            if (!seen.has(text)) seen.set(text, mayorMove(p, text));
        }
        return [...seen.values()];
    }

    check(seat: number, move: Move): string | null {
        if (seat !== this.state.active) return `not P${seat}'s turn`;
        return isLegal(this.state, move) ? null : 'not a legal move';
    }

    apply(seat: number, move: Move) {
        const s = this.state;
        this.log.push(`R${s.round} P${seat}: ${moveText(s, move)}`);
        apply(s, move);
    }

    parse(seat: number, text: string): Move | string {
        const want = fold(String(text)).replace(/\s*\(.*$/, ''); // a move may be copied with its "(cost 3)"
        if (this.state.phase === 'mayor' && want.startsWith('mayor')) {
            const m = mayorMove(this.state.players[seat], want);
            return typeof m === 'string' || isLegal(this.state, m) ? m : 'not a legal assignment';
        }
        const legal = this.legal(seat);
        const texts = legal.map((m) => fold(moveText(this.state, m)));
        const i = texts.indexOf(want);
        if (i >= 0) return legal[i];
        // "store single=corn" for "store single=corn warehouse=none", as in the Power Grid adapter.
        const pre = texts.flatMap((t, j) => (t.startsWith(want + ' ') ? [j] : []));
        if (pre.length > 1) return `ambiguous, say which: ${pre.map((j) => texts[j]).join(' | ')}`;
        return pre.length ? legal[pre[0]] : 'not in LEGAL MOVES';
    }

    options(seat: number) {
        return this.legal(seat).map((m) => ({ text: moveText(this.state, m), info: moveInfo(this.state, m).replace(/^ \(|\)$/g, '') }));
    }

    prompt(seat: number) {
        const s = this.state;
        const n = s.players.length;
        const me = s.players[seat];
        const player = (p: any, i: number) => {
            const kinds = countBy(p.island.map((t: any) => t.kind));
            const manned = countBy(p.island.filter((t: any) => t.colonists).map((t: any) => t.kind));
            const island = Object.keys(kinds).sort().map((k) => `${k} ${manned[k] ?? 0}/${kinds[k]}`).join(', ') || 'empty';
            const city = p.city.map((b: any) => `${b.id} ${b.colonists}/${BUILDINGS[b.id].circles}`).join(', ') || 'empty';
            const spaces = p.city.reduce((t: number, b: any) => t + BUILDINGS[b.id].size, 0);
            return `P${i}${i === seat ? ' (you)' : ''}: ${p.doubloons} doubloons, ${scorePlayer(p, i).total} VP so far (${p.shippingVp} from shipping), goods ${pairs(p.goods)}, San Juan ${p.windrose}
  island ${p.island.length}/12, manned/owned: ${island}
  city ${spaces}/12, colonists/circles: ${city}`;
        };
        const moves = this.legal(seat);
        const legal = s.phase === 'mayor'
            ? [
                  `You have ${colonists(me)} colonists. Write any assignment as: mayor island <tile>=<count> ... city <building>=<count> ...`,
                  `Colonists you do not place wait in San Juan, allowed only when every circle is full. One valid assignment: ${moveText(s, moves[0])}`,
              ]
            : moves.map((m) => moveText(s, m) + moveInfo(s, m));
        const sale = BASE_BUILDING_IDS.filter((id: string) => s.supplyBuildings[id] > 0)
            .map((id: string) => `${id} $${buildingCost(me, id, s.phase === 'builder' && s.origin === seat)} x${s.supplyBuildings[id]}`);
        const state = [
            `ROUND ${s.round}. Phase: ${s.phase}. You are P${seat}. Governor: P${s.governor}.${s.phase === 'role' ? '' : ` This role was picked by P${s.origin}.`}`,
            `ROLES: ${s.roleCards.map((c: any) => { const k = roleKey(c); return s.taken.includes(k) ? `${k} taken` : `${k} +${c.coins}`; }).join(' | ')}`,
            `PLAYERS:\n${s.players.map(player).join('\n')}`,
            `SUPPLY: VP chips ${s.vpSupply}, colonists ${s.colonistSupply} plus ${s.colonistShip} on the ship, quarries ${s.quarries}, goods ${pairs(s.goods)}`,
            `FACE-UP PLANTATIONS: ${s.faceUp.join(', ') || 'none'} (${s.deck.length} hidden in the deck)`,
            `CARGO SHIPS: ${s.ships.map((x: any, i: number) => `ship ${i} holds ${x.capacity}: ${x.count ? `${x.count} ${x.good}` : 'empty'}`).join(' | ')}`,
            `TRADING HOUSE ${s.tradingHouse.length}/4: ${s.tradingHouse.join(', ') || 'empty'}`,
            `BUILDINGS FOR SALE (your price now, copies left): ${sale.join(', ') || 'none'}`,
            `RECENT MOVES:\n${this.log.slice(-4 * n).join('\n') || 'none yet'}`,
            `LEGAL MOVES (${s.phase}):\n${legal.join('\n')}`,
        ].join('\n\n');
        return { rules: rulesText(n), state };
    }
}

const buildingLine = (id: string) => {
    const b = BUILDINGS[id];
    return `${id}: cost ${b.cost}, ${b.vp} VP, ${b.circles} circle${b.circles > 1 ? 's' : ''}, up to ${b.quarryMax} quarry discount, ${b.qty} copies${b.size > 1 ? ', takes 2 city spaces' : ''}. ${BUILDING_EFFECT_EN[id]}`;
};

function rulesText(n: number) {
    const c = SETUP[n];
    return `You are playing the board game Puerto Rico (base game) with ${n} players (seats P0, P1, ...). Turn order is clockwise: P0, P1, ...

GOAL. The most VP when the game ends.

SETUP FOR ${n} PLAYERS. ${c.doubloons} doubloons each, ${c.vp} VP chips, ${c.colonists} colonists, ${c.ship} on the colonist ship, cargo ships holding ${c.cargo.join('/')}, ${c.prospectors} prospector cards, ${n + 1} face-up plantations. Start tiles by seat from the governor: ${c.tiles.join(', ')}.

A ROUND.
${RULES_EN.round.map((x: string) => `- ${x}`).join('\n')}

ROLES.
${RULES_EN.roles.map((r: any) => `- ${r.id}: ${r.all} Picker's privilege: ${r.privilege}`).join('\n')}

DETAILS.
- Only manned things work: a plantation, quarry or building needs a colonist on it. Island and city have 12 spaces each.
- Production buildings are small-indigo, small-sugar, indigo, sugar, tobacco and coffee; "small" means the first two. All others are violet.
- Settler: after the phase the unpicked face-up plantations are discarded and new ones are turned up.
- Mayor: after the phase the colonist ship refills with one colonist per empty building circle across all players, at least ${n}.
- Builder: you may own one copy of each building. Each manned quarry takes 1 off the price, up to that building's quarry discount.
- Craftsman: production stops when the supply of that good runs out. Goods need a plantation and a building circle, one each per barrel; corn needs only the plantation.
- Trader: the house has 4 slots and empties at the end of the phase in which it fills.
- Captain: if you can load you must; you choose the kind and load as many as fit. A ship holds one kind and two ships cannot hold the same kind. Full ships empty when the phase ends. Each player keeps 1 barrel plus warehouse goods; the rest returns to the supply.

ENDING AND SCORE.
${RULES_EN.end.map((x: string) => `- ${x}`).join('\n')}
- VP still scored after the chips run out count. Ties on both points and doubloons plus goods share the place.

BUILDINGS.
${BASE_BUILDING_IDS.map(buildingLine).join('\n')}

The state you are shown is exact; trust it over this summary where they differ. The "VP so far" figures count all manned bonuses as they stand now.

REPLY with one JSON object and nothing else:
{"moves": ["<move>", ...], "notes": "<text>"}
- moves: one or more moves, each written exactly as in LEGAL MOVES, without the part in brackets. A list is played in order while it stays your turn, e.g. ["role settler", "settle quarry"]. If a later move turns illegal the rest is dropped and you are asked again.
- notes: up to 500 characters for yourself. You see them next turn; you remember nothing else between turns.`;
}

export const puertorico: GameDef = {
    name: 'puertorico',
    levels: ['normal', 'hard', 'master'],
    opts: () => ({ expansions: [], revealVp: true }),
    create: (seed, players, opts) => new PuertoRico(seed, players, opts),
    versions: () => ({ porto: git(ROOT, 'engine-spike/src', 'engine-spike/scripts/walker.mjs') }),
};
