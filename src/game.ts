// The one interface the harness knows. Each game ships an adapter (src/games/*).
// Moves are plain JSON so they can be logged and replayed.
// Game-core protocol (DESIGN.md 3.1): setup = GameDef.create, result = done() + ranks() + scores();
// actors/view/legal/apply as named. check, bot and hash are benchmark-only extras.
import { execSync } from 'node:child_process';

export type Move = unknown;

export interface Game {
    actors(): number[]; // seats that may move now (more than one in simultaneous phases)
    view(seat: number): unknown; // only what this seat may see
    legal(seat: number): Move[];
    check(seat: number, move: Move): string | null; // null = legal, else the engine's reason
    apply(seat: number, move: Move): void;
    done(): boolean;
    ranks(): number[]; // ranks[seat] = 0 for first place
    scores(): unknown; // game-specific final numbers for the log
    bot(level: string, seat: number, targets?: number[]): Move; // targets: the seats a team level plays against
    hash(): string; // full-state hash, for replay checks
    // LLM-facing extras. rules: same text all game (cacheable). state: what this seat sees now, ending with its legal moves.
    prompt(seat: number): { rules: string; state: string };
    parse(seat: number, text: string): Move | string; // the legal move this text names, or why it names none
    // Decision-model seats: one entry per legal(seat) move. text is what parse() takes; info is what the move gives ('' if nothing to add).
    options?(seat: number): { text: string; info: string }[];
}

export interface GameDef {
    name: string;
    levels: string[]; // weakest first
    opts(g: number): Record<string, unknown>; // options for game g of a series
    create(seed: string, players: number, opts: Record<string, unknown>): Game;
    versions(): Record<string, string>; // engine commits to record in every run
}

// 1st = 1, last = 0, linear in between. Seats that share a place share the mean of the places they cover
// (two seats tied for 1st get 2.5/3 each in a 4-player game, not 1 each).
export const rankScore = (ranks: number[], seat: number) => {
    const tied = ranks.filter((r) => r === ranks[seat]).length;
    return (ranks.length - 1 - ranks[seat] - (tied - 1) / 2) / (ranks.length - 1);
};

// mulberry32 with a string seed: tiny seeded PRNG so random choices replay.
export function rng(seed: string) {
    let a = [...seed].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 2654435761) >>> 0, 1779033703);
    return () => {
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// Uniform over move names, then over that name's arguments (uniform over all moves is almost always a bid).
export function randomMove(legal: Move[], r: () => number): Move {
    const byName = new Map<string, Move[]>();
    for (const m of legal) {
        const k = String((m as any)?.name ?? '');
        byName.set(k, [...(byName.get(k) ?? []), m]);
    }
    const groups = [...byName.values()];
    const g = groups[Math.floor(r() * groups.length)];
    return g[Math.floor(r() * g.length)];
}

// The last commit that touched these paths of a repo, plus +dirty when they differ from it. Recorded in every run.
// Limited to the paths the games run on: other work in the same repo (app, art, notes) does not change the stamp.
export const git = (dir: string, ...paths: string[]) => {
    try {
        const sh = (cmd: string) => execSync(`${cmd} -- ${paths.join(' ')}`, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
        return (sh('git log -1 --format=%h') || 'unknown') + (sh('git status --porcelain') ? '+dirty' : '');
    } catch {
        return 'unknown';
    }
};
