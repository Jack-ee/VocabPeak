// ============================================================
// lessons.js — 课文精读模块 (Lessons)
// ============================================================
// 一课四步: 听读(逐句高亮) → 点词(弹卡+入生词本) → 填空(选择/拼写)
// → 短语(浏览+中英匹配)。语料来自 lessons-data.js (window.HSV_LESSONS)。
//
// 音频路径: 句子/单词/短语一律走 window.App.speak() —— 它自动按
// 离线音频包 → 神经语音 → 系统 TTS 三级回退。句子 clip 以规范化
// 全文为键存在音频包里 (见 tools/wordlist.txt 的 Lesson corpus 段)，
// 因此安卓平板即使没有英文系统语音也能整篇朗读。
//
// 进度: DB pref 'lesson_progress' (JSON, 按课 ID 分桶)。
// 日志: 填空每答一题 bumpDaily({quizTotal, quizCorrect})，听完整篇
// markActiveDay() —— 家长面板由此可见当天学习。
// 命名: DOM/样式前缀 ls-，存储走 DB.getPref/setPref (自带 hsv_ 前缀)。

window.Lessons = (function () {
    'use strict';

    // ─── State ──────────────────────────────────────────────
    let root        = null;   // #ls-root
    let curLesson   = null;   // 当前课对象 (null = 课程列表页或综合练习)
    let curTab      = 'read'; // read | cloze | phrases | mixed
    let playToken   = 0;      // 递增令牌: 任何一次新播放/停止都使旧链失效
    let clozeState  = null;   // 进行中的填空测验 (kind: lesson | mixed)
    let matchState  = null;   // 进行中的短语匹配 (kind: lesson | mixed)
    let mixedKind   = null;   // 综合练习页当前类型: cloze | match
    let curSource   = 'book'; // v148: 课文来源 book (教材课文) | ai (AI 短文)

    // ─── 学习时长采集 (v132) ────────────────────────────────
    // 记到 DB pref 'lesson_time':
    //   { "YYYY-MM-DD": { "<课ID>|mixed": { r:精读秒, e:练习秒,
    //                                        q:答题数, qs:答题秒 } } }
    // 家长后台 (dashboard.html) 由此回答两个问题: 每天/每课学了多久?
    // 是不是跳过精读直接刷题、或者乱点糊弄 (答题过快)?
    // 采集原则:
    //   • 5 秒心跳: 只在页面可见、且 120 秒内有活动 (点击/键盘/触摸/
    //     句子播放推进) 时计数 —— 挂机不算学习, 纯听读靠播放推进保活
    //   • 精读页计 r, 课内练习页计 e, 综合练习计到 'mixed' 桶
    //   • flush 走 setPrefQuiet 直落本地 (不触发推送钩子, 避免风暴);
    //     答题场景 bumpDaily 每题都在 triggerSave, 时长搭便车上云;
    //     纯听读在切后台/关页面时补一次 triggerSave
    //   • 只保留最近 60 天, 控制同步载荷; 同步侧按字段 MAX 合并
    const TIME_IDLE_MS   = 120000;
    const TIME_KEEP_DAYS = 60;
    let _tPend    = {};            // 未落盘累积 { 天: { 活动: {r,e,q,qs} } }
    let _tLastAct = Date.now();    // 最近一次用户活动时刻
    let _tQShown  = 0;             // 当前填空题出题时刻 (答题计速)

    function _tYmdOf(d) {
        return d.getFullYear() + '-' +
               String(d.getMonth() + 1).padStart(2, '0') + '-' +
               String(d.getDate()).padStart(2, '0');
    }
    function _tYmd() { return _tYmdOf(new Date()); }
    // v133: 孩子端激励卡数据 —— 今日/近 7 天课文学习总秒数。
    // 已落盘 (pref) 与未落盘 (_tPend) 都算, 数字实时不滞后。
    function _tWeekStats() {
        const daySec = {};
        const addFrom = (src) => {
            Object.keys(src || {}).forEach(day => {
                Object.keys(src[day] || {}).forEach(act => {
                    const x = src[day][act] || {};
                    daySec[day] = (daySec[day] || 0) + (x.r || 0) + (x.e || 0);
                });
            });
        };
        try { addFrom(JSON.parse(window.DB?.getPref?.('lesson_time', '{}') || '{}') || {}); }
        catch (e) {}
        addFrom(_tPend);
        let weekSec = 0;
        for (let i = 0; i < 7; i++) {
            const d = new Date();
            d.setDate(d.getDate() - i);
            weekSec += daySec[_tYmdOf(d)] || 0;
        }
        return { todaySec: daySec[_tYmd()] || 0, weekSec: weekSec };
    }
    function _tCtx() {
        if (curLesson) return { act: curLesson.id,
                                kind: curTab === 'read' ? 'r' : 'e' };
        if (clozeState || matchState || mixedKind) return { act: curSource === 'ai' ? 'mixed-ai' : 'mixed', kind: 'e' };
        return null;               // 课程列表页不计时
    }
    function _tBucket(day, act) {
        const d = _tPend[day] || (_tPend[day] = {});
        return d[act] || (d[act] = { r: 0, e: 0, q: 0, qs: 0 });
    }
    function tMarkActivity() { _tLastAct = Date.now(); }
    function _tTick() {
        if (window.DB?.isTestDevice?.()) return;   // v141: 测试设备不计时
        if (document.hidden) return;
        if (Date.now() - _tLastAct > TIME_IDLE_MS) return;
        const c = _tCtx();
        if (!c) return;
        _tBucket(_tYmd(), c.act)[c.kind] += 5;
    }
    function _tNoteAnswer(sec) {
        if (window.DB?.isTestDevice?.()) return;   // v141: 测试设备不计时
        const c = _tCtx() || { act: curSource === 'ai' ? 'mixed-ai' : 'mixed' };
        const b = _tBucket(_tYmd(), c.act);
        b.q  += 1;
        b.qs += Math.max(1, Math.min(120, Math.round(sec)));
    }
    function tFlush(push) {
        try {
            if (Object.keys(_tPend).length && window.DB?.setPrefQuiet) {
                let store;
                try { store = JSON.parse(window.DB.getPref('lesson_time', '{}') || '{}') || {}; }
                catch (e) { store = {}; }
                Object.keys(_tPend).forEach(day => {
                    const sd = store[day] || (store[day] = {});
                    Object.keys(_tPend[day]).forEach(act => {
                        const p = _tPend[day][act];
                        const s = sd[act] || (sd[act] = { r: 0, e: 0, q: 0, qs: 0 });
                        s.r += p.r; s.e += p.e; s.q += p.q; s.qs += p.qs;
                    });
                });
                // 只保留最近 N 天 (键是 YYYY-MM-DD, 字典序即时间序)
                const days = Object.keys(store).sort();
                while (days.length > TIME_KEEP_DAYS) delete store[days.shift()];
                window.DB.setPrefQuiet('lesson_time', JSON.stringify(store));
                _tPend = {};
            }
        } catch (e) {}
        if (push) { try { window.SyncManager?.triggerSave?.(); } catch (e) {} }
    }

    // ─── Helpers ────────────────────────────────────────────
    function esc(s) {
        if (window.App && window.App.escHtml) return window.App.escHtml(s);
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }
    function toast(msg) { window.App?.showToast?.(msg); }
    function speak(text, onEnd) { window.App?.speak?.(text, null, onEnd); }

    // 语料合并层: 内置课 (lessons-data.js, ID 前缀 L, 只读) +
    // 用户导入课 (DB 'lessons_user' 键, ID 前缀 U, 可删除)。
    // 不做缓存 —— 同步拉取会整体替换 localStorage, 每次现读保证一致,
    // 几十 KB 的 JSON.parse 在交互路径上开销可忽略。
    function builtinLessons() { return Array.isArray(window.HSV_LESSONS) ? window.HSV_LESSONS : []; }
    function userLessons()    { return window.DB?.loadUserLessons?.() || []; }
    // v148: 第二个来源 AI 短文 (stories.js, ID 前缀 S, 只读发布物)。
    // lessons() = 当前来源的列表 (主页卡片、综合练习题池、切课菜单);
    // 按 id 查课跨来源 (恢复上次打开的课、练习档案还原)。
    function bookLessons()    { return builtinLessons().concat(userLessons()); }
    function storyLessons()   { return window.Stories?.list?.() || []; }
    function isStory(l)       { return !!l && l.kind === 'ai'; }
    function lessons()        { return curSource === 'ai' ? storyLessons() : bookLessons(); }
    function isUserLesson(id) { return /^U\d+$/.test(String(id || '')); }
    function lessonById(id)   {
        return bookLessons().find(l => l.id === id)
            || storyLessons().find(l => l.id === id) || null;
    }
    const GENRE_ZH = {
        'narrative': '\u8BB0\u53D9\u6587', 'popular science': '\u79D1\u666E\u8BF4\u660E\u6587', 'news feature': '\u65B0\u95FB\u7279\u5199',
        'argumentative': '\u8BAE\u8BBA\u6587', 'letter': '\u4E66\u4FE1', 'speech': '\u6F14\u8BB2\u7A3F', 'interview': '\u8BBF\u8C08',
        'diary': '\u65E5\u8BB0', 'biography': '\u4EBA\u7269\u4F20\u8BB0', 'travel': '\u6E38\u8BB0', 'dialogue': '\u5BF9\u8BDD',
        'report': '\u62A5\u544A', 'review': '\u8BC4\u8BBA', 'blog': '\u535A\u5BA2', 'fable': '\u5BD3\u8A00'
    };
    // 综合练习的题池名 (界面文案): 从全部课程 / 从全部 AI 短文
    function poolName() { return curSource === 'ai' ? '\u4ECE\u5168\u90E8 AI \u77ED\u6587' : '\u4ECE\u5168\u90E8\u8BFE\u7A0B'; }
    function genreZh(g) { return GENRE_ZH[String(g || '').toLowerCase()] || String(g || ''); }

    // v150: 默写本页码。「3」「3-5」「3–5」「3 5」都认, 超出范围的夹到 1–总页数
    function parsePageQ(q) {
        const m = String(q || '').match(/(\d+)(?:\s*[-\u2013~\u81F3\u5230 ]\s*(\d+))?/);
        if (!m) return null;
        const max = (window.HSVLex && window.HSVLex.pageCount && window.HSVLex.pageCount()) || 120;
        let a = Math.max(1, Math.min(max, Number(m[1])));
        let b = m[2] ? Math.max(1, Math.min(max, Number(m[2]))) : a;
        if (b < a) { const t = a; a = b; b = t; }
        return [a, b];
    }
    function setPageQ(v) {
        const q = parsePageQ(v);
        try { window.DB?.setPref?.('story_page_q', q ? (q[0] === q[1] ? String(q[0]) : q[0] + '-' + q[1]) : ''); } catch (e) {}
        renderHome();
        if (q) setTimeout(() => { try { root.querySelector('.ls-card-list')?.scrollIntoView({ block: 'nearest' }); } catch (e) {} }, 0);
    }
    // v150b: 课文 / 短文读完, 页尾直接去上一篇 / 下一篇 (同一来源的列表顺序)
    function lessonNavHtml(l) {
        const list = lessons();
        const i    = list.findIndex(x => x.id === l.id);
        if (i < 0 || list.length < 2) return '';
        const pv = list[i - 1], nx = list[i + 1];
        const lab = (x) => esc(isStory(x) ? x.id : (x.titleZh || x.title || x.id));
        return `<div class="ls-read-nav">
                    <button class="ls-read-navb" id="ls-prev-lesson"${pv ? ` data-go="${esc(pv.id)}"` : ' disabled'}>\u25C0 \u4E0A\u4E00\u7BC7${pv ? ' <span class="ls-read-navt">' + lab(pv) + '</span>' : ''}</button>
                    <button class="ls-read-navb" id="ls-list-lesson">\u2630 \u5168\u90E8</button>
                    <button class="ls-read-navb" id="ls-next-lesson"${nx ? ` data-go="${esc(nx.id)}"` : ' disabled'}>\u4E0B\u4E00\u7BC7${nx ? ' <span class="ls-read-navt">' + lab(nx) + '</span>' : ''} \u25B6</button>
                </div>`;
    }
    function pageTxt(n) {
        const pg = window.HSVLex && window.HSVLex.pageOf ? window.HSVLex.pageOf(n) : 0;
        return pg ? ' \u00b7 \u7B2C ' + pg + ' \u9875' : '';
    }
    // 阅读页页头: 「默写本 #3–#136（第 1–5 页）」
    function storySpanTxt(l) {
        const sp = window.HSVLex && window.HSVLex.storySpan ? window.HSVLex.storySpan(l) : null;
        if (!sp) return '';
        const pg = sp.p0 === sp.p1 ? '\u7B2C ' + sp.p0 + ' \u9875' : '\u7B2C ' + sp.p0 + '\u2013' + sp.p1 + ' \u9875';
        return ' \u00b7 \u9ED8\u5199\u672C #' + sp.n0 + '\u2013#' + sp.n1 + '\uFF08' + pg + '\uFF09';
    }
    function setSource(src) {
        curSource = src === 'ai' ? 'ai' : 'book';
        try { window.DB?.setPref?.('lesson_source', curSource); } catch (e) {}
    }

    // Fisher-Yates —— 全模块唯一的洗牌实现，禁止 sort(random) 偏差写法。
    function shuffle(arr) {
        const a = arr.slice();
        for (let i = a.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            const t = a[i]; a[i] = a[j]; a[j] = t;
        }
        return a;
    }

    // Sattolo 单圈置换: j 严格小于 i, 产生零不动点的错位排列。
    // 匹配练习的中文列必须用它 —— 普通洗牌平均留 1 个不动点,
    // 首行对首行 20% 概率直接命中, 用户会感觉「根本没打乱」。
    function sattolo(arr) {
        const a = arr.slice();
        for (let i = a.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * i);
            const t = a[i]; a[i] = a[j]; a[j] = t;
        }
        return a;
    }

    // 词边界查找: 返回 needle 作为完整词/短语在 hay 中出现的下标,
    // 找不到返回 -1。裸 indexOf 会命中子串 ("run" 匹配进 "runners",
    // "runners" 匹配进 "non-runners"), 挖空和高亮位置就会错到别的
    // 词中间。相邻字符是字母/数字/连字符即视为词内, 继续向后找。
    function isWordChar(ch) { return /[A-Za-z0-9-]/.test(ch || ''); }
    function findWordStart(hay, needle) {
        if (!needle) return -1;
        let from = 0;
        for (;;) {
            const i = hay.indexOf(needle, from);
            if (i < 0) return -1;
            const before = i > 0 ? hay[i - 1] : '';
            const after  = hay[i + needle.length] || '';
            if (!isWordChar(before) && !isWordChar(after)) return i;
            from = i + 1;
        }
    }

    // 每组题量 (设置 → 学习 → 课文练习每组题量): 0 = 不分组。
    // 长课词条五六十个, 一口气做不完就前功尽弃 —— 按组切分,
    // 每组结束是一个自然的休息点。
    function getLessonGroupSize() {
        const n = parseInt(window.DB?.getPref?.('lesson_group_size', '30'), 10);
        return (isNaN(n) || n < 0) ? 30 : n;
    }

    // 把题目切成若干组: 剩余不足 1.5 组时并作一组收尾, 避免出现
    // 只有三五题的碎尾组 (47 题按 30 切成 [30, 17], 31 题不切)。
    function chunkGroups(items, size) {
        if (!size || items.length <= size * 1.5) return [items.slice()];
        const groups = [];
        let rest = items.slice();
        while (rest.length > size * 1.5) {
            groups.push(rest.slice(0, size));
            rest = rest.slice(size);
        }
        if (rest.length) groups.push(rest);
        return groups;
    }

    // ─── 练习档案 (DB pref 'lesson_mixed') ──────────────────
    // 覆盖全部课程的词条/短语练习记录, 单课练习与综合练习共写:
    //   w: { 词条ID: [练过次数, 错误次数, 最近时间, 最近一次是否对] }
    //   p: { 词条ID|短语en: 同上 }
    // 综合练习按它选题: 上次做错的 → 没练过的 → 最久没练的。
    function loadPracRec() {
        try {
            const r = JSON.parse(window.DB?.getPref?.('lesson_mixed', '{}') || '{}') || {};
            if (!r.w || typeof r.w !== 'object') r.w = {};
            if (!r.p || typeof r.p !== 'object') r.p = {};
            return r;
        } catch (e) { return { w: {}, p: {} }; }
    }
    function savePracRec(r) {
        try { window.DB?.setPref?.('lesson_mixed', JSON.stringify(r)); } catch (e) {}
    }
    function bumpPracRec(kind, key, ok) {
        if (window.DB?.isTestDevice?.()) return;   // v141: 测试设备不记档案
        const r   = loadPracRec();
        const map = kind === 'p' ? r.p : r.w;
        const e   = map[key] || [0, 0, 0, 1];
        e[0] += 1;
        if (!ok) e[1] += 1;
        e[2] = Date.now();
        e[3] = ok ? 1 : 0;
        map[key] = e;
        savePracRec(r);
    }

    // ─── 短语精选 (DB pref 'lesson_phrase_sel') ─────────────
    // 一课短语动辄 80+, 匹配练习压垮人。精选是「标记」不是删除:
    //   { 课ID: [保留的短语 key...] } —— 没有条目 = 全部视为精选。
    // 练习 (单课匹配/综合短语) 只出精选; 浏览页保留全部作参考,
    // 星标可手动微调; 「恢复全部」即删条目, 随时可逆。
    const PHRASE_CAP = 40;   // 每课精选上限 (需求: 一课控制在 40 以内)

    function loadPhraseSel() {
        try { return JSON.parse(window.DB?.getPref?.('lesson_phrase_sel', '{}') || '{}') || {}; }
        catch (e) { return {}; }
    }
    function savePhraseSel(m) {
        try { window.DB?.setPref?.('lesson_phrase_sel', JSON.stringify(m)); } catch (e) {}
    }
    function lessonPhraseSel(lessonId) {
        const e = loadPhraseSel()[lessonId];
        return Array.isArray(e) ? e : null;
    }
    function setLessonPhraseSel(lessonId, keys) {
        const m = loadPhraseSel();
        if (keys == null) delete m[lessonId];
        else              m[lessonId] = keys;
        savePhraseSel(m);
    }

    // 某课的全部短语对 (带稳定 key 与所属引用)
    function lessonPhrasesAll(lesson) {
        const out = [];
        ((lesson && lesson.words) || []).forEach(w =>
            (w.phrases || []).forEach(ph => out.push({
                en: ph.en, zh: ph.zh, key: w.id + '|' + ph.en, word: w, _lesson: lesson
            })));
        return out;
    }
    // 精选后的短语对 (练习用)。无精选条目 = 全部。
    function lessonPhrasesCore(lesson) {
        const all = lessonPhrasesAll(lesson);
        const sel = lesson ? lessonPhraseSel(lesson.id) : null;
        if (!sel) return all;
        const keep = new Set(sel);
        return all.filter(p => keep.has(p.key));
    }

    // 短语是否在课文原文中出现 (词边界、忽略大小写; 去掉尾部的
    // sb/sth 占位词再查 —— "look forward to sth" 查 "look forward to")
    function phraseInText(lesson, en) {
        let needle = String(en || '').toLowerCase().trim()
            .replace(/\s+(sb|sth)\.?$/, '');
        if (!needle) return false;
        return allSentences(lesson).some(s =>
            findWordStart(String(s.text || '').toLowerCase(), needle) >= 0);
    }

    // 本地智能精选: 不联网, 规则透明, 三层取齐 ——
    //   ① 课文原文里实际出现的搭配全部保留 (它就是课文在用的表达);
    //   ② 还没被覆盖的词条各补 1 条该词最优 (覆盖面), 按分值排序
    //      取到上限; 分值 = 原文出现 +3, 词条内第 1/2/3 条 +2/+1/+0;
    //   ③ 仍有余额再按分值补其余搭配。
    function smartPhraseSel(lesson, cap) {
        cap = cap || PHRASE_CAP;
        const scored = [];
        ((lesson && lesson.words) || []).forEach(w => {
            (w.phrases || []).forEach((ph, i) => scored.push({
                key    : w.id + '|' + ph.en,
                wid    : w.id,
                inText : phraseInText(lesson, ph.en),
                score  : (phraseInText(lesson, ph.en) ? 3 : 0) + Math.max(2 - i, 0)
            }));
        });
        // ① 原文命中的全保 (超上限则按分值裁, 实际几乎不会)
        const keep    = [];
        const covered = new Set();
        scored.filter(x => x.inText)
              .sort((a, b) => b.score - a.score)
              .slice(0, cap)
              .forEach(x => { keep.push(x.key); covered.add(x.wid); });
        // ② 未覆盖词条各取该词最优 1 条, 分值高的词先入
        if (keep.length < cap) {
            const bestOf = {};
            scored.forEach(x => {
                if (covered.has(x.wid) || keep.indexOf(x.key) >= 0) return;
                if (!bestOf[x.wid] || x.score > bestOf[x.wid].score) bestOf[x.wid] = x;
            });
            Object.keys(bestOf).map(k => bestOf[k])
                .sort((a, b) => b.score - a.score)
                .slice(0, cap - keep.length)
                .forEach(x => { keep.push(x.key); covered.add(x.wid); });
        }
        // ③ 余额按分值补齐
        if (keep.length < cap) {
            scored.filter(x => keep.indexOf(x.key) < 0)
                  .sort((a, b) => b.score - a.score)
                  .slice(0, cap - keep.length)
                  .forEach(x => keep.push(x.key));
        }
        return keep;
    }

    // ─── 综合练习: 全课程题池与智能选题 ─────────────────────
    function mixedWordPool() {
        const out = [];
        lessons().forEach(l => (l.words || []).forEach(w =>
            out.push(Object.assign({}, w, { _lesson: l }))));
        return out;
    }
    // 全量池: 恢复旧会话时按 key 还原用 (旧存档可能含未入选短语)
    function mixedPhrasePoolAll() {
        const out = [];
        lessons().forEach(l => lessonPhrasesAll(l).forEach(p => out.push(p)));
        return out;
    }
    // 精选池: 出题与统计用 —— 各课按各自的精选条目过滤
    function mixedPhrasePool() {
        const out = [];
        lessons().forEach(l => lessonPhrasesCore(l).forEach(p => out.push(p)));
        return out;
    }
    // 智能选一组: 上次做错的最优先 (错得多的在前), 其次没练过的,
    // 最后按最久没练排; 截取一组后打乱出题顺序。
    function pickSmartGroup(pool, recMap, size, keyOf) {
        const wrong = [], fresh = [], seen = [];
        pool.forEach(it => {
            const e = recMap[keyOf(it)];
            if (!e || !e[0]) fresh.push(it);
            else if (!e[3])  wrong.push({ it: it, e: e });
            else             seen.push({ it: it, e: e });
        });
        wrong.sort((a, b) => (b.e[1] - a.e[1]) || (a.e[2] - b.e[2]));
        seen.sort((a, b) => a.e[2] - b.e[2]);
        const ordered = wrong.map(x => x.it)
            .concat(shuffle(fresh))
            .concat(seen.map(x => x.it));
        return shuffle(ordered.slice(0, size || ordered.length));
    }
    function mixedStats() {
        const rec = loadPracRec();
        const cnt = (pool, map, keyOf) => {
            let seen = 0, wrong = 0;
            pool.forEach(it => {
                const e = map[keyOf(it)];
                if (e && e[0]) { seen++; if (!e[3]) wrong++; }
            });
            return { total: pool.length, seen: seen, wrong: wrong };
        };
        return {
            w: cnt(mixedWordPool(),   rec.w, it => it.id),
            p: cnt(mixedPhrasePool(), rec.p, it => it.key)
        };
    }

    // ─── SVG 图标 (粗描边, 替代细箭头字符) ──────────────────
    // 字符箭头 (← →) 线条过细且各系统字体渲染不一; 内联 SVG 用
    // 2.6px 描边 + 圆头, 视觉重量与按钮匹配。
    const ICON_PREV = '<svg class="ls-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 12H5"/><path d="M12 19l-7-7 7-7"/></svg>';
    const ICON_NEXT = '<svg class="ls-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="M12 5l7 7-7 7"/></svg>';
    const ICON_BACK = '<svg class="ls-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>';

    // ─── 练习会话持久化 (DB pref 'lesson_sess') ─────────────
    // 进行中的填空/匹配会话按课持久化, 关掉应用再回来能接着做,
    // 也能直接跳进任意一组 —— 解决「中途停就前功尽弃」和
    // 「第一二组无法切换」。结构 (压缩存储):
    //   { 课ID或__mixed: { c: 填空会话, m: 匹配会话 } }
    //   填空: { mode, hint, g:[[词条ID..]..], gi, idx, o:选项序, a:{id:[对,细节]}, ts }
    //   匹配: { g:[[短语key..]..], gi, done:[key..], miss:{key:n}, missKeys:[..], ts }
    // 整卷/全部完成时清除; 词条按 ID 还原, 课被删则条目自动失效。
    function sessKey() { return curLesson ? curLesson.id : (curSource === 'ai' ? '__mixed_ai' : '__mixed'); }
    function loadSessStore() {
        try { return JSON.parse(window.DB?.getPref?.('lesson_sess', '{}') || '{}') || {}; }
        catch (e) { return {}; }
    }
    function saveSessStore(s) {
        try { window.DB?.setPref?.('lesson_sess', JSON.stringify(s)); } catch (e) {}
    }
    function getSess(slot) {
        const e = loadSessStore()[sessKey()];
        return (e && e[slot]) || null;
    }
    function putSess(slot, data) {
        const s = loadSessStore();
        const k = sessKey();
        (s[k] = s[k] || {})[slot] = data;
        saveSessStore(s);
    }
    function clearSess(slot) {
        const s = loadSessStore();
        const k = sessKey();
        if (!s[k]) return;
        delete s[k][slot];
        if (!Object.keys(s[k]).length) delete s[k];
        saveSessStore(s);
    }

    function persistClozeSess() {
        const st = clozeState;
        if (!st) return;
        const a = {};
        Object.keys(st.answers).forEach(id => {
            const x = st.answers[id];
            a[id] = [x.ok ? 1 : 0,
                     x.pickedId != null ? x.pickedId : (x.typed != null ? x.typed : null)];
        });
        putSess('c', {
            mode : st.mode,
            sm   : st.smart ? 1 : 0,
            hint : st.hint ? 1 : 0,
            g    : st.groups.map(g => g.map(w => w.id)),
            gi   : st.gi,
            idx  : st.idx,
            o    : st.opts,
            a    : a,
            ts   : Date.now()
        });
    }

    function persistMatchSess() {
        const st = matchState;
        if (!st) return;
        putSess('m', {
            g        : st.groups.map(g => g.map(p => p.key)),
            gi       : st.gi,
            done     : Array.from(st.doneSet || []),
            miss     : st.misses || {},
            missKeys : Object.keys(st.missLog || {}),
            ts       : Date.now()
        });
    }

    function allSentences(lesson) {
        const out = [];
        (lesson.paras || []).forEach(p => (p.sentences || []).forEach(s => out.push(s)));
        return out;
    }
    function sentenceById(lesson, sid) {
        return allSentences(lesson).find(s => s.id === sid) || null;
    }
    function paraById(lesson, pid) {
        return (lesson.paras || []).find(p => p.id === pid) || null;
    }
    function wordById(lesson, wid) {
        return (lesson.words || []).find(w => w.id === wid) || null;
    }

    // ─── Progress (DB pref 'lesson_progress') ───────────────
    function loadProgress() {
        try { return JSON.parse(window.DB?.getPref?.('lesson_progress', '{}') || '{}') || {}; }
        catch (e) { return {}; }
    }
    function saveProgress(p) {
        try { window.DB?.setPref?.('lesson_progress', JSON.stringify(p)); } catch (e) {}
    }
    function bumpProgress(lessonId, patch) {
        const p   = loadProgress();
        const rec = p[lessonId] || {};
        Object.keys(patch).forEach(k => { rec[k] = patch[k]; });
        p[lessonId] = rec;
        saveProgress(p);
        return rec;
    }

    // ─── 音频包词表条目 (供 app.js 导出 wordlist / 覆盖率统计) ──
    // 返回本模块所有需要发音的英文字符串: 词条原型、课文中的形式、
    // 短语、以及每个句子的全文。app.js 会做规范化与去重。
    function speechEntries() {
        const out = [];
        // v148: 只含教材课文 —— AI 短文的朗读由生成器直接读 stories/
        // 合成 (整篇固定一个朗读者), 不走导出的单词表。
        bookLessons().forEach(l => {
            (l.words || []).forEach(w => {
                out.push(w.lemma);
                out.push(w.surface);
                (w.phrases || []).forEach(ph => out.push(ph.en));
            });
            allSentences(l).forEach(s => out.push(s.text));
        });
        return out;
    }

    // ─── Playback ───────────────────────────────────────────
    function stopPlay() {
        playToken++;
        try { window.App?.stopSpeak?.(); } catch (e) {}
        try { window.TTSPack?.endVoiceSession?.(); } catch (e) {}   // v143: 中途停止也解锁
        if (root) {
            root.querySelectorAll('.ls-sent.playing').forEach(el => el.classList.remove('playing'));
            const btn = root.querySelector('#ls-play-all');
            if (btn) { btn.textContent = '\u25B6 \u64AD\u653E\u5168\u6587'; btn.dataset.playing = ''; }
        }
    }

    // v144: 超时兜底 —— 语音引擎 (设备 TTS / 音频包 / 神经语音) 任何
    // 一环丢掉结束回调, 都不该让整课朗读永久卡在某一句。按文本长度
    // 估算上限 (约 12 字符/秒, 3 倍余量, 至少 8 秒最多 90 秒), 到点
    // 照常推进下一句。正常播放永远早于超时 resolve, 这条路只在异常
    // 时生效; resolve 只认第一次, 不会重复推进。
    function speakAsync(text) {
        return new Promise(resolve => {
            let done = false;
            const finish = () => { if (!done) { done = true; resolve(); } };
            const ms = Math.min(90000, Math.max(8000,
                          Math.round(String(text || '').length / 12 * 3000)));
            const t  = setTimeout(() => {
                console.warn('[Lessons] speak timeout — 跳到下一句');
                finish();
            }, ms);
            speak(text, () => { clearTimeout(t); finish(); });
        });
    }

    async function playSentences(sids) {
        if (!curLesson) return;
        stopPlay();
        const token = ++playToken;
        window.App?.beginSession?.();
        // v143/v146: 音色按「段」锁定 —— 同一段内始终同一个朗读者
        // (逐句换人听感支离破碎), 跨到下一段才换人 (整篇一个声音又
        // 太单调)。下面在循环里按段边界重新锁定; 这里建句子→段落的
        // 索引, 对象引用优先、id 兜底, 兼容导入课 id 缺失或重复。
        const paraOfObj = new Map(), paraOfId = new Map();
        (curLesson.paras || []).forEach((p, pi) => {
            (p.sentences || []).forEach(s => {
                paraOfObj.set(s, pi);
                if (s && s.id != null && !paraOfId.has(s.id)) paraOfId.set(s.id, pi);
            });
        });
        const paraIndexOf = (s) => {
            if (s && paraOfObj.has(s)) return paraOfObj.get(s);
            if (s && s.id != null && paraOfId.has(s.id)) return paraOfId.get(s.id);
            return -1;
        };
        let curPara = -2;   // 与任何真实段号都不同, 保证第一句必定锁定一次
        const btn = root.querySelector('#ls-play-all');
        if (btn && sids.length > 1) { btn.textContent = '\u23F9 \u505C\u6B62'; btn.dataset.playing = '1'; }
        let finishedAll = true;
        // v145: 逐句容错 —— 任何一句出问题 (数据缺 id、DOM 查询抛错、
        // 引擎异常) 都只跳过那一句, 绝不中断整篇朗读。此前循环体裸奔,
        // 单句抛错会让整个 async 函数中断, 表现正是"只播一句就停"。
        // 诊断日志同时给出每句的去向, 实机排障一眼可见。
        console.log('[Lessons] ▶ 开始朗读: ' + sids.length + ' 句 (token ' + token + ')');
        let played = 0, skipped = 0;
        for (let i = 0; i < sids.length; i++) {
            const item = sids[i];
            if (token !== playToken) {
                console.log('[Lessons] 在第 ' + (i + 1) + ' 句前被打断 (token 变化)');
                finishedAll = false; break;
            }
            try {
                tMarkActivity();   // v132: 句子播放推进算活动, 纯听读不判挂机
                // v145: 直接接受句子对象, 绕开 id 这一脆弱环节 —— 导入课
                // 的句子 id 若缺失或重复, 按 id 反查会找不到 (或永远返回
                // 同一句), 整篇朗读就废了。传 id 的老调用点仍兼容。
                const s   = (item && typeof item === 'object') ? item
                                                              : sentenceById(curLesson, item);
                const sid = (s && s.id != null) ? s.id : item;
                let el = null;
                try { el = root.querySelector(`.ls-sent[data-sid="${sid}"]`); }
                catch (e) { console.warn('[Lessons] 句子选择器无效: ' + sid, e); }
                try {
                    root.querySelectorAll('.ls-sent.playing')
                        .forEach(x => x.classList.remove('playing'));
                } catch (e) {}
                if (el) {
                    el.classList.add('playing');
                    try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) {}
                }
                if (!s) {
                    skipped++;
                    console.warn('[Lessons] 第 ' + (i + 1) + '/' + sids.length +
                                 ' 句在课文数据里找不到, 跳过: ' + JSON.stringify(sid));
                    continue;
                }
                // v146: 进入新的一段就换一个朗读者 (段内保持不变)。
                // 段号取不到时 (-1) 沿用当前音色, 不无谓地换来换去。
                const pIdx = paraIndexOf(s);
                if (pIdx !== -1 && pIdx !== curPara) {
                    curPara = pIdx;
                    try {
                        // v148: AI 短文整篇固定一个朗读者 (发音包里句子只有这个音色)
                        const pool = isStory(curLesson) && curLesson.narrator
                            ? [curLesson.narrator] : window.App?.getPackVoices?.();
                        const v = window.TTSPack?.beginVoiceSession?.(pool);
                        console.log('[Lessons] 第 ' + (pIdx + 1) + ' 段 → 朗读者 ' + (v || '(设备语音)'));
                    } catch (e) {}
                }
                const t0 = Date.now();
                await speakAsync(s.text);
                played++;
                console.log('[Lessons] 第 ' + (i + 1) + '/' + sids.length + ' 句读完 (' +
                            (Date.now() - t0) + 'ms)');
            } catch (e) {
                skipped++;
                console.error('[Lessons] 第 ' + (i + 1) + '/' + sids.length +
                              ' 句出错, 跳过继续: ', e);
            }
            if (token !== playToken) {
                console.log('[Lessons] 第 ' + (i + 1) + ' 句后被打断 (token 变化)');
                finishedAll = false; break;
            }
        }
        console.log('[Lessons] ■ 朗读结束: 读了 ' + played + ' 句, 跳过 ' + skipped +
                    ', 完整=' + finishedAll);
        window.App?.endSession?.();
        try { window.TTSPack?.endVoiceSession?.(); } catch (e) {}   // v143
        if (token !== playToken) return;
        root.querySelectorAll('.ls-sent.playing').forEach(x => x.classList.remove('playing'));
        if (btn) { btn.textContent = '\u25B6 \u64AD\u653E\u5168\u6587'; btn.dataset.playing = ''; }
        if (finishedAll && sids.length > 1) {
            bumpProgress(curLesson.id, { listened: true });
            try { window.DB?.markActiveDay?.(); } catch (e) {}
            toast('\u{1F389} \u542C\u8BFB\u5B8C\u6210\uFF01');
            renderHeaderProgress();
        }
    }

    // ─── Render: 课程列表 ───────────────────────────────────
    function renderHome() {
        stopPlay();
        curLesson  = null;
        curTab     = 'read';
        clozeState = null;      // 卫生清理: 离开练习页时挂起的状态一律作废
        matchState = null;
        mixedKind  = null;
        try { window.DB?.setPref?.('lesson_last', ''); } catch (e) {}
        const prog  = loadProgress();
        // 部分进度 (v120): 徽标只认「完整完成」三里程碑, 但练一半的
        // 痕迹都在练习档案里 —— 显示出来, 「未开始」不再说谎。
        const rec      = loadPracRec();
        const sessAll  = loadSessStore();
        const archOf   = (l) => {
            const wp = Object.keys(rec.w).filter(k => k.indexOf(l.id + '-W') === 0).length;
            const pp = Object.keys(rec.p).filter(k => k.indexOf(l.id + '-W') === 0).length;
            return { w: wp, p: pp };
        };
        const ai    = curSource === 'ai';
        const all   = lessons();
        // v150: 按页找短文 —— 老师按默写本页码布置背诵 (每周 2–4 页)。
        // 每 10 篇短文是从同一段约 220 个词里分着写的, 单篇会跨好几页;
        // 输入页码后只列含这几页单词的篇目, 按含词数从多到少排。
        const pqRaw = ai ? String(window.DB?.getPref?.('story_page_q', '') || '') : '';
        const pq    = ai ? parsePageQ(pqRaw) : null;
        const pgOf  = (n) => (window.HSVLex && window.HSVLex.pageOf) ? window.HSVLex.pageOf(n) : 0;
        const hitOf = (l) => (l.words || []).filter(w => { const pg = pgOf(w.n3500); return pg >= pq[0] && pg <= pq[1]; }).length;
        const hits  = {};
        let   list  = all;
        let   pqNote = '';
        if (pq) {
            all.forEach(l => { hits[l.id] = hitOf(l); });
            list = all.filter(l => hits[l.id] > 0)
                      .sort((a, b) => (hits[b.id] - hits[a.id]) || (a.id < b.id ? -1 : 1));
            const lem = new Set();
            list.forEach(l => (l.words || []).forEach(w => {
                const pg = pgOf(w.n3500);
                if (pg >= pq[0] && pg <= pq[1]) lem.add(String(w.lemma || '').toLowerCase());
            }));
            const pgTxt = pq[0] === pq[1] ? '\u7B2C ' + pq[0] + ' \u9875' : '\u7B2C ' + pq[0] + '\u2013' + pq[1] + ' \u9875';
            pqNote = `<div class="ls-group-head ls-pq-note">${pgTxt}\uFF1A${lem.size} \u4E2A\u8BCD\u5206\u5E03\u5728\u4E0B\u9762 ${list.length} \u7BC7\u91CC\uFF08\u542B\u8BCD\u591A\u7684\u6392\u5728\u524D\u9762\uFF1B\u975E\u5E38\u7B80\u5355\u7684\u8BCD\u4E0D\u5728\u77ED\u6587\u91CC\uFF09</div>`;
        }
        let   group = '';
        const cards = list.map((l, li) => {
            // v148: AI 短文每 10 篇一个分组标题 (与发音包分片一致),
            // 标出这一组目标词覆盖的字母区间, 便于按默写本进度找篇目。
            let head = '';
            if (ai && !pq) {
                const g = Math.floor(li / 10);
                if (String(g) !== group) {
                    group = String(g);
                    const chunk = list.slice(g * 10, g * 10 + 10);
                    const lem   = [];
                    chunk.forEach(x => (x.words || []).forEach(w => lem.push(String(w.lemma || '').toLowerCase())));
                    lem.sort();
                    // v150: 加上这一组覆盖的默写本页码
                    let g0 = 0, g1 = 0;
                    chunk.forEach(x => (x.words || []).forEach(w => {
                        const pg = pgOf(w.n3500);
                        if (!pg) return;
                        if (!g0 || pg < g0) g0 = pg;
                        if (pg > g1) g1 = pg;
                    }));
                    head = `<div class="ls-group-head">${esc(chunk[0].id)}\u2013${esc(chunk[chunk.length - 1].id)}`
                         + (lem.length ? ` \u00b7 ${esc(lem[0])} \u2192 ${esc(lem[lem.length - 1])}` : '')
                         + (g0 ? ` \u00b7 \u9ED8\u5199\u672C\u7B2C ${g0}\u2013${g1} \u9875` : '') + '</div>';
                }
            }
            const p      = prog[l.id] || {};
            const wordN  = (l.words || []).length;
            const phrN   = lessonPhrasesCore(l).length;   // 分母按精选口径
            const arch   = archOf(l);
            const sess   = sessAll[l.id] || {};
            const badges = [];
            if (p.listened)              badges.push('<span class="ls-badge ls-badge-done">\u542C\u8BFB \u2713</span>');
            if (p.clozeBest != null)     badges.push('<span class="ls-badge">\u586B\u7A7A\u6700\u4F73 ' + p.clozeBest + '%</span>');
            else if (sess.c)             badges.push('<span class="ls-badge ls-badge-part">\u586B\u7A7A\u7EED\u505A ' + Object.keys(sess.c.a || {}).length + '/' + wordN + '</span>');
            else if (arch.w)             badges.push('<span class="ls-badge ls-badge-part">\u586B\u7A7A\u7EC3\u8FC7 ' + Math.min(arch.w, wordN) + '/' + wordN + '</span>');
            if (p.matchDone)             badges.push('<span class="ls-badge ls-badge-done">\u77ED\u8BED \u2713</span>');
            else if (sess.m)             badges.push('<span class="ls-badge ls-badge-part">\u77ED\u8BED\u7EED\u505A ' + (sess.m.done || []).length + '/' + phrN + '</span>');
            else if (arch.p)             badges.push('<span class="ls-badge ls-badge-part">\u77ED\u8BED\u7EC3\u8FC7 ' + Math.min(arch.p, phrN) + '/' + phrN + '</span>');
            const del = isUserLesson(l.id)
                ? `<button class="ls-card-del" data-del="${esc(l.id)}" title="\u5220\u9664\u8FD9\u8BFE">\u00d7</button>`
                : '';
            // v149: 卡片压成两行 —— 标题 (AI 短文右侧带篇号), 下一行中文题目
            // + 体裁 + 词数 + 进度徽标; v150 加默写本页码。
            const sp  = ai && window.HSVLex?.storySpan ? window.HSVLex.storySpan(l) : null;
            const sub = ai
                ? `${esc(l.titleZh || '')} \u00b7 ${esc(genreZh(l.genre))} \u00b7 ${wordN} \u8BCD`
                  + (sp && sp.p0 ? ` \u00b7 \u7B2C ${sp.p0 === sp.p1 ? sp.p0 : sp.p0 + '\u2013' + sp.p1} \u9875` : '')
                : `${esc(l.titleZh || '')} \u00b7 ${wordN} \u8BCD`;
            if (pq) badges.unshift(`<span class="ls-badge ls-badge-page">\u542B\u672C\u8303\u56F4 ${hits[l.id]} \u8BCD</span>`);
            return `${head}
            <div class="ls-card${ai ? ' ls-card-ai' : ''}" data-lesson="${esc(l.id)}">
                ${del}
                <div class="ls-card-row">
                    <span class="ls-card-title">${esc(l.title)}</span>
                    ${ai ? `<span class="ls-card-id">${esc(l.id)}</span>` : ''}
                </div>
                <div class="ls-card-meta">
                    <span class="ls-card-sub">${sub}</span>
                    ${badges.join('') || '<span class="ls-badge ls-badge-empty">\u672A\u5F00\u59CB</span>'}
                </div>
            </div>`;
        }).join('');
        // 综合练习入口: 跨全部课程抽题, 优先重现做错的与没练过的。
        const ms    = mixedStats();
        // 激励卡 (v133) + 今日特训入口 (v134): 只说"已学多少", 永远
        // 正向; 特训按钮零决策 —— 家长说"去复习", 孩子点一下就开练
        // (薄弱/到期/课文错词三路聚合, 见 db.js getTrainerWords)。
        // 监督性的信号 (跳过精读/作答过快) 只在家长后台, 这里不出现。
        const ts = _tWeekStats();
        let trainerN = 0;
        try { trainerN = (window.DB?.getTrainerWords?.(999) || []).length; }
        catch (e) {}
        const trainerBtn = trainerN > 0
            ? `<button class="ls-trainer-btn" id="ls-trainer-go">\u{1F3AF} \u4ECA\u65E5\u7279\u8BAD<span class="ls-trainer-n">${trainerN > 99 ? '99+' : trainerN}</span></button>`
            : '';
        // v149: \u539F\u6765\u7684\u300C\u5927\u6807\u9898 + \u8BF4\u660E + \u65F6\u957F\u5361 + \u7EFC\u5408\u7EC3\u4E60\u5361\u300D\u56DB\u5757\u5408\u6210\u4E24\u884C:
        //   \u7B2C\u4E00\u884C \u6765\u6E90\u5207\u6362 + \u53F3\u4FA7\u5C0F\u6309\u94AE; \u7B2C\u4E8C\u884C\u4E00\u6761\u7EC3\u4E60\u6761 (\u65F6\u957F\u3001\u7EFC\u5408\u7EC3\u4E60
        //   \u8FDB\u5EA6\u3001\u7EFC\u5408\u586B\u7A7A / \u7EFC\u5408\u77ED\u8BED / \u4ECA\u65E5\u7279\u8BAD), \u8BFE\u7A0B\u5217\u8868\u7D27\u63A5\u7740\u51FA\u73B0\u3002
        const timeTxt = (ts.todaySec > 0 || ts.weekSec > 0)
            ? `\u23F1 ${ts.todaySec > 0
                  ? '\u4ECA\u5929 <b>' + Math.ceil(ts.todaySec / 60) + '</b> \u5206\u949F \u00b7 \u672C\u5468 <b>' + Math.ceil(ts.weekSec / 60) + '</b> \u5206\u949F'
                  : '\u672C\u5468\u5DF2\u5B66 <b>' + Math.ceil(ts.weekSec / 60) + '</b> \u5206\u949F'}`
            : '';
        const wrongTxt = (n) => n ? `<span class="ls-dash-wrong">\u5F85\u5F3A\u5316 ${n}</span>` : '';
        const hasMixed = !!(ms.w.total || ms.p.total);
        const mixedTxt = hasMixed
            ? `<span class="ls-dash-pool" title="${ai ? '\u4ECE\u5168\u90E8 AI \u77ED\u6587\u62BD\u9898' : '\u4ECE\u5168\u90E8\u8BFE\u7A0B\u62BD\u9898'}">\u{1F4CA} \u7EFC\u5408\u7EC3\u4E60</span>`
            + ` \u8BCD\u6C47 ${ms.w.seen}/${ms.w.total}${wrongTxt(ms.w.wrong)}`
            + ` \u00b7 \u77ED\u8BED ${ms.p.seen}/${ms.p.total}${wrongTxt(ms.p.wrong)}`
            : '';
        const dashStat = [timeTxt, mixedTxt].filter(Boolean).join('<span class="ls-dash-sep"></span>');
        // \u4ECA\u65E5\u7279\u8BAD\u5728\u573A\u65F6\u5B83\u662F\u552F\u4E00\u7684\u5B9E\u5FC3\u6309\u94AE, \u7EFC\u5408\u586B\u7A7A\u9000\u4E3A\u63CF\u8FB9
        const dashBtns = (hasMixed ? `
                        <button class="ls-dash-btn${trainerBtn ? '' : ' ls-dash-main'}" id="ls-mixed-cloze">\u270F\uFE0F \u7EFC\u5408\u586B\u7A7A</button>
                        <button class="ls-dash-btn" id="ls-mixed-match">\u{1F517} \u7EFC\u5408\u77ED\u8BED</button>` : '')
            + trainerBtn;
        const dash = (dashStat || dashBtns) ? `
                <div class="ls-dash${hasMixed ? ' ls-mixed-card' : ''}">
                    <div class="ls-dash-stat">${dashStat}</div>
                    <div class="ls-dash-btns">${dashBtns}</div>
                </div>` : '';
        const nBook  = bookLessons().length;
        const nAi    = storyLessons().length;
        const aiRead = ai ? list.filter(l => (prog[l.id] || {}).listened).length : 0;
        const action = ai
            ? `<button class="ls-top-btn" id="ls-stories-check" title="\u68C0\u67E5\u65B0\u77ED\u6587">\u21BB<span class="ls-top-btn-label"> \u68C0\u67E5\u66F4\u65B0</span></button>`
            : `<button class="ls-top-btn" id="ls-import-open" title="\u5BFC\u5165\u8BFE\u6587">\uFF0B<span class="ls-top-btn-label"> \u5BFC\u5165\u8BFE\u6587</span></button>`;
        const subTxt = ai
            ? `\u6309 3500 \u8BCD\u9ED8\u5199\u672C\u5B57\u6BCD\u987A\u5E8F \u00b7 \u70B9\u4EFB\u610F\u8BCD\u67E5\u8BCD${nAi ? ' \u00b7 \u5DF2\u542C\u8BFB ' + aiRead + '/' + nAi : ''}`
            : '\u542C\u8BFB \u2192 \u70B9\u8BCD \u2192 \u586B\u7A7A \u2192 \u77ED\u8BED';
        const top = `
                <div class="ls-home-top">
                    <div class="ls-src-seg" role="tablist">
                        <button class="ls-src-btn${ai ? '' : ' on'}" data-src="book" role="tab" aria-selected="${!ai}">\u{1F4D8} \u6559\u6750\u8BFE\u6587 <span class="ls-src-n">${nBook}</span></button>
                        <button class="ls-src-btn${ai ? ' on' : ''}" data-src="ai" role="tab" aria-selected="${ai}">\u2728 AI \u77ED\u6587 <span class="ls-src-n">${nAi}</span></button>
                    </div>
                    ${ai ? `<label class="ls-page-q${pq ? ' on' : ''}" title="\u6309\u9ED8\u5199\u672C\u9875\u7801\u627E\u77ED\u6587\uFF0C\u5982 3 \u6216 3-5">\u{1F4D6}
                        <input id="ls-page-q" type="text" inputmode="numeric" maxlength="7" placeholder="\u6309\u9875" value="${esc(pqRaw)}">
                        ${pq ? '<button class="ls-page-x" id="ls-page-x" title="\u6E05\u9664">\u00d7</button>' : ''}</label>` : ''}
                    <span class="ls-home-sub">${subTxt}</span>
                    ${action}
                </div>`;
        const empty = ai
            ? '<div class="ls-empty">\u8FD8\u6CA1\u6709 AI \u77ED\u6587\u3002\u8054\u7F51\u540E\u4F1A\u81EA\u52A8\u83B7\u53D6\uFF0C\u4E5F\u53EF\u4EE5\u70B9\u53F3\u4E0A\u89D2\u300C\u21BB\u300D\u68C0\u67E5\u66F4\u65B0\u3002</div>'
            : '<div class="ls-empty">\u6682\u65E0\u8BFE\u6587\u3002</div>';
        root.innerHTML = `
            <div class="ls-home">
                ${top}
                ${dash}
                <div class="ls-card-list${ai ? ' ls-card-list-ai' : ''}">${pqNote}${cards || (pq ? '' : empty)}</div>
            </div>
            <div class="ls-sheet-overlay" id="ls-import-overlay">
                <div class="ls-sheet ls-import-sheet" id="ls-import-sheet"></div>
            </div>`;
    }

    // ─── Render: 单课页框架 ─────────────────────────────────
    function openLesson(id, tab) {
        const l = lessonById(id);
        if (!l) { renderHome(); return; }
        stopPlay();
        if ((curSource === 'ai') !== isStory(l)) setSource(isStory(l) ? 'ai' : 'book');
        curLesson  = l;
        curTab     = tab || 'read';
        clozeState = null;
        matchState = null;
        mixedKind  = null;
        try { window.DB?.setPref?.('lesson_last', id); } catch (e) {}
        // v149: \u9875\u5934\u4E0E\u4E09\u6B65\u5207\u6362\u5E76\u6210\u4E00\u884C (\u5BBD\u5C4F), \u7A84\u5C4F\u4E24\u884C\u4F46\u90FD\u538B\u4F4E\u3002
        root.innerHTML = `
            <div class="ls-lesson">
                <div class="ls-top">
                    <div class="ls-head">
                        <button class="ls-back" id="ls-back" title="${isStory(l) ? '\u5168\u90E8\u77ED\u6587' : '\u5168\u90E8\u8BFE\u6587'}">${ICON_BACK}</button>
                        <div class="ls-head-text">
                            <button class="ls-head-switch" id="ls-lesson-switch" title="${isStory(l) ? '\u5207\u6362\u77ED\u6587' : '\u5207\u6362\u8BFE\u6587'}">
                                <span class="ls-head-title">${esc(l.title)}</span>
                                <span class="ls-switch-caret">\u25BE</span>
                            </button>
                            <div class="ls-head-sub">${isStory(l) ? esc(l.id) + ' \u00b7 ' + esc(genreZh(l.genre)) + ' \u00b7 ' : ''}${esc(l.titleZh || '')}${isStory(l) ? storySpanTxt(l) : ''}</div>
                        </div>
                        <div class="ls-head-prog" id="ls-head-prog"></div>
                    </div>
                    <div class="ls-tabs">
                        <button class="ls-tab" data-lstab="read">\u{1F4D6} ${isStory(l) ? '\u77ED\u6587' : '\u8BFE\u6587'}</button>
                        <button class="ls-tab" data-lstab="cloze">\u270F\uFE0F \u586B\u7A7A</button>
                        <button class="ls-tab" data-lstab="phrases">\u{1F517} \u77ED\u8BED</button>
                    </div>
                </div>
                <div class="ls-switch-menu" id="ls-switch-menu">${switchMenuHtml(l.id)}</div>
                <div class="ls-panel" id="ls-panel"></div>
            </div>`;
        renderHeaderProgress();
        switchTab(curTab);
    }

    // ─── Render: 综合练习页 (跨全部课程) ───────────────────
    // 与单课页共用 #ls-panel 与全部练习渲染函数; curLesson 置空,
    // 题目自带 _lesson 引用, 渲染时按题取所属课文。
    function openMixed(kind) {
        stopPlay();
        curLesson  = null;
        curTab     = 'mixed';
        mixedKind  = kind;                 // cloze | match
        clozeState = null;
        matchState = null;
        const title = kind === 'match' ? '\u7EFC\u5408\u77ED\u8BED\u5339\u914D' : '\u7EFC\u5408\u586B\u7A7A';
        root.innerHTML = `
            <div class="ls-lesson">
                <div class="ls-head">
                    <button class="ls-back" id="ls-back" title="\u5168\u90E8\u8BFE\u6587">${ICON_BACK}</button>
                    <div class="ls-head-text">
                        <div class="ls-head-title">\u{1F4CA} ${title}</div>
                        <div class="ls-head-sub">${poolName()}\u62BD\u9898 \u00b7 \u9519\u8FC7\u7684\u4F18\u5148\u91CD\u73B0</div>
                    </div>
                    <div class="ls-head-prog"></div>
                </div>
                <div class="ls-panel" id="ls-panel"></div>
            </div>`;
        renderMixedSetupPanel();
    }

    function renderMixedSetupPanel() {
        const panel = root.querySelector('#ls-panel');
        if (!panel) return;
        clozeState = null;
        matchState = null;
        const ms   = mixedStats();
        const size = getLessonGroupSize() || 30;
        if (mixedKind === 'match') {
            const s = ms.p;
            panel.innerHTML = `
                <div class="ls-cloze-setup">
                    ${matchResumeHtml()}
                    <div class="ls-setup-title">${poolName()}\u7684 ${s.total} \u5BF9\u77ED\u8BED\u91CC\u62BD ${Math.min(size, s.total)} \u5BF9\u7EC3\u4E00\u7EC4</div>
                    <div class="ls-setup-sub">\u5DF2\u7EC3 ${s.seen} \u5BF9 \u00b7 \u5F85\u5F3A\u5316 ${s.wrong} \u5BF9 \u00b7 \u672A\u7EC3 ${s.total - s.seen} \u5BF9</div>
                    <div class="ls-setup-btns">
                        <button class="wl-btn-primary" id="ls-match-start">\u{1F3AE} \u5F00\u59CB\u5339\u914D</button>
                    </div>
                    <div class="ls-setup-note">\u9009\u9898\u987A\u5E8F: \u4E0A\u6B21\u9519\u8FC7\u7684 \u2192 \u8FD8\u6CA1\u7EC3\u8FC7\u7684 \u2192 \u6700\u4E45\u6CA1\u7EC3\u7684\u3002\u6BCF\u7EC4\u9898\u91CF\u5728\u8BBE\u7F6E \u2192 \u5B66\u4E60\u91CC\u6539\u3002</div>
                </div>`;
        } else {
            const s = ms.w;
            panel.innerHTML = `
                <div class="ls-cloze-setup">
                    ${clozeResumeHtml()}
                    <div class="ls-setup-title">${poolName()}\u7684 ${s.total} \u4E2A\u8BCD\u91CC\u62BD ${Math.min(size, s.total)} \u9898\u7EC3\u4E00\u7EC4</div>
                    <div class="ls-setup-sub">\u5DF2\u7EC3 ${s.seen} \u8BCD \u00b7 \u5F85\u5F3A\u5316 ${s.wrong} \u8BCD \u00b7 \u672A\u7EC3 ${s.total - s.seen} \u8BCD</div>
                    <div class="ls-setup-btns">
                        <button class="wl-btn-primary"   id="ls-cloze-choice">\u{1F520} \u9009\u62E9\u586B\u7A7A\uFF084 \u9009 1\uFF09</button>
                        <button class="wl-btn-secondary" id="ls-cloze-spell">\u2328\uFE0F \u62FC\u5199\u586B\u7A7A\uFF08\u952E\u5165\uFF09</button>
                    </div>
                    <label class="ls-setup-hintopt"><input type="checkbox" id="ls-cloze-hint" checked> \u62FC\u5199\u6A21\u5F0F\u663E\u793A\u9996\u5B57\u6BCD\u63D0\u793A</label>
                    <div class="ls-setup-note">\u9009\u9898\u987A\u5E8F: \u4E0A\u6B21\u505A\u9519\u7684 \u2192 \u8FD8\u6CA1\u7EC3\u8FC7\u7684 \u2192 \u6700\u4E45\u6CA1\u7EC3\u7684\u3002\u6BCF\u7EC4\u9898\u91CF\u5728\u8BBE\u7F6E \u2192 \u5B66\u4E60\u91CC\u6539\u3002</div>
                </div>`;
        }
    }

    // 课程切换下拉: 课内页点标题展开, 点选切课并保持当前学习步骤。
    function switchMenuHtml(currentId) {
        return lessons().map(l => {
            const cur = l.id === currentId;
            return `<button class="ls-switch-item${cur ? ' cur' : ''}" data-switch="${esc(l.id)}">
                <span class="ls-switch-en">${esc(l.title)}</span>
                <span class="ls-switch-meta">${esc(l.titleZh || '')} \u00b7 ${(l.words || []).length} \u8BCD${cur ? ' \u00b7 \u5F53\u524D' : ''}</span>
            </button>`;
        }).join('');
    }

    function toggleSwitchMenu(force) {
        const m = root.querySelector('#ls-switch-menu');
        if (!m) return;
        const open = (force != null) ? force : !m.classList.contains('open');
        m.classList.toggle('open', open);
        root.querySelector('#ls-lesson-switch')?.classList.toggle('open', open);
    }

    function renderHeaderProgress() {
        const el = root.querySelector('#ls-head-prog');
        if (!el || !curLesson) return;
        const p = loadProgress()[curLesson.id] || {};
        const bits = [];
        if (p.listened)          bits.push('\u542C\u2713');
        if (p.clozeBest != null) bits.push('\u586B ' + p.clozeBest + '%');
        if (p.matchDone)         bits.push('\u77ED\u2713');
        if (!bits.length) {
            // 没有完整里程碑时给档案里的部分进度, 与主页卡口径一致
            const rec = loadPracRec();
            const wp  = Object.keys(rec.w).filter(k => k.indexOf(curLesson.id + '-W') === 0).length;
            if (wp) bits.push('\u7EC3\u8FC7 ' + Math.min(wp, (curLesson.words || []).length) + ' \u8BCD');
        }
        el.textContent = bits.join(' \u00b7 ');
    }

    function switchTab(tab) {
        stopPlay();
        curTab = tab;
        root.querySelectorAll('.ls-tab').forEach(t =>
            t.classList.toggle('active', t.dataset.lstab === tab));
        const panel = root.querySelector('#ls-panel');
        if (!panel || !curLesson) return;
        if (tab === 'read')         renderRead(panel);
        else if (tab === 'cloze')   renderClozeSetup(panel);
        else if (tab === 'phrases') renderPhrases(panel);
    }

    // ─── 课文 (听读 + 点词) ─────────────────────────────────
    // 句子内的蓝色词: 按该句关联的词条把 surface 的首个词边界命中
    // 包成 <span class="ls-word">。先在原文上定位、再分段转义拼接:
    // 定位与转义解耦, 撇号等被 esc 改写的字符不影响边界判断,
    // "run" 也不会命中进 "runners"。
    // v148: 词标注之外的每个英文词也包成 <span class="ls-tok">, 「查词」
    // 模式下点它弹出统一词库释义 (stories.js 的 HSVLex)。「听句」模式
    // 下 ls-tok 没有任何行为, 点击冒泡到句子 —— 与旧版一模一样。
    const TOK_SPLIT = /([A-Za-z]+(?:['\u2019-][A-Za-z]+)*)/;
    function tokHtml(text) {
        return String(text || '').split(TOK_SPLIT)
            .map((part, i) => (i % 2) ? `<span class="ls-tok">${esc(part)}</span>` : esc(part))
            .join('');
    }
    function sentenceHtml(lesson, s) {
        const hits = (lesson.words || [])
            .filter(w => w.sent === s.id)
            .map(w => ({ w: w, at: findWordStart(s.text, w.surface) }))
            .filter(x => x.at >= 0)
            .sort((a, b) => a.at - b.at);
        let html = '';
        let pos  = 0;
        hits.forEach(x => {
            if (x.at < pos) return;                 // 与前一命中重叠, 保留靠前者
            html += tokHtml(s.text.slice(pos, x.at))
                 + `<span class="ls-word" data-wid="${esc(x.w.id)}">${esc(x.w.surface)}</span>`;
            pos = x.at + x.w.surface.length;
        });
        html += tokHtml(s.text.slice(pos));
        const hard = s.hard ? ' ls-hard' : '';
        const mark = s.hard ? '<span class="ls-hard-mark" title="\u96BE\u53E5">\u96BE</span>' : '';
        return `<span class="ls-sent${hard}" data-sid="${esc(s.id)}">${html}${mark}</span>`;
    }

    // 点词模式: lookup = 点任意词查词, listen = 点句子听单句 (旧行为)。
    // AI 短文默认查词, 教材课文默认听句; 各自记住上次的选择。
    function tapMode() {
        const kind = isStory(curLesson) ? 'ai' : 'book';
        const v    = window.DB?.getPref?.('lesson_tap_' + kind, '') || '';
        return v === 'lookup' || v === 'listen' ? v : (kind === 'ai' ? 'lookup' : 'listen');
    }
    function setTapMode(v) {
        const kind = isStory(curLesson) ? 'ai' : 'book';
        try { window.DB?.setPref?.('lesson_tap_' + kind, v); } catch (e) {}
        const text = root.querySelector('.ls-text');
        if (text) text.classList.toggle('ls-tap-lookup', v === 'lookup');
        const btn  = root.querySelector('#ls-tapmode');
        if (btn) {
            btn.classList.toggle('on', v === 'lookup');
            btn.textContent = v === 'lookup' ? '\u{1F50D} \u70B9\u8BCD\u67E5\u8BCD' : '\u{1F442} \u70B9\u53E5\u542C\u53E5';
        }
        root.querySelectorAll('.ls-read-hint').forEach(h => { h.textContent = readHint(v); });
    }
    function readHint(mode) {
        const hasZh = (curLesson.paras || []).some(p => p.zh);
        return (mode === 'lookup'
                ? '\u70B9\u4EFB\u610F\u8BCD\u67E5\u8BCD \u00b7 \u5212\u7EBF\u8BCD\u662F\u76EE\u6807\u8BCD \u00b7 \u25B6 \u542C\u6574\u6BB5'
                : '\u70B9\u53E5\u5B50\u542C\u5355\u53E5 \u00b7 \u70B9\u84DD\u8272\u8BCD\u770B\u8BE6\u89E3')
             + (hasZh ? ' \u00b7 \u70B9 \u8BD1 \u770B\u6BB5\u8BD1' : '');
    }
    function renderRead(panel) {
        const l     = curLesson;
        const hasZh = (l.paras || []).some(p => p.zh);
        const mode  = tapMode();
        const paras = (l.paras || []).map(p => {
            const inner = (p.sentences || []).map(s => sentenceHtml(l, s)).join(' ');
            const trBtn = p.zh
                ? `<button class="ls-para-tr" data-tr="${esc(p.id)}" title="\u663E\u793A/\u9690\u85CF\u672C\u6BB5\u8BD1\u6587">\u8BD1</button>`
                : '';
            const zhDiv = p.zh
                ? `<div class="ls-para-zh" data-zh="${esc(p.id)}">${esc(p.zh)}</div>`
                : '';
            return `<p class="ls-para">`
                 + `<button class="ls-para-play" data-para="${esc(p.id)}" title="\u64AD\u653E\u672C\u6BB5">\u25B6</button>`
                 + `${trBtn}${inner}</p>${zhDiv}`;
        }).join('');
        // 导入课缺句译时给修补入口 (内置课语料自带, 不会出现)
        const needZhFix = isUserLesson(curLesson.id)
            && allSentences(curLesson).some(x => !x.zh);
        panel.innerHTML = `
            <div class="ls-read">
                <div class="ls-read-bar">
                    <button class="wl-btn-primary" id="ls-play-all">\u25B6 \u64AD\u653E\u5168\u6587</button>
                    ${hasZh ? '<button class="ls-tool-btn" id="ls-read-zh-all" title="\u663E\u793A/\u9690\u85CF\u5168\u90E8\u8BD1\u6587">\u8BD1\u6587</button>' : ''}
                    ${needZhFix ? '<button class="ls-tool-btn ls-zhfix-open" id="ls-zh-fix" title="\u7ED9\u672C\u8BFE\u8865\u5168\u53E5\u7EA7\u4E2D\u6587\u8BD1\u6587">\u{1F310} \u8865\u53E5\u8BD1</button>' : ''}
                    <button class="ls-tool-btn${mode === 'lookup' ? ' on' : ''}" id="ls-tapmode" title="\u5207\u6362: \u70B9\u8BCD\u67E5\u8BCD / \u70B9\u53E5\u542C\u53E5">${mode === 'lookup' ? '\u{1F50D} \u70B9\u8BCD\u67E5\u8BCD' : '\u{1F442} \u70B9\u53E5\u542C\u53E5'}</button>
                    <button class="ls-tool-btn" id="ls-export-audio" title="把全文朗读导出成一个 MP3 文件, 拷到别的设备离线听">\u{1F3A7}<span class="ls-btn-label"> \u5BFC\u51FA\u97F3\u9891</span></button>
                    <button class="ls-tool-btn" id="ls-print" title="打印全文 (边听边看); 译文打开时一起打印">\u{1F5A8}<span class="ls-btn-label"> \u6253\u5370</span></button>
                    <span class="ls-read-hint ls-read-hint-bar">${esc(readHint(mode))}</span>
                </div>
                <div class="ls-text${mode === 'lookup' ? ' ls-tap-lookup' : ''}">${paras}</div>
                <div class="ls-read-hint ls-read-hint-foot">${esc(readHint(mode))}</div>
                ${lessonNavHtml(l)}
            </div>
            <div class="ls-sheet-overlay" id="ls-sheet-overlay">
                <div class="ls-sheet" id="ls-sheet"></div>
            </div>`;
    }

    // ─── 打印 (v155) ───────────────────────────────────────
    // 打印一份干净的全文, 边听导出的音频边看: 标题、出处、段落编号, 目标词加粗;
    // 屏幕上译文开着就逐段跟着译文; 末尾附目标词表 (词 · 词性 · 中文)。
    // 打印用独立的 #ls-print-sheet, @media print 只显示它, 不受页面排版影响。
    function printHtml(l, withZh) {
        const sentHtml = (s) => {
            const hits = (l.words || [])
                .filter(w => w.sent === s.id)
                .map(w => ({ w: w, at: findWordStart(s.text, w.surface) }))
                .filter(x => x.at >= 0)
                .sort((a, b) => a.at - b.at);
            let html = '', pos = 0;
            hits.forEach(x => {
                if (x.at < pos) return;
                html += esc(s.text.slice(pos, x.at)) + '<b>' + esc(x.w.surface) + '</b>';
                pos   = x.at + x.w.surface.length;
            });
            return html + esc(s.text.slice(pos));
        };
        const paras = (l.paras || []).map((p, i) => {
            const en = (p.sentences || []).map(sentHtml).join(' ');
            const zh = withZh && p.zh ? `<div class="pr-zh">${esc(p.zh)}</div>` : '';
            return `<div class="pr-para"><span class="pr-num">${i + 1}</span><p>${en}</p>${zh}</div>`;
        }).join('');
        const sub = [isStory(l) ? l.id : '', genreZh(l.genre), l.titleZh || '']
            .filter(Boolean).join(' \u00b7 ') + (isStory(l) ? storySpanTxt(l) : '');
        const words = (l.words || []).map(w =>
            `<div class="pr-w"><span class="pr-w-en">${esc(w.lemma || w.surface)}</span> <i>${esc(w.pos || '')}</i> ${esc(w.zh || '')}</div>`).join('');
        const table = words
            ? `<h2>\u76EE\u6807\u8BCD (${(l.words || []).length})</h2><div class="pr-words">${words}</div>`
            : '';
        return `<h1>${esc(l.title || '')}</h1><div class="pr-sub">${esc(sub)}</div>`
             + `<div class="pr-text">${paras}</div>${table}`
             + `<div class="pr-foot">VocabPeak \u00b7 ${esc(new Date().toLocaleDateString())}</div>`;
    }
    function printLesson(l) {
        if (!l) return;
        stopPlay();
        const zhShown = !!root.querySelector('.ls-para-zh.show');
        let sheet = document.getElementById('ls-print-sheet');
        if (!sheet) {
            sheet    = document.createElement('div');
            sheet.id = 'ls-print-sheet';
            document.body.appendChild(sheet);
        }
        sheet.innerHTML = printHtml(l, zhShown);
        document.body.classList.add('ls-printing');
        // v161: 存 PDF 时浏览器拿网页标题当文件名 —— 换成「S0001 p001-005 #0003-0136 A Term Abroad」
        const oldTitle = document.title;
        document.title = window.AudioExport?.lessonName?.(l) || ((l.id ? l.id + ' ' : '') + (l.title || ''));
        const off = () => {
            document.body.classList.remove('ls-printing');
            document.title = oldTitle;
            window.removeEventListener('afterprint', off);
        };
        window.addEventListener('afterprint', off);
        try { window.print(); } catch (e) { off(); }
    }

    // 段译显隐: 单段切换 + 全局开关 (按当前是否全显决定方向)。
    function toggleParaZh(pid) {
        const div = root.querySelector(`.ls-para-zh[data-zh="${pid}"]`);
        const btn = root.querySelector(`.ls-para-tr[data-tr="${pid}"]`);
        if (!div) return;
        const show = !div.classList.contains('show');
        div.classList.toggle('show', show);
        btn?.classList.toggle('on', show);
        syncZhAllBtn();
    }
    function toggleAllParaZh() {
        const divs = Array.from(root.querySelectorAll('.ls-para-zh'));
        if (!divs.length) return;
        const showAll = divs.some(d => !d.classList.contains('show'));
        divs.forEach(d => d.classList.toggle('show', showAll));
        root.querySelectorAll('.ls-para-tr').forEach(b => b.classList.toggle('on', showAll));
        syncZhAllBtn();
    }
    function syncZhAllBtn() {
        const btn  = root.querySelector('#ls-read-zh-all');
        if (!btn) return;
        const divs = Array.from(root.querySelectorAll('.ls-para-zh'));
        btn.classList.toggle('on', divs.length > 0 && divs.every(d => d.classList.contains('show')));
    }

    function openWordSheet(w) {
        const overlay = root.querySelector('#ls-sheet-overlay');
        const sheet   = root.querySelector('#ls-sheet');
        if (!overlay || !sheet || !curLesson) return;
        const s       = sentenceById(curLesson, w.sent);
        const lemmaLn = (w.lemma.toLowerCase() !== w.surface.toLowerCase())
            ? `<div class="ls-sheet-lemma">\u539F\u578B: <b>${esc(w.lemma)}</b>\uFF08\u8BFE\u6587\u4E2D: ${esc(w.surface)}\uFF09</div>`
            : '';
        const phrases = (w.phrases || []).map((ph, i) => `
            <div class="ls-phrase-row">
                <button class="ls-mini-speak" data-say="${esc(ph.en)}">\u{1F50A}</button>
                <span class="ls-phrase-en">${esc(ph.en)}</span>
                <span class="ls-phrase-zh">${esc(ph.zh)}</span>
            </div>`).join('');
        sheet.innerHTML = `
            <div class="ls-sheet-head">
                <div class="ls-sheet-word">${esc(w.lemma)}
                    <button class="ls-mini-speak" data-say="${esc(w.surface)}">\u{1F50A}</button>
                </div>
                <button class="ls-sheet-close" id="ls-sheet-close">\u00d7</button>
            </div>
            ${lemmaLn}
            <div class="ls-sheet-pos">${esc(w.pos)}${w.level && window.HSVLex ? ' \u00b7 ' + esc(window.HSVLex.levelName(w.level)) : ''}${w.n3500 ? ' \u00b7 \u9ED8\u5199\u672C #' + esc(w.n3500) + pageTxt(w.n3500) : ''}</div>
            <div class="ls-sheet-zh">${esc(w.zh)}</div>
            ${s ? `<div class="ls-sheet-sent">
                <button class="ls-mini-speak" data-say="${esc(s.text)}">\u{1F50A}</button>
                <span>${esc(s.text)}</span>
            </div>` : ''}
            ${phrases ? `<div class="ls-sheet-phrases-title">\u5E38\u7528\u642D\u914D</div>${phrases}` : ''}
            <button class="wl-btn-primary ls-sheet-add" data-addword="${esc(w.id)}">\u2795 \u52A0\u5165\u751F\u8BCD\u672C</button>`;
        overlay.classList.add('open');
    }

    function closeWordSheet() {
        root.querySelector('#ls-sheet-overlay')?.classList.remove('open');
        root.querySelectorAll('.ls-tok.looking').forEach(x => x.classList.remove('looking'));
    }

    // v148: 点任意词查词 —— 统一词库 (3500 + 内置高中词) → 本篇 gloss
    // → 离线词典, 逐级回退。基础词 (B 级) 只查不收, 其余可一键入生词本
    // (原型、音标、释义、本句作例句)。专有名词词库里没有, 如实说明。
    let _lookup = null;     // 当前弹层的查词结果, 供「加入生词本」使用
    function openLookupSheet(tokEl) {
        const overlay = root.querySelector('#ls-sheet-overlay');
        const sheet   = root.querySelector('#ls-sheet');
        if (!overlay || !sheet || !curLesson) return;
        const surface = tokEl.textContent;
        const sentEl  = tokEl.closest('.ls-sent');
        const s       = sentEl ? sentenceById(curLesson, sentEl.dataset.sid) : null;
        const hit     = window.HSVLex?.lookup?.(surface, curLesson.gloss) || null;
        const isName  = !hit && /^[A-Z]/.test(surface) && sentEl
                        && sentEl.textContent.trim().indexOf(surface) > 0;
        _lookup = hit ? Object.assign({ surface: surface, sent: s }, hit) : null;
        root.querySelectorAll('.ls-tok.looking').forEach(x => x.classList.remove('looking'));
        tokEl.classList.add('looking');
        const head    = hit ? hit.head : surface;
        const lemmaLn = hit && hit.head.toLowerCase() !== surface.toLowerCase()
            ? `<div class="ls-sheet-lemma">\u539F\u578B: <b>${esc(hit.head)}</b>\uFF08\u6587\u4E2D: ${esc(surface)}\uFF09</div>` : '';
        const meta = [];
        if (hit && hit.level) meta.push(esc(window.HSVLex.levelName(hit.level)));
        if (hit && hit.n)     meta.push('\u9ED8\u5199\u672C #' + esc(hit.n) + pageTxt(hit.n));
        if (hit && hit.src === 'gloss') meta.push('\u672C\u7BC7\u6CE8\u91CA');
        if (hit && hit.src === 'dict')  meta.push('\u79BB\u7EBF\u8BCD\u5178');
        const collo = hit && hit.collo
            ? hit.collo.split(/\s*[·;,，]\s*/).filter(Boolean).slice(0, 3).map(c => `
            <div class="ls-phrase-row">
                <button class="ls-mini-speak" data-say="${esc(c)}">\u{1F50A}</button>
                <span class="ls-phrase-en">${esc(c)}</span>
            </div>`).join('') : '';
        const body = hit
            ? `${hit.ipa ? `<div class="ls-sheet-ipa">${esc(hit.ipa)}</div>` : ''}
               <div class="ls-sheet-zh">${esc(hit.zh || '\uFF08\u8BCD\u5E93\u91CC\u6CA1\u6709\u91CA\u4E49\uFF09')}</div>`
            : `<div class="ls-sheet-zh ls-sheet-miss">${isName
                ? '\u4E13\u6709\u540D\u8BCD (\u4EBA\u540D\u3001\u5730\u540D\u7B49)\uFF0C\u8BCD\u5E93\u4E0D\u6536\u5F55\u3002'
                : '\u7EDF\u4E00\u8BCD\u5E93\u548C\u79BB\u7EBF\u8BCD\u5178\u90FD\u6CA1\u6709\u8FD9\u4E2A\u8BCD\u3002'}</div>`;
        // v149: 3500 \u8BCD\u5DF2\u6574\u672C\u5E76\u5165\u5355\u8BCD\u672C, \u6309\u8BCD\u6761\u73B0\u72B6\u7ED9\u6309\u94AE: \u5DF2\u5728\u672C\u91CC \u2192 \u8BB0\u4E0B
        // \u8FD9\u53E5\u4F8B\u53E5 (\u53EA\u8865\u7A7A\u5B57\u6BB5); \u5DF2\u65A9\u7684\u719F\u8BCD \u2192 \u53D6\u6D88\u65A9\u5E76\u52A0\u5165\u590D\u4E60; \u4E0D\u5728\u672C\u91CC\u7684
        // \u975E\u57FA\u7840\u8BCD \u2192 \u52A0\u5165\u5355\u8BCD\u672C\u3002
        const canAdd = hit && hit.level !== 'B';
        let   nbE    = null;
        try {
            const hk = String(hit ? hit.head : '').trim().toLowerCase();
            nbE = hk ? (window.DB?.loadNotebook?.() || []).find(w => String(w.word || '').trim().toLowerCase() === hk) : null;
        } catch (e) { nbE = null; }
        if (_lookup) _lookup.cut = !!(nbE && window.DB?.isCut?.(nbE));
        const foot   = !hit ? ''
            : nbE && _lookup.cut
                ? `<button class="wl-btn-secondary ls-sheet-add" id="ls-lookup-add">\u21A9\uFE0E \u719F\u8BCD\uFF1A\u53D6\u6D88\u65A9\uFF0C\u52A0\u5165\u590D\u4E60</button>`
            : nbE
                ? `<button class="wl-btn-secondary ls-sheet-add" id="ls-lookup-add">\u{1F4CC} \u5DF2\u5728\u5355\u8BCD\u672C \u00B7 \u8BB0\u4E0B\u8FD9\u53E5\u4F8B\u53E5</button>`
            : canAdd
                ? `<button class="wl-btn-primary ls-sheet-add" id="ls-lookup-add">\u2795 \u52A0\u5165\u5355\u8BCD\u672C</button>`
                : `<div class="ls-sheet-note">\u57FA\u7840\u8BCD\uFF0C\u4E0D\u8FDB\u5355\u8BCD\u672C\u3002</div>`;
        sheet.innerHTML = `
            <div class="ls-sheet-head">
                <div class="ls-sheet-word">${esc(head)}
                    <button class="ls-mini-speak" data-say="${esc(hit ? hit.head : surface)}">\u{1F50A}</button>
                </div>
                <button class="ls-sheet-close" id="ls-sheet-close">\u00d7</button>
            </div>
            ${lemmaLn}
            ${meta.length ? `<div class="ls-sheet-pos">${meta.join(' \u00b7 ')}</div>` : ''}
            ${body}
            ${s ? `<div class="ls-sheet-sent">
                <button class="ls-mini-speak" data-say="${esc(s.text)}">\u{1F50A}</button>
                <span>${esc(s.text)}</span>
            </div>` : ''}
            ${collo ? `<div class="ls-sheet-phrases-title">\u5E38\u7528\u642D\u914D</div>${collo}` : ''}
            ${foot}`;
        overlay.classList.add('open');
    }

    function addLookupToNotebook() {
        const x = _lookup;
        if (!x || !window.DB?.upsertNotebookWord) return;
        const lesson = curLesson;
        const zh     = String(x.zh || '').replace(/\s+/g, ' ').trim();
        window.DB.upsertNotebookWord({
            word    : x.head,
            meaning : zh,
            phonetic: x.ipa || '',
            collo   : x.collo ? x.collo.split(/\s*[·;,，]\s*/).filter(Boolean).slice(0, 3).join(' \u00b7 ') : '',
            context : x.sent ? x.sent.text : '',
            contextCn: x.sent ? (x.sent.zh || '') : '',
            source  : lesson ? ((isStory(lesson) ? 'AI \u77ED\u6587 ' : '\u8BFE\u6587 ') + lesson.id + ' ' + lesson.title) : '',
            tags    : [isStory(lesson) ? 'AI\u77ED\u6587' : '\u8BFE\u6587'].concat(lesson ? [lesson.id] : [])
        }, { fillOnly: true });
        // v149: \u719F\u8BCD (\u5DF2\u65A9) \u53D6\u6D88\u65A9, \u56DE\u5230\u590D\u4E60
        if (x.cut) { try { window.DB.setCut?.(x.head, false); } catch (e) {} }
        window.App?.updateNotebookBadge?.();
        toast(x.cut ? '\u21A9\uFE0E \u5DF2\u53D6\u6D88\u65A9, \u52A0\u5165\u590D\u4E60: ' + x.head
                    : '\u{1F4D6} \u5DF2\u8BB0\u5165\u5355\u8BCD\u672C: ' + x.head);
        x.cut = false;
    }

    function addWordToNotebook(w, silent) {
        if (!window.DB?.upsertNotebookWord) { if (!silent) toast('\u751F\u8BCD\u672C\u4E0D\u53EF\u7528'); return; }
        const lesson = w._lesson || curLesson;
        const s  = lesson ? sentenceById(lesson, w.sent) : null;
        const en = (w.phrases || []).map(p => p.en).join(' \u00b7 ');
        const cn = (w.phrases || []).map(p => p.zh).join(' \u00b7 ');
        window.DB.upsertNotebookWord({
            word    : w.lemma,
            meaning : w.zh,
            collo   : en,
            colloCn : cn,
            context : s ? s.text : '',
            source  : lesson ? ((isStory(lesson) ? 'AI \u77ED\u6587 ' : '\u8BFE\u6587 ') + lesson.id + ' ' + lesson.title)
                             : '\u8BFE\u6587',
            tags    : [isStory(lesson) ? 'AI\u77ED\u6587' : '\u8BFE\u6587'].concat(lesson ? [lesson.id] : [])
        }, { fillOnly: true });    // v148: 已有的词只补空字段, 不盖整理过的释义
        window.App?.updateNotebookBadge?.();
        if (!silent) toast('\u{1F4D6} \u5DF2\u52A0\u5165\u751F\u8BCD\u672C: ' + w.lemma);
    }

    // 答错自动强化: 静默加入生词本 (已有则合并不重复), 再走统一记账
    // (v134: DB.recordWordResult 一处完成 mistakeCount / weak 打标 /
    // SRS 拉回到期 —— 原 flagQuizMistake 的职责已并入, 不再单独调用
    // 以免双计)。单词模块的到期复习队列即刻可见。
    function reinforceWord(w) {
        if (!window.DB?.upsertNotebookWord) return;
        try {
            addWordToNotebook(w, true);
            window.DB.recordWordResult?.(w.lemma, false, 'lesson');
        } catch (e) {}
    }

    // ─── 填空 (选择 / 拼写) ─────────────────────────────────
    // 设置页的「继续上次」区块: 有未完成会话时列出各组进度芯片,
    // 可整体继续也可点组直跳; 重新开始会覆盖旧存档。
    function clozeResumeHtml() {
        const sess = getSess('c');
        if (!sess || !Array.isArray(sess.g)) return '';
        const total = sess.g.reduce((n, g) => n + g.length, 0);
        const done  = Object.keys(sess.a || {}).length;
        if (!done || done >= total) return '';
        const chips = sess.g.map((g, i) => {
            const gd  = g.filter(id => sess.a && sess.a[id]).length;
            const cls = 'ls-grp-chip' + (gd === g.length ? ' full' : '');
            return `<button class="${cls}" data-resumegrp="${i}">${i + 1}<span class="ls-grp-n">${gd}/${g.length}</span></button>`;
        }).join('');
        const modeZh = sess.mode === 'choice' ? '\u9009\u62E9\u586B\u7A7A' : '\u62FC\u5199\u586B\u7A7A';
        return `
            <div class="ls-resume-box">
                <div class="ls-resume-title">\u23F3 \u4E0A\u6B21\u8FDB\u5EA6: ${modeZh} \u00b7 \u5DF2\u7B54 ${done} / ${total}</div>
                <div class="ls-grp-row">\u7EC4:${chips}</div>
                <button class="wl-btn-primary" id="ls-cloze-resume-sess">\u25B6 \u7EE7\u7EED\u4E0A\u6B21</button>
                <div class="ls-setup-note">\u70B9\u7EC4\u53F7\u76F4\u63A5\u8DF3\u8FDB\u90A3\u4E00\u7EC4\uFF1B\u4E0B\u65B9\u91CD\u65B0\u5F00\u59CB\u4F1A\u6E05\u6389\u4E0A\u6B21\u8FDB\u5EA6\u3002</div>
            </div>`;
    }

    // 从存档恢复填空会话。词条按 ID 从当前语料还原, 课被删/改过
    // 导致缺失的条目自动剔除; targetGi 指定则落到该组首道未答题。
    function resumeClozeSess(targetGi) {
        const sess = getSess('c');
        if (!sess || !Array.isArray(sess.g)) return false;
        const pool = curLesson ? (curLesson.words || []).slice() : mixedWordPool();
        const byId = {};
        pool.forEach(w => { byId[w.id] = w; });
        const groups = sess.g.map(g => g.map(id => byId[id]).filter(Boolean))
                             .filter(g => g.length);
        if (!groups.length) { clearSess('c'); toast('\u4E0A\u6B21\u8FDB\u5EA6\u5DF2\u5931\u6548'); return false; }
        const answers = {};
        Object.keys(sess.a || {}).forEach(id => {
            if (!byId[id]) return;
            const pair = sess.a[id];
            const ans  = { ok: !!pair[0] };
            if (pair[1] != null) {
                if (sess.mode === 'choice') ans.pickedId = pair[1];
                else                        ans.typed    = pair[1];
            }
            answers[id] = ans;
        });
        const opts = {};
        Object.keys(sess.o || {}).forEach(id => {
            if (byId[id] && Array.isArray(sess.o[id])) opts[id] = sess.o[id];
        });
        clozeState = {
            kind    : curLesson ? 'lesson' : 'mixed',
            smart   : !!sess.sm,
            mode    : sess.mode === 'spell' ? 'spell' : 'choice',
            hint    : !!sess.hint,
            showZh  : (window.DB?.getPref?.('lesson_cloze_zh', '1') !== '0'),
            pool    : pool,
            groups  : groups,
            gi      : 0,
            idx     : 0,
            opts    : opts,
            answers : answers,
            autoT   : 0
        };
        const st = clozeState;
        if (targetGi != null) {
            st.gi = Math.max(0, Math.min(targetGi, groups.length - 1));
            const un = groups[st.gi].findIndex(w => !answers[w.id]);
            st.idx = un >= 0 ? un : 0;
        } else {
            st.gi  = Math.max(0, Math.min(sess.gi || 0, groups.length - 1));
            st.idx = Math.max(0, Math.min(sess.idx || 0, groups[st.gi].length - 1));
        }
        persistClozeSess();
        renderClozeQuestion();
        return true;
    }

    // 本课练习档案统计 (设置页展示 + 智能开关默认值)
    function lessonArchStats(lesson) {
        const rec = loadPracRec();
        const pfx = lesson.id + '-W';
        let seen = 0, wrong = 0;
        Object.keys(rec.w).forEach(k => {
            if (k.indexOf(pfx) !== 0) return;
            seen++;
            if (!rec.w[k][3]) wrong++;
        });
        return { seen: seen, wrong: wrong, total: (lesson.words || []).length };
    }

    function renderClozeSetup(panel) {
        clozeState = null;
        const p     = loadProgress()[curLesson.id] || {};
        const best  = (p.clozeBest != null) ? `\u5386\u53F2\u6700\u4F73: ${p.clozeBest}%` : '\u5C1A\u672A\u7EC3\u4E60';
        const total = (curLesson.words || []).length;
        const size  = getLessonGroupSize();
        const grpN  = chunkGroups((curLesson.words || []), size).length;
        const grp   = grpN > 1 ? `\uFF0C\u5206 ${grpN} \u7EC4\u7EC3 (\u6BCF\u7EC4\u7EA6 ${size} \u9898\uFF0C\u53EF\u5728\u8BBE\u7F6E\u91CC\u6539)` : '';
        // 智能选题开关: 练过本课就默认勾上 —— 第二轮起只抽薄弱的一组,
        // 不必每轮重刷全部四五十题; 第一次接触默认整卷, 先完整过一遍。
        const arch  = lessonArchStats(curLesson);
        const smart = arch.seen > 0;
        const stats = arch.seen
            ? `\u672C\u8BFE\u6863\u6848: \u7EC3\u8FC7 ${Math.min(arch.seen, arch.total)}/${arch.total} \u8BCD \u00b7 \u5F85\u5F3A\u5316 ${arch.wrong} \u8BCD`
            : '';
        panel.innerHTML = `
            <div class="ls-cloze-setup">
                ${clozeResumeHtml()}
                <div class="ls-setup-title">\u7528\u539F\u6587\u53E5\u5B50\u6316\u7A7A\u84DD\u8272\u8BCD\uFF0C\u5171 ${total} \u9898${grp}</div>
                <div class="ls-setup-sub">${best}${stats ? ' \u00b7 ' + stats : ''}</div>
                <label class="ls-setup-smartopt"><input type="checkbox" id="ls-cloze-smart-opt"${smart ? ' checked' : ''}>
                    \u{1F3AF} \u667A\u80FD\u9009\u9898\uFF1A\u6BCF\u6B21\u53EA\u62BD\u4E00\u7EC4\uFF08${size || 30} \u9898\uFF09\uFF0C\u505A\u9519\u7684\u548C\u6CA1\u7EC3\u8FC7\u7684\u4F18\u5148\uFF1B\u4E0D\u52FE\u5219\u6574\u5377\u5206\u7EC4\u7EC3\uFF08\u5237\u65B0\u5386\u53F2\u6700\u4F73\uFF09</label>
                <div class="ls-setup-btns">
                    <button class="wl-btn-primary"   id="ls-cloze-choice">\u{1F520} \u9009\u62E9\u586B\u7A7A\uFF084 \u9009 1\uFF09</button>
                    <button class="wl-btn-secondary" id="ls-cloze-spell">\u2328\uFE0F \u62FC\u5199\u586B\u7A7A\uFF08\u952E\u5165\uFF09</button>
                </div>
                <label class="ls-setup-hintopt"><input type="checkbox" id="ls-cloze-hint" checked> \u62FC\u5199\u6A21\u5F0F\u663E\u793A\u9996\u5B57\u6BCD\u63D0\u793A</label>
            </div>`;
    }

    // 单课启动分流: 按设置页「智能选题」勾选走智能一组或整卷
    function startLessonCloze(mode) {
        const sm = root.querySelector('#ls-cloze-smart-opt');
        if (sm && sm.checked) startSmartCloze(mode);
        else                  startCloze(mode);
    }

    // 智能一组 (单课版): 与综合练习同一套选题 —— 上次做错的 →
    // 没练过的 → 最久没练的, 每次一组。不刷新历史最佳 (那是整卷
    // 的可比成绩), 但每题作答照常进日志/档案/错词强化。
    function startSmartCloze(mode, hintOpt) {
        const hint = (hintOpt != null)
            ? !!hintOpt
            : !!root.querySelector('#ls-cloze-hint')?.checked;
        const pool = (curLesson.words || []).slice();
        if (!pool.length) { toast('\u672C\u8BFE\u6CA1\u6709\u8BCD\u6761'); return; }
        const size = getLessonGroupSize() || 30;
        const grp  = pickSmartGroup(pool, loadPracRec().w, size, it => it.id);
        clozeState = {
            kind    : 'lesson',
            smart   : true,
            mode    : mode,
            hint    : hint,
            showZh  : (window.DB?.getPref?.('lesson_cloze_zh', '1') !== '0'),
            pool    : pool,
            groups  : [grp],
            gi      : 0,
            idx     : 0,
            opts    : {},
            answers : {},
            autoT   : 0
        };
        persistClozeSess();
        renderClozeQuestion();
    }

    // 当前组的题目数组。答案/选项序始终按词条 ID 全局记录,
    // 组只是把长队列切成带休息点的段落。
    function clozeQueue(st) { return st.groups[st.gi]; }
    function clozeTotalAll(st) {
        return st.groups.reduce((n, g) => n + g.length, 0);
    }

    function startCloze(mode, hintOpt) {
        // 从结果页「再练一轮」进来时 setup 复选框已不在 DOM，用上一轮的值。
        const hint = (hintOpt != null)
            ? !!hintOpt
            : !!root.querySelector('#ls-cloze-hint')?.checked;
        // 单课填空精选上限 (v138, v139 收紧): 词多的课 (80-100 词)
        // 全量出题一轮太长。上限 = 组容量 × 1 (默认 30 题, 一轮一组
        // 约 8-15 分钟, v132 实测 15-30 秒/题) —— 按「一天一课」节奏
        // 定: 当天还有精读与短语匹配, 全天约 25-40 分钟。学有余力时
        // 结果页「再练一轮」会重新精选 (错题+未练优先自动换血), 加练
        // 天然支持。超限时按练习档案智能精选 —— 错过的置顶、没练过
        // 的其次、练过的按最久未练排 (与综合练习同一套
        // pickSmartGroup); 未入选的词后续轮次自然轮换, 不会永久漏词。
        // 组容量设 0 (不分组) 表示用户要全量, 不裁。
        const all = (curLesson.words || []).slice();
        const gsz = getLessonGroupSize();
        const cap = gsz;
        let items;
        if (cap && all.length > cap) {
            items = pickSmartGroup(all, loadPracRec().w, cap, it => it.id);
            toast('\u{1F3AF} \u672C\u8F6E\u7CBE\u9009 ' + items.length + ' \u9898\uFF08\u5171 '
                  + all.length + ' \u8BCD\uFF0C\u9519\u9898\u4E0E\u672A\u7EC3\u4F18\u5148\uFF09');
        } else {
            items = shuffle(all);
        }
        clozeState = {
            kind    : 'lesson',
            mode    : mode,                                // choice | spell
            hint    : hint,
            showZh  : (window.DB?.getPref?.('lesson_cloze_zh', '1') !== '0'),
            pool    : (curLesson.words || []).slice(),     // 干扰项抽样池 (仍用全课词条, 干扰更丰富)
            groups  : chunkGroups(items, gsz),
            gi      : 0,
            idx     : 0,
            opts    : {},                                  // wid -> 选项 ID 序 (稳定, 回看不重排)
            answers : {},                                  // wid -> { ok, pickedId?, typed? }
            autoT   : 0                                    // 答对自动跳题令牌
        };
        persistClozeSess();
        renderClozeQuestion();
    }

    // 综合填空: 从全部课程的词条里智能抽一组。每组即一次会话,
    // 结束后「再来一组」按最新档案重新抽。
    function startMixedCloze(mode, hintOpt) {
        const hint = (hintOpt != null)
            ? !!hintOpt
            : !!root.querySelector('#ls-cloze-hint')?.checked;
        const pool = mixedWordPool();
        if (!pool.length) { toast('\u8FD8\u6CA1\u6709\u8BFE\u6587\u8BCD\u6761'); return; }
        const size = getLessonGroupSize() || 30;   // \u300C\u4E0D\u5206\u7EC4\u300D\u65F6\u7EFC\u5408\u7EC3\u4E60\u4ECD\u6309 30 \u62BD
        const grp  = pickSmartGroup(pool, loadPracRec().w, size, it => it.id);
        clozeState = {
            kind    : 'mixed',
            mode    : mode,
            hint    : hint,
            showZh  : (window.DB?.getPref?.('lesson_cloze_zh', '1') !== '0'),
            pool    : pool,
            groups  : [grp],
            gi      : 0,
            idx     : 0,
            opts    : {},
            answers : {},
            autoT   : 0
        };
        persistClozeSess();
        renderClozeQuestion();
    }

    // 词性重合优先的干扰项抽样。pos 形如 'n. / v.'，按词性标记求交集。
    // pool 传入抽样范围: 单课用本课词条, 综合练习用全课程词条。
    function posTokens(pos) {
        return String(pos || '').split(/[\/\s]+/).filter(t => /\w/.test(t));
    }
    function pickDistractors(target, n, pool) {
        const others = pool.filter(w => w.id !== target.id);
        const tset   = new Set(posTokens(target.pos));
        const same   = others.filter(w => posTokens(w.pos).some(t => tset.has(t)));
        const rest   = others.filter(w => !same.includes(w));
        const mixed  = shuffle(same).concat(shuffle(rest));
        return mixed.slice(0, n);
    }

    function clozeSentenceHtml(lesson, w, ans) {
        const s = sentenceById(lesson, w.sent);
        if (!s) return '';
        // 先按词边界在原文定位, 再分段转义 —— 见 sentenceHtml 的说明。
        const at = findWordStart(s.text, w.surface);
        let html;
        if (at >= 0) {
            const blank = ans
                ? `<span class="ls-blank ${ans.ok ? 'ok' : 'bad'}" id="ls-blank">${esc(w.surface)}</span>`
                : '<span class="ls-blank" id="ls-blank">______</span>';
            html = esc(s.text.slice(0, at)) + blank + esc(s.text.slice(at + w.surface.length));
        } else {
            html = esc(s.text);
        }
        // 整句朗读: 有意提供 —— 未答时听原句即是「听力填空」练法。
        return `<div class="ls-cloze-sentrow">`
             + `<button class="ls-mini-speak" data-say="${esc(s.text)}" title="\u64AD\u653E\u672C\u53E5">\u{1F50A}</button>`
             + `<div class="ls-cloze-senttext">${html}</div></div>`;
    }

    function renderClozeQuestion() {
        const st    = clozeState;
        const panel = root.querySelector('#ls-panel');
        if (!st || !panel) return;
        _tQShown = Date.now();   // v132: 答题计速起点 (答后重渲染会重置, 无害)
        const queue    = clozeQueue(st);
        const w        = queue[st.idx];
        const lesson   = w._lesson || curLesson;
        const ans      = st.answers[w.id] || null;
        const grouped  = st.groups.length > 1;
        const answered = queue.filter(x => st.answers[x.id]).length;
        const isLast   = st.idx === queue.length - 1;
        const lastGrp  = st.gi === st.groups.length - 1;
        const endLabel = lastGrp ? '\u4EA4\u5377' : '\u672C\u7EC4\u5B8C\u6210';

        let body;
        if (st.mode === 'choice') {
            // 选项顺序按题缓存: 回看已答题时不重排。统一小写显示,
            // 句首词形 (Race / As a result) 的大写会直接暴露答案。
            if (!st.opts[w.id]) {
                st.opts[w.id] = shuffle([w].concat(pickDistractors(w, 3, st.pool))).map(o => o.id);
            }
            const optWord = oid => st.pool.find(o => o.id === oid) || wordById(lesson, oid);
            const btns = st.opts[w.id].map((oid, oi) => {
                const o   = optWord(oid);
                let   cls = 'ls-opt';
                if (ans) {
                    if (oid === w.id)              cls += ' ok';
                    else if (oid === ans.pickedId) cls += ' bad';
                }
                return `<button class="${cls}" data-opt="${esc(oid)}"${ans ? ' disabled' : ''}>`
                     + `<span class="ls-opt-num">${oi + 1}</span>${esc(o ? o.surface.toLowerCase() : '')}</button>`;
            }).join('');
            body = `<div class="ls-opts">${btns}</div>`;
        } else {
            const hint = st.hint
                ? `<span class="ls-spell-hint">\u9996\u5B57\u6BCD: <b>${esc(w.surface.charAt(0))}</b></span>`
                : '';
            body = `
                <div class="ls-spell-row">
                    <input type="text" class="ls-spell-input" id="ls-spell-input"
                           placeholder="\u8F93\u5165\u7B54\u6848\u540E\u56DE\u8F66" autocomplete="off"
                           autocapitalize="off" spellcheck="false"
                           value="${ans ? esc(ans.typed || '') : ''}"${ans ? ' disabled' : ''}>
                    <button class="wl-btn-primary" id="ls-spell-submit"${ans ? ' disabled' : ''}>\u786E\u5B9A</button>
                </div>
                <div class="ls-spell-meta">${hint}</div>`;
        }

        // 已答题回看: 反馈区固定显示。答对会在 1 秒后自动进下一题,
        // 手动点「下一题」仍然可用 (立即跳)。
        const feedback = ans
            ? (ans.ok
                ? `<span class="ls-fb-ok">\u2713 \u6B63\u786E</span>`
                : `<span class="ls-fb-bad">\u2717 \u6B63\u786E\u7B54\u6848: <b>${esc(w.surface)}</b></span>`)
              + ` <span class="ls-fb-zh">${esc(w.zh)}</span>`
              + (ans.ok ? '' : ` <span class="ls-fb-srs">\u{1F4CC} \u5DF2\u8BB0\u5165\u5F3A\u5316\u590D\u4E60</span>`)
              + ` <button class="wl-btn-primary ls-fb-next" id="ls-cloze-next">${isLast ? endLabel + ' \u2192' : '\u4E0B\u4E00\u9898 \u2192'}</button>`
            : '';

        // 中文开关: 显示整句译文 (词义在作答后的反馈里已给出);
        // 旧导入课没有句译时回退为词义提示。
        const s      = sentenceById(lesson, w.sent);
        const zhLine = st.showZh
            ? (s && s.zh
                ? `<div class="ls-zh-hint"><span class="ls-zh-label">\u8BD1\u6587</span>${esc(s.zh)}</div>`
                : `<div class="ls-zh-hint"><span class="ls-zh-label">\u91CA\u4E49</span>${esc(w.zh)}</div>`)
            : '';
        const srcLine = (st.kind === 'mixed' && lesson)
            ? `<div class="ls-cloze-src">\u51FA\u81EA\u300A${esc(lesson.title)}\u300B</div>`
            : (st.smart
                ? '<div class="ls-cloze-src">\u{1F3AF} \u667A\u80FD\u9009\u9898\uFF1A\u505A\u9519\u7684\u548C\u6CA1\u7EC3\u8FC7\u7684\u4F18\u5148</div>'
                : '');
        const prog = (st.kind === 'mixed')
            ? `\u672C\u7EC4 ${st.idx + 1} / ${queue.length} \u00b7 \u5DF2\u7B54 ${answered}`
            : (grouped
                ? `\u7B2C ${st.gi + 1}/${st.groups.length} \u7EC4 \u00b7 ${st.idx + 1} / ${queue.length} \u00b7 \u5DF2\u7B54 ${answered}`
                : `${st.idx + 1} / ${queue.length} \u00b7 \u5DF2\u7B54 ${answered}`);

        // 分组会话: 组号芯片一键跳组 (含各组已答数), 不必按顺序做完
        const grpRow = (st.groups.length > 1)
            ? `<div class="ls-grp-row">\u7EC4:${st.groups.map((g, i) => {
                    const gd  = g.filter(x => st.answers[x.id]).length;
                    const cls = 'ls-grp-chip' + (i === st.gi ? ' cur' : '') + (gd === g.length ? ' full' : '');
                    return `<button class="${cls}" data-jumpgrp="${i}">${i + 1}<span class="ls-grp-n">${gd}/${g.length}</span></button>`;
                }).join('')}</div>`
            : '';

        panel.innerHTML = `
            <div class="ls-cloze">
                <div class="ls-cloze-top">
                    <div class="ls-cloze-navs">
                        <button class="ls-nav-btn" id="ls-cloze-prev"${(st.idx === 0 && st.gi === 0) ? ' disabled' : ''} title="\u4E0A\u4E00\u9898">${ICON_PREV}</button>
                        <span class="ls-cloze-prog">${prog}</span>
                        <button class="ls-nav-btn ls-nav-next" id="ls-cloze-nextq" title="\u4E0B\u4E00\u9898">${isLast ? endLabel : ICON_NEXT}</button>
                    </div>
                    <div class="ls-cloze-tools">
                        <button class="ls-tool-btn${st.showZh ? ' on' : ''}" id="ls-zh-toggle" title="\u663E\u793A/\u9690\u85CF\u6574\u53E5\u8BD1\u6587">\u4E2D\u6587</button>
                        <button class="ls-cloze-quit" id="ls-cloze-quit">\u9000\u51FA</button>
                    </div>
                </div>
                ${grpRow}
                ${srcLine}
                <div class="ls-cloze-sent">${clozeSentenceHtml(lesson, w, ans)}</div>
                ${zhLine}
                ${body}
                <div class="ls-cloze-feedback" id="ls-cloze-feedback">${feedback}</div>
                <div class="ls-kbd-hint">\u5FEB\u6377\u952E: \u2190 \u2192 \u5207\u6362\u9898\u76EE${st.mode === 'choice' ? ' \u00b7 1-4 \u9009\u62E9\u9009\u9879' : ''} \u00b7 \u56DE\u8F66\u4E0B\u4E00\u9898 \u00b7 \u7B54\u5BF9\u81EA\u52A8\u8FDB\u4E0B\u4E00\u9898</div>
            </div>`;
        const inp = panel.querySelector('#ls-spell-input');
        if (inp && !ans) {
            inp.focus();
            inp.addEventListener('keydown', e => {
                if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); submitSpell(); }
            });
        }
    }

    function clozeGoPrev() {
        const st = clozeState;
        if (!st) return;
        st.autoT++;                            // 手动导航使挂起的自动跳题失效
        if (st.idx === 0) {
            // 组首继续往前 = 回上一组最后一题, 组间可自由往返
            if (st.gi > 0) {
                st.gi--;
                st.idx = clozeQueue(st).length - 1;
                persistClozeSess();
                renderClozeQuestion();
            }
            return;
        }
        st.idx--;
        persistClozeSess();
        renderClozeQuestion();
    }
    function clozeGoNext() {
        const st = clozeState;
        if (!st) return;
        st.autoT++;
        const queue = clozeQueue(st);
        if (st.idx >= queue.length - 1) {
            if (st.gi >= st.groups.length - 1) renderClozeResult();
            else                               renderClozeGroupResult();
            return;
        }
        st.idx++;
        persistClozeSess();
        renderClozeQuestion();
    }
    function nextClozeGroup() {
        const st = clozeState;
        if (!st || st.gi >= st.groups.length - 1) return;
        st.autoT++;
        st.gi++;
        st.idx = 0;
        persistClozeSess();
        renderClozeQuestion();
    }
    // 跳到第 gi 组: 落到该组第一道未答题 (全答过则落到第一题回看)
    function jumpToClozeGroup(gi) {
        const st = clozeState;
        if (!st || gi < 0 || gi >= st.groups.length) return;
        st.autoT++;
        st.gi = gi;
        const un = st.groups[gi].findIndex(w => !st.answers[w.id]);
        st.idx = un >= 0 ? un : 0;
        persistClozeSess();
        renderClozeQuestion();
    }
    function toggleClozeZh() {
        const st = clozeState;
        if (!st) return;
        st.showZh = !st.showZh;
        try { window.DB?.setPref?.('lesson_cloze_zh', st.showZh ? '1' : '0'); } catch (e) {}
        renderClozeQuestion();
    }

    function gradeCloze(isCorrect, w, detail) {
        const st = clozeState;
        if (st.answers[w.id]) return;               // 已答过, 不重复计分
        st.answers[w.id] = Object.assign({ ok: isCorrect }, detail || {});
        // v132: 答题计速 —— 从出题渲染到作答的秒数, 家长后台据此识别
        // "乱点糊弄" (平均每题过快)。上限 120 秒防走神污染均值。
        if (_tQShown) _tNoteAnswer((Date.now() - _tQShown) / 1000);
        try { window.DB?.bumpDaily?.({ quizTotal: 1, quizCorrect: isCorrect ? 1 : 0 }); }
        catch (e) {}
        bumpPracRec('w', w.id, isCorrect);          // 练习档案: 综合练习按它选题
        if (!isCorrect) reinforceWord(w);           // 答错 → 生词本 + 拉回到期复习
        // v134: 答对也记账 —— 该词若在生词本里 (多半是以前错过的),
        // 课文里答对同样推动薄弱词毕业进度 (连对跨日规则见 db.js);
        // 不在生词本则 no-op。
        else window.DB?.recordWordResult?.(w.lemma, true, 'lesson');
        persistClozeSess();                         // 会话进度落盘, 关掉再回来能接着做
        speak(w.surface);
        renderClozeQuestion();                      // 状态驱动重渲染: 选项着色/回填/反馈
        if (isCorrect) {
            // 答对 1 秒后自动进下一题。令牌 + 位置双重校验:
            // 用户在这 1 秒内手动切题/退出/重开, 定时器就作废。
            const token = ++st.autoT;
            const gi = st.gi, idx = st.idx;
            setTimeout(() => {
                if (clozeState === st && st.autoT === token
                    && st.gi === gi && st.idx === idx) clozeGoNext();
            }, 1000);
        }
    }

    function submitChoice(optId) {
        const st = clozeState;
        const w  = clozeQueue(st)[st.idx];
        if (st.answers[w.id]) return;
        gradeCloze(optId === w.id, w, { pickedId: optId });
    }

    function submitSpell() {
        const st  = clozeState;
        const w   = clozeQueue(st)[st.idx];
        const inp = root.querySelector('#ls-spell-input');
        if (!inp || inp.disabled || st.answers[w.id]) return;
        const val = String(inp.value || '').trim().toLowerCase().replace(/\s+/g, ' ');
        const ans = w.surface.trim().toLowerCase().replace(/\s+/g, ' ');
        gradeCloze(val === ans, w, { typed: inp.value });
    }

    // 组间小结: 每组结束的自然休息点。中途退出的部分不算白做 ——
    // 每题作答即刻计入日志/练习档案/错词强化, 只有「历史最佳」
    // 需要整卷答完才刷新。
    function renderClozeGroupResult() {
        const st    = clozeState;
        const panel = root.querySelector('#ls-panel');
        if (!st || !panel) return;
        const queue   = clozeQueue(st);
        const done    = queue.filter(x => st.answers[x.id]);
        const ok      = done.filter(x => st.answers[x.id].ok).length;
        const skipped = queue.length - done.length;
        const allN    = clozeTotalAll(st);
        const allDone = Object.keys(st.answers).length;
        const nextN   = st.groups[st.gi + 1].length;
        panel.innerHTML = `
            <div class="ls-result">
                <div class="ls-result-score">\u7B2C ${st.gi + 1} \u7EC4 \u2713</div>
                <div class="ls-result-sub">\u672C\u7EC4 ${ok} / ${done.length} \u9898\u6B63\u786E${
                    skipped ? ` \u00b7 \u8DF3\u8FC7 ${skipped} \u9898` : ''} \u00b7 \u603B\u8FDB\u5EA6 ${allDone} / ${allN}</div>
                ${skipped ? `<button class="wl-btn-secondary" id="ls-cloze-resume">\u21A9 \u56DE\u672C\u7EC4\u672A\u7B54\u9898</button>` : ''}
                <div class="ls-result-btns">
                    <button class="wl-btn-primary" id="ls-cloze-nextgroup">\u2192 \u7EE7\u7EED\u7B2C ${st.gi + 2} \u7EC4\uFF08${nextN} \u9898\uFF09</button>
                    <button class="wl-btn-secondary" id="ls-cloze-quit">\u4F11\u606F\u4E00\u4E0B</button>
                </div>
                <div class="ls-result-note">\u5DF2\u505A\u7684\u9898\u90FD\u5DF2\u8BB0\u5F55, \u9519\u8BCD\u5DF2\u8FDB\u5F3A\u5316\u590D\u4E60 \u2014\u2014 \u4E2D\u9014\u4F11\u606F\u4E0D\u767D\u505A\u3002</div>
            </div>`;
    }

    function renderClozeResult() {
        const st    = clozeState;
        const panel = root.querySelector('#ls-panel');
        if (!st || !panel) return;
        const allWords   = st.groups.reduce((a, g) => a.concat(g), []);
        const total      = allWords.length;
        const doneWords  = allWords.filter(w => st.answers[w.id]);
        const correct    = doneWords.filter(w => st.answers[w.id].ok).length;
        const wrong      = doneWords.filter(w => !st.answers[w.id].ok);
        const unanswered = total - doneWords.length;
        const pct        = doneWords.length
            ? Math.round(correct * 100 / doneWords.length) : 0;

        if (!unanswered) clearSess('c');   // 整卷答完, 进度存档使命完成

        // 单课: 最佳成绩只在「整卷完整作答」时刷新 —— 智能一组是
        // 30 题子集, 成绩与整卷不可比, 不入历史最佳。
        let recordLine = '';
        if (st.kind === 'lesson' && !st.smart && curLesson) {
            const prev = loadProgress()[curLesson.id] || {};
            if (!unanswered) {
                bumpProgress(curLesson.id, {
                    clozeBest : Math.max(pct, prev.clozeBest || 0),
                    clozeRuns : (prev.clozeRuns || 0) + 1
                });
                renderHeaderProgress();
                if (pct > 0 && pct >= (prev.clozeBest || 0)) recordLine = ' \u00b7 \u65B0\u7EAA\u5F55\uFF01';
            }
        }

        const wrongRows = wrong.map(w => `
            <div class="ls-wrong-row">
                <button class="ls-mini-speak" data-say="${esc(w.surface)}">\u{1F50A}</button>
                <span class="ls-wrong-en">${esc(w.surface)}</span>
                <span class="ls-wrong-zh">${esc(w.zh)}</span>
            </div>`).join('');
        const mixedFoot = (st.kind === 'mixed')
            ? (() => { const ms = mixedStats();
                return `<div class="ls-result-note">\u603B\u8FDB\u5EA6: \u5DF2\u7EC3 ${ms.w.seen} / ${ms.w.total} \u8BCD \u00b7 \u5F85\u5F3A\u5316 ${ms.w.wrong} \u8BCD</div>`; })()
            : (st.smart && curLesson
                ? (() => { const a = lessonArchStats(curLesson);
                    return `<div class="ls-result-note">\u672C\u8BFE\u8FDB\u5EA6: \u7EC3\u8FC7 ${Math.min(a.seen, a.total)} / ${a.total} \u8BCD \u00b7 \u5F85\u5F3A\u5316 ${a.wrong} \u8BCD \u00b7 \u667A\u80FD\u4E00\u7EC4\u4E0D\u8BA1\u5165\u5386\u53F2\u6700\u4F73\uFF0C\u6574\u5377\u624D\u8BA1</div>`; })()
                : '');
        panel.innerHTML = `
            <div class="ls-result">
                <div class="ls-result-score">${pct}%</div>
                <div class="ls-result-sub">${correct} / ${doneWords.length} \u9898\u6B63\u786E${
                    unanswered ? ` \u00b7 \u8FD8\u6709 ${unanswered} \u9898\u672A\u4F5C\u7B54` : recordLine}</div>
                ${unanswered ? `<button class="wl-btn-primary" id="ls-cloze-resume">\u21A9 \u7EE7\u7EED\u4F5C\u7B54</button>` : ''}
                ${wrong.length ? `
                    <div class="ls-result-wrong-title">\u9519\u8BCD ${wrong.length} \u4E2A</div>
                    <div class="ls-wrong-list">${wrongRows}</div>
                    <div class="ls-result-note">\u2713 \u9519\u8BCD\u5DF2\u81EA\u52A8\u52A0\u5165\u751F\u8BCD\u672C\uFF0C\u4F1A\u6309\u9057\u5FD8\u66F2\u7EBF\u5B89\u6392\u5F3A\u5316\u590D\u4E60\uFF08\u5355\u8BCD \u2192 \u590D\u4E60\uFF09\u3002</div>`
                  : (!unanswered ? '<div class="ls-result-perfect">\u{1F3C6} \u5168\u5BF9\uFF0C\u6EE1\u5206\u901A\u5173\uFF01</div>' : '')}
                <div class="ls-result-btns">
                    <button class="wl-btn-secondary" id="ls-cloze-again">\u{1F504} \u518D\u7EC3\u4E00\u8F6E</button>
                    <button class="wl-btn-secondary" id="ls-cloze-back">\u8FD4\u56DE</button>
                </div>
                ${mixedFoot}
            </div>`;
    }

    // 从小结/结果页回到第一道未作答的题继续 (跨组查找)。
    function clozeResume() {
        const st = clozeState;
        if (!st) return;
        for (let g = 0; g < st.groups.length; g++) {
            const i = st.groups[g].findIndex(w => !st.answers[w.id]);
            if (i >= 0) { st.gi = g; st.idx = i; persistClozeSess(); renderClozeQuestion(); return; }
        }
        renderClozeQuestion();
    }
    // ─── 短语 (浏览 + 中英匹配) ─────────────────────────────
    // 短语对携带稳定 key (词条ID|en) 与所属词条/课程引用, 练习档案
    // 按 key 记录。取数走 lessonPhrasesAll / lessonPhrasesCore:
    // 练习只出精选, 浏览显示全部。

    // 短语页/综合短语设置页的「继续上次」区块 (与填空同款交互)
    function matchResumeHtml() {
        const sess = getSess('m');
        if (!sess || !Array.isArray(sess.g)) return '';
        const total = sess.g.reduce((n, g) => n + g.length, 0);
        const done  = (sess.done || []).length;
        if (!done || done >= total) return '';
        const doneSet = new Set(sess.done || []);
        const chips = sess.g.map((g, i) => {
            const gd  = g.filter(k => doneSet.has(k)).length;
            const cls = 'ls-grp-chip' + (gd === g.length ? ' full' : '');
            return `<button class="${cls}" data-resumemgrp="${i}">${i + 1}<span class="ls-grp-n">${gd}/${g.length}</span></button>`;
        }).join('');
        return `
            <div class="ls-resume-box">
                <div class="ls-resume-title">\u23F3 \u4E0A\u6B21\u8FDB\u5EA6: \u5DF2\u5339\u914D ${done} / ${total} \u5BF9</div>
                <div class="ls-grp-row">\u7EC4:${chips}</div>
                <button class="wl-btn-primary" id="ls-match-resume-sess">\u25B6 \u7EE7\u7EED\u4E0A\u6B21</button>
                <div class="ls-setup-note">\u5DF2\u914D\u5E73\u7684\u4E0D\u91CD\u505A\uFF1B\u91CD\u65B0\u5F00\u59CB\u4F1A\u6E05\u6389\u4E0A\u6B21\u8FDB\u5EA6\u3002</div>
            </div>`;
    }

    // 从存档恢复匹配会话。短语按 key 从当前语料还原, 缺失剔除。
    function resumeMatchSess(targetGi) {
        const sess = getSess('m');
        if (!sess || !Array.isArray(sess.g)) return false;
        const pool  = curLesson ? lessonPhrasesAll(curLesson) : mixedPhrasePoolAll();
        const byKey = {};
        pool.forEach(p => { byKey[p.key] = p; });
        const groups = sess.g.map(g => g.map(k => byKey[k]).filter(Boolean))
                             .filter(g => g.length);
        if (!groups.length) { clearSess('m'); toast('\u4E0A\u6B21\u8FDB\u5EA6\u5DF2\u5931\u6548'); return false; }
        initMatchState(curLesson ? 'lesson' : 'mixed', groups);
        const st = matchState;
        (sess.done || []).forEach(k => { if (byKey[k]) st.doneSet.add(k); });
        st.matched = st.doneSet.size;
        st.misses  = sess.miss || {};
        (sess.missKeys || []).forEach(k => { if (byKey[k]) st.missLog[k] = byKey[k]; });
        // 落点: 指定组, 或存档组, 组已配平则找第一个没配平的组
        let gi = (targetGi != null) ? targetGi : (sess.gi || 0);
        gi = Math.max(0, Math.min(gi, groups.length - 1));
        if (targetGi == null && groups[gi].every(p => st.doneSet.has(p.key))) {
            const un = groups.findIndex(g => g.some(p => !st.doneSet.has(p.key)));
            if (un >= 0) gi = un;
        }
        st.gi = gi;
        persistMatchSess();
        startMatchGroup();
        return true;
    }

    function renderPhrases(panel) {
        matchState = null;
        const all    = lessonPhrasesAll(curLesson);
        const sel    = lessonPhraseSel(curLesson.id);
        const keep   = sel ? new Set(sel) : null;
        const coreN  = keep ? all.filter(p => keep.has(p.key)).length : all.length;
        const rows = (curLesson.words || []).map(w => {
            const phs = (w.phrases || []).map(ph => {
                const key  = w.id + '|' + ph.en;
                const core = !keep || keep.has(key);
                return `
                <div class="ls-phrase-row${core ? '' : ' ls-phrase-ext'}">
                    <button class="ls-phrase-star${core ? ' on' : ''}" data-star="${esc(key)}"
                            title="${core ? '\u79FB\u51FA\u7CBE\u9009 (\u4E0D\u518D\u53C2\u4E0E\u5339\u914D\u7EC3\u4E60)' : '\u52A0\u5165\u7CBE\u9009'}">${core ? '\u2605' : '\u2606'}</button>
                    <button class="ls-mini-speak" data-say="${esc(ph.en)}">\u{1F50A}</button>
                    <span class="ls-phrase-en">${esc(ph.en)}</span>
                    <span class="ls-phrase-zh">${esc(ph.zh)}</span>
                </div>`;
            }).join('');
            if (!phs) return '';
            return `<div class="ls-phrase-group">
                <div class="ls-phrase-word">${esc(w.lemma)} <span class="ls-phrase-wzh">${esc(w.zh)}</span></div>
                ${phs}
            </div>`;
        }).join('');
        const size  = getLessonGroupSize();
        const grpN  = chunkGroups(new Array(coreN), size).length;
        const cnt   = keep
            ? `\u7CBE\u9009 ${coreN} / \u5171 ${all.length} \u5BF9`
            : `\u5171 ${all.length} \u5BF9`;
        const hint  = `${cnt}${grpN > 1 ? ` \u00b7 \u5206 ${grpN} \u7EC4` : ''}${
            (!keep && all.length > PHRASE_CAP)
                ? ` \u00b7 \u504F\u591A\uFF0C\u5EFA\u8BAE\u70B9\u300C\u2728 \u7CBE\u9009\u300D\u538B\u5230 ${PHRASE_CAP} \u4EE5\u5185`
                : ''}`;
        panel.innerHTML = `
            <div class="ls-phrases">
                ${matchResumeHtml()}
                <div class="ls-read-bar">
                    <button class="wl-btn-primary" id="ls-match-start">\u{1F3AE} \u5339\u914D\u7EC3\u4E60\uFF08${coreN} \u5BF9\uFF09</button>
                    ${keep ? `<button class="ls-tool-btn" id="ls-match-start-all" title="\u542B\u672A\u5165\u9009\u7684\u6269\u5C55\u77ED\u8BED">\u7EC3\u5168\u90E8 ${all.length}</button>` : ''}
                    <button class="ls-tool-btn" id="ls-phrase-sel-open" title="\u667A\u80FD\u7CBE\u9009\u91CD\u8981\u77ED\u8BED">\u2728 \u7CBE\u9009</button>
                    <span class="ls-read-hint">${hint}</span>
                </div>
                <div class="ls-phrase-list">${rows}</div>
            </div>
            <div class="ls-sheet-overlay" id="ls-sheet-overlay">
                <div class="ls-sheet" id="ls-sheet"></div>
            </div>`;
    }

    // 精选弹层: 本地智能精选 (推荐) / AI 精选 / 恢复全部
    function openPhraseSelSheet() {
        const sheet   = root.querySelector('#ls-sheet');
        const overlay = root.querySelector('#ls-sheet-overlay');
        if (!sheet || !overlay || !curLesson) return;
        const all   = lessonPhrasesAll(curLesson);
        const sel   = lessonPhraseSel(curLesson.id);
        const hasAI = !!window.AIEngine?.hasAPIKey?.();
        sheet.innerHTML = `
            <div class="ls-sheet-head">
                <div class="ls-sheet-word">\u2728 \u7CBE\u9009\u77ED\u8BED</div>
                <button class="ls-sheet-close" id="ls-sheet-close">\u00d7</button>
            </div>
            <div class="ls-zhfix">
                <div class="ls-zhfix-info">\u672C\u8BFE\u5171 ${all.length} \u5BF9\u77ED\u8BED${sel ? `\uFF0C\u5F53\u524D\u7CBE\u9009 ${sel.length} \u5BF9` : ''}\u3002\u7CBE\u9009\u53EA\u662F\u6807\u8BB0\u4E0D\u662F\u5220\u9664: \u5339\u914D\u7EC3\u4E60\u4E0E\u7EFC\u5408\u7EC3\u4E60\u53EA\u51FA\u7CBE\u9009\uFF0C\u6D4F\u89C8\u9875\u4FDD\u7559\u5168\u90E8\uFF0C\u661F\u6807\u53EF\u9010\u6761\u5FAE\u8C03\u3002</div>
                <button class="wl-btn-primary ls-zhfix-btn" id="ls-psel-smart">\u2728 \u667A\u80FD\u7CBE\u9009\u5230 ${PHRASE_CAP} \u4EE5\u5185\uFF08\u672C\u5730\uFF0C\u63A8\u8350\uFF09</button>
                <div class="ls-zhfix-noai">\u89C4\u5219: \u8BFE\u6587\u539F\u6587\u51FA\u73B0\u7684\u642D\u914D\u4F18\u5148\uFF0C\u6BCF\u8BCD\u5148\u4FDD\u4E00\u6761\u517C\u987E\u8986\u76D6\u9762\u3002</div>
                ${hasAI ? `<button class="wl-btn-secondary ls-zhfix-btn" id="ls-psel-ai">\u{1F916} AI \u7CBE\u9009\uFF08\u8054\u7F51\uFF0C\u6309\u9AD8\u8003\u4EF7\u503C\u6311\uFF09</button>` : ''}
                ${sel ? `<button class="wl-btn-secondary ls-zhfix-btn" id="ls-psel-clear">\u21A9 \u6062\u590D\u5168\u90E8\uFF08\u6E05\u9664\u7CBE\u9009\uFF09</button>` : ''}
                <div class="ls-zhfix-msg" id="ls-psel-msg"></div>
            </div>`;
        overlay.classList.add('open');
    }

    function runPhraseSelSmart() {
        if (!curLesson) return;
        const keep = smartPhraseSel(curLesson, PHRASE_CAP);
        setLessonPhraseSel(curLesson.id, keep);
        closeWordSheet();
        toast(`\u2728 \u5DF2\u7CBE\u9009 ${keep.length} \u5BF9\uFF0C\u661F\u6807\u53EF\u5FAE\u8C03`);
        switchTab('phrases');
    }

    async function runPhraseSelAI() {
        const btn = root.querySelector('#ls-psel-ai');
        const msg = root.querySelector('#ls-psel-msg');
        if (!btn || !curLesson || !window.AIEngine?.callClaudeJSON) return;
        btn.disabled    = true;
        btn.textContent = '\u23F3 AI \u6311\u9009\u4E2D\u2026';
        if (msg) msg.textContent = '';
        try {
            const all   = lessonPhrasesAll(curLesson);
            const lines = all.map((p, i) => `${i + 1}. ${p.en} \u2014 ${p.zh}\uFF08\u8BCD: ${p.word.lemma}\uFF09`).join('\n');
            const user  = `\u8BFE\u6587\u300A${curLesson.title}\u300B\u7684\u77ED\u8BED\u642D\u914D\u6E05\u5355\u5982\u4E0B\u3002`
                + `\u8BF7\u4ECE\u4E2D\u7CBE\u9009\u4E0D\u8D85\u8FC7 ${Math.min(PHRASE_CAP, all.length)} \u6761\u6700\u503C\u5F97\u9AD8\u4E2D\u751F\u80CC\u8BB5\u7684`
                + `\uFF08\u9AD8\u8003\u9AD8\u9891\u3001\u8BFE\u6587\u539F\u53E5\u51FA\u73B0\u3001\u8868\u8FBE\u529F\u80FD\u5F3A\u7684\u4F18\u5148\uFF1B\u540C\u4E00\u8BCD\u7684\u76F8\u8FD1\u642D\u914D\u53EA\u7559\u4E00\u6761\uFF09\u3002`
                + `\n\u53EA\u8F93\u51FA JSON: { "keep": [\u5E8F\u53F7...] }\uFF0C\u4E0D\u8981\u4EFB\u4F55\u89E3\u91CA\u3002\n\n${lines}`;
            const out = await window.AIEngine.callClaudeJSON(
                '\u4F60\u662F\u9AD8\u8003\u82F1\u8BED\u5907\u8003\u4E13\u5BB6\u3002\u53EA\u8F93\u51FA JSON\u3002', user,
                { maxTokens: 1500 });
            const nums = (out && Array.isArray(out.keep)) ? out.keep : null;
            if (!nums || !nums.length) throw new Error('\u8FD4\u56DE\u91CC\u6CA1\u6709 keep \u5E8F\u53F7\u6570\u7EC4');
            const keep = [];
            nums.forEach(n => {
                const p = all[Number(n) - 1];
                if (p && keep.indexOf(p.key) < 0) keep.push(p.key);
            });
            if (!keep.length) throw new Error('\u5E8F\u53F7\u65E0\u6CD5\u5BF9\u5E94\u77ED\u8BED');
            setLessonPhraseSel(curLesson.id, keep.slice(0, PHRASE_CAP));
            closeWordSheet();
            toast(`\u{1F916} AI \u5DF2\u7CBE\u9009 ${Math.min(keep.length, PHRASE_CAP)} \u5BF9`);
            switchTab('phrases');
        } catch (e) {
            btn.disabled    = false;
            btn.textContent = '\u{1F916} AI \u7CBE\u9009\uFF08\u8054\u7F51\uFF0C\u6309\u9AD8\u8003\u4EF7\u503C\u6311\uFF09';
            if (msg) msg.textContent = '\u7CBE\u9009\u5931\u8D25: '
                + (window.AIEngine?.friendlyError?.(e) || e.message || e);
        }
    }

    // 星标微调: 首次点击时把「默认全选」落成显式清单再增删
    function togglePhraseStar(key) {
        if (!curLesson) return;
        const all = lessonPhrasesAll(curLesson);
        let sel = lessonPhraseSel(curLesson.id);
        if (!sel) sel = all.map(p => p.key);
        const i = sel.indexOf(key);
        if (i >= 0) sel.splice(i, 1);
        else        sel.push(key);
        setLessonPhraseSel(curLesson.id, sel);
        switchTab('phrases');
    }

    // ─── 补句译 (导入课数据修补) ────────────────────────────
    // 旧导入课没有句级译文, 填空页「中文」只能回退显示词义。
    // 两条补全路: ① 已配 AI Key (设置 → AI) 时一键在线翻译
    // (DeepSeek/豆包国内直连, Claude/OpenAI 需网络可达);
    // ② 复制提示词发给任意 AI, 把返回 JSON 粘回来。
    // 译文合并后随用户课存 localStorage, 并同步到云端。
    function zhFixPrompt(lesson) {
        const sents = allSentences(lesson);
        const lines = sents.map((s, i) => `${i + 1}. ${s.text}`).join('\n');
        return '\u4F60\u662F\u82F1\u8BED\u6559\u6750\u7FFB\u8BD1\u52A9\u624B\u3002\u628A\u4E0B\u5217\u82F1\u6587\u8BFE\u6587\u53E5\u5B50\u9010\u53E5\u7FFB\u8BD1\u6210\u8D34\u5408\u4E2D\u56FD\u9AD8\u4E2D\u6559\u6750\u8BED\u4F53\u7684\u4E2D\u6587\u3002\n'
             + '\u53EA\u8F93\u51FA\u4E00\u4E2A JSON \u5BF9\u8C61\uFF0C\u4E0D\u8981\u4EFB\u4F55\u89E3\u91CA\u6587\u5B57\u548C Markdown \u6807\u8BB0:\n'
             + '{ "zh": ["\u7B2C1\u53E5\u8BD1\u6587", "\u7B2C2\u53E5\u8BD1\u6587", ...] }\n'
             + `\u6570\u7EC4\u957F\u5EA6\u5FC5\u987B\u662F ${sents.length}\uFF0C\u987A\u5E8F\u4E0E\u7F16\u53F7\u4E00\u4E00\u5BF9\u5E94\u3002\n\n${lines}`;
    }

    // 把译文数组合并进课文并保存; 段译缺失时由句译拼接。
    function applySentenceZh(lesson, zhArr) {
        if (!Array.isArray(zhArr)) return { ok: false, err: '\u8FD4\u56DE\u7684\u4E0D\u662F zh \u6570\u7EC4' };
        const flat = allSentences(lesson);
        if (zhArr.length !== flat.length) {
            return { ok: false, err: `\u53E5\u6570\u4E0D\u7B26: \u8BFE\u6587 ${flat.length} \u53E5\uFF0C\u8BD1\u6587 ${zhArr.length} \u6761` };
        }
        flat.forEach((sen, i) => {
            const z = String(zhArr[i] || '').trim().replace(/\s+/g, ' ');
            if (z) sen.zh = z;
        });
        (lesson.paras || []).forEach(pa => {
            if (!pa.zh && (pa.sentences || []).every(x => x.zh)) {
                pa.zh = pa.sentences.map(x => x.zh).join('');
            }
        });
        if (isUserLesson(lesson.id) && window.DB?.saveUserLessons) {
            window.DB.saveUserLessons(userLessons().map(l => l.id === lesson.id ? lesson : l));
        }
        return { ok: true };
    }

    function openZhFixSheet() {
        const sheet   = root.querySelector('#ls-sheet');
        const overlay = root.querySelector('#ls-sheet-overlay');
        if (!sheet || !overlay || !curLesson) return;
        const n     = allSentences(curLesson).filter(x => !x.zh).length;
        const hasAI = !!window.AIEngine?.hasAPIKey?.();
        sheet.innerHTML = `
            <div class="ls-sheet-head">
                <div class="ls-sheet-word">\u{1F310} \u8865\u5168\u53E5\u8BD1</div>
                <button class="ls-sheet-close" id="ls-sheet-close">\u00d7</button>
            </div>
            <div class="ls-zhfix">
                <div class="ls-zhfix-info">\u672C\u8BFE\u8FD8\u6709 ${n} \u53E5\u6CA1\u6709\u4E2D\u6587\u8BD1\u6587\u3002\u8865\u5168\u540E\uFF0C\u586B\u7A7A\u9875\u7684\u300C\u4E2D\u6587\u300D\u5F00\u5173\u4F1A\u663E\u793A\u6574\u53E5\u8BD1\u6587\uFF0C\u8BFE\u6587\u9875\u4E5F\u80FD\u770B\u6BB5\u8BD1\u3002</div>
                ${hasAI
                    ? `<button class="wl-btn-primary ls-zhfix-btn" id="ls-zhfix-ai">\u{1F916} \u7528 AI \u81EA\u52A8\u7FFB\u8BD1\uFF08\u8054\u7F51\uFF09</button>
                       <div class="ls-zhfix-or">\u2014 \u6216\u624B\u52A8\u8D34\u8BD1\u6587 \u2014</div>`
                    : `<div class="ls-zhfix-noai">\u8FD8\u6CA1\u914D AI Key\uFF08\u8BBE\u7F6E \u2192 AI \u53EF\u914D DeepSeek / \u8C46\u5305\uFF0C\u56FD\u5185\u76F4\u8FDE\uFF09\u3002\u4E5F\u53EF\u4EE5\u624B\u52A8\u8D34\u8BD1\u6587:</div>`}
                <button class="wl-btn-secondary ls-zhfix-btn" id="ls-zhfix-copy">\u{1F4CB} \u590D\u5236\u7FFB\u8BD1\u63D0\u793A\u8BCD</button>
                <textarea class="ls-import-textarea ls-zhfix-ta" id="ls-zhfix-ta" placeholder='\u628A AI \u8FD4\u56DE\u7684 JSON \u7C98\u5230\u8FD9\u91CC\uFF0C\u5F62\u5982 { "zh": ["...", "..."] }'></textarea>
                <button class="wl-btn-primary ls-zhfix-btn" id="ls-zhfix-apply">\u2713 \u5BFC\u5165\u8BD1\u6587</button>
                <div class="ls-zhfix-msg" id="ls-zhfix-msg"></div>
            </div>`;
        overlay.classList.add('open');
    }

    async function runZhFixAI() {
        const btn = root.querySelector('#ls-zhfix-ai');
        const msg = root.querySelector('#ls-zhfix-msg');
        if (!btn || !curLesson || !window.AIEngine?.callClaudeJSON) return;
        btn.disabled    = true;
        btn.textContent = '\u23F3 \u7FFB\u8BD1\u4E2D\u2026 (\u5341\u51E0\u79D2)';
        if (msg) msg.textContent = '';
        try {
            const sents  = allSentences(curLesson);
            const system = '\u4F60\u662F\u82F1\u8BED\u6559\u6750\u7FFB\u8BD1\u52A9\u624B\u3002\u53EA\u8F93\u51FA JSON\uFF0C\u4E0D\u8981\u4EFB\u4F55\u89E3\u91CA\u3002';
            const user   = zhFixPrompt(curLesson);
            const out    = await window.AIEngine.callClaudeJSON(system, user,
                               { maxTokens: Math.min(200 + sents.length * 120, 8000) });
            const res    = applySentenceZh(curLesson, out && out.zh);
            if (!res.ok) throw new Error(res.err);
            toast('\u2713 \u53E5\u8BD1\u5DF2\u8865\u5168\u5E76\u4FDD\u5B58');
            closeWordSheet();
            switchTab(curTab);                 // 重渲染: 课文页出「译文」按钮
        } catch (e) {
            btn.disabled    = false;
            btn.textContent = '\u{1F916} \u7528 AI \u81EA\u52A8\u7FFB\u8BD1\uFF08\u8054\u7F51\uFF09';
            if (msg) msg.textContent = '\u7FFB\u8BD1\u5931\u8D25: '
                + (window.AIEngine?.friendlyError?.(e) || e.message || e);
        }
    }

    function applyZhFixPaste() {
        const ta  = root.querySelector('#ls-zhfix-ta');
        const msg = root.querySelector('#ls-zhfix-msg');
        if (!ta || !curLesson) return;
        if (!ta.value.trim()) { if (msg) msg.textContent = '\u5148\u7C98\u8D34 JSON'; return; }
        try {
            const out = JSON.parse(stripFences(ta.value));
            const res = applySentenceZh(curLesson, out && out.zh);
            if (!res.ok) throw new Error(res.err);
            toast('\u2713 \u53E5\u8BD1\u5DF2\u8865\u5168\u5E76\u4FDD\u5B58');
            closeWordSheet();
            switchTab(curTab);
        } catch (e) {
            if (msg) msg.textContent = '\u5BFC\u5165\u5931\u8D25: ' + (e.message || e);
        }
    }

    function copyZhFixPrompt() {
        const text = zhFixPrompt(curLesson);
        let ok = false;
        try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity  = '0';
            document.body.appendChild(ta);
            ta.select();
            ok = document.execCommand('copy');
            ta.remove();
        } catch (e) {}
        if (ok) { toast('\u{1F4CB} \u63D0\u793A\u8BCD\u5DF2\u590D\u5236\uFF0C\u53BB\u7C98\u7ED9 AI \u5427'); return; }
        if (navigator.clipboard?.writeText) {
            navigator.clipboard.writeText(text)
                .then(() => toast('\u{1F4CB} \u63D0\u793A\u8BCD\u5DF2\u590D\u5236\uFF0C\u53BB\u7C98\u7ED9 AI \u5427'))
                .catch(() => { const ta = root.querySelector('#ls-zhfix-ta'); if (ta) { ta.value = text; ta.select(); toast('\u81EA\u52A8\u590D\u5236\u4E0D\u53EF\u7528\uFF0C\u5DF2\u586B\u5165\u4E0B\u65B9\u6587\u672C\u6846\uFF0C\u8BF7 Ctrl+C'); } });
        } else {
            const ta = root.querySelector('#ls-zhfix-ta');
            if (ta) { ta.value = text; ta.select(); toast('\u81EA\u52A8\u590D\u5236\u4E0D\u53EF\u7528\uFF0C\u5DF2\u586B\u5165\u4E0B\u65B9\u6587\u672C\u6846\uFF0C\u8BF7 Ctrl+C'); }
        }
    }

    const MATCH_ROUND_SIZE = 5;

    function initMatchState(kind, groups) {
        matchState = {
            kind    : kind,
            groups  : groups,
            gi      : 0,
            total   : groups.reduce((n, g) => n + g.length, 0),
            matched : 0,          // = doneSet.size, 冗余存一份省得反复取
            doneSet : new Set(),  // 已配平短语 key (跨组, 会话持久化的主体)
            misses  : {},         // key -> 错配次数 (跨组累计)
            missLog : {}          // key -> pair (错过的短语, 结果页列出)
        };
    }

    function startMatch(useAll) {
        const pairs = shuffle(useAll ? lessonPhrasesAll(curLesson) : lessonPhrasesCore(curLesson));
        if (pairs.length < 2) { toast('\u77ED\u8BED\u592A\u5C11\uFF0C\u65E0\u6CD5\u5339\u914D'); return; }
        initMatchState('lesson', chunkGroups(pairs, getLessonGroupSize()));
        persistMatchSess();
        startMatchGroup();
    }

    // 综合短语匹配: 从全部课程的短语里智能抽一组。
    function startMixedMatch() {
        const pool = mixedPhrasePool();
        if (pool.length < 2) { toast('\u8FD8\u6CA1\u6709\u53EF\u7EC3\u7684\u77ED\u8BED'); return; }
        const size  = getLessonGroupSize() || 30;
        const pairs = pickSmartGroup(pool, loadPracRec().p, size, it => it.key);
        initMatchState('mixed', [pairs]);
        persistMatchSess();
        startMatchGroup();
    }

    function startMatchGroup() {
        const st = matchState;
        if (!st) return;
        // 已配平的不再出现 —— 恢复会话/跳组时直接从断点续
        st.remaining = st.groups[st.gi].filter(p => !st.doneSet.has(p.key));
        st.round     = [];
        st.selEn     = null;
        st.selZh     = null;
        nextMatchRound();
    }

    // 跳到第 gi 组 (进度保留, 已配平的对不重做)
    function jumpToMatchGroup(gi) {
        const st = matchState;
        if (!st || gi < 0 || gi >= st.groups.length) return;
        st.gi = gi;
        persistMatchSess();
        startMatchGroup();
    }

    function nextMatchRound() {
        const st = matchState;
        if (!st) return;
        if (!st.remaining.length) { renderMatchGroupDone(); return; }
        // 收尾轮若只剩 1 对, 必然左右对齐无练习价值 —— 并入本轮。
        let take = MATCH_ROUND_SIZE;
        if (st.remaining.length - take === 1) take += 1;
        st.round = st.remaining.splice(0, take);
        st.selEn = null;
        st.selZh = null;
        renderMatchRound();
    }

    function renderMatchRound() {
        const st    = matchState;
        const panel = root.querySelector('#ls-panel');
        if (!st || !panel) return;
        const grouped = st.groups.length > 1;
        const prog    = grouped
            ? `\u7B2C ${st.gi + 1}/${st.groups.length} \u7EC4 \u00b7 \u5DF2\u5339\u914D ${st.matched} / ${st.total}`
            : `\u5DF2\u5339\u914D ${st.matched} / ${st.total}`;
        const ens = st.round.map((p, i) =>
            `<button class="ls-match-item" data-men="${i}">${esc(p.en)}</button>`).join('');
        // 错位排列 (sattolo): 保证任何一行中文都不与左列英文对齐。
        const zhs = sattolo(st.round.map((p, i) => ({ i: i, zh: p.zh }))).map(o =>
            `<button class="ls-match-item" data-mzh="${o.i}">${esc(o.zh)}</button>`).join('');
        // 组芯片: 各组进度一目了然, 点击直跳 (已配平的对不重做)
        const grpRow = grouped
            ? `<div class="ls-grp-row">\u7EC4:${st.groups.map((g, i) => {
                    const gd  = g.filter(x => st.doneSet.has(x.key)).length;
                    const cls = 'ls-grp-chip' + (i === st.gi ? ' cur' : '') + (gd === g.length ? ' full' : '');
                    return `<button class="${cls}" data-jumpmgrp="${i}">${i + 1}<span class="ls-grp-n">${gd}/${g.length}</span></button>`;
                }).join('')}</div>`
            : '';
        panel.innerHTML = `
            <div class="ls-match">
                <div class="ls-cloze-top">
                    <span class="ls-cloze-prog">${prog}</span>
                    <button class="ls-cloze-quit" id="ls-match-quit">\u9000\u51FA</button>
                </div>
                ${grpRow}
                <div class="ls-match-cols">
                    <div class="ls-match-col">${ens}</div>
                    <div class="ls-match-col">${zhs}</div>
                </div>
            </div>`;
    }

    function pickMatch(kind, idx, btn) {
        const st = matchState;
        if (!st || btn.classList.contains('done')) return;
        const col = kind === 'en' ? 'selEn' : 'selZh';
        // 再点同一个 = 取消选择
        if (st[col] === idx) {
            st[col] = null;
            btn.classList.remove('sel');
            return;
        }
        st[col] = idx;
        root.querySelectorAll(`.ls-match-item[data-m${kind}]`)
            .forEach(b => b.classList.remove('sel'));
        btn.classList.add('sel');
        if (st.selEn == null || st.selZh == null) return;

        const enBtn = root.querySelector(`.ls-match-item[data-men="${st.selEn}"]`);
        const zhBtn = root.querySelector(`.ls-match-item[data-mzh="${st.selZh}"]`);
        if (st.selEn === st.selZh) {
            const pair = st.round[st.selEn];
            st.doneSet.add(pair.key);
            st.matched = st.doneSet.size;
            // 本对配平即记档案: 没错配过才算「对」。
            bumpPracRec('p', pair.key, !st.misses[pair.key]);
            persistMatchSess();               // 每配平一对就落盘
            [enBtn, zhBtn].forEach(b => { b.classList.remove('sel'); b.classList.add('done'); b.disabled = true; });
            speak(pair.en);
            st.selEn = null;
            st.selZh = null;
            const prog = root.querySelector('.ls-cloze-prog');
            if (prog) {
                const grouped = st.groups.length > 1;
                prog.textContent = grouped
                    ? `\u7B2C ${st.gi + 1}/${st.groups.length} \u7EC4 \u00b7 \u5DF2\u5339\u914D ${st.matched} / ${st.total}`
                    : `\u5DF2\u5339\u914D ${st.matched} / ${st.total}`;
            }
            const left = root.querySelectorAll('.ls-match-item[data-men]:not(.done)').length;
            if (!left) setTimeout(nextMatchRound, 500);
        } else {
            // 错配: 两个被点的短语都计一次错 —— 无法判断记错的是哪一
            // 侧, 双计让两条都在综合练习里优先重现, 宁多勿漏。
            [st.round[st.selEn], st.round[st.selZh]].forEach(p => {
                st.misses[p.key]  = (st.misses[p.key] || 0) + 1;
                st.missLog[p.key] = p;
            });
            persistMatchSess();               // 错配记录也落盘, 恢复后小结不失真
            [enBtn, zhBtn].forEach(b => b.classList.add('miss'));
            setTimeout(() => {
                [enBtn, zhBtn].forEach(b => b && b.classList.remove('miss', 'sel'));
            }, 450);
            st.selEn = null;
            st.selZh = null;
        }
    }

    // 一组配完: 还有下一组给小结, 最后一组给总结果。
    function renderMatchGroupDone() {
        const st = matchState;
        if (!st) return;
        // 全部组都配平才进总结果 (跳组做完最后一组时, 前面可能还有欠账)
        const allDone = st.groups.every(g => g.every(p => st.doneSet.has(p.key)));
        if (allDone) { renderMatchDone(); return; }
        if (st.gi >= st.groups.length - 1) {
            // 最后一组配平但前面有未完成组 → 引导回去补
            const backGi = st.groups.findIndex(g => g.some(p => !st.doneSet.has(p.key)));
            jumpToMatchGroup(backGi >= 0 ? backGi : 0);
            toast('\u8FD8\u6709\u672A\u5B8C\u6210\u7684\u7EC4\uFF0C\u5DF2\u5E26\u4F60\u56DE\u53BB');
            return;
        }
        const panel = root.querySelector('#ls-panel');
        if (!panel) return;
        const gkeys = new Set(st.groups[st.gi].map(p => p.key));
        const missN = Object.keys(st.misses).filter(k => gkeys.has(k)).length;
        const nextN = st.groups[st.gi + 1].filter(p => !st.doneSet.has(p.key)).length;
        panel.innerHTML = `
            <div class="ls-result">
                <div class="ls-result-score">\u7B2C ${st.gi + 1} \u7EC4 \u2713</div>
                <div class="ls-result-sub">${st.groups[st.gi].length} \u5BF9\u5B8C\u6210${
                    missN ? ` \u00b7 \u9519\u8FC7 ${missN} \u5BF9` : ' \u00b7 \u96F6\u5931\u8BEF'} \u00b7 \u603B\u8FDB\u5EA6 ${st.matched} / ${st.total}</div>
                <div class="ls-result-btns">
                    <button class="wl-btn-primary" id="ls-match-nextgroup">\u2192 \u7EE7\u7EED\u7B2C ${st.gi + 2} \u7EC4\uFF08${nextN} \u5BF9\uFF09</button>
                    <button class="wl-btn-secondary" id="ls-match-quit">\u4F11\u606F\u4E00\u4E0B</button>
                </div>
            </div>`;
    }

    function nextMatchGroup() {
        const st = matchState;
        if (!st || st.gi >= st.groups.length - 1) return;
        st.gi++;
        persistMatchSess();
        startMatchGroup();
    }

    function renderMatchDone() {
        const panel = root.querySelector('#ls-panel');
        if (!panel || !matchState) return;
        const st     = matchState;
        const missed = Object.keys(st.missLog).map(k => st.missLog[k]);
        clearSess('m');                       // 全部配平, 进度存档使命完成
        if (st.kind === 'lesson' && curLesson) {
            bumpProgress(curLesson.id, { matchDone: true });
            renderHeaderProgress();
        }
        try { window.DB?.markActiveDay?.(); } catch (e) {}
        const missRows = missed.map(p => `
            <div class="ls-wrong-row">
                <button class="ls-mini-speak" data-say="${esc(p.en)}">\u{1F50A}</button>
                <span class="ls-wrong-en">${esc(p.en)}</span>
                <span class="ls-wrong-zh">${esc(p.zh)}</span>
            </div>`).join('');
        panel.innerHTML = `
            <div class="ls-result">
                <div class="ls-result-score">\u{1F389}</div>
                <div class="ls-result-sub">${st.total} \u5BF9\u77ED\u8BED\u5168\u90E8\u5339\u914D\u5B8C\u6210\uFF01</div>
                ${missed.length ? `
                    <div class="ls-result-wrong-title">\u9519\u8FC7\u7684\u77ED\u8BED ${missed.length} \u5BF9</div>
                    <div class="ls-wrong-list">${missRows}</div>
                    <div class="ls-result-note">\u5DF2\u8BB0\u5165\u7EC3\u4E60\u6863\u6848\uFF0C\u7EFC\u5408\u7EC3\u4E60\u4F1A\u4F18\u5148\u91CD\u73B0\u8FD9\u4E9B\u77ED\u8BED\u3002</div>`
                  : '<div class="ls-result-perfect">\u96F6\u5931\u8BEF\uFF0C\u6F02\u4EAE\uFF01</div>'}
                <div class="ls-result-btns">
                    <button class="wl-btn-secondary" id="ls-match-again">\u{1F504} \u518D\u6765\u4E00\u8F6E</button>
                    <button class="wl-btn-secondary" id="ls-match-back">\u8FD4\u56DE</button>
                </div>
            </div>`;
        matchState = null;
    }


    // ════════════════════════════════════════════════════════
    // 导入课文 (Windows 端粘贴 AI 识别的 JSON)
    // 设计原则: AI 只产出内容, 不产出任何 ID 和交叉引用 ——
    // 词-句关联由这里按「surface 首次精确出现的句子」自动建立,
    // 消灭视觉识别最易出错的编号/引用错误类。
    // ════════════════════════════════════════════════════════

    let importText = '';   // 校验失败返回修改时保留粘贴内容

    // 识别提示词全文内嵌 —— 复制按钮的关键路径不依赖网络/缓存文件。
    // 与 docs/lesson-import-prompt.md 保持同步; 改动提示词时两处同改。
    const IMPORT_PROMPT = `你是英语教材语料录入助手。我会上传若干张教材课文照片（可能分段拍摄，段落有 Para. N 标号）。
请识别并只输出一个 JSON 对象——不要任何解释文字，不要 Markdown 代码块标记。

转写规则:

1. 逐字转写英文原文，忠实于照片，保持原有段落划分。每段拆分为句子数组，一句一条;
   并为每一句写一句通顺、贴合教材语体的中文翻译，放在该句对象的 "zh" 字段
   （逐句翻译即可，整段译文由应用自动拼接，不需要另写段落 zh）。
2. 标点规范化: 英文文本中的全角标点（，。；：？！""''）一律转为对应的半角英文标点;
   撇号和引号统一用直引号 ' 和 "。数字、缩写（如 Dr. / Mass.）保持原样。
3. 教材中蓝色（或高亮）标注的词汇逐个列出，按课文出现顺序排列:
   - surface: 课文中的原样形式，大小写和屈折形式与正文完全一致（如 injuries、published、Race）
   - lemma: 词典原型（injuries → injury, published → publish, lengthening → lengthen）;
     短语动词和固定短语整体作为一个词条（contributing to 的 lemma 为 contribute to,
     at all times 原样即 lemma）
4. 正文中带波浪下划线或标有「难句」记号的句子，hard 设为 true; 其余为 false。
5. pos 词性缩写: n. / v. / adj. / adv. / prep. / conj. / pron. / phr. / phr. v.，
   多词性用 " / " 连接（如 "n. / v."）。
6. zh 为符合中国高中教材口径的中文释义，多义项用 "; " 分隔;
   多词性时按词性分组（如 "n. 益处; 好处  v. 使受益"）。
7. phrases 为该词的高考高频搭配，宁缺毋滥: 默认每词 1 条，特别重要的词
   最多 2 条，优先收录课文原文中实际出现的搭配; 常见简单词直接用空数组 []。
   全课短语总数控制在 40 条以内。每条含 en 和 zh。
8. 照片中未拍到或无法辨认的内容不要臆造; 无法确认的词条省略并在
   JSON 的 "notes" 字段中用中文说明。

输出格式（严格遵守，只输出这个 JSON）:

{
  "title": "课文英文标题（照片中没有标题时根据内容拟一个简短的）",
  "titleZh": "中文标题",
  "paras": [
    { "sentences": [
        { "text": "First sentence of the paragraph.", "hard": false, "zh": "本句的中文翻译。" },
        { "text": "A sentence marked as difficult.",  "hard": true,  "zh": "本句的中文翻译。" }
    ] }
  ],
  "words": [
    { "surface": "injuries", "lemma": "injury", "pos": "n.",
      "zh": "受伤; 伤害",
      "phrases": [ { "en": "suffer an injury", "zh": "受伤" } ] }
  ],
  "notes": ""
}

输出前自检:
- 每个 surface 必须能在某个句子的 text 中原样找到（区分大小写、含空格的短语完整匹配）
- 每一句都有非空的 zh 句译
- 全课短语总数不超过 40 条
- 英文句子中不残留任何全角标点或弯引号
- 词条无重复，短语的 en 和 zh 成对出现`;

    // 英文文本规范化: 拍照识别的三类脏数据 —— 全角标点、弯引号、
    // 空白。中文字段 (zh/titleZh) 不经过此函数。
    function normEn(s) {
        let t = String(s == null ? '' : s);
        const map = {
            '\uFF0C': ',', '\u3002': '.', '\uFF1B': ';', '\uFF1A': ':',
            '\uFF1F': '?', '\uFF01': '!', '\u3001': ',',
            '\u2018': "'", '\u2019': "'", '\u201C': '"', '\u201D': '"',
            '\uFF08': '(', '\uFF09': ')'
        };
        t = t.replace(/[\uFF0C\u3002\uFF1B\uFF1A\uFF1F\uFF01\u3001\u2018\u2019\u201C\u201D\uFF08\uFF09]/g, ch => map[ch]);
        // 标点后紧跟字母时补空格 (数字如 1,000 不受影响)
        t = t.replace(/([,;:?!])(?=[A-Za-z])/g, '$1 ');
        t = t.replace(/\s+/g, ' ').trim();
        return t;
    }

    // 剥离 AI 常见的输出包装: ```json 围栏、JSON 前后的说明文字。
    function stripFences(s) {
        let t = String(s || '').trim();
        t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
        const a = t.indexOf('{');
        const b = t.lastIndexOf('}');
        if (a >= 0 && b > a && (a > 0 || b < t.length - 1)) t = t.slice(a, b + 1);
        return t;
    }

    function nextUserLessonId() {
        let max = 0;
        userLessons().forEach(l => {
            const m = /^U(\d+)$/.exec(l.id || '');
            if (m) max = Math.max(max, parseInt(m[1], 10));
        });
        return 'U' + String(max + 1).padStart(2, '0');
    }

    // 解析 + 规范化 + 校验 + 自动关联。纯函数 (不落盘), 供预览和测试。
    // 返回 { ok, lesson, errors, warnings, stats }。
    function parseImport(jsonText) {
        const errors   = [];
        const warnings = [];
        let raw;
        try { raw = JSON.parse(stripFences(jsonText)); }
        catch (e) {
            return { ok: false, lesson: null, warnings: [], stats: null,
                     errors: ['JSON \u89E3\u6790\u5931\u8D25: ' + e.message] };
        }
        if (!raw || typeof raw !== 'object') {
            return { ok: false, lesson: null, warnings: [], stats: null,
                     errors: ['\u9876\u5C42\u4E0D\u662F JSON \u5BF9\u8C61'] };
        }

        const id      = nextUserLessonId();
        const title   = normEn(raw.title);
        const titleZh = String(raw.titleZh || '').trim();
        if (!title) errors.push('\u7F3A\u5C11 title (\u82F1\u6587\u6807\u9898)');
        if (lessons().some(l => (l.title || '').toLowerCase() === title.toLowerCase())) {
            warnings.push('\u5DF2\u5B58\u5728\u540C\u540D\u8BFE\u6587\u300C' + title + '\u300D\uFF0C\u786E\u8BA4\u4E0D\u662F\u91CD\u590D\u5BFC\u5165');
        }

        // 段落与句子
        const paras = [];
        const rawParas = Array.isArray(raw.paras) ? raw.paras : [];
        if (!rawParas.length) errors.push('paras \u4E3A\u7A7A: \u6CA1\u6709\u8BC6\u522B\u5230\u6BB5\u843D');
        rawParas.forEach((p, pi) => {
            const pid  = `${id}-P${pi + 1}`;
            const sens = [];
            (Array.isArray(p && p.sentences) ? p.sentences : []).forEach((s, si) => {
                const text = normEn(s && s.text);
                if (!text) { errors.push(`\u7B2C ${pi + 1} \u6BB5\u7B2C ${si + 1} \u53E5\u4E3A\u7A7A`); return; }
                const sen = { id: `${pid}-S${si + 1}`, hard: !!(s && s.hard), text: text };
                // 可选句译: 填空页「中文」开关显示整句译文。中文字段
                // 不经过英文规范化, 只做去空白折叠。
                const szh = String(s && s.zh || '').trim().replace(/\s+/g, ' ');
                if (szh) sen.zh = szh;
                sens.push(sen);
            });
            if (!sens.length) errors.push(`\u7B2C ${pi + 1} \u6BB5\u6CA1\u6709\u53E5\u5B50`);
            const para = { id: pid, sentences: sens };
            // 段译 (schema v1 兼容扩展): AI 没给整段译文时由句译拼接,
            // 课文页的「译」按钮因此对只产出句译的导入课也可用。
            const pzh = String(p && p.zh || '').trim().replace(/\s+/g, ' ');
            if (pzh) para.zh = pzh;
            else {
                const joined = sens.map(s => s.zh || '').filter(Boolean).join('');
                if (joined && sens.every(s => s.zh)) para.zh = joined;
            }
            paras.push(para);
        });
        const flatSents = paras.reduce((a, p) => a.concat(p.sentences), []);

        // 词条: 规范化 + 查重 + 自动关联句子
        const words    = [];
        const seenSurf = new Set();
        const rawWords = Array.isArray(raw.words) ? raw.words : [];
        if (!rawWords.length) errors.push('words \u4E3A\u7A7A: \u6CA1\u6709\u8BC6\u522B\u5230\u8BCD\u6C47');
        rawWords.forEach((w, wi) => {
            const label   = `\u8BCD ${wi + 1}`;
            const surface = normEn(w && w.surface);
            const lemma   = normEn(w && w.lemma) || surface;
            const pos     = String(w && w.pos || '').trim();
            const zh      = String(w && w.zh || '').trim().replace(/\s+/g, ' ');
            if (!surface) { errors.push(`${label}: \u7F3A surface`); return; }
            // 只拦结构性字符 & < > " —— 撇号 ' 是合法英文
            // (teenagers' / runner's / don't), 全链路 esc() 转义后
            // 进入页面, 无注入风险, 不得误杀。
            if (/[&<>"]/.test(surface) || /[&<>"]/.test(lemma)) {
                errors.push(`${label} (${surface}): surface/lemma \u542B\u7279\u6B8A\u5B57\u7B26 (& < > \")`); return;
            }
            if (!zh) errors.push(`${label} (${surface}): \u7F3A\u4E2D\u6587\u91CA\u4E49 zh`);
            if (!pos) warnings.push(`${label} (${surface}): \u7F3A\u8BCD\u6027 pos`);
            const dupKey = surface.toLowerCase() + '|' + lemma.toLowerCase();
            if (seenSurf.has(dupKey)) {
                errors.push(`${label} (${surface}): \u8BCD\u6761\u91CD\u590D`); return;
            }
            seenSurf.add(dupKey);

            // 自动关联: surface 作为完整词首次出现的句子。用词边界
            // 匹配 —— 裸 indexOf 会把 "run" 关到含 "runners" 的句子上,
            // 挖空位置随之错位。
            const hit = flatSents.find(s => findWordStart(s.text, surface) >= 0);
            if (!hit) {
                const ci = flatSents.find(s => s.text.toLowerCase().indexOf(surface.toLowerCase()) >= 0);
                errors.push(ci
                    ? `${label} (${surface}): \u6B63\u6587\u4E2D\u4EC5\u6709\u5927\u5C0F\u5199\u4E0D\u4E00\u81F4\u7684\u5F62\u5F0F\uFF0C\u8BF7\u6838\u5BF9 surface`
                    : `${label} (${surface}): \u5728\u6B63\u6587\u4EFB\u4F55\u53E5\u5B50\u4E2D\u627E\u4E0D\u5230\uFF0C\u8BF7\u6838\u5BF9\u62FC\u5199/\u6807\u70B9`);
            }

            const phrases = [];
            (Array.isArray(w && w.phrases) ? w.phrases : []).forEach((ph, pj) => {
                const en = normEn(ph && ph.en);
                const cn = String(ph && ph.zh || '').trim();
                if (!en && !cn) return;                       // 整条为空直接丢弃
                if (!en || !cn) { errors.push(`${label} (${surface}): \u7B2C ${pj + 1} \u4E2A\u77ED\u8BED\u4E2D\u82F1\u4E0D\u6210\u5BF9`); return; }
                phrases.push({ en: en, zh: cn });
            });

            words.push({
                id      : `${id}-W${String(wi + 1).padStart(2, '0')}`,
                lemma   : lemma,
                surface : surface,
                pos     : pos,
                zh      : zh,
                sent    : hit ? hit.id : '',
                phrases : phrases
            });
        });

        if (jsonText.length > 300000) errors.push('\u5185\u5BB9\u8FC7\u5927 (>300KB)\uFF0C\u8BF7\u6309\u8BFE\u62C6\u5206\u5BFC\u5165');
        if (words.length > 200)       warnings.push('\u8BCD\u6761\u8D85\u8FC7 200 \u4E2A\uFF0C\u786E\u8BA4\u662F\u5426\u4E00\u8BFE\u7684\u91CF');

        // 句译覆盖检查: 缺句译不阻断导入 (兼容旧格式), 但必须说出来 ——
        // 否则填空页「中文」会静默回退成词义, 使用者以为功能没生效。
        // 典型成因是识别时用了更新前存下来的旧提示词。
        const zhMissing = flatSents.filter(s => !s.zh).length;
        if (zhMissing > 0 && flatSents.length > 0) {
            warnings.push(`${zhMissing}/${flatSents.length} \u53E5\u7F3A\u5C11\u4E2D\u6587\u53E5\u8BD1 \u2014 \u586B\u7A7A\u9875\u300C\u4E2D\u6587\u300D\u5C06\u56DE\u9000\u663E\u793A\u8BCD\u4E49\u3002`
                + `\u82E5\u7528\u7684\u662F\u65E7\u63D0\u793A\u8BCD\uFF0C\u8BF7\u91CD\u65B0\u70B9\u300C\u590D\u5236\u8BC6\u522B\u63D0\u793A\u8BCD\u300D\u8BA9 AI \u91CD\u51FA\uFF1B`
                + `\u4E5F\u53EF\u5BFC\u5165\u540E\u5728\u8BFE\u6587\u9875\u7528\u300C\u{1F310} \u8865\u53E5\u8BD1\u300D\u4E00\u952E\u8865\u5168\u3002`);
        }

        const stats = {
            paraN   : paras.length,
            sentN   : flatSents.length,
            hardN   : flatSents.filter(s => s.hard).length,
            wordN   : words.length,
            phraseN : words.reduce((n, w) => n + w.phrases.length, 0)
        };
        const lesson = {
            id: id, title: title || '\u672A\u547D\u540D\u8BFE\u6587', titleZh: titleZh,
            paras: paras, words: words
        };
        return { ok: errors.length === 0, lesson: lesson, errors: errors, warnings: warnings, stats: stats };
    }

    // ─── 导入 UI ────────────────────────────────────────────
    function openImport() {
        importText = '';
        renderImportPaste();
        root.querySelector('#ls-import-overlay')?.classList.add('open');
    }
    function closeImport() {
        root.querySelector('#ls-import-overlay')?.classList.remove('open');
    }

    function renderImportPaste() {
        const sheet = root.querySelector('#ls-import-sheet');
        if (!sheet) return;
        sheet.innerHTML = `
            <div class="ls-sheet-head">
                <div class="ls-sheet-word">\u5BFC\u5165\u8BFE\u6587</div>
                <button class="ls-sheet-close" id="ls-import-close">\u00d7</button>
            </div>
            <div class="ls-import-steps">\u2460 \u62CD\u8BFE\u6587\u7167\u7247 \u2192 \u2461 \u628A\u63D0\u793A\u8BCD\u548C\u7167\u7247\u53D1\u7ED9 AI \u2192 \u2462 \u628A AI \u8F93\u51FA\u7684 JSON \u7C98\u5230\u4E0B\u9762</div>
            <button class="wl-btn-secondary" id="ls-import-copy-prompt">\u{1F4CB} \u590D\u5236\u8BC6\u522B\u63D0\u793A\u8BCD</button>
            <textarea class="ls-import-textarea" id="ls-import-json"
                placeholder='\u7C98\u8D34 AI \u8F93\u51FA\u7684 JSON\uFF08\u5E26 \u0060\u0060\u0060 \u56F4\u680F\u6216\u5939\u6742\u8BF4\u660E\u6587\u5B57\u4E5F\u80FD\u81EA\u52A8\u5904\u7406\uFF09'>${esc(importText)}</textarea>
            <div class="ls-import-btn-row">
                <button class="wl-btn-primary" id="ls-import-validate">\u6821\u9A8C\u5E76\u9884\u89C8</button>
            </div>`;
    }

    function renderImportPreview(res) {
        const sheet = root.querySelector('#ls-import-sheet');
        if (!sheet) return;
        const st   = res.stats;
        const errs = res.errors.map(e => `<div class="ls-issue ls-issue-err">\u2717 ${esc(e)}</div>`).join('');
        const wrns = res.warnings.map(w => `<div class="ls-issue ls-issue-warn">\u26A0 ${esc(w)}</div>`).join('');
        sheet.innerHTML = `
            <div class="ls-sheet-head">
                <div class="ls-sheet-word">\u5BFC\u5165\u9884\u89C8</div>
                <button class="ls-sheet-close" id="ls-import-close">\u00d7</button>
            </div>
            <div class="ls-import-preview-title">${esc(res.lesson?.title || '')}
                <span class="ls-import-preview-zh">${esc(res.lesson?.titleZh || '')}</span>
                <span class="ls-import-preview-id">${esc(res.lesson?.id || '')}</span>
            </div>
            ${st ? `<div class="ls-import-stats">${st.paraN} \u6BB5 \u00b7 ${st.sentN} \u53E5\uFF08\u96BE\u53E5 ${st.hardN}\uFF09\u00b7 ${st.wordN} \u8BCD \u00b7 ${st.phraseN} \u77ED\u8BED</div>` : ''}
            ${errs}${wrns}
            ${res.ok ? '<div class="ls-issue ls-issue-ok">\u2713 \u6821\u9A8C\u901A\u8FC7\u3002\u5BFC\u5165\u540E\u8BB0\u5F97: \u8BBE\u7F6E \u2192 \u5BFC\u51FA\u8BCD\u8868 \u2192 \u66F4\u65B0\u97F3\u9891\u5305\uFF0C\u65B0\u8BFE\u53E5\u5B50\u624D\u80FD\u79BB\u7EBF\u6717\u8BFB\u3002</div>' : ''}
            <div class="ls-import-btn-row">
                <button class="wl-btn-secondary" id="ls-import-back">\u2190 \u8FD4\u56DE\u4FEE\u6539</button>
                <button class="wl-btn-primary" id="ls-import-confirm"${res.ok ? '' : ' disabled'}>\u2714 \u786E\u8BA4\u5BFC\u5165</button>
            </div>`;
        sheet._pendingLesson = res.ok ? res.lesson : null;
    }

    function validateImport() {
        const ta = root.querySelector('#ls-import-json');
        importText = ta ? ta.value : '';
        if (!importText.trim()) { toast('\u5148\u7C98\u8D34 JSON'); return; }
        renderImportPreview(parseImport(importText));
    }

    function confirmImport() {
        const sheet  = root.querySelector('#ls-import-sheet');
        const lesson = sheet && sheet._pendingLesson;
        if (!lesson || !window.DB?.saveUserLessons) return;
        const arr = userLessons();
        arr.push(lesson);
        window.DB.saveUserLessons(arr);
        closeImport();
        renderHome();
        toast('\u2713 \u5DF2\u5BFC\u5165\u300C' + lesson.title + '\u300D');
    }

    function copyImportPrompt() {
        // 同步 execCommand 优先: 在用户手势内执行, 兼容性最好;
        // 失败再试异步 clipboard API; 双路都不行则展示手动复制视图。
        let ok = false;
        try {
            const ta = document.createElement('textarea');
            ta.value = IMPORT_PROMPT;
            ta.style.position = 'fixed';
            ta.style.opacity  = '0';
            document.body.appendChild(ta);
            ta.select();
            ok = document.execCommand('copy');
            ta.remove();
        } catch (e) {}
        if (ok) { toast('\u{1F4CB} \u63D0\u793A\u8BCD\u5DF2\u590D\u5236\uFF0C\u53BB\u7C98\u7ED9 AI \u5427'); return; }
        if (navigator.clipboard?.writeText) {
            navigator.clipboard.writeText(IMPORT_PROMPT)
                .then(() => toast('\u{1F4CB} \u63D0\u793A\u8BCD\u5DF2\u590D\u5236\uFF0C\u53BB\u7C98\u7ED9 AI \u5427'))
                .catch(() => renderImportPromptView());
        } else {
            renderImportPromptView();
        }
    }

    // 兜底: 弹层内直接显示提示词全文并自动全选, 手动 Ctrl+C。
    function renderImportPromptView() {
        const sheet = root.querySelector('#ls-import-sheet');
        if (!sheet) return;
        sheet.innerHTML = `
            <div class="ls-sheet-head">
                <div class="ls-sheet-word">\u8BC6\u522B\u63D0\u793A\u8BCD</div>
                <button class="ls-sheet-close" id="ls-import-close">\u00d7</button>
            </div>
            <div class="ls-import-steps">\u81EA\u52A8\u590D\u5236\u4E0D\u53EF\u7528\uFF0C\u5DF2\u5168\u9009\u4E0B\u6587 \u2014\u2014 \u6309 Ctrl+C \u590D\u5236\u540E\u53D1\u7ED9 AI\u3002</div>
            <textarea class="ls-import-textarea ls-prompt-view" id="ls-prompt-text" readonly></textarea>
            <div class="ls-import-btn-row">
                <button class="wl-btn-secondary" id="ls-import-back">\u2190 \u8FD4\u56DE</button>
            </div>`;
        const ta = sheet.querySelector('#ls-prompt-text');
        if (ta) { ta.value = IMPORT_PROMPT; ta.focus(); ta.select(); }
    }

    function deleteUserLesson(id) {
        const l = lessonById(id);
        if (!l || !isUserLesson(id)) return;
        if (!confirm('\u5220\u9664\u8BFE\u6587\u300C' + l.title + '\u300D\uFF1F\u5B66\u4E60\u8FDB\u5EA6\u8BB0\u5F55\u4E00\u5E76\u6E05\u9664\u3002')) return;
        window.DB?.saveUserLessons?.(userLessons().filter(x => x.id !== id));
        const p = loadProgress();
        if (p[id]) { delete p[id]; saveProgress(p); }
        // 练习档案里该课的键 (词条 ID / 短语 key 都以「课ID-」开头) 一并清除,
        // 否则删课后综合练习的「已练/待强化」统计会一直挂着幽灵条目。
        try {
            const rec  = loadPracRec();
            const pfx  = id + '-';
            let   hit  = false;
            ['w', 'p'].forEach(k => Object.keys(rec[k]).forEach(key => {
                if (key.indexOf(pfx) === 0) { delete rec[k][key]; hit = true; }
            }));
            if (hit) savePracRec(rec);
            setLessonPhraseSel(id, null);          // 精选条目一并清理
        } catch (e) {}
        try {
            if (window.DB?.getPref?.('lesson_last', '') === id) window.DB?.setPref?.('lesson_last', '');
        } catch (e) {}
        renderHome();
        toast('\u5DF2\u5220\u9664\u300C' + l.title + '\u300D');
    }

    // ─── Events (单一委托监听，root 内所有交互都走这里) ─────
    function onClick(e) {
        const t = e.target;

        // 通用: 任何带 data-say 的小喇叭
        const sayBtn = t.closest('[data-say]');
        if (sayBtn) { e.stopPropagation(); speak(sayBtn.dataset.say); return; }

        // 今日特训 (v134): 切到单词页并直接开练 —— 零决策入口
        if (t.closest('#ls-trainer-go')) {
            try { document.querySelector('.nav-tab[data-nav="my-words"]')?.click(); } catch (e2) {}
            try { window.MyWords?.startTrainer?.(); } catch (e2) {}
            return;
        }

        // 课程切换下拉
        if (t.closest('#ls-lesson-switch')) { toggleSwitchMenu(); return; }
        const swItem = t.closest('.ls-switch-item');
        if (swItem) { openLesson(swItem.dataset.switch, curTab); return; }
        // 点菜单外任意处收起 (不 return, 继续处理本次点击)
        if (root.querySelector('#ls-switch-menu.open') && !t.closest('#ls-switch-menu')) {
            toggleSwitchMenu(false);
        }

        // 导入课文 / 删除导入课 (删除按钮在卡片内, 必须先判)
        const delBtn = t.closest('.ls-card-del');
        if (delBtn) { deleteUserLesson(delBtn.dataset.del); return; }
        if (t.closest('#ls-import-open'))         { openImport(); return; }
        if (t.closest('#ls-import-close'))        { closeImport(); return; }
        if (t.closest('#ls-import-copy-prompt'))  { copyImportPrompt(); return; }
        if (t.closest('#ls-import-validate'))     { validateImport(); return; }
        if (t.closest('#ls-import-back'))         { renderImportPaste(); return; }
        if (t.closest('#ls-import-confirm') && !t.closest('#ls-import-confirm').disabled) { confirmImport(); return; }
        const impOverlay = t.closest('#ls-import-overlay');
        if (impOverlay && t === impOverlay) { closeImport(); return; }

        // v148: 来源切换 (教材课文 / AI 短文) 与检查新短文
        const srcBtn = t.closest('.ls-src-btn');
        if (srcBtn) { setSource(srcBtn.dataset.src); renderHome(); return; }
        if (t.closest('#ls-page-x')) { e.preventDefault(); setPageQ(''); return; }
        const goL = t.closest('#ls-prev-lesson, #ls-next-lesson');
        if (goL && goL.dataset.go) { openLesson(goL.dataset.go, 'read'); try { window.scrollTo(0, 0); } catch (e2) {} return; }
        if (t.closest('#ls-list-lesson')) { renderHome(); return; }
        if (t.closest('#ls-page-q')) return;
        if (t.closest('#ls-stories-check')) {
            const b = t.closest('#ls-stories-check');
            b.disabled = true;
            Promise.resolve(window.Stories?.check?.(true)).finally(() => {
                if (!curLesson && curSource === 'ai') renderHome();
            });
            return;
        }

        // 课程列表
        const card = t.closest('.ls-card');
        if (card) { openLesson(card.dataset.lesson); return; }

        // 课内导航
        if (t.closest('#ls-back'))  { renderHome(); return; }
        const tab = t.closest('.ls-tab');
        if (tab) { switchTab(tab.dataset.lstab); return; }

        // 课文: 点词 / 点句 / 播放全文 / 弹层
        const wordEl = t.closest('.ls-word');
        if (wordEl) {
            e.stopPropagation();
            stopPlay();   // 中断整篇播放链，防止与词卡发音重叠
            const w = wordById(curLesson, wordEl.dataset.wid);
            if (w) { speak(w.surface); openWordSheet(w); }
            return;
        }
        if (t.closest('#ls-tapmode')) { setTapMode(tapMode() === 'lookup' ? 'listen' : 'lookup'); return; }
        const tokEl = t.closest('.ls-tok');
        if (tokEl && tokEl.closest('.ls-tap-lookup')) {
            e.stopPropagation();
            stopPlay();
            openLookupSheet(tokEl);
            speak(tokEl.textContent);      // 读文中的词形; 弹层里的喇叭读原型
            return;
        }
        const sentEl = t.closest('.ls-sent');
        if (sentEl) { playSentences([sentEl.dataset.sid]); return; }
        const playAll = t.closest('#ls-play-all');
        if (playAll) {
            if (playAll.dataset.playing) stopPlay();
            else {
                // v145: 播放全文 = 全部段落的全部句子。数据异常时明确
                // 提示而不是静默只读一句 (曾表现为"点了只播一句就停")。
                const all = allSentences(curLesson);
                console.log('[Lessons] 播放全文: ' + (curLesson.paras || []).length +
                            ' 段 / ' + all.length + ' 句');
                if (!all.length) { toast('本课没有可朝读的句子'); return; }
                playSentences(all);           // v145: 传对象, 不依赖 id
            }
            return;
        }
        const expBtn = t.closest('#ls-export-audio');
        if (expBtn) {                                                                                // v155
            stopPlay();
            if (window.AudioExport) window.AudioExport.exportLesson(curLesson, expBtn);
            else toast('导出模块没加载 (audio-export.js): 确认已上传到网站, 再刷新页面');
            return;
        }
        if (t.closest('#ls-print')) { printLesson(curLesson); return; }                              // v155
        if (t.closest('#ls-sheet-close')) { closeWordSheet(); return; }
        if (t.closest('#ls-lookup-add'))  { addLookupToNotebook(); closeWordSheet(); return; }
        const addBtn = t.closest('[data-addword]');
        if (addBtn) {
            const w = wordById(curLesson, addBtn.dataset.addword);
            if (w) addWordToNotebook(w);
            closeWordSheet();
            return;
        }
        const overlay = t.closest('#ls-sheet-overlay');
        if (overlay && t === overlay) { closeWordSheet(); return; }

        // 课文: 整段播放 / 段译显隐
        const paraBtn = t.closest('.ls-para-play');
        if (paraBtn) {
            // v145: 段落 ▶ = 朗读整段。段落 id 缺失或对不上时 (导入课
            // 语料可能没写 id) 退回按 DOM 顺序取第几段, 而不是静默不播。
            let p = paraById(curLesson, paraBtn.dataset.para);
            if (!p) {
                const btns = Array.from(root.querySelectorAll('.ls-para-play'));
                const idx  = btns.indexOf(paraBtn);
                p = (curLesson.paras || [])[idx] || null;
                console.warn('[Lessons] 段落 id 未命中 (' +
                             JSON.stringify(paraBtn.dataset.para) + '), 按顺序回退到第 ' +
                             (idx + 1) + ' 段: ' + (p ? '成功' : '失败'));
            }
            const list = p ? (p.sentences || []) : [];
            console.log('[Lessons] 播放本段: ' + list.length + ' 句');
            if (!list.length) { toast('本段没有可朝读的句子'); return; }
            playSentences(list);              // v145: 传对象, 不依赖 id
            return;
        }
        const trBtn = t.closest('.ls-para-tr');
        if (trBtn) { toggleParaZh(trBtn.dataset.tr); return; }
        if (t.closest('#ls-read-zh-all')) { toggleAllParaZh(); return; }

        // 综合练习入口 (主页卡片)
        if (t.closest('#ls-mixed-cloze')) { openMixed('cloze'); return; }
        if (t.closest('#ls-mixed-match')) { openMixed('match'); return; }

        // 会话恢复与组间跳转
        if (t.closest('#ls-cloze-resume-sess')) { resumeClozeSess(null); return; }
        const rg = t.closest('[data-resumegrp]');
        if (rg) { resumeClozeSess(Number(rg.dataset.resumegrp)); return; }
        const jg = t.closest('[data-jumpgrp]');
        if (jg) { jumpToClozeGroup(Number(jg.dataset.jumpgrp)); return; }
        if (t.closest('#ls-match-resume-sess')) { resumeMatchSess(null); return; }
        const rmg = t.closest('[data-resumemgrp]');
        if (rmg) { resumeMatchSess(Number(rmg.dataset.resumemgrp)); return; }
        const jmg = t.closest('[data-jumpmgrp]');
        if (jmg) { jumpToMatchGroup(Number(jmg.dataset.jumpmgrp)); return; }

        // 补句译 (导入课数据修补)
        if (t.closest('#ls-zh-fix'))       { openZhFixSheet(); return; }
        if (t.closest('#ls-zhfix-ai'))     { runZhFixAI(); return; }
        if (t.closest('#ls-zhfix-copy'))   { copyZhFixPrompt(); return; }
        if (t.closest('#ls-zhfix-apply'))  { applyZhFixPaste(); return; }

        // 填空 —— 单课与综合共用同一套渲染, 按 curLesson 分流启动函数,
        // 退出/返回按 curLesson 决定回单课 tab 还是回综合设置页。
        if (t.closest('#ls-cloze-choice')) { curLesson ? startLessonCloze('choice') : startMixedCloze('choice'); return; }
        if (t.closest('#ls-cloze-spell'))  { curLesson ? startLessonCloze('spell')  : startMixedCloze('spell');  return; }
        if (t.closest('#ls-cloze-quit'))   { curLesson ? switchTab('cloze') : renderMixedSetupPanel(); return; }
        if (t.closest('#ls-cloze-prev'))   { clozeGoPrev(); return; }
        if (t.closest('#ls-cloze-nextq'))  { clozeGoNext(); return; }
        if (t.closest('#ls-zh-toggle'))    { toggleClozeZh(); return; }
        const opt = t.closest('.ls-opt');
        if (opt && !opt.disabled) { submitChoice(opt.dataset.opt); return; }
        if (t.closest('#ls-spell-submit')) { submitSpell(); return; }
        if (t.closest('#ls-cloze-next'))   { clozeGoNext(); return; }
        if (t.closest('#ls-cloze-resume')) { clozeResume(); return; }
        if (t.closest('#ls-cloze-nextgroup')) { nextClozeGroup(); return; }
        if (t.closest('#ls-cloze-again')) {
            if (!clozeState) return;
            const m = clozeState.mode, h = clozeState.hint;
            if (!curLesson)            startMixedCloze(m, h);
            else if (clozeState.smart) startSmartCloze(m, h);
            else                       startCloze(m, h);
            return;
        }
        if (t.closest('#ls-cloze-back'))   { curLesson ? switchTab('cloze') : renderMixedSetupPanel(); return; }

        // 短语精选
        if (t.closest('#ls-phrase-sel-open')) { openPhraseSelSheet(); return; }
        if (t.closest('#ls-psel-smart'))      { runPhraseSelSmart(); return; }
        if (t.closest('#ls-psel-ai'))         { runPhraseSelAI(); return; }
        if (t.closest('#ls-psel-clear'))      { setLessonPhraseSel(curLesson.id, null); closeWordSheet(); toast('\u5DF2\u6062\u590D\u5168\u90E8\u77ED\u8BED'); switchTab('phrases'); return; }
        const star = t.closest('[data-star]');
        if (star) { togglePhraseStar(star.dataset.star); return; }

        // 短语匹配
        if (t.closest('#ls-match-start-all')) { startMatch(true); return; }
        if (t.closest('#ls-match-start'))     { curLesson ? startMatch() : startMixedMatch(); return; }
        if (t.closest('#ls-match-nextgroup')) { nextMatchGroup(); return; }
        if (t.closest('#ls-match-again'))     { curLesson ? startMatch() : startMixedMatch(); return; }
        if (t.closest('#ls-match-quit') || t.closest('#ls-match-back')) {
            curLesson ? switchTab('phrases') : renderMixedSetupPanel();
            return;
        }
        const mEn = t.closest('.ls-match-item[data-men]');
        if (mEn) { pickMatch('en', Number(mEn.dataset.men), mEn); return; }
        const mZh = t.closest('.ls-match-item[data-mzh]');
        if (mZh) { pickMatch('zh', Number(mZh.dataset.mzh), mZh); return; }
    }

    // ─── 键盘快捷键 (桌面端) ────────────────────────────────
    // 仅在课文视图可见时生效。填空题目页: ←/→ 切题、1-4 选项、
    // 回车下一题; 拼写输入框聚焦且可编辑时不拦截方向键/回车,
    // 保证光标移动与输入框自身的回车提交不受影响。Esc 关闭弹层。
    function onKeyDown(e) {
        const view = document.getElementById('view-lessons');
        if (!view || !view.classList.contains('active')) return;
        if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;

        if (e.key === 'Escape') {
            const sm = root.querySelector('#ls-switch-menu.open');
            if (sm) { toggleSwitchMenu(false); e.preventDefault(); return; }
            const ws = root.querySelector('#ls-sheet-overlay.open');
            if (ws) { closeWordSheet(); e.preventDefault(); return; }
            const io = root.querySelector('#ls-import-overlay.open');
            if (io) { closeImport(); e.preventDefault(); return; }
            return;
        }

        // 组小结页: 回车 = 继续下一组 (跟「回车下一题」的手感一致)
        if (e.key === 'Enter' && root.querySelector('#ls-cloze-nextgroup')) {
            nextClozeGroup(); e.preventDefault(); return;
        }

        // 其余快捷键只作用于填空的题目页 (结果页/设置页不响应)。
        // 以 clozeState + 题目页 DOM 为准, 单课与综合练习通用。
        if (!clozeState || !root.querySelector('.ls-cloze')) return;
        const st     = clozeState;
        const queue  = clozeQueue(st);
        const tag    = (e.target && e.target.tagName) || '';
        const typing = (tag === 'INPUT' || tag === 'TEXTAREA') && !e.target.disabled;
        if (typing) return;

        if (e.key === 'ArrowLeft')  { clozeGoPrev(); e.preventDefault(); return; }
        if (e.key === 'ArrowRight') { clozeGoNext(); e.preventDefault(); return; }
        if (e.key === 'Enter') {
            if (st.answers[queue[st.idx].id]) { clozeGoNext(); e.preventDefault(); }
            return;
        }
        if (/^[1-4]$/.test(e.key) && st.mode === 'choice') {
            const w = queue[st.idx];
            if (!st.answers[w.id] && st.opts[w.id]) {
                const oid = st.opts[w.id][Number(e.key) - 1];
                if (oid) { submitChoice(oid); e.preventDefault(); }
            }
            return;
        }
    }

    // ─── Init ───────────────────────────────────────────────
    function init() {
        root = document.getElementById('ls-root');
        if (!root) return;
        root.addEventListener('click', onClick);
        document.addEventListener('keydown', onKeyDown);
        // v150: 按页找短文 —— 回车或离开输入框时生效
        root.addEventListener('change', (e) => { if (e.target && e.target.id === 'ls-page-q') setPageQ(e.target.value); });
        root.addEventListener('keydown', (e) => {
            if (e.target && e.target.id === 'ls-page-q' && e.key === 'Enter') { e.preventDefault(); e.target.blur(); }
        });
        // v130: 云端数据到达时刷新课程列表。v128 起 sync 派发
        // hsv:datachanged (课程有更新时 detail.courses=true), 但本模块
        // 此前没有监听者 —— 另一台设备导入的课同步下来后, 列表不更新,
        // 要手动刷新才看得到。只在课程列表页且无任何进行中状态时静默
        // 重渲染: 课内 / 填空中 / 匹配中 / 综合练习 / 导入弹层打开,
        // 一律不动, 绝不把孩子从正在做的事里踢出来。
        window.addEventListener('hsv:datachanged', () => {
            if (curLesson || clozeState || matchState || mixedKind) return;
            if (root.querySelector('#ls-import-overlay.open')) return;
            try { renderHome(); } catch (e) {}
        });
        // 学习时长采集 (v132): 心跳 + 定时静默落盘 + 切后台/关页面兜底
        setInterval(_tTick, 5000);
        setInterval(() => tFlush(false), 30000);
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) tFlush(true);   // 切后台: 落盘并顺路推送
        });
        window.addEventListener('pagehide', () => tFlush(true));
        ['pointerdown', 'keydown', 'touchstart'].forEach(ev =>
            document.addEventListener(ev, tMarkActivity, { passive: true }));
        // 记住上次打开的课 —— 同步重载/刷新后回到原处
        curSource = window.DB?.getPref?.('lesson_source', 'book') === 'ai' ? 'ai' : 'book';
        const last = window.DB?.getPref?.('lesson_last', '');
        if (last && lessonById(last)) openLesson(last);
        else renderHome();
    }

    return {
        init          : init,
        stopPlay      : stopPlay,
        speechEntries : speechEntries,
        open          : (id, tab) => openLesson(id, tab || 'read'),   // v152: 默写本里「读这篇短文」
        printHtml     : printHtml,     // v155: 打印稿, 供测试
        parseImport   : parseImport,   // 纯函数, 供测试/调试
        _sattolo      : sattolo        // 供测试: 错位排列不变量
    };
})();
