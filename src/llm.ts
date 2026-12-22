// LLM seat: one stateless chat call per decision through an OpenAI-compatible gateway (LLM_BASE, LLM_KEY).
//   LLM_KEY=... npm run play -- powergrid llm:codex/gpt-6-luna,normal,normal,normal
// Each call sees the rules (system), its own notes from last call, the state and the legal moves.
// A reply may list several moves; they are played one per turn while the turns are consecutive.
// A bad reply is rejected with the reason, up to 2 retries; then a seeded random legal move counts as a fallback.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import type { Game, Move } from './game';
import { randomMove, rng } from './game';

const run = promisify(execFile);
const TRIES = 3;
const NOTES = 500;

export type Act = { move: Move; by?: 'llm' | 'queued' | 'auto' | 'fallback'; rejected?: number };
export type Stats = { decisions: number; calls: number; promptTokens: number; cachedTokens: number; outputTokens: number; rejected: number; fallback: number; ms: number };

class HttpError extends Error {
    constructor(readonly status: number, body: string) {
        super(`HTTP ${status}: ${body.slice(0, 300)}`);
    }
}

async function gateway(model: string, system: string, user: string) {
    const key = process.env.LLM_KEY;
    if (!key) throw new Error('LLM_KEY is not set');
    // Not fetch: it gives up after 300 s without headers (undici headersTimeout), whatever the signal says.
    const url = `${process.env.LLM_BASE}/v1/chat/completions`;
    const { status, body } = await new Promise<{ status: number; body: string }>((res, rej) => {
        const q = (url.startsWith('https:') ? httpsRequest : httpRequest)(
            url,
            { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, signal: AbortSignal.timeout(900_000) },
            (m) => {
                let s = '';
                m.setEncoding('utf8');
                m.on('data', (c) => (s += c));
                m.on('end', () => res({ status: m.statusCode ?? 0, body: s }));
                m.on('error', rej);
            },
        );
        q.on('error', rej);
        q.end(JSON.stringify({ model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }));
    });
    if (status < 200 || status >= 300) throw new HttpError(status, body);
    const j = JSON.parse(body);
    return { text: String(j.choices?.[0]?.message?.content ?? ''), usage: j.usage ?? {} };
}

// The local Antigravity CLI: one fresh print-mode conversation per call, run in an empty folder.
// It has no system role, so the rules go first to keep the prefix stable. Plan mode: the seat only needs to reply.
const AGY_DIR = mkdtempSync(`${tmpdir()}/agy-`);
async function agy(model: string, system: string, user: string) {
    const { stdout } = await run('agy', ['-p', `${system}\n\n${user}`, '--model', model, '--mode', 'plan', '--disable-slash-commands', '--output-format', 'json', '--print-timeout', '300s'], { cwd: AGY_DIR, maxBuffer: 1 << 24 });
    const j = JSON.parse(stdout);
    if (j.status !== 'SUCCESS') throw new Error(`agy: ${stdout.slice(0, 300)}`);
    const u = j.usage ?? {};
    return {
        text: String(j.response ?? ''),
        usage: {
            prompt_tokens: u.input_tokens,
            prompt_tokens_details: { cached_tokens: u.cache_read_tokens },
            completion_tokens: (u.output_tokens ?? 0) + (u.thinking_tokens ?? 0),
            completion_tokens_details: { reasoning_tokens: u.thinking_tokens },
            turns: j.num_turns,
        },
    };
}

async function chat(model: string, system: string, user: string) {
    for (let attempt = 0; ; attempt++) {
        const t = Date.now();
        try {
            const r = await (model.startsWith('agy/') ? agy(model.slice(4), system, user) : gateway(model, system, user));
            return { ...r, ms: Date.now() - t };
        } catch (e) {
            const permanent = e instanceof HttpError && e.status < 500 && e.status !== 429;
            if (permanent || attempt >= 4) throw e;
            await new Promise((res) => setTimeout(res, 2000 * 2 ** attempt));
        }
    }
}

// A decision model (Google's Decisions API): it writes nothing, it gives each option a probability in one pass.
//   GEMINI_API_KEY=... npm run play -- puertorico llm:gdecide/gemini-decision-2,master,master,master
// The input is the rules and the state; every legal move is one option. No notes, no planned moves, no retry on a bad reply.
// The pick comes back shaped as a chat reply, so parsing, logging, resuming and the counters are the code of every other seat.
const DECIDE = 'gdecide/';
const BLOCKED = ['safety', 'prohibited_content', 'blocklist', 'image_safety', 'content_blocked'];
async function decide(model: string, rules: string, state: string, options: { text: string; info: string }[]) {
    const key = process.env.GEMINI_API_KEY;
    if (!key) throw new Error('GEMINI_API_KEY is not set');
    // Options are the keys of a JSON map, at most 128 characters: a longer move (a mayor assignment) goes in as "move <n>" with its text as the description.
    // Two moves with the same key would silently become one.
    const keys = options.map((o, k) => (o.text.length <= 128 ? o.text : `move ${k + 1}`));
    const criteria = Object.fromEntries(options.map((o, k) => [keys[k], keys[k] === o.text ? o.info : o.text + (o.info ? ` (${o.info})` : '')]));
    if (Object.keys(criteria).length !== options.length) throw new Error(`two moves share a text: ${keys.join(' | ')}`);
    const body = JSON.stringify({
        model,
        input: `${rules}\n\n${state}`,
        questions: { move: { type: 'choice', instructions: 'You are the player the state calls "you". Which of these moves gives you the best chance to win this game?', criteria } },
    });
    for (let attempt = 0; ; attempt++) {
        const t = Date.now();
        try {
            const r = await fetch('https://generativelanguage.googleapis.com/v1beta/decisions', { method: 'POST', headers: { 'x-goog-api-key': key, 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(60_000) });
            const raw = await r.text();
            const j = JSON.parse(raw);
            // A blocked input is a 400 here. It counts as a rejected reply (then a random fallback), it does not end the game.
            if (r.status === 400 && BLOCKED.includes(j.error?.code)) return { text: `blocked: ${j.error.code}`, usage: {}, ms: Date.now() - t };
            if (!r.ok) throw new HttpError(r.status, raw);
            const a = j.answers.move;
            return {
                text: JSON.stringify({ moves: [options[keys.indexOf(a.choice)]?.text ?? a.choice], notes: '', probabilities: a.probabilities }),
                usage: { prompt_tokens: j.usage?.total_input_tokens, completion_tokens: 0 },
                ms: Date.now() - t,
            };
        } catch (e) {
            const status = e instanceof HttpError ? e.status : 0;
            if ((status && status < 500 && status !== 429) || attempt >= 9) throw e;
            await new Promise((res) => setTimeout(res, status === 429 ? 30_000 : 2000 * 2 ** Math.min(attempt, 4))); // 429: the per-minute token limit, wait it out
        }
    }
}

export function parseReply(text: string): { moves: string[]; notes: string } | string {
    // The first complete {...} wins: some models keep writing after it (a made-up next turn, more JSON).
    const s = text.indexOf('{');
    if (s < 0) return 'the reply had no JSON object';
    let e = -1;
    for (let i = s, depth = 0, str = false; i < text.length && e < 0; i++) {
        const c = text[i];
        if (str) {
            if (c === '\\') i++;
            else if (c === '"') str = false;
        } else if (c === '"') str = true;
        else if (c === '{') depth++;
        else if (c === '}' && --depth === 0) e = i;
    }
    if (e < 0) return 'the reply was not valid JSON';
    let o: any;
    try {
        o = JSON.parse(text.slice(s, e + 1));
    } catch {
        return 'the reply was not valid JSON';
    }
    const moves = typeof o.moves === 'string' ? [o.moves] : o.moves;
    if (!Array.isArray(moves) || !moves.length || moves.some((m: unknown) => typeof m !== 'string'))
        return '"moves" must be a non-empty list of strings';
    return { moves, notes: String(o.notes ?? '').slice(0, NOTES) };
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 12);

// What a seat had when its game stopped, rebuilt from the run file so far: its counters, the rules it has logged, its notes.
// The queue of planned moves is not rebuilt: the model is simply asked again.
export function restore(past: any[], seat: number) {
    const stats: Stats = { decisions: 0, calls: 0, promptTokens: 0, cachedTokens: 0, outputTokens: 0, rejected: 0, fallback: 0, ms: 0 };
    const seenRules = new Set<string>();
    let notes = '';
    let last: any;
    for (const l of past) {
        if (l.seat !== seat) continue;
        if (l.type === 'rules') seenRules.add(l.hash);
        if (l.type === 'llm') {
            last = l;
            stats.calls++;
            stats.promptTokens += l.usage.prompt_tokens ?? 0;
            stats.cachedTokens += l.usage.prompt_tokens_details?.cached_tokens ?? 0;
            stats.outputTokens += l.usage.completion_tokens ?? 0;
            stats.ms += l.ms;
        }
        if (l.type === 'move' && l.by && l.by !== 'auto') {
            stats.decisions++;
            stats.rejected += l.rejected ?? 0;
            if (l.by === 'fallback') stats.fallback++;
            const p = l.by === 'llm' && parseReply(last.reply);
            if (p && typeof p !== 'string') notes = p.notes;
        }
    }
    return { stats, seenRules, notes };
}

export function llmAgent(model: string, seed: string, log: (o: object) => void, past: any[] = [], seat = -1) {
    const { stats, seenRules, notes: kept } = restore(past, seat);
    let notes = kept;
    let queue: string[] = [];
    let lastI = -2;

    async function act(game: Game, seat: number, i: number): Promise<Act> {
        const legal = game.legal(seat);
        if (i !== lastI + 1) queue = []; // someone else moved: the plan was for a different position
        lastI = i;
        if (legal.length === 1) {
            queue = [];
            return { move: legal[0], by: 'auto' };
        }
        let feedback = '';
        let rejected = 0;
        if (queue.length) {
            const text = queue.shift()!;
            const m = game.parse(seat, text);
            if (typeof m !== 'string') {
                stats.decisions++;
                return { move: m, by: 'queued' };
            }
            queue = [];
            rejected++;
            feedback = `your planned move "${text}" is no longer legal (${m})`;
        }
        for (let attempt = 0; attempt < TRIES; attempt++) {
            let { rules, state } = game.prompt(seat);
            const dm = model.startsWith(DECIDE);
            if (dm) {
                if (!game.options) throw new Error('this game has no options() for a decision-model seat yet');
                rules = rules.split('\n\nREPLY with')[0]; // the reply format and the notes are for seats that write
                state = state.split('\n\nLEGAL MOVES')[0]; // the moves go in as the options
            }
            const h = sha(rules);
            if (!seenRules.has(h)) {
                seenRules.add(h);
                log({ type: 'rules', seat, hash: h, text: rules });
            }
            const user = dm
                ? state
                : `YOUR NOTES FROM LAST TURN: ${notes || '(none)'}\n\n${state}` +
                  (feedback ? `\n\nYOUR LAST REPLY WAS REJECTED: ${feedback}. Reply again.` : '');
            const res = dm ? await decide(model.slice(DECIDE.length), rules, user, game.options!(seat)) : await chat(model, rules, user);
            const u = res.usage;
            stats.calls++;
            stats.promptTokens += u.prompt_tokens ?? 0;
            stats.cachedTokens += u.prompt_tokens_details?.cached_tokens ?? 0;
            stats.outputTokens += u.completion_tokens ?? 0;
            stats.ms += res.ms;
            log({ type: 'llm', i, seat, model, attempt, rules: h, user, reply: res.text, usage: u, ms: res.ms });
            const p = parseReply(res.text);
            if (typeof p !== 'string') {
                const m = game.parse(seat, p.moves[0]);
                if (typeof m !== 'string') {
                    notes = p.notes; // only with an accepted move: a rejected reply must not replace the plan
                    queue = p.moves.slice(1);
                    stats.rejected += rejected;
                    stats.decisions++;
                    return { move: m, by: 'llm', rejected };
                }
                feedback = `"${p.moves[0]}" ${m}`;
            } else feedback = p;
            rejected++;
        }
        stats.rejected += rejected;
        stats.fallback++;
        stats.decisions++;
        return { move: randomMove(legal, rng(`${seed}/${i}`)), by: 'fallback', rejected }; // seeded per move, so a resumed game needs no generator state
    }
    return { name: `llm:${model}`, act, stats };
}
