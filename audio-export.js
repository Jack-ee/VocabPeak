// ============================================================
// audio-export.js — 导出 MP3 (v155)
// ------------------------------------------------------------
// 把音频包里已下载的片段拼成一个 MP3 文件, 拷到孩子的手机 / 播放器上离线听。
//   • AI 短文 / 课文: 整篇按句拼接, 句间短停顿、段间长停顿 (短文用固定朗读者)
//   • 默写本一页两种版式 (v156): 听记版 = 英 · 英 · 中文释义, 节奏紧凑, 平时听;
//     默写版 = 慢速读两遍, 后面留 5 秒写。中文和慢速发音音频包里没有, 经 TTS
//     代理在线合成 (gpt-4o-mini-tts 不理 speed 参数, 慢速靠 instructions), 合成过的缓存在本机
//   • v160: 默写本批量导出 —— 选页码范围 (一次最多 30 页) 和版式, 打成一个 ZIP (每页一个 MP3)
//   • v158: 中文释义随音频包发布 (生成器 z- 分片, 释义整理规则 zhSpeech 与生成器 zh_speech
//     逐行一致), 不再依赖在线合成; 选版式菜单里先告诉你这台设备能不能读出中文
//   • 音频包里没有的 (没下载 / 不是最新), 用神经语音缓存或经 TTS 代理现合成兜底;
//     结果写在工具条下方一行, 不只是一闪而过的 toast
// 为什么不录系统 TTS: 浏览器的 speechSynthesis 不能输出到文件, 只能播。
// 音频包片段由生成器统一转成 24 kHz 单声道 48 kbps CBR、无 ID3 / Xing 头, 所以
// 帧可以直接首尾相接; 停顿用同一帧头的「静音帧」(侧信息全 0, 解码为无声) 补齐,
// 不需要编码器。旧片段带 ID3 / Xing 头的会先剥掉。纯函数部分 (MP3) 供测试直接调用。
// ============================================================
window.AudioExport = (function () {
    'use strict';

    // ─── MP3 帧 ─────────────────────────────────────────────
    const BR1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
    const BR2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
    const SR  = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

    /** Parses a Layer III frame header at offset i; null if there is none. */
    function frameAt(b, i) {
        if (i + 4 > b.length || b[i] !== 0xFF || (b[i + 1] & 0xE0) !== 0xE0) return null;
        const ver   = (b[i + 1] >> 3) & 3;
        const layer = (b[i + 1] >> 1) & 3;
        const bri   = b[i + 2] >> 4;
        const sri   = (b[i + 2] >> 2) & 3;
        if (ver === 1 || layer !== 1 || bri === 0 || bri === 15 || sri === 3) return null;
        const mpeg1 = ver === 3;
        const kbps  = (mpeg1 ? BR1 : BR2)[bri];
        const rate  = SR[ver][sri];
        const pad   = (b[i + 2] >> 1) & 1;
        const mono  = (b[i + 3] >> 6) === 3;
        const size  = Math.floor((mpeg1 ? 144000 : 72000) * kbps / rate) + pad;
        return {
            size   : size,
            rate   : rate,
            samples: mpeg1 ? 1152 : 576,
            side   : mpeg1 ? (mono ? 17 : 32) : (mono ? 9 : 17),
            crc    : (b[i + 1] & 1) === 0,
        };
    }

    /** Lists the audio frames of one MP3 clip, skipping ID3v2/ID3v1 tags and Xing/Info/VBRI frames. */
    function frames(bytes) {
        const b   = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        let   i   = 0;
        let   end = b.length;
        if (end >= 128 && b[end - 128] === 0x54 && b[end - 127] === 0x41 && b[end - 126] === 0x47) end -= 128;
        while (i + 10 <= end && b[i] === 0x49 && b[i + 1] === 0x44 && b[i + 2] === 0x33) {
            const sz = ((b[i + 6] & 0x7F) << 21) | ((b[i + 7] & 0x7F) << 14) | ((b[i + 8] & 0x7F) << 7) | (b[i + 9] & 0x7F);
            i += 10 + sz + ((b[i + 5] & 0x10) ? 10 : 0);
        }
        const out = [];
        while (i + 4 <= end) {
            const f = frameAt(b, i);
            if (!f || i + f.size > end) { i++; continue; }
            const tag = i + 4 + (f.crc ? 2 : 0) + f.side;
            const id  = String.fromCharCode(b[tag], b[tag + 1], b[tag + 2], b[tag + 3]);
            const id2 = String.fromCharCode(b[i + 36], b[i + 37], b[i + 38], b[i + 39]);
            if (!(out.length === 0 && (id === 'Xing' || id === 'Info' || id2 === 'VBRI'))) {
                out.push({ at: i, size: f.size, rate: f.rate, samples: f.samples, head: b.subarray(i, i + 4) });
            }
            i += f.size;
        }
        return out;
    }

    /** Builds one silent frame from a reference header (no CRC, no padding, zeroed side info). */
    function silentFrame(head) {
        const h = new Uint8Array([head[0], head[1] | 1, head[2] & 0xFD, head[3]]);
        const f = frameAt(h, 0);
        const s = new Uint8Array(f.size);
        s.set(h, 0);
        return { bytes: s, ms: f.samples * 1000 / f.rate };
    }

    /** Joins MP3 clips and {gap: ms} pauses into one MP3; returns {bytes, seconds, clips}. */
    function concat(parts) {
        const items = (parts || []).map(p => (p && p.gap != null) ? p : { fr: frames(p), src: p });
        const ref   = items.find(x => x.fr && x.fr.length);
        if (!ref) return { bytes: new Uint8Array(0), seconds: 0, clips: 0 };
        const sil   = silentFrame(ref.fr[0].head);
        const rate  = ref.fr[0].rate;
        const chunks = [];
        let   total  = 0;
        let   secs   = 0;
        let   clips  = 0;
        items.forEach(x => {
            if (x.gap != null) {
                const n = Math.round(Math.max(0, Number(x.gap) || 0) / sil.ms);
                for (let k = 0; k < n; k++) { chunks.push(sil.bytes); total += sil.bytes.length; }
                secs += n * sil.ms / 1000;
                return;
            }
            if (!x.fr.length || x.fr[0].rate !== rate) return;    // 采样率不同的片段拼进去会变调, 跳过
            const b = x.src instanceof Uint8Array ? x.src : new Uint8Array(x.src);
            clips++;
            x.fr.forEach(f => {
                chunks.push(b.subarray(f.at, f.at + f.size));
                total += f.size;
                secs  += f.samples / f.rate;
            });
        });
        const out = new Uint8Array(total);
        let   o   = 0;
        chunks.forEach(c => { out.set(c, o); o += c.length; });
        return { bytes: out, seconds: secs, clips: clips };
    }

    // ─── 从音频包取片段 ─────────────────────────────────────
    /** Fetches one clip, trying the given voices first, then the last voice used, then any voice in the pack. */
    async function clipFor(text, voices, state) {
        const P = window.TTSPack;
        if (!P || !P.getClip) return null;
        const tried = new Set();
        const order = [].concat(voices || [], state.voice ? [state.voice] : []);
        for (const v of order) {
            if (!v || tried.has(v)) continue;
            tried.add(v);
            const b = await P.getClip(text, v);
            if (b) { state.voice = v; return b; }
        }
        const any = (await P.getCachedVoices(text)) || [];
        for (const v of any) {
            if (tried.has(v)) continue;
            const b = await P.getClip(text, v);
            if (b) { state.voice = v; return b; }
        }
        return null;
    }
    async function blobBytes(b) {
        if (b.arrayBuffer) return new Uint8Array(await b.arrayBuffer());
        return new Uint8Array(await new Response(b).arrayBuffer());
    }

    /** Builds an MP3 from a script of {text, voices, alt} and {gap} items; returns {bytes, seconds, missing, synth}. */
    async function build(script, onProgress) {
        const state   = { voice: '' };
        const parts   = [];
        const missing   = [];
        let   missingZh = 0;
        const total     = script.filter(it => it.text).length;
        const fb      = { ok: !!(window.App && window.App.exportClip), dead: false, n: 0, err: '' };
        let   done    = 0;
        for (const it of script) {
            if (it.gap != null) { parts.push({ gap: it.gap }); continue; }
            // 神经语音缓存 / 经 TTS 代理现合成 (同一朗读者); 一次合成失败就不再试
            const online = async () => {
                if (!fb.ok || fb.dead) return null;
                try {
                    const b = await window.App.exportClip(it.text, (it.voices || [])[0] || state.voice, it.tts);
                    if (b) fb.n++;
                    return b;
                } catch (e) {
                    fb.dead = true;
                    fb.err  = (e && e.message) || String(e);
                    console.warn('[AudioExport] 在线合成失败, 不再尝试:', fb.err);
                    return null;
                }
            };
            let blob = null;
            // online: 'only' = 只能在线 (中文释义); 'first' = 优先在线 (慢速版), 不行再用音频包
            if (it.online) blob = await online();
            if (!blob && it.online !== 'only') {
                blob = await clipFor(it.text, it.voices, state);
                if (!blob && it.alt && it.alt !== it.text) blob = await clipFor(it.alt, it.voices, state);
                if (!blob && !it.online) blob = await online();
            }
            done++;
            if (typeof onProgress === 'function') onProgress(done, total);
            if (!blob) {
                missing.push(it.zh ? '(中文) ' + it.text : it.text);
                if (it.zh) missingZh++;
                parts.push(null);
                continue;
            }
            parts.push(await blobBytes(blob));
        }
        // 缺片段的位置连同紧跟的停顿一起去掉, 不留一大段空白
        const kept = [];
        parts.forEach((p, i) => {
            if (p === null) return;
            if (p.gap != null && i > 0 && parts[i - 1] === null) return;
            kept.push(p);
        });
        const r = concat(kept);
        return { bytes: r.bytes, seconds: r.seconds, clips: r.clips, missing: missing, missingZh: missingZh, synth: fb.n, synthErr: fb.err };
    }

    // ─── 版式 ───────────────────────────────────────────────
    const STORY_GAP = { lead: 400, sent: 450, para: 1200, tail: 800 };
    // 默写本两种版式: listen = 听记版 (英 · 英 · 中文, 紧凑); write = 默写版 (慢速读两遍, 留写字时间)
    const PAGE_GAP = {
        listen: { lead: 500, again: 500, zh: 600, next: 1300, tail: 800 },
        write : { lead: 600, again: 1500, write: 5000, tail: 800 },
    };
    const TTS_SLOW = { tag: 'slow', instructions: 'You are an English teacher giving a spelling dictation. Say the word or phrase slowly and very clearly, once. Say nothing else.' };
    const TTS_ZH   = { tag: 'zh', instructions: '用标准普通话清晰自然地朗读这段中文词义, 语速适中, 不要读出别的内容。' };

    /** Script for a whole passage: every sentence in order, one narrator for AI passages. */
    function storyScript(lesson, voices) {
        const v      = lesson && lesson.narrator ? [lesson.narrator] : (voices || []);
        const script = [{ gap: STORY_GAP.lead }];
        (lesson.paras || []).forEach((p, pi) => {
            if (pi > 0) script.push({ gap: STORY_GAP.para });
            (p.sentences || []).forEach((s, si) => {
                if (si > 0) script.push({ gap: STORY_GAP.sent });
                if (s && s.text) script.push({ text: s.text, voices: v });
            });
        });
        script.push({ gap: STORY_GAP.tail });
        return script;
    }

    /** Cleans a book meaning for speech: drops part-of-speech tags and brackets, keeps the first three senses. */
    function zhSpeech(zh) {
        const t = String(zh || '')
            .replace(/[（(][^）)]*[）)]/g, '')
            .replace(/(?:[a-z]+\.\s*)+/gi, ' ')
            .replace(/[&＆]/g, '；');
        const seen = [];
        t.split(/[；;，,、\s]+/).forEach(x => {
            x = x.replace(/[…\.。]+$/g, '').trim();
            if (x && /[\u4e00-\u9fff]/.test(x) && seen.indexOf(x) < 0) seen.push(x);
        });
        return seen.slice(0, 3).join('，');
    }

    /** Script for a dictation-book page: 'listen' = word, word, Chinese; 'write' = slow word twice, then time to write. */
    function pageScript(rows, voices, headOf, mode) {
        const m      = mode === 'listen' ? 'listen' : 'write';
        const g      = PAGE_GAP[m];
        const script = [{ gap: g.lead }];
        rows.forEach(r => {
            const w   = String(r[1] || '').trim();
            if (!w) return;
            const alt = headOf ? headOf(w) : '';
            if (m === 'listen') {
                const zh = zhSpeech(r[3]);
                script.push({ text: w, alt: alt, voices: voices });
                script.push({ gap: g.again });
                script.push({ text: w, alt: alt, voices: voices });
                if (zh) {
                    script.push({ gap: g.zh });
                    script.push({ text: zh, voices: voices, zh: true, tts: TTS_ZH });   // v158: 音频包 z- 分片优先, 再在线
                }
                script.push({ gap: g.next });
            } else {
                script.push({ text: w, alt: alt, voices: voices, online: 'first', tts: TTS_SLOW });
                script.push({ gap: g.again });
                script.push({ text: w, alt: alt, voices: voices, online: 'first', tts: TTS_SLOW });
                script.push({ gap: g.write });
            }
        });
        script.push({ gap: g.tail });
        return script;
    }

    // ─── 保存 ───────────────────────────────────────────────
    // 文件名只用 ASCII: 部分浏览器 / 系统对中文的 blob 下载名回退成「download」(没有扩展名)
    // v161 文件名: 定宽补零, 按名字排序就是按页 / 序号排, 标题放最后 (长短不一)
    const pad = (n, w) => String(Math.max(0, Number(n) || 0)).padStart(w, '0');
    /** Page file base name, e.g. "p016 #0492-0524 listen". */
    function pageName(pg, n0, n1, mode) {
        return 'p' + pad(pg, 3) + ' #' + pad(n0, 4) + '-' + pad(n1, 4) + (mode ? ' ' + mode : '');
    }
    /** Passage file base name: "S0001 p001-005 #0003-0136 A Term Abroad" (no span → "id title"). */
    function lessonName(l) {
        const sp = l && l.kind === 'ai' && window.HSVLex && window.HSVLex.storySpan ? window.HSVLex.storySpan(l) : null;
        const mid = sp ? ' p' + pad(sp.p0, 3) + '-' + pad(sp.p1, 3) + ' #' + pad(sp.n0, 4) + '-' + pad(sp.n1, 4) : '';
        return ((l && l.id) || '') + mid + ' ' + ((l && l.title) || '');
    }
    function safeName(s) {
        return String(s || 'audio').replace(/[^\x20-\x7E]|[\\/:*?"<>|%]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'audio';
    }
    /** Hands the MP3 to the browser as a download. */
    function save(bytes, name, ext, type) {
        const parts = Array.isArray(bytes) ? bytes : [bytes];
        const blob  = new Blob(parts, { type: type || 'audio/mpeg' });
        const url   = URL.createObjectURL(blob);
        const a     = document.createElement('a');
        a.href      = url;
        a.download  = safeName(name) + (ext || '.mp3');
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        setTimeout(() => { try { URL.revokeObjectURL(url); a.remove(); } catch (e) {} }, 60000);
        return a.download;
    }

    // ─── ZIP (批量导出) ─────────────────────────────────────
    // 只存不压 (MP3 本身已压缩, 再压省不了几个字节, 还费手机电): 本地文件头 + 数据,
    // 末尾中央目录。文件名只用 ASCII。返回 Blob 分段, 交给 save(), 不拼成一整块内存。
    let CRC_T = null;
    function crc32(b) {
        if (!CRC_T) {
            CRC_T = new Uint32Array(256);
            for (let n = 0; n < 256; n++) {
                let c = n;
                for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
                CRC_T[n] = c >>> 0;
            }
        }
        let c = 0xFFFFFFFF;
        for (let i = 0; i < b.length; i++) c = CRC_T[(c ^ b[i]) & 0xFF] ^ (c >>> 8);
        return (c ^ 0xFFFFFFFF) >>> 0;
    }
    /** Packs [{name, bytes}] into a stored (uncompressed) ZIP; returns Blob parts. */
    function zipParts(files) {
        const parts = [];
        const cdir  = [];
        let   off   = 0;
        files.forEach(f => {
            const name = new TextEncoder().encode(f.name);
            const crc  = crc32(f.bytes);
            const size = f.bytes.length;
            const lh   = new DataView(new ArrayBuffer(30));
            lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true);
            lh.setUint16(8, 0, true);          lh.setUint16(10, 0, true);
            lh.setUint16(12, 0x21, true);      lh.setUint32(14, crc, true);
            lh.setUint32(18, size, true);      lh.setUint32(22, size, true);
            lh.setUint16(26, name.length, true);
            parts.push(new Uint8Array(lh.buffer), name, f.bytes);
            const ch = new DataView(new ArrayBuffer(46));
            ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true);  ch.setUint16(6, 20, true);
            ch.setUint16(14, 0x21, true);      ch.setUint32(16, crc, true);
            ch.setUint32(20, size, true);      ch.setUint32(24, size, true);
            ch.setUint16(28, name.length, true);
            ch.setUint32(42, off, true);
            cdir.push(new Uint8Array(ch.buffer), name);
            off += 30 + name.length + size;
        });
        const cdSize = cdir.reduce((n, x) => n + x.length, 0);
        const end    = new DataView(new ArrayBuffer(22));
        end.setUint32(0, 0x06054b50, true);
        end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
        end.setUint32(12, cdSize, true);      end.setUint32(16, off, true);
        return parts.concat(cdir, [new Uint8Array(end.buffer)]);
    }

    function mmss(sec) {
        const s = Math.round(sec);
        return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
    }
    function toast(msg, ms) { window.App?.showToast?.(msg, ms); }

    // 结果写在工具条下方一行 (toast 一闪就没, 孩子家长容易错过), 同时也 toast
    function notify(btn, msg, bad) {
        toast(msg, 5000);
        const bar = btn && btn.closest && btn.closest('.ls-read-bar, .bk-top');
        if (!bar) return;
        let el = bar.nextElementSibling;
        if (!el || !el.classList.contains('ax-note')) {
            el = document.createElement('div');
            el.className = 'ax-note';
            bar.parentNode.insertBefore(el, bar.nextSibling);
        }
        el.classList.toggle('ax-bad', !!bad);
        el.textContent = msg;
    }

    // 导出流程: 按钮显示进度, 结束后恢复; 没音频、缺片段时说清楚怎么办
    let busy = false;
    async function run(btn, script, name) {
        if (busy) return null;
        busy = true;
        const label = btn ? btn.innerHTML : '';
        if (btn) { btn.disabled = true; btn.textContent = '导出中…'; }
        try {
            const st = window.TTSPack && window.TTSPack.status ? await window.TTSPack.status() : null;
            const r  = await build(script, (k, n) => { if (btn) btn.textContent = '导出中 ' + k + '/' + n; });
            if (!r.clips) {
                const why = !st
                    ? '这台设备还没下载音频包, 导出不了。到 设置 → 语音 点「下载音频包」(需要先填 TTS 代理地址), 下完再点「导出音频」。'
                    : '音频包里没有这些内容的录音 (可能音频包不是最新)。到 设置 → 语音 再点一次「下载音频包」更新后重试。';
                notify(btn, why + (r.synthErr ? ' 在线合成也失败了: ' + r.synthErr : ''), true);
                return r;
            }
            const file = save(r.bytes, name);
            const kb   = r.bytes.length / 1024;
            const size = kb >= 1024 ? (kb / 1024).toFixed(1) + ' MB' : Math.round(kb) + ' KB';
            let   msg  = '已导出 ' + file + ' (' + mmss(r.seconds) + ', ' + size + '), 在浏览器的下载里。';
            if (r.synth)          msg += ' 其中 ' + r.synth + ' 处音频包里没有, 已在线合成。';
            const mEn  = r.missing.length - (r.missingZh || 0);
            if (mEn > 0)     msg += ' ' + mEn + ' 处没有录音, 已跳过 (更新音频包后再导出可补齐)。';
            if (r.missingZh) msg += ' ' + r.missingZh + ' 个中文释义没读出来: ' + ZH_HOWTO
                + (r.synthErr ? ' (在线合成失败: ' + r.synthErr + ')' : '');
            notify(btn, msg, false);
            if (r.missing.length) console.log('[AudioExport] 缺片段:', r.missing);
            r.file = file;
            return r;
        } catch (e) {
            console.error('[AudioExport] 导出失败', e);
            notify(btn, '导出失败: ' + (e && e.message || e), true);
            return null;
        } finally {
            busy = false;
            if (btn) { btn.disabled = false; btn.innerHTML = label; }
        }
    }

    /** Exports a passage (AI story or textbook lesson) as one MP3. */
    function exportLesson(lesson, btn) {
        const voices = window.App?.getPackVoices?.() || [];
        const name   = lessonName(lesson);
        return run(btn, storyScript(lesson, voices), name);
    }

    const ZH_HOWTO = '中文释义随音频包发布: 到 设置 → 语音 点「下载音频包」更新 (全书中文约 34 MB, 要手动下一次); 或在 设置 → 语音 填 OpenAI 密钥和 TTS 代理, 在线合成。';

    /** Checks whether Chinese meanings for these rows can be exported: {pack, online, ok}. */
    async function zhStatus(rows) {
        const P      = window.TTSPack;
        const sample = (rows || []).map(r => zhSpeech(r[3])).filter(Boolean).slice(0, 3);
        let   pack   = false;
        if (P && P.getCachedVoices) {
            for (const t of sample) {
                if (((await P.getCachedVoices(t)) || []).length) { pack = true; break; }
            }
        }
        const online = !!(window.App && window.App.exportTtsReady && window.App.exportTtsReady());
        return { pack: pack, online: online, ok: pack || online, howto: ZH_HOWTO };
    }

    // 批量导出: 一次最多 BATCH_MAX 页 (默写版一页约 2 MB, 30 页两个版式约 70 MB, 手机内存吃得消)
    const BATCH_MAX = 30;
    let   cancelReq = false;
    /** Asks a running batch export to stop after the current page. */
    function cancelBatch() { cancelReq = true; }

    /** Exports pages from..to as one ZIP of MP3s (one per page and mode); modes = ['listen'] / ['write'] / both. */
    async function exportPages(from, to, modes, rowsOf, headOf, btn) {
        if (busy) return null;
        const lo = Math.max(1, Math.min(from, to)), hi = Math.max(from, to);
        if (hi - lo + 1 > BATCH_MAX) {
            notify(btn, '一次最多 ' + BATCH_MAX + ' 页 (手机内存有限), 请分几次导出, 例如 ' + lo + '–' + (lo + BATCH_MAX - 1) + '。', true);
            return null;
        }
        const ms     = (modes && modes.length ? modes : ['listen']).filter(m => m === 'listen' || m === 'write');
        const voices = window.App?.getPackVoices?.() || [];
        busy = true; cancelReq = false;
        const label = btn ? btn.innerHTML : '';
        if (btn) btn.disabled = true;
        const files = [];
        let   secs = 0, empty = 0, missEn = 0, missZh = 0, synth = 0, err = '';
        try {
            outer:
            for (let pg = lo; pg <= hi; pg++) {
                const rows = rowsOf(pg);
                const n0   = rows.length ? rows[0][0] : 0;
                const n1   = rows.length ? rows[rows.length - 1][0] : 0;
                for (const m of ms) {
                    if (cancelReq) break outer;
                    const r = await build(pageScript(rows, voices, headOf, m), (k, n) => {
                        if (btn) btn.textContent = '打包中 第 ' + pg + ' 页 (' + (pg - lo + 1) + '/' + (hi - lo + 1) + ') ' + Math.round(k * 100 / n) + '%';
                    });
                    if (!r.clips) { empty++; continue; }
                    files.push({ name: safeName(pageName(pg, n0, n1, m)) + '.mp3', bytes: r.bytes });
                    secs   += r.seconds;
                    missZh += r.missingZh || 0;
                    missEn += r.missing.length - (r.missingZh || 0);
                    synth  += r.synth || 0;
                    if (r.synthErr) err = r.synthErr;
                }
            }
            if (!files.length) {
                notify(btn, cancelReq ? '已取消。' : '这些页在音频包里都没有录音, 先到 设置 → 语音 点「下载音频包」。', true);
                return { files: 0 };
            }
            const tag  = ms.length > 1 ? 'listen+write' : ms[0];
            const name = 'p' + pad(lo, 3) + '-' + pad(hi, 3) + ' ' + tag;
            const zp   = zipParts(files);
            const size = zp.reduce((n, x) => n + x.length, 0);
            const file = save(zp, name, '.zip', 'application/zip');
            let   msg  = (cancelReq ? '已取消, 已完成的部分照样导出: ' : '已导出 ') + file + ' (' + files.length + ' 个 MP3, 共 '
                       + mmss(secs) + ', ' + (size / 1048576).toFixed(1) + ' MB), 在浏览器的下载里, 解压后拷到孩子的设备。';
            if (synth)  msg += ' 其中 ' + synth + ' 处在线合成。';
            if (missEn) msg += ' ' + missEn + ' 处英文没有录音, 已跳过。';
            if (missZh) msg += ' ' + missZh + ' 个中文释义没读出来: ' + ZH_HOWTO + (err ? ' (在线合成失败: ' + err + ')' : '');
            if (empty)  msg += ' ' + empty + ' 个文件因为整页没有录音没导出。';
            notify(btn, msg, false);
            return { files: files.length, file: file, bytes: size, seconds: secs, missingZh: missZh };
        } catch (e) {
            console.error('[AudioExport] 批量导出失败', e);
            notify(btn, '批量导出失败: ' + (e && e.message || e), true);
            return null;
        } finally {
            busy = false; cancelReq = false;
            if (btn) { btn.disabled = false; btn.innerHTML = label; }
        }
    }

    /** Exports one dictation-book page; mode 'listen' (word, word, Chinese) or 'write' (slow, with writing pauses). */
    function exportPage(pg, rows, btn, headOf, mode) {
        const m      = mode === 'listen' ? 'listen' : 'write';
        const voices = window.App?.getPackVoices?.() || [];
        const n0     = rows.length ? rows[0][0] : 0;
        const n1     = rows.length ? rows[rows.length - 1][0] : 0;
        const name   = pageName(pg, n0, n1, m);
        return run(btn, pageScript(rows, voices, headOf, m), name);
    }

    return {
        exportLesson: exportLesson,
        exportPage  : exportPage,
        exportPages : exportPages,
        cancelBatch : cancelBatch,
        isBusy      : () => busy,
        zipParts    : zipParts,
        crc32       : crc32,
        BATCH_MAX   : BATCH_MAX,
        build       : build,
        storyScript : storyScript,
        pageScript  : pageScript,
        frames      : frames,
        concat      : concat,
        silentFrame : silentFrame,
        safeName    : safeName,
        pageName    : pageName,
        lessonName  : lessonName,
        zhSpeech    : zhSpeech,
        zhStatus    : zhStatus,
    };
})();
