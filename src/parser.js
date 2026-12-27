'use strict';
// 法令テキストの構造解析（VS Code に依存しない）

const WS = '[ \\t　]';
const NUM = '[一二三四五六七八九十百千〇0-9０-９]+';
const KNUM = '[一二三四五六七八九十百千〇]+';
const ANUM = '[0-9０-９]+';
const IROHA = 'イロハニホヘトチリヌルヲワカヨタレソツネナラムウヰノオクヤマケフコエテアサキユメミシヱヒモセスン';
const JOIN = '(?:、|及び|並びに|から)';

const JOU = `第${NUM}条(?:の${NUM})*`;
const reArticle = new RegExp(`^${WS}*(${JOU}(?:${JOIN}${JOU})*(?:まで)?)(?:${WS}+|$)`);
const reHeading = new RegExp(`^${WS}*(第${NUM}([編章節款目])(?:の${NUM})*(?:(?:から|及び)第${NUM}[編章節款目](?:の${NUM})*(?:まで)?)?)(?:${WS}+([^。]*?))?${WS}*$`);
const reSuppl = new RegExp(`^${WS}*附${WS}*則(${WS}*（.+）)?${WS}*(抄)?${WS}*$`);
const reTable = new RegExp(`^${WS}*別${WS}*表(第?${NUM}(?:の${NUM})*)?((?:${WS}*（[^。]*）|${WS}+[^。]*)?)$`);
// 「…に関する法律目次」のように、題名と続いているものもある
const reToc = new RegExp(`^${WS}*(?:[^。、]{0,80}[^。、項])?目${WS}*次${WS}*$`);
const rePara = new RegExp(`^${WS}*(${ANUM}(?:${JOIN}${ANUM})*(?:まで)?|[①-⑳])${WS}+`);
const KGOU = `${KNUM}(?:の${KNUM})*`;
const reItem = new RegExp(`^${WS}*(${KGOU}(?:${JOIN}${KGOU})*(?:まで)?)${WS}+`);
const IRO = `[${IROHA}](?:の${KNUM})*`;
const reSub1 = new RegExp(`^${WS}*(${IRO}(?:${JOIN}${IRO})*(?:まで)?)${WS}+`);
const reSub2 = new RegExp(`^${WS}*（(${ANUM})）${WS}*`);
const reSub3 = new RegExp(`^${WS}*（([ivxｉｖｘ]+)）${WS}*`);
const reCaption = new RegExp(`^${WS}*(（.+）)${WS}*$`);

const DIGITS = '〇一二三四五六七八九';

/** 漢数字・全角数字・半角数字を数値にする */
function toNumber(s) {
    s = s.replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
    if (/^[0-9]+$/.test(s)) return parseInt(s, 10);
    if (/[十百千]/.test(s)) {
        let total = 0, cur = 0;
        for (const c of s) {
            const unit = { 十: 10, 百: 100, 千: 1000 }[c];
            if (unit) { total += (cur || 1) * unit; cur = 0; }
            else cur = cur * 10 + (DIGITS.includes(c) ? DIGITS.indexOf(c) : Number(c));
        }
        return total + cur;
    }
    return parseInt([...s].map(c => (DIGITS.includes(c) ? DIGITS.indexOf(c) : c)).join(''), 10);
}

/** 「第三十四条の二」「九の五」「イ」などを [34, 2] のような番号の列にする */
function toKey(s) {
    s = s.replace(/[第条項号編章節款目]/g, '');
    return s.split('の').filter(Boolean).map(p => {
        if (/^[①-⑳]$/.test(p)) return p.charCodeAt(0) - 0x245f;
        const i = p.length === 1 ? IROHA.indexOf(p) : -1;
        return i >= 0 ? i + 1 : toNumber(p);
    });
}

function compareKey(a, b) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const d = (a[i] || 0) - (b[i] || 0);
        if (d) return d;
    }
    return 0;
}

/** 「第十条から第十二条まで」「三及び四」等を番号の範囲の配列にする */
function toSpans(label) {
    const spans = [];
    for (const part of label.replace(/まで$/, '').split(/、|及び|並びに/)) {
        const ends = part.split('から').map(toKey);
        spans.push([ends[0], ends[ends.length - 1]]);
    }
    return spans;
}

function covers(node, key) {
    return node.spans.some(([a, b]) => compareKey(a, key) <= 0 && compareKey(key, b) <= 0);
}

const RANK = { toc: 0, suppl: 0, table: 0, 編: 1, 章: 2, 節: 3, 款: 4, 目: 5, article: 10, para: 20, item: 30, sub1: 40, sub2: 50, sub3: 60 };

function isWrapped(s) {
    // 全体が一組の（ ）で囲まれているか
    let depth = 0;
    for (let i = 0; i < s.length; i++) {
        if (s[i] === '（') depth++;
        else if (s[i] === '）' && --depth === 0) return i === s.length - 1;
    }
    return false;
}

function classify(line) {
    let m;
    if ((m = reToc.exec(line))) return { type: 'toc', label: '目次', textStart: line.length };
    if ((m = reSuppl.exec(line))) {
        return { type: 'suppl', label: '附則', title: (m[1] || '').trim(), textStart: line.length };
    }
    if ((m = reTable.exec(line))) {
        return { type: 'table', label: '別表' + (m[1] || ''), title: m[2].trim(), spans: m[1] ? toSpans(m[1]) : [], textStart: line.length - m[2].length };
    }
    if ((m = reArticle.exec(line))) return { type: 'article', label: m[1], spans: toSpans(m[1]), textStart: m[0].length };
    if ((m = reHeading.exec(line))) {
        return { type: 'heading', unit: m[2], label: m[1], title: (m[3] || '').trim(), textStart: line.indexOf(m[1]) + m[1].length };
    }
    for (const [type, re] of [['para', rePara], ['item', reItem], ['sub1', reSub1], ['sub2', reSub2], ['sub3', reSub3]]) {
        if ((m = re.exec(line))) {
            const spans = type === 'sub3' ? [] : toSpans(m[1]);
            return { type, label: m[1], spans, textStart: m[0].length };
        }
    }
    return null;
}

/**
 * @param {string[]} lines
 * 戻り値: { root, main, supplements, tables, owner }
 *   owner[i] は i 行目が属する最も内側のノード
 */
function parse(lines) {
    const root = { type: 'root', rank: -1, children: [], line: 0, parent: null };
    const main = { type: 'main', articles: [], paras: [] };
    root.division = main;
    const supplements = [];
    const tables = [];
    const owner = new Array(lines.length);
    const labels = lines.map(classify);
    // 読替表などのセルに「第五十九条」とだけ書かれた行は、条の始まりではない。
    // 条番号だけの行は、次の行が「１　…」のときだけ条とみなす
    labels.forEach((c, i) => {
        if (!c || c.type !== 'article' || lines[i].slice(c.textStart).trim()) return;
        let j = i + 1;
        while (j < lines.length && !lines[j].trim()) j++;
        const next = labels[j];
        if (!(next && next.type === 'para' && covers(next, [1]))) labels[i] = null;
    });
    const stack = [root];
    let caption = null;
    let toc = null; // 目次の解析中は { first }

    const lastText = i => { while (i > 0 && !lines[i].trim()) i--; return i; };
    const close = (rank, before) => {
        while (stack[stack.length - 1].rank >= rank) {
            const n = stack.pop();
            n.endLine = Math.max(n.line, lastText(before - 1));
        }
        return stack[stack.length - 1];
    };
    const push = (node, start) => {
        const parent = close(node.rank, start);
        node.parent = parent;
        node.children = [];
        node.start = start;
        node.division = node.division || parent.division;
        parent.children.push(node);
        stack.push(node);
        return node;
    };

    for (let i = 0; i < lines.length; i++) {
        const c = labels[i];
        if (!c) {
            const m = reCaption.exec(lines[i]);
            if (m && isWrapped(m[1])) {
                let j = i + 1;
                while (j < lines.length && !lines[j].trim()) j++;
                if (j < lines.length && labels[j] && (labels[j].type === 'article' || labels[j].type === 'para')) {
                    caption = { text: m[1], line: i };
                    continue;
                }
            }
            owner[i] = stack[stack.length - 1];
            continue;
        }

        if (toc) {
            const isHead = c.type === 'heading';
            if (isHead && !toc.first) toc.first = c.label;
            else if (c.type === 'article' || c.type === 'para' || (isHead && c.label === toc.first)) toc = null;
            else if (c.type === 'table' && !toc.first) toc = null;
            if (toc) {
                if (isHead) push({ ...c, line: i, rank: RANK[c.unit], inToc: true }, i);
                owner[i] = stack[stack.length - 1];
                continue;
            }
            close(0, i);
        }

        const start = caption ? caption.line : i;
        const node = { ...c, line: i, rank: c.type === 'heading' ? RANK[c.unit] : RANK[c.type] };
        if (caption) { node.caption = caption.text; }

        if (c.type === 'toc') {
            toc = { first: null };
        } else if (c.type === 'suppl') {
            // 改正法の附則では、単なる「第○条」は改正法の本則を指す
            node.division = { type: 'suppl', articles: [], paras: [], node, amending: supplements.length > 0 || /第.+号/.test(node.title) };
            supplements.push(node.division);
        } else if (c.type === 'table') {
            node.division = { type: 'table', articles: [], paras: [], node };
            tables.push(node);
        } else if (c.type === 'para') {
            // 「第○条」だけの行の次に「１　…」がある場合は、その行を第一項とする
            const top = stack.find(n => n.type === 'para');
            if (top && top.implicit && !top.children.length && covers(node, [1]) && lines[top.line].length <= top.textStart) {
                top.parent.children.pop();
                stack.splice(stack.indexOf(top));
            }
        }
        push(node, start);

        if (c.type === 'article') {
            node.division.articles.push(node);
            push({ type: 'para', implicit: true, label: '１', spans: [[[1], [1]]], line: i, textStart: c.textStart, rank: RANK.para }, i);
        } else if (c.type === 'para' && node.parent.type !== 'article') {
            node.division.paras.push(node);
        }
        for (let k = start; k <= i; k++) owner[k] = stack[stack.length - 1];
        caption = null;
    }
    close(0, lines.length);
    root.endLine = Math.max(0, lines.length - 1);
    return { root, main, supplements, tables, owner, lines };
}

function ancestor(node, type) {
    while (node && node.type !== type) node = node.parent;
    return node || null;
}

/** 条・項などの正式な呼び名（ホバーの見出し用） */
function nodeName(node) {
    const parts = [];
    for (let n = node; n && n.type !== 'root'; n = n.parent) {
        if (n.type === 'article') parts.unshift(n.label);
        else if (n.type === 'para') parts.unshift(`第${n.label.replace(/[①-⑳]/, c => String(toKey(c)[0]))}項`);
        else if (n.type === 'item') parts.unshift(n.label.replace(new RegExp(`^(${KNUM})(.*)$`), '第$1号$2'));
        else if (n.type === 'sub1') parts.unshift(n.label);
        else if (n.type === 'sub2' || n.type === 'sub3') parts.unshift(`（${n.label}）`);
        else if (n.type === 'suppl' || n.type === 'table') parts.unshift(n.label);
        else if (n.type === 'heading' && n === node) parts.unshift(n.label);
    }
    return parts.join('');
}

module.exports = { parse, toNumber, toKey, compareKey, covers, ancestor, nodeName, NUM, KNUM, IROHA };
