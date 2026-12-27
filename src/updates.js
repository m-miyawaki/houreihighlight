'use strict';
// 改正の確認・更新・取得の画面まわり

const vscode = require('vscode');
const os = require('os');
const path = require('path');
const { api, toFileText, toLines } = require('./egov');
const { Library, ARCHIVE } = require('./library');

const SCHEME = 'hourei-egov';
const uri = file => vscode.Uri.file(file);
const wfs = vscode.workspace.fs;

const fs = {
    list: async dir => (await wfs.readDirectory(uri(dir))).map(([name, type]) => ({ name, dir: !!(type & vscode.FileType.Directory) })),
    read: async file => Buffer.from(await wfs.readFile(uri(file))),
    write: async (file, buf) => {
        await wfs.createDirectory(uri(path.dirname(file)));
        await wfs.writeFile(uri(file), buf);
    },
    mtime: async file => (await wfs.stat(uri(file))).mtime,
    exists: async file => { try { await wfs.stat(uri(file)); return true; } catch { return false; } },
};

const config = () => vscode.workspace.getConfiguration('houreihighlight');
const showDate = iso => { const [y, m, d] = iso.split('-').map(Number); return `${y}年${m}月${d}日`; };
const names = list => list.slice(0, 3).map(e => `「${e.name}」`).join('') + (list.length > 3 ? `ほか${list.length - 3}件` : '');
const fail = err => vscode.window.showErrorMessage(`法令: ${err.message || err}`);
const guard = fn => async (...args) => { try { return await fn(...args); } catch (err) { fail(err); } };

const virtual = new Map();
let context;
let running = null;

function folder() {
    const value = config().get('lawFolder');
    return value ? value.replace(/^~(?=$|[\\/])/, os.homedir()) : '';
}

const library = () => new Library(folder(), { fs, api, exclude: config().get('excludeFiles') });

async function chooseFolder(start) {
    const picked = await vscode.window.showOpenDialog({
        canSelectFolders: true, canSelectFiles: false, openLabel: '法令フォルダにする',
        title: '法令ファイル（.rpw）を保存しているフォルダを選んでください', defaultUri: start && uri(start),
    });
    if (!picked || !picked.length) return false;
    await setFolder(picked[0].fsPath);
    return true;
}

async function setFolder(dir) {
    const home = os.homedir();
    await config().update('lawFolder', dir.startsWith(home + path.sep) ? '~' + dir.slice(home.length) : dir, vscode.ConfigurationTarget.Global);
}

async function requireFolder() {
    return !!folder() || chooseFolder();
}

function check(location) {
    if (!running) {
        running = vscode.window.withProgress({ location, title: '法令: e-Govで改正を確認しています' }, progress =>
            library().check((n, total, e) => progress.report({ message: `${n}/${total} ${e.name}`, increment: 100 / total })),
        ).finally(() => { running = null; });
    }
    return running;
}

// ---- 自動確認 ----

async function autoCheck(document) {
    if (!config().get('checkUpdates') || document.languageId !== 'roppow' || document.uri.scheme !== 'file') return;
    if (!folder()) return offerFolder(document);
    const today = new Date().toDateString();
    if (context.globalState.get('lastCheck') === today) return;
    await context.globalState.update('lastCheck', today);
    let entries;
    try {
        entries = await check(vscode.ProgressLocation.Window);
    } catch {
        await context.globalState.update('lastCheck', undefined);
        return;
    }
    // 通信できなかったときは、次に開いたときにもう一度確認する
    const errors = entries.filter(e => e.status === 'error');
    if (errors.length) await context.globalState.update('lastCheck', undefined);
    const stale = entries.filter(e => e.status === 'stale');
    if (!stale.length) return;
    const answer = await vscode.window.showInformationMessage(`${names(stale)}が、現行の条文と異なります。`, '一覧を見る', 'すべて更新', 'あとで');
    if (answer === '一覧を見る') await showList(entries);
    if (answer === 'すべて更新') await updateAll(stale);
}

let offered = false;
async function offerFolder(document) {
    if (offered || context.globalState.get('noFolder')) return;
    offered = true;
    const ws = vscode.workspace.getWorkspaceFolder(document.uri);
    const dir = ws ? ws.uri.fsPath : path.dirname(document.uri.fsPath);
    const answer = await vscode.window.showInformationMessage(
        `「${path.basename(dir)}」フォルダの法令ファイルについて、改正の有無をe-Govで1日1回確認しますか？`, '確認する', '別のフォルダを選ぶ', '使わない');
    if (answer === '使わない') await context.globalState.update('noFolder', true);
    if (answer === '確認する') await setFolder(dir);
    if (answer === '確認する' || (answer === '別のフォルダを選ぶ' && await chooseFolder(dir))) await autoCheck(document);
}

// ---- 一覧 ----

const STATUS = {
    stale: ['$(warning)', '現行の条文と異なります'],
    error: ['$(error)', '確認できませんでした'],
    current: ['$(check)', '最新'],
    skipped: ['$(circle-slash)', '確認の対象外（設定済み）'],
    duplicate: ['$(files)', '同じ法令の古いファイル'],
    notfound: ['$(question)', 'e-Govの現行法令にありません'],
    unknown: ['$(question)', '法令番号が見つかりません'],
};

function describe(e) {
    const next = e.upcoming[0];
    return [
        e.status === 'duplicate' ? `「${e.newer}」と同じ法令の古いファイル` : STATUS[e.status][1],
        e.current && `現行版は${showDate(e.current.amendment_enforcement_date)}施行`,
        next && `次の改正 ${showDate(next.amendment_enforcement_date)}${next.amendment_enforcement_comment ? '（目安）' : ''}`,
        e.error && e.error.message,
    ].filter(Boolean).join('　');
}

async function showList(entries) {
    const order = Object.keys(STATUS);
    const sorted = [...entries].sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || a.key.localeCompare(b.key, 'ja'));
    const stale = sorted.filter(e => e.status === 'stale');
    const items = sorted.map(e => ({ label: `${STATUS[e.status][0]} ${e.name}`, description: path.dirname(e.key) === '.' ? '' : path.dirname(e.key), detail: describe(e), entry: e }));
    if (stale.length > 1) items.unshift({ label: `$(sync) ${stale.length}件をすべて現行版に更新`, detail: `今のファイルは「${ARCHIVE}」フォルダに残します`, all: true });
    const picked = await vscode.window.showQuickPick(items, { title: `法令ファイルの状況（${entries.length}件）`, placeHolder: '法令を選ぶと、差分の表示や更新ができます', matchOnDescription: true, matchOnDetail: true });
    if (!picked) return;
    if (picked.all) return updateAll(stale);
    await showActions(picked.entry);
}

async function showActions(e) {
    const actions = [];
    if (e.status === 'stale') {
        actions.push({ label: '$(diff) 現行版との違いを見る', run: () => diffCurrent(e) });
        actions.push({ label: '$(sync) 現行版に更新', detail: `今のファイルは「${ARCHIVE}」フォルダに残します`, run: () => updateAll([e], false) });
    }
    if (e.status === 'current') {
        actions.push({ label: '$(sync) e-Govの条文で保存し直す', detail: `附則の抜けや余分な改行があるとき。今のファイルは「${ARCHIVE}」フォルダに残します`, run: () => updateAll([e], false) });
    }
    for (const v of e.upcoming) {
        actions.push({
            label: `$(clock) 現行版と、${showDate(v.amendment_enforcement_date)}施行版の違いを見る`,
            detail: [v.amendment_law_title, v.amendment_law_num && `（${v.amendment_law_num}）`, v.amendment_enforcement_comment].filter(Boolean).join(''),
            run: () => diffUpcoming(e, v),
        });
    }
    actions.push({ label: '$(go-to-file) ファイルを開く', run: async () => vscode.window.showTextDocument(uri(e.file)) });
    if (e.lawId) actions.push({ label: '$(link-external) e-Govで開く', run: () => vscode.env.openExternal(vscode.Uri.parse(`https://laws.e-gov.go.jp/law/${e.lawId}`)) });
    if (e.status === 'skipped') actions.push({ label: '$(eye) 確認の対象に戻す', run: () => library().setSkip(e, false) });
    else actions.push({ label: '$(circle-slash) このファイルは確認しない', detail: '旧版をわざと残している場合など', run: () => library().setSkip(e, true) });
    const picked = await vscode.window.showQuickPick(actions, { title: e.name });
    if (picked) await picked.run();
}

// ---- 差分 ----

function virtualDoc(name, content) {
    const u = vscode.Uri.from({ scheme: SCHEME, path: `/${name}.rpw` });
    virtual.set(u.toString(), content);
    changed.fire(u);
    return u;
}

const changed = new vscode.EventEmitter();
const loading = fn => vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: '法令: e-Govから取得しています' }, fn);

async function diffCurrent(e) {
    const data = await loading(() => api.law(e.current.law_revision_id));
    // 空白や文字の合成形式だけの違いは、差分に出さない
    const mine = e.content.normalize('NFC').split(/\r\n|\r|\n/).map(l => l.trim()).filter(Boolean).join('\n') + '\n';
    const date = e.current.amendment_enforcement_date;
    await vscode.commands.executeCommand('vscode.diff', virtualDoc(`${e.name}（手元）`, mine), virtualDoc(`${e.name}（${date}施行）`, toFileText(data)), `${e.name}: 手元のファイル ↔ 現行版（${showDate(date)}施行）`);
    const answer = await vscode.window.showInformationMessage(`「${e.name}」を現行版に更新しますか？`, '更新する', 'このファイルは確認しない');
    if (answer === '更新する') await updateAll([e], false);
    if (answer === 'このファイルは確認しない') await library().setSkip(e, true);
}

async function diffUpcoming(e, v) {
    const [now, next] = await loading(() => Promise.all([api.law(e.current.law_revision_id), api.law(v.law_revision_id)]));
    const doc = d => virtualDoc(`${e.name}（${d.revision_info.amendment_enforcement_date}施行_${d.revision_info.law_revision_id.split('_').pop()}）`, toLines(d.law_full_text).join('\n') + '\n');
    await vscode.commands.executeCommand('vscode.diff', doc(now), doc(next), `${e.name}: 現行版 ↔ ${showDate(v.amendment_enforcement_date)}施行版`);
}

// ---- 更新 ----

async function updateAll(list, confirm = true) {
    if (confirm) {
        const answer = await vscode.window.showWarningMessage(`${list.length}件の法令ファイルを現行版に更新します。`, { modal: true, detail: `${list.map(e => e.name).join('、')}\n\n今のファイルは「${ARCHIVE}」フォルダに残します。` }, '更新する');
        if (answer !== '更新する') return;
    }
    const lib = library();
    const errors = [];
    let count = 0;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: '法令: 現行版に更新しています' }, async progress => {
        for (const e of list) {
            progress.report({ message: e.name, increment: 100 / list.length });
            try {
                const open = vscode.workspace.textDocuments.find(d => d.uri.scheme === 'file' && d.uri.fsPath.normalize('NFC') === e.file.normalize('NFC'));
                if (open && open.isDirty) throw new Error('保存していない変更があります');
                await lib.update(e);
                count++;
            } catch (err) {
                errors.push(`${e.name}: ${err.message}`);
            }
        }
    });
    if (count) vscode.window.showInformationMessage(`${count}件を現行版に更新しました。更新前のファイルは「${ARCHIVE}」フォルダにあります。`);
    if (errors.length) fail(`更新できなかったファイルがあります（${errors.join('、')}）`);
}

// ---- 新しい法令の取得 ----

async function download() {
    if (!(await requireFolder())) return;
    const title = await vscode.window.showInputBox({ prompt: 'e-Govから取得する法令の名称（一部でも可）', placeHolder: '例: 著作権法施行令' });
    if (!title || !title.trim()) return;
    const q = title.trim();
    const laws = await loading(() => api.search(q));
    if (!laws.length) return void vscode.window.showInformationMessage(`「${q}」を名称に含む法令は見つかりませんでした。略称ではなく、正式な名称で検索してください。`);
    laws.sort((a, b) => (b.title === q) - (a.title === q) || a.title.length - b.title.length);
    const law = await vscode.window.showQuickPick(laws.map(l => ({ label: l.title, description: l.num, ...l })), { title: `「${q}」の検索結果`, matchOnDescription: true });
    if (!law) return;

    const lib = library();
    const subs = (await fs.list(folder())).filter(e => e.dir && !e.name.startsWith('.') && e.name.normalize('NFC') !== ARCHIVE);
    let dir = folder();
    if (subs.length) {
        const where = await vscode.window.showQuickPick([{ label: path.basename(dir), dir }, ...subs.map(s => ({ label: `${path.basename(dir)}/${s.name}`, dir: path.join(dir, s.name) }))], { title: '保存先のフォルダ' });
        if (!where) return;
        dir = where.dir;
    }
    // ファイル名の上限（255バイト）を超えないようにする
    const file = path.join(dir, `${law.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 70)}.rpw`);
    if (await fs.exists(file)) {
        vscode.window.showInformationMessage(`「${law.title}」はすでにあります。`);
    } else {
        await loading(async () => {
            const { current } = await api.revisions(law.lawId);
            if (!current) throw new Error('現行の条文がありません（廃止された法令の可能性があります）');
            const data = await api.law(current.law_revision_id);
            await lib.save(file, toFileText(data), { num: law.num, lawId: law.lawId, revision: data.revision_info });
        });
    }
    await vscode.window.showTextDocument(uri(file));
}

function activate(ctx) {
    context = ctx;
    ctx.subscriptions.push(
        changed,
        vscode.workspace.registerTextDocumentContentProvider(SCHEME, { onDidChange: changed.event, provideTextDocumentContent: u => virtual.get(u.toString()) || '' }),
        vscode.workspace.onDidCloseTextDocument(d => virtual.delete(d.uri.toString())),
        vscode.commands.registerCommand('houreihighlight.checkUpdates', guard(async () => {
            if (await requireFolder()) await showList(await check(vscode.ProgressLocation.Notification));
        })),
        vscode.commands.registerCommand('houreihighlight.download', guard(download)),
        vscode.commands.registerCommand('houreihighlight.chooseFolder', guard(() => chooseFolder(folder()))),
        vscode.workspace.onDidOpenTextDocument(guard(autoCheck)),
    );
    const open = vscode.workspace.textDocuments.find(d => d.languageId === 'roppow' && d.uri.scheme === 'file');
    if (open) guard(autoCheck)(open);
}

module.exports = { activate };
