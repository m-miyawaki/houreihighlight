'use strict';
// e-Gov 法令API（https://laws.e-gov.go.jp/api/2/）のデータの変換（VS Code に依存しない）

const https = require('https');
const zlib = require('zlib');
const { parse, toNumber } = require('./parser');

// ---- 本文への変換 ----

const isTag = (n, ...tags) => typeof n === 'object' && n !== null && tags.includes(n.tag);
const kids = (n, ...tags) => (n.children || []).filter(c => isTag(c, ...tags));
const kid = (n, tag) => kids(n, tag)[0];

let withRuby = false;

/** 項番号。古い法令のように条文に項番号がないものは、e-Gov の画面と同じく②③…を補う */
function paragraphNum(n) {
    const num = text(kid(n, 'ParagraphNum'));
    const i = Number(n.attr && n.attr.Num);
    return num || (n.attr && n.attr.OldNum === 'true' && i > 1 && i <= 20 ? String.fromCharCode(0x245f + i) : '');
}

function text(n) {
    if (n === undefined || n === null) return '';
    if (typeof n === 'string') return n.replace(/\s*\n\s*/g, '');
    if (n.tag === 'Rt' && !withRuby) return ''; // ふりがな
    const parts = n.children || [];
    if (kids(n, 'Column').length) return kids(n, 'Column').map(text).join('　');
    return parts.map(text).join('');
}

/** 法令データ（law_full_text）を、e-Gov の画面からコピーしたときと同じ書式の行に変換する */
function toLines(law) {
    const out = [];
    const add = s => { if (s && s.trim()) out.push(s.trim()); };
    const addTitled = (title, body) => add([title, body].filter(Boolean).join('　'));

    const walk = n => {
        if (typeof n === 'string') { add(n); return; }
        switch (n.tag) {
            case 'LawNum': case 'LawTitle': case 'Rt':
                return;
            case 'TOC':
                add(text(kid(n, 'TOCLabel')) || '目次');
                kids(n, 'TOCPreambleLabel').forEach(c => add(text(c)));
                (n.children || []).filter(c => c.tag && !/^TOC(?:Label|PreambleLabel)$/.test(c.tag)).forEach(toc);
                return;
            case 'Article': {
                add(text(kid(n, 'ArticleCaption')));
                let title = text(kid(n, 'ArticleTitle'));
                for (const c of n.children) {
                    if (isTag(c, 'ArticleCaption', 'ArticleTitle')) continue;
                    if (isTag(c, 'Paragraph')) { paragraph(c, title); title = ''; }
                    else walk(c);
                }
                return;
            }
            case 'Paragraph':
                paragraph(n, '');
                return;
            case 'SupplProvision': {
                const num = n.attr && n.attr.AmendLawNum;
                const extract = n.attr && n.attr.Extract === 'true';
                add(text(kid(n, 'SupplProvisionLabel')) + (num ? `　（${num}）` : '') + (extract ? '　抄' : ''));
                rest(n, 'SupplProvisionLabel');
                return;
            }
            case 'TableColumn':
                if (kids(n, 'Sentence').length > 1) add(kids(n, 'Sentence').map(text).join(''));
                else rest(n);
                return;
            case 'Sentence': case 'Column': case 'TableHeaderColumn':
                add(text(n));
                return;
            case 'ParagraphSentence': case 'ListSentence': case 'Sublist1Sentence': case 'Sublist2Sentence': case 'Sublist3Sentence':
                add(text(n));
                return;
            default:
        }
        if (/^(?:Item|Subitem\d+)$/.test(n.tag)) {
            addTitled(text(kid(n, n.tag + 'Title')), text(kid(n, n.tag + 'Sentence')));
            rest(n, n.tag + 'Title', n.tag + 'Sentence');
        } else if (/^(?:SupplProvision)?Appdx/.test(n.tag) && !/Title$/.test(n.tag)) {
            const title = (n.children || []).find(c => c.tag && /Title$/.test(c.tag));
            const related = kid(n, 'RelatedArticleNum');
            add(text(title) + (related ? text(related) : ''));
            (n.children || []).filter(c => c !== title && c !== related).forEach(walk);
        } else if (/(?:Title|Caption|Label|Num)$/.test(n.tag)) {
            add(text(n));
        } else {
            rest(n);
        }
    };
    const rest = (n, ...skip) => (n.children || []).filter(c => !isTag(c, ...skip)).forEach(walk);
    const paragraph = (n, articleTitle) => {
        add(text(kid(n, 'ParagraphCaption')));
        addTitled(articleTitle || paragraphNum(n), text(kid(n, 'ParagraphSentence')));
        rest(n, 'ParagraphCaption', 'ParagraphNum', 'ParagraphSentence');
    };
    const toc = n => {
        const own = (n.children || []).filter(c => c.tag && !c.tag.startsWith('TOC'));
        add(own.map(text).join(''));
        (n.children || []).filter(c => c.tag && c.tag.startsWith('TOC')).forEach(toc);
    };

    const find = (n, tag) => (isTag(n, tag) ? n : (n.children || []).filter(c => typeof c === 'object').map(c => find(c, tag)).find(Boolean));
    const body = find(law, 'LawBody');
    add(text(find(law, 'LawNum')));
    add(text(kid(body, 'LawTitle')));
    rest(body);
    return out;
}

// ---- 法令番号 ----

const D = '元〇一二三四五六七八九十百千0-9０-９';
const reLawNum = new RegExp(`(明治|大正|昭和|平成|令和)([${D}]+)年(?:[${D}]+月[${D}]+日)?(?:(憲法)|([^\\s（）()、。第年月日]{1,40})第([${D}]+)号)`);

function toKanji(n) {
    let s = '';
    for (const [unit, c] of [[1000, '千'], [100, '百'], [10, '十']]) {
        const q = Math.floor(n / unit);
        if (q) s += (q > 1 ? '〇一二三四五六七八九'[q] : '') + c;
        n %= unit;
    }
    return s + (n ? '〇一二三四五六七八九'[n] : '');
}

/** ファイルの冒頭から法令番号を探し、e-Gov の表記（昭和四十五年法律第四十八号）にそろえる */
function findLawNum(content) {
    const head = content.normalize('NFC').split(/\r\n|\r|\n/).filter(l => l.trim()).slice(0, 10);
    for (const line of head) {
        const m = reLawNum.exec(line);
        if (!m) continue;
        const year = m[2] === '元' || toNumber(m[2]) === 1 ? '元' : toKanji(toNumber(m[2]));
        return `${m[1]}${year}年` + (m[3] || `${m[4]}第${toKanji(toNumber(m[5]))}号`);
    }
    return null;
}

// ---- 比較 ----

/** 本則の文字だけを取り出す。空白・改行・全角と半角・文字の合成形式（NFC/NFD）の違いは無視する */
function mainText(content) {
    const lines = content.normalize('NFC').split(/\r\n|\r|\n/).filter(l => !/Digital Agency|^\s*このサイトについて/i.test(l));
    const doc = parse(lines);
    const first = doc.main.articles[0];
    const from = first ? first.start : 0;
    const suppl = doc.supplements.map(d => d.node.start).find(l => l > from);
    const table = doc.tables.map(t => t.start).find(l => l > from);
    return lines.slice(from, Math.min(suppl || lines.length, table || lines.length)).join('').normalize('NFKC').toLowerCase().replace(/\s/g, '');
}

/** 手元のファイルの本則が、e-Gov のデータと同じか（ふりがなの有無は問わない） */
function sameMain(content, law) {
    const mine = mainText(content);
    if (mine === mainText(toLines(law).join('\n'))) return true;
    withRuby = true;
    try {
        return mine === mainText(toLines(law).join('\n'));
    } finally {
        withRuby = false;
    }
}

const japaneseDate = iso => {
    const [y, m, d] = iso.split('-').map(Number);
    const n = y * 10000 + m * 100 + d;
    const [era, base] = n >= 20190501 ? ['令和', 2018] : n >= 19890108 ? ['平成', 1988] : n >= 19261225 ? ['昭和', 1925] : n >= 19120730 ? ['大正', 1911] : ['明治', 1867];
    return `${era}${y - base === 1 ? '元' : y - base}年${m}月${d}日`;
};

/** ファイルとして保存する全文。3行目に施行日を入れる */
function toFileText(data) {
    const lines = toLines(data.law_full_text);
    lines.splice(2, 0, `${japaneseDate(data.revision_info.amendment_enforcement_date)}　施行`);
    return lines.join('\n') + '\n';
}

// 独占禁止法のように、法令番号の後の括弧内に題名があるもの
const plainTitle = t => t.replace(/^(?:明治|大正|昭和|平成|令和)[^（]+号（(.+)）$/, '$1');

// ---- API ----

function getJson(path) {
    return new Promise((resolve, reject) => {
        const req = https.get(`https://laws.e-gov.go.jp/api/2/${path}`, { headers: { 'Accept-Encoding': 'gzip', Accept: 'application/json' } }, res => {
            const stream = res.headers['content-encoding'] === 'gzip' ? res.pipe(zlib.createGunzip()) : res;
            const chunks = [];
            stream.on('data', c => chunks.push(c));
            stream.on('error', reject);
            res.on('error', reject);
            stream.on('end', () => {
                if (res.statusCode === 404) return resolve(null);
                if (res.statusCode !== 200) return reject(new Error(`e-Gov の応答エラー（${res.statusCode}）`));
                try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); }
            });
        });
        req.setTimeout(60000, () => req.destroy(new Error('e-Gov に接続できませんでした（時間切れ）')));
        req.on('error', reject);
    });
}

const api = {
    async findByNum(num) {
        const r = await getJson(`laws?law_num=${encodeURIComponent(num)}&limit=20&response_format=json`);
        const hit = r && (r.laws || []).find(l => l.law_info.law_num === num);
        return hit ? hit.law_info.law_id : null;
    },
    async search(title) {
        const r = await getJson(`laws?law_title=${encodeURIComponent(title)}&limit=100&response_format=json`);
        return ((r && r.laws) || []).map(l => ({ lawId: l.law_info.law_id, num: l.law_info.law_num, title: plainTitle((l.current_revision_info || l.revision_info).law_title) }));
    },
    /** 改正履歴。current: 現行版、upcoming: 未施行の版（施行の早い順） */
    async revisions(lawId) {
        const r = await getJson(`law_revisions/${lawId}?response_format=json`);
        const all = (r && r.revisions) || [];
        return {
            current: all.find(v => v.current_revision_status === 'CurrentEnforced') || null,
            upcoming: all.filter(v => v.current_revision_status === 'UnEnforced')
                .sort((a, b) => (a.amendment_enforcement_date < b.amendment_enforcement_date ? -1 : 1)),
        };
    },
    async law(revisionId) {
        const r = await getJson(`law_data/${revisionId}?response_format=json`);
        if (!r) throw new Error('e-Gov に本文がありませんでした');
        return r;
    },
};

module.exports = { api, toLines, toFileText, findLawNum, mainText, sameMain, japaneseDate, toKanji };
