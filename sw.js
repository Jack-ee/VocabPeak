// sw.js — VocabPeak Service Worker

// hsv-v64 (?v=161) — 导出 / 打印文件名:
//   • 定宽补零, 按文件名排序就是按页 / 序号排, 标题放最后:
//     短文音频与打印 PDF「S0001 p001-005 #0003-0136 A Term Abroad」(打印时临时改网页标题,
//     打完恢复); 默写本一页「p016 #0492-0524 listen.mp3」; 批量「p001-030 listen.zip」。
//
// hsv-v63 (?v=160) — 默写本批量导出 + 全书中文释义:
//   • 「🎧 导出音频 → 📦 批量导出多页」: 填页码范围 (一次最多 30 页) 和版式 (听记版 / 默写版 /
//     两个都要), 打成一个 ZIP, 每页每个版式一个 MP3; 按钮显示进度, 可取消 (已完成的照样导出)。
//     ZIP 只存不压 (MP3 已压缩), 文件名 ASCII。
//   • 生成器 BOOK_ZH_PAGES 改为 "all": 全书约 3770 条中文释义 (试用的第 1–12 页不重做)。
//
// hsv-v62 (?v=159) — 中文释义先试用前十分之一:
//   • 生成器 BOOK_ZH_PAGES = "1-12": 只合成默写本第 1–12 页 (A 开头, 约 370 条、约 3.5 MB)
//     的中文释义; 孩子喜欢再改成 "all" (或工作流环境变量 PACK_BOOK_PAGES), 下次构建只补新页。
//   • 导出菜单的提示说明目前只有第 1–12 页有中文。
//
// hsv-v61 (?v=158) — 听记版的中文释义随音频包发布:
//   • 生成器从 book-3500.js 读默写本中文, 整理成可读的释义 (去词性、括号, 最多三个
//     义项, 与应用 zhSpeech 逐行一致), 第一个音色用普通话合成一次, 放进 z-001…z-111
//     分片 (每 10 页一片, 约 3770 条、共约 34 MB); 原有分片逐字不变。
//   • 听记版导出先用音频包里的中文, 没有再在线合成; 在线合成现在要求 OpenAI 密钥
//     (Worker 不存密钥, 没密钥必然 401)。
//   • 导出菜单打开时先检查这台设备能否读出中文, 读不出就直接说怎么办。
//
// hsv-v60 (?v=157) — 默写本导出两种版式:
//   • 「🎧 导出音频」先选: 听记版 (英文读两遍 + 中文释义, 节奏紧凑, 平时听) /
//     默写版 (慢速读两遍, 每词后留 5 秒写) / 两个都导出。
//   • 中文释义去掉词性标记与括号注释, 取前三个义项, 经 TTS 代理用普通话合成;
//     慢速英文也经代理合成 (gpt-4o-mini-tts 不理 speed 参数, 用 instructions 要求慢读)。
//     合成过的存本机神经语音缓存, 再导出不再请求。没配代理时英文照导, 并说明中文需要代理。
//
// hsv-v59 (?v=156) — 导出音频修正:
//   • 没下载音频包 (或包不是最新) 时, 缺的句子 / 词改用神经语音缓存或经 TTS 代理
//     现合成 (同一朗读者), 照样导出; 第二次导出走缓存。
//   • 导不出来时原因写在工具条下方 (原来只有一闪而过的 toast, 像没反应);
//     导出中按钮显示进度「导出中 5/22」。
//   • audio-export.js 没部署时按钮提示, 不再静默。
//
// hsv-v58 (?v=155) — 导出音频 + 打印短文:
//   • 课文 / AI 短文阅读页「🎧 导出音频」: 整篇朗读导出成一个 MP3 (短文用固定朗读者,
//     句间短停顿、段间长停顿), 拷到孩子的手机 / 播放器上离线听。
//   • 默写本每页「🎧 导出音频」: 听写 MP3, 每个词读两遍, 后面留 4.5 秒写。
//   • 音频来自已下载的音频包 (audio-export.js 把片段帧直接拼接, 停顿用静音帧补,
//     不需要编码器); 系统 TTS 不能录成文件, 音频包里没有的句子 / 词跳过并提示几处。
//   • 阅读页「🖨 打印」: 干净的全文打印稿, 段落编号、目标词加粗, 译文打开时逐段附
//     译文, 末尾目标词表。
//
// hsv-v57 (?v=154) — 单词卡详细信息一次补齐:
//   • 3895 个词 (3500 词 + 内置高中词) 的英文释义、2–3 个搭配及中文、例句及翻译、
//     中文用法提示随软件发布 (enrich-3500.js, 启动后空闲时加载, SW 预缓存可离线)。
//   • 单词卡只补空着的字段, 不写回单词本: 同步数据和本机存储大小不变; 自己用 AI
//     补过或改过的内容优先。3500 词不再显示「needs enrich」, AI 丰富只剩自己加的词。
//   • 今日任务新词卡、默写本词卡也用上: 英文释义、搭配中文、用法提示; 短文里
//     没出现的词用这里的例句。
//   • tools/enrich/: 规格、逐条校验、合并脚本 (以后加词照此补)。
//
// hsv-v56 (?v=153) — 音频包下载失败时说清原因:
//   • 设置 → 语音「下载音频包」失败后, 失败原因一直留在按钮下面 (原来立刻被
//     「尚未安装音频包」盖掉, 只有控制台能看到)。
//   • 常见原因翻成能照着改的话, 并显示当前 TTS 代理地址: Worker 不认 VocabPeak
//     的文件名 (多半填成了 EMPro 的 Worker)、网址不被放行、连不上、没填地址。
//
// hsv-v55 (?v=152) — 默写本页:
//   • 顶栏新「📒 默写本」: 老师发的 3500 词默写本逐页可查, 序号和 PDF 完全一致
//     (3929 行, 重复词照原样保留), 第 1–120 页, 每行 序号 · 英文 · 音标 · 中文 ·
//     单词本状态 (熟词 / 薄弱 / 已学)。数据 book-3500.js 切到这页才加载。
//   • 翻页: ◀ ▶ / 输入页码 / ← → 键; 记住上次看的页。找: 输序号跳到那一页, 输单词
//     (含 did→do 这类变形) 找到所在行。「遮住英文」整页盖住, 点一个揭一个, 自己背。
//   • 点一行弹词卡: 发音、音标中文、搭配、AI 短文原句 + 「读这篇短文」、斩 / 取消斩 /
//     加入单词本, 卡内上一个 / 下一个。「📝 默写这一页」直接进今日任务的整页听写。
//   • 今日任务卡新增「📒 看第 N 页」跳到默写本那一页。
//
// hsv-v54 (?v=151) — 做题页导航:
//   • 今日任务: 左上「‹ 返回」回单词页 (进度保存); 底栏「◀ 上一个 / 下一个 ▶」,
//     ← → 键同。「上一个」回看做过的题 (只看不改: 选项标对错、默写显示你写的);
//     回看时「下一个」往后翻, 到头「回到当前」。当前题上「下一个」: 新词卡 =
//     记住了; 已作答 = 进下一题 (高亮); 没作答 = 跳过 (挪到本轮最后, 不记账)。
//     答完回看再回来已是下一题, 不会把答过的再答一遍。
//   • 课文 / AI 短文阅读页页尾「◀ 上一篇 · ☰ 全部 · 下一篇 ▶」。
//   • 训练页做题: 「‹ 返回」回训练选择; 上一题 / 下一题 中文, 没作答可跳过, ← → 翻题。
//
// hsv-v53 (?v=150) — 今日任务 + 默写本页码:
//   • 今日任务 (daily.js / daily.css): 单词页顶部一张卡, 一个按钮做完
//     复习 (看词选义, 答错本轮再考) → 新词 (卡片: 释义、AI 短文原句、搭配,
//     可当场斩; 看完一起自测) → 默写 (听音看中文写英文, 写错照写一遍)。
//     三档题量 轻量 5 / 标准 10 / 加量 15 个新词, 约 4 / 7 / 10 分钟。任务
//     从单词本现状推导 (learnedAt / spellAt / nextReview), 中途关掉进度不丢;
//     到期按「今天结束前」算。新词按默写本顺序, 可设「从第 N 页起」;
//     「默写第 N 页」整页听写 (含熟词, 写错的熟词取消斩)。记账 DB.planReview /
//     planLearn / planSpell 一题一次写盘; 时长记 lesson_time 的 daily 桶;
//     当天完成情况写进 day_ 日志 plan 字段, 家长后台近 14 天一列。
//   • 默写本页码: 词库新增 pages (每页首个序号, 共 120 页, 第 1 页 = #1–#32),
//     HSVLex.pageOf / storySpan。短文卡片、分组标题、阅读页头、查词弹层标出
//     第几页; AI 短文列表「📖 按页」输入 3 或 3-5, 只列含这几页单词的篇目,
//     按含词数排序。
//   • 发音包: 生成器把默写本 3500 词里单词表和短文都没覆盖的 (约 1200 个
//     熟词) 单音色放进 k-* 分片, push 统一词库即触发构建, 不用导出单词表;
//     已装包的设备只补下新分片 (约 8 MB, 在 25 MB 自动补齐线以内)。
//
// hsv-v52 (?v=149) — 课文页紧凑排版 + 3500 词整本并入单词本 + 斩:
//   • 课文/AI 短文列表: 来源切换、说明、检查更新并成一行; 时长、综合练习、
//     今日特训并成一条练习条; 卡片两行。修正宽屏两栏网格: 分组标题占了
//     一个格子 (首张卡被挤到右栏)、长标题把右栏撑出屏幕。课内页: 页头与
//     「短文 | 填空 | 短语」宽屏并成一行, 工具条与正文内边距、行距收紧,
//     窄屏提示语挪到正文下方。平板一屏的篇目从约 16 篇增到约 28 篇。
//   • 启动时把《英语·单词本》3500 词整本并入单词本 (每台设备一次, 新设备
//     等首次同步后再并): 已有词条与学习记录不动、只补空音标; 缺的 J 级
//     (初中·值得学) 词正常学习, B 级 (非常简单, 1518 词) 直接记为已斩的
//     熟词; 删过的词不塞回来; 顺序重排为默写本顺序 (与 AI 短文同序),
//     当前看到的那个词换算到新位置。新词条只存非空字段, 戳记固定为
//     LEX_T0, 两台设备各自迁移的结果逐字相同。
//   • 斩 (借鉴百词斩): 单词卡与测验卡上「✂️ 斩」把太简单的词移出复习,
//     新筛选「✂️ 熟词」里可取消斩。实现为 nextReview 推到十年后, 复习、
//     特训、到期统计天然排除; cutAt 与学习状态同组逐词合并。课文练习
//     答错会让斩失效, 词回到复习。家长后台词汇量单列「熟词（斩）」。
//
// hsv-v51 (?v=148) — 3500 词入库 + AI 短文 + 发音包瘦身:
//   • 统一词库 lexicon-3500.js: 《英语·单词本》3500 词 (英文词头按音标、
//     中文与字母序逐条还原, 校正源文件 134 处音标错误) 并入内置高中词库,
//     分级 H 高中核心 / E 高中拓展 / J 初中·值得学 / B 非常简单。单词页
//     导入弹窗新增「载入 3500 新增词」: 只追加 E/J 级新词, 已有词条与
//     学习记录不动, 仅给缺音标的已有词补音标。
//   • AI 短文 (stories.js + 同源 stories/): 与教材课文分开的第二个来源,
//     课文页顶部「教材课文 | AI 短文」切换。按默写本字母顺序每篇 20+ 个
//     目标词, 听读/点词/填空/短语四步与课文共用; 点任意词查词 (统一词库
//     → 本篇注释 → 离线词典), 非基础词可一键入生词本。短文存本机
//     IndexedDB hsv_stories, 不进 Gist; 学习记录照常同步。
//   • 课文页新增「点词查词 / 点句听句」切换: AI 短文默认查词, 教材课文
//     默认听句 (旧行为不变)。
//   • 发音包分片 (tts-pack.js v2): 索引 + 约 44 个分片, 只下载 sha256 变了的
//     分片, 全部对齐后清掉旧音色与已删词的片段; 启动时每 12 小时检查一次,
//     25 MB 以内的更新自动补齐。生成器转单声道 48 kbps、截掉词尾长静音,
//     查出 233 个静音坏片段重新合成, 原有内容约 1.6 GB → 约 0.15 GB,
//     加上 107 篇短文朗读全包约 0.26 GB。短文里的词形与搭配只用朗读者音色。
//   • AI 短文整篇一个朗读者 (narrator), 生成器直接读 stories/ 合成。
//   • 发布前独立审查后的加固: 分片文件名带内容哈希 (发布失败旧索引仍完整),
//     索引丢失时生成器从现存分片重建状态 (不重新计费); 一次删掉 10% 以上
//     片段的构建默认中止; 分片包设备索引 404 时不回退 1.6 GB 旧整包; 同步
//     串行 (Web Locks); 设备端一次剪枝超过 20% 暂缓; 删词不删分片包音频。
//     课文/短文点词入本与答错强化对已有词只补空字段 (不盖整理过的释义);
//     载入 3500 新增词补音标不打 editedAt、不塞回删掉的词; 短文清单不倒退。
//   • 带 t= 时间戳的请求只走网络不入缓存 (离线时旧 manifest 会让短文被误删)。
//   • 配额保护: localStorage 与 EMPro 同源共享, 拉取前快照最多三代生词本;
//     写学习记录撞配额时先逐代丢弃最老的快照再重试, 记录优先于保险。

// hsv-v50 (?v=147) — 同步停摆 7 周的根因修复 + 重连数据保护 (高危):
//   • 根因: v142 在 sync.js 里把 K_PUSH_DIRTY 写在 APP_PREFIX 声明之前,
//     const 暂时性死区让整个模块加载即抛错 —— 从 v142 起没有任何设备推
//     送或拉取过 (家长后台停在 9/5)。浏览器自带一个同名的 SyncManager 接
//     口, 所以 window.SyncManager 仍"存在", 全部 SyncManager?.xxx?.() 静
//     默空转, 没有任何报错。修法: 声明挪到前缀之后。学习记录都还在各设
//     备本机, 修好后首次启动即补推。
//   • 自检: boot 按方法探测 SyncManager.init, 加载失败时给 toast (配了令
//     牌才提示); 新增整文件加载冒烟测试 —— 历史测试全是抽单个函数 eval,
//     函数没错、模块却从没跑起来过, 所以一直全绿。
//   • 重连保护 (关键): 断档 7 周后两台设备的生词本严重分叉, 原来整键后写
//     覆盖, 哪台带旧生词本先推上去, 平板 7 周的复习进度就没了。改为:
//       生词本逐词合并 —— 学习状态/焦点标记/内容字段三组各自取新, 空字段
//       互补, 远端顺序为基、本机独有追加 (确定性, 不乒乓); 删词写墓碑
//       (pref nb_tomb), 删后重加打 revivedAt 复活。新设备首绑不追加没动
//       过的内置词。统计取最近学习日晚的一侧; 同日天记录取活动量大的一条;
//       所有 pref 键远端缺失不再删除 (巩固短文、代理地址会被旧快照抹掉)。
//   • 首启自愈: 本机天记录晚于最后一次对齐时间 → 置待推送, 启动即补推,
//     不必等下一次学习动作。
//   • 本机键泄漏修复: PREF_SYNC_BLOCKLIST 只拦推送触发, 不拦收集与拉取 ——
//     测试设备开关、单词页位置、打乱、调试面板一直在随快照同步。现在这些
//     键不收集、不套用、远端缺失不删除。测试开关改存非同步键并一次性重置
//     为关 (旧值开着时 toast 提示); 开启时头部常驻「🧪 测试」标记。
//   • 设置 → 同步 新增状态行: 上次上传成功时间 / 待上传 / 失败原因 (401
//     令牌过期等), 在孩子平板上一眼能看出记录传上去没有。
//   • 音频包默认音色对齐线上包 (ash/coral/echo/fable/nova), 防新设备误导
//     出词表触发整包重合成。
//   • 仓库: 加密版发布工具归位 tools/ (根目录那份放错位置, tools/ 里是不
//     带加密的旧版); 测试去掉历史版本号钉死, 新增 test-release.js 按当前
//     版本检查发版纪律, npm test 一键运行; 清理 __pycache__ 与 EMPro 旧包。

// hsv-v49 (?v=146) — 朗读音色按「段」锁定 (每段换人, 段内不变):
//   • v143 做的是"整场锁定一个音色": 段落 ▶ 恰好合意, 但播放全文时
//     整篇同一个朗读者, 不会换人。现在改为按段边界重新锁定 ——
//     同一段内始终同一个人 (逐句换人听感支离破碎), 跨到下一段换人
//     (整篇一个声音又单调)。
//   • 相邻段不重复: 音色池 >1 时避开上一段刚用过的那个, 否则随机
//     很容易连着两段同一个人, 听上去像没换。跨播放也记着, 重听同
//     一课大概率是新声音。
//   • 按段分组用「句子对象引用优先 + id 兜底」, 导入课句子缺 id 或
//     id 重复时照样分得清段落 (与 v145 同一原则)。
//   • 仅影响离线音频包的多音色轮换; 设备语音与神经语音本就是设置
//     里的固定音色, 不受影响。日志会打出每段选中的朗读者。

// hsv-v48 (?v=145) — 朗读"只播一句就停"的彻底修复 + 诊断:
//   • v144 修的是 onEnd 契约 (真 bug, 保留), 但实机仍停在一句 ——
//     说明断点在单句执行本身: 循环体原来裸奔, 任何一句抛错 (数据缺
//     id、DOM 查询失败、引擎异常) 都让整个 async 循环中断, 后面的句
//     子再也不来。现在逐句 try/catch, 出错只跳过那一句并记日志。
//   • 绕开脆弱的句子 id: 播放全文与段落 ▶ 改为直接传句子对象。导入
//     课语料若句子缺 id 或 id 重复, 按 id 反查会找不到 (或永远返回
//     同一句), 整篇朗读随之报废; 传对象后与 id 无关。单句点击仍走
//     id 路径, 兼容不变。
//   • 段落定位回退: 段落 id 对不上时按 DOM 顺序取第几段, 不再静默
//     不播; 全文/本段无句子时明确 toast 提示。
//   • 两个入口的契约写死并测试锁定: 播放全文 = 全部段落的全部句子;
//     段落 ▶ = 本段全部句子, 不多读下一段。
//   • 新增播放诊断日志 ([Lessons] 开始朗读 / 每句耗时 / 结束统计 /
//     找不到的句子), 实机一眼定位是哪一句、哪一环断的。

// hsv-v47 (?v=144) — 修复"播放全文只响一句就停" (v137 回归):
//   • 根因: v137 为拦自动播放的"快速跳过", 在 speakNative 里加了抑制
//     式序号守卫 —— doSpeak 在 seq 失效时直接 return, fire 在 seq 不等
//     时吞掉回调。这等于允许 onEnd 丢失, 而课文朗读 await 它
//     (speakAsync), 回调一丢 Promise 永久挂起, 表现为"响一句就停,
//     按钮还卡在停止态"。任何让 _nativeSeq 递增的调用都会触发, 其中
//     stopSpeak() 最常见 (speakNeural 开头必调)。
//   • 修法 (摆正职责): onEnd 恢复"恰好调用一次"的契约 —— 正常读完、
//     被 cancel 打断、引擎报错, 调用方一律放行 (内部 fired 标志去重)。
//     "被打断不该推进"交还调用方: playQueue 有 autoplayToken,
//     playSentences 有 playToken, 各自在回调里判断, 所以快速跳过不会
//     复发; 真正修好它的"仅在引擎忙时 cancel + 隔 80ms 再 speak"
//     原样保留。
//   • 同族隐患一并修: TTSPack.stop() 摘掉 onended 后也会丢回调, 现在
//     由模块级 _audioFinish 放行等待中的调用方。
//   • 纵深防御: lessons 的 speakAsync 加超时兜底 (按文本长度估算,
//     8-90 秒), 任何引擎异常都只影响一句, 不再卡死整课朗读。

// hsv-v46 (?v=143) — 课文朗读音色会话锁定 (实机反馈):
//   • 问题: 离线音频包的 playWord 每次调用都随机挑音色, 课文连播时
//     一段话里换了三个人读, 听感支离破碎。
//   • 修法: TTSPack 新增 beginVoiceSession/endVoiceSession。课文播放
//     (单句/段落/整课三个入口都走 playSentences) 开始时锁定一个音色,
//     整场保持同一个"朗读者"; 结束与中途停止均解锁, 下次播放重新
//     随机 —— "重听换个声音"的好处保留。
//   • 某句恰好没有锁定音色的片段时, 只该句退回随机 (锁不变, 下一句
//     有就继续用锁定的), 离线音频永不浪费。
//   • 不影响: 单词卡的逐词随机换音色是刻意设计, 保持原样; 在线神经
//     语音本就用设置里的固定音色。

// hsv-v45 (?v=142) — 离线补推 + 分享一键配置链接:
//   • 离线补推 (孩子平板的核心保障): push 失败 (离线/抖动/token 过期)
//     时置"待推送"标志 (localStorage, 跨重启存活), 由 online 事件、
//     启动、focus、30 秒轮询四个时机主动补推。此前 triggerSave 的推送
//     失败后不重试, 离线学一周的记录要等"下一次联网状态下的学习动作"
//     才偶然上云 —— 现在联网后 30 秒内必达。离线时 triggerSave 直接
//     标脏不空跑网络请求。轮询里先补推再拉取 (顺序重要: 先推避免与
//     旧快照反复对账)。
//   • 同步图标反映状态: 有未上传变更时显示 ☁️↑ 并可点击立即重试,
//     家长一眼看出孩子平板"还没上云"。
//   • 一键配置链接 (新模块 setup-link.js): 设置 → 课程订阅 → 生成
//     配置链接, 得到 #setup=<base64url> 链接, 对方打开即弹确认框,
//     同意后写入 语音代理地址 / 课程订阅源 / (可选) 语音包密钥与
//     课程口令。安全边界: 绝不含 GitHub token 与 Gist ID (同步必须
//     各自配置); 用 hash 不用 query (不进服务器日志); 必须确认且逐项
//     列出; 导入后立刻清 hash。密钥是否随链接走由分享者当场选择。

// hsv-v44 (?v=141) — 数据卫生: 测试设备开关 + 碎屑过滤 + 今日列:
//   • 测试设备开关 (设置 → 数据 → 开发者): 家长在自己设备调试 APP
//     时开启, 本机的学习时长 / 答题档案 (bumpPracRec) / 天记录
//     (bumpDaily, markActiveDay) / 薄弱词 (recordWordResult) 一律不
//     落账, 家长后台数据保持干净。pref device_test_mode 在同步黑名
//     单里 —— 仅本机生效, 绝不同步 (同步出去孩子平板就全家不记了)。
//     历史已混入的数据无法回溯区分, 开关只管往后。
//   • 家长后台课表碎屑过滤: 应用启动自动恢复旧课会记 1 分钟级碎屑
//     (孤零零的"1 分"幽灵行)。单课单日不足 60 秒的贡献不进课表累计、
//     不刷新"最近学习"; 天表保持全量, 总分钟不变。
//   • 课表新增"今日 读/练"列: 一眼区分"今天干的"与"累计攒的",
//     消除"只学一课却四门课都有当天日期"的误读。

// hsv-v43 (?v=140) — 课程发布加密 (版权防护):
//   • 动机: 课程语料源自购入教材, 明码放公开仓库会被 fork 二次传播。
//     加密后仓库里只有密文 blob; 这是访问控制不是 DRM —— 持口令者仍
//     可提取内容, 防的是公开扩散。
//   • 发布侧: make-course-release.js --key <口令> (或 COURSE_PACK_KEY
//     环境变量)。AES-256-GCM, 密钥 = PBKDF2(口令, 10 万轮)。确定性
//     加密 (关键): salt 派生自口令, 每课 iv 绑定明文内容 —— 内容不变
//     密文逐字节不变, sha256 稳定, 订阅端零重下; 内容变 iv 随之变,
//     无 GCM 同 iv 异明文风险。加密时 manifest 不带课名 (课名也是
//     内容), 带 _enc:1 与 _encSalt。
//   • 订阅侧 (course-feed.js): WebCrypto 解密; 口令存 pref
//     course_feed_pass, 随快照同步 (孩子设备一次配置全家生效; 它不是
//     API 密钥, 且课程本就在同一 Gist 里, 同步不扩大暴露面)。sha
//     校验的是密文文件本身; 明文课向后兼容, 混合清单可用; 口令错时
//     AES-GCM 认证失败计入失败数并提示"密码是否正确"。
//   • 设置 → 课程订阅 新增密码框, 与订阅源同一保存按钮。
//   • ⚠ 部署次序: 先发客户端 (新客户端兼容明文旧清单), 再加密重发
//     courses/; 旧明文已进 git 历史, 需要 filter-repo/BFG 清历史。

// hsv-v42 (?v=139) — 填空上限收紧至一组 (一天一课节奏):
//   • 上限由 组容量×2 收紧为 组容量×1 (默认 30 题一轮一组): 按
//     「一天一课」定 —— 当天还有精读与短语匹配, 全天约 25-40 分钟
//     (精读 10-15 + 填空一组 8-15 + 短语 5-8)。
//   • 加练路径: 结果页「再练一轮」= 重新 startCloze = 重新精选,
//     错题+未练优先自动换血, 学有余力天然支持, 无需新功能。
//   • 精选算法、toast 告知、组容量 0 不裁、干扰项全池均不变 (v138)。

// hsv-v41 (?v=138) — 单课填空精选上限:
//   • 词多的课 (80-100 词) 单课填空原本全量出题, 一轮太长。上限 =
//     组容量 × 2 (默认 30×2=60 题): 每轮最多两组, 每组约一次专注
//     时段 (v132 实测 15-30 秒/题)。
//   • 超限时按练习档案智能精选 (与综合练习同一套 pickSmartGroup):
//     错过的置顶、没练过的其次、练过的按最久未练排; 每轮重新精选,
//     未入选的词后续按「未练过优先」自然轮换, 不会永久漏词。
//   • 精选发生时 toast 告知 "本轮精选 N 题 (共 M 词)", 孩子和家长
//     都知道不是漏题。组容量设 0 (不分组) 表示要全量, 不裁。
//   • 干扰项抽样池仍用全课词条 (干扰更丰富, 不随精选缩水)。

// hsv-v40 (?v=137) — 自动播放修复 + 同源隔离补漏:
//   • 自动播放竞态 (实机: "第一个有声音, 后面没有, 也快速跳过"):
//     speakNative 原来 cancel() 后同步 speak() —— Chrome 会把新话语
//     一并打断并触发 onerror, 而 onerror 不分类型直接 onEnd, 链条
//     每条立即跳过。第一条有声只因首次队列为空 cancel 是 no-op;
//     自动播放的中文释义必走本引擎, 一进来就雪崩。修法三件套:
//     话语序号守卫 (旧话语回调不推进新链) + 仅在引擎确有话语时
//     cancel 且隔 80ms 再 speak + stopSpeak 使未决回调失效。
//   • 顺手修 Chrome 桌面版长语音假死坑: 单条话语超 ~15 秒被引擎
//     静默暂停, 读长例句卡死。播放期间每 10 秒 resume 心跳。
//   • 同源隔离补漏 (重要): activate 清理原来删"所有不等于
//     CACHE_NAME 的缓存", 会把同源 EMPro 的 SW 缓存整个删光, 两个
//     应用每次发版互相清对方。改为只清自家 hsv- 前缀的旧版缓存。
//     ⚠ EMPro 的 sw.js 有同样问题, 记得单独去那个仓库做同样修复。

// hsv-v39 (?v=136) — 特训闯关推进 (实机反馈修正):
//   • 修正: 特训答题后走通用的组内循环 navigate(1), 答过的词永远
//     转圈不消失 (实机观察: "回填后单词数没有消失")。
//   • 新行为 —— 闯关语义: 答对从本轮词单划掉 (徽标立减, 进度看得
//     见); 答错挪到队尾稍后重考 (原本在最后一位时归零起步, 避免
//     连考同一词); 全部消灭 → 🎉 完成提示 (答对 X/Y) 并回到全部
//     筛选, 想再来一组点药丸重抽。
//   • 「毕业」与「划掉」是两层: 毕业是长期身份 (连对>=4 且跨>=3
//     学习日, 不随时间衰减), 划掉只是本轮进度 —— 本轮答对照常累积
//     长期毕业进度。
//   • 徽标语义: 特训进行中 = 本轮剩余; 非特训 = 长期待训池 (三路
//     聚合口径不变)。

// hsv-v38 (?v=135) — 特训入口补全 (单词页):
//   • 单词页筛选药丸行新增 🎯 特训 (紧跟 🔁 复习), 带待训数徽标 ——
//     练的就是单词, 孩子在单词页不该绕回课文页找入口。
//   • 点击特判走 startTrainer (抽词单 + 直进测验), 不是普通筛选;
//     词单为空只提示不切换。active 高亮由 render 的 studyFilter 同步
//     逻辑自动处理。
//   • 待训数与课文页入口卡同一聚合口径, 答题中实时变化 —— 毕业一个
//     少一个, 数字往下走本身就是反馈。

// hsv-v37 (?v=134) — 薄弱词闭环: 统一记账 + 严格毕业 + 今日特训:
//   • 统一记账 (DB.recordWordResult): 单词测验与课文填空的对错全走
//     一处 —— weak 打标 / 计数 / 毕业口径全局一致。此前课文答错只拉
//     SRS 不打 weak 标签, 课文答对不推动毕业, 两线各记各的。课文
//     答错的 SRS 拉回职责也并入 (reinforceWord 不再单独调
//     flagQuizMistake, 避免双计)。
//   • 严格毕业 (家长定的规则, 别放宽): 薄弱词只因「真实掌握」退出,
//     绝不因时间流逝退出 —— 学期中几个月没空练, 回来它必须还在。
//     掌握 = 连对 >= 4 次且分布在 >= 3 个不同学习日 (streakDays 字段);
//     一天内刷出的连对不算, 隔天还记得才算。答错清零重攒; 攒到一半
//     长期不练, 进度原样保留。
//   • 今日特训 (零决策入口): 课文列表页激励卡上的 🎯 按钮, 三路聚合
//     选词 (weak 标签 +4 / 课文最近答错 +3 / 复习过且到期 +2, 错次
//     微调排序) 取前 12, 一键切到单词页直接进测验; 答题自动走统一
//     记账与毕业。词单会话内固定, 不因答题中途缩水。
//   • weak 标签一次性迁移: 合流前课文错过的词 (有 mistakeCount 无
//     标签) 补打 weak, 进入统一毕业流程; 幂等。
//   • 家长后台口径更新: 薄弱词只认 weak 标签 (毕业即退出本区);
//     chip 显示"N 天未练" (>=7 天), 长期冷落一眼可见。

// hsv-v36 (?v=133) — 孩子端学习时长激励卡:
//   • 课文列表页头部新增激励卡: "今天已学 X 分钟 · 本周共 Y 分钟"。
//     数据取 v132 的 lesson_time (已落盘 + 未落盘累积都算, 实时不
//     滞后); 分钟向上取整, 起步 30 秒也显示 1 分钟, 开始学就有正
//     反馈; 完全没学过不显示空卡片。
//   • 设计边界: 孩子端只有正向数字, 监督性的信号 (跳过精读/作答
//     过快) 只在家长后台 —— 明着看时长塑造习惯, 判断留给家长。
//   • 卡片随 renderHome 重渲染自动更新 (进列表页/云端数据到达)。

// hsv-v35 (?v=132) — 同步键名错位修复 (高危) + 学习时长与家长监督:
//   • 键名错位 (高危): lesson_progress / lesson_mixed / lesson_sess /
//     lesson_phrase_sel 全部经 DB.setPref 存储, 真实键带 pref_ 段
//     (hsv_kid_pref_lesson_progress), 而 v123/v126 在 mergeFns 与
//     contentKeys 注册时漏了 pref_ —— 字段级合并与"缺键不删除"保护
//     从未路由到这几个键: 实际一直整键覆盖, 且远端快照缺键时本地会
//     被直接删除 (与历史"练习记录被冲"事故同形; 之后未复发只是因为
//     各设备键集恰好齐了)。v123 测试只测了合并函数本身没测键路由,
//     所以一直全绿。本版补上 pref_ 段, 保护真正接线。
//   • 学习时长采集 (lessons.js): 5 秒心跳, 页面可见且 120 秒内有活动
//     (点击/键盘/触摸/句子播放推进) 才计数, 挂机不算; 精读页计 r,
//     练习计 e, 综合练习入 mixed 桶; 填空逐题计作答秒数 (上限 120s)。
//     数据存 pref 'lesson_time' { 天: { 课ID|mixed: {r,e,q,qs} } },
//     只留 60 天; flush 走新的 DB.setPrefQuiet 直落本地 (不触发推送
//     钩子, 无推送风暴), 上云搭答题 bumpDaily 的便车, 纯听读在切后台
//     /关页面时补推。同步侧新增 mergeLessonTime 按字段 MAX 合并。
//   • 家长后台 (dashboard.html) 新增"课文学习"区: 近 14 天 精读/练习
//     分钟 + 答题数 + 平均秒/题, 按课累计 (课名读自 Gist 里的课程
//     文件); 专注信号 —— 练习≥3 分钟而精读<2 分钟 → "⚠ 跳过精读",
//     答题≥10 且均速<3 秒 → "⚠ 作答过快"。回答的正是"表面完成任务、
//     实际没认真学"的监督问题。
//   • 顺手修 dashboard 的 raw_url 兜底带 Authorization 头的问题
//     (v127 同款 CORS 预检坑, 大载荷时会拦)。

// hsv-v34 (?v=131) — 课程分发第二阶段 (A 通道: 仓库目录直出):
//   • 发布侧: tools/make-course-release.js 从备份提取出厂态课程,
//     生成 courses/courses-manifest.json (id/_v/sha256/文件名) + 每课
//     一个 <id>.json, 提交仓库由 GitHub Pages 直接服务; 目录里不在
//     清单内的旧课程文件自动清理。_v 原样保留 —— 它是增量分发的
//     版本锚, 发布时刷新会让订阅端全量重下。
//   • 订阅侧 (新模块 course-feed.js): 默认订阅同源 courses/ 目录
//     (零配置, 分享本站地址即分享全部课程); 启动后延时自动检查 +
//     设置 → 数据 → 课程订阅手动检查。只下载 manifest 里 _v 比本机
//     新或本机没有的课, 逐文件 sha256 校验, 合并走 mergeUserLessons
//     (只增不删、本机更新过的课不被旧版覆盖), 合并后派发
//     hsv:datachanged 刷新课文列表并 triggerSave 让新课随快照上 Gist。
//   • manifest 与课程文件一律 no-store + 时间戳 (既定原则); 课程
//     缓存未就绪时拒绝合并 (与 v130 的 sync 守卫同一原则)。
//   • B 通道 (私有化) 预留零改动切换: 订阅源填 Worker URL 时自动改
//     用 ?asset=<名>&key=<密钥> 请求形态 (密钥 pref course_feed_key);
//     产物格式两通道一致, 将来只需把 courses/ 三类文件发到私有仓库
//     Release + Worker 配 GH_TOKEN + 换源 URL。
//   • Prefs (随快照同步): course_feed_url (空=同源 courses/),
//     course_feed_auto (默认开), course_feed_key。

// hsv-v33 (?v=130) — bug 巡检修复批 (同步可靠性 + 课程链路补漏):
//   • 戳记回滚 (高): v129 的 updated_at 短路把戳记写在内容取回之前 ——
//     raw_url 拉取失败 / JSON 解析失败 / 课程合并失败后, 后台轮询一直
//     判 UNCHANGED, 这次远端更新被永久跳过 (直到远端再次变化)。VPN
//     抖动下是常态场景。现在所有失败路径都回滚戳记, 下一轮如实重读。
//   • 课程拉取就绪守卫 (高): SyncManager.init (DOMContentLoaded+500ms)
//     与 boot 的 await initCourses() 存在竞态 —— 缓存未灌满时合并等于
//     把「远端集合」当全量整表写回 IndexedDB, 本机未推送的课会被抹掉
//     (与「课程被冲」事故同根)。pullCourses 与 DB.mergeUserLessons 双层
//     守卫, 未就绪即跳过并清戳记, 30 秒后重试。
//   • 课程导入后不推送 (中): saveUserLessons 此前无任何同步触发, 导入
//     完课直接关页面, 课程永远到不了云端。hookSaves 补钩 saveUserLessons
//     与 importAll。
//   • 课文页不刷新 (中): v128 派发的 hsv:datachanged{courses:true} 在
//     lessons.js 没有监听者 —— 另一台设备导入的课同步下来后列表不更新。
//     补监听: 仅在课程列表页且无进行中状态 (课内/填空/匹配/综合/导入
//     弹层) 时静默重渲染; shouldApply=false 分支课程有变化也补派发。
//   • 旧键回灌 (中): 旧版设备的快照仍带 lessons_user 整键 (~700 KB),
//     入站时不再写回 localStorage, 改喂 mergeUserLessons (无 _v 不覆盖
//     本机); initCourses 顺带清理已回灌的残留键, 收回配额。
//   • 语音包 manifest 缓存 (中): Worker 对 .json 资产改发 no-store
//     (需单独 Cloudflare 部署!), 客户端 manifest 拉取加 no-store + 时间
//     戳 —— 否则新包发布后的缓存窗口内「检查更新」误报已最新。
//   • 拉后记账 (低): 拉完课程与远端一致时记 K_COURSES_HASH, 否则下次
//     任何推送都会把几百 KB 相同的课程文件再传一遍; 本机是并集时主动
//     安排回推, 本机独有课程不再等无关推送才顺路上云。
//   • 体积预警按 UTF-8 真实字节算 (中文下 length 低估一半以上);
//     factoryReset 补清拉取前快照 (隐私残留)、Gist 戳记、API key 同步
//     开关。

// hsv-v32 (?v=129) — 拉取流量: Gist 未变则一个字节都不下载:
//   • 现象: v128 后主载荷降到 602 KB, 但 API 仍标记 truncated, 于是
//     每次后台轮询 (30 秒一轮) 都走 raw_url 全量下载 602 KB ——
//     每小时白下几十 MB, 手机流量下尤其不可接受。
//   • 修复: readGist(force) 先看 Gist 元信息的 updated_at, 任何文件
//     变动都会推进它 —— 后台轮询发现与本机戳记相同即返回 UNCHANGED,
//     不读任何内容; 手动同步 (点云图标) 强制读取。推送后清掉本机
//     戳记, 让下一轮如实读一次 (期间别的设备可能也推过)。
//   • 顺带修正截断警告文案: 原来写死 "> 1MB" 与实际字节数自相矛盾,
//     改为 "payload truncated by API (N bytes)"。

// hsv-v31 (?v=128) — 架构分层: 课程是内容, 不再是用户状态:
//   • 动机: 课程 (36 门, 697 KB) 原本躺在 localStorage 并随用户快照
//     整份同步, 一口气引发三类问题 —— localStorage 配额吃紧 (与同源
//     EMPro 共享, 实测 3.81 MB, 三代拉取前快照只装下一代)、同步载荷
//     越过 1 MB 被 API 截断、课程落入整档 LWW 覆盖区 (被冲事故)。
//   • 存储: 课程搬到 IndexedDB (库 hsv_content / 表 courses, 一课一
//     条带版本 _v), 配额几百 MB。对外仍是同步 API (loadUserLessons /
//     saveUserLessons 读写内存缓存), 调用点零改动; 启动时 boot() 先
//     await DB.initCourses() 灌缓存, 并把 localStorage 旧课程迁移过来
//     (写入核对成功才删旧键, 迁移途中出错一律保留)。
//   • 同步: 课程改走独立 Gist 文件 hsv-courses-{pid}.json, 按内容
//     哈希增量 —— 没变一个字节都不传 (PATCH 不提该文件即原样保留);
//     拉取侧先比哈希再决定是否下载, 合并按 id 取版本新的一侧且永不
//     删除 (同 v126 原则)。主载荷回到 ~400 KB, Gist 网页上恢复可读。
//     课程更新与用户数据判定解耦: 只有课程变了也会拉取并刷新界面。
//   • 拉取前快照去掉课程键: 每代省 700 KB, 三代保护第一次真正生效。
//   • 备份文件格式不变 (仍以 lessons_user 键导出/导入), 现有工具
//     make-course-pack.js / merge-restore-backup.js 全部照旧可用;
//     导入侧把课程写进 IndexedDB (replace 覆盖 / 否则按版本合并),
//     全部重置一并清空课程库。

// hsv-v30 (?v=127) — 同步: 越过 1 MB 后拉取静默失效的修复:
//   • 症状: 课程攒到 23 门左右, 同步载荷超过 1 MB, GitHub API 只返回
//     截断内容并标记 truncated; readGist 直接 JSON.parse 必然抛错, 被
//     catch 吞掉返回 null, 界面只说 "No remote data yet." —— 推送正常
//     (数据不丢), 但跨设备拉取从此形同失效, 且提示语误导。
//   • 修复: truncated 时改从 file.raw_url 取全文。关键细节: 该请求
//     不能带 Authorization 头 —— 会触发 CORS 预检, 而
//     gist.githubusercontent.com 不接受预检; raw 链接自带不可猜测的
//     sha, 本身无需鉴权。解析失败改为打印错误而非静默吞掉。
//   • 推送侧加体积预警 (>950 KB 打印 KB 数): 课程语料在长大, 这是该
//     看见的架构信号 —— 后续可考虑按文件分片或压缩课程数据。

// hsv-v29 (?v=126) — 同步: 导入课被冲的根因修复 + 快照可用性:
//   • 根因: 拉取时「远端快照没有某个键」被一律当成删除执行。内容型
//     键 (lessons_user / lesson_phrase_sel / notebook) 承载攒起来的
//     东西, 远端缺键只说明对面是旧快照 —— 一台带旧数据的设备绑进来
//     就把另一端的导入课整键抹掉 (已实际发生)。现在这三个键与 day_
//     日志同等豁免: 缺键即保留并计入回推。真删课会写出更短的数组,
//     那时键存在, 正常覆盖照旧生效。
//   • restorePrePull 修 ReferenceError: 函数体漏了 prefix = keyPrefix(),
//     v125 上一调用就抛 "prefix is not defined", 兜底保险形同虚设。
//   • 快照改留最近 3 代 (PREPULL_GENS): 单代会被下一次拉取覆盖, 等
//     发现数据不对时好快照往往已经没了; 同数据不重复入栈, 无变化的
//     轮询不会把好快照挤出去; 配额不足时逐代降级保住最新一代。
//   • 用法: SyncManager.restorePrePull() 只列各代 (时间/课程/生词本数),
//     restorePrePull(true) 回滚最新代, restorePrePull(true, 1) 指定代。
//     回滚后刷新页面并立即手动同步一次, 把正确状态推回云端。

// hsv-v28 (?v=125) — 导入校验: 句译缺失显式警告 (不再静默回退):
//   • 导入预览对缺句译的课给 ⚠ 警告 (n/N 句缺译), 并直接给两条
//     补救路: 重新复制识别提示词让 AI 重出 / 导入后「补句译」补全。
//   • 背景: 新导入课点「中文」只见词义 —— 代码路径无误, 是识别时
//     用了更新前的旧提示词, 句子没带 zh 字段; 导入器兼容旧格式
//     静默放行, 用户误以为整句译文功能没生效。兼容保留, 静默取消。
//   • 判别标志: 填空中文行标签「译文」= 句译在, 「释义」= 回退词义。

// hsv-v27 (?v=124) — 语音包共享: 分发密钥门 (由所有者控制开关):
//   • Worker (vocabpeak-tts-proxy.js 需重新部署): 环境变量 PACK_KEYS
//     填逗号分隔密钥清单即启用 —— 包下载必须带 &key=清单内密钥;
//     删密钥再 Deploy 即撤销该人资格; 清空即回到不设防。每次下载
//     记 key 前缀日志 (wrangler tail 可追溯)。403 文案中文直说原因。
//   • 私有仓库彻底封直链 (真收费闸的前提): 公开仓库的 Release 直链
//     绕得开密钥门; 把音频包发到私有仓库并给 Worker 配 GH_TOKEN
//     (fine-grained, 仅该仓库 contents:read), Worker 自动改走 GitHub
//     API 拉私有资产, 成为唯一下载通道。
//   • 客户端: 设置 → 语音 新增「语音包密钥」输入 (pref pack_key,
//     device 内随快照同步, 不进课程包); tts-pack.js 下载请求自动携带。
//     已下载到设备的语音不受密钥停用影响 (IndexedDB 本地永存)。
//   • TTS 实时合成不设门: 各设备用自己的 OpenAI key, Worker 只是
//     CORS 中转, 分享不产生所有者成本。

// hsv-v26 (?v=123) — 同步安全: 拉取前快照兜底 (记录误冲可回滚):
//   • 案例复盘: 平板离线练习 (The Power of Patience), 联网首启仍在
//     跑缓存里的旧版代码 —— init 先静默拉取、旧逻辑整档覆盖, 本机
//     记录在 v23 合并保护送达前就被冲掉 (修复代码永远晚到一个会话
//     的竞态)。day_ 日志因旧版已有豁免而幸存。
//   • 兜底保险: 每次套用远端快照前, 把 lesson_progress / lesson_mixed
//     / lesson_sess / lesson_phrase_sel / notebook / lessons_user 六键
//     现值存入本机「拉取前快照」(键名下划线开头, 不进推送快照、不被
//     拉取删除, 只留最近一代)。误冲后控制台 SyncManager.restorePrePull()
//     一键回滚, 再手动同步推回云端。
//   • 配套工具 (仓库根目录, Node 运行):
//     merge-restore-backup.js — 从 Gist 历史版本/旧备份找回记录,
//     按 v120 同源合并规则拼成可导入备份 (含生词本按词并集、用户课
//     整课找回、日志补天); check-lesson-records.js 可复核合并结果。

// hsv-v25 (?v=122) — 单课填空: 智能选题 (四五十题不必每轮全刷):
//   • 词条是课文核心词汇, 不做删减 —— 与短语精选思路相反, 解法是
//     让重复轮次自动变轻: 设置页新增「🎯 智能选题」开关, 勾上后
//     每次只抽一组 (每组题量), 与综合练习同一套优先级: 做错的 →
//     没练过的 → 最久没练的; 越练越熟, 每轮实际要练的越少。
//   • 默认规则: 本课练过 (档案有记录) 默认勾选; 第一次接触默认
//     整卷分组, 先完整过一遍。设置页显示本课档案 (练过 x/N ·
//     待强化 y) 供判断。
//   • 智能一组是子集成绩, 不刷新「历史最佳」(整卷才计, 保持可比);
//     每题作答照常进日志/练习档案/错词强化。结果页给本课进度脚注,
//     「再练一轮」按原模式重抽。
//   • 会话存档带 smart 标记 (sm), 断点恢复后完卷不会误刷历史最佳。

// hsv-v24 (?v=121) — 课文精读: 短语精选 (一课 80+ 对压到 40 以内):
//   • 精选是「标记」不是删除: pref lesson_phrase_sel 存各课保留的
//     短语 key; 匹配练习与综合短语只出精选, 浏览页保留全部 (扩展
//     条目淡显), 每行星标可手动微调, 「恢复全部」随时可逆。
//   • ✨ 本地智能精选 (不联网), 三层取齐到 40 (PHRASE_CAP 常量):
//     ① 课文原文出现的搭配全保 ② 未覆盖词条各补该词最优 1 条
//     ③ 余额按分补齐 (分值 = 原文 +3, 词内第 1/2/3 条 +2/+1/+0)。
//   • 🤖 AI 精选 (可选, 配了 Key 时显示): 按高考价值挑, 返回序号。
//   • 匹配可选「练全部」含扩展短语; 主页卡片短语分母改按精选口径;
//     恢复旧会话按全量池还原, 旧存档含未入选短语不失效。
//   • 识别提示词源头限流: 默认每词 1 条、重点词最多 2 条、全课
//     不超过 40 条, 自检清单同步 (内嵌常量与 md 两处)。

// hsv-v23 (?v=120) — 学习记录: 显示不说谎 + 同步不覆盖:
//   • 主页课程卡与课内头部显示部分进度: 徽标只认「完整完成」三
//     里程碑, 但练一半的痕迹都在练习档案/会话存档里 —— 现在显示
//     「填空练过 12/47」「短语续做 8/53」(虚线徽标), 只有真正无
//     痕迹的课才显示「未开始」。
//   • 同步合并策略 (sync.js): lesson_progress / lesson_mixed /
//     lesson_sess 从整键后写覆盖改为字段级合并 —— 进度取或/取大,
//     档案与会话逐条取时间新的一侧; 远端旧快照没有这些键时本地
//     保留不删; 并集超出远端即安排回推 (同 day_ 键机制)。离线
//     练习记录从此不会被另一台设备的快照抹掉。
//   • 背景: 平板离线练过的课显示「未开始」—— 旧版部分完成不留
//     痕迹 + 整档覆盖双重原因, 本版两头堵住。

// hsv-v22 (?v=119) — 课文精读: 会话续做 + 组间跳转 + 补句译 + 图标:
//   • 填空/短语匹配会话按课持久化 (pref lesson_sess): 关掉应用再
//     回来, 设置页出「继续上次」+ 各组进度芯片, 可整体续做也可点
//     组直跳; 整卷/全部配平自动清档, 重新开始覆盖旧档。
//   • 组间自由切换: 题目页与匹配页顶部加组号芯片 (含各组已答数),
//     填空组首按 ← 可回上一组末题; 匹配已配平的对跳组后不重做,
//     最后一组配平但前面有欠账时自动带回未完成组。
//   • 新增「补句译」(听读页, 仅缺句译的导入课显示): 配了 AI Key
//     (DeepSeek/豆包国内直连) 一键在线翻译; 没配则复制提示词发给
//     任意 AI 再把 JSON 粘回, 译文并入用户课并随快照同步。
//   • 导航/返回按钮换 2.6px 粗描边 SVG 图标 (字符箭头太细);
//     返回按钮 40px 主色描边; 选项按钮加粗并与页面同宽对齐。
//   • 匹配错过数按组统计 (原为全程累计误标本组)。

// hsv-v21 (?v=118) — 课文精读: 分组练习 + 综合练习 + 答错自动强化:
//   • 「中文」开关改显示整句译文 (词义在作答反馈里已给出); 两篇
//     内置课 19 句全部补齐句译, 导入 schema 与识别提示词改为逐句
//     zh, 段译由句译自动拼接; 旧课无句译时回退显示词义。
//   • 选对 1 秒后自动进下一题 (令牌+位置双校验, 手动切题即作废);
//     选错自动静默入生词本并把该词拉回「到期」(DB.flagQuizMistake),
//     此后按遗忘曲线 1/3/7/14/30/60 天强化复习。
//   • 填空/短语匹配按「每组题量」分组 (设置 → 学习, 默认 30, 可选
//     不分组), 每组小结可休息可续做; 每题作答即刻落日志与档案,
//     中途停不白做, 历史最佳仍需整卷答完才刷新。
//   • 新增跨全部课程的综合练习 (主页卡片): 智能选题 —— 上次做错的
//     → 没练过的 → 最久没练的; 练习档案存 pref lesson_mixed,
//     单课与综合共写, 删除导入课时按课 ID 前缀清理。
//   • 上下题导航按钮加大加色 (52x40 主色描边, 下一题实心填充)。
//   • Bug: 词边界匹配 (findWordStart) 取代裸 indexOf —— 修复 "run"
//     命中 "runners"、撇号转义破坏定位导致的挖空/高亮错位; 快捷键
//     门控改按 clozeState 判定 (综合练习页原先完全失效)。

// hsv-v20 (?v=117) — 语音: 语速滑块贯通音频包与神经语音:
//   • TTSPack.playWord 新增可选 rate 参数; 包 clip 与神经语音的
//     Audio 均应用 playbackRate + preservesPitch (变速不变调),
//     范围钳制 0.5-2。clip 仍按自然语速生成, 慢速跟读由播放端
//     实现 —— 不生成慢速版包 (省包体/合成费, 速度连续可调)。
//   • app.js speak() 将有效语速传入包播放; 三级引擎语速口径统一。

// hsv-v19 (?v=116) — 课文精读: 导入校验放行撇号:
//   • 词条 surface/lemma 的特殊字符校验从 [&<>"'] 收窄为 [&<>"]:
//     撇号是合法英文 (teenagers' / runner's / don't), 全链路 esc()
//     转义后无注入风险, 原规则误杀所有格与缩写形式。
//   • 提示词无需改动 —— 让 AI 去掉撇号反而会污染语料。

// hsv-v18 (?v=115) — 课文精读: 课程列表紧凑布局:
//   • 卡片改行式: 内边距/字号收紧, 中文标题+词数+进度徽标合并
//     一行, 长标题省略号截断; 列表间距 12->8。
//   • 桌面端 (>=769px) 列表改两列网格 (max-width 860), 四课高度
//     约为原布局三分之一; 移动端保持单列。

// hsv-v17 (?v=114) — 课文精读: 段级中文译文:
//   • 段落数据新增可选 zh 字段, 两篇内置课 7 段译文全部就位。
//   • 课文页每段「译」按钮切换该段译文显隐, 工具栏「译文」全局
//     开关一键全显/全隐; 默认隐藏 (先读英文, 卡住再看译)。
//   • 导入 schema 兼容扩展: 段落对象可带 zh; 识别提示词 (内嵌
//     常量与 docs 文档) 同步要求 AI 产出整段翻译。

// hsv-v16 (?v=113) — 课文精读: 修复「复制识别提示词」:
//   • 提示词全文内嵌 lessons.js 常量, 关键路径不再 fetch 线上
//     docs 文件 (未部署即 404), 也不再受 await 后用户手势过期影响。
//   • 复制改为同步 execCommand 优先 + clipboard API 兜底; 双路
//     失败时弹层内展示全文并自动全选, 手动 Ctrl+C。
//   • docs/lesson-import-prompt.md 移出预缓存 (仅作仓库文档)。

// hsv-v15 (?v=112) — 课文精读: 课内切换课文:
//   • 课内页标题变为下拉入口 (标题+▾): 展开全部课程菜单, 点选
//     直接切课并保持当前学习步骤 (课文/填空/短语); 当前课高亮。
//   • 点菜单外收起, Esc 收起; 返回按钮加「全部课文」提示。

// hsv-v14 (?v=111) — 课文精读: 键盘快捷键 + 匹配乱序修正:
//   • 填空题目页快捷键 (桌面): ←/→ 切换题目、1-4 选择选项 (选项带
//     序号角标)、回车下一题、Esc 关闭弹层; 拼写输入框聚焦时不拦截。
//   • 短语匹配中文列改用 Sattolo 错位排列 (零不动点) —— 原普通洗牌
//     平均留 1 个位置对齐, 首行 20% 概率直接命中, 观感如未打乱;
//     收尾轮只剩 1 对时并入上一轮, 消除必然对齐。

// hsv-v13 (?v=110) — 课文精读: 应用内导入课文 (Windows 端粘贴):
//   • 课程列表新增「导入课文」: 复制识别提示词 → 粘贴 AI 输出的
//     JSON → 规范化(全角标点/弯引号/围栏剥离) → 校验报告 → 预览
//     确认入库。词-句关联与全部 ID 由导入器自动生成。
//   • 导入课存 hsv_{pid}_lessons_user, 随整档快照同步到平板;
//     内置课只读, 导入课卡片可删除(进度记录一并清除)。
//   • docs/lesson-import-prompt.md 入预缓存, 供应用内一键复制。

// hsv-v12 (?v=109) — 课文精读: 填空页体验改进 (实测反馈):
//   • 填空支持上一题/下一题自由导航, 可跳过可回看; 已答题回显
//     选项着色与反馈; 「交卷」出结果, 未答完不刷新最佳成绩且可
//     一键回到未作答题继续。
//   • 「中文」开关控制释义提示 (两种模式统一), 偏好持久化。
//   • 填空句可整句朗读 (未答时即听力填空练法); 课文页每段新增
//     整段播放按钮。

// hsv-v11 (?v=108) — 课文精读模块 (Lessons):
//   • 新增 lessons-data.js (两课语料: 短文按句切分 + 63 个蓝色词条
//     含原型/词形/释义/短语)、lessons.js (听读/点词/填空/短语四步)、
//     lessons.css，三者全部纳入预缓存。
//   • 导航新增「课文」tab；app.js 启动时初始化 Lessons，切 tab 停播。
//   • wordlist 导出与覆盖率统计追加课文语料条目（含整句），配合
//     音频包在无英文系统语音的平板上离线整篇朗读。

// v12 — fixes PWA install on mobile:
//   • v11: removed phantom files (dictionary.js, vocab.js, stories.js,
//     i18n.js) that were breaking cache.addAll().
//   • v12: added maskable icon entries for proper Android webapk build.
//     The previous icons were JPEG-in-PNG files (wrong MIME and wrong
//     dimensions), which made Android silently fail the install-to-
//     launcher step after reporting "installed successfully".
//   • Resilient install: individual cache.put calls so any single missing
//     file is logged as a warning, not a fatal error.
//   • Network-first for local assets (picks up deploys without a hard reload).
// v15 — cache-busting version strings on asset URLs:
//   • index.html now references style.css?v=15, app.js?v=15, etc.
//   • Offline fallback uses { ignoreSearch: true } so a versioned request
//     like style.css?v=15 still matches the plain style.css entry cached
//     at install time. This keeps the app working offline across deploys.

// v94 — audio pack: diagnostic logging on the playback path
//   (tagged "[pack]", visible in the debug panel Log tab).

// v93 — audio pack playback:
//   • speak() now plays English words from the downloaded pack when a
//     clip exists — no key, proxy, or network for covered words —
//     falling back to the neural and then the device voice otherwise.
//   • each play picks a random voice from the chosen set, so a word
//     sounds different on repeat during autoplay.
//   • removing a notebook word also deletes its pack audio.

// v92 — audio pack: word limit and a more compact Voice panel:
//   • a "Words/build" field caps how many words each cloud build
//     generates; it is written into the exported word list and the
//     generator reads it from a "# limit:" header.
//   • Settings → Voice is tightened: two-column auto-pronounce, side
//     by side pack buttons, shorter help text.

// v91 — audio pack: voice picker, coverage, word-list export:
//   • Settings → Voice gains voice checkboxes, a coverage line
//     (how many words still lack pronunciation), and an Export word
//     list button that writes wordlist.txt with the chosen voices.
//   • the pack generator reads voices from a "# voices:" header in
//     the word list, so voices are chosen in the app, not source.

// v90 — pre-generated pronunciation pack:
//   • new module tts-pack.js: downloads a bundled pack of word audio
//     into a dedicated, never-evicted IndexedDB store ('hsv-tts-pack').
//   • the pack is fetched through the existing Cloudflare Worker,
//     which now also relays the GitHub Release asset (Release assets
//     send no CORS header, so a direct browser fetch is blocked).
//   • Settings → Voice gains a "Download audio pack" button.

// v89 — stop syncing the OpenAI key:
//   • the OpenAI TTS key is a credential and is now excluded
//     from the Gist sync payload (like the AI provider key), so
//     it is never written to GitHub. Removes a key-exposure path.

// v88 — honest neural voice test:
//   • the Test button now uses a unique sentence each run so
//     the proxy edge cache can't serve a stale clip — a passing
//     test now genuinely means the OpenAI key works.

// v87 — OpenAI key sanitization:
//   • strip non-ASCII characters (zero-width spaces, smart
//     quotes, full-width letters) from the key before it is put
//     in the Authorization header — fixes the fetch() error
//     'String contains non ISO-8859-1 code point'.

// v86 — bilingual voice routing:
//   • Chinese text always uses the device's native Chinese
//     voice; the OpenAI neural voice is reserved for English.

// v85 — neural TTS via CORS proxy:
//   • OpenAI blocks direct browser calls; TTS requests now go
//     through a user-supplied proxy URL (a Cloudflare Worker).
//   • new 'TTS proxy URL' field in Settings → Voice.

// v84 — neural TTS debug output:
//   • [tts] console logs for voice resolution, HTTP status, and
//     byte size (auto-captured by the debug panel log).
//   • Test button shows a visible status line: voice + KB size.

// v83 — neural TTS diagnostics:
//   • 'Test neural voice' now reports the real outcome (works,
//     or the specific error) instead of silently downgrading.
//   • a neural failure during playback shows a one-time toast so
//     a silent fallback no longer looks like 'the switch does nothing'.

// v82 — neural TTS reliability:
//   • synthesised clips persist in IndexedDB — each text is
//     fetched from OpenAI at most once per device, then reused
//     across reloads and offline.
//   • transient failures (429 / network) retried with backoff
//     before falling back, fixing the mixed-voice autoplay.

// v81 — settings redesign:
//   • Settings split into 5 tabs (General / Voice / AI / Sync /
//     Data) so it no longer scrolls as one long page.

// v80 — multi-user:
//   • per-install PROFILE_ID (no data / Gist collision between
//     users); first run asks for a display name.
//   • non-owner installs see only a demo subset of Expressions;
//     the Ref tab stays shared in full.

// v79 — neural TTS:
//   • optional OpenAI gpt-4o-mini-tts voice engine for far less
//     robotic sentence playback; device voice remains the offline
//     fallback. Settings → Voice → Voice engine.

// v78 — batch paste-back fix:
//   • enriched entries now carry an INPUT field echoing the original
//     word, so an inflected word ('squeezed') updates its own row
//     instead of leaving an orphan when the AI returns the lemma.
//   • wider irregular-verb / Latin-plural lemma table.

// v95 — fix \"app stuck on an old version\":
//   • the network-first fetch handler now passes { cache: 'no-cache' }
//     so a request really goes to the server instead of being satisfied
//     by the browser / CDN HTTP cache. GitHub Pages sends a max-age, so
//     plain fetch(e.request) could return a stale document that still
//     referenced the previous ?v= assets — the app then loaded an old
//     build even though a new one was deployed.
//   • index.html registers the SW with updateViaCache:'none' so the
//     worker script itself is never served stale either.

// v96 — redeploy of the audio-pack Range UI (app.js / index.html / db.js)
//        after an older copy was accidentally republished; cache bumped so
//        the corrected files refresh cleanly on every device.

// v107 — batch-2 fixes:
//   • sync: local-only day logs are no longer deleted by whole-snapshot
//     pulls (day_ keys are add-only in the merge; the union is pushed
//     back after a pull that preserved any);
//   • unbiased Fisher-Yates shuffles for quiz/drill options (was the
//     biased sort(random) pattern in my-words + vocab-drill);
//   • data-changed event renamed emp:datachanged → hsv:datachanged;
//   • import button reduced to a single listener; backup filename is
//     now vocabpeak-backup-*.json.

// v106 — batch-1 fixes (see repo notes):
//   • enrichment merge no longer wipes SRS state / builtin metadata;
//   • AI paste-back orphans no longer inflate the daily new-word count;
//   • REGISTER whitelisted at import and render (HTML-injection fix);
//   • cloze result colors follow the light/dark theme variables;
//   • group-size default unified at 50; SRS review refreshes the counter;
//   • EMPro cross-app residue removed (expr_ bare-key migration,
//     sync-test.html emp_sync_* keys retargeted to hsv_sync_*).

// 缓存名与 EMPro 隔离：Cache Storage 也是按 origin 共享的，两个应用
// 的 CACHE_NAME 必须不同，否则会互相删除对方的缓存。
const CACHE_NAME = 'hsv-v64';
const ASSETS = [
    './',
    './index.html',
    './manifest.json',
    './style.css',
    './expressions-coach.css',
    './config.js',
    './dictionary.js',
    './lexicon-3500.js',
    './vocab-hs-data.js',
    './lessons-data.js',
    './stories.js',
    './lessons.js',
    './lessons.css',
    './db.js',
    './ai-engine.js',
    './my-words.js',
    './daily.js',
    './daily.css',
    './book.js',
    './book.css',
    './book-3500.js',
    './enrich.js',
    './enrich-3500.js',
    './cloze.js',
    './writing-lab.js',
    './vocab-drill.js',
    './reader.js',
    './speaking-coach.js',
    './expressions-data.js',
    './expressions-coach.js',
    './sentence.js',
    './sentence-drill.js',
    './sync.js',
    './tts-pack.js',
    './audio-export.js',
    './course-feed.js',
    './setup-link.js',
    './app.js',
    './debug-panel.js',
    './icon-192.png',
    './icon-512.png',
    './icon-maskable-192.png',
    './icon-maskable-512.png'
];

// Install — cache assets individually so a single failure doesn't kill install.
// This is essential for PWA installability: if install fails, the SW never
// activates, and Chrome on Android won't offer the "Install" prompt.
self.addEventListener('install', (e) => {
    e.waitUntil((async () => {
        const cache = await caches.open(CACHE_NAME);
        await Promise.all(ASSETS.map(async (url) => {
            try {
                const resp = await fetch(url, { cache: 'reload' });
                if (resp && resp.ok) {
                    await cache.put(url, resp);
                } else {
                    console.warn('[SW] Skipped (bad response):', url, resp && resp.status);
                }
            } catch (err) {
                console.warn('[SW] Skipped (fetch failed):', url, err && err.message);
            }
        }));
    })());
    self.skipWaiting();
});

// Activate — clean old caches, take control immediately
self.addEventListener('activate', (e) => {
    e.waitUntil((async () => {
        const names = await caches.keys();
        // v137 修复 (同源隔离): 只清理自家 hsv- 前缀的旧版缓存。
        // 原来删"所有不等于 CACHE_NAME 的缓存", 会把同源 EMPro 的
        // SW 缓存 (emp-vNN) 整个删光 —— 两个应用每次发版互相清对方,
        // EMPro 侧的 sw.js 也要做同样的前缀过滤 (单独去改那个仓库)。
        await Promise.all(names
            .filter(n => n.startsWith('hsv-') && n !== CACHE_NAME)
            .map(n => caches.delete(n)));
        await self.clients.claim();
    })());
});

// Fetch — network-first for local GETs, fall back to cache when offline.
// Cross-origin requests (API providers, GitHub Gist, Google Fonts, Google TTS)
// pass straight through — never cached, never intercepted.
self.addEventListener('fetch', (e) => {
    const url = new URL(e.request.url);

    // Cross-origin: pass through untouched
    if (url.hostname !== location.hostname) {
        return;  // let browser handle it
    }

    // Any non-GET (or sync file): never cache
    if (e.request.method !== 'GET' || url.pathname.includes('hsv-sync')) {
        e.respondWith(fetch(e.request));
        return;
    }

    // v148: 带 t= 时间戳的请求 (课程订阅、AI 短文的 manifest 与文件) 要的
    // 就是最新内容: 只走网络, 不入缓存, 离线时直接失败。此前离线回退会用
    // ignoreSearch 交回最老的一份缓存 manifest, 短文模块据此把新篇目当成
    // 已下架删掉; 每次检查还会往缓存里多塞一条。
    if (url.searchParams.has('t')) {
        e.respondWith(fetch(e.request).catch(() => new Response('Offline', { status: 504 })));
        return;
    }

    // Local GETs: network-first, fall back to cache when offline.
    // { cache: 'no-cache' } forces the browser to revalidate with the
    // server instead of returning a stale HTTP-cached copy. This is the
    // fix for \"a new deploy never shows up\": without it, network-first
    // could still hand back an old document from the CDN/browser cache.
    e.respondWith((async () => {
        try {
            const fresh = await fetch(e.request, { cache: 'no-cache' });
            if (fresh && fresh.ok && fresh.type !== 'opaque') {
                const cache = await caches.open(CACHE_NAME);
                cache.put(e.request, fresh.clone()).catch(() => {});
            }
            return fresh;
        } catch {
            // Offline fallback: ignore ?v=N query strings so a request for
            // style.css?v=15 still matches the plain style.css entry cached
            // at install time. Without ignoreSearch we'd miss every asset
            // after the first cache-bust and break offline mode.
            const cached = await caches.match(e.request, { ignoreSearch: true });
            if (cached) return cached;
            if (e.request.destination === 'document') {
                return (await caches.match('./index.html')) || new Response('Offline', { status: 504 });
            }
            return new Response('Offline', { status: 504 });
        }
    })());
});

// Support a manual "activate new SW" message from the page
self.addEventListener('message', (e) => {
    if (e.data === 'SKIP_WAITING') self.skipWaiting();
});
