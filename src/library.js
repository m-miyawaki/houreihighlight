'use strict';
// 法令フォルダの管理：改正の有無の確認と更新（VS Code に依存しない）

const crypto = require('crypto');
const path = require('path');
const { findLawNum, sameMain, toFileText } = require('./egov');

const STATE_FILE = '.hourei.json';
const ARCHIVE = '旧版';

const hash = buf => crypto.createHash('sha1').update(buf).digest('hex');

/** UTF-8 として読めなければ Shift_JIS とみなす */
function decode(buf) {
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
        return new TextDecoder('shift_jis').decode(buf);
    }
}

const stamp = ms => {
    const d = new Date(ms);
    return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
};

const toRegExp = glob => new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');

async function mapLimit(list, limit, fn) {
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, list.length) }, async () => {
        while (next < list.length) await fn(list[next++]);
    }));
}

class Library {
    /**
     * fs: { list(dir) -> [{name, dir}], read(file) -> Buffer, write(file, Buffer), mtime(file), exists(file) }
     */
    constructor(root, { fs, api, exclude = [] }) {
        Object.assign(this, { root, fs, api, exclude: exclude.map(toRegExp) });
    }

    async loadState() {
        const file = path.join(this.root, STATE_FILE);
        if (!(await this.fs.exists(file))) return { files: {} };
        const s = JSON.parse((await this.fs.read(file)).toString('utf8'));
        return { ...s, files: s.files || {} };
    }

    /** 他のパソコンでの更新を消さないよう、書く直前に読み直して該当のファイルの分だけ変える */
    async patchState(changes) {
        const state = await this.loadState();
        for (const [key, value] of Object.entries(changes)) state.files[key] = { ...state.files[key], ...value };
        await this.fs.write(path.join(this.root, STATE_FILE), Buffer.from(JSON.stringify(state, null, 2) + '\n'));
    }

    key(file) {
        return path.relative(this.root, file).split(path.sep).join('/').normalize('NFC');
    }

    async files(dir = this.root) {
        const out = [];
        for (const e of await this.fs.list(dir)) {
            const name = e.name.normalize('NFC');
            if (name.startsWith('.')) continue;
            const full = path.join(dir, e.name);
            if (e.dir) {
                if (name !== ARCHIVE) out.push(...await this.files(full));
            } else if (/\.rpw$/i.test(name) && !this.exclude.some(r => r.test(name))) {
                out.push(full);
            }
        }
        return out;
    }

    /**
     * 全ファイルを確認する。各項目の status:
     *   stale 改正あり / current 最新 / skipped 対象外 / duplicate 同じ法令の古い方 /
     *   unknown 法令番号なし / notfound e-Gov にない・廃止 / error 通信エラー
     */
    async check(onProgress = () => {}) {
        const state = await this.loadState();
        const entries = [];
        for (const file of await this.files()) {
            const buf = await this.fs.read(file);
            const key = this.key(file);
            const saved = state.files[key] || {};
            entries.push({
                file, key, saved, hash: hash(buf), content: decode(buf), mtime: await this.fs.mtime(file),
                name: path.basename(key).replace(/\.rpw$/i, ''), upcoming: [],
            });
        }
        const newest = new Map();
        for (const e of entries) {
            e.num = findLawNum(e.content);
            if (e.saved.skip) e.status = 'skipped';
            else if (!e.num) e.status = 'unknown';
            else if (!newest.has(e.num) || newest.get(e.num).mtime < e.mtime) newest.set(e.num, e);
        }
        for (const e of entries) if (!e.status && newest.get(e.num) !== e) { e.status = 'duplicate'; e.newer = newest.get(e.num).name; }

        const targets = entries.filter(e => !e.status);
        const changes = {};
        let done = 0;
        await mapLimit(targets, 3, async e => {
            try {
                await this.checkOne(e, changes);
            } catch (err) {
                e.status = 'error';
                e.error = err;
            }
            onProgress(++done, targets.length, e);
        });
        if (Object.keys(changes).length) await this.patchState(changes);
        return entries;
    }

    async checkOne(e, changes) {
        e.lawId = (e.saved.num === e.num && e.saved.lawId) || await this.api.findByNum(e.num);
        if (!e.lawId) { e.status = 'notfound'; return; }
        const { current, upcoming } = await this.api.revisions(e.lawId);
        if (!current || current.repeal_status !== 'None') { e.status = 'notfound'; return; }
        e.current = current;
        e.upcoming = upcoming;
        const known = e.saved.hash === e.hash;
        if (known && e.saved.revision) {
            e.status = e.saved.revision === current.law_revision_id ? 'current' : 'stale';
        } else if (known && e.saved.differsFrom === current.law_revision_id) {
            e.status = 'stale';
        } else {
            // 初めて見るファイル、または手作業で書き換えられたファイルは、本則を現行版と比べる
            const data = await this.api.law(current.law_revision_id);
            const same = sameMain(e.content, data.law_full_text);
            e.status = same ? 'current' : 'stale';
            changes[e.key] = {
                num: e.num, lawId: e.lawId, hash: e.hash,
                revision: same ? current.law_revision_id : undefined,
                enforced: same ? current.amendment_enforcement_date : undefined,
                differsFrom: same ? undefined : current.law_revision_id,
            };
            e.saved = { ...e.saved, ...changes[e.key] };
        }
    }

    async setSkip(e, skip) {
        await this.patchState({ [e.key]: { skip: skip || undefined } });
    }

    async unusedName(base, ext) {
        for (let i = 1; ; i++) {
            const file = path.join(this.root, ARCHIVE, base + (i > 1 ? `_${i}` : '') + ext);
            if (!(await this.fs.exists(file))) return file;
        }
    }

    /** 元のファイルを「旧版」に保存してから、現行版で書き換える。戻り値は旧版のパス */
    async update(e) {
        const data = await this.api.law(e.current.law_revision_id);
        let text = toFileText(data);
        const old = await this.fs.read(e.file);
        if (hash(old) !== e.hash) throw new Error(`「${e.name}」は確認後に変更されています。もう一度確認してください。`);
        if (e.content.includes('\r\n')) text = text.replace(/\n/g, '\r\n');
        const label = e.saved.enforced ? `${e.saved.enforced.replace(/-/g, '')}施行` : `${stamp(e.mtime)}保存`;
        const archived = await this.unusedName(`${e.name}_${label}`, '.rpw');
        await this.fs.write(archived, old);
        if (hash(await this.fs.read(archived)) !== e.hash) throw new Error('旧版を保存できませんでした');
        await this.save(e.file, text, { num: e.num, lawId: e.lawId, revision: data.revision_info });
        e.status = 'current';
        return archived;
    }

    async save(file, text, { num, lawId, revision }) {
        const buf = Buffer.from(text, 'utf8');
        await this.fs.write(file, buf);
        await this.patchState({
            [this.key(file)]: { num, lawId, hash: hash(buf), revision: revision.law_revision_id, enforced: revision.amendment_enforcement_date, differsFrom: undefined },
        });
    }
}

module.exports = { Library, decode, ARCHIVE };
