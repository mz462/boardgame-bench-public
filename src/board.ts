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
    { id: 'powergrid', name: '电力公司', series: ['pilot', 'pilotv1', 'gate', 'duel', 'five'], anchors: ['hard'], prompt: (g) => (g.versions.bench ? '第 2 版' : '第 1 版') },
    // A decision model picks from the listed moves with no notes, and in the mayor phase only from sampled assignments: its own block.
    { id: 'puertorico', name: '波多黎各', series: ['pilot', 'gate'], anchors: ['master', 'hard', 'normal'], prompt: (g) => (g.seats.some((s) => s.startsWith('llm:gdecide/')) ? '决策模型（只选选项，不写字）' : '') },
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
            for (const [k, v] of Object.entries(g.versions)) r.versions.add(`${k === 'bench' ? '测试台' : '引擎'} ${v.replace('+dirty', '*')}`);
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
    (new Set(r.others).size === 1 ? `${r.others.length} 个 ${r.others[0]}` : r.others.map(short).join('、')) + (r.others.length === 3 ? '' : `（${r.others.length + 1} 人桌）`);

let shown = 0; // finished model seats put on the page: must equal the seats read
function tr(r: Row, extra: string) {
    const n = r.scores.length;
    if (!n) return `<tr><td class="m">${esc(short(r.model))}<small>${channel(r.model)}</small></td><td colspan="10" class="dim">${r.open} 局都没打完</td></tr>`;
    shown += n;
    const m = mean(r.scores), [lo, hi] = interval(r.scores);
    return `<tr>
<td class="m">${esc(short(r.model))}<small>${channel(r.model)}</small></td>
<td class="n b">${m.toFixed(3)}</td>
<td><div class="bar" title="名次分 ${m.toFixed(3)}，90% 区间 ${lo.toFixed(2)} 到 ${hi.toFixed(2)}"><i class="mid"></i><i class="band" style="left:${(lo * 100).toFixed(1)}%;width:${((hi - lo) * 100).toFixed(1)}%"></i><i class="dot" style="left:${(m * 100).toFixed(1)}%"></i></div><small>${lo.toFixed(2)} – ${hi.toFixed(2)}</small></td>
<td class="n">${r.wins} / ${n}${r.open ? `<small class="warn">另有 ${r.open} 局没打完</small>` : ''}</td>
<td>${extra}</td>
<td class="n">${r.rejected} / ${r.decisions}</td>
<td class="n">${r.fallback}</td>
<td class="n">${(r.ms / n / 60000).toFixed(0)}</td>
<td class="n">${tok(r.input / n)}<small>缓存 ${r.input ? Math.round((100 * r.cached) / r.input) : 0}%</small></td>
<td class="n">${tok(r.output / n)}</td>
<td class="v">${esc(r.series)}${['引擎', '测试台'].map((k) => [k, [...r.versions].filter((v) => v.startsWith(k)).map((v) => v.slice(k.length + 1))] as const).filter(([, v]) => v.length).map(([k, v]) => `<br>${k} ${esc(v.join(' '))}`).join('')}</td>
</tr>`;
}
const tableOf = (rows: string[], extra: string) => `<div class="scroll"><table class="rows">
<colgroup>${[208, 62, 172, 104, 196, 96, 46, 68, 78, 68, 150].map((w) => `<col style="width:${w}px">`).join('')}</colgroup>
<thead><tr><th>模型</th><th>名次分</th><th>90% 区间</th><th>第一名 / 局数</th><th>${extra}</th><th>被拒 / 决策</th><th>兜底</th><th>每局分钟</th><th>每局输入</th><th>每局输出</th><th>系列和版本</th></tr></thead>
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
            out.push(`<h3>对 3 个 ${anchor}${p ? ` · 提示${p}` : ''}</h3>`);
            out.push(tableOf(block.map((r, i) => {
                // The nearest row above that played at least half of this row's seeds.
                const up = block.slice(0, i).reverse().find((u) => paired(u.seed, r.seed).d.length * 2 >= r.scores.length && r.scores.length > 1);
                if (!up) return tr(r, '<span class="dim">—</span>');
                const c = paired(up.seed, r.seed);
                return tr(r, `<span class="${c.p < 0.05 ? 'yes' : 'dim'}">${c.p >= 0.05 ? '分不开：' : mean(c.d) > 0 ? '低于 ' : '高于 '}${esc(short(up.model))}</span><small>p=${c.p.toFixed(3)}，同 seed ${c.d.length} 局</small>`);
            }), '和上面的行比'));
        }
        // A model that played two prompt versions on the same seeds joins the two blocks.
        for (const a of at) for (const b of at) {
            if (a.model !== b.model || a.prompt <= b.prompt) continue;
            const c = paired(a.seed, b.seed);
            if (c.d.length < 2) continue;
            out.push(`<p class="note">两版提示的成绩不能直接比。连接两版的是 ${esc(short(a.model))}：同 seed ${c.d.length} 局两版都打了，${a.prompt}减${b.prompt}平均 ${signed(mean(c.d))}，p=${c.p.toFixed(3)}，${c.p < 0.05 ? '两版有差别' : '看不出提示改动带来差别'}。</p>`);
        }
    }
    const same = rows.filter((r) => section(def, r) === 'same');
    if (same.length) {
        out.push('<h3>同桌对打</h3>', tableOf(same.map((r) => tr(r, esc(opponents(r)))), '同桌'));
        for (const p of pairs) {
            const flip = mean(p.d) < 0, d = p.d.map((x) => (flip ? -x : x));
            out.push(`<p class="note">${esc(short(flip ? p.b : p.a))} 对 ${esc(short(flip ? p.a : p.b))}：${d.length} 局里名次高 ${d.filter((x) => x > 0).length} 局、相同 ${d.filter((x) => x === 0).length} 局、低 ${d.filter((x) => x < 0).length} 局，平均分差 ${signed(mean(d))}，p=${signFlip(d).toFixed(3)}${signFlip(d) < 0.05 ? '' : '，还不够分出高低'}。</p>`);
        }
    }
    const other = rows.filter((r) => section(def, r) === 'other');
    if (other.length) out.push('<h3>其他桌</h3>', tableOf(other.map((r) => tr(r, esc(opponents(r)))), '对手'));
    assert.equal(shown - before, seats, `${def.id}: a finished model seat is missing from the page or is on it twice`);

    const elo = table(load(ELO.map((s) => `${def.id}-${s}-`)));
    out.push(`<h3>Elo（次要数字）</h3><div class="scroll"><table class="elo"><thead><tr><th>选手</th><th>Elo</th><th>90% 区间</th><th>局数</th></tr></thead><tbody>${elo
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
<title>桌游测评排行榜</title><style>${CSS}</style></head><body><main>
<h1>桌游测评排行榜</h1>
<p class="lead">一个模型和几个固定水平的 bot 同桌打整局。数据到 ${date}，模型一共打完 ${parts.reduce((s, p) => s + p.seats, 0)} 局（同桌对打的一局，两个模型各算一局）。</p>
<ol>
<li>名次分：第一名 1 分，最后一名 0 分，中间等距；并列的名次平分。和同桌 bot 一样强就是 0.5，横条上的竖线就是 0.5。</li>
<li>90% 区间：圆点是平均分，色带是区间。一个系列一般只有 10 局，区间很宽。</li>
<li>“和上面的行比”：和上面最近的、打过同一批 seed 的那一行做配对检验。p 小于 0.05 才写“低于”或“高于”，否则这两行分不出高低。</li>
<li>每张表内部才能比。不同对手、不同提示版本的表之间不能直接比。</li>
</ol>
${parts.map((p) => p.html).join('\n')}
<h2>说明</h2>
<ol>
<li>通道：模型名下面的小字是调用通道。codex、cursor、kimi、grok 是订阅通道，agy 是本机的 Antigravity 命令行。都不是 API，后端可能加自己的系统提示。所以不同通道之间，成绩只能粗比，token 数不能比。</li>
<li>被拒 / 决策：模型回的走法不合法或格式不对的次数，和它做的决策数。连续 3 次不合法，就替它随机走一步，记为一次兜底。</li>
<li>每局分钟：模型自己思考的时间，不含 bot 的时间。</li>
<li>hunt 是几个 bot 合伙围堵模型的打法，不为自己争名次。对 hunt 的局只在“其他桌”列出，不进 Elo。</li>
<li>Elo：把每局拆成两两胜负来拟合，normal 定为 1500。它把不同对手的局合在一起，电力公司还混了两版提示，所以只当次要数字。</li>
<li>系列和版本：第一行是系列名，下面是当时的引擎版本和测试台版本。带 * 的是当时仓库里有未提交的改动。</li>
</ol>
</main></body></html>
`;
    writeFileSync(`${__dirname}/../docs/leaderboard.html`, html);
    console.log(`docs/leaderboard.html: ${shown} model seats, data to ${date}`);
}
