'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { parse, toNumber, toKey, nodeName } = require('../src/parser');
const { findReferences, lookup } = require('../src/references');

const LAW = `試験法
目次
　第一章　総則（第一条―第三条）
　第二章　雑則　その他（第四条―第十条）
　附則

第一章　総則
（目的（趣旨））
第一条　この法律は、放送法（昭和二十五年法律第百三十二号。以下「法」という。）第九条第二項及び第三項に定めるもののほか、第二条第二項第一号イを定める。
（定義）
第二条　用語は、次の各号に定める。
一　甲
二　乙
リ　丙
２　前項の規定は、次に掲げる場合に準用する。
　一　次に掲げるもの
イ　丁
（１）　戊
ロ　己
　一の二　前号に掲げるもの
3　前二項の規定は、第四条第一項（第一号に係る部分に限る。）、第三項及び次条に準用する。この場合において、同条中「前項」とあるのは「第一項」と、「第二条」とあるのは「第三条」と読み替える。
第二条の二　前条の一部
第三条　第二条の一部を改正する。同条約第一条及び前条件は対象外とする。
第二章　雑則　その他
第四条　本文
一　あ
２　い
３　う
第五条から第七条まで　削除
第八条　第六条及び第四条第三項並びに附則第一項並びに別表第一

附　則　抄
（施行期日）
１　この法律は、公布の日から施行する。
２　前項及び第八条

附　則　（平成一二年五月八日法律第五六号）　抄
第一条　第二条の規定は、附則第二条に定める。
第二条　前条に同じ。

別表第一（第八条関係）
一　項目
`;
const lines = LAW.split('\n');
const doc = parse(lines);
const refs = findReferences(doc);
const at = n => refs.filter(r => lines[r.line].startsWith(n)).map(r => `${r.text}→${r.targets.map(nodeName).join('・')}`);

test('番号の変換', () => {
    assert.strictEqual(toNumber('百二十三'), 123);
    assert.strictEqual(toNumber('一二'), 12);
    assert.strictEqual(toNumber('３４'), 34);
    assert.deepStrictEqual(toKey('第三十四条の二の三'), [34, 2, 3]);
    assert.deepStrictEqual(toKey('リ'), [9]);
});

test('構造の解析', () => {
    const tops = doc.root.children.map(n => n.label);
    assert.deepStrictEqual(tops, ['目次', '第一章', '第二章', '附則', '附則', '別表第一']);
    assert.strictEqual(doc.main.articles.length, 7);
    const a1 = doc.main.articles[0], a2 = doc.main.articles[1];
    assert.strictEqual(a1.caption, '（目的（趣旨））');
    assert.strictEqual(lines[a1.endLine].slice(0, 3), '第一条');
    assert.strictEqual(a2.children.length, 3);
    const item1 = a2.children[1].children[0];
    assert.deepStrictEqual(item1.children.map(n => n.label), ['イ', 'ロ']);
    assert.strictEqual(item1.children[0].children[0].label, '１');
});

test('他の法令への参照は対象外、並列にも引き継ぐ', () => {
    assert.deepStrictEqual(at('第一条　この'), ['第二条第二項第一号イ→第二条第２項第一号イ']);
});

test('相対的な参照・括弧・読替規定', () => {
    assert.deepStrictEqual(at('２　前項の'), ['前項→第二条第１項']);
    assert.deepStrictEqual(at('　一の二'), ['前号→第二条第２項第一号']);
    assert.deepStrictEqual(at('3　前二項'), [
        '前二項→第二条第１項・第二条第２項', '第四条第一項→第四条第１項', '第一号→第四条第１項第一号',
        '第三項→第四条第３項', '次条→第二条の二', '同条→第二条の二', '第二条→第二条', '第三条→第三条',
    ]);
    assert.deepStrictEqual(at('第三条　'), ['第二条→第二条']);
});

test('範囲で削除された条・附則・別表', () => {
    assert.deepStrictEqual(at('第八条'), ['第六条→第五条から第七条まで', '第四条第三項→第四条第３項', '附則第一項→附則第１項', '別表第一→別表第一']);
    assert.deepStrictEqual(at('２　前項及び'), ['前項→附則第１項', '第八条→第八条']);
    assert.deepStrictEqual(at('第一条　第二条の規定'), ['附則第二条→附則第二条']);
});

test('題名と続いた目次、表のセルの条番号を誤認しない', () => {
    const d = parse('試験の確保に関する法律目次\n第一章　総則（第一条）\n附則\n第一章　総則\n第一条　甲\n第五十九条\n裁判所\n第二条\n１　乙\n２　丙\n附　則\n第一条　丁'.split('\n'));
    assert.deepStrictEqual(d.main.articles.map(a => a.label), ['第一条', '第二条']);
    assert.strictEqual(d.main.articles[1].children.length, 2);
    assert.strictEqual(d.supplements.length, 1);
});

test('条番号の入力', () => {
    const go = s => { const n = lookup(doc, s); return n && nodeName(n); };
    assert.strictEqual(go('2'), '第二条');
    assert.strictEqual(go('2-2'), '第二条の二');
    assert.strictEqual(go('２条の２'), '第二条の二');
    assert.strictEqual(go('第二条第2項1号の2'), '第二条第２項第一号の二');
    assert.strictEqual(go('附則1項'), '附則第１項');
    assert.strictEqual(go('99'), null);
    assert.strictEqual(go('あ'), null);
});

test('色分け', async () => {
    const vt = require('vscode-textmate'), on = require('vscode-oniguruma');
    await on.loadWASM(fs.readFileSync(require.resolve('vscode-oniguruma/release/onig.wasm')).buffer);
    const file = path.join(__dirname, '../syntaxes/roppow.tmLanguage.json');
    const grammar = await new vt.Registry({
        onigLib: Promise.resolve({ createOnigScanner: p => new on.OnigScanner(p), createOnigString: s => new on.OnigString(s) }),
        loadGrammar: async () => vt.parseRawGrammar(fs.readFileSync(file, 'utf8'), file),
    }).loadGrammar('source.ts.hourei');
    const scopeOf = (line, text) => {
        const i = line.indexOf(text);
        const t = grammar.tokenizeLine(line, vt.INITIAL).tokens.find(t => t.startIndex <= i && i < t.endIndex);
        return t.scopes[t.scopes.length - 1].replace('.ts.hourei', '');
    };
    for (const l of ['リ　丙', '　一　甲', '2　前項', '２　前項', '（１）　細目', '②　前項', '三及び四　削除']) assert.strictEqual(scopeOf(l, l.trim()[0]), 'keyword.control', l);
    for (const l of ['第34条　甲', '第三十四条の二　甲', '第五条から第七条まで　削除']) assert.strictEqual(scopeOf(l, '第'), 'variable.other.object.property', l);
    assert.strictEqual(scopeOf('第一節　通則　その他', '第'), 'entity.name.function');
    assert.strictEqual(scopeOf('甲（乙「丙）丁」戊）己', '戊'), 'comment.line.double-slash');
    assert.strictEqual(scopeOf('甲（昭和４５）乙', '乙'), 'source');
    assert.strictEqual(scopeOf('甲（乙（１）丙）丁', '丙'), 'comment.line.double-slash');
    assert.strictEqual(scopeOf('甲（乙（丙）丁）', '丙'), 'constant.language');
});
