'use strict';
// 「第三十四条第一項」「前項」「同条」などの参照の検出と解決（VS Code に依存しない）

const { toKey, toNumber, covers, ancestor, NUM, KNUM, IROHA } = require('./parser');

// 枝番号は「の二」から始まるので、「第三条の一部」「三分の二」を枝番号と誤解しない
const BR = `(?:の(?!一(?![一二三四五六七八九十百千〇]))${NUM}(?!分の|${NUM}))*`;
const NOT_JOU = '(?![約例件])';
const GOU = `第(?:${NUM})号${BR}`;
const DAN = '(?:ただし書|本文|前段|後段)?';
const SUB = `(?:[${IROHA}](?![ァ-ヶー])(?:（[0-9０-９]+）)?)?`;

const reRef = new RegExp([
    `(?<fu>附則)?(?<jou>第${NUM}条${BR}|(?:前(?:${KNUM})?|次|同|本|この)条)${NOT_JOU}(?<jk>第${NUM}項)?(?<jg>${DAN}${GOU})?(?<js>${SUB})`,
    `(?<fu2>附則)?(?<kou>第${NUM}項|(?:前(?:各|${KNUM})?|次|同|本|この)項)(?!目)(?<kg>${DAN}${GOU})?(?<ks>${SUB})`,
    `(?<gou>${DAN}${GOU}|(?:前(?:各|${KNUM})?|次|同)号)(?<gs>${SUB})`,
    `(?<hyo>別表(?:第${NUM}${BR})?)`,
].join('|'), 'g');

const reLawEnd = /(?:法律|法|令|規則|細則|条例|条約|協定|議定書|規程|告示|訓令|憲法|法典)$/;
const reOwnLaw = /(?:この|本)(?:法律|法|政令|省令|府令|令|規則|条例|規程)$/;
const reConnect = /^(?:ただし書|本文|前段|後段|柱書|の?各号)*(?:まで)?(?:、|及び|並びに|又は|若しくは|から|・|―|－|～|〜)+$/;

function stripParens(s) {
    let out = '', depth = 0;
    for (const c of s) {
        if (c === '（') depth++;
        else if (c === '）') depth--;
        else if (depth === 0) out += c;
    }
    return out;
}

/** 位置 pos の直前が他の法令名か（「放送法（昭和…号）第九条」の括弧書きは読み飛ばす） */
function followsOtherLaw(line, pos) {
    let p = pos;
    if (line[p - 1] === '）') {
        let depth = 0;
        do {
            p--;
            if (line[p] === '）') depth++;
            else if (line[p] === '（') depth--;
        } while (p > 0 && depth > 0);
    }
    const before = line.slice(Math.max(0, p - 12), p);
    return reLawEnd.test(before) && !reOwnLaw.test(before);
}

const only = n => (n ? [n] : []);
const kids = (n, type) => (n ? n.children.filter(c => c.type === type) : []);
const find = (list, key) => list.find(n => covers(n, key)) || null;

function findItem(article, para, key) {
    if (para) return find(kids(para, 'item'), key);
    for (const p of kids(article, 'para')) {
        const hit = find(kids(p, 'item'), key);
        if (hit) return hit;
    }
    return null;
}

/** 前○条／前各項／次号 など。siblings の中で node から相対的に探す */
function relative(siblings, node, word) {
    const i = siblings.indexOf(node);
    if (i < 0) return [];
    if (word[0] === '次') return only(siblings[i + 1]);
    if (word[0] !== '前') return [node];
    const n = word.slice(1, -1);
    const count = n === '' ? 1 : n === '各' ? i : toNumber(n);
    return count > i ? [] : siblings.slice(i - count, i);
}

function findReferences(doc, unresolved = []) {
    const refs = [];
    let scope = null;
    // history: 照応（「同条」等）と並列（「第一項及び第二項」等）の判断に使う、これまでに現れた参照。
    // 括弧・かぎ括弧の中の参照は、括弧が閉じると closed になり、ほかに候補がないときだけ使う
    let history = [];
    for (let i = 0; i < doc.lines.length; i++) {
        const line = doc.lines[i];
        const own = doc.owner[i];
        if (!own || !line) continue;
        const here = {
            article: ancestor(own, 'article'),
            para: ancestor(own, 'para'),
            item: ancestor(own, 'item'),
            division: own.division,
        };
        const newScope = here.article || (here.division.node || doc.root);
        if (newScope !== scope) { scope = newScope; history = []; }
        for (const h of history) if (h.depth > 0) h.closed = true;

        let depth = 0, scanned = 0;
        const open = []; // 開いている括弧の種類
        // 行頭の条番号等そのものは参照として扱わない
        reRef.lastIndex = own.line === i ? own.textStart : 0;
        let m;
        while ((m = reRef.exec(line))) {
            for (; scanned < m.index; scanned++) {
                const c = line[scanned];
                if (c === '（' || c === '「') open.push(c);
                else if (c === '）' || c === '」') {
                    const k = open.lastIndexOf(c === '）' ? '（' : '「');
                    if (k >= 0) open.length = k;
                    for (const h of history) if (h.depth > open.length) h.closed = true;
                }
                depth = open.length;
            }
            const r = resolve(doc, here, line, m, i, depth, history, open.includes('「'));
            if (!r) continue;
            r.line = i; r.start = m.index; r.end = m.index + m[0].length; r.text = m[0]; r.depth = depth; r.quoted = open.includes('「');
            history.push(r);
            if (r.targets.length) refs.push(r);
            else if (!r.external) unresolved.push(r);
        }
    }
    return refs;
}

function resolve(doc, here, line, m, lineNo, depth, history, quoted) {
    const g = m.groups;
    const other = followsOtherLaw(line, m.index);
    // 「昭和四十五年法律第四十八号」の「第四十八号」は法令番号
    if (g.gou && other) return null;

    const recent = [...history].reverse();
    const prev = recent.find(h => !h.closed && h.depth === depth && h.line === lineNo);
    const linked = !other && prev && reConnect.test(stripParens(line.slice(prev.end, m.index))) ? prev : null;
    // 「第三十一条第一項（第一号に係る部分に限る。）」の「第一号」は、括弧の直前の規定の号
    const last = recent.find(h => !h.closed);
    const opened = !other && last && last.line === lineNo && last.end === m.index - 1 && line[m.index - 1] === '（' ? last : null;
    const base = linked || opened;
    const same = level => recent.find(h => h[level] && !h.closed) || recent.find(h => h[level] && !h.quoted);
    const result = { targets: [], external: other, article: null, para: null, item: null, guessed: false };

    // 読替規定の「　」の中の「第二項」「前条」などは、読み替えられる側の規定から見た表現なので解決しない
    const absolute = g.hyo || (g.jou && g.jou[0] === '第') || g.fu2;
    if (quoted && !absolute && !base) return null;

    if (g.hyo) {
        if (other || (here.division.amending)) return { ...result, external: true };
        const num = g.hyo.slice(2);
        const t = doc.tables.find(t => (num ? covers(t, toKey(num)) : !t.spans.length));
        return { ...result, targets: only(t) };
    }

    let articles = null, paras = null, items = null;
    let division = here.division;

    if (g.jou) {
        result.saysArticle = true;
        const w = g.jou;
        if (w[0] === '第') {
            if (linked && linked.external && !g.fu) result.external = true;
            if (!result.external) {
                if (g.fu || (linked && linked.suppl)) {
                    result.suppl = true;
                    division = here.division.type === 'suppl' ? here.division : doc.supplements[0];
                } else if (here.division.amending) {
                    result.external = true;
                } else {
                    division = doc.main;
                }
            }
            if (!result.external) articles = only(division && find(division.articles, toKey(w)));
        } else if (w[0] === '同') {
            const h = same('saysArticle');
            result.guessed = true;
            if (!h) return result;
            result.external = h.external;
            articles = only(h.article);
        } else {
            articles = here.article ? relative(here.division.articles, here.article, w) : [];
        }
        result.saysPara = !!g.jk;
        result.saysItem = !!g.jg;
        if (result.external) return result;
        const article = articles.length === 1 ? articles[0] : null;
        result.article = article;
        if (g.jk) paras = only(find(kids(article, 'para'), toKey(g.jk)));
        if (g.jg) items = only(article && (!g.jk || paras[0]) && findItem(article, paras && paras[0], toKey(g.jg.slice(g.jg.indexOf('第')))));
    } else if (g.kou) {
        result.saysPara = true;
        result.saysItem = !!g.kg;
        const w = g.kou;
        if (g.fu2) {
            if (other) return result;
            division = here.division.type === 'suppl' ? here.division : doc.supplements[0];
            result.suppl = true;
            paras = only(division && find(division.paras, toKey(w)));
        } else if (w[0] === '第') {
            if (other) return result;
            if (base && base.external) return { ...result, external: true };
            if (base && base.saysArticle) {
                result.article = base.article;
                paras = only(find(kids(base.article, 'para'), toKey(w)));
            } else {
                result.article = (base && base.article) || here.article;
                paras = only(find(result.article ? kids(result.article, 'para') : division.paras, toKey(w)));
            }
        } else if (w[0] === '同') {
            const h = same('saysPara');
            result.guessed = true;
            if (!h) return result;
            if (h.external) return { ...result, external: true };
            result.article = h.article;
            paras = only(h.para);
        } else {
            result.article = here.article;
            paras = here.para ? relative(here.article ? kids(here.article, 'para') : division.paras, here.para, w) : [];
        }
        if (g.kg) items = only(paras.length === 1 && findItem(null, paras[0], toKey(g.kg.slice(g.kg.indexOf('第')))));
    } else {
        result.saysItem = true;
        const w = g.gou.replace(/^(?:ただし書|本文|前段|後段)/, '');
        if (w[0] === '第') {
            if (base && base.external) return { ...result, external: true };
            const from = base || here;
            result.article = from.article;
            result.para = from.para;
            items = only((from.article || from.para) && findItem(from.article, from.para, toKey(w)));
        } else if (w[0] === '同') {
            const h = same('saysItem');
            result.guessed = true;
            if (!h) return result;
            if (h.external) return { ...result, external: true };
            result.article = h.article;
            result.para = h.para;
            items = only(h.item);
        } else {
            result.article = here.article;
            result.para = here.para;
            items = here.item ? relative(kids(here.item.parent, 'item'), here.item, w) : [];
        }
    }

    if (paras && paras.length === 1) result.para = paras[0];
    if (items && items.length === 1) result.item = items[0];
    result.targets = items || paras || articles || [];

    const sub = g.js || g.ks || g.gs;
    if (sub && result.item) {
        const s1 = find(kids(result.item, 'sub1'), toKey(sub[0]));
        const n2 = /（(.+)）/.exec(sub);
        result.targets = only(n2 && s1 ? find(kids(s1, 'sub2'), toKey(n2[1])) : s1);
    }
    return result;
}

/** 「34」「34の2」「34条の2第1項3号」「附則3」などの入力から移動先を探す */
function lookup(doc, input) {
    const s = input.replace(/[\s　]/g, '').replace(/[-－ー‐]/g, 'の').replace(/^法/, '');
    const m = new RegExp(`^(附則)?(?:第?(${NUM})((?:の${NUM})*)(?:条((?:の${NUM})*))?)?(?:第?(${NUM})項)?(?:第?(${NUM})号?((?:の${NUM})*)号?)?$`).exec(s);
    if (!m || !s) return null;
    // 「附則2項」は「附則第2条」ではなく附則の第2項
    const onlyPara = /^(附則)?第?([^条項号]+)項/.exec(s);
    const divs = m[1] ? doc.supplements : [doc.main];
    for (const d of divs) {
        if (onlyPara) {
            const p = find(d.paras, toKey(onlyPara[2]));
            if (p) return p;
            continue;
        }
        if (!m[2]) { if (d.node) return d.node; continue; }
        const a = find(d.articles, toKey(m[2] + m[3] + (m[4] || '')));
        if (!a) {
            // 条のない附則では「附則3」を第3項とみなす
            const p = !d.articles.length && find(d.paras, toKey(m[2]));
            if (p) return p;
            continue;
        }
        const p = m[5] ? find(kids(a, 'para'), toKey(m[5])) : null;
        if (m[5] && !p) return null;
        return m[6] ? findItem(a, p, toKey(m[6] + (m[7] || ''))) : p || a;
    }
    return null;
}

module.exports = { findReferences, lookup };
