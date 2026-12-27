'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { findLawNum, toLines, sameMain, japaneseDate } = require('../src/egov');
const { Library, decode } = require('../src/library');

const S = t => ({ tag: 'Sentence', children: [t] });
const para = (num, t, attr = {}) => ({ tag: 'Paragraph', attr: { Num: num, ...attr }, children: [{ tag: 'ParagraphNum', children: num > 1 && !attr.OldNum ? [String.fromCharCode(0xff10 + num)] : [] }, { tag: 'ParagraphSentence', children: [S(t)] }] });
const law = body => ({ tag: 'Law', children: [{ tag: 'LawNum', children: ['昭和四十五年法律第四十八号'] }, { tag: 'LawBody', children: [
    { tag: 'LawTitle', children: ['試験法'] },
    { tag: 'MainProvision', children: [{ tag: 'Article', children: [{ tag: 'ArticleCaption', children: ['（目的）'] }, { tag: 'ArticleTitle', children: ['第一条'] }, para(1, body), para(2, '甲'), para(3, '乙', { OldNum: 'true' })] }] },
    { tag: 'SupplProvision', attr: { AmendLawNum: '令和八年法律第一号', Extract: 'true' }, children: [{ tag: 'SupplProvisionLabel', children: ['附　則'] }, para(1, '施行する。')] },
] }] });

test('法令番号の抽出', () => {
    const n = findLawNum;
    assert.strictEqual(n('著作権法（昭和四十五年法律第四十八号）\n未施行あり'), '昭和四十五年法律第四十八号');
    assert.strictEqual(n('消費者契約法\n（平成十二年五月十二日法律第六十一号）'), '平成十二年法律第六十一号');
    assert.strictEqual(n('法例（明治３１年６月２１日法律第１０号）'), '明治三十一年法律第十号');
    assert.strictEqual(n('\n昭和二十一年憲法\n日本国憲法'), '昭和二十一年憲法');
    assert.strictEqual(n('昭和三十五年通商産業省令第十三号'), '昭和三十五年通商産業省令第十三号');
    assert.strictEqual(n('平成元年法律第百二十号'), '平成元年法律第百二十号');
    assert.strictEqual(n('メモ\n平成十二年五月十二日の会議'), null);
});

test('条文への変換と比較', () => {
    assert.deepStrictEqual(toLines(law('本文')), ['昭和四十五年法律第四十八号', '試験法', '（目的）', '第一条　本文', '２　甲', '③　乙', '附　則　（令和八年法律第一号）　抄', '施行する。']);
    const file = '試験法\n\n（目的）\n第一条 　か゛く(C)\n２　甲\n③　乙\nCopyright © Digital Agency\n'.replace('か゛', 'か\u3099');
    assert.ok(sameMain(file, law('がく（ｃ）')));
    assert.ok(!sameMain(file, law('がくの（ｃ）')));
    assert.strictEqual(japaneseDate('2019-05-01'), '令和元年5月1日');
    assert.strictEqual(japaneseDate('2019-04-30'), '平成31年4月30日');
});

function setup(files) {
    const disk = new Map(Object.entries(files).map(([k, v]) => [`/r/${k}`, { buf: Buffer.isBuffer(v[0]) ? v[0] : Buffer.from(v[0]), mtime: v[1] }]));
    const fs = {
        list: async dir => {
            const seen = new Map();
            for (const k of disk.keys()) if (k.startsWith(dir + '/')) { const [name, ...rest] = k.slice(dir.length + 1).split('/'); seen.set(name, { name, dir: rest.length > 0 }); }
            return [...seen.values()];
        },
        read: async f => disk.get(f).buf, write: async (f, buf) => { disk.set(f, { buf, mtime: 9e12 }); },
        mtime: async f => disk.get(f).mtime, exists: async f => disk.has(f),
    };
    const srv = { body: '新', rev: 'R2', date: '2026-06-24', calls: 0 };
    const api = {
        findByNum: async n => (n === '昭和四十五年法律第四十八号' ? 'L1' : null),
        revisions: async () => ({ current: { law_revision_id: srv.rev, amendment_enforcement_date: srv.date, repeal_status: 'None' }, upcoming: [] }),
        law: async () => { srv.calls++; return { law_full_text: law(srv.body), revision_info: { law_revision_id: srv.rev, amendment_enforcement_date: srv.date } }; },
    };
    return { disk, srv, lib: new Library('/r', { fs, api, exclude: ['temp_*'] }) };
}
const T = Date.UTC(2024, 7, 11);
const old = '昭和四十五年法律第四十八号\r\n試験法\r\n（目的）\r\n第一条　旧\r\n２　甲\r\n③　乙\r\n';

test('確認・更新・旧版の保存', async () => {
    const { disk, srv, lib } = setup({ '試験法.RPW': [old, T], '他法/旧試験法.rpw': [old, T - 1e9], 'temp_1.rpw': [old, T], '旧版/x.rpw': [old, T], '.temp/y.rpw': [old, T], 'メモ.rpw': ['メモ', T], '法例.rpw': ['明治三十一年法律第十号', T] });
    const status = async () => Object.fromEntries((await lib.check()).map(e => [e.key, e.status]));
    assert.deepStrictEqual(await status(), { '試験法.RPW': 'stale', '他法/旧試験法.rpw': 'duplicate', 'メモ.rpw': 'unknown', '法例.rpw': 'notfound' });
    assert.strictEqual(srv.calls, 1);
    const e = (await lib.check()).find(x => x.key === '試験法.RPW');
    assert.strictEqual(srv.calls, 1, '2回目は本文を取得しない');

    assert.strictEqual(await lib.update(e), '/r/旧版/試験法_20240811保存.rpw');
    assert.strictEqual(disk.get('/r/旧版/試験法_20240811保存.rpw').buf.toString(), old);
    const now = disk.get('/r/試験法.RPW').buf.toString();
    assert.ok(now.startsWith('昭和四十五年法律第四十八号\r\n試験法\r\n令和8年6月24日　施行\r\n（目的）\r\n第一条　新\r\n'));
    assert.ok(!/[^\r]\n/.test(now));
    assert.strictEqual((await status())['試験法.RPW'], 'current');

    Object.assign(srv, { body: '新2', rev: 'R3', date: '2027-04-01' });
    const e2 = (await lib.check()).find(x => x.key === '試験法.RPW');
    assert.strictEqual(e2.status, 'stale');
    assert.strictEqual(await lib.update(e2), '/r/旧版/試験法_20260624施行.rpw');
});

test('確認後に変更されたファイルは更新しない', async () => {
    const { disk, lib } = setup({ '試験法.rpw': [old, T] });
    const [e] = await lib.check();
    disk.get('/r/試験法.rpw').buf = Buffer.from(old + '追記');
    await assert.rejects(lib.update(e), /変更されています/);
    assert.strictEqual(disk.get('/r/試験法.rpw').buf.toString(), old + '追記');
});

test('手作業で現行版に差し替えたファイル、対象外の設定', async () => {
    const { disk, lib } = setup({ '試験法.rpw': [old, T] });
    let [e] = await lib.check();
    await lib.setSkip(e, true);
    assert.strictEqual((await lib.check())[0].status, 'skipped');
    await lib.setSkip(e, false);
    assert.strictEqual((await lib.check())[0].status, 'stale');
    disk.get('/r/試験法.rpw').buf = Buffer.from(old.replace('旧', '新'));
    assert.strictEqual((await lib.check())[0].status, 'current');
});

test('Shift_JIS のファイルを読める', () => {
    assert.strictEqual(decode(Buffer.from([0x96, 0x40, 0x97, 0xdf])), '法令');
    assert.strictEqual(decode(Buffer.from('法令')), '法令');
    assert.strictEqual(path.basename('/r/a.rpw'), 'a.rpw');
});
