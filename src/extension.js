'use strict';
const vscode = require('vscode');
const { parse, ancestor, nodeName } = require('./parser');
const { findReferences, lookup } = require('./references');
const updates = require('./updates');

const SELECTOR = { language: 'roppow' };
const HOVER_LIMIT = 3000;
const cache = new Map();

function analyze(document) {
    const key = document.uri.toString();
    let entry = cache.get(key);
    if (!entry || entry.version !== document.version) {
        const lines = document.getText().split(/\r\n|\r|\n/);
        entry = { version: document.version, doc: parse(lines), refs: null };
        cache.set(key, entry);
    }
    return entry;
}

function references(document) {
    const entry = analyze(document);
    if (!entry.refs) entry.refs = findReferences(entry.doc);
    return entry.refs;
}

function referenceAt(document, position) {
    return references(document).find(r => r.line === position.line && r.start <= position.character && position.character < r.end);
}

const clip = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);
const lineText = (doc, n) => doc.lines[n.line].slice(n.textStart).trim();

function rangeOf(doc, from, to) {
    return new vscode.Range(from, 0, to, doc.lines[to].length);
}

// ---- アウトライン ----

const DEPTH = { 見出し: 5, 条: 10, 項: 20, 号: 30, すべて: 99 };

function toSymbols(doc, nodes, maxRank) {
    const out = [];
    for (const n of nodes) {
        if (n.rank > maxRank) continue;
        // 第一項しかない条では、項を省いて号を条の直下に置く
        if (n.implicit && n.parent.children.length === 1) {
            out.push(...toSymbols(doc, n.children, maxRank));
            continue;
        }
        const K = vscode.SymbolKind;
        const text = lineText(doc, n);
        let name, detail = '', kind;
        switch (n.type) {
            case 'article':
                name = n.label + (n.caption || '');
                detail = n.caption ? '' : clip(text, 30);
                kind = K.Function;
                break;
            case 'para':
                name = `${n.label}　${n.caption || clip(text, 30)}`;
                kind = K.Field;
                break;
            case 'item': case 'sub1':
                name = `${n.label}　${clip(text, 30)}`;
                kind = K.EnumMember;
                break;
            case 'sub2': case 'sub3':
                name = `（${n.label}）${clip(text, 30)}`;
                kind = K.EnumMember;
                break;
            default:
                name = n.label + (n.title ? '　' + n.title : '');
                kind = K.Class;
        }
        const symbol = new vscode.DocumentSymbol(name, detail, kind, rangeOf(doc, n.start, n.endLine), rangeOf(doc, n.line, n.line));
        symbol.children = toSymbols(doc, n.children, maxRank);
        out.push(symbol);
    }
    return out;
}

const symbolProvider = {
    provideDocumentSymbols(document) {
        const { doc } = analyze(document);
        const depth = vscode.workspace.getConfiguration('houreihighlight', document.uri).get('outlineDepth');
        return toSymbols(doc, doc.root.children, DEPTH[depth] || DEPTH.すべて);
    },
};

// ---- 折りたたみ ----

const foldingProvider = {
    provideFoldingRanges(document) {
        const { doc } = analyze(document);
        const out = [];
        const walk = n => {
            if (n.type !== 'root' && !n.implicit && n.endLine > n.line) out.push(new vscode.FoldingRange(n.line, n.endLine));
            n.children.forEach(walk);
        };
        walk(doc.root);
        return out;
    },
};

// ---- 参照先への移動とホバー ----

const definitionProvider = {
    provideDefinition(document, position) {
        const ref = referenceAt(document, position);
        if (!ref) return null;
        const { doc } = analyze(document);
        return ref.targets.map(n => ({
            originSelectionRange: new vscode.Range(ref.line, ref.start, ref.line, ref.end),
            targetUri: document.uri,
            targetRange: rangeOf(doc, n.start, n.endLine),
            targetSelectionRange: rangeOf(doc, n.line, n.line),
        }));
    },
};

function excerpt(doc, node) {
    const out = [];
    const article = ancestor(node, 'article');
    if (article && article.caption) out.push(article.caption);
    // 号やイロハを引用しているときは、柱書も添える
    for (let p = node.parent; p && ['para', 'item', 'sub1', 'sub2'].includes(p.type); p = p.parent) {
        out.splice(article && article.caption ? 1 : 0, 0, doc.lines[p.line]);
    }
    if (node.type !== 'article' && node.caption) out.push(node.caption);
    out.push(...doc.lines.slice(node.line, node.endLine + 1).filter(l => l.trim()));
    // 第一項だけを引用しているときは次の項を含めない（endLine は項ごとに区切られている）
    return out.join('\n');
}

const hoverProvider = {
    provideHover(document, position) {
        const ref = referenceAt(document, position);
        if (!ref) return null;
        const { doc } = analyze(document);
        const md = new vscode.MarkdownString();
        let rest = HOVER_LIMIT;
        for (const n of ref.targets) {
            if (rest <= 0) { md.appendMarkdown('\n\n（以下省略）'); break; }
            const text = excerpt(doc, n);
            md.appendMarkdown(`**${nodeName(n)}**${ref.guessed ? '（「同」の指す先は推定）' : ''}\n`);
            md.appendCodeblock(clip(text, rest), 'roppow');
            rest -= text.length;
        }
        return new vscode.Hover(md, new vscode.Range(ref.line, ref.start, ref.line, ref.end));
    },
};

// ---- 条番号を指定して移動 ----

async function goToArticle() {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'roppow') {
        vscode.window.showInformationMessage('法令テキスト（.rpw）を開いてから実行してください。');
        return;
    }
    const find = value => lookup(analyze(editor.document).doc, value);
    const value = await vscode.window.showInputBox({
        prompt: '移動先の条番号',
        placeHolder: '例: 34　34の2　34条1項2号　附則3条',
        validateInput: v => (v.trim() && !find(v) ? '該当する条が見つかりません' : null),
    });
    const node = value && find(value);
    if (!node) return;
    const pos = new vscode.Position(node.line, 0);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(node.start, 0, node.line, 0), vscode.TextEditorRevealType.AtTop);
}

function activate(context) {
    updates.activate(context);
    context.subscriptions.push(
        vscode.languages.registerDocumentSymbolProvider(SELECTOR, symbolProvider, { label: '法令' }),
        vscode.languages.registerFoldingRangeProvider(SELECTOR, foldingProvider),
        vscode.languages.registerDefinitionProvider(SELECTOR, definitionProvider),
        vscode.languages.registerHoverProvider(SELECTOR, hoverProvider),
        vscode.commands.registerCommand('houreihighlight.goToArticle', goToArticle),
        vscode.workspace.onDidCloseTextDocument(d => cache.delete(d.uri.toString())),
    );
}

module.exports = { activate, deactivate() {} };
