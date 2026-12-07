// ============================================================
// app.js — VocabPeak main bootstrap
// ============================================================
// Responsibilities:
//   1. Expose window.App — the shared helper surface used by every
//      module: showToast, speak/stopSpeak, openSettings,
//      updateNotebookBadge, refreshStats.
//   2. On DOMContentLoaded, initialize every feature module
//      (MyWords, ExpressionCoach, SentenceDrill, WritingLab,
//      VocabDrill, Reader, SpeakingCoach).
//   3. Wire the top-level nav (tab switching) and the Settings +
//      Notebook modals and all their controls.
// ============================================================

(function() {
    'use strict';

    // ─── Toast ──────────────────────────────────────────────
    function showToast(msg, ms) {
        const dur       = Math.max(1500, Number(ms) || 2200);
        const host      = document.getElementById('toast-container');
        if (!host) { console.log('[toast]', msg); return; }

        const el         = document.createElement('div');
        el.className     = 'toast';
        el.textContent   = String(msg == null ? '' : msg);
        host.appendChild(el);

        // Trigger enter animation on next frame
        requestAnimationFrame(() => el.classList.add('toast-show'));

        setTimeout(() => {
            el.classList.remove('toast-show');
            setTimeout(() => el.remove(), 250);
        }, dur);
    }

    // ─── Speech synthesis ───────────────────────────────────
    // Android quirk: speechSynthesis.getVoices() often returns [] on
    // first call; voices arrive asynchronously via onvoiceschanged.
    // We keep a cached voice list and resolve a usable voice lazily.
    let cachedVoices = [];
    function refreshVoices() {
        try {
            cachedVoices = window.speechSynthesis?.getVoices?.() || [];
        } catch {
            cachedVoices = [];
        }
        return cachedVoices;
    }
    if ('speechSynthesis' in window) {
        refreshVoices();
        window.speechSynthesis.onvoiceschanged = () => {
            refreshVoices();
            // If Settings is open, repopulate the voice dropdown
            populateVoiceSelect();
        };
    }

    // Preferred voice substrings, in priority order. We check voice.name
    // for these (case-insensitive). Google and newer Microsoft voices
    // are dramatically less robotic than the old Microsoft David/Zira
    // bundled with Windows — those mechanical pauses at every comma are
    // a known problem with older SAPI5 voices.
    const PREFERRED_EN_VOICES = [
        'Google US English',
        'Google UK English Female',
        'Google UK English Male',
        'Microsoft Aria',       // Windows 11 online
        'Microsoft Jenny',      // Windows 11 online
        'Microsoft Guy',
        'Samantha',             // macOS / iOS
        'Karen',                // macOS en-AU
        'Daniel',               // macOS en-GB
        'Microsoft Mark',       // less robotic than David
        'Microsoft Zira'        // fallback — still better than David for some sentences
    ];

    function resolveVoice() {
        const wanted = window.DB?.getPref?.('tts_voice', '') || '';
        const voices = cachedVoices.length ? cachedVoices : refreshVoices();

        // User explicitly picked a voice — honor it.
        if (wanted && wanted !== '__default__') {
            return voices.find(v => v.voiceURI === wanted)
                || voices.find(v => v.name === wanted)
                || null;
        }

        // System Default: try to find a natural-sounding English voice
        // before falling back to whatever the OS chose (often robotic).
        for (const pref of PREFERRED_EN_VOICES) {
            const match = voices.find(v => (v.name || '').toLowerCase().includes(pref.toLowerCase()));
            if (match) return match;
        }
        return null;  // ultimate fallback — let the browser decide
    }

    // speakNative(text, rate?, onEnd?, opts?) — Web Speech API path.
    //   opts.lang — 'en-US' (default) | 'zh-CN' | BCP-47 tag.
    //   When lang is non-default English, we pick a matching voice from
    //   the available voices list; on Android where getVoices()==[], we
    //   still set utterance.lang so the system default TTS picks the
    //   right engine.
    // v137: 话语序号 —— 旧话语的 onend/onerror 回调不得推进新链条。
    // 配合 cancel/speak 隔拍, 根治自动播放"第一个有声、后面无声且
    // 快速跳过"的 Chrome 竞态 (详见 speakNative 内注释)。
    let _nativeSeq = 0;

    function speakNative(text, rate, onEnd, opts) {
        if (!text || !('speechSynthesis' in window)) {
            if (typeof onEnd === 'function') onEnd();
            return;
        }
        const wantLang = (opts && opts.lang) || '';
        const seq  = ++_nativeSeq;
        // v144 契约修复 (关键): onEnd 必须恰好被调用一次 —— 调用方可能
        // 在 await 它 (课文播放的 speakAsync 就是), 不调用 = Promise
        // 永久挂起 = "点播放全文只响一句就停"。v137 为拦"快速跳过"在
        // 这里加了抑制式序号守卫 (seq 不等就不 fire / doSpeak 直接
        // return), 等于允许 onEnd 丢失 —— 那是回归的根源。
        // 打断语义交回调用方: playQueue 有 autoplayToken、playSentences
        // 有 playToken, 它们在回调里各自判断要不要继续, 所以照常 fire
        // 不会让"快速跳过"复发。真正修好快速跳过的是下面"仅在引擎忙时
        // cancel + 隔 80ms 再 speak", 那部分原样保留。
        let fired = false;
        const fire = () => {
            if (fired) return;                 // 恰好一次 (onend/onerror 可能都来)
            fired = true;
            if (typeof onEnd === 'function') onEnd();
        };
        const doSpeak = () => {
            if (seq !== _nativeSeq) { fire(); return; }   // 已被接管: 也要放行调用方
            try {
                const u = new SpeechSynthesisUtterance(String(text));

                // Voice / lang selection
                if (wantLang) {
                    // Caller specified a language — find a voice matching it
                    const voices = refreshVoices();
                    const match  = voices.find(v => (v.lang || '').toLowerCase().startsWith(wantLang.toLowerCase().split('-')[0]));
                    if (match) u.voice = match;
                    u.lang = wantLang;
                } else {
                    const v = resolveVoice();
                    if (v) u.voice = v;
                    u.lang = (v && v.lang) || 'en-US';
                }

                u.rate    = Number(rate) || parseFloat(window.DB?.getPref?.('speech_speed', '0.9')) || 0.9;
                u.pitch   = 1.05;   // slight lift helps voices like Google US English sound less flat
                u.volume  = 1;
                // onend 与 onerror 都收敛到 fire (内部去重, 恰好一次):
                // 正常读完、被 cancel 打断、引擎报错, 调用方都会被放行,
                // 绝不留下无人 resolve 的 Promise。
                u.onend   = fire;
                u.onerror = fire;
                _nativeKeepAlive(seq);
                window.speechSynthesis.speak(u);
            } catch (e) {
                console.warn('[speak] failed:', e);
                fire();
            }
        };
        // v137 修复: cancel() 之后同步 speak() 是 Chrome 的经典竞态 ——
        // 引擎会把新话语一并打断并触发其 onerror, 表现为"第一条有声
        // (队列为空时 cancel 是 no-op), 后续每条立即跳过"。自动播放
        // 的队列里中文释义必走本引擎, 一进来就雪崩。修法: 仅在引擎
        // 确有话语时 cancel, 且隔 80ms 再 speak, 给引擎清队列的时间。
        if (window.speechSynthesis.speaking || window.speechSynthesis.pending) {
            try { window.speechSynthesis.cancel(); } catch (e) {}
            setTimeout(doSpeak, 80);
        } else {
            doSpeak();
        }
    }

    // v137: Chrome 桌面版长语音假死坑 —— 单条话语超过 ~15 秒会被
    // 引擎静默暂停 (不触发任何事件), 自动播放读长例句时表现为卡死。
    // 播放期间每 10 秒 resume 一次, 话语结束或被新话语接管后自然停。
    function _nativeKeepAlive(seq) {
        const tick = () => {
            if (seq !== _nativeSeq) return;
            if (!window.speechSynthesis.speaking) return;
            try { window.speechSynthesis.resume(); } catch (e) {}
            setTimeout(tick, 10000);
        };
        setTimeout(tick, 10000);
    }

    // ─── OpenAI neural TTS (optional, online) ────────────────
    // Device voices read full sentences with flat, robotic prosody.
    // When the user opts in (Settings → Voice engine → Neural), speech
    // is routed through OpenAI's gpt-4o-mini-tts, which sounds far more
    // natural. Synthesised clips are cached two ways:
    //   • in memory  — instant re-play within the session
    //   • IndexedDB  — survives reloads, so each unique text is fetched
    //                  from OpenAI at most once per device, ever; after
    //                  the first pass autoplay needs no network at all.
    // Transient failures (rate-limit 429, flaky network) are retried
    // with backoff before giving up; only then does it fall back to the
    // device voice. This prevents the "half OpenAI, half robotic" mix
    // that happens when one segment fails and silently downgrades.
    const OPENAI_TTS_URL = 'https://api.openai.com/v1/audio/speech';
    const NEURAL_VOICES  = ['alloy', 'ash', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer'];
    // Voices the pack generator accepts. The user picks a subset in
    // Settings; that subset drives both cloud generation and rotation.
    const PACK_VOICE_LIST    = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse'];
    // v147: 默认值对齐线上音频包实际构建的音色 (tools/wordlist.txt 第 5 行)。
    // 原默认 ash/fable/nova/shimmer 与线上包不一致: 一台还没同步过的新设备
    // 若直接导出词表, 云端会给全部条目补合成 shimmer (按词计费)。
    const PACK_VOICE_DEFAULT = ['ash', 'coral', 'echo', 'fable', 'nova'];
    const _ttsCache      = new Map();   // `${voice}|${text}` → object URL (in-memory)
    let   _neuralAudio   = null;        // currently-playing HTMLAudioElement
    let   _neuralAbort   = null;        // AbortController for an in-flight fetch

    // --- Persistent on-device clip store (IndexedDB) ---
    const TTS_DB_NAME   = 'hsv-tts';    // IndexedDB 按 origin 共享，改名以隔离 EMPro
    const TTS_STORE     = 'clips';
    const TTS_MAX_CLIPS = 1500;         // ~45 MB ceiling; oldest evicted past this
    let   _ttsDbPromise = null;

    function ttsDb() {
        if (_ttsDbPromise) return _ttsDbPromise;
        _ttsDbPromise = new Promise((resolve, reject) => {
            let req;
            try { req = indexedDB.open(TTS_DB_NAME, 1); }
            catch (e) { return reject(e); }
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(TTS_STORE)) {
                    const os = db.createObjectStore(TTS_STORE, { keyPath: 'k' });
                    os.createIndex('used', 'used');
                }
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror   = () => reject(req.error);
        });
        return _ttsDbPromise;
    }
    async function ttsCacheGet(key) {
        try {
            const db = await ttsDb();
            return await new Promise((resolve) => {
                const rq = db.transaction(TTS_STORE, 'readonly').objectStore(TTS_STORE).get(key);
                rq.onsuccess = () => resolve(rq.result ? rq.result.blob : null);
                rq.onerror   = () => resolve(null);
            });
        } catch { return null; }
    }
    async function ttsCachePut(key, blob) {
        try {
            const db = await ttsDb();
            await new Promise((resolve) => {
                const tx = db.transaction(TTS_STORE, 'readwrite');
                tx.objectStore(TTS_STORE).put({ k: key, blob: blob, used: Date.now() });
                tx.oncomplete = resolve;
                tx.onerror    = resolve;
            });
            ttsCacheEvict();   // fire-and-forget
        } catch {}
    }
    async function ttsCacheEvict() {
        try {
            const db = await ttsDb();
            const count = await new Promise((res) => {
                const rq = db.transaction(TTS_STORE, 'readonly').objectStore(TTS_STORE).count();
                rq.onsuccess = () => res(rq.result || 0);
                rq.onerror   = () => res(0);
            });
            if (count <= TTS_MAX_CLIPS) return;
            const toDelete = (count - TTS_MAX_CLIPS) + Math.floor(TTS_MAX_CLIPS * 0.2);
            const tx  = db.transaction(TTS_STORE, 'readwrite');
            const idx = tx.objectStore(TTS_STORE).index('used');   // oldest first
            let removed = 0;
            idx.openCursor().onsuccess = (e) => {
                const cur = e.target.result;
                if (cur && removed < toDelete) { cur.delete(); removed++; cur.continue(); }
            };
        } catch {}
    }

    function ttsEngine()   { return window.DB?.getPref?.('tts_engine', 'native') || 'native'; }
    function neuralVoice() {
        const v = window.DB?.getPref?.('tts_neural_voice', 'alloy') || 'alloy';
        return NEURAL_VOICES.includes(v) ? v : 'alloy';
    }
    function neuralKey() {
        // A dedicated TTS key wins; otherwise reuse the chat key when the
        // selected AI provider is OpenAI, so the key isn't entered twice.
        let raw = window.DB?.getPref?.('tts_openai_key', '') || '';
        if (!raw) {
            try {
                if (window.AIEngine?.getProvider?.() === 'openai') raw = window.DB?.getAPIKey?.() || '';
            } catch {}
        }
        // OpenAI keys are plain ASCII. A key pasted with an invisible
        // character (zero-width space, smart quote, full-width letter)
        // makes fetch() throw "non ISO-8859-1 code point" when the key is
        // placed in the Authorization header. Strip anything that is not
        // printable ASCII so the request can always be built.
        const clean = String(raw).replace(/[^\x21-\x7E]/g, '');
        if (clean.length !== String(raw).length && !_keyCleanWarned) {
            _keyCleanWarned = true;
            console.warn('[tts] OpenAI key contained ' +
                         (String(raw).length - clean.length) +
                         ' invalid character(s) \u2014 stripped (re-paste the key if neural still fails)');
        }
        return clean;
    }
    function neuralAvailable() {
        return ttsEngine() === 'neural' && !!neuralKey() && navigator.onLine !== false;
    }

    // OpenAI's API blocks direct browser calls (no CORS headers), so a
    // small pass-through proxy (a Cloudflare Worker) is required. The
    // user pastes its URL in Settings; requests go there instead of to
    // api.openai.com directly. Falls back to the direct URL only so the
    // error path can still report a clear "set the proxy URL" message.
    function ttsEndpoint() {
        const proxy = (window.DB?.getPref?.('tts_proxy_url', '') || '').trim();
        return proxy || OPENAI_TTS_URL;
    }

    // Translate a raw TTS error into a short, human explanation.
    function neuralErrorHint(err) {
        const m = (err && err.message) || String(err || '');
        if (/TTS_HTTP_401|TTS_HTTP_403/.test(m)) return 'API key was rejected — check the key in Settings.';
        if (/TTS_HTTP_429/.test(m))              return 'rate limited — wait a moment, or add API credit at platform.openai.com.';
        if (/TTS_HTTP_400/.test(m))              return 'request rejected (400) by OpenAI.';
        if (/TTS_HTTP_5\d\d/.test(m))            return 'OpenAI server error — try again shortly.';
        if (/Failed to fetch|NetworkError|load failed|ERR_/i.test(m)) {
            const hasProxy = !!(window.DB?.getPref?.('tts_proxy_url', '') || '').trim();
            return hasProxy
                ? 'could not reach the TTS proxy — check the proxy URL and your network.'
                : 'no TTS proxy set — OpenAI blocks direct browser calls. Add the proxy URL in Settings.';
        }
        return m || 'unknown error';
    }

    // Neural failures fall back to the device voice silently so playback
    // never dies — but a fully-silent fallback looks like "the engine
    // switch does nothing". Surface it once per session so the user knows
    // the device voice is a fallback, not the chosen engine.
    let _neuralFailureNotified = false;
    // Logged once if the stored OpenAI key had non-ASCII characters.
    let _keyCleanWarned = false;
    function notifyNeuralFailure(err) {
        if (_neuralFailureNotified) return;
        _neuralFailureNotified = true;
        showToast('神经语音不可用：' + neuralErrorHint(err) + ' Using device voice.');
    }

    // Fetch one clip from OpenAI, retrying transient failures (429 rate
    // limit, 5xx) with backoff. Throws only after retries are exhausted
    // or on a non-retryable error (bad key / bad request).
    async function ttsFetch(text, voice, rate, key, signal, instructions) {
        const req  = {
            model           : 'gpt-4o-mini-tts',
            voice           : voice,
            input           : String(text),
            response_format : 'mp3',
            speed           : Math.max(0.5, Math.min(1.5, Number(rate) || 1))
        };
        if (instructions) req.instructions = String(instructions);   // v156: 导出用
        const body = JSON.stringify(req);
        const endpoint = ttsEndpoint();
        const viaProxy = endpoint !== OPENAI_TTS_URL;
        console.log('[tts] fetch \u2192 voice="' + voice + '" chars=' + String(text).length +
                    ' key=' + (key ? '\u2026' + String(key).slice(-4) : '(none)') +
                    ' via=' + (viaProxy ? 'proxy' : 'DIRECT (will be CORS-blocked)'));
        let lastErr;
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                const resp = await fetch(endpoint, {
                    method : 'POST',
                    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${key}` },
                    body   : body,
                    signal : signal
                });
                console.log('[tts] fetch \u2190 HTTP ' + resp.status + ' voice="' + voice +
                            '" attempt=' + (attempt + 1));
                if (resp.ok) {
                    const blob = await resp.blob();
                    console.log('[tts] ok \u2014 voice="' + voice + '" bytes=' + blob.size);
                    return blob;
                }

                // Non-retryable (bad key 401, bad request 400, …) — fail now.
                // The `noRetry` flag stops the catch below from retrying it.
                if (resp.status !== 429 && resp.status < 500) {
                    const fatal  = new Error('TTS_HTTP_' + resp.status);
                    fatal.noRetry = true;
                    throw fatal;
                }
                // Transient (429 rate limit / 5xx) — wait, then retry.
                lastErr = new Error('TTS_HTTP_' + resp.status);
                if (attempt < 2) {
                    const ra   = parseFloat(resp.headers.get('retry-after'));
                    const wait = ra > 0 ? ra * 1000 : 700 * (attempt + 1);
                    await new Promise(r => setTimeout(r, Math.min(wait, 4000)));
                }
            } catch (e) {
                if (e && e.name === 'AbortError') throw e;   // stopped on purpose
                if (e && e.noRetry)              throw e;   // bad key / bad request
                lastErr = e;                                 // network error — retry
                if (attempt < 2) await new Promise(r => setTimeout(r, 700 * (attempt + 1)));
            }
        }
        throw lastErr || new Error('TTS_FAILED');
    }

    async function speakNeural(text, rate, onEnd) {
        // One-shot onEnd guard — fired by exactly one of: audio end, error.
        let done = false;
        const finish = () => { if (!done) { done = true; if (typeof onEnd === 'function') onEnd(); } };

        const voice  = neuralVoice();
        const key    = neuralKey();
        const cacheK = `${voice}|${text}`;
        try {
            stopSpeak();
            let url = _ttsCache.get(cacheK);
            if (!url) {
                // 1) on-device persistent cache — no network if present
                let blob = await ttsCacheGet(cacheK);
                if (!blob) {
                    // 2) fetch from OpenAI (with retry), then persist
                    _neuralAbort = new AbortController();
                    blob = await ttsFetch(text, voice, rate, key, _neuralAbort.signal);
                    _neuralAbort = null;
                    ttsCachePut(cacheK, blob);   // fire-and-forget
                }
                url = URL.createObjectURL(blob);
                // Bound the in-memory map so a long session doesn't leak.
                if (_ttsCache.size > 80) {
                    const oldest = _ttsCache.keys().next().value;
                    try { URL.revokeObjectURL(_ttsCache.get(oldest)); } catch {}
                    _ttsCache.delete(oldest);
                }
                _ttsCache.set(cacheK, url);
            }
            const audio = new Audio(url);
            // 变速不变调, 与包播放同口径 (合成按自然语速, 播放端调速)
            const nr = Number(rate);
            if (nr && nr > 0 && nr !== 1) {
                try {
                    audio.preservesPitch       = true;
                    audio.webkitPreservesPitch = true;
                    audio.playbackRate         = Math.min(2, Math.max(0.5, nr));
                } catch (e) { /* ignore */ }
            }
            _neuralAudio = audio;
            audio.onended = () => { if (_neuralAudio === audio) _neuralAudio = null; finish(); };
            audio.onerror = () => { if (_neuralAudio === audio) _neuralAudio = null; finish(); };
            await audio.play();
        } catch (err) {
            _neuralAbort = null;
            // Stopped on purpose (navigation, next segment) — do NOT advance
            // the autoplay chain.
            if (err && (err.name === 'AbortError')) return;
            console.warn('[tts] neural failed, using device voice:', err && err.message);
            notifyNeuralFailure(err);
            speakNative(text, rate, finish);
        }
    }

    // v155: 导出音频的兜底 —— 音频包里没有的句子 / 词, 先找神经语音缓存, 再经
    // TTS 代理现合成 (同一朗读者音色)。没配代理或离线时返回 null; 合成失败抛错。
    function exportTtsReady() {
        const proxy = (window.DB?.getPref?.('tts_proxy_url', '') || '').trim();
        // Worker 不存密钥, 由浏览器带上自己的 OpenAI 密钥 —— 没密钥时请求必然 401
        return !!proxy && !!neuralKey() && navigator.onLine !== false;
    }
    // opts.instructions: 朗读要求 (gpt-4o-mini-tts 不理 speed, 慢速 / 中文靠这个);
    // opts.tag 进缓存键, 同一文本的慢速版、中文版与普通版分开缓存。
    async function exportClip(text, voice, opts) {
        const o    = opts || {};
        const v    = NEURAL_VOICES.includes(voice) ? voice : neuralVoice();
        const k    = o.tag ? `${v}|${o.tag}|${text}` : `${v}|${text}`;
        let   blob = await ttsCacheGet(k);
        if (blob) return blob;
        if (!exportTtsReady()) return null;
        blob = await ttsFetch(text, v, 1, neuralKey(), undefined, o.instructions);
        ttsCachePut(k, blob);
        return blob;
    }

    // speak(text, rate?, onEnd?, opts?) — dispatches to the chosen engine.
    function speak(text, rate, onEnd, opts) {
        if (!text) { if (typeof onEnd === 'function') onEnd(); return; }
        const effRate = Number(rate) || parseFloat(window.DB?.getPref?.('speech_speed', '0.9')) || 0.9;
        // Neural (OpenAI) voices read English well but speak Chinese with a
        // strong foreign accent. Chinese text therefore always uses the
        // device's native Chinese voice; neural is reserved for English.
        const langOpt   = (opts && opts.lang) || '';
        const isChinese = /^(zh|cmn)/i.test(langOpt) || /[\u4e00-\u9fff]/.test(text);
        if (isChinese) {
            // Guarantee a Chinese tag so the device path selects a Chinese
            // voice even when the caller passed no lang.
            const zhOpts = Object.assign({}, opts, {
                lang: /^(zh|cmn)/i.test(langOpt) ? langOpt : 'zh-CN'
            });
            speakNative(text, effRate, onEnd, zhOpts);
        } else {
            // English: try the offline pack first so a covered word plays
            // with no key, proxy, or network. A miss (or no pack) falls
            // back to the neural voice, then the device voice.
            const fallback = () => {
                if (neuralAvailable()) speakNeural(text, effRate, onEnd);
                else speakNative(text, effRate, onEnd, opts);
            };
            if (window.TTSPack && window.TTSPack.playWord) {
                window.TTSPack.playWord(text, getPackVoices(), onEnd, effRate)
                    .then(played => { if (!played) fallback(); })
                    .catch(err => {
                        console.log('[pack] playWord error: ' + (err && err.message));
                        fallback();
                    });
            } else {
                console.log('[pack] TTSPack not loaded \u2014 using '
                            + (neuralAvailable() ? 'neural' : 'device') + ' voice');
                fallback();
            }
        }
    }

    // The "Test neural voice" button. Unlike normal playback, this does
    // NOT silently fall back to the device voice — it reports the real
    // outcome (success, or the specific failure) so the user can tell
    // whether the neural engine actually works and why if it doesn't.
    async function previewNeuralVoice() {
        const statusEl = document.getElementById('settings-tts-status');
        const setStatus = (txt) => { if (statusEl) statusEl.textContent = txt; };

        const key = neuralKey();
        if (!key) {
            showToast('请先添加 OpenAI 密钥（或把 OpenAI 设为 AI 提供商）。');
            setStatus('No OpenAI key set.');
            return;
        }
        const btn   = document.getElementById('settings-tts-test');
        const label = btn ? btn.textContent : '';
        if (btn) { btn.disabled = true; btn.textContent = 'Testing\u2026'; }
        const restore = () => { if (btn) { btn.disabled = false; btn.textContent = label || 'Test neural voice'; } };

        const voice  = neuralVoice();
        // A unique sentence each run. The proxy caches audio by request
        // body, so a fixed sample would be served straight from that
        // cache and the test would pass even with an invalid key. A
        // unique sentence forces a real call to OpenAI, so a passing
        // test genuinely means the key works.
        const sample = 'This is a neural voice test, sample number '
                     + Math.floor(Math.random() * 100000) + '.';
        console.log('[tts] TEST clicked \u2014 dropdown pref resolves to voice="' + voice + '"');
        setStatus('Testing voice "' + voice + '"\u2026');
        try {
            stopSpeak();
            const ctrl = new AbortController();
            const blob = await ttsFetch(sample, voice, 1, key, ctrl.signal);
            const url   = URL.createObjectURL(blob);
            const audio = new Audio(url);
            _neuralAudio = audio;
            // Release the object URL once playback finishes (or errors)
            // — the preview clip is one-shot and never replayed, so
            // keeping the URL alive just leaks memory per test click.
            const freeUrl = () => { try { URL.revokeObjectURL(url); } catch {} };
            audio.onended = () => { if (_neuralAudio === audio) _neuralAudio = null; freeUrl(); };
            audio.onerror = () => { if (_neuralAudio === audio) _neuralAudio = null; freeUrl(); };
            await audio.play();
            _neuralFailureNotified = false;            // confirmed working
            // The byte count differs per voice for the same text — if it
            // does NOT change when you switch voices, the request is not
            // varying and that pinpoints the bug.
            const kb = (blob.size / 1024).toFixed(1);
            setStatus('OK \u2014 voice "' + voice + '" \u00b7 ' + kb + ' KB');
            showToast(`神经语音正常 \u2014 正在播放音色 "${voice}".`);
        } catch (err) {
            console.warn('[tts] TEST failed:', err && err.message);
            setStatus('Failed (voice "' + voice + '"): ' + neuralErrorHint(err));
            showToast('神经语音测试失败：' + neuralErrorHint(err));
        } finally {
            restore();
        }
    }

    // ─── Pre-generated pronunciation pack ───────────────────
    // The pack downloads bundled word audio to this device so covered
    // words play with no key, proxy, or live network. The engine lives
    // in tts-pack.js (window.TTSPack); these helpers wire it to the
    // Settings UI.
    async function downloadAudioPack() {
        const btn     = document.getElementById('settings-pack-download');
        const statEl  = document.getElementById('settings-pack-status');
        const setStat = (m) => { if (statEl) statEl.textContent = m; };
        if (!window.TTSPack) { setStat('Audio pack module not loaded.'); return; }
        const label  = btn ? btn.textContent : '';
        let   failed = false;
        if (btn) { btn.disabled = true; btn.textContent = 'Working\u2026'; }
        try {
            await window.TTSPack.download(setStat);
        } catch (err) {
            failed = true;
            console.warn('[pack] download failed:', err && err.message);
            setStat('\u4e0b\u8f7d\u5931\u8d25\uff1a' + packErrorHint(err));
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = label || 'Download audio pack'; }
            // v153: \u5931\u8d25\u65f6\u4fdd\u7559\u5931\u8d25\u539f\u56e0\u3002\u539f\u6765\u8fd9\u91cc\u4e00\u5f8b\u5237\u65b0\u5b89\u88c5\u72b6\u6001, \u539f\u56e0\u88ab
            // \u300c\u5c1a\u672a\u5b89\u88c5\u97f3\u9891\u5305\u300d\u7acb\u523b\u76d6\u6389, \u53ea\u80fd\u5f00\u63a7\u5236\u53f0\u624d\u770b\u5f97\u5230\u3002
            if (!failed) hydratePackStatus();
            hydratePackCoverage();
        }
    }

    // v153: \u628a\u97f3\u9891\u5305\u4e0b\u8f7d\u7684\u539f\u59cb\u62a5\u9519\u7ffb\u6210\u80fd\u7167\u7740\u6539\u7684\u8bdd, \u5e76\u5e26\u4e0a\u5f53\u524d Worker \u5730\u5740\u3002
    // \u5b9e\u9645\u4e8b\u6545: \u65b0\u8bbe\u5907\u7684 TTS \u4ee3\u7406\u5730\u5740\u586b\u6210\u4e86 EMPro \u7684 Worker (empro-tts),
    // \u5b83\u53ea\u8ba4 empro-audio-pack* \u6587\u4ef6\u540d, \u5e94\u7528\u91cc\u53ea\u663e\u793a\u300c\u5c1a\u672a\u5b89\u88c5\u97f3\u9891\u5305\u300d\u3002
    function packErrorHint(err) {
        const msg   = String((err && err.message) || err || '');
        const proxy = (window.DB?.getPref?.('tts_proxy_url', '') || '').trim();
        const where = proxy ? '\uff08\u5f53\u524d TTS \u4ee3\u7406\u5730\u5740\uff1a' + proxy + '\uff09' : '';
        if (!proxy) {
            return '\u5148\u5728\u300c\u795e\u7ecf\u8bed\u97f3\u300d\u91cc\u586b TTS \u4ee3\u7406\u5730\u5740\uff08VocabPeak \u7684 Worker \u5730\u5740\uff09\u3002';
        }
        if (/Unknown or disallowed asset name/i.test(msg)) {
            return '\u8fd9\u4e2a Worker \u4e0d\u63d0\u4f9b VocabPeak \u7684\u97f3\u9891\u5305\uff0c\u591a\u534a\u586b\u6210\u4e86\u522b\u7684\u5e94\u7528\uff08\u5982 EMPro\uff09\u7684 Worker\u3002'
                 + '\u8bf7\u628a TTS \u4ee3\u7406\u5730\u5740\u6539\u6210 VocabPeak \u7684 Worker' + where + '\u3002';
        }
        if (/Origin not allowed/i.test(msg)) {
            return '\u8fd9\u4e2a Worker \u4e0d\u63a5\u53d7\u5f53\u524d\u7f51\u5740\uff0c\u8bf7\u4ece https://jack-ee.github.io/VocabPeak/ \u6253\u5f00\u5e94\u7528' + where + '\u3002';
        }
        if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) {
            return '\u8fde\u4e0d\u4e0a Worker\uff0c\u8bf7\u68c0\u67e5\u7f51\u7edc\u548c TTS \u4ee3\u7406\u5730\u5740' + where + '\u3002';
        }
        return msg + where;
    }

    function hydratePackStatus() {
        const statEl = document.getElementById('settings-pack-status');
        if (!statEl || !window.TTSPack) return;
        window.TTSPack.status().then(s => {
            statEl.textContent = s
                ? '已安装 \u2014 第 ' + s.generation + ' 代, ' + s.clipCount + ' 个片段, '
                  + s.voices.length + ' 个音色'
                  + (s.size ? ', ' + Math.round(s.size / 1048576) + ' MB' : '')
                  + (s.format < 2 ? ' (旧版整包, 点「下载音频包」换成瘦身版)' : '')
                  + (s.partial ? ' (上次有分片没下好, 可再点一次)' : '')
                  + (s.pruneHeld ? ' (有 ' + s.pruneHeld + ' 个过期片段暂未清理)' : '') + '。'
                : '尚未安装音频包。';
        }).catch(() => {});
    }

    // The voices the user picks for the pack. The set is saved as a
    // pref and written into the exported word list, so the cloud
    // generator synthesises exactly these and playback rotates them.
    function getPackVoices() {
        let saved = [];
        try { saved = JSON.parse(window.DB?.getPref?.('pack_voices', '') || '[]'); }
        catch (e) { saved = []; }
        if (!Array.isArray(saved)) saved = [];
        const set    = new Set(saved.map(v => String(v).toLowerCase()));
        const chosen = PACK_VOICE_LIST.filter(v => set.has(v));
        return chosen.length ? chosen : PACK_VOICE_DEFAULT.slice();
    }

    function setPackVoices(voices) {
        const set    = new Set((voices || []).map(v => String(v).toLowerCase()));
        const chosen = PACK_VOICE_LIST.filter(v => set.has(v));
        window.DB?.setPref?.('pack_voices', JSON.stringify(chosen));
        return chosen;
    }

    // Word-index range to synthesise per cloud build, e.g. \"1-50\". Blank
    // means all words. The value is written into the exported word list
    // as a \"# range:\" header; the generator builds only the word blocks
    // whose index falls in the range. Each build is incremental, so the
    // range is just a way to pace a large pack across several runs.
    // Returns a normalised \"LO-HI\" string, or '' for no range.
    function getPackRange() {
        const raw = (window.DB?.getPref?.('pack_range', '') || '').trim();
        return normalizeRange(raw);
    }

    // Accepts \"1-50\", \"1 - 50\", \"1..50\", \"1 50\"; returns \"1-50\" or ''.
    function normalizeRange(raw) {
        const m = String(raw || '')
            .replace(/\u2013|\.\./g, '-')
            .match(/(\d+)\s*[-\s]\s*(\d+)/);
        if (!m) return '';
        let lo = parseInt(m[1], 10);
        let hi = parseInt(m[2], 10);
        if (!(lo > 0) || !(hi > 0)) return '';
        if (lo > hi) { const t = lo; lo = hi; hi = t; }
        return lo + '-' + hi;
    }

    function setPackRange(value) {
        window.DB?.setPref?.('pack_range', normalizeRange(value));
    }

    function hydratePackRange() {
        const el = document.getElementById('settings-pack-range');
        if (!el) return;
        el.value = getPackRange();
    }

    function renderPackVoiceChecks() {
        const box = document.getElementById('settings-pack-voices');
        if (!box) return;
        const chosen = new Set(getPackVoices());
        box.innerHTML = PACK_VOICE_LIST.map(v => {
            const cap = v.charAt(0).toUpperCase() + v.slice(1);
            return '<label style="display:flex;align-items:center;gap:4px;'
                 + 'cursor:pointer;font-size:11px;color:var(--text-secondary)">'
                 + '<input type="checkbox" data-voice="' + v + '"'
                 + (chosen.has(v) ? ' checked' : '') + '> ' + cap + '</label>';
        }).join('');
        box.querySelectorAll('input[data-voice]').forEach(cb => {
            cb.addEventListener('change', onPackVoiceToggle);
        });
    }

    function onPackVoiceToggle() {
        const box = document.getElementById('settings-pack-voices');
        if (!box) return;
        const picked = [];
        box.querySelectorAll('input[data-voice]').forEach(cb => {
            if (cb.checked) picked.push(cb.dataset.voice);
        });
        if (!picked.length) {
            // An empty set would leave nothing to generate; keep one.
            showToast('至少保留一个音色。');
            renderPackVoiceChecks();
            return;
        }
        setPackVoices(picked);
    }

    // Normalise a speakable string the same way the pack generator and
    // the pack key builder do: trim, lowercase, collapse whitespace. This
    // guarantees the key the app looks up matches the key the generator
    // stored, even for multi-word phrases and sentences.
    function _normSpeak(s) {
        return String(s == null ? '' : s).trim().toLowerCase().replace(/\s+/g, ' ');
    }

    // Assign a stable packIndex to every notebook word that lacks one,
    // and persist it. The index is permanent: a word keeps its number
    // across future exports, shuffles, edits, and even after other words
    // are deleted, so an audio-pack range like \"51-100\" always refers to
    // the same 50 words. New words are numbered after the current highest
    // index, in the order they were added.
    function ensurePackIndices() {
        const nb = window.DB?.loadNotebook?.() || [];
        let maxIdx = 0;
        nb.forEach(w => {
            const n = Number(w && w.packIndex) || 0;
            if (n > maxIdx) maxIdx = n;
        });
        const unindexed = nb.filter(w => w && !(Number(w.packIndex) > 0));
        if (!unindexed.length) return nb;
        unindexed.sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0));
        unindexed.forEach(w => { w.packIndex = ++maxIdx; });
        window.DB.saveNotebook(nb);
        return nb;
    }

    // Build one indexed block per notebook word, ordered by packIndex.
    // Each block is { index, word, entries[] }; entries are every English
    // string spoken for that word (the word, its definition, its example
    // sentence, its collocations), normalised and de-duplicated globally
    // so a string is synthesised once. Chinese fields are excluded — they
    // always use the device voice and never the offline pack.
    function notebookSpeechBlocks() {
        const nb     = ensurePackIndices();
        const seen   = new Set();
        const blocks = [];
        nb.slice()
          .sort((a, b) => (Number(a.packIndex) || 0) - (Number(b.packIndex) || 0))
          .forEach(w => {
            if (!w) return;
            const entries = [];
            const add = (s) => {
                const n = _normSpeak(s);
                if (!n || /[\u4e00-\u9fff]/.test(n) || seen.has(n)) return;
                seen.add(n);
                entries.push(n);
            };
            add(w.word);
            add(w.enDef);
            add(w.context);
            (w.collo || '').split(/\s*·\s*/).forEach(add);
            if (entries.length) {
                blocks.push({
                    index   : Number(w.packIndex) || 0,
                    word    : _normSpeak(w.word) || '(word)',
                    entries : entries
                });
            }
          });
        return blocks;
    }

    // The flat list of every speakable string, for the coverage readout.
    // Side-effect free (does not assign or persist indices).
    function notebookSpeechList() {
        const seen = new Set();
        const out  = [];
        const add  = (s) => {
            const n = _normSpeak(s);
            if (!n || /[\u4e00-\u9fff]/.test(n) || seen.has(n)) return;
            seen.add(n);
            out.push(n);
        };
        (window.DB?.loadNotebook?.() || []).forEach(it => {
            if (!it) return;
            add(it.word);
            add(it.enDef);
            add(it.context);
            (it.collo || '').split(/\s*·\s*/).forEach(add);
        });
        // 课文精读语料 (lessons-data.js): 词条原型/课文词形/短语/整句。
        // 这些条目也进音频包，让课文页在无网络、无英文系统语音的
        // 平板上照样能整篇朗读。
        (window.Lessons?.speechEntries?.() || []).forEach(add);
        return out;
    }

    function hydratePackCoverage() {
        const el = document.getElementById('settings-pack-coverage');
        if (!el || !window.TTSPack) return;
        window.TTSPack.coverage(notebookSpeechList()).then(c => {
            el.textContent = c.total
                ? c.total + ' 个条目 \u00b7 ' + c.covered + ' with audio \u00b7 '
                  + c.missing + ' missing'
                : 'No words in your bank yet.';
        }).catch(() => {});
    }

    // Write the word bank to a wordlist.txt download. Each word becomes a
    // block tagged  #@<index> <word>  with a stable index, followed by
    // every English string spoken for it (word, definition, example
    // sentence, collocations). The user replaces tools/wordlist.txt with
    // this file and commits it; the cloud build fills in missing audio.
    // A \"# range:\" header (set in Settings) tells the build to do only
    // one batch of word indices, e.g. 1-50, so a large pack can be built
    // across several runs.
    function exportWordList() {
        const blocks = notebookSpeechBlocks();

        // 课文精读语料追加为一个独立词块，索引接在生词本之后。
        // 条目按生成器口径规范化去重（notebookSpeechBlocks 已占用的
        // 文本不重复出现）。clip 以文本为键缓存，索引变动不会引起
        // 重复合成，所以这里的索引只需接续、无需永久稳定。
        const nbIdxMax = blocks.reduce((m, b) => Math.max(m, b.index), 0);
        {
            const seen = new Set();
            blocks.forEach(b => b.entries.forEach(e => seen.add(e)));
            const entries = [];
            (window.Lessons?.speechEntries?.() || []).forEach(s => {
                const n = _normSpeak(s);
                if (!n || /[\u4e00-\u9fff]/.test(n) || seen.has(n)) return;
                seen.add(n);
                entries.push(n);
            });
            if (entries.length) {
                blocks.push({
                    index   : nbIdxMax + 1,
                    word    : 'lesson-corpus',
                    entries : entries
                });
            }
        }
        if (!blocks.length) { showToast('没有可导出的单词。'); return; }

        const itemCount = blocks.reduce((n, b) => n + b.entries.length, 0);
        const idxMax    = blocks.reduce((m, b) => Math.max(m, b.index), 0);
        const range     = getPackRange();

        const header = [
            '# VocabPeak audio pack - word list',
            '# 已导出 ' + new Date().toISOString().slice(0, 10) + ' from the app.',
            '# Replace tools/wordlist.txt with this file, then commit it.',
            '# Each block is tagged  #@<index> <word>  with a stable index.',
            '# voices: ' + getPackVoices().join(', ')
        ];
        if (range) {
            header.push('# range: ' + range
                        + '   (build only word indices in this range)');
        } else {
            header.push('# (no range set - building all ' + idxMax + ' words; '
                        + 'add e.g.  "# range: 1-50"  to build one batch)');
        }
        header.push('# ' + blocks.length + ' word(s), ' + itemCount + ' 个条目');
        header.push('');

        const lines = [];
        blocks.forEach(b => {
            lines.push('#@' + b.index + ' ' + b.word);
            b.entries.forEach(e => lines.push(e));
        });

        const blob = new Blob([header.concat(lines).join('\n') + '\n'],
                              { type: 'text/plain' });
        const url  = URL.createObjectURL(blob);
        const a    = document.createElement('a');
        a.href     = url;
        a.download = 'wordlist.txt';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) {} }, 1000);
        showToast('已导出 ' + blocks.length + ' 个词块 / '
                  + itemCount + ' 个条目' + (range ? ' \u00b7 范围 ' + range : '')
                  + '.');
    }

    function stopSpeak() {
        _nativeSeq++;   // v137: 使未决的 onend/onerror 失效, 主动停止后不推进链条
        try { window.speechSynthesis?.cancel?.(); } catch {}
        try { if (_neuralAbort) { _neuralAbort.abort(); _neuralAbort = null; } } catch {}
        try {
            if (_neuralAudio) {
                _neuralAudio.pause();
                _neuralAudio.onended = null;
                _neuralAudio.onerror = null;
                _neuralAudio = null;
            }
        } catch {}
        try { window.TTSPack?.stop?.(); } catch {}
    }

    // ─── Header stats ───────────────────────────────────────
    function updateNotebookBadge() {
        const nb        = window.DB?.loadNotebook?.() || [];
        const count     = nb.length;

        const headerEl  = document.getElementById('stat-notebook');
        if (headerEl) headerEl.textContent = String(count);

        const btnBadge  = document.getElementById('notebook-badge');
        if (btnBadge) {
            btnBadge.textContent   = String(count);
            btnBadge.style.display = count > 0 ? '' : 'none';
        }
    }

    function refreshStats() {
        const stats     = window.DB?.loadStats?.() || {};
        const streakEl  = document.getElementById('stat-streak');
        if (streakEl) streakEl.textContent = String(stats.streakDays || 0);
        updateNotebookBadge();
    }

    // ─── Settings modal ─────────────────────────────────────
    function openSettings() {
        const modal = document.getElementById('settings-modal');
        if (!modal) return;
        hydrateSettingsUI();
        try { window.SyncManager?.updateSyncUI?.(); } catch (e) {}   // v147: 刷新同步状态行
        activateSettingsTab('set-general');   // always open on the first tab
        modal.classList.add('open');
    }

    // v147: 测试设备开关开着时, 头部常驻一个「🧪 测试」标记。原来开关
    // 只在切换那一刻弹一次 toast, 之后毫无痕迹 —— 若它误留在孩子的设备
    // 上, 学习记录会静默不落账, 谁也看不出来。
    function updateTestDeviceBadge() {
        const on  = !!window.DB?.isTestDevice?.();
        let badge = document.getElementById('test-device-badge');
        if (!on) { if (badge) badge.remove(); return; }
        if (badge) return;
        // 放在 header-right (手机宽度下 header-stats 会被隐藏, 标记必须始终可见)
        const host = document.querySelector('.header-right');
        if (!host) return;
        badge = document.createElement('span');
        badge.id        = 'test-device-badge';
        badge.title     = '本机为测试设备：学习数据不记录（设置 → 数据 → 开发者）';
        badge.style.cssText = 'align-self:center;color:var(--danger);border:1px solid var(--danger);' +
                              'border-radius:999px;padding:2px 8px;font-size:11px;font-weight:600;white-space:nowrap';
        badge.textContent   = '\u{1F9EA} 测试';
        host.insertBefore(badge, host.firstChild);
    }
    function closeSettings() {
        document.getElementById('settings-modal')?.classList.remove('open');
    }

    // Settings is split into tabbed panels (General / Voice / AI / Sync /
    // Data) so it no longer scrolls as one long page.
    function activateSettingsTab(panelId) {
        document.querySelectorAll('.set-tab').forEach(t =>
            t.classList.toggle('active', t.dataset.setpanel === panelId));
        document.querySelectorAll('.set-panel').forEach(p =>
            p.classList.toggle('active', p.id === panelId));
    }
    function bindSettingsTabs() {
        document.querySelectorAll('.set-tab').forEach(tab => {
            tab.addEventListener('click', () => activateSettingsTab(tab.dataset.setpanel));
        });
    }

    function hydrateSettingsUI() {
        // Profile
        const nameEl = document.getElementById('settings-profile-name');
        if (nameEl) nameEl.value = getProfileName();

        // Voice
        populateVoiceSelect();
        hydrateNeuralTtsUI();
        hydratePackStatus();
        renderPackVoiceChecks();
        hydratePackRange();
        hydratePackCoverage();

        // Speed
        const speedEl   = document.getElementById('settings-speed');
        const speedVal  = document.getElementById('settings-speed-val');
        const savedSpd  = parseFloat(window.DB.getPref('speech_speed', '0.9')) || 0.9;
        if (speedEl)    speedEl.value        = String(savedSpd);
        if (speedVal)   speedVal.textContent = savedSpd.toFixed(2);

        // Auto-pronounce components (word is always on; these 4 are user-configurable)
        const apEndef = document.getElementById('settings-autoplay-endef');
        const apCn    = document.getElementById('settings-autoplay-cn');
        const apColo  = document.getElementById('settings-autoplay-collo');
        const apSent  = document.getElementById('settings-autoplay-sent');
        if (apEndef) apEndef.checked = window.DB.getPref('autoplay_endef', 'true') === 'true';
        if (apCn)    apCn.checked    = window.DB.getPref('autoplay_cn',    'true') === 'true';
        if (apColo)  apColo.checked  = window.DB.getPref('autoplay_collo', 'true') === 'true';
        if (apSent)  apSent.checked  = window.DB.getPref('autoplay_sent',  'true') === 'true';

        // Group size
        const gsEl      = document.getElementById('settings-group-size');
        if (gsEl) gsEl.value = window.DB.getPref('group_size', '50');   // 与 my-words getGroupSize 的回退值一致

        // 课文练习每组题量 (填空/短语匹配/综合练习共用; 0 = 不分组)
        const lgEl      = document.getElementById('settings-lesson-group');
        if (lgEl) lgEl.value = window.DB.getPref('lesson_group_size', '30');

        // Show CN by default
        const cnEl      = document.getElementById('settings-show-cn');
        if (cnEl) cnEl.checked = window.DB.getPref('show_cn_default', 'false') === 'true';

        // AI provider / model
        populateProviderSelect();
        populateModelSelect();

        // API key (masked echo — only show if already saved)
        const keyEl     = document.getElementById('api-key-input');
        const keyLbl    = document.getElementById('api-key-label');
        if (keyEl) {
            const k = window.DB.getAPIKey();
            keyEl.value       = k ? '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022' + k.slice(-4) : '';
            keyEl.placeholder = window.AIEngine.getProviderDef().keyHint || 'API key';
        }
        if (keyLbl) keyLbl.textContent = `${window.AIEngine.getProviderDef().label} key`;

        // Sync token
        const tokEl     = document.getElementById('sync-github-token');
        if (tokEl) {
            const t = window.SyncManager?.getToken?.() || '';
            tokEl.value = t ? '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022' + t.slice(-4) : '';
        }

        // Debug panel toggle
        const dbgEl     = document.getElementById('pref-debug-panel');
        if (dbgEl) dbgEl.checked = window.DB.getPref('debug_panel_enabled', 'false') === 'true';
        const tdEl      = document.getElementById('pref-test-device');
        if (tdEl) tdEl.checked = !!window.DB.isTestDevice?.();   // v147: 改存本机键
    }

    function populateVoiceSelect() {
        const sel = document.getElementById('settings-voice');
        if (!sel) return;
        const voices    = refreshVoices();
        const saved     = window.DB?.getPref?.('tts_voice', '__default__') || '__default__';

        // Filter: only English and Chinese voices — those are the two languages
        // the app actually uses (EN for learning content, ZH for translations).
        // Covers en-*, zh-*, and cmn-* (Mandarin BCP-47 tag).
        const isRelevant = (v) => {
            const lang = (v.lang || '').toLowerCase();
            return lang.startsWith('en') || lang.startsWith('zh') || lang.startsWith('cmn');
        };

        // Android fallback: always include a "System Default" option because
        // getVoices() may return [] permanently on some devices.
        let html = `<option value="__default__">System Default${voices.length ? '' : ' (voice list unavailable)'}</option>`;

        // Build filtered list: English voices first, then Chinese
        const filtered = voices.filter(isRelevant);
        const en       = filtered.filter(v => (v.lang || '').toLowerCase().startsWith('en'));
        const zh       = filtered.filter(v => !((v.lang || '').toLowerCase().startsWith('en')));

        // Escape hatch: if the user has previously saved a voice that's now
        // being filtered out (e.g. a French voice from before this filter),
        // still include it so they don't silently lose their setting.
        const savedVoice = voices.find(v => (v.voiceURI === saved) || (v.name === saved));
        const savedOutsideFilter = savedVoice && !isRelevant(savedVoice);

        [...en, ...zh].forEach(v => {
            const val = v.voiceURI || v.name;
            html += `<option value="${escapeAttr(val)}">${escapeHtml(v.name)} \u2014 ${escapeHtml(v.lang || '')}</option>`;
        });

        if (savedOutsideFilter) {
            const val = savedVoice.voiceURI || savedVoice.name;
            html += `<option value="${escapeAttr(val)}">${escapeHtml(savedVoice.name)} \u2014 ${escapeHtml(savedVoice.lang || '')} (saved)</option>`;
        }

        sel.innerHTML = html;
        sel.value     = saved;
    }

    // Fill the neural-TTS controls from saved prefs and show/hide the
    // detail box depending on the chosen engine.
    function hydrateNeuralTtsUI() {
        const engEl   = document.getElementById('settings-tts-engine');
        const voiceEl = document.getElementById('settings-neural-voice');
        const keyEl   = document.getElementById('settings-tts-key');
        const boxEl   = document.getElementById('settings-neural-box');

        const engine  = window.DB?.getPref?.('tts_engine', 'native') || 'native';
        if (engEl) engEl.value = engine;
        if (boxEl) boxEl.style.display = (engine === 'neural') ? '' : 'none';

        if (voiceEl) {
            const saved = window.DB?.getPref?.('tts_neural_voice', 'alloy') || 'alloy';
            voiceEl.innerHTML = NEURAL_VOICES.map(
                v => `<option value="${v}">${v.charAt(0).toUpperCase() + v.slice(1)}</option>`
            ).join('');
            voiceEl.value = NEURAL_VOICES.includes(saved) ? saved : 'alloy';
        }
        if (keyEl) keyEl.value = window.DB?.getPref?.('tts_openai_key', '') || '';
        const proxyEl = document.getElementById('settings-tts-proxy');
        if (proxyEl) proxyEl.value = window.DB?.getPref?.('tts_proxy_url', '') || '';

        // 语音包密钥 (分享者启用密钥门时需要)
        const pkEl = document.getElementById('settings-pack-key');
        if (pkEl) pkEl.value = window.DB?.getPref?.('pack_key', '') || '';
    }

    function populateProviderSelect() {
        const sel = document.getElementById('settings-ai-provider');
        if (!sel) return;
        const current = window.AIEngine.getProvider();
        const opts = Object.entries(window.AIEngine.PROVIDERS).map(
            ([key, def]) => `<option value="${key}">${escapeHtml(def.label)}</option>`
        ).join('');
        sel.innerHTML = opts;
        sel.value     = current;
    }

    function populateModelSelect() {
        const sel = document.getElementById('settings-ai-model');
        if (!sel) return;
        const prov    = window.AIEngine.getProviderDef();
        const current = window.AIEngine.getModel();
        sel.innerHTML = (prov.models || []).map(
            m => `<option value="${escapeAttr(m)}">${escapeHtml(m)}</option>`
        ).join('');
        sel.value = current;
    }

    function bindSettingsHandlers() {
        // Close
        document.getElementById('settings-close')?.addEventListener('click', closeSettings);
        document.getElementById('settings-modal')?.addEventListener('click', (e) => {
            if (e.target.id === 'settings-modal') closeSettings();
        });

        // Voice / speed / auto-speak
        document.getElementById('settings-voice')?.addEventListener('change', (e) => {
            window.DB.setPref('tts_voice', e.target.value);
        });

        // Profile name — cosmetic; PROFILE_ID is untouched so data is safe.
        document.getElementById('settings-profile-name')?.addEventListener('change', (e) => {
            const saved = setProfileName(e.target.value);
            e.target.value = saved;
            showToast('名字已更新。');
        });

        // Voice engine (device vs OpenAI neural)
        document.getElementById('settings-tts-engine')?.addEventListener('change', (e) => {
            window.DB.setPref('tts_engine', e.target.value);
            _neuralFailureNotified = false;
            const box = document.getElementById('settings-neural-box');
            if (box) box.style.display = (e.target.value === 'neural') ? '' : 'none';
        });
        document.getElementById('settings-neural-voice')?.addEventListener('change', (e) => {
            window.DB.setPref('tts_neural_voice', e.target.value);
            _neuralFailureNotified = false;
            // Logs the dropdown value AND what neuralVoice() reads back —
            // if these ever disagree, the pref save/read is the bug.
            console.log('[tts] voice dropdown changed \u2192 "' + e.target.value +
                        '" | neuralVoice() reads back "' + neuralVoice() + '"');
        });
        document.getElementById('settings-tts-key')?.addEventListener('input', (e) => {
            window.DB.setPref('tts_openai_key', (e.target.value || '').replace(/[^\x21-\x7E]/g, ''));
            _neuralFailureNotified = false;
            _keyCleanWarned = false;
        });
        document.getElementById('settings-pack-key')?.addEventListener('input', (e) => {
            window.DB.setPref('pack_key', (e.target.value || '').trim());
        });
        document.getElementById('settings-tts-proxy')?.addEventListener('input', (e) => {
            window.DB.setPref('tts_proxy_url', (e.target.value || '').trim());
            _neuralFailureNotified = false;
        });
        document.getElementById('settings-tts-test')?.addEventListener('click', () => {
            previewNeuralVoice();
        });
        document.getElementById('settings-pack-download')?.addEventListener('click', () => {
            downloadAudioPack();
        });
        document.getElementById('settings-pack-export')?.addEventListener('click', () => {
            exportWordList();
        });
        document.getElementById('settings-pack-range')?.addEventListener('change', (e) => {
            setPackRange(e.target.value);
            hydratePackRange();   // echo the normalised value back
        });
        const speedEl = document.getElementById('settings-speed');
        speedEl?.addEventListener('input', (e) => {
            const v = parseFloat(e.target.value) || 0.9;
            document.getElementById('settings-speed-val').textContent = v.toFixed(2);
            window.DB.setPref('speech_speed', String(v));
        });
        document.getElementById('settings-autoplay-endef')?.addEventListener('change', (e) => {
            window.DB.setPref('autoplay_endef', e.target.checked ? 'true' : 'false');
        });
        document.getElementById('settings-autoplay-cn')?.addEventListener('change', (e) => {
            window.DB.setPref('autoplay_cn', e.target.checked ? 'true' : 'false');
        });
        document.getElementById('settings-autoplay-collo')?.addEventListener('change', (e) => {
            window.DB.setPref('autoplay_collo', e.target.checked ? 'true' : 'false');
        });
        document.getElementById('settings-autoplay-sent')?.addEventListener('change', (e) => {
            window.DB.setPref('autoplay_sent', e.target.checked ? 'true' : 'false');
        });

        // Study
        document.getElementById('settings-group-size')?.addEventListener('change', (e) => {
            const n = Math.max(5, Math.min(100, parseInt(e.target.value, 10) || 50));
            e.target.value = String(n);
            window.DB.setPref('group_size', String(n));
            window.MyWords?.render?.();
        });
        document.getElementById('settings-show-cn')?.addEventListener('change', (e) => {
            window.DB.setPref('show_cn_default', e.target.checked ? 'true' : 'false');
            window.MyWords?.render?.();
        });
        // 课文练习每组题量 —— 下次开始练习时生效, 不打断进行中的一轮
        document.getElementById('settings-lesson-group')?.addEventListener('change', (e) => {
            window.DB.setPref('lesson_group_size', String(parseInt(e.target.value, 10) || 0));
        });

        // AI provider / model
        document.getElementById('settings-ai-provider')?.addEventListener('change', (e) => {
            window.DB.setPref('ai_provider', e.target.value);
            // Reset model pref so AIEngine.getModel() falls back to the new provider's default
            window.DB.setPref('ai_model', '');
            populateModelSelect();
            // Update API key label + hint for the new provider
            const keyEl  = document.getElementById('api-key-input');
            const keyLbl = document.getElementById('api-key-label');
            if (keyEl)  keyEl.placeholder  = window.AIEngine.getProviderDef().keyHint || 'API key';
            if (keyLbl) keyLbl.textContent = `${window.AIEngine.getProviderDef().label} key`;
        });
        document.getElementById('settings-ai-model')?.addEventListener('change', (e) => {
            window.DB.setPref('ai_model', e.target.value);
        });

        // Save API key
        document.getElementById('btn-save-api-key')?.addEventListener('click', () => {
            const el = document.getElementById('api-key-input');
            const v  = (el?.value || '').trim();
            if (!v || v.startsWith('\u2022')) { showToast('请先输入新的 API 密钥。'); return; }
            window.DB.setAPIKey(v);
            el.value = '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022' + v.slice(-4);
            showToast('API 密钥已保存。');
        });

        // Test API
        document.getElementById('btn-test-api')?.addEventListener('click', async (e) => {
            const btn = e.currentTarget;
            if (!window.AIEngine.hasAPIKey()) { showToast('请先保存 API 密钥。'); return; }
            const originalText = btn.textContent;
            btn.disabled    = true;
            btn.textContent = 'Testing\u2026';
            try {
                const out = await window.AIEngine.callClaude(
                    'You are a terse assistant. Reply with exactly: OK',
                    'ping',
                    { maxTokens: 20 }
                );
                showToast(out.trim().toLowerCase().includes('ok') ? 'API key works!' : `Got: ${out.slice(0, 60)}`);
            } catch (err) {
                showToast(window.AIEngine.friendlyError(err));
            } finally {
                btn.disabled    = false;
                btn.textContent = originalText;
            }
        });

        // Sync token
        document.getElementById('btn-save-sync-token')?.addEventListener('click', () => {
            const el = document.getElementById('sync-github-token');
            const v  = (el?.value || '').trim();
            if (!v || v.startsWith('\u2022')) { showToast('请先输入新的 GitHub 令牌。'); return; }
            window.SyncManager?.setToken?.(v);
            el.value = '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022' + v.slice(-4);
            showToast('同步令牌已保存。');
            window.SyncManager?.setupSync?.();
        });
        document.getElementById('btn-sync-push')?.addEventListener('click', () => window.SyncManager?.push?.(true));
        document.getElementById('btn-sync-pull')?.addEventListener('click', () => window.SyncManager?.pull?.(true));

        // Debug panel toggle
        document.getElementById('pref-test-device')?.addEventListener('change', (e) => {
            window.DB.setTestDevice(e.target.checked);   // v147: 本机键, 永不同步
            updateTestDeviceBadge();
            showToast(e.target.checked ? '本机已标记为测试设备，学习数据不再落账' : '已恢复正常记录');
        });
        document.getElementById('pref-debug-panel')?.addEventListener('change', (e) => {
            window.DB.setPref('debug_panel_enabled', e.target.checked ? 'true' : 'false');
            // The module exposes itself as window.Debug; older builds used
            // window.DebugPanel. Accept either so settings toggle never
            // forces a reload when the live API is available.
            const debugApi = window.Debug || window.DebugPanel;
            if (debugApi?.setEnabled) {
                debugApi.setEnabled(e.target.checked);
            } else {
                // Fall back to reload so debug-panel.js picks up the new pref on next boot
                showToast('正在重新加载以应用\u2026');
                setTimeout(() => location.reload(), 600);
            }
        });

        // Export
        document.getElementById('btn-export')?.addEventListener('click', () => {
            try {
                // Privacy: ask before bundling the API key into the backup file.
                // Default no — most users export to move learning data, not keys.
                const includeKey = confirm(
                    'Include your API key in the backup file?\n\n' +
                    'OK = include (convenient, but the key is plaintext in the file).\n' +
                    'Cancel = exclude (safer; you\'ll re-enter the key after import).'
                );
                const json = window.DB.exportAll({ includeApiKey: includeKey });
                const blob = new Blob([json], { type: 'application/json' });
                const url  = URL.createObjectURL(blob);
                const a    = document.createElement('a');
                a.href     = url;
                a.download = `vocabpeak-backup-${new Date().toISOString().slice(0, 10)}.json`;
                document.body.appendChild(a);
                a.click();
                setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 100);
                showToast(includeKey ? 'Backup downloaded (with API key).' : 'Backup downloaded (no API key).');
            } catch (err) {
                showToast('导出失败：' + (err.message || err));
            }
        });

        // Import — true overwrite: clears profile keys before applying the backup
        // so stale entries don't survive. The confirm prompt promises this; now
        // it actually does it.
        document.getElementById('btn-import')?.addEventListener('click', () => {
            const inp      = document.createElement('input');
            inp.type       = 'file';
            inp.accept     = 'application/json,.json';
            inp.onchange   = (e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                const rd = new FileReader();
                rd.onload = () => {
                    if (!confirm('导入会覆盖当前数据，继续？')) return;
                    const ok = window.DB.importAll(rd.result, { replace: true });
                    if (ok) {
                        showToast('已导入，正在重新加载\u2026');
                        setTimeout(() => location.reload(), 800);
                    } else {
                        showToast('导入失败 \u2014 文件无效。');
                    }
                };
                rd.readAsText(file);
            };
            inp.click();
        });

        // Clear words only
        document.getElementById('btn-clear-words')?.addEventListener('click', () => {
            if (!confirm('删除全部单词？此操作无法撤销。')) return;
            window.DB.saveNotebook([]);
            updateNotebookBadge();
            window.MyWords?.refreshStudyList?.();
            window.MyWords?.render?.();
            showToast('已清空所有单词。');
        });

        // Factory reset — two-stage so the user can choose whether to also
        // wipe API key and sync credentials. The previous version silently
        // left those behind, which was a privacy footgun on shared devices.
        document.getElementById('btn-factory-reset')?.addEventListener('click', () => {
            if (!confirm('恢复出厂：抹掉此档案的所有应用数据？此操作无法撤销。')) return;
            if (!confirm('确定要继续吗？所有单词、历史和设置都会丢失。')) return;
            const wipeCreds = confirm(
                'Also clear API key and cloud-sync credentials?\n\n' +
                'OK = clear everything (full reset, including keys/tokens).\n' +
                'Cancel = keep API key and sync token (only learning data is wiped).'
            );
            window.DB.factoryReset({ clearCredentials: wipeCreds });
            showToast(wipeCreds ? 'Full reset complete. Reloading\u2026' : 'Learning data wiped. Reloading\u2026');
            setTimeout(() => location.reload(), 800);
        });

        document.getElementById('btn-merge-forms')?.addEventListener('click', openMergeForms);

        // ─── 课程订阅 (v131) ────────────────────────────────
        const feedUrlEl  = document.getElementById('feed-url-input');
        const feedPassEl = document.getElementById('feed-pass-input');
        if (feedUrlEl)  feedUrlEl.value  = window.DB?.getPref?.('course_feed_url', '') || '';
        if (feedPassEl) feedPassEl.value = window.DB?.getPref?.('course_feed_pass', '') || '';
        document.getElementById('btn-save-feed-url')?.addEventListener('click', () => {
            window.DB?.setPref?.('course_feed_url',  (feedUrlEl?.value  || '').trim());
            // v140: 解密口令随快照同步 —— 孩子的设备一次配置全家生效。
            // 它不是 API 密钥 (无计费风险), 且课程本就在同一 Gist 里,
            // 能读 Gist 者本就能读课程, 同步口令不扩大暴露面。
            window.DB?.setPref?.('course_feed_pass', (feedPassEl?.value || '').trim());
            showToast('已保存课程订阅设置');
        });
        const feedAutoEl = document.getElementById('pref-feed-auto');
        if (feedAutoEl) {
            feedAutoEl.checked = window.DB?.getPref?.('course_feed_auto', '1') !== '0';
            feedAutoEl.addEventListener('change', () => {
                window.DB?.setPref?.('course_feed_auto', feedAutoEl.checked ? '1' : '0');
            });
        }
        document.getElementById('btn-feed-check')?.addEventListener('click', () => {
            window.CourseFeed?.check?.(true);
        });
        // v142: 生成分享配置链接 —— 新用户打开即预填语音代理/订阅源,
        // 不必逐项口述。密钥类字段问一次要不要带 (链接会经微信流转)。
        document.getElementById('btn-setup-link')?.addEventListener('click', async () => {
            const hasSecret = !!((window.DB?.getPref?.('pack_key', '') || '').trim()
                              || (window.DB?.getPref?.('course_feed_pass', '') || '').trim());
            const withSecret = hasSecret
                ? confirm('链接中是否包含密钥与课程密码？\n\n确定 = 包含（对方一键就绪，但链接本身即凭证，请私下发送）\n取消 = 不含（对方需你另行告知口令）')
                : false;
            const url = window.SetupLink?.build?.(withSecret) || '';
            if (!url) { showToast('生成失败'); return; }
            try {
                await navigator.clipboard.writeText(url);
                showToast('配置链接已复制' + (withSecret ? '（含密钥，请私下发送）' : '（不含密钥）'));
            } catch (e) {
                prompt('复制下面的配置链接发给对方：', url);
            }
        });
    }

    // ─── Notebook modal ─────────────────────────────────────
    function openNotebook() {
        const modal = document.getElementById('notebook-modal');
        if (!modal) return;
        renderNotebookList('');
        const searchEl = document.getElementById('notebook-search');
        if (searchEl) searchEl.value = '';
        modal.classList.add('open');
    }
    function closeNotebook() {
        document.getElementById('notebook-modal')?.classList.remove('open');
    }

    // ─── Merge word forms (duplicate / inflected-form cleanup) ─────
    // Builds a review modal listing groups of entries that are the same word,
    // whether identical duplicates (obsolete / obsolete) or inflected forms
    // (cap / capping / caps). Entries are tracked by notebook index, so even
    // exact duplicates are distinguishable. The user picks the entry to keep
    // per group and confirms; nothing changes until they tap Merge.
    function openMergeForms() {
        const groups = window.DB?.findInflectionGroups?.() || [];
        document.getElementById('merge-forms-modal')?.remove();

        const overlay = document.createElement('div');
        overlay.className = 'modal-overlay open';
        overlay.id        = 'merge-forms-modal';

        if (groups.length === 0) {
            overlay.innerHTML = `
                <div class="modal-card" style="max-width:460px">
                    <div class="modal-header"><h2>Merge word forms</h2><button class="modal-close" data-mgf-close>&times;</button></div>
                    <div class="modal-body">
                        <p style="font-size:13px;color:var(--text-secondary)">No duplicate word forms found &mdash; every entry in your notebook is already a distinct word.</p>
                    </div>
                </div>`;
        } else {
            const groupHtml = groups.map((g, gi) => {
                const opts = g.members.map((m, mi) => {
                    const id        = `mgf-${gi}-${mi}`;
                    const tag       = m.complete ? '' : '<span style="font-size:10px;color:var(--danger);margin-left:6px">needs enrich</span>';
                    const baseHint  = m.isBase  ? '<span style="font-size:10px;color:var(--text-tertiary);margin-left:6px">suggested base</span>' : '';
                    const detail    = m.hint ? `<div style="font-size:11px;color:var(--text-tertiary);margin-left:26px;margin-top:-2px">${escapeHtml(m.hint)}</div>` : '';
                    return `
                        <label for="${id}" style="display:flex;align-items:center;gap:8px;padding:5px 2px 1px;cursor:pointer;font-size:14px">
                            <input type="radio" id="${id}" name="mgf-keep-${gi}" value="${m.index}" ${m.isBase ? 'checked' : ''} style="cursor:pointer">
                            <span style="font-weight:500">${escapeHtml(m.word)}</span>${baseHint}${tag}
                        </label>${detail}`;
                }).join('');
                return `
                    <div class="mgf-group" data-mgf-group="${gi}" style="border:1px solid var(--border);border-radius:10px;padding:10px 12px;margin-bottom:10px">
                        <label style="display:flex;align-items:center;gap:8px;cursor:pointer;margin-bottom:4px;font-size:12px;color:var(--text-tertiary)">
                            <input type="checkbox" class="mgf-include" data-mgf-include="${gi}" checked style="cursor:pointer">
                            Merge these ${g.members.length} entries &mdash; keep:
                        </label>
                        ${opts}
                    </div>`;
            }).join('');

            overlay.innerHTML = `
                <div class="modal-card" style="max-width:520px;max-height:82vh;display:flex;flex-direction:column">
                    <div class="modal-header"><h2>Merge word forms</h2><button class="modal-close" data-mgf-close>&times;</button></div>
                    <div class="modal-body" style="overflow-y:auto">
                        <p style="font-size:12px;color:var(--text-secondary);margin-bottom:12px">
                            Found ${groups.length} group${groups.length === 1 ? '' : 's'} of duplicate or inflected forms of the same word.
                            Pick the entry to keep in each group &mdash; the others merge into it (blank fields are filled in and focus tags combined). Uncheck a group to leave it untouched.
                        </p>
                        ${groupHtml}
                    </div>
                    <div style="display:flex;gap:8px;justify-content:flex-end;padding:12px 20px;border-top:1px solid var(--border)">
                        <button class="wl-btn-secondary" data-mgf-close style="padding:7px 12px">Cancel</button>
                        <button class="wl-btn-primary" id="mgf-apply" style="padding:7px 12px">Merge selected (${groups.length})</button>
                    </div>
                </div>`;
        }

        document.body.appendChild(overlay);

        const onKey = (e) => { if (e.key === 'Escape') close(); };
        const close = () => { document.removeEventListener('keydown', onKey); overlay.remove(); };
        document.addEventListener('keydown', onKey);
        overlay.querySelectorAll('[data-mgf-close]').forEach(b => b.addEventListener('click', close));
        overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

        const applyBtn = overlay.querySelector('#mgf-apply');
        const recount  = () => {
            if (!applyBtn) return;
            const n = overlay.querySelectorAll('.mgf-include:checked').length;
            applyBtn.textContent   = `Merge selected (${n})`;
            applyBtn.disabled      = n === 0;
            applyBtn.style.opacity = n === 0 ? '0.5' : '';
        };
        overlay.querySelectorAll('.mgf-include').forEach(cb => cb.addEventListener('change', recount));

        if (applyBtn) {
            applyBtn.addEventListener('click', () => {
                const operations = [];
                overlay.querySelectorAll('.mgf-group').forEach(groupEl => {
                    const include = groupEl.querySelector('.mgf-include');
                    if (!include || !include.checked) return;
                    const gi     = groupEl.getAttribute('data-mgf-group');
                    const keepEl = overlay.querySelector(`input[name="mgf-keep-${gi}"]:checked`);
                    if (!keepEl) return;
                    const keepIndex   = parseInt(keepEl.value, 10);
                    const dropIndices = Array.from(groupEl.querySelectorAll(`input[name="mgf-keep-${gi}"]`))
                                             .map(r => parseInt(r.value, 10))
                                             .filter(idx => idx !== keepIndex && !Number.isNaN(idx));
                    if (Number.isNaN(keepIndex) || dropIndices.length === 0) return;
                    operations.push({ keepIndex, dropIndices });
                });

                close();
                const res = (operations.length && window.DB.mergeGroups)
                    ? window.DB.mergeGroups(operations)
                    : { merged: 0, groups: 0 };
                if (res && res.merged > 0) {
                    updateNotebookBadge();
                    window.MyWords?.refreshStudyList?.();
                    window.MyWords?.render?.();
                    showToast(`已把 ${res.merged} 个条目合并进 ${res.groups} 个单词。`);
                } else {
                    showToast('没有需要合并的。');
                }
            });
        }
    }

    function renderNotebookList(query) {
        const host = document.getElementById('notebook-list');
        if (!host) return;
        const nb    = window.DB?.loadNotebook?.() || [];
        const q     = String(query || '').toLowerCase().trim();
        const items = q
            ? nb.filter(w => (w.word || '').toLowerCase().includes(q) || (w.meaning || '').toLowerCase().includes(q))
            : nb;

        if (items.length === 0) {
            host.innerHTML = `<p style="color:var(--text-tertiary);font-size:13px;text-align:center;padding:20px 0">No words yet. Add some in My Words.</p>`;
            return;
        }
        // Newest first
        items.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
        host.innerHTML = items.slice(0, 500).map(w => `
            <div class="notebook-item">
                <div class="notebook-item-main">
                    <strong>${escapeHtml(w.word || '')}</strong>
                    ${w.phonetic ? `<span class="notebook-item-phon">${escapeHtml(w.phonetic)}</span>` : ''}
                </div>
                ${w.meaning ? `<div class="notebook-item-meaning">${escapeHtml(w.meaning)}</div>` : ''}
            </div>
        `).join('');
    }

    function bindNotebookHandlers() {
        document.getElementById('btn-notebook')?.addEventListener('click', openNotebook);
        document.getElementById('notebook-close')?.addEventListener('click', closeNotebook);
        document.getElementById('notebook-modal')?.addEventListener('click', (e) => {
            if (e.target.id === 'notebook-modal') closeNotebook();
        });
        document.getElementById('notebook-search')?.addEventListener('input', (e) => {
            renderNotebookList(e.target.value);
        });
    }

    // ─── Tab navigation ─────────────────────────────────────
    // Tab IDs in markup: my-words | lessons | speaking-coach |
    // vocab-drill | writing-lab | reader. Each maps to #view-<id>.
    function bindTabs() {
        const tabs   = document.querySelectorAll('.nav-tab[data-nav]');
        const views  = document.querySelectorAll('.app-view');

        // Restore the last-active tab from localStorage. Falls back to
        // whichever tab is marked .active in the HTML (My Words by default).
        // This is what fixes the "page jumps to My Words after a sync
        // reload" complaint — we now remember where the user was.
        try {
            const saved = window.DB?.getPref?.('active_tab', null);
            if (saved) {
                const tab = document.querySelector(`.nav-tab[data-nav="${saved}"]`);
                if (tab) {
                    tabs.forEach(x  => x.classList.toggle('active', x === tab));
                    views.forEach(v => v.classList.toggle('active', v.id === `view-${saved}`));
                }
            }
        } catch {}

        tabs.forEach(t => t.addEventListener('click', () => {
            const target = t.dataset.nav;
            tabs.forEach(x  => x.classList.toggle('active', x === t));
            views.forEach(v => v.classList.toggle('active', v.id === `view-${target}`));
            // Persist for next reload — a config-change reload, a
            // service-worker update, or a manual refresh will all
            // restore this tab.
            try { window.DB?.setPref?.('active_tab', target); } catch {}
            // Stop any ongoing playback when switching tabs
            stopSpeak();
            window.MyWords?.stopAutoplay?.();
            window.SentenceDrill?.stopListen?.();
            window.Lessons?.stopPlay?.();
        }));
    }

    // ─── Expressions sub-tabs (drill / sentences / …) ───────
    function bindExpressionSubTabs() {
        const tabs   = document.querySelectorAll('.sc-tabs .sc-tab[data-panel]');
        const panels = document.querySelectorAll('.sc-panel');

        // Restore the last-active sub-tab (Core / Mine / Phrases / …)
        try {
            const saved = window.DB?.getPref?.('active_subtab', null);
            if (saved) {
                const tab = document.querySelector(`.sc-tabs .sc-tab[data-panel="${saved}"]`);
                if (tab) {
                    tabs.forEach(x   => x.classList.toggle('active', x === tab));
                    panels.forEach(p => p.classList.toggle('active', p.id === saved));
                    // If we restored Mine, ensure its content is rendered
                    if (saved === 'sc-panel-mine') {
                        const el = document.getElementById('sc-panel-mine');
                        if (el && window.SentenceDrill?.initMine) window.SentenceDrill.initMine(el);
                    }
                }
            }
        } catch {}

        tabs.forEach(t => t.addEventListener('click', () => {
            const panelId = t.dataset.panel;
            tabs.forEach(x   => x.classList.toggle('active', x === t));
            panels.forEach(p => p.classList.toggle('active', p.id === panelId));
            // Persist for next reload
            try { window.DB?.setPref?.('active_subtab', panelId); } catch {}
            stopSpeak();
            window.SentenceDrill?.stopListen?.();
            // When switching into Mine, re-render so newly-added MyWords
            // entries show up immediately (initMine only runs at boot).
            if (panelId === 'sc-panel-mine') {
                const el = document.getElementById('sc-panel-mine');
                if (el && window.SentenceDrill?.initMine) window.SentenceDrill.initMine(el);
            }
        }));
    }

    // ─── HTML helpers ───────────────────────────────────────
    function escapeHtml(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }
    function escapeAttr(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    // ─── Global click delegation for speakable surfaces ─────
    // Two surface conventions are recognized:
    //   1. .speak-btn[data-text] — explicit speaker buttons rendered next
    //      to words, options, sentence cards, etc.
    //   2. [data-speak] — entire speakable rows / boxes (English
    //      definitions, collocation chips, example sentences). Tapping
    //      anywhere in the box triggers speech, matching the visual
    //      affordance (cursor: pointer in CSS).
    // closest() walks up from the click target, so when a .speak-btn is
    // nested inside a [data-speak] container, the inner button wins —
    // which is correct: it preserves any per-button data-text override.
    function bindGlobalSpeakButtons() {
        document.addEventListener('click', (e) => {
            const el = e.target.closest('.speak-btn[data-text], [data-speak]');
            if (!el) return;
            const text = (el.dataset.text || el.dataset.speak || '').trim();
            if (!text) return;
            e.preventDefault();
            e.stopPropagation();
            speak(text);
        });
    }

    // ─── Active-session tracker ─────────────────────────────
    // Modules that run a multi-step interactive flow (autoplay, drilling,
    // analysis-in-flight) can call beginSession/endSession to suppress
    // auto-reload from the service worker. The SW update path consults
    // isStudySessionActive() before reloading so a fresh deploy doesn't
    // yank the user out of a sentence playback or a writing review.
    //
    // Activity is also implicitly tracked: any keystroke or text input
    // in the document marks the user as "active" for 60s afterward,
    // so reloads don't fire while they're mid-sentence in writing-lab
    // or typing into a drill input on PC.
    const _sessionTokens   = new Set();
    let   _lastActivityAt  = 0;
    const ACTIVITY_TIMEOUT = 60000;  // 60s after last keystroke = still "active"

    function _markActivity() { _lastActivityAt = Date.now(); }

    // Capture-phase listeners so we see input even when modules
    // stopPropagation. Passive so we never block typing.
    document.addEventListener('input',   _markActivity, { capture: true, passive: true });
    document.addEventListener('keydown', _markActivity, { capture: true, passive: true });

    function beginSession(label) {
        const token = label || `s_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        _sessionTokens.add(token);
        return token;
    }
    function endSession(token) {
        if (token) _sessionTokens.delete(token);
    }
    function isStudySessionActive() {
        // Explicit module-declared sessions
        if (_sessionTokens.size > 0)                          return true;
        // Module-specific activity: autoplay, sentence listen, TTS speaking
        if (window.MyWords?.isAutoplayActive?.())             return true;
        if (window.SentenceDrill?.isListenActive?.())         return true;
        try {
            if (window.speechSynthesis?.speaking)             return true;
        } catch {}
        // Neural TTS audio currently playing
        if (_neuralAudio && !_neuralAudio.paused)             return true;
        // Implicit: the user is currently focused in an editable field
        const ae = document.activeElement;
        if (ae && (ae.tagName === 'TEXTAREA' || ae.tagName === 'INPUT' || ae.isContentEditable)) {
            return true;
        }
        // Implicit: the user typed within the last ACTIVITY_TIMEOUT
        if (_lastActivityAt && (Date.now() - _lastActivityAt) < ACTIVITY_TIMEOUT) {
            return true;
        }
        return false;
    }

    // ─── Swipe gesture helper (v75) ─────────────────────────
    // Touch-only horizontal swipe detector for navigating between cards
    // (curated detail, mine detail, ref tab phrasing card, etc.). Designed
    // to coexist with vertical scrolling: only fires when horizontal travel
    // dominates and exceeds a clear threshold, so a casual vertical scroll
    // never misfires. Returns a teardown function the caller can use if
    // the element is later replaced.
    function bindSwipe(el, opts) {
        if (!el) return () => {};
        const onPrev    = opts?.onPrev || (() => {});
        const onNext    = opts?.onNext || (() => {});
        const minDist   = opts?.minDist   || 50;   // px of horizontal travel
        const maxOffAx  = opts?.maxOffAx  || 60;   // px of vertical travel — past this, treat as scroll
        const maxTime   = opts?.maxTime   || 600;  // ms — past this, treat as drag/long-press

        let sx = 0, sy = 0, sT = 0, tracking = false;

        function onStart(e) {
            // Ignore swipes that begin on an interactive control — the
            // existing button presses (prev/next, focus toggles, speak)
            // must keep working without being eaten by the swipe handler.
            const t = e.target;
            if (t && t.closest && t.closest('button, a, input, textarea, select')) {
                tracking = false;
                return;
            }
            const touch = e.touches && e.touches[0];
            if (!touch) return;
            sx = touch.clientX;
            sy = touch.clientY;
            sT = Date.now();
            tracking = true;
        }
        function onEnd(e) {
            if (!tracking) return;
            tracking = false;
            const touch = (e.changedTouches && e.changedTouches[0]);
            if (!touch) return;
            const dx = touch.clientX - sx;
            const dy = touch.clientY - sy;
            const dt = Date.now() - sT;
            if (dt > maxTime)                  return;
            if (Math.abs(dy) > maxOffAx)       return;
            if (Math.abs(dx) < minDist)        return;
            if (Math.abs(dx) < Math.abs(dy))   return;   // vertical-dominant — let it scroll
            if (dx > 0) onPrev();   // swipe right → previous (matches phone reading direction)
            else        onNext();
        }
        function onCancel() { tracking = false; }

        el.addEventListener('touchstart',  onStart,  { passive: true });
        el.addEventListener('touchend',    onEnd,    { passive: true });
        el.addEventListener('touchcancel', onCancel, { passive: true });

        return function teardown() {
            el.removeEventListener('touchstart',  onStart);
            el.removeEventListener('touchend',    onEnd);
            el.removeEventListener('touchcancel', onCancel);
        };
    }

    // ─── Public API ─────────────────────────────────────────
    window.App = {
        showToast,
        speak,
        stopSpeak,
        previewNeuralVoice,
        openSettings,
        closeSettings,
        openNotebook,
        closeNotebook,
        updateNotebookBadge,
        refreshStats,
        // Helpers other modules can use for safe HTML rendering
        escHtml: escapeHtml,
        getPackVoices,          // v143: 课文播放锁定会话音色时要用
        exportClip,             // v155: 导出音频兜底 (神经语音缓存 / 代理合成)
        exportTtsReady,
        escAttr: escapeAttr,
        // Study-session lifecycle (suppresses auto-reload during playback)
        beginSession,
        endSession,
        isStudySessionActive,
        // v75: shared swipe-to-navigate helper for card-based UIs
        bindSwipe
    };

    // ─── Profile name ───────────────────────────────────────
    // 显示名是这个安装的可选昵称，纯装饰。身份是写死的 PROFILE_ID，
    // 永不改变，改名不会孤立数据。存储键带 STORAGE_PREFIX 前缀，与 EMPro 隔离。
    const _profileKey = (suffix) =>
        ((window.APP_CONFIG && window.APP_CONFIG.STORAGE_PREFIX) || 'hsv_') + suffix;
    function getProfileName() {
        try {
            return localStorage.getItem(_profileKey('profile_name'))
                || (window.APP_CONFIG && window.APP_CONFIG.PROFILE_NAME) || '';
        } catch { return (window.APP_CONFIG && window.APP_CONFIG.PROFILE_NAME) || ''; }
    }
    function setProfileName(name) {
        const clean = (name || '').trim().slice(0, 40)
                   || (window.APP_CONFIG && window.APP_CONFIG.PROFILE_NAME) || '高中英语';
        try { localStorage.setItem(_profileKey('profile_name'), clean); } catch {}
        if (window.APP_CONFIG) window.APP_CONFIG.PROFILE_NAME = clean;
        return clean;
    }

    // First-run only: a brand-new install is flagged by config.js.
    // Shows a one-time modal asking what to call the user.
    function promptForNameIfNeeded() {
        let needs = false;
        try { needs = localStorage.getItem(_profileKey('profile_needs_name')) === '1'; } catch {}
        if (!needs) return;

        const modal = document.createElement('div');
        modal.className = 'modal-overlay';
        modal.id        = 'profile-name-modal';
        modal.innerHTML = `
            <div class="modal-card" style="max-width:360px">
                <div class="modal-header"><h2>Welcome</h2></div>
                <div class="modal-body">
                    <p class="settings-hint">What should this app call you? You can change it later in Settings.</p>
                    <input type="text" id="profile-name-input" class="settings-input"
                           placeholder="Your name" maxlength="40"
                           style="width:100%;margin-bottom:10px">
                    <button class="wl-btn-primary" id="profile-name-save" style="width:100%">Get started</button>
                </div>
            </div>`;
        document.body.appendChild(modal);
        modal.classList.add('open');

        const input = modal.querySelector('#profile-name-input');
        const finish = () => {
            const name = setProfileName(input.value);
            try { localStorage.removeItem(_profileKey('profile_needs_name')); } catch {}
            modal.classList.remove('open');
            setTimeout(() => modal.remove(), 250);
            showToast(`欢迎，${name}!`);
        };
        modal.querySelector('#profile-name-save').addEventListener('click', finish);
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') finish(); });
        setTimeout(() => input.focus(), 50);
    }

    // ─── Boot ───────────────────────────────────────────────
    async function boot() {
        // v142: 配置链接最先处理 —— 命中则写配置并 reload, 后续初始化
        // 用新配置跑, 免得新用户第一次打开还要再刷新一次。
        try { if (window.SetupLink?.applyFromHash?.()) return; } catch (e) {}
        try {
            // 课程存 IndexedDB (v128): 必须先灌满内存缓存再初始化各模块 ——
            // loadUserLessons() 是同步接口, 读的就是这份缓存。首次运行会
            // 顺带把 localStorage 里的旧课程迁移过来。
            try {
                const n = await window.DB?.initCourses?.();
                console.log('[app] courses ready:', n);
            } catch (e) {
                console.error('[app] initCourses failed:', e);
            }
            // v148: AI 短文缓存 (IndexedDB hsv_stories) 同样先灌满,
            // 课文模块 init 时才能恢复上次打开的短文。
            try {
                const n = await window.Stories?.load?.();
                console.log('[app] stories ready:', n);
            } catch (e) {
                console.error('[app] Stories.load failed:', e);
            }
            // Verify required globals are actually present before initializing
            // modules — a missing global is a clearer error than a cascade of
            // undefined-method failures deep inside a feature.
            const missing = [];
            ['APP_CONFIG', 'DB', 'AIEngine', 'MyWords'].forEach(n => {
                if (!window[n]) missing.push(n);
            });
            if (missing.length) {
                console.error('[app] Missing required globals:', missing.join(', '));
                showToast('启动错误：' + missing.join(', ') + ' not loaded.');
            }
            // v147: 同步模块自检。浏览器自带一个同名的 SyncManager 接口
            // (Background Sync), sync.js 一旦加载失败, window.SyncManager
            // 仍然"存在", 所有 ?.() 调用静默空转 —— v142~v146 同步全线
            // 停摆却没有任何提示, 就是这么藏住的。这里按方法探测, 失败即报。
            if (typeof window.SyncManager?.init !== 'function') {
                const pfx = (window.APP_CONFIG && window.APP_CONFIG.STORAGE_PREFIX) || 'hsv_';
                let hasToken = false;
                try { hasToken = !!localStorage.getItem(pfx + 'sync_token'); } catch (e) {}
                console.error('[app] sync.js failed to load — SyncManager.init missing');
                if (hasToken) showToast('⚠ 云同步模块加载失败，学习记录暂时无法上传', 6000);
            }

            // Wire top-level UI first — these must work even if a module init fails.
            bindTabs();
            bindExpressionSubTabs();
            bindSettingsHandlers();
            bindSettingsTabs();
            bindNotebookHandlers();
            bindGlobalSpeakButtons();
            document.getElementById('btn-settings')?.addEventListener('click', openSettings);

            // Initialize feature modules. Wrap each in try/catch so one
            // broken module cannot prevent the others from loading.
            safeCall('MyWords',         () => window.MyWords?.init?.());
            safeCall('Daily',           () => window.Daily?.init?.());   // v150: 今日任务 (在 3500 并入之后)
            safeCall('Book',            () => window.Book?.init?.());    // v152: 默写本
            safeCall('Enrich',          () => window.HSVEnrich?.init?.()); // v154: 单词卡详细信息 (空闲时加载)
            safeCall('WritingLab',      () => window.WritingLab?.init?.());
            safeCall('VocabDrill',      () => window.VocabDrill?.init?.());
            safeCall('Reader',          () => window.Reader?.init?.());
            safeCall('Lessons',         () => window.Lessons?.init?.());
            safeCall('SpeakingCoach',   () => window.SpeakingCoach?.init?.());
            safeCall('ExpressionCoach', () => {
                const el = document.getElementById('sc-panel-drill');
                if (el && window.ExpressionCoach?.init) window.ExpressionCoach.init(el);
            });
            safeCall('SentenceDrill', () => {
                const elCurated = document.getElementById('sc-panel-curated');
                const elMine    = document.getElementById('sc-panel-mine');
                if (elCurated && window.SentenceDrill?.initCurated) {
                    window.SentenceDrill.initCurated(elCurated);
                }
                if (elMine && window.SentenceDrill?.initMine) {
                    window.SentenceDrill.initMine(elMine);
                }
            });
            // 课程订阅 (v131): boot 已 await initCourses, 缓存就绪;
            // init 内部再延时错峰, 让首次同步拉取先落地。
            safeCall('CourseFeed', () => window.CourseFeed?.init?.());
            // v148: AI 短文增量更新 (同源 stories/, 延时错峰)
            safeCall('Stories', () => window.Stories?.init?.());
            // weak 标签一次性迁移 (v134): 合流前课文错词补打 weak,
            // 进入统一毕业流程。幂等, 跑过即跳过。
            safeCall('WeakMigrate', () => window.DB?.migrateWeakTags?.());

            // v147: 测试设备开关迁到本机键并一次性重置。旧开关随同步泄漏过,
            // 无法分辨某台设备上的「开」是本机设的还是同步带来的 —— 一律
            // 关掉最安全 (宁可家长调试机多记几条, 不能让孩子平板不记)。
            safeCall('TestDeviceMigrate', () => {
                if (window.DB?.migrateTestDeviceFlag?.()) {
                    showToast('测试设备开关已改为仅本机生效，并已重置为关闭。若这台是家长调试设备，请到 设置 → 数据 → 开发者 重新勾选。', 9000);
                }
            });
            safeCall('TestDeviceBadge', updateTestDeviceBadge);

            // v148: 发音包分片增量检查 —— 已装包的设备每 12 小时看一次索引,
            // 更新不超过 25 MB (新一批 AI 短文、几十个新词) 就静默补齐,
            // 更大的更新只提示, 留给用户在 设置 → 语音 手动下载。
            safeCall('PackUpdate', () => {
                setTimeout(() => {
                    if (navigator.onLine === false || !window.TTSPack?.checkForUpdates) return;
                    window.TTSPack.checkForUpdates({ autoMaxBytes: 25 * 1048576 }).then(r => {
                        if (!r || !r.todo) return;
                        if (r.synced) {
                            console.log('[pack] auto-updated ' + r.todo + ' shard(s)');
                        } else if (!r.synced && r.bytes > 25 * 1048576) {
                            showToast('发音包有更新（约 ' + Math.round(r.bytes / 1048576)
                                      + ' MB），可到 设置 → 语音 点「下载音频包」', 7000);
                        }
                    }).catch(e => console.warn('[pack] update check failed:', e && e.message));
                }, 15000);
            });

            // Header stats
            refreshStats();

            // First-run: ask a brand-new install for a display name.
            promptForNameIfNeeded();

            console.log('[app] Boot complete.');
        } catch (err) {
            console.error('[app] Boot error:', err);
            showToast('启动错误 \u2014 请查看控制台。');
        }
    }

    function safeCall(label, fn) {
        try { fn(); }
        catch (e) { console.error(`[app] ${label}.init failed:`, e); }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }

})();
