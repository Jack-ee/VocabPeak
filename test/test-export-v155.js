// test-export-v155.js — 导出音频 + 打印短文 (v155)
//   • MP3 拼接 (Node, 用 ffmpeg 生成片段): 剥 ID3 / Xing 头、静音帧停顿、ffmpeg 无错解码、时长对得上
//   • AI 短文阅读页「🎧 导出音频」: 下载一个 MP3, 句子按朗读者从音频包取, 缺的句子跳过并提示
//   • 默写本「🎧 导出音频」: 选版式 —— 默写版 (慢速两遍 + 留白) / 听记版 (英 英 中) / 两个都导
//   • 没装音频包时只提示 (留在工具条下方), 不下载; 配了 TTS 代理则在线合成兜底, 第二次用缓存
//   • 批量导出 (v160): 页码范围 + 版式 → 一个 ZIP, 超过 30 页让分批
//   • audio-export.js 没部署时按钮给出提示, 不是没反应
//   • 「🖨 打印」: 打印稿含标题、全部段落、目标词加粗、词表; 打印媒体下只显示打印稿;
//     译文开着时附段译
// 需要 playwright 与 ffmpeg, 缺任一则跳过。运行: node test/test-export-v155.js
'use strict';
const http   = require('http');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const { spawnSync } = require('child_process');
const H      = require('./_harness');

let chromium;
try { ({ chromium } = require('playwright')); }
catch (e) { console.log('跳过: 未安装 playwright'); process.exit(0); }
if (spawnSync('ffmpeg', ['-version']).status !== 0) { console.log('跳过: 未安装 ffmpeg'); process.exit(0); }

const { ok, sec, done } = H.makeChecker();
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-export-'));

// 与 tools/generate_audio_pack.py 的瘦身参数一致: 24 kHz 单声道 48 kbps, 无 Xing / ID3
function tone(name, f, sec, tagged) {
    const out  = path.join(TMP, name);
    const args = ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `sine=f=${f}:d=${sec}`,
                  '-ac', '1', '-ar', '24000', '-c:a', 'libmp3lame', '-b:a', '48k'];
    if (!tagged) args.push('-map_metadata', '-1', '-write_xing', '0', '-id3v2_version', '0');
    spawnSync('ffmpeg', args.concat([out]));
    return fs.readFileSync(out);
}
function probe(buf) {
    const f = path.join(TMP, 'probe-' + Math.random().toString(36).slice(2) + '.mp3');
    fs.writeFileSync(f, buf);
    const d   = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f], { encoding: 'utf8' });
    const dec = spawnSync('ffmpeg', ['-v', 'error', '-i', f, '-f', 'null', '-'], { encoding: 'utf8' });
    const sil = spawnSync('ffmpeg', ['-i', f, '-af', 'silencedetect=n=-50dB:d=0.3', '-f', 'null', '-'], { encoding: 'utf8' });
    return {
        dur   : Number(String(d.stdout).trim()),
        errors: String(dec.stderr).trim(),
        gaps  : (String(sil.stderr).match(/silence_duration: [\d.]+/g) || []).map(s => Number(s.split(': ')[1])),
    };
}

const CLIP_A = tone('a.mp3', 440, 0.9, false);
const CLIP_B = tone('b.mp3', 660, 0.6, true);

// ─── MP3 拼接 (Node 沙箱整文件加载) ─────────────────────────
sec('MP3 拼接');
{
    const win = {};
    new Function('window', fs.readFileSync(path.join(H.DIR, 'audio-export.js'), 'utf8'))(win);
    const A = win.AudioExport;
    ok(A && typeof A.concat === 'function', 'audio-export.js 整文件加载');
    const fa = A.frames(CLIP_A), fb = A.frames(CLIP_B);
    ok(fa.length > 30 && fa[0].at === 0, '干净片段从第 0 字节就是音频帧', fa.length);
    ok(CLIP_B.slice(0, 3).toString() === 'ID3' && fb[0].at > 10, '带 ID3 的片段跳过标签', fb[0] && fb[0].at);
    const x = A.concat([{ gap: 500 }, CLIP_A, { gap: 1000 }, CLIP_B, { gap: 300 }]);
    const p = probe(x.bytes);
    ok(x.clips === 2, '拼进 2 个片段');
    ok(p.errors === '', 'ffmpeg 解码无错', p.errors.slice(0, 200));
    ok(Math.abs(p.dur - x.seconds) < 0.05, '时长与估算一致', p.dur + ' vs ' + x.seconds);
    ok(p.gaps.length === 3 && Math.abs(p.gaps[1] - 1.0) < 0.15, '停顿在该在的位置 (中间约 1 秒)', JSON.stringify(p.gaps));
    const s = A.silentFrame(fa[0].head);
    ok(s.bytes.length === 144 && Math.abs(s.ms - 24) < 0.01, '静音帧 144 字节 = 24 ms', s.bytes.length + ' / ' + s.ms);
    ok(A.concat([{ gap: 500 }]).bytes.length === 0, '没有片段时输出为空');
    ok(A.crc32(Buffer.from('123456789')) === 0xCBF43926, 'CRC32 标准校验值');
    const C44 = (() => { const o = path.join(TMP, 'c44.mp3');
        spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=500:d=0.5', '-ac', '1', '-ar', '44100', '-b:a', '64k', o]);
        return fs.readFileSync(o); })();
    const mix = A.concat([CLIP_A, { gap: 200 }, C44]);
    ok(mix.clips === 1 && probe(mix.bytes).errors === '', '采样率不同的片段不拼进去 (免得变调)', mix.clips);
    ok(A.safeName('S0001 #0003 a/b:c?% 中文') === 'S0001 #0003 a b c', '文件名去掉非法字符与非 ASCII, 保留 #', A.safeName('S0001 #0003 a/b:c?% 中文'));
    ok(A.pageName(16, 492, 524, 'listen') === 'p016 #0492-0524 listen', '页面文件名定宽补零', A.pageName(16, 492, 524, 'listen'));
}

// ─── 中文释义整理: 应用 zhSpeech 与生成器 zh_speech 逐行一致 (v158) ─────
sec('中文释义整理与生成器一致');
{
    const win = {};
    new Function('window', fs.readFileSync(path.join(H.DIR, 'audio-export.js'), 'utf8'))(win);
    const src  = fs.readFileSync(path.join(H.DIR, 'book-3500.js'), 'utf8');
    const book = JSON.parse(src.slice(src.indexOf('{'), src.lastIndexOf('}') + 1));
    const js   = book.rows.map(r => win.AudioExport.zhSpeech(r[3]));
    const py   = spawnSync('python3', ['-I', '-c',
        'import sys, json\n' +
        'src = open(sys.argv[1], encoding="utf-8").read()\n' +
        'i = src.index("_args = sys.argv[1:]")\n' +
        'g = {"__name__": "gen", "__file__": sys.argv[1]}\n' +
        'exec(compile(src[:i], "gen", "exec"), g)\n' +
        'b = json.loads(open(sys.argv[2], encoding="utf-8").read().split("=", 1)[1].strip().rstrip(";"))\n' +
        'print(json.dumps([g["zh_speech"](r[3]) for r in b["rows"]], ensure_ascii=False))',
        path.join(H.DIR, 'tools/generate_audio_pack.py'), path.join(H.DIR, 'book-3500.js')], { encoding: 'utf8' });
    if (py.status !== 0) ok(false, '跑生成器的 zh_speech', py.stderr.slice(-400));
    else {
        const pyList = JSON.parse(py.stdout);
        const diff   = js.map((x, i) => x === pyList[i] ? null : [book.rows[i][3], x, pyList[i]]).filter(Boolean);
        ok(js.length === book.rows.length && diff.length === 0, '全部 ' + js.length + ' 行一致', JSON.stringify(diff.slice(0, 3)));
        ok(js.filter(Boolean).length > 3800, '几乎每行都有可读的中文', js.filter(Boolean).length);
    }
}

// ─── 真浏览器 ──────────────────────────────────────────────
const MIME = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css',
               '.json': 'application/json', '.png': 'image/png' };
let ttsHits = 0;
const ttsBodies = [];
const srv = http.createServer((req, res) => {
    if (req.url.split('?')[0] === '/tts') {             // 假 TTS 代理: 返回一个 24 kHz 片段
        ttsHits++;
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', () => {
            try { ttsBodies.push(JSON.parse(body)); } catch (e) { ttsBodies.push({}); }
            res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Access-Control-Allow-Origin': '*' });
            res.end(CLIP_A);
        });
        return;
    }
    const rel = decodeURIComponent(req.url.split('?')[0]).replace(/\/$/, '/index.html');
    const p   = path.join(H.DIR, path.normalize(rel));
    if (!p.startsWith(H.DIR)) { res.writeHead(403); return res.end(); }
    fs.readFile(p, (err, buf) => {
        if (err) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream' });
        res.end(buf);
    });
});

const S1 = JSON.parse(fs.readFileSync(path.join(H.DIR, 'stories/S0001.json'), 'utf8'));
const S1_SENTS = [].concat(...S1.paras.map(p => p.sentences.map(s => s.text)));

function seedKid() {
    localStorage.setItem('hsv_kid_pref_builtin_autoloaded', '1');
    localStorage.setItem('hsv_kid_pref_display_name', 'T');
    localStorage.setItem('hsv_kid_pref_plan_mute', '1');
    localStorage.setItem('hsv_kid_pref_lesson_source', 'ai');
}
// 往 hsv-tts-pack 里放片段: [[key, bytes], ...]
function seedPack(page, entries) {
    return page.evaluate((list) => new Promise((resolve, reject) => {
        const rq = indexedDB.open('hsv-tts-pack', 1);
        rq.onupgradeneeded = () => rq.result.createObjectStore('clips', { keyPath: 'k' });
        rq.onsuccess = () => {
            const tx = rq.result.transaction('clips', 'readwrite');
            const st = tx.objectStore('clips');
            st.put({ k: '__meta__', generation: 1, voices: ['ash', 'coral'], clipCount: list.length, format: 2 });
            list.forEach(([k, b]) => st.put({ k: k, blob: new Blob([new Uint8Array(b)], { type: 'audio/mpeg' }) }));
            tx.oncomplete = () => { rq.result.close(); resolve(); };
            tx.onerror    = () => reject(tx.error);
        };
    }), entries);
}
async function fresh(browser, base, pack) {
    const ctx  = await browser.newContext({ viewport: { width: 1100, height: 1000 }, acceptDownloads: true });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    if (process.env.DBG) page.on('console', m => console.log('   [page]', m.text().slice(0, 200)));
    page.on('dialog', d => d.accept());
    await page.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, r => r.abort());
    await page.goto(base + '/__seed__', { waitUntil: 'load' });
    await page.evaluate(seedKid);
    await page.goto(base + '/index.html', { waitUntil: 'load' });
    if (pack) await seedPack(page, pack);
    await page.waitForTimeout(1500);
    await page.evaluate(() => window.Stories && Stories.check(true));
    await page.waitForTimeout(800);
    return { ctx, page, errors };
}
async function readDownload(dl) {
    const p = await dl.path();
    return { name: dl.suggestedFilename(), buf: fs.readFileSync(p) };
}
const norm = (t) => String(t).trim().toLowerCase().replace(/\s+/g, ' ');

srv.listen(0, async () => {
    const base    = 'http://localhost:' + srv.address().port;
    const browser = await chromium.launch();
    try {
        sec('AI 短文导出音频');
        {
            // 朗读者 coral 的句子都在, 只缺最后一句; 另放一个别的音色的第一句, 不该被用上
            const a = Array.from(CLIP_A), b = Array.from(CLIP_B);
            const pack = S1_SENTS.slice(0, -1).map(t => [S1.narrator + '|' + norm(t), a]);
            pack.push(['ash|' + norm(S1_SENTS[0]), b]);
            const { ctx, page, errors } = await fresh(browser, base, pack);
            await page.click('.nav-tab[data-nav="lessons"]');
            await page.evaluate(() => Lessons.open('S0001', 'read'));
            await page.waitForSelector('#ls-export-audio');
            ok(await page.isVisible('#ls-print'), '阅读页有「打印」按钮');
            const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#ls-export-audio')]);
            const f  = await readDownload(dl);
            const pr = probe(f.buf);
            ok(f.name === 'S0001 p001-005 #0003-0136 A Term Abroad.mp3', '文件名 = 编号 + 页码 + 序号 (定宽补零) + 标题', f.name);
            ok(pr.errors === '', '导出的 MP3 解码无错', pr.errors.slice(0, 200));
            const n   = S1_SENTS.length - 1;
            const min = n * 0.85;
            ok(pr.dur > min && pr.dur < n * 0.9 + n * 1.3 + 2, '时长 ≈ 句数 × 片段 + 停顿', pr.dur + ' s / ' + n + ' 句');
            ok(f.buf.length < 200 * 1024, '体积小 (48 kbps)', f.buf.length);
            await page.waitForTimeout(200);
            const t = await page.evaluate(() => [...document.querySelectorAll('#toast-container .toast')].map(e => e.textContent).join(' | '));
            ok(/1 处/.test(t || ''), '提示缺 1 句已跳过', t);
            ok(await page.isEnabled('#ls-export-audio') && await page.locator('#ls-export-audio .ls-btn-label').count() === 1,
               '按钮恢复');
            ok(!errors.length, '无页面错误', errors.join(' | '));
            await ctx.close();
        }

        sec('没装音频包');
        {
            const { ctx, page } = await fresh(browser, base, null);
            await page.click('.nav-tab[data-nav="lessons"]');
            await page.evaluate(() => Lessons.open('S0001', 'read'));
            await page.waitForSelector('#ls-export-audio');
            let got = false;
            page.on('download', () => { got = true; });
            await page.click('#ls-export-audio');
            await page.waitForTimeout(600);
            const t = await page.evaluate(() => [...document.querySelectorAll('#toast-container .toast')].map(e => e.textContent).join(' | '));
            ok(!got, '不下载');
            ok(/下载音频包/.test(t || ''), '提示先下载音频包', t);
            const note = await page.evaluate(() => { const n = document.querySelector('.ls-read-bar + .ax-note'); return n ? n.textContent : ''; });
            ok(/下载音频包/.test(note), '原因留在工具条下方, 不只是 toast', note);
            await ctx.close();
        }

        sec('没装音频包但配了 TTS 代理: 在线合成兜底');
        {
            const { ctx, page, errors } = await fresh(browser, base, null);
            await page.evaluate((u) => { DB.setPref('tts_proxy_url', u); DB.setPref('tts_openai_key', 'sk-test'); }, base + '/tts');
            await page.click('.nav-tab[data-nav="lessons"]');
            await page.evaluate(() => Lessons.open('S0001', 'read'));
            await page.waitForSelector('#ls-export-audio');
            ttsHits = 0;
            const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), page.click('#ls-export-audio')]);
            const f  = await readDownload(dl);
            const pr = probe(f.buf);
            ok(ttsHits === S1_SENTS.length, '每句合成一次', ttsHits + '/' + S1_SENTS.length);
            ok(pr.errors === '' && pr.dur > S1_SENTS.length * 0.85, '导出完整 MP3', pr.dur);
            const note = await page.evaluate(() => document.querySelector('.ax-note')?.textContent || '');
            ok(/在线合成/.test(note), '说明哪些是在线合成的', note);
            // 第二次导出走神经语音缓存, 不再请求
            ttsHits = 0;
            await Promise.all([page.waitForEvent('download', { timeout: 60000 }), page.click('#ls-export-audio')]);
            ok(ttsHits === 0, '再导出用缓存, 不重复合成', ttsHits);
            ok(!errors.length, '无页面错误', errors.join(' | '));
            await ctx.close();
        }

        sec('导出模块没加载时说清楚');
        {
            const { ctx, page } = await fresh(browser, base, null);
            await page.evaluate(() => { delete window.AudioExport; });
            await page.click('.nav-tab[data-nav="lessons"]');
            await page.evaluate(() => Lessons.open('S0001', 'read'));
            await page.waitForSelector('#ls-export-audio');
            await page.click('#ls-export-audio');
            await page.waitForTimeout(300);
            const t = await page.evaluate(() => [...document.querySelectorAll('#toast-container .toast')].map(e => e.textContent).join(' | '));
            ok(/audio-export\.js/.test(t), '提示 audio-export.js 没加载', t);
            await ctx.close();
        }

        sec('默写本一页导出');
        {
            const book = await (async () => {
                const ctx0 = await browser.newContext();
                const p0   = await ctx0.newPage();
                await p0.goto(base + '/__seed__');
                await p0.addScriptTag({ path: path.join(H.DIR, 'book-3500.js') });
                const rows = await p0.evaluate(() => { const B = window.HSV_BOOK; return B.rows.filter(r => r[0] >= B.pages[1] && r[0] < B.pages[2]); });
                await ctx0.close();
                return rows;
            })();
            const a    = Array.from(CLIP_A);
            const pack = book.slice(1).map(r => ['ash|' + norm(r[1]), a]);   // 缺第一个词
            const { ctx, page, errors } = await fresh(browser, base, pack);
            await page.evaluate(() => DB.setPref('book_page', '2'));
            await page.click('.nav-tab[data-nav="book"]');
            await page.waitForSelector('#bk-audio');
            await page.click('#bk-audio');
            ok(await page.isVisible('[data-axmode="listen"]') && await page.isVisible('[data-axmode="write"]'),
               '点「导出音频」先选版式: 听记版 / 默写版');
            const [dl] = await Promise.all([page.waitForEvent('download'), page.click('[data-axmode="write"]')]);
            ok(!(await page.isVisible('#bk-audio-menu')), '选完菜单收起');
            const f  = await readDownload(dl);
            const pr = probe(f.buf);
            const n  = book.length - 1;
            const p4 = (n) => String(n).padStart(4, '0');
            ok(f.name === 'p002 #' + p4(book[0][0]) + '-' + p4(book[book.length - 1][0]) + ' write.mp3', '文件名: 页码、序号定宽补零 + 版式', f.name);
            ok(pr.errors === '', '解码无错', pr.errors.slice(0, 200));
            const expect = n * (0.9 * 2 + 1.5 + 5) + 0.6 + 0.8;
            ok(Math.abs(pr.dur - expect) < expect * 0.03, '每词两遍 + 留白, 时长对得上', pr.dur + ' vs ' + expect.toFixed(1));
            ok(pr.gaps.filter(g => g > 4).length >= n - 1, '默写版: 每个词后都有 4 秒以上的写字时间', pr.gaps.filter(g => g > 4).length + '/' + n);
            await page.waitForTimeout(300);

            // 听记版: 没配代理 → 中文读不出, 提示去配代理, 英文照导
            await page.click('#bk-audio');
            const [dl2] = await Promise.all([page.waitForEvent('download'), page.click('[data-axmode="listen"]')]);
            const f2 = await readDownload(dl2);
            ok(/ listen\.mp3$/.test(f2.name), '听记版文件名', f2.name);
            const note = await page.evaluate(() => document.querySelector('.bk-top + .ax-note')?.textContent || '');
            ok(/中文释义没读出来/.test(note) && /代理/.test(note), '没配代理: 说明中文要配 TTS 代理', note);

            // 配了代理: 中文在线合成; 默写版慢速词也在线合成 (带 instructions)
            await page.evaluate((u) => { DB.setPref('tts_proxy_url', u); DB.setPref('tts_openai_key', 'sk-test'); }, base + '/tts');
            ttsHits = 0; ttsBodies.length = 0;
            await page.click('#bk-audio');
            const [dl3] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), page.click('[data-axmode="listen"]')]);
            const p3 = probe((await readDownload(dl3)).buf);
            const zhN = ttsBodies.filter(b => /[\u4e00-\u9fff]/.test(b.input || '')).length;
            const zhU = await page.evaluate((rows) => new Set(rows.map(r => AudioExport.zhSpeech(r[3])).filter(Boolean)).size, book);
            ok(zhN === zhU, '每个不同的中文释义合成一次 (相同释义走缓存)', zhN + '/' + zhU);
            ok(ttsBodies.some(b => /普通话/.test(b.instructions || '')), '中文带普通话朗读要求');
            ok(ttsBodies.every(b => !/[a-z]\./i.test(b.input || '')), '读的中文去掉了词性标记', JSON.stringify(ttsBodies.slice(0, 3).map(b => b.input)));
            const expL = book.length * (0.9 * 3 + 0.5 + 0.6 + 1.3) + 1.3;
            ok(p3.errors === '' && Math.abs(p3.dur - expL) < expL * 0.05, '听记版: 英 英 中, 时长对得上', p3.dur + ' vs ' + expL.toFixed(1));
            ttsBodies.length = 0;
            await page.click('#bk-audio');
            const [dl4] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), page.click('[data-axmode="write"]')]);
            await readDownload(dl4);
            ok(ttsBodies.length >= book.length && ttsBodies.every(b => /slowly/.test(b.instructions || '')),
               '默写版: 单词按慢速要求在线合成', ttsBodies.length);
            // 两个都导出
            const got = [];
            page.on('download', d => got.push(d.suggestedFilename()));
            await page.click('#bk-audio');
            await page.click('[data-axmode="both"]');
            for (let i = 0; i < 100 && got.length < 2; i++) await page.waitForTimeout(200);
            ok(got.length === 2 && /listen/.test(got[0]) && /write/.test(got[1]), '两个都导出: 先听记版再默写版', JSON.stringify(got));
            ok(!errors.length, '无页面错误', errors.join(' | '));
            await ctx.close();
        }

        sec('中文释义在音频包里 (v158): 不配代理也能读出中文');
        {
            const book = await (async () => {
                const ctx0 = await browser.newContext();
                const p0   = await ctx0.newPage();
                await p0.goto(base + '/__seed__');
                await p0.addScriptTag({ path: path.join(H.DIR, 'book-3500.js') });
                await p0.addScriptTag({ path: path.join(H.DIR, 'audio-export.js') });
                const rows = await p0.evaluate(() => { const B = window.HSV_BOOK; return B.rows.filter(r => r[0] >= B.pages[1] && r[0] < B.pages[2])
                    .map(r => r.concat([AudioExport.zhSpeech(r[3])])); });
                await ctx0.close();
                return rows;
            })();
            const a = Array.from(CLIP_A), b = Array.from(CLIP_B);
            // 先只放英文: 菜单里提前警告中文读不出
            const { ctx, page, errors } = await fresh(browser, base, book.map(r => ['ash|' + norm(r[1]), a]));
            await page.evaluate(() => DB.setPref('book_page', '2'));
            await page.click('.nav-tab[data-nav="book"]');
            await page.waitForSelector('#bk-audio');
            await page.click('#bk-audio');
            await page.waitForTimeout(300);
            let st = await page.textContent('#bk-zh-state');
            ok(/读不出中文/.test(st) && /下载音频包/.test(st), '导出前就提示: 这台设备读不出中文, 怎么办', st);
            await page.click('#bk-audio');
            // 再放进中文片段 (生成器 z- 分片的样子: 第一个音色, 键 = 整理后的释义)
            await seedPack(page, book.map(r => ['ash|' + norm(r[1]), a]).concat(
                [...new Set(book.map(r => r[4]).filter(Boolean))].map(t => ['ash|' + norm(t), b])));
            await page.click('#bk-audio');
            await page.waitForTimeout(300);
            st = await page.textContent('#bk-zh-state');
            ok(/音频包里有/.test(st), '菜单显示: 中文释义音频包里有', st);
            ttsHits = 0;
            const [dl] = await Promise.all([page.waitForEvent('download'), page.click('[data-axmode="listen"]')]);
            const pr = probe((await readDownload(dl)).buf);
            const n  = book.length;
            const exp = n * (0.9 * 2 + 0.6 + 0.5 + 0.6 + 1.3) + 1.3;
            ok(ttsHits === 0, '不走网络');
            ok(pr.errors === '' && Math.abs(pr.dur - exp) < exp * 0.05, '英 英 中 都在, 时长对得上', pr.dur + ' vs ' + exp.toFixed(1));
            const note = await page.evaluate(() => document.querySelector('.bk-top + .ax-note')?.textContent || '');
            ok(!/没读出来/.test(note), '没有缺中文的提示', note);
            ok(!errors.length, '无页面错误', errors.join(' | '));
            await ctx.close();
        }

        sec('批量导出 (v160): 页码范围 → 一个 ZIP');
        {
            const pages = await (async () => {
                const ctx0 = await browser.newContext();
                const p0   = await ctx0.newPage();
                await p0.goto(base + '/__seed__');
                await p0.addScriptTag({ path: path.join(H.DIR, 'book-3500.js') });
                await p0.addScriptTag({ path: path.join(H.DIR, 'audio-export.js') });
                const r = await p0.evaluate(() => { const B = window.HSV_BOOK;
                    const pg = (p) => B.rows.filter(r => r[0] >= B.pages[p - 1] && r[0] < B.pages[p]).map(r => [r[0], r[1], AudioExport.zhSpeech(r[3])]);
                    return { 2: pg(2), 3: pg(3) }; });
                await ctx0.close();
                return r;
            })();
            const a = Array.from(CLIP_A), b = Array.from(CLIP_B);
            const rows = pages[2].concat(pages[3]);
            const pack = rows.map(r => ['ash|' + norm(r[1]), a])
                .concat([...new Set(rows.map(r => r[2]).filter(Boolean))].map(t => ['ash|' + norm(t), b]));
            const { ctx, page, errors } = await fresh(browser, base, pack);
            await page.evaluate(() => DB.setPref('book_page', '2'));
            await page.click('.nav-tab[data-nav="book"]');
            await page.waitForSelector('#bk-audio');
            await page.click('#bk-audio');
            await page.click('[data-axbatch]');
            ok(await page.isVisible('#bk-b-from') && await page.inputValue('#bk-b-from') === '2', '批量: 默认从当前页起');
            await page.fill('#bk-b-from', '2');
            await page.fill('#bk-b-to', '3');
            ok(await page.isVisible('#bk-batch'), '在输入框里点击不收起菜单');
            await page.selectOption('#bk-b-mode', 'both');
            const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), page.click('#bk-b-go')]);
            const f   = await readDownload(dl);
            ok(f.name === 'p002-003 listen+write.zip', 'ZIP 文件名带页码范围与版式', f.name);
            const zf  = path.join(TMP, 'batch.zip');
            fs.writeFileSync(zf, f.buf);
            const ls  = spawnSync('python3', ['-I', '-c',
                'import sys, zipfile, json\nz = zipfile.ZipFile(sys.argv[1])\nprint(json.dumps({"bad": z.testzip(), "names": z.namelist()}))', zf], { encoding: 'utf8' });
            const zi  = JSON.parse(ls.stdout || '{}');
            ok(zi.bad === null && zi.names && zi.names.length === 4, 'ZIP 完好, 2 页 × 2 版式 = 4 个 MP3', ls.stdout + ls.stderr);
            ok((zi.names || []).join('|') === [2, 3].flatMap(p => ['listen', 'write'].map(m =>
                'p00' + p + ' #' + String(pages[p][0][0]).padStart(4, '0') + '-' + String(pages[p][pages[p].length - 1][0]).padStart(4, '0') + ' ' + m + '.mp3')).join('|'),
               '每页每个版式一个 MP3, 按页排好', JSON.stringify(zi.names));
            const ex = spawnSync('python3', ['-I', '-c',
                'import sys, zipfile\nz = zipfile.ZipFile(sys.argv[1])\nn = [x for x in z.namelist() if "p003" in x and "listen" in x][0]\nopen(sys.argv[2], "wb").write(z.read(n))', zf, path.join(TMP, 'p3.mp3')]);
            const p3  = probe(fs.readFileSync(path.join(TMP, 'p3.mp3')));
            const n3  = pages[3].length;
            const exp = n3 * (0.9 * 2 + 0.6 + 0.5 + 0.6 + 1.3) + 1.3;
            ok(ex.status === 0 && p3.errors === '' && Math.abs(p3.dur - exp) < exp * 0.05, 'ZIP 里的 MP3 能播, 英英中都在', p3.dur + ' vs ' + exp.toFixed(1));
            const note = await page.evaluate(() => document.querySelector('.bk-top + .ax-note')?.textContent || '');
            ok(/4 个 MP3/.test(note) && !/没读出来/.test(note), '结果写明几个文件', note);
            ok(!(await page.$('#bk-b-cancel')), '取消按钮用完收起');
            // 超过 30 页: 不导, 让分批
            await page.click('#bk-audio');
            await page.click('[data-axbatch]');
            await page.fill('#bk-b-from', '1');
            await page.fill('#bk-b-to', '40');
            let got = false;
            page.on('download', () => { got = true; });
            await page.click('#bk-b-go');
            await page.waitForTimeout(400);
            const n2 = await page.evaluate(() => [...document.querySelectorAll('.ax-note, #toast-container .toast')].map(e => e.textContent).join(' | '));
            ok(!got && /最多 30 页/.test(n2), '一次超过 30 页: 提示分批', n2);
            ok(!errors.length, '无页面错误', errors.join(' | '));
            await ctx.close();
        }

        sec('打印');
        {
            const { ctx, page, errors } = await fresh(browser, base, null);
            await page.evaluate(() => { window.__printed = 0; window.print = () => { window.__printed++; window.__title = document.title; }; });
            await page.click('.nav-tab[data-nav="lessons"]');
            await page.evaluate(() => Lessons.open('S0001', 'read'));
            await page.waitForSelector('#ls-print');
            await page.click('#ls-print');
            ok(await page.evaluate(() => window.__printed) === 1, '调用了 window.print');
            ok(await page.evaluate(() => window.__title) === 'S0001 p001-005 #0003-0136 A Term Abroad', '打印时网页标题 = 存 PDF 的文件名',
               await page.evaluate(() => window.__title));
            const info = await page.evaluate(() => {
                const s = document.getElementById('ls-print-sheet');
                return { h1: s.querySelector('h1').textContent, paras: s.querySelectorAll('.pr-para').length,
                         bold: s.querySelectorAll('.pr-text b').length, rows: s.querySelectorAll('.pr-words .pr-w').length,
                         zh: s.querySelectorAll('.pr-zh').length, text: s.textContent };
            });
            ok(info.h1 === S1.title, '标题', info.h1);
            ok(info.paras === S1.paras.length, '全部段落', info.paras + '/' + S1.paras.length);
            ok(S1_SENTS.every(t => info.text.replace(/\s+/g, ' ').includes(t)), '每一句都在打印稿里');
            ok(info.bold >= S1.words.length - 2, '目标词加粗', info.bold + '/' + S1.words.length);
            ok(info.rows === S1.words.length, '末尾目标词表', info.rows);
            ok(info.zh === 0, '译文没开时不印译文');
            await page.emulateMedia({ media: 'print' });
            ok(await page.isVisible('#ls-print-sheet') && !(await page.isVisible('#ls-export-audio')),
               '打印媒体下只显示打印稿');
            await page.emulateMedia({ media: 'screen' });
            ok(!(await page.isVisible('#ls-print-sheet')), '屏幕上看不到打印稿');
            await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
            ok(/VocabPeak/.test(await page.title()), '打印完标题恢复', await page.title());
            await page.click('#ls-read-zh-all');
            await page.click('#ls-print');
            const zh = await page.evaluate(() => document.querySelectorAll('#ls-print-sheet .pr-zh').length);
            ok(zh === S1.paras.length, '译文开着时逐段附译文', zh);
            ok(!errors.length, '无页面错误', errors.join(' | '));
            await ctx.close();
        }

        sec('窄屏不溢出');
        {
            const ctx  = await browser.newContext({ viewport: { width: 390, height: 800 } });
            const page = await ctx.newPage();
            await page.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, r => r.abort());
            await page.goto(base + '/__seed__');
            await page.evaluate(seedKid);
            await page.goto(base + '/index.html', { waitUntil: 'load' });
            await page.waitForTimeout(1500);
            await page.evaluate(() => Stories.check(true));
            await page.waitForTimeout(800);
            await page.click('.nav-tab[data-nav="lessons"]');
            await page.evaluate(() => Lessons.open('S0001', 'read'));
            await page.waitForSelector('#ls-print');
            const w1 = await page.evaluate(() => document.documentElement.scrollWidth);
            await page.click('.nav-tab[data-nav="book"]');
            await page.waitForSelector('#bk-audio');
            const w2 = await page.evaluate(() => document.documentElement.scrollWidth);
            ok(w1 <= 390 && w2 <= 390, '阅读页与默写本 390px 不横向溢出', w1 + ' / ' + w2);
            await ctx.close();
        }
    } catch (e) {
        ok(false, '异常', e && e.stack);
    } finally {
        await browser.close();
        srv.close();
        fs.rmSync(TMP, { recursive: true, force: true });
        done('导出音频与打印');
    }
});
