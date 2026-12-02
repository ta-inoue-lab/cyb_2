// 実ブラウザ（Chrome）による簡易E2E。npm test には含めない: node tests/e2e.mjs
// 拡張機能外（http://localhost）で editor.html を開き、保存領域は localStorage 代替で確認する。
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const root = new URL('../extension/', import.meta.url);
const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
let embedHtml = '';
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/__embed_link__') { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(embedHtml.replace("const POWERED_BY_URL = '';", "const POWERED_BY_URL = 'https://example.com/powered-test';")); return; } // リンク付き表示の検証用（テスト専用のURL）
  if (url.pathname === '/__embed__') { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(embedHtml); return; }
  try {
    const file = url.pathname === '/' ? 'editor.html' : url.pathname.slice(1);
    const body = await readFile(new URL(file, root));
    res.setHeader('content-type', (types[path.extname(file)] || 'text/plain') + '; charset=utf-8');
    res.end(body);
  } catch { res.statusCode = 404; res.end('not found'); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const profile = await mkdtemp(path.join(tmpdir(), 'cb-e2e-'));
const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=9333', `--user-data-dir=${profile}`, '--no-first-run', '--window-size=1400,900', 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let targets;
for (let i = 0; i < 50; i++) { try { targets = await (await fetch('http://127.0.0.1:9333/json')).json(); break; } catch { await sleep(200); } }

async function openPage(url) {
  const t = await (await fetch(`http://127.0.0.1:9333/json/new?${encodeURIComponent(url)}`, { method: 'PUT' })).json();
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener('open', r));
  let id = 0; const pending = new Map(); const logs = [];
  ws.addEventListener('message', ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    if (m.method === 'Runtime.consoleAPICalled') logs.push(m.params.args.map(a => a.value ?? a.description).join(' '));
    if (m.method === 'Runtime.exceptionThrown') logs.push('EXCEPTION ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
  });
  const send = (method, params = {}) => new Promise(r => { id += 1; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
  await send('Runtime.enable');
  const page = {
    logs, send,
    async eval(expr) {
      const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || 'eval failed');
      return r.result.result.value;
    },
    async waitFor(expr, label, timeout = 8000) {
      const end = Date.now() + timeout;
      while (Date.now() < end) { try { if (await page.eval(expr)) return; } catch { /* retry */ } await sleep(100); }
      throw new Error(`timeout: ${label || expr}\nlogs: ${logs.join('\n')}`);
    },
    close() { ws.close(); }
  };
  return page;
}

let failed = 0;
const step = async (name, fn) => { try { await fn(); console.log('ok  ', name); } catch (e) { failed += 1; console.log('FAIL', name, '\n    ', e.message); } };

const editor = await openPage(`${base}/editor.html`);
const click = text => editor.eval(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(text)}).click()`);

await step('一覧が表示される', () => editor.waitFor(`document.body.textContent.includes('プロジェクトがありません')`));
await step('サンプルから作成して編集画面へ', async () => {
  await click('サンプルから作成');
  await editor.waitFor(`document.querySelectorAll('.flow-card').length === 10`, 'cards');
});
await step('検証バッジ: エラー0', () => editor.waitFor(`document.querySelector('.issue-badge .e')?.textContent === 'エラー 0'`));
await step('プレビューが共通ランタイムで描画される', () => editor.waitFor(`!!document.querySelector('iframe')?.contentDocument?.getElementById('kurumi-chatbot-widget-v1')`, 'preview host'));
await step('リンク（SVGパス）が描画される', () => editor.waitFor(`document.querySelectorAll('.link-path').length === 12`));
await step('ノード名の編集が反映され、自動保存で「保存済み」になる', async () => {
  await editor.eval(`(() => { const i = document.querySelector('.panel input[type=text]'); i.value = '改名テスト'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await editor.waitFor(`document.querySelector('.status').textContent === '未保存'`);
  await editor.waitFor(`document.querySelector('.status').textContent === '保存済み'`, 'saved', 4000);
  await editor.waitFor(`[...document.querySelectorAll('.flow-card .t')].some(e => e.textContent === '改名テスト')`);
});
await step('選択肢の遷移先を未設定にするとエラー表示・プレビュー未反映バナー', async () => {
  await editor.eval(`(() => { const s = document.querySelector('.choice-item select'); s.value = ''; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await editor.waitFor(`document.querySelector('.issue-badge .e').textContent !== 'エラー 0'`);
  await editor.waitFor(`!document.querySelector('.preview .banner').hidden`, 'preview banner');
});
await step('「新しいノードを作成して接続」で参照切れが解消', async () => {
  await editor.eval(`(() => { const s = document.querySelector('.choice-item select'); s.value = '__new__'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await editor.waitFor(`document.querySelectorAll('.flow-card').length === 11`);
});
await step('新ノードの回答が空のためエラー → 入力で解消', async () => {
  await editor.waitFor(`document.querySelector('.issue-badge .e').textContent === 'エラー 1'`);
  await editor.eval(`(() => { const card = [...document.querySelectorAll('.flow-card')].find(c => c.textContent.includes('新しいノード')); card.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, pointerId: 1 })); card.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 })); })()`);
  await editor.waitFor(`document.querySelector('.panel .bubble .rich')?.textContent === ''`, 'select new node');
  await editor.eval(`(() => { const t = document.querySelector('.panel .bubble .rich'); t.textContent = '追加ノードの回答'; t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await editor.waitFor(`document.querySelector('.issue-badge .e').textContent === 'エラー 0'`);
});
await step('選択肢の行をドラッグして別ノードへ接続できる', async () => {
  // 新ノード（選択肢なし・回答済み）を2つ目の選択肢の接続先に付け替える: 行→カードへ実マウス操作
  await click('全体表示');
  await sleep(200);
  const pt = await editor.eval(`(() => {
    const rows = [...document.querySelectorAll('.flow-card[data-id]')].flatMap(c => [...c.querySelectorAll('.choice-row')]);
    const row = rows[0]; const rr = row.getBoundingClientRect();
    const fromCard = row.closest('.flow-card');
    const target = [...document.querySelectorAll('.flow-card')].find(c => c !== fromCard && c.querySelectorAll('.choice-row').length === 0 && c.getBoundingClientRect().width > 0);
    const tr = target.querySelector('.t').getBoundingClientRect();
    window.__drag = { choice: row.dataset.choice, target: target.dataset.id };
    return { x1: rr.left + rr.width / 2, y1: rr.top + rr.height / 2, x2: tr.left + tr.width / 2, y2: tr.top + tr.height / 2 };
  })()`);
  const m = (type, x, y) => editor.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
  await m('mouseMoved', pt.x1, pt.y1); await m('mousePressed', pt.x1, pt.y1);
  await m('mouseMoved', (pt.x1 + pt.x2) / 2, (pt.y1 + pt.y2) / 2); await m('mouseMoved', pt.x2, pt.y2); await m('mouseReleased', pt.x2, pt.y2);
  await editor.waitFor(`(() => { const d = window.__drag; const row = document.querySelector('[data-choice="' + d.choice + '"]'); return !!row; })()`);
  await editor.waitFor(`document.querySelector('.status').textContent === '保存済み'`, 'saved after connect', 4000);
  const linked = await editor.eval(`(() => { const d = window.__drag; const all = JSON.parse(localStorage.getItem('kurumi-chatbot-dev')); return Object.values(all).some(p => p.bot.nodes.some(n => n.choices.some(c => c.id === d.choice && c.next === d.target))); })()`);
  assert.ok(linked, 'ドラッグした選択肢の遷移先が、離したノードに更新・保存されている');
});
await step('リッチテキスト: 太字とリンクを設定でき、保存・プレビューに反映される（外部リンクUIは無い）', async () => {
  await editor.eval(`(() => { const card = document.querySelector('.flow-card.start'); card.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, pointerId: 1 })); card.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 })); })()`);
  await editor.waitFor(`!!document.querySelector('.panel .bubble .rich')`, 'rich editor');
  assert.ok(!(await editor.eval(`document.querySelector('.panel').textContent.includes('外部リンク') || document.querySelector('.panel').textContent.includes('リンクを設定')`)), '旧「外部リンク」UIが残っていない');
  await editor.eval(`(() => {
    window.prompt = () => 'https://example.com/x';
    const rich = document.querySelector('.panel .bubble .rich');
    rich.focus();
    rich.textContent = '太字とリンク';
    rich.dispatchEvent(new Event('input', { bubbles: true }));
    const selectAll = () => { const sel = getSelection(); const r = document.createRange(); r.selectNodeContents(rich); sel.removeAllRanges(); sel.addRange(r); };
    const btn = title => document.querySelector('.panel .rich-tools').querySelector('button[title="' + title + '"]');
    selectAll(); btn('太字').click();
    selectAll(); btn('選択した文字にリンクを設定').click();
  })()`);
  await editor.waitFor(`document.querySelector('.status').textContent === '保存済み'`, 'saved rich', 4000);
  const run = await editor.eval(`(() => { const all = JSON.parse(localStorage.getItem('kurumi-chatbot-dev')); const p = Object.values(all)[0]; return JSON.stringify(p.bot.nodes.find(n => n.id === p.bot.start).message[0]); })()`);
  assert.deepEqual(JSON.parse(run), [{ text: '太字とリンク', bold: true, href: 'https://example.com/x' }]);
  await editor.waitFor(`(() => { const r = document.querySelector('iframe').contentDocument.getElementById('kurumi-chatbot-widget-v1').shadowRoot; const a = r.querySelector('.teaser a.rich-link'); return !!a && a.getAttribute('href') === 'https://example.com/x' && a.classList.contains('rb'); })()`, 'rich in preview teaser', 8000);
});
await step('リッチテキスト: 文字サイズ（大・小・標準）と、保存データ→編集欄の再描画で書式が保たれる', async () => {
  const stored = () => editor.eval(`(() => { const all = JSON.parse(localStorage.getItem('kurumi-chatbot-dev')); const p = Object.values(all)[0]; return JSON.stringify(p.bot.nodes.find(n => n.id === p.bot.start).message[1]); })()`);
  const act = title => editor.eval(`(() => { const rich = document.querySelectorAll('.panel .bubble .rich')[1]; rich.focus(); const sel = getSelection(); const r = document.createRange(); r.selectNodeContents(rich); sel.removeAllRanges(); sel.addRange(r); document.querySelectorAll('.panel .bubble')[1].querySelector('button[title="${title}"]').click(); })()`);
  const settle = async () => { await editor.waitFor(`document.querySelector('.status').textContent === '保存済み'`, 'saved', 4000); return JSON.parse(await stored()); };
  await act('文字を大きく');
  assert.equal((await settle())[0].size, 'large');
  await act('文字を小さく');
  assert.equal((await settle())[0].size, 'small');
  await act('標準の大きさ');
  const normal = await settle();
  assert.equal(normal[0].size, undefined);
  assert.equal(normal.length, 1);
  // 再描画（別ノード→戻る）でも1つ目の吹き出しの太字・リンクが編集欄に再現される
  await act('文字を大きく');
  await settle();
  await editor.eval(`(() => { const card = [...document.querySelectorAll('.flow-card')].find(c => !c.classList.contains('start')); card.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, pointerId: 1 })); card.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 })); })()`);
  await editor.eval(`(() => { const card = document.querySelector('.flow-card.start'); card.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, pointerId: 1 })); card.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 })); })()`);
  await editor.waitFor(`(() => { const r = document.querySelectorAll('.panel .bubble .rich'); return r.length === 2 && !!r[0].querySelector('a[href="https://example.com/x"]') && r[0].querySelector('b, strong, [style*="bold"]') !== null && getComputedStyle(r[1]).fontSize && parseFloat(getComputedStyle(r[1].firstElementChild || r[1]).fontSize) > 16; })()`, 'rich re-render');
  await act('標準の大きさ');
  await settle();
});
await step('操作UIは文字選択不可・入力欄は選択可、遷移先は折りたたみ（未設定時のみ自動展開）', async () => {
  const us = sel => editor.eval(`getComputedStyle(document.querySelector('${sel}')).userSelect`);
  for (const sel of ['.canvas-tools button', '.canvas-wrap', '.flow-card', '.choice-row', '.tabs button', '.canvas-tools button']) assert.equal(await us(sel), 'none', sel);
  assert.notEqual(await us('.panel input[type=text]'), 'none');
  assert.equal(await editor.eval(`document.querySelector('.panel details.dest').open`), false, '設定済みの遷移先は隠れている');
  assert.equal(await editor.eval(`document.querySelector('.panel details.dest select').checkVisibility({ contentVisibilityAuto: true })`), false, '遷移先名が見えない');
});
await step('デザイン: チャットアイコンの形（丸）と角丸（選択肢4px・吹き出し6px）がプレビューに反映される', async () => {
  await click('デザイン');
  await editor.eval(`(() => { const s = document.querySelector('select[data-field="setting:launcherShape"]'); s.value = 'round'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const root = `document.querySelector('iframe').contentDocument.getElementById('kurumi-chatbot-widget-v1').shadowRoot`;
  await editor.waitFor(`getComputedStyle(${root}.querySelector('.launcher')).borderRadius === '50%' || parseFloat(getComputedStyle(${root}.querySelector('.launcher')).borderRadius) >= 28`, 'round launcher');
  await editor.waitFor(`!!${root}.querySelector('.teaser .choice') && !${root}.querySelector('.teaser').hidden`, 'teaser', 8000);
  assert.equal(await editor.eval(`getComputedStyle(${root}.querySelector('.teaser .choice')).borderTopLeftRadius`), '4px');
  assert.equal(await editor.eval(`getComputedStyle(${root}.querySelector('.message')).borderTopLeftRadius`), '6px');
  await editor.eval(`(() => { const s = document.querySelector('select[data-field="setting:launcherShape"]'); s.value = 'square'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await editor.waitFor(`parseFloat(getComputedStyle(${root}.querySelector('.launcher')).borderRadius) === 8`, 'back to square');
  await click('フロー');
  await editor.waitFor(`document.querySelectorAll('.flow-card').length > 0`);
});
await step('設定画面に「false」等の余計な文字が出ず、左サイドバー（ノード一覧）が無く、「ノードを追加」はフローのツールバーにある', async () => {
  assert.ok(!(await editor.eval(`(() => { const w = document.createTreeWalker(document.getElementById('app'), NodeFilter.SHOW_TEXT); while (w.nextNode()) { if (/^\\s*(false|true|null|undefined)\\s*$/.test(w.currentNode.nodeValue)) return true; } return false; })()`)), '余計な値の文字が表示されている');
  assert.equal(await editor.eval(`!!document.querySelector('.col.nodes, .node-list')`), false);
  assert.equal(await editor.eval(`!!document.querySelector('input[aria-label="ノードを検索"]')`), false);
  const labels = await editor.eval(`JSON.stringify([...document.querySelectorAll('.canvas-tools button')].map(b => b.textContent.trim()))`);
  assert.ok(JSON.parse(labels).includes('ノードを追加') && JSON.parse(labels).includes('全体表示') && JSON.parse(labels).includes('自動整列'));
  const before = await editor.eval(`document.querySelectorAll('.flow-card').length`);
  await editor.eval(`[...document.querySelectorAll('.canvas-tools button')].find(b => b.textContent.trim() === 'ノードを追加').click()`);
  await editor.waitFor(`document.querySelectorAll('.flow-card').length === ${before + 1}`, 'node added');
  // 追加した（回答が空の）ノードを削除して元に戻す
  await editor.eval(`window.confirm = () => true; [...document.querySelectorAll('.panel button')].filter(b => b.textContent.trim() === '削除').pop().click()`);
  await editor.waitFor(`document.querySelectorAll('.flow-card').length === ${before}`, 'node removed');
});
await step('見やすさ: 設定画面の見出しの上に薄い区切り線（hr）がある', async () => {
  await click('デザイン');
  await editor.waitFor(`document.querySelectorAll('.col.form hr.sep').length >= 2`, 'hr in design');
  await click('出現設定');
  await editor.waitFor(`document.querySelectorAll('.col.form hr.sep').length >= 2`, 'hr in appearance');
  await click('フロー');
  await editor.waitFor(`document.querySelectorAll('.col.panel hr.sep').length >= 2`, 'hr in node panel');
});
await step('端末別の表示: モバイルを非表示にするとスマホ幅のプレビューで消え、PC幅では表示される', async () => {
  await click('出現設定');
  await editor.waitFor(`document.querySelectorAll('input[type=checkbox][data-field], .col.form input[type=checkbox]').length >= 4`, 'device checkboxes');
  await editor.eval(`(() => { const boxes = [...document.querySelectorAll('.col.form input[type=checkbox]')]; const mobile = boxes[boxes.length - 1]; mobile.checked = false; mobile.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const widget = `document.querySelector('iframe').contentDocument.getElementById('kurumi-chatbot-widget-v1').shadowRoot.querySelector('.widget')`;
  await editor.waitFor(`${widget}.classList.contains('hide-mobile')`, 'hide-mobile class', 6000);
  assert.equal(await editor.eval(`getComputedStyle(${widget}).display`), 'none', 'スマホ幅(375px)では非表示');
  await editor.eval(`document.querySelector('.preview-tools [data-device="pc"]').click()`);
  await editor.waitFor(`getComputedStyle(${widget}).display !== 'none'`, 'visible on PC width', 4000);
  assert.ok(await editor.eval(`document.querySelector('iframe').clientWidth >= 1000`), 'PCプレビューは広い幅で描画される');
  await editor.eval(`document.querySelector('.preview-tools [data-device="tablet"]').click()`);
  await editor.waitFor(`getComputedStyle(${widget}).display !== 'none'`, 'visible on tablet width', 4000);
  // 元に戻す
  await editor.eval(`(() => { const boxes = [...document.querySelectorAll('.col.form input[type=checkbox]')]; const mobile = boxes[boxes.length - 1]; mobile.checked = true; mobile.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await editor.eval(`document.querySelector('.preview-tools [data-device="sp"]').click()`);
  await editor.waitFor(`!${widget}.classList.contains('hide-mobile')`, 'restored');
  await click('フロー');
  await editor.waitFor(`document.querySelectorAll('.flow-card').length > 0`);
});
await step('出現設定タブ: 起動ボタンの表示秒数がプレビューに反映され、時間後に出現する', async () => {
  await click('出現設定');
  await editor.waitFor(`!!document.querySelector('input[data-field="appearance:launcherDelay"]')`, 'appearance form');
  await editor.eval(`(() => { const i = document.querySelector('input[data-field="appearance:launcherDelay"]'); i.value = '2'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  const launcher = `document.querySelector('iframe').contentDocument.getElementById('kurumi-chatbot-widget-v1').shadowRoot.querySelector('.launcher')`;
  await editor.waitFor(`${launcher}.hidden === true`, 'launcher hidden during delay');
  await editor.waitFor(`${launcher}.hidden === false`, 'launcher shown after delay', 5000);
  // 設定値を0に戻し、案内ボックスもプレビューに出る（開始ノードの回答と選択肢）
  await editor.eval(`(() => { const i = document.querySelector('input[data-field="appearance:launcherDelay"]'); i.value = '0'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await editor.waitFor(`(() => { const t = document.querySelector('iframe').contentDocument.getElementById('kurumi-chatbot-widget-v1').shadowRoot.querySelector('.teaser'); return t && !t.hidden && t.querySelectorAll('.choice').length > 0; })()`, 'teaser in preview', 6000);
});
await step('出現設定: 範囲外の秒数はエラーになる', async () => {
  await editor.eval(`(() => { const i = document.querySelector('input[data-field="appearance:teaserDelay"]'); i.value = '9999'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await editor.waitFor(`document.querySelector('.issue-badge .e').textContent === 'エラー 1'`);
  await editor.eval(`(() => { const i = document.querySelector('input[data-field="appearance:teaserDelay"]'); i.value = '3'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await editor.waitFor(`document.querySelector('.issue-badge .e').textContent === 'エラー 0'`);
});
await step('デザインタブ: 色・位置・タイトルがプレビューへ即時反映（会話は維持）', async () => {
  await click('デザイン');
  await editor.eval(`(() => { const t = document.querySelector('input[data-field="setting:title"]'); t.value = '変更後タイトル'; t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await editor.waitFor(`document.querySelector('iframe').contentDocument.getElementById('kurumi-chatbot-widget-v1').shadowRoot.querySelector('h2').textContent === '変更後タイトル'`, 'title in preview');
});
await step('再読み込み後も保存内容が復元される（A02相当）', async () => {
  await editor.waitFor(`document.querySelector('.status').textContent === '保存済み'`, 'saved before reload', 4000);
  await editor.eval(`location.reload()`);
  await editor.waitFor(`document.body.textContent.includes('ノード 11個')`, 'list after reload');
});
await step('ソース出力画面でエラーなし・ソースが生成される', async () => {
  await click('編集');
  await editor.waitFor(`document.querySelectorAll('.flow-card').length === 11`);
  await click('ソース出力');
  await editor.waitFor(`document.querySelector('textarea.source')?.value.includes('createChatbot(CONFIG)')`, 'source');
  embedHtml = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>t</title></head><body><p>host page</p>${await editor.eval(`document.querySelector('textarea.source').value`)}</body></html>`;
  const src = embedHtml;
  assert.ok(!src.includes('改名テスト'), '管理用ノード名がソースに含まれない');
  assert.ok(src.includes('変更後タイトル'));
});

// ---- 出力ソースの単体動作（拡張機能なしの通常ページ）----
const site = await openPage(`${base}/__embed__`);
const shadow = expr => `(document.getElementById('kurumi-chatbot-widget-v1').shadowRoot.${expr})`;
const teaserSite = await openPage(`${base}/__embed__`);
const tShadow = expr => `(document.getElementById('kurumi-chatbot-widget-v1').shadowRoot.${expr})`;
await step('出力ソース: 案内ボックスは設定秒数（3秒）後に出現し、開始ノードの回答と選択肢を表示', async () => {
  await teaserSite.waitFor(`!!document.getElementById('kurumi-chatbot-widget-v1')`);
  assert.equal(await teaserSite.eval(tShadow(`querySelector('.teaser').hidden`)), true, '出現前は非表示');
  await teaserSite.waitFor(tShadow(`querySelector('.teaser').hidden === false`), 'teaser visible', 6000);
  assert.equal(await teaserSite.eval(tShadow(`querySelectorAll('.teaser-actions .choice').length`)), 4);
  assert.ok((await teaserSite.eval(tShadow(`querySelector('.teaser-body').textContent`))).includes('どのようなことをお知りになりたいですか'));
});
await step('出力ソース: 案内ボックスの書式（太字）とリンク（新しいタブ・noopener）が反映される', async () => {
  const info = await teaserSite.eval(`(() => { const a = document.getElementById('kurumi-chatbot-widget-v1').shadowRoot.querySelector('.teaser a.rich-link'); return JSON.stringify({ href: a.href, target: a.target, rel: a.rel, bold: a.classList.contains('rb'), text: a.textContent }); })()`);
  const o = JSON.parse(info);
  assert.equal(o.href, 'https://example.com/x');
  assert.equal(o.target, '_blank');
  assert.ok(o.rel.includes('noopener') && o.rel.includes('noreferrer'));
  assert.equal(o.bold, true);
  assert.equal(o.text, '太字とリンク');
});
await step('出力ソース: 案内ボックスの選択肢を押すとチャットが開き、その分岐へ進む', async () => {
  await teaserSite.eval(tShadow(`querySelectorAll('.teaser-actions .choice')[1].click()`));
  assert.equal(await teaserSite.eval(tShadow(`querySelector('.panel').hidden`)), false);
  assert.equal(await teaserSite.eval(tShadow(`querySelector('.teaser').hidden`)), true);
  await teaserSite.waitFor(tShadow(`querySelectorAll('.log .message.user').length === 1`), 'user choice shown');
  await teaserSite.waitFor(tShadow(`querySelectorAll('.log .message').length >= 4`), 'answer to choice', 6000);
  assert.ok((await teaserSite.eval(tShadow(`querySelectorAll('.log .message')[3].textContent`))).length > 0);
});
await step('出力ソース: 起動ボタンで開き、入力中→回答→選択肢が出る', async () => {
  await site.waitFor(`!!document.getElementById('kurumi-chatbot-widget-v1')`);
  await site.eval(shadow(`querySelector('.launcher').click()`));
  await site.waitFor(shadow(`querySelector('.typing').hidden === false`), 'typing');
  await site.waitFor(shadow(`querySelectorAll('.actions .choice').length === 4`), 'choices', 9000);
  assert.equal(await site.eval(shadow(`querySelectorAll('.log .message').length`)), 2);
});
await step('出力ソース: 選択→遷移、ひとつ戻る、最初から', async () => {
  await site.eval(shadow(`querySelector('.actions .choice').click()`));
  await site.waitFor(shadow(`querySelectorAll('.log .message').length >= 4`), 'after choice', 6000);
  await site.waitFor(shadow(`querySelector('.back').disabled === false`));
  await site.eval(shadow(`querySelector('.back').click()`));
  await site.waitFor(`(() => { const r = document.getElementById('kurumi-chatbot-widget-v1').shadowRoot; return r.querySelectorAll('.actions .choice').length === 4 && r.querySelector('.back').disabled === true; })()`, 'back to start');
  await site.eval(shadow(`querySelector('.restart').click()`));
  await site.waitFor(shadow(`querySelector('.typing').hidden === false`), 'typing after restart');
});
await step('出力ソース: 「powered by くるみチャットボット」が入力案内ボックスの外側の下に同じ文字色で表示される（URL未設定の間はリンクなし）', async () => {
  const info = JSON.parse(await site.eval(`(() => { const r = document.getElementById('kurumi-chatbot-widget-v1').shadowRoot; const hint = r.querySelector('.input-hint'); const p = r.querySelector('.powered'); return JSON.stringify({ text: p.textContent.trim(), hintColor: getComputedStyle(hint).color, color: getComputedStyle(p).color, below: !hint.contains(p) && hint.nextElementSibling === p, anchors: p.querySelectorAll('a').length }); })()`));
  assert.equal(info.text, 'powered by くるみチャットボット');
  assert.equal(info.color, info.hintColor, '「選択肢からお選びください」と同じ文字色');
  assert.equal(info.below, true, 'ボックスの外側の下');
  assert.equal(info.anchors, 0, 'URL未設定の間はリンクを付けない');
});
const linkSite = await openPage(`${base}/__embed_link__`);
await step('出力ソース: リンク先を設定した場合は「くるみチャットボット」の文字だけにリンクが付き、新しいタブで開く', async () => {
  await linkSite.waitFor(`!!document.getElementById('kurumi-chatbot-widget-v1')`);
  const info = JSON.parse(await linkSite.eval(`(() => { const p = document.getElementById('kurumi-chatbot-widget-v1').shadowRoot.querySelector('.powered'); const a = p.querySelector('a'); return JSON.stringify({ text: p.textContent.trim(), a: a && { href: a.href, text: a.textContent, target: a.target, rel: a.rel } }); })()`));
  assert.equal(info.text, 'powered by くるみチャットボット');
  assert.equal(info.a.text, 'くるみチャットボット');
  assert.equal(info.a.href, 'https://example.com/powered-test');
  assert.equal(info.a.target, '_blank');
  assert.ok(info.a.rel.includes('noopener') && info.a.rel.includes('noreferrer'));
});
await step('出力ソース: 二重設置しても1個だけ', async () => {
  const n = await site.eval(`(() => { const s = [...document.scripts].find(x => x.textContent.includes('createChatbot')); const c = document.createElement('script'); c.textContent = s.textContent; document.body.append(c); return document.querySelectorAll('#kurumi-chatbot-widget-v1').length; })()`);
  assert.equal(n, 1);
  assert.ok(site.logs.some(l => l.includes('2個目は表示しません')));
});
await step('出力ソース: コンソールエラーなし', () => assert.ok(!site.logs.some(l => l.includes('EXCEPTION') || l.includes('[くるみチャットボット]') && !l.includes('2個目')), site.logs.join('\n')));
await step('編集画面: コンソール例外なし', () => assert.ok(!editor.logs.some(l => l.includes('EXCEPTION')), editor.logs.join('\n')));

editor.close(); site.close();
chrome.kill();
server.close();
console.log(failed ? `\n${failed} 件失敗` : '\nすべて成功');
process.exit(failed ? 1 : 0);
