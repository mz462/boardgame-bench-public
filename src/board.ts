// The leaderboard: one static page made from the run files.
//   npm run board        writes docs/leaderboard.html
// One row is one series: a file-name prefix, a model, a table, a prompt version. So every row is one line of `npm run score -- <prefix>`.
// The series comes from the file name, not from the header seed: the files of `pilotv1` were renamed and still say `pilot-N` inside.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { type G, load, table } from './elo';
import { rankScore } from './game';
import { interval, signFlip } from './score';

type Def = { id: string; name: string; series: string[]; anchors: string[]; prompt: (g: G) => string };
const DEFS: Def[] = [
    // The bench stamp came in with prompt version 2 of Power Grid (commit c5b1dc5): a file without it was played on version 1.
    { id: 'powergrid', name: 'Power Grid', series: ['pilot', 'pilotv1', 'gate', 'duel', 'five'], anchors: ['hard'], prompt: (g) => (g.versions.bench ? 'v2' : 'v1') },
    // A decision model picks from the listed moves with no notes, and in the mayor phase only from sampled assignments: its own block.
    { id: 'puertorico', name: 'Puerto Rico', series: ['pilot', 'gate'], anchors: ['master', 'hard', 'normal'], prompt: (g) => (g.seats.some((s) => s.startsWith('llm:gdecide/')) ? 'decision model (picks from options, writes no text)' : '') },
];
const ELO = ['elo', 'pilot', 'gate']; // never pilotv1 (the same model twice) or duel (its own series)

type Row = {
    series: string; model: string; others: string[]; prompt: string;
    scores: number[]; seed: Map<string, number>; wins: number; open: number;
    decisions: number; rejected: number; fallback: number; ms: number; input: number; cached: number; output: number;
    versions: Set<string>;
};
type Pair = { a: string; b: string; d: number[] };

const isLlm = (s: string) => s.startsWith('llm:');
const short = (s: string) => s.replace(/^llm:/, '').replace(/^[^/]+\//, '');
const channel = (model: string) => model.split('/')[0];
const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const tok = (x: number) => (x >= 1e6 ? `${(x / 1e6).toFixed(1)}M` : `${Math.round(x / 1e3)}k`);
const signed = (x: number) => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(3)}`;

// Two series on the seeds they share: per-seed score differences and the paired test.
export function paired(a: Map<string, number>, b: Map<string, number>) {
    const d = [...a].filter(([s]) => b.has(s)).map(([s, x]) => x - b.get(s)!);
    return { d, p: signFlip(d) };
}

export function collect(def: Def) {
    const rows = new Map<string, Row>();
    const pairs = new Map<string, Pair>();
    let seats = 0, newest = '';
    for (const g of load(def.series.map((s) => `${def.id}-${s}-`), true)) {
        const series = g.file.split('-')[1];
        g.seats.forEach((a, i) => {
            if (!isLlm(a)) return;
            const others = g.seats.filter((_, j) => j !== i).sort();
            const key = [series, a, others, def.prompt(g)].join('|');
            const r = rows.get(key) ?? { series, model: a.slice(4), others, prompt: def.prompt(g), scores: [], seed: new Map(), wins: 0, open: 0, decisions: 0, rejected: 0, fallback: 0, ms: 0, input: 0, cached: 0, output: 0, versions: new Set() };
            rows.set(key, r);
            for (const [k, v] of Object.entries(g.versions)) r.versions.add(`${k === 'bench' ? 'harness' : 'engine'} ${v.replace('+dirty', '*')}`);
            if (!g.done) return void r.open++;
            seats++;
            if (g.at > newest) newest = g.at;
            const sc = rankScore(g.ranks, i), st = g.stats[i];
            r.scores.push(sc);
            r.seed.set(g.seed, sc);
            if (g.ranks[i] === 0) r.wins++;
            r.decisions += st.decisions, r.rejected += st.rejected, r.fallback += st.fallback, r.ms += st.ms;
            r.input += st.promptTokens, r.cached += st.cachedTokens, r.output += st.outputTokens;
            g.seats.forEach((b, j) => {
                if (!isLlm(b) || a >= b) return; // each pair once, never a model against itself
                const k = [series, a, b].join('|');
                const p = pairs.get(k) ?? { a: a.slice(4), b: b.slice(4), d: [] };
                p.d.push(sc - rankScore(g.ranks, j));
                pairs.set(k, p);
            });
        });
    }
    return { rows: [...rows.values()].sort((x, y) => mean(y.scores) - mean(x.scores)), pairs: [...pairs.values()], seats, newest };
}

const section = (def: Def, r: Row) =>
    r.others.some(isLlm) ? 'same' : r.others.length === 3 && new Set(r.others).size === 1 && def.anchors.includes(r.others[0]) ? 'main' : 'other';
const opponents = (r: Row) =>
    (new Set(r.others).size === 1 ? `${r.others.length} ${r.others[0]}` : r.others.map(short).join(', ')) + (r.others.length === 3 ? '' : ` (${r.others.length + 1}-player table)`);

let shown = 0; // finished model seats put on the page: must equal the seats read
function tr(r: Row, extra: string) {
    const n = r.scores.length;
    if (!n) return `<tr><td class="m">${esc(short(r.model))}<small>${channel(r.model)}</small></td><td colspan="10" class="dim">none of ${r.open} games finished</td></tr>`;
    shown += n;
    const m = mean(r.scores), [lo, hi] = interval(r.scores);
    return `<tr>
<td class="m">${esc(short(r.model))}<small>${channel(r.model)}</small></td>
<td class="n b">${m.toFixed(3)}</td>
<td><div class="bar" title="rank score ${m.toFixed(3)}, 90% interval ${lo.toFixed(2)} to ${hi.toFixed(2)}"><i class="mid"></i><i class="band" style="left:${(lo * 100).toFixed(1)}%;width:${((hi - lo) * 100).toFixed(1)}%"></i><i class="dot" style="left:${(m * 100).toFixed(1)}%"></i></div><small>${lo.toFixed(2)} – ${hi.toFixed(2)}</small></td>
<td class="n">${r.wins} / ${n}${r.open ? `<small class="warn">${r.open} more unfinished</small>` : ''}</td>
<td>${extra}</td>
<td class="n">${r.rejected} / ${r.decisions}</td>
<td class="n">${r.fallback}</td>
<td class="n">${(r.ms / n / 60000).toFixed(0)}</td>
<td class="n">${tok(r.input / n)}<small>cached ${r.input ? Math.round((100 * r.cached) / r.input) : 0}%</small></td>
<td class="n">${tok(r.output / n)}</td>
<td class="v">${esc(r.series)}${['engine', 'harness'].map((k) => [k, [...r.versions].filter((v) => v.startsWith(k)).map((v) => v.slice(k.length + 1))] as const).filter(([, v]) => v.length).map(([k, v]) => `<br>${k} ${esc(v.join(' '))}`).join('')}</td>
</tr>`;
}
const tableOf = (rows: string[], extra: string) => `<div class="scroll"><table class="rows">
<colgroup>${[208, 62, 172, 104, 196, 96, 46, 68, 78, 68, 150].map((w) => `<col style="width:${w}px">`).join('')}</colgroup>
<thead><tr><th>Model</th><th>Rank score</th><th>90% interval</th><th>Wins / games</th><th>${extra}</th><th>Rejected / decisions</th><th>Fallbacks</th><th>Min / game</th><th>Input / game</th><th>Output / game</th><th>Series and versions</th></tr></thead>
<tbody>${rows.join('\n')}</tbody></table></div>`;

function gameHtml(def: Def) {
    const { rows, pairs, seats, newest } = collect(def);
    const out: string[] = [`<h2>${def.name}</h2>`];
    const before = shown;
    for (const anchor of def.anchors) {
        const at = rows.filter((r) => section(def, r) === 'main' && r.others[0] === anchor);
        const prompts = [...new Set(at.map((r) => r.prompt))].sort().reverse(); // the newest prompt version first
        for (const p of prompts) {
            const block = at.filter((r) => r.prompt === p);
            out.push(`<h3>vs 3 ${anchor}${p ? ` · prompt ${p}` : ''}</h3>`);
            out.push(tableOf(block.map((r, i) => {
                // The nearest row above that played at least half of this row's seeds.
                const up = block.slice(0, i).reverse().find((u) => paired(u.seed, r.seed).d.length * 2 >= r.scores.length && r.scores.length > 1);
                if (!up) return tr(r, '<span class="dim">—</span>');
                const c = paired(up.seed, r.seed);
                return tr(r, `<span class="${c.p < 0.05 ? 'yes' : 'dim'}">${c.p >= 0.05 ? 'not separable from ' : mean(c.d) > 0 ? 'below ' : 'above '}${esc(short(up.model))}</span><small>p=${c.p.toFixed(3)}, ${c.d.length} shared seeds</small>`);
            }), 'vs the row above'));
        }
        // A model that played two prompt versions on the same seeds joins the two blocks.
        for (const a of at) for (const b of at) {
            if (a.model !== b.model || a.prompt <= b.prompt) continue;
            const c = paired(a.seed, b.seed);
            if (c.d.length < 2) continue;
            out.push(`<p class="note">Scores under the two prompt versions are not directly comparable. ${esc(short(a.model))} links them: it played the same ${c.d.length} seeds on both, ${a.prompt} minus ${b.prompt} averages ${signed(mean(c.d))}, p=${c.p.toFixed(3)}; ${c.p < 0.05 ? 'the versions differ' : 'no measurable effect of the prompt change'}.</p>`);
        }
    }
    const same = rows.filter((r) => section(def, r) === 'same');
    if (same.length) {
        out.push('<h3>Head-to-head at one table</h3>', tableOf(same.map((r) => tr(r, esc(opponents(r)))), 'Table'));
        for (const p of pairs) {
            const flip = mean(p.d) < 0, d = p.d.map((x) => (flip ? -x : x));
            out.push(`<p class="note">${esc(short(flip ? p.b : p.a))} vs ${esc(short(flip ? p.a : p.b))}: over ${d.length} games it placed higher in ${d.filter((x) => x > 0).length}, level in ${d.filter((x) => x === 0).length}, lower in ${d.filter((x) => x < 0).length}; mean score difference ${signed(mean(d))}, p=${signFlip(d).toFixed(3)}${signFlip(d) < 0.05 ? '' : ', not enough to separate them'}.</p>`);
        }
    }
    const other = rows.filter((r) => section(def, r) === 'other');
    if (other.length) out.push('<h3>Other tables</h3>', tableOf(other.map((r) => tr(r, esc(opponents(r)))), 'Opponents'));
    assert.equal(shown - before, seats, `${def.id}: a finished model seat is missing from the page or is on it twice`);

    const elo = table(load(ELO.map((s) => `${def.id}-${s}-`)));
    out.push(`<h3>Elo (secondary)</h3><div class="scroll"><table class="elo"><thead><tr><th>Player</th><th>Elo</th><th>90% interval</th><th>Games</th></tr></thead><tbody>${elo
        .map((e) => `<tr${isLlm(e.name) ? '' : ' class="bot"'}><td class="m">${esc(short(e.name))}<small>${isLlm(e.name) ? channel(e.name.slice(4)) : 'bot'}</small></td><td class="n b">${e.elo.toFixed(0)}</td><td class="n">${e.lo.toFixed(0)} – ${e.hi.toFixed(0)}</td><td class="n">${e.games}</td></tr>`)
        .join('')}</tbody></table></div>`);
    return { html: out.join('\n'), seats, newest };
}

const CSS = `
:root{color-scheme:light dark;--bg:#fcfcfb;--ink:#0b0b0b;--ink2:#52514e;--line:#e4e3de;--soft:#f1f0ec;--blue:#2a78d6;--band:#2a78d638;--warn:#a85a00}
@media (prefers-color-scheme:dark){:root{--bg:#1a1a19;--ink:#f0efec;--ink2:#c3c2b7;--line:#3a3a37;--soft:#262624;--blue:#3987e5;--band:#3987e54d;--warn:#e0a04a}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Helvetica Neue",sans-serif}
main{max-width:1280px;margin:0 auto;padding:32px 16px 64px}
h1{font-size:26px;margin:0 0 4px}
h2{font-size:21px;margin:44px 0 0;padding-top:20px;border-top:1px solid var(--line)}
h3{font-size:15px;margin:26px 0 8px}
p,li{color:var(--ink2);max-width:70ch}
.lead{margin:0 0 16px}
ol{padding-left:22px}
.note{font-size:13.5px;margin:8px 0 0}
.scroll{overflow-x:auto}
table{border-collapse:collapse;width:100%;font-size:13.5px;font-variant-numeric:tabular-nums}
th{text-align:left;font-weight:500;color:var(--ink2);font-size:12px;white-space:nowrap;padding:6px 10px;border-bottom:1px solid var(--line)}
td{padding:8px 10px;border-bottom:1px solid var(--line);vertical-align:top;white-space:nowrap}
td small{display:block;color:var(--ink2);font-size:11.5px;line-height:1.4}
.m{font-weight:600}.m small{font-weight:400}
.b{font-weight:600}
.v{font:11.5px/1.5 ui-monospace,Menlo,monospace;color:var(--ink2);white-space:normal}
.dim{color:var(--ink2)}
.yes{font-weight:600}
td small.warn{color:var(--warn)}
.bar{position:relative;width:150px;height:14px;margin:3px 0 2px;background:var(--soft);border-radius:3px}
.bar i{position:absolute;top:0;bottom:0}
.mid{left:50%;width:1px;background:var(--ink2);opacity:.45}
.band{background:var(--band);border-radius:3px}
.dot{width:8px;height:8px;top:3px!important;bottom:auto!important;margin-left:-4px;border-radius:50%;background:var(--blue);box-shadow:0 0 0 2px var(--bg)}
.rows{table-layout:fixed;min-width:1248px}
.rows td:first-child,.rows td:nth-child(5){white-space:normal}
.elo{width:auto;min-width:420px}
.bot td{color:var(--ink2)}.bot .m{font-weight:400}
`;

if (require.main === module) {
    const parts = DEFS.map(gameHtml);
    const date = parts.map((p) => p.newest).sort().at(-1)!.slice(0, 10);
    const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>BoardGame-Bench leaderboard</title><style>${CSS}</style></head><body><main>
<h1>BoardGame-Bench leaderboard</h1>
<p class="lead">One model plays whole games at a table with bots of a fixed level. Data to ${date}; models finished ${parts.reduce((s, p) => s + p.seats, 0)} games in total (a head-to-head game counts once for each of its two models).</p>
<ol>
<li>Rank score: 1 for first place, 0 for last, evenly spaced between; tied places are shared. 0.5 means as strong as the bots at the table; the vertical line on each bar is 0.5.</li>
<li>90% interval: the dot is the mean and the band is the interval. A series is usually only 10 games, so intervals are wide.</li>
<li>"vs the row above": a paired test against the nearest row above that played the same seeds. It says "below" or "above" only when p is under 0.05; otherwise the two rows cannot be separated.</li>
<li>Compare only within one table. Tables with different opponents or prompt versions are not directly comparable.</li>
</ol>
${parts.map((p) => p.html).join('\n')}
<h2>Notes</h2>
<ol>
<li>Channel: the small text under a model name is the channel it was called through. These channels are not the vendors' plain APIs and may add their own system prompt, so across channels scores are only roughly comparable and token counts are not comparable.</li>
<li>Rejected / decisions: how often the model's reply was illegal or malformed, and how many decisions it made. After 3 illegal replies in a row a random legal move is played for it and counted as one fallback.</li>
<li>Min / game: the model's own thinking time, without the bots' time.</li>
<li>hunt is a level where the bots team up against the model instead of playing for their own place. Games against hunt are listed only under "Other tables" and are not in the Elo.</li>
<li>Elo: fitted from every game split into pairwise results, with normal fixed at 1500. It pools games against different opponents, and for Power Grid two prompt versions, so it is a secondary number.</li>
<li>Series and versions: the series name, then the engine and harness versions at the time. A * marks uncommitted changes in the repository at that time.</li>
</ol>
</main></body></html>
`;
    writeFileSync(`${__dirname}/../docs/leaderboard.html`, html);
    console.log(`docs/leaderboard.html: ${shown} model seats, data to ${date}`);
}
