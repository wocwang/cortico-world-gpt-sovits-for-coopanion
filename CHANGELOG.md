# Changelog

## 0.19.1

- **Breeze Blue 适配 Breeze TTS 2.6（轻量）**：
  - Breeze Blue 下模型改为原生下拉：自动（留空，由服务商选择）/ `breeze-tts-2`（仅中/英）/ `breeze-tts-2.6`（仅中/英）/ `breeze-tts-2-multilingual`，并配专属提示；留空仍由服务端按账号自动选模型（实测默认走 Breeze TTS 2），不改变既有默认行为。不再使用 datalist，避免浏览器自动填充与候选下拉叠成两层；模型与集群文本输入框也关闭 `autocomplete`。
  - `breeze-tts-2` / `breeze-tts-2.6` 仅支持 `zh` / `en`：显式选这两个模型又传其它语种时，发请求前直接报错并提示改用 `breeze-tts-2-multilingual`；服务端返回 422 时附带同样的模型/语种排查提示。
  - Breeze Blue 的语速映射到 `voice_settings.speed`（夹取 0.5–2.0，1 倍默认不发）；`instructions` 发送方式不变。
  - 配置页 `cloudModel` 说明与 README 同步，`describe.json` 重新生成。
  - 单测：模型候选常量、语速映射与夹取、2.6 语种校验与多语种放行、422 提示。

## 0.19.0

- **SoftVoice 语音语言扩到 10 种（对齐上游 0.5.9）**：
  - worker `LANG_MAP` 与 `/v1/audio/speech` 校验扩为 zh/en/ja/ko/de/fr/es/it/ru/pt；`complete_native_piece` 按语言补句末标点（中/日保持既有「。」规则，其余语言补「.」并处理收尾引号/括号）。
  - TS `SoftvoiceLang` 扩为 10 种；显式 10 种语言原样透传；`auto` 保留假名→ja、汉字→zh、拉丁→en、其余→zh，韩文由拒绝改为 `ko`；`yue` 仍拒绝并提示支持列表。
  - 分句：中文/日文保持 32/24 字符规则不变；空格分词语言走新增 `splitSoftvoiceWords`（60/40 词边界，不拆单词）。
  - 配置页 `textLang` 下拉按引擎过滤（SoftVoice 显示 10 种、PyTorch/gsv.cpp 保持原列表、云端取并集）；PyTorch/gsv.cpp 选中 de 等 6 种仅 SoftVoice 语言会在面板告警并在 `sovits_speak` / HTTP `/tts` 合成前明确拒绝。
  - `sovits_speak` 的 `lang` enum/说明、环境提示词语言词条、i18n 文案与 README 同步；`describe.json` 重新生成。
  - 单测：保留日语/auto 规则，新增 10 语言透传、韩文 auto、yue 拒绝、60/40 词边界分段与显式德语分片用例。
- **翻译层扩到 10 语言（仅 SoftVoice 可选新增语言）**：
  - `translate.ts` 目标语言扩为 en/ja/ko/de/fr/es/it/ru/pt（中文直接照读不翻译），日志措辞去 GPT-SoVITS 限定；`prepareSpeechText` 支持 10 种语音语言对应目标、译文缓存按「目标语言+原文」LRU 最多 200 条、改翻译配置时清空。
  - 拉丁语系（en/de/fr/es/it/pt）纯拉丁原文默认视为已是目标语言、不重复翻译；西里尔原文识别为 ru；未配置翻译模型或失败时按原文语言回退送入引擎（不支持的源语言用 auto），避免外语嗓音硬读原文；回执与 `lastSpoken` 使用实际朗读语言与翻译状态。
  - 10 语言仍严格限定 SoftVoice：云端下拉与校验同步收紧，PyTorch / gsv.cpp / 云端选择 de 等 6 种仅 SoftVoice 语言时面板告警并在 `sovits_speak` / HTTP `/tts` 合成前拒绝；`AUTO_TRANSLATE` 提示词、`textLang` 文案与 README 同步。
  - 新增 `tests/translation.test.ts` 与 SoftVoice 回退/云端拒绝用例。
- **推理设备显式选择（PyTorch / gsv.cpp / SoftVoice）**：
  - SoftVoice：worker 新增 `--list-devices`（不加载模型，输出设备 JSON），`/health` 同步返回 `devices` / `deviceType`；TS 新增 `listSoftvoiceDevices(Sync)` 与 `parseSoftvoiceDeviceList`；配置新增 `softvoiceDevice`，传入 worker `--device`（找不到/重名明确报错）；面板新增推理设备下拉并回显实际设备；改设备自动重载 worker。
  - PyTorch：配置新增 `torchDevice`（留空自动）；CUDA 档设 `CUDA_VISIBLE_DEVICES`，ROCm 档显式索引覆盖按 gfx 自动匹配并设 `HIP_VISIBLE_DEVICES`；新增 `parseNvidiaSmiList` / `listNvidiaDevicesSync` 与 HIP 探针缓存设备表；面板列可选 GPU 并回显当前设备，CPU 档不适用。
  - gsv.cpp：核实上游 `gsv_server` 支持 `--list-devices` 与 `--device vulkan:N`；`gsvCppDevice` 扩展为 `vulkan`（自动）/ `vulkan:N` / `cpu`，配置页与主面板动态列出设备并回显实际启动设备（外部服务显示「外部服务」）；非法索引由 gsv_server 明确报错不回退。
  - 配置 schema / i18n / README 同步，新增设备解析、环境变量、面板选择与回显单测。
- **起声同步升级为设备真实首帧回调（所有本地引擎）**：
  - 核实随包 audify 1.10.1 / RtAudio：`openStream` 第 8 参数 `frameOutputCallback` 在队列里的音频帧被输出回调消费时触发（空队列静音帧不触发），据此接入。
  - `player.ts` 新增逐帧等待队列 `frameWaiters` 与 `hasFramePlayback`；`write` / `flush` 支持可选首帧回调（FIFO 对齐，含开流探测帧占位与不足一帧的尾巴）；`close` 清空等待队列。
  - `world.ts playLine`：RtAudio 路径优先等真实首帧回调再放行 `sovits_speak` 与气泡，保留安全兜底超时；系统播放器、云端与不支持逐帧回调的播放器回退原队列估算；`hush` 立即放行等待。
  - 新增 Player 伪 RtAudio 首帧时序/尾巴 flush 单测，以及 World 真首帧等待与 hush 打断单测。
- **低功耗休眠增强（低内存自动休眠）**：
  - 新增配置 `lowMemorySleepMiB`（MiB，默认 0 关闭）：World 每 15 秒检查可用内存，低于阈值且当前本地服务（PyTorch / gsv.cpp / SoftVoice）已就绪、队列/当前句为空时，复用现有 `sleep()` 停服释放资源，下一句按需拉起。
  - 休眠原因区分 `idle` / `low-memory`：日志写明可用内存与阈值；环境提示词状态与面板灯提示显示「已休眠（可用内存低）」；唤醒时清除原因；`idleMinutes` 语义不变，云端/未启用/忙碌/安装维护中不触发。
  - 配置 schema / i18n / README 同步；新增低内存触发、阈值 0/云端/忙碌不触发、PyTorch 本地服务同样生效与唤醒清除原因单测。
- **统一播放策略（auto / 优先连续 / 优先开口）**：
  - 新增配置 `playbackMode`（`auto` / `continuous` / `early`，默认 `auto`）及下拉选项：`auto` 沿用各引擎默认（PyTorch 自适应预缓冲、gsv.cpp 800ms、SoftVoice 零预缓冲）；`continuous` 流式引擎先攒缓冲再开播（SoftVoice 约 800ms、gsv.cpp 至少 800ms、PyTorch 按历史时长尽力攒一段，无样本兜底 1000ms）；`early` 三引擎门槛归零、首块即播。
  - 整句返回场景（云端、PyTorch 关闭流式/ROCm、系统播放器）自动等同整句缓冲，配置项说明已标注策略不生效；保留现有 `playbackLead` / `gsvLeadMs` 作为底层参数；不改变首声等待逻辑。
  - `configOptions` / `panelOptionsFor` / i18n / README 同步，新增三引擎门槛映射单测。
- **诊断包导出 + 环境提示词语言说明**：
  - 面板新增跨引擎「诊断包」区与「导出诊断包」按钮（`diagExport`）：导出脱敏 JSON 到 `dataDir/diagnostics/voice-diagnostics-<时间>.json`，含平台/版本、GPU 与设备、各引擎状态/报告（PyTorch / gsv.cpp / SoftVoice / 云端非敏感项）、SoftVoice 运行时版本与校验缓存状态、RTF 统计及最近日志消息（`tapLogger` 仅记录消息文本）；不含密钥、令牌、聊天原文与音频。
  - 新增 `languageStatusLine` 与模板变量 `{{sovits.languageStatus}}`（`ENV_PROMPT.md` / `ENV_PROMPT.en.md`），并附加到 `sovits_speak` 工具描述：按当前引擎（SoftVoice 10 种 / PyTorch 与 gsv.cpp base / 云端视厂商 / 未启用）说明实际支持的语音语言、当前目标语言、翻译模型是否就绪及失败回退行为；`describe.json` 重新生成。
  - 不做自动更新检查、不自动提交 Issue；新增诊断脱敏与语言说明单测。
- **真机调试修正**：
  - 空格分词语言分段改为按 Unicode 码点计数与切分，超长连续文本在 emoji 边界不再切断代理对（避免 worker UTF-8 编码失败）；补单测。
  - 修正环境提示词里云端引擎的语言范围说明：云端同 PyTorch / gsv.cpp 保持 auto/zh/yue/en/ja（及单句 ko），de/fr/es/it/ru/pt 仅 SoftVoice 可用；补单测。
  - gsv.cpp 面板「设备」状态标签在自动模式下回显实际选中的 GPU（gsv.cpp 规则为第一个 Vulkan 设备，显示为「自动 · GPU 0 · 设备名」），不再只显示「Vulkan（自动）」；外部已有服务仍显示「外部服务」；补解析与面板单测。

## 0.18.1

- **云端 Breeze Blue 支持表演指令（`instructions`）**：
  - 「音色」页云端分组新增「表演指令（Breeze Blue）」多行输入框，保存为 `cloudInstructions`，仅在 Breeze Blue 下显示并作为 `instructions` 字段发送（去掉首尾空白，留空不发）；其它云端厂商与本地引擎忽略该字段。
  - `sovits_speak` 新增可选 `instruction` 参数（最多 1000 字），云端 Breeze 生效时工具描述会提示用法；逐句传入时覆盖面板默认，留空回退面板默认。面板试听与 HTTP 本地语音接口沿用面板默认指令。
  - 配置 schema、中英文案与 `describe.json` 同步更新；新增单测覆盖 Breeze 发送 / 其它厂商忽略 / 面板默认与逐句覆盖 / 留空回退 / `setCloudField` 回显。

## 0.18.0

- **Cortico 0.3.0 / CooLink 预防性对齐（不影响现有 0.2.x 功能）**：
  - **CooLink 共存提示词隔离**：中英文环境提示词与 `sovits_speak` 工具描述把「先 `sovits_speak`、紧跟 `pet_say`」限定为电脑端；手机上的 CooLink（`phone_say` / `phone_ask`）或在其他身体/渠道上说的话不要调用 `sovits_speak`，也不要为了配套额外调用 `pet_say`，避免在电脑外放或在两边重复说一遍。README 补「和手机 CooLink 一起用」说明与未来跨端音频方案。
  - **可选接入 Cortico 0.3.0 `host.refreshPrefix?()`**：当 `textLang` / `promptLanguage` / 自动翻译、引擎与本地后端、`shareAudio` / `channelVoice` / `qqbotVoice`、`emotionAuto` 与情绪清单、音色、云端配置等工具/环境提示词依赖变化时，低频请求宿主重建系统前缀；引擎可用性变化、闲置休眠与手动停止、`setEngine` / 云端密钥与字段 / 音色与情绪增删改等入口也即时同步；保留原有 `gpt-sovits.*` piggyback 事件作为旧宿主兜底。0.2.x 宿主没有 `refreshPrefix` 时自动跳过；调用不等待、不抛错（满足 0.3.0「工具 handler 内不要等它返回」）。
  - **密钥前置化**：`package.json` 的 `cortico.secrets` 声明 `CORTICO_SECRET_KEY`；`definition.ts` 传入 `ctx.storeSecret`；云端主密钥优先通过 `ctx.secret` / `ctx.storeSecret` 存取，不再主动改写部署 `.env`（仅保留旧 `.env` 读取迁移与脚本/旧集成的追加兜底）；`ctx.secret` 抛错（Link 未声明动态变量名）时按未设置处理并只告警一次，不再冒泡到合成调用。
  - **用 `host.coreApi()` 取代直接读写 Core 文件**：`qqGuide` / `writeQqVoice` 在 3.0 宿主走公开 `GET/POST /api/config`（QQ 语音组 `world:qqbot-voice`），没有 `coreApi` 的旧宿主仍走原 `botDir/config.json` 路径；`playbackLead` 增内部标记 `playbackLeadSet`，3.0 宿主不再读 Core 的 `config.json` 判断是否显式设过，旧宿主行为不变。
  - **静态声明与配置解耦**：环境提示词固定入口 `src/ENV_PROMPT.tpl.md`（`{{sovits.prompt}}`），`envPromptVars()` 按当前 `promptLanguage` 读取并渲染 `ENV_PROMPT.md` / `ENV_PROMPT.en.md` 代入；`promptDocs[].path` 不再随运行配置变化，Link 声明按默认配置生成也能正确切换提示词语言（原两份正文文件与部署覆盖机制不变）。
  - **关机核验**：实现 `shutdownVerification()`（3.0 Link 的 `checks` hook）：`stop()` 缓存本机推理服务与 HTTP 语音接口的停止快照，按语言返回 `verified-ended` / `still-live` 检查；外部已有推理服务保持原样并说明。
  - **工具自描述对齐**：抽出 `speakToolDescription()` 供 `tools()` 与 `describe` 共用，默认配置下 `sovits_speak` 描述与 `describe.json` 一致，消除 `check:extension` 的默认描述差异 warning；`promptDocs.vars` 补齐 `sovits.qqbot` / `sovits.prompt`。
  - 暂不添加 `cortico.link`，暂不把自绘配置页重复暴露到 `webUi().config`（3.0 Link 下仍经已有面板 `invoke` 取配置与动态选项）；本机端口（HTTP 9880 / RVC 9881 / 唱歌 9882 等）语义保持不变。
  - 新增 `tests/cortico-030.test.ts`、`tests/prefix-refresh.test.ts` 与 `tests/secret-store.test.ts` 用例；`pnpm typecheck`、`pnpm test`、`pnpm build`、`pnpm check:audio`、`describe:extension` / `check:extension` 通过。

## 0.17.7

- **云端音色拉取不再按语种过滤，按「音色名」直接搜索命中**：
  - 去掉拉取清单时的语种参数与本地语种过滤（不再发送 Breeze `language_code`，也不再按台词语种筛掉音色）。实测选粤语时 `language_code=yue` 会被 Breeze 以 HTTP 400 拒绝（只接受 ISO 639-1 两字母代码），而云端音色的发音语种本来就由音色自身决定；云端卡里「当前语种 / 拉取会按语种过滤」的提示一并移除。
  - Breeze Blue 调整拉取策略（实测目录共 14,148 条默认音色，全量翻页 142 页会超时/等很久）：
    - 填了音色名：只请求 `search=音色名` 的第一页直接命中（实测搜「满满」约 1.2 秒返回，第一条就是自建音色「满满」，`has_more=false`），且只发 1 次请求。
    - 没填音色名：翻完所有用户自建音色（`voice_type=personal`，通常几条）+ 默认目录第一页 100 条（`voice_type=default`），自建音色仍排最前。
  - 其它厂商保持一次拉取全量 + 本地按名称/id 过滤，不再按语种过滤。
  - 面板「关键词」统一改名为「音色名」，占位与说明文案同步更新（输入即时筛选当前清单；拉取时作为音色名搜索）。
  - 更新单测：Breeze 服务端 search 命中与 URL（无 `language_code`、不翻页）、自建翻页 + 默认目录只取首页、粤语台词语种拉取不受影响等。

## 0.17.6

- **云端音色清单去上限、自建音色优先、关键词即时筛选**：
  - 去掉所有 50 / 200 条截断：`parseVoiceList` 默认不再限条数，`fetchCloudVoices` 不再 `slice(0, 50)`，`world` 的拉取合并、`setCloudVoices`、`useCloudVoice` 也全部保留完整清单（Azure 几百个默认音色、Breeze 大量目录音色不会被截断）。
  - Breeze Blue 自动翻页：按 `page_size=100` 依次请求 `page=1..n`，直到 `has_more` 为 false（带防死循环上限），不再只拿第一页。
  - 用户自建音色排最前：解析 Breeze `voice_type=personal`、ElevenLabs `category=cloned/generated/professional` 以及通用 `personal/is_custom/custom` 标记，拉取与合并后稳定把自建音色排到清单最前；面板清单与下拉用「（自建）」标记，配置保留 `personal/language/official` 字段。
  - 关键词真正生效：拉取时非服务端搜索厂商在本地按名称/id 过滤，Breeze 继续传服务端 `search`；面板输入框改为**即时**按名称/id 筛选当前清单（不区分大小写），显示「筛选后 x / y 条」与无匹配提示，无需再点拉取；切换厂商时清空关键词。
  - 同步更新中英文案与单测（Breeze 翻页与自建优先、ElevenLabs 分类、137 条不截断、本地关键词过滤、面板即时筛选、world 合并去截断等）。

## 0.17.5

- **修复「出口变声（RVC）」启用勾选与保存按钮耦合**：
  - 「启用出口变声」勾选/取消现在即时保存生效，不再需要点「一键写入」，也不会再出现关不掉的情况；保存失败会还原勾选并给出错误提示。
  - 原「一键写入」改为「保存参数」：只把端点、超时、变调、索引率写进**本插件**的出口变声配置（`worlds.gpt-sovits.rvc`），不改动启用状态，也不会写入 RVC 插件自己的配置；卡片新增说明文字讲清写入目标与启用/停用的分工。

## 0.17.4

- **插件市场搜索与简介优化**：npm `keywords` 增加「语音」「云端语音」「声音」「说话」，让插件市场里搜索这些词都能命中；中文 / 英文简介做了精简（约缩短一半），补上「让角色开口说话」「多种声音」的描述，保留原 GPTSovits 续作与迁移提示、本地/云端双引擎、NVIDIA/AMD/CPU 与预设音色等关键信息。

## 0.17.3

- **下载来源测速择优 + macOS 整包接入 ModelScope 国内源**：
  - `fetchVerified` 下载来源选择升级为完整测速判断器（运行时整包、分片、gsv.cpp、SoftVoice 各包与安装器共用）：
    - 抽样：每个来源最多读 2 MiB、首字节后至少观察 1.5 秒（满 64 KiB 即可收尾）、总超时 6 秒；速率只按首字节之后的字节/时间计算（不计 DNS/TLS/TTFB）；大文件（≥16 MiB）与实际下载一致，按 4 路并发 Range 探测总吞吐。
    - 排序：按「TTFB + 文件大小 / 带宽」估算期望耗时从短到长；连不上/未测出的排后并保持原顺序，全部测不出退回清单顺序。
    - 非阻塞：多来源并行探测设统一 3 秒截止时间，挂起来源不再拖慢下载启动；超时按未测出处理。
    - 缓存：探测结果在进程内按「URL + 并发档位」缓存——成功结果 10 分钟，失败/未测出结果 60 秒（挂起来源不会每次下载都等 3 秒）；只有完整读完采样窗口的分片才采信为有效速率，被截止时间打断的部分样本按未测出处理（避免缓慢滴流几毫秒算出虚高速度）。权重下载仍走 `SourceRanker` 主机 12 小时缓存（`rank: false`）。
    - 下载中反馈切换：续传下载每 5 秒检查最近窗口吞吐，连续两次低于最佳备选源探测速率的 35% 时中止当前源并断点续传切到下一来源（`feedback` 选项可在单测中调节或关闭）。
  - `SOFTVOICE_MAC_RUNTIME` 新增 ModelScope 国内主源：`wocwang/softvoice-for-coopanion` 根目录的 `softvoice-0.5.8-mac-arm64.tar.gz` 已上传（1,254,148,512 字节、SHA-256 `c516e51b…01adfd`，与 GitHub Release 同一文件，已交叉核对）；实测 Range 下载约 2.45 MB/s。GitHub Release 及 `ghfast.top` / `gh-proxy.com` 前缀保留作回落。
  - 来源实测（2026-12-22，本机单线程 4 MiB Range 抽样）：ModelScope 各引擎运行时/权重 2.4–3.9 MB/s、hf-mirror 5.7–9.9 MB/s 均通畅；GitHub Release 与 huggingface.co 直连 TLS 失败，`ghfast.top` DNS 解析失败、`gh-proxy.com` 超时/404；按要求不移除这两个失效前缀。
  - 新增单测：本地快/慢/不可达来源的并行测速排序、挂起来源 3 秒截止不阻塞、进程内探测缓存（含失败结果缓存）、下载中慢速源反馈切换并续传完成、`fetchVerified` 择优下载、macOS 清单包含 ModelScope 源；真实网络实测（本机）：macOS 整包与 GPT-SoVITS CPU 运行时首轮排序 3.0 s、SoftVoice 便携包 1.28 s、gsv.cpp 1.84 s，ModelScope / hf-mirror 均排第一，同进程第二次排序 0–1 ms（缓存命中）；验证：`tsc --noEmit`、全量单测、`build-webui`、`check:audio`、`extension-check`。

## 0.17.2

- **SoftVoice macOS 运行时整包已构建上传并启用一键下载**：
  - GitHub Actions `Build SoftVoice macOS runtime` 在 `macos-15`（arm64）构建成功（run 50999988325），产物发布到 GitHub Release [`softvoice-mac-v0.5.8`](https://github.com/wocwang/cortico-world-gpt-sovits-for-coopanion/releases/tag/softvoice-mac-v0.5.8)：`softvoice-0.5.8-mac-arm64.tar.gz`，**1,254,148,512 字节**，SHA-256 `c516e51b242980e30c92070a6a46e09c622e1ef6e9e734a33e15f17a7301adfd`（附 `.sha256` 文件）。
  - `src/catalog.ts` 的 `SOFTVOICE_MAC_RUNTIME` 回填实测字节数与 SHA-256，`softvoiceMacRuntimePublished()` 变为 `true`；macOS Apple Silicon 面板由「托管包尚未发布」切换为可用「下载完整运行时」按钮，下载后校验、解压并安装到托管目录（单元测试同步改为断言已发布元数据，避免联网下载）。
  - 工作流 runner 由不支持的 `macos-14` 改为 `macos-15`（GitHub 标准 arm64 macOS 标签）；README/TODO/CHANGELOG 同步发布信息。
  - 验证：`tsc --noEmit`、全量单测、`build-webui`、`check:audio`、`extension-check`、`py_compile` 通过；**真机 Metal 推理与一键下载安装仍待 Apple Silicon Mac 验证**。

## 0.17.1

- **SoftVoice macOS 一键下载补齐（GitHub Actions 自建 + 插件端 darwin 托管安装）**：
  - 新增 `.github/workflows/build-softvoice-mac.yml`：在 `macos-15`（arm64）runner 上拉取 qwentts.cpp Metal PR 分支（优先固定提交 `e3ac783`）编译 `libqwen.dylib`，下载并校验 Q8 模型，引入固定 SHA-256 的 python-build-standalone 3.12（aarch64-apple-darwin）并安装 `numpy`/`soundfile`，生成 `native-runtime.json`，打包 `softvoice-0.5.8-mac-arm64.tar.gz`。手动触发时产物在 Actions Artifacts；推送 `softvoice-mac-v*` 标签时自动创建/更新同名 GitHub Release 并附加整包与 sha256 文件。
  - `src/catalog.ts` 新增 `SOFTVOICE_MAC_RUNTIME` 与 `softvoiceMacRuntimePublished()`：字节数为 0 时视为未发布；发布后把实测字节数与 SHA-256 回填即可生效。
  - `SoftvoiceJob` 增加 darwin 分支：校验整包 SHA-256、解压、检查 `native-runtime.json` / `libqwen.dylib` / Python 与模型完整性后替换到托管目录；macOS 拒绝便携版；新增可选 `platform` 参数便于单测。
  - 面板：macOS 在托管包已发布时显示「下载完整运行时」与安装/重装按钮（隐藏便携版按钮）；未发布时显示需要自行构建或自备的提示；自备目录入口保持不变。`PanelState.softvoice` 新增 `downloadPublished`，中英文案同步。
  - macOS 不再强制纯英文路径（ASCII 限制仅保留给 Windows 原生文件接口）；`inspectSoftvoiceRuntime` 只在 win32 检查路径字符。
  - 新增单测覆盖 macOS 托管安装未发布提示/便携版与 Linux 拒绝、macOS Unicode 路径可识别、清单与工作流一致；验证：`tsc --noEmit`、全量单测、`build-webui`、`check:audio`、`extension-check`、`py_compile`。
  - 注意：macOS 运行时整包**尚未实际构建上传**（`SOFTVOICE_MAC_RUNTIME.bytes` 仍为 0）；需在 GitHub 上触发 workflow（或推 `softvoice-mac-v0.5.8` 标签）构建后回填字节数与 SHA-256，面板一键下载才会启用。

## 0.17.0

- **SoftVoice（轻核语音）macOS Apple Silicon + Metal 适配（方案 B：移植 worker + dylib，实验，待 Mac 真机验证）**：
  - 插件侧新增 `softvoicePlatformSupported` / `softvoicePlatformProblem`：Windows x64（Vulkan）与 macOS Apple Silicon（M1+，Metal）可用；Intel Mac 与其它平台隐藏选项并给出明确原因。`localBackendOptions`、`world` 的状态/启动/安装/推荐门禁、面板下拉与提示文案、安装器错误统一改为平台判定。
  - `inspectSoftvoiceRuntime` 支持 macOS 自备运行时：查找 `bin/python3`（`.runtime-native/venv/bin`、`runtime/bin`、`python/bin`、`venv/bin` 等），读取 `native-runtime.json` 的 `dylib`（兼容 `dll`）字段与 `model`/`codec`；mac 只接受 `native-runtime.json`（不接受 Windows 便携包），缺文件点名 `libqwen.dylib` / `bin/python3`。
  - 面板在 macOS 隐藏托管下载按钮并提示自备运行时目录；托管下载与便携版仍仅支持 Windows。macOS 配置说明、README、包简介同步，版本升至 0.17.0。
  - `vendor/softvoice/worker.py` 跨平台：macOS 下通过 `ctypes.CDLL` 加载 `libqwen.dylib`；选择 Metal 设备（不强制 `GGML_BACKEND`，清除 Vulkan 环境变量，由 ggml 自动选 Metal GPU）；用 `vm_stat` 读取可用内存、`setpriority` 降低优先级；运行时 Python 路径支持 macOS/Linux venv 的 `lib/python*/site-packages`；阶段文案改为「推理设备」。
  - 新增 `scripts/build-softvoice-mac.sh`：在 Apple Silicon Mac 上从 qwentts.cpp Metal 分支（PR #39，固定提交优先）构建 `libqwen.dylib`、下载校验 Q8 模型、创建含 `numpy`/`soundfile` 的 venv 并写入 `native-runtime.json`，生成可直接填入面板的运行时目录（未在真机实测）。
  - 新增 `vendor/softvoice/mac_compat/coopanion_soft_voice/`（MIT，改编自上游 v0.5.8）：`native_abi`、`native_engine`（macOS 版 `settings`/`vulkan_devices`/设备与校验，兼容 `dylib`/`dll` 字段）、`config`、`voice_pack`、`reference_cache`、`integrity_cache`、`memory_policy`、`native_capabilities` 与内置参考音频 `assets/soft-child-design-2.wav`（SHA256 与上游一致）；替代上游仅支持 Windows 的 `native_engine.py`。
  - 新增单测覆盖平台判定、mac 运行时识别与缺文件原因、Windows 便携包在 mac 被拒、后端选项按平台裁剪、默认参数走 macOS arm64/dylib 布局；验证：`tsc --noEmit`、单测、`build`、`pnpm check:audio`、`py_compile`。

## 0.16.17

- **修复情绪页切换音色后「自主判断」锁死，并拉开添加按钮与开关的间距**：
  - 在其他有情绪的音色勾选「模型自主判断情绪」后，切到没有情绪的音色时，之前会把复选框禁用并隐藏「添加情绪」按钮，导致既不能取消勾选也不能给这个音色添加情绪。现在复选框始终可点，添加按钮只在音色不可编辑（如内置预设）或表单已打开时隐藏；没有情绪时仍显示「当前音色没有情绪」提示。
  - 情绪区把「添加情绪」按钮与「模型自主判断情绪」复选框分成独立两块：按钮独占一行，复选框上方增加留白和分隔线，不再挤在同一行。
  - 同步前端样式与重新构建 `dist/webui.js`/`dist/webui.css`；验证：`pnpm typecheck`、单测、`pnpm build`、`check:audio`、`describe:extension`、`check:extension` 通过。

## 0.16.16

- **SoftVoice 参考语言改为按台本自动判断，并修复非中文音色包切换报错**：
  - 创建音色包表单移除「参考音频与台本的语言」手选下拉；参考语言只是 `voice.json` 元数据，不参与推理，改为由转录文本自动判断（假名→日语、汉字→中文、拉丁字母→英语，判断不出默认中文）。目标合成语言仍按当前「语音语言」设置或 `auto` 逐段判断。
  - 修复切换已存在的日语/英语音色包时报「切换失败，已回退旧音色：当前版本仅支持 Chinese 音色包」：上游 0.5.8 的 `voice_pack.validate` 只接受 `language == 'Chinese'`，现在 worker 加载时会在保留其格式/哈希/WAV 校验的前提下兼容 `Chinese` / `English` / `Japanese` 元数据，不改只读运行时文件；现有 `roxy` 日语包无需重建。
  - 同步中文/英文提示、README 与 `softvoiceCreate` 默认行为；新增自动判断与显式覆盖单测，并用真实 0.5.8 运行时验证日语 `roxy` 包可加载。
  - 验证：`pnpm typecheck`、单测、`pnpm build`、`check:audio`、`describe:extension`、`check:extension` 通过。

## 0.16.15

- **修复「模型自主判断情绪」热改后不生效**：
  - 现象：在运行中切到 gsv.cpp 并开启「模型自主判断情绪」后，模型仍说「没有能填进去的地方」，`sovits_speak` 也没有收到 `emotion` 参数。
  - 根因：宿主只在启动/重载系统前缀时装配工具定义和环境提示词，配置热改不会刷新会话里的工具表与 system 前缀；旧代码在自动情绪关闭或当前音色没有可用情绪时还会从 `sovits_speak` 声明里删掉 `emotion` 参数，导致连接后的旧会话一直看不到该参数和可用情绪规则。
  - 修复：
    - `sovits_speak` 的工具声明始终保留 `emotion` 参数位（可用情绪已知时附带 enum），避免旧会话因缓存工具表缺少入口；基础描述改为说明从插件提示或 `[gpt-sovits.emotions]` 事件读取可用名称。
    - 新增 `gpt-sovits.emotions` 内部事件：插件启动、`emotionAuto` 开关、当前音色或情绪配置变化时，把可用情绪名称直接推给模型（运行中每秒轻量检测，不读音频文件）；关闭时也会通知不要再传 `emotion`。
    - 环境提示词里的情绪规则补充「之后变化会收到 `[gpt-sovits.emotions]` 事件」；`describe` 增加该事件声明。
  - 新增单测覆盖 `emotion` 参数常驻、开关/可用情绪变化推事件、不重复推送与关闭通知；验证：`pnpm typecheck`、单测、`pnpm build`、`check:audio`、`describe:extension`、`check:extension` 通过。

## 0.16.14

- **修复「气泡快消失了声音才出来」（各引擎首声与气泡对齐）**：
  - 根因：本机纯外放时 `sovits_speak` 入队后立即回执（0.10.7 起），紧随其后执行的 `pet_say` 气泡先显示，首块音频还在合成/预缓冲；同一回复里多句连续发出时，第二句音频只是排在第一句后的播放队列里，旧代码却在「写入队列」时就当作已出声触发首声回执，气泡比实际出声早一整句时长。云端也在整段写入前就触发了回执；系统播放器模式要等整句落盘 `flush` 才真正出声，旧回执更早。
  - 现在 `sovits_speak` 统一等这一句真正轮到出声再回执（`pet_say` 在宿主里按顺序执行，气泡随首声出现）：
    - 播放器 `write()` 返回该段音频在队列后还需等待的毫秒数，`flush()` 在系统播放器模式返回整句入队前的排队时长，新增 `queuedMs()`；
    - `playLine` / `playCloudLine` 在音频写入后按队列剩余时长延迟触发首声回调；系统播放器模式延后到 `flush` 入队之后；
    - 多句排队时第二句的气泡会等上一句播完、轮到本句首声再显示；`sovits_hush` / 停止会立刻放行等待中的首声回调；
    - `silent` / 关闭本机外放不等待首声；`shareAudio` 仍在首声后继续等整句 PCM 交付。
  - 新增单测覆盖本地/云端排队延迟、hush 放行、系统播放器 flush 后触发、gsv 回执晚于写声卡；相关文档同步。
  - 验证：`pnpm typecheck`、单测、`pnpm build`、`check:audio`、`describe:extension`、`check:extension` 通过。

## 0.16.13

- **SoftVoice 移除星落落（`xll`）预设，并去掉切换音色确认弹窗**：
  - SoftVoice（轻核语音）不再提供 `xll-8b209ac77575` 预设，随包只保留 `dfy`；删除包内 `assets/softvoice-presets/xll-8b209ac77575/`。旧数据目录里的副本、该预设的情绪配置/音频与选中状态会自动清理，选中 `xll` 的配置回退到内置 `soft-child-design-2`。GPT-SoVITS 的 `xll` 预设与参考音频不受影响。
  - 音色页点 SoftVoice「使用」不再弹「切换 SoftVoice 音色」确认框，直接执行切换（运行中仍走热切换参考）。
  - 同步 i18n（预设数量 1）、README 与 THIRD_PARTY_NOTICES；`pnpm typecheck`、单测、`pnpm build`、`check:audio`、`describe:extension`、`check:extension` 通过。

## 0.16.12

- **云端与 gsv.cpp 调试修复**：
  - **云端响应体读取卡死**：`synthCloud` 与 `fetchCloudVoices` 之前只在 `fetch` 等到响应头时清理超时定时器与取消监听；厂商返回 200 头后卡住不发/不发完响应体时，超时和 `hush` 取消都不再生效，云端语句会把播放队列卡死。现在超时与取消覆盖整个请求（含 `res.text/json/arrayBuffer` 与火山 V3 的 NDJSON 流），并把中途断连/超时/取消统一成 `CloudError`。
  - **gsv.cpp 运行中改配置不生效**：在「语音」页或配置页改 `gsvCppDir` / `gsvCppUrl` / `gsvCppDevice` 时，之前只写配置不重启服务；现在 gsv 服务 ready 时会就地重启让新配置生效（手动停止/休眠时不自动拉起）。
  - **gsv.cpp 启动/停止竞态**：`GsvCppServer` 增加启动代次保护，连接已有服务或等待 sidecar 时点停止后，旧轮询不会再晚到把状态改回 ready/error；sidecar 启动报错立即失败，不再空等 30 秒。
  - 新增测试：云端响应体读取超时与 `AbortSignal` 取消、拉取音色清单响应体超时、gsv 运行中改设备触发重启、连接外部 gsv 期间停止不覆盖状态；验证：`pnpm typecheck`、609 单测、`pnpm build`、`check:audio`、`describe:extension`、`check:extension` 通过。

## 0.16.11

- **SoftVoice 继续调试修复（分句标点边界与热切换重试）**：
  - **连续句末标点/收尾引号不再产生纯标点片段**：32 字整句后跟 `！？`、`。。` 或收尾引号（如 `「…。」」`）时，旧逻辑会把尾部标点单独切成一片，worker 报 `input 没有可念的文字` 导致整句失败。现在连续标点与收尾引号并入前句；纯标点输入直接返回空片段，`SoftVoiceServer` 明确报「没有可念的文字」。
  - **尾部标点并入以 60 字封顶**：硬切后纯标点尾巴很长时（如 32 字后跟大量逗号），不再拼出超过 worker 60 字上限的片段；保留前 60 字、丢弃多余尾部标点，避免整句 400。
  - **同音色热切换失败后可手动重试**：配置/情绪触发的热切换失败后，点击当前音色的「使用此音色」此前会因为音色 key 相同而提前返回（并清掉错误）；现在会比较运行中 spec 指纹，配置确实有变化时继续重试热切换。
  - 新增分句标点边界与手动重试单测；真实运行时验证 `32 字+！？`、长引号句、`32 字+100 逗号` 均一次成功，纯标点明确报错。
  - 验证：`pnpm typecheck`、604 单测、`pnpm build`、`check:audio`、`describe:extension`、`check:extension` 通过。

## 0.16.10

- **SoftVoice 0.16.9 调试修复（热切换与分句边界）**：
  - **热切换失败不再反复重试**：配置变化触发参考热切换失败后记录该失败 spec 指纹，面板轮询不会每 500ms 重新尝试同一个失败切换；等配置/情绪再次变化（指纹不同）或用户手动切换时再重试。失败仍保留旧音色与旧配置。
  - **换音色后重置统计窗口**：基础音色热切换成功且音色 key 变化时清空 SoftVoice 的 RTF/首包延迟窗口，避免新旧音色的样本混在一起；同一音色仅改情绪清单不清空。
  - **32 字硬切不再拆开单词**：`splitSoftvoiceText` 遇到 32 字硬切后只剩标点/空白的尾部时，改为把整段尾部并入最后一片（33 字整句保持一片、64 字 + 句号切成 `32+33`），不再回退切点拆出 `31+2` 导致词被截断，也不会单独发送纯标点片段。
  - 新增单测覆盖热切换失败防重试、换音色重置 RTF 窗口与分句尾部合并；真实运行时验证 33 字日语句只发一段、热切换与失败保持旧音色正常。
  - 验证：`pnpm typecheck`、603 单测、`pnpm build`、`check:audio`、`describe:extension`、`check:extension` 通过。

## 0.16.9

- **基准测试中发现并修复的两处 SoftVoice 稳定性问题**：
  - **长句流式 seed 退化**：0.16.8 的 `>16` 字流式路径仍固定 seed 21，实测在个别英文/中文长片段（如 `xll` + `Line 3 measures first-audio`、`dfy` + `Line 10/11 measures first-audio`）会不输出 EOS 并跑到动态长度上限，流式响应半路断开（`terminated`）。从 0.16.9 起 `>16` 字流式改用 **seed 23**（`xll`/`dfy` 各 26 个长片段样本 0 失败，seed 21 多次失败）；`<=16` 字短句仍走整段缓冲 + `seed 21 → 22 → 23 → 29 → 56 → 77` 重试，低首包延迟不变。
  - **32 字硬切把句末标点单独切一片**：33 字整句（32 字 + 标点，如日语 10 号基准句）硬切后尾部只剩「。」，worker 会报 `input 没有可念的文字`。`splitSoftvoiceText` 现在遇到纯标点尾部会回退切点，保证每片都含可念字符且仍 ≤32 字（`32+句号` 切成 `31+2`）。
  - 优化单句生成长度上限的日志与行为：截断信息带 seed 与时长；短句重试成功只输出最终音频。
  - 验证：`pnpm typecheck`、602 单测、`pnpm build`、`check:audio`、`describe:extension`、`check:extension` 通过；同机基准（RTX 5070 Ti Laptop）首包中位约 61 ms（zh/ja/en），首包到明显语音 onset 中位约 380/374/154 ms，整句 RTF≈0.1（约 6.8× 实时，英文约 20×）。

## 0.16.8

- **修复 SoftVoice 短句偶发退化（「生成达到上限，输出可能不完整」）**：
  - 根因：固定 `seed=21` 下，个别参考与极短句组合（实测 `dfy` +「你好。」、`xll` +「你好！」）不会输出 EOS，而是一直生成到 360 帧（28.8 秒）上限；同时错误发生在已开始流式响应之后，连接被直接关闭，客户端表现为 `terminated` / 连接断开。不是某个预设或热切换引入，换 seed 即可恢复。
  - Worker 改用按字数计算的宽松上限 `max_new_tokens_for_text`（短句约 3.5 秒，60 字封顶 360 帧），截断抛出可识别的 `SoftvoiceGenerationTruncated`。
  - `<=16` 字短句先整段缓冲、校验不截断后再经 gate 输出；若触发截断则按种子序列 `21 → 22 → 23 → 29 → 56 → 77` 重试，成功后只发送最终结果，不会把半截退化音频先播出去。`>16` 字保持原流式路径，默认 seed 21 不变。
  - 真实运行时冒烟：`dfy` +「你好。」（约 0.70 秒）、`xll` +「你好！」（约 0.65 秒）均由重试恢复，其余短句/中英日短句正常；`typecheck`、602 单测、`build`、`check:audio`、`describe:extension`、`check:extension` 通过。

## 0.16.7

- **SoftVoice 基础音色热切换（不重启 worker、不改模型）**：
  - Worker 新增带鉴权的 `POST /v1/voice/switch`：在 `synth_lock` 下热加载基础音色包（或回内置音色）与该音色的情绪清单，直接替换 `qt_synthesize` 每次请求传入的参考特征；失败时恢复原参考状态，保留旧音色可用。首次提取未缓存特征会重建原生上下文并补一次短预热，之后走 `features.json` 缓存毫秒级切换。
  - `SoftvoiceServer.switchVoice()` 复用本地串行队列调用热切换端点，更新状态里的 `voiceKey/voiceName/frames`；`/health` 与后续合成响应头立即反映新参考。
  - 世界层：`useSoftvoiceVoice` 在 worker 已就绪且仅音色/参考包/情绪清单变化时走 `hotSwitchSoftvoiceSpec`，不 stop/start、不重新加载模型、不重置预热与 RTF 窗口；失败保留旧音色与旧配置。配置指纹变化（如增删改情绪）同样可热切换；目录/设备/尾垫/FA/缓存/gate/裁剪等引擎参数变化仍走原有事务性重启与回滚。
  - 真实运行时冒烟验证：xll→dfy 热切换约 1.4 秒（首次提取特征+预热）、同一音色再次热切换约 9 毫秒，切换后正常合成，非法切换返回 400 且 `health.voice.key` 保持旧音色。
  - 同步单测（`softvoiceCanHotSwitch`、伪 worker `/v1/voice/switch`、世界层热切换/失败回滚/情绪清单热更新）、i18n 与 README；修复文案里残留的「4 个预设」为「2 个预设」。
  - 验证：`pnpm typecheck`、602 单测、`pnpm build`、`check:audio`、`describe:extension`、`check:extension` 通过。

## 0.16.6

- **SoftVoice 预设音色精简**：
  - 移除 SoftVoice 随包预设 `female` / `male`，仅保留 `xll`、`dfy`；GPT-SoVITS 的 `xll/dfy/female/male` 四个预设不受影响。
  - 首次读取预设时自动清理旧版本复制到 `<dataDir>/softvoice/voices/` 的 `female-8a3a3d8cf04d` / `male-2a09a33f5afa` 目录、对应情绪清单目录与挂在这两个退役预设上的情绪配置/音频文件。
  - 若配置里的 `softvoiceVoiceId` 仍指向已退役的 `female` / `male`，自动回退到内置音色 `soft-child-design-2` 并写回空值，避免切到 SoftVoice 时报音色包不可用。
  - 同步单测、README 与第三方说明；验证：`pnpm typecheck`、599 单测、`pnpm build`、`check:audio`、`describe:extension`、`check:extension` 通过。

## 0.16.5

- **SoftVoice 参考/情绪 WAV 自动重采样**：
  - 新增 `normalizeSoftvoiceRefWav`：解析 RIFF/WAVE（PCM 8/16/24/32-bit、IEEE float 32/64-bit、WAVE_FORMAT_EXTENSIBLE），多声道下混单声道，使用 Blackman 窗带限 sinc 重采样到 24 kHz 并编码为上游要求的 24 kHz 单声道 PCM16；已经是标准格式的 24 kHz 单声道 PCM16 原样返回，保持 SHA256/音色包 key 与既有预设不变。
  - 「从 WAV 创建音色包」与 SoftVoice 情绪参考（添加/编辑）统一走自动转换，不再要求用户手动用 ffmpeg/音频软件转 24 kHz；ZIP 导入仍按上游格式严格校验。
  - 表单标签、说明与情绪提示同步（说明任意常见采样率/声道会自动转换）；新增单测覆盖 48 kHz 立体声、44.1 kHz 24-bit、float32、16 kHz 8-bit 转换与 440 Hz 频率保持，以及 48 kHz 立体声建包/情绪参考落盘为 24 kHz 单声道 PCM16。
  - 验证：`pnpm typecheck`、598 单测、`pnpm build`、`check:audio`、`describe:extension`、`check:extension` 通过。

## 0.16.4

- **SoftVoice 参考音频/台本支持中/英/日**：
  - 底层 Qwen3-TTS 模型与 qwentts.cpp 本来支持多语种参考（GGUF 元数据列出 10 种语言），此前限制来自上游 `voice_pack.py` 与我们照搬的 `language === 'Chinese'` 校验。现放宽为 `Chinese` / `English` / `Japanese`：ZIP 导入保留并校验 `language`，「从 WAV 创建音色包」新增「参考音频与台本的语言」选择（默认中文），`softvoiceCreate` 接受语言参数；旧中文包与预设不变。目标合成语言仍为 `zh/en/ja`，参考语言可与目标语言不同（跨语种效果需试听）。上游工具仍只接受 `Chinese`，非中文包与上游单向兼容。
  - 同步「语音」页 SoftVoice 说明、创建表单提示与 `softvoice.ts` 相关类型；新增单测覆盖中/英/日创建与导入、拒绝韩语等其它语言。
- **修复 SoftVoice 日语被旧工具描述误导**：`sovits_speak` 的 `lang` 参数说明里还残留「SoftVoice local engine currently supports zh only」，导致模型在语音语言为日语时误称 SoftVoice 只支持中文；现改为 `zh/ja/en`（`yue/ko` 仍拒绝），并重新生成 `describe.json`。
- **gsv.cpp 复用情绪参考**：「音色」页情绪卡不再对 gsv.cpp 隐藏，沿用 PyTorch 的同一套自定义音色情绪（添加/编辑/删除/手动选用/试听/模型自主判断）；底层之前已具备的 gsv.cpp 参考热缓存与 `/tts` 逐句换参考链路现在可在界面使用，并补充单测验证。
- 验证：`pnpm typecheck`、596 单测、`pnpm build`、`check:audio`、`describe:extension`、`check:extension` 通过。

## 0.16.3

- **音色/情绪表单拖拽与复用**：
  - 抽出共用的 `fileBase64`、`pickedFile` 与 `wireWavDrop`：GPT-SoVITS 本地音色、情绪参考、SoftVoice「从 WAV 创建音色包」三个表单统一支持把 WAV 拖到文件框（或其所在字段）或点选文件；台本为空时自动取文件名（去掉扩展名），并复用「台本默认取文件名，请改成音频里真实说的话」提示。
  - 拖拽文件在浏览器不允许写 `input.files` 时由 WeakMap 兜底，保存阶段仍能读取；打开/关闭表单时清理；ZIP 导入与三处保存共用同一 base64 编码。
  - 验证：`pnpm typecheck`、593 单测、`pnpm build`、`check:audio`、`describe:extension`、`check:extension` 通过。

## 0.16.2

- **SoftVoice 多情绪参考音色**：
  - 复用 GPT-SoVITS 的情绪配置与 `sovits_speak` / HTTP `emotion` 语义：SoftVoice 内置、预设和自建音色包都可添加多条情绪参考（每条 3–10 秒、24 kHz 单声道 PCM16 WAV，最多与 GPT 相同的 6 条）；手动选择、模型自主判断（自动模式把可用情绪暴露给工具 enum）与试听均可用。
  - worker 启动时按清单预加载基础参考与各情绪参考特征（`dataDir/softvoice/emotions/<voice>/manifest.json`，特征缓存在 `<id>.features.json`），HTTP 请求带 `emotion` 逐句切换参考，不重启 worker；缓存 key 包含情绪 id。修改/增删情绪会写清单并由指纹防抖重载 worker；便携运行时（speechOnly）不支持情绪参考并明确拒绝。
  - 音色页情绪卡从「本地音色」卡移到独立卡片，在 PyTorch 与 SoftVoice 下都显示，沿用 GPT-SoVITS 的列表/添加/编辑/删除/使用/试听/自动开关交互；删除 SoftVoice 音色包时一并清理它的情绪音频与特征缓存。
  - 单测 593 例通过；`pnpm typecheck`、`pnpm build`、`check:audio`、`describe:extension`、`check:extension` 通过。

## 0.16.1

- **SoftVoice 预设音色与魔搭镜像**：
  - 随包新增 4 个 SoftVoice 内置预设音色：复用随包中文参考音频 `xll`、`dfy`（48→24 kHz 重采样）、`female`、`male`（零样本克隆，不训练；与 GPT-SoVITS 同参考但模型不同，听感需自行试听）；首次使用时复制到 `dataDir/softvoice/voices/`，不可删除，无需联网/魔搭。
  - 新建魔搭仓库 `wocwang/softvoice-for-coopanion`，上传完整运行时整包（`softvoice-0.5.8-full-win-x64.zip`，约 1.27 GB）与上游便携包（`coopanion-local-voice-0.5.8-windows-x64.zip`，约 1.17 GB）。安装器首选下载完整整包，失败自动退回「便携包 + hf-mirror 完整模型」旧流程；新增可选「下载便携版」（固定音色，仅内置音色）与独立托管目录 `0.5.8-portable/`，worker 支持便携运行时内置音色；完整版/便携版在「已安装模型」里可分别删除。
  - 引擎下拉选项与「语音引擎」下说明文案精简为一眼区分 PyTorch / gsv.cpp / SoftVoice / 云端；选中 SoftVoice 后语音页底部增加鸣谢并链接上游项目 `https://github.com/Kpect10086/softvoice-stream`。
  - 单测 590 例通过；`pnpm typecheck`、`pnpm build`、`check:audio`、`describe:extension`、`check:extension` 通过。

## 0.16.0

- **SoftVoice P3 语言与推荐整合**：
  - 语言：worker 支持 `Chinese / English / Japanese`（`zh/en/ja`）；`softvoiceLangFor` 实现全量规则——显式 zh/en/ja 透传；`auto` 按片段压平（假名→ja、汉字→zh、拉丁→en、其余 zh，韩文拒绝）；显式 `yue`/`ko` 明确拒绝并提示改用 zh/en/ja 或切回 PyTorch；`sovits_speak` 与 HTTP `/tts` 都在入队/拉服务前逐段早校验，翻译后的英/日文本照常送入 SoftVoice。
  - 长回复稳定分段：SoftVoice 分句上限改为 32 字、长句优先在自然标点/空白处靠近 24 字切开（短句不拆），减少长回复后半段音色漂移；worker 仍接受 ≤60 字。
  - 推荐与统计：`RecommendChoice` 新增 `softvoice`；Windows + 完整运行时 + 当前音色可用时先验优先 SoftVoice；SoftVoice 实测 RTF 高于 0.95 时建议降级到 gsv.cpp（无则云端），其他本地引擎偏慢且 SoftVoice 可用时建议 SoftVoice；引擎/本地后端/SoftVoice 可用性/音色变化时重建推荐；仍绝不自动切换引擎。面板统计行注明缓存命中与冷启动不计入 RTF；配置 `textLang` 为 yue/ko 且选中 SoftVoice 时在引擎区显示警告。
  - softvoice-stream 剩余细节：复用/移植 `complete_native_piece`（含拉丁字母的悬空逗号/冒号/分号补句号，纯中文片段不变）；worker 设为低于普通优先级（`BELOW_NORMAL_PRIORITY_CLASS`）；模型/DLL 的 SHA256 校验回执缓存到插件数据目录 `softvoice/verify-cache`（不写只读运行时目录），缩短重启/休眠唤醒。
  - 基准脚本 `pnpm bench:softvoice` 支持 `--lang zh|en|ja` 与 `--rounds`（第二轮倒序抵消顺序偏差），输出 firstMs/onsetMs 中位数与缓存命中。
  - 引擎下拉选项与「语音引擎」下说明文案补充 SoftVoice 优点（低延迟、中/英/日、自定义音色）与模型/运行条件说明；文案精简为一眼区分 PyTorch / gsv.cpp / SoftVoice / 云端。
  - SoftVoice 随包新增 4 个内置预设音色：复用随包中文参考音频 `xll`、`dfy`（48→24 kHz 重采样）、`female`、`male`（零样本克隆，不训练；与 GPT-SoVITS 同参考但模型不同，听感需自行试听）；首次使用时复制到 `dataDir/softvoice/voices/`，不可删除，无需联网/魔搭。
  - 选中 SoftVoice 后，语音页 SoftVoice 区块底部增加一行鸣谢并链接上游项目 `https://github.com/Kpect10086/softvoice-stream`。
  - 魔搭镜像与下载顺序：新建魔搭仓库 `wocwang/softvoice-for-coopanion`，上传完整运行时整包（`softvoice-0.5.8-full-win-x64.zip`，约 1.27 GB）与上游便携包（`coopanion-local-voice-0.5.8-windows-x64.zip`，约 1.17 GB）。安装器首选下载完整整包，失败自动退回「便携包 + hf-mirror 完整模型」旧流程；另新增可选「下载便携版」（固定音色，仅内置音色）与独立托管目录 `0.5.8-portable/`，worker 支持便携运行时内置音色；完整版/便携版在「已安装模型」里可分别删除。
  - 评估后暂不启用：低功耗休眠只卸载模型（现有停进程休眠释放更彻底，保留为兜底）；自适应播放缓冲（默认仍走 gate fast / 零预缓冲，`stable` 可按需抗欠载）。
- 单测 590 例通过；`pnpm typecheck`、`pnpm build`、`check:audio`、`describe:extension`、`check:extension` 通过。
- **SoftVoice P2 低延迟三件（fast 预设）**：
  - 参考尾垫与 Flash Attention：默认 `softvoiceRefPadFrames=8`（内置 55→63 帧，`T+pad>187` 自动降级并写日志）、`softvoiceFlashAttention=true`；关闭两项回到 baseline；FA 不受支持会明确启动失败并提示关闭配置，不静默降级。
  - fast 采样口径固定为 softvoice-stream 组合（seed 21 / temperature 0.81 / sub-talker 0.68），其余 top-k/top-p 保持一致；启动预热同样使用该口径。
  - 整句缓存：8 MiB 进程内 LRU（按字节淘汰），仅完整成功且非静音的裁剪后音频入缓存；响应头 `X-Softvoice-Cache: hit|miss`，命中不重新推理且保留相同音频；切换音色/停止 worker/重启清空。缓存命中不计入 RTF 样本。
  - 起播 gate 与开头静音裁剪：移植 softvoice-stream 的 `Gate`（`fast`/`stable` 两档，默认 `fast`），开头静音按阈值 0.0005 裁剪并保留 `softvoiceHeadTrimMs`（默认 8 ms，0 不留预卷）；生成结束 `flush` 完整输出，中止时取消定时器不泄漏。
  - 面板：SoftVoice 服务状态下方显示引擎实际参考帧数、尾垫、Flash Attention、缓存容量与 gate 档位；配置页 SoftVoice 设置显示 P2 默认值（8 / 开 / 开 / fast / 8 ms）。
  - 基准：新增 `pnpm bench:softvoice -- --runtime <完整运行时目录>`，同机对比 baseline(0/FA off/无缓存) 与 fast(8/FA on/缓存) 的 firstMs/onsetMs 及缓存命中；需在宿主 SoftVoice 空闲时运行。
- **SoftVoice 基础接入（P1，轻核语音，实验，Windows + Vulkan）**：
  - 在「语音」页引擎下拉选择「本地 · SoftVoice（轻核语音，实验）」后使用 Qwen3-TTS 0.6B Base Q8 Vulkan 运行时（上游 `coopanion-soft-voice` v0.5.8 / qwentts.cpp `51512f1`）；macOS 不暴露该选项，配置不符时明确报错不自动回退。
  - 支持内置 `soft-child-design-2` 与自建音色包（3–15 秒、24 kHz 单声道 PCM16 WAV + 准确转录，零样本参考克隆，不训练）；面板支持导入上游格式 ZIP、从 WAV 创建、使用/删除，切换前确认并中断当前播放/队列；切换失败自动回退旧音色，配置保持不变。
  - 支持托管下载完整运行时（约 2.4 GB）：下载上游 v0.5.8 便携包（GitHub + 加速前缀），从 hf-mirror 下载完整 talker/tokenizer Q8 GGUF（Hugging Face 兜底）替换 speechOnly 精简模型并生成完整 `native-runtime.json`；也支持填写已有完整运行时目录，固定音色精简便携包会被明确拒绝；运行时路径含中文/非 ASCII 字符时会明确提示移到纯英文路径。
  - 复用现有 `sovits_speak`、面板试听、本机 HTTP `/tts` 与 `playLine` 播放/保存/附件链路；不要求 GPT-SoVITS voice/权重，不调用权重热换；固定增益 1.0、不使用 gsv 提前量。HTTP `/tts` 的 `voice` / `speed` / `seed` 忽略并记录日志。
  - 许可：worker 为独立 MIT 适配层，登记上游 `coopanion-soft-voice` / `softvoice-stream` MIT 声明（`LICENSES/` 与 `THIRD_PARTY_NOTICES.md`）；运行时权重遵循 Qwen3-TTS Apache-2.0，不随插件包分发。
- **全局路径提示**：检查所有本地模型/运行时目录（托管运行时/模型根目录、GPT-SoVITS 自备运行时、gsv.cpp、SoftVoice），路径含中文/非 ASCII 时在「语音」「音色」页顶部给出全局提示；SoftVoice 仍硬拒绝启动，GPT-SoVITS / gsv.cpp 仅提示不拦截。权重文件、参考音频、保存目录不检查。
- **SoftVoice 音色管理**：移到「音色」页，沿用 GPT-SoVITS 本地音色卡的列表 + 使用/删除 + 添加表单交互；支持内置音色、上游 ZIP 导入、从 WAV 创建和切换确认；「语音」页只保留当前音色摘要。
- **推理服务配置按引擎过滤**：配置页「推理服务」只显示「语音」页当前所选引擎对应的设置项（PyTorch / gsv.cpp / SoftVoice 各自字段），隐藏无关字段与 `localBackend` 切换，云端/未选本地引擎时给出说明。
- **SoftVoice 首句延迟修复**：worker 在启动加载完成后先做一次短句预热再报告 ready，避免第一句真正台词才触发首次 Vulkan 内核/管线编译而等待十几秒（诊断参考本机 `cortico-world-softvoice-stream`）；配置好目录或托管安装完成且 `autoStart` 开启时自动拉起常驻 worker。

## 0.15.1

- 英文市场显示名改为 `Voice-All-in-one`；中文显示名「大肥鱼语音全能包」与简介内容不变。

## 0.15.0

- 首个以 `@beitawang/cortico-world-voice-allinone` 发布的版本，功能内容与 0.14.1 一致，仅迁移包名与发布 scope。
- 扩展 id 仍为 `gpt-sovits`，原配置与数据目录（`data/gpt-sovits`）都会继承；新旧两包 id 相同不能共存，
  老用户需先卸载 `@wocwang/cortico-world-gpt-sovits-for-coopanion` 再安装新包。

## 0.14.1

- **语音引擎新增「不启用」**：引擎下拉新增显式 `none` 档，选它后不启动本地运行时、不发云端请求，
  `sovits_speak` 与 HTTP 接口直接按不可用处理；提示词里的 `sovits.state` 与 `/health` 统一报告
  「未启用（语音引擎已停用）」，不会误显示成「已停止」或「未安装」。面板隐藏依赖引擎的安装/启动/重下
  等按钮，切到不启用会停掉本机服务且保留原本地后端选择。默认空串仍按本地走，不影响现有配置。
- **修复引擎推荐不出现**：本地 RTF 实测样本不再排除 silent / 交付句，本机 HTTP 语音接口的本地合成也会
  记录样本；云端/不启用模式不再错误显示「正在收集实测 0/3」，改为直接说明先验原因。云端合成属于网络
  耗时，仍不计入本地 RTF 窗口，切回本地使用后即可得到实测推荐。
- 中英文案与 `describe.json` 同步；`pnpm typecheck`、`pnpm build`、534 个单测通过。

## 0.14.0

- **中日混排交给上游多语种混合**：`auto` 档不再把所有含假名的句子都定成单一 `ja`。现在只有明确混排
  （假名 + 汉字，或谚文 + 汉字/假名）才原样把 `auto` 发给上游，由它按语言连续段切分、逐段音素化后一次合成；
  纯中文行仍按 `zh`，纯假名行仍按 `ja`，韩文 `ko`、粤语 `yue`、纯拉丁 `en` 与其余 `auto` 保持原语义，
  避免短中文片段被误判成日语。参考音频语言（`prompt_lang`）独立判断，不受影响。
- **单句语言覆盖**：`sovits_speak` 新增可选 `lang` 参数（zh/ja/en/yue/ko/auto），QQ 的 HTTP 语音接口
  也认同名 body 字段或 query 参数；不传沿用全局语音语言，非法值按未传处理并说明（工具回执 / 接口日志）。
- 中英文案与 `describe.json` 同步；`pnpm typecheck`、`pnpm build`、524 个单测通过。

## 0.13.7

- **ROCm 档 MIOpen 自动降级**：FAST 在部分 AMD 架构（gfx1101 的 RX 7800 XT 首次实机反馈）上预热时会报
  `miopenStatusInternalError`。现在首次预热失败会自动停服、改用 `HYBRID` 重启并重新预热；成功后按显卡
  记到 `data\gpt-sovits\rocm-miopen.json`，下次启动直接走 HYBRID。两种模式都失败时只记日志、不循环重启；
  gfx1201 等已验证的卡仍保持 FAST，不受影响。
- **gsv.cpp 半包不再放行**：目录检查从「有任意 `.gguf`」改为核对 AR / cond / dit / hubert / refcode /
  vocoder / bert 七类模型，缺哪个就在面板列出来；解压不完整会直接报错，不再等到引擎加载失败才暴露。
- **gsv.cpp 启动错误不再误报 Vulkan**：模型缺失 / GGUF 打开失败优先于 Vulkan 提示，并去掉裸 `Vulkan`
  匹配；`ggml_vulkan: found ...` 这类正常日志不会再盖掉真正的错误。
- `pnpm typecheck`、`pnpm build`、520 个单测通过。

## 0.13.6

- **修复未闭合的 `【` 吞掉后半句**：`speechText` 以前遇到没有 `】` 的 `【` 直接 `break`，后面的台词整段没进合成器，
  听起来就是「每句只念了前面一段」。现在把它当普通文字保留。
- **新增「TTS 额外参数（情绪）」**：QQ 对接区按面板里手动选中的情绪生成
  `{"emotion":"开心"}`，配「复制情绪参数」按钮，粘到 qq-final 的「TTS 额外参数」即可固定一种情绪；
  没选情绪时提示留空（跟着面板选中的情绪走）。
- **情绪可切回默认参考**：情绪列表最上面加一行「默认参考」，点「选用」即清掉 `voice.emotion`，
  回到基础参考；以前选过情绪后只能靠删情绪才回得去。
- **QQ 对接的「音色」改填自定义音色名**：优先用面板里填的名字（如「祀」），重名时退回 id，
  接口两种都认；以前填的是 `cv-*` 内部 id。
- 「一键写入」保持不变。
- 中英文案同步；`pnpm typecheck`、`pnpm build`、515 个单测通过。

## 0.13.5

- **拖拽上传的权重保留原文件名**：例如 `dfy_5-e60.ckpt` 上传后仍是这个名字（中文/空格保留）；
  同名文件已存在时自动加 `-2`、`-3` 后缀，避免覆盖可能被其它音色引用的副本。
- **清理上传的权重副本**：删除音色、或给音色换权重时，删掉只被它引用、且位于
  `<数据目录>/weights` 的文件；全局权重或其它音色还在引用的一律保留。
- 补 3 个单测（原名落盘、同名后缀、删除/换权重清理与保留）；`pnpm typecheck`、`pnpm build`、
  515 个单测通过。

## 0.13.4

- **权重拖拽改为分片上传**：这台 WebView 拖文件时拿不到本地路径（`File.path` / `text/uri-list` /
  `text/plain` 都为空），现在把文件按 8 MB 分片传给插件，落到 `<数据目录>/weights/` 后自动把
  路径填进权重框；框下显示上传进度，单文件上限 512 MB，扩展名不对直接提示。
- 新增面板方法 `weightUploadBegin / weightUploadChunk / weightUploadEnd / weightUploadAbort`，
  补 3 个单测（落盘、扩展名拒绝、abort 清理）。
- 点「选择文件」与粘贴路径的方式不变；`pnpm typecheck`、`pnpm build`、512 个单测通过。

## 0.13.3

- **权重拖拽恢复为旧版行为**：纯按钮框拿不到拖拽文件的本地路径，现在改回「可编辑路径框 +
  选择文件按钮」——从资源管理器把 `.ckpt` / `.pth` 拖进输入框即可（Chromium/Electron 的原生
  文本插入），也支持直接粘贴路径；点按钮仍走宿主原生文件对话框。
- **情绪区排版**：仍放在「本地音色」卡内，与上方「添加音色」之间加分隔线并留出 1.4em 间距，
  不再挤在一起；云端模式下随本地卡一起隐藏。
- 中英文案同步；`pnpm typecheck`、`pnpm build`、509 个单测通过。

## 0.13.2

- **编辑音色/情绪时显示正在用的参考音频**：浏览器不允许给文件框赋初始值，编辑时框是空的；
  现在文件框下面会写「当前参考音频：xxx.wav（不选新文件就保留）」，不选新文件保存时沿用原音频。
- **修复自备权重拖拽**：0.13.1 把权重换成按钮框后只认 `File.path`，新版 Electron 不暴露它，
  导致拖拽失效。现在依次解析 `File.path`、Explorer 的 `text/uri-list`（`file:///…`）与
  `text/plain`（`D:\…`），并校验 `.ckpt` / `.pth` 扩展名；点框选择不受影响。
- 中英文案补齐；`pnpm typecheck`、`pnpm build`、509 个单测通过。

## 0.13.1

- **添加/编辑音色时的自备权重改成文件选择**：GPT（`.ckpt`）与 SoVITS（`.pth`）不再是纯文本框，
  改为「路径输入 + 选择文件」一行，和参考音频一样点选；也支持把文件拖进框里（宿主能提供本地路径时）。
  配置页原有的同类字段行为不变。
- 中英文案补齐；`pnpm typecheck`、`pnpm build` 通过。

## 0.13.0

- **新增「情绪」参考**：同一音色下可配置多条情绪参考（名称 + 3–10 秒参考音频 + 逐字台本），
  合成时按需更换参考音频；只换参考，不动权重与模型。自定义音色可增删改；预设音色只读
  （可选用、可试听，不能编辑；本版随包暂无预设情绪）。删除音色时情绪与音频文件一并清理。
- **两种选择方式**：① 手动在「音色」页选用情绪；② 「本地音色」卡最下面新增「模型自主判断情绪」
  开关，打开后 `sovits_speak` 多一个 `emotion` 参数（动态 enum，只列当前音色可用情绪），
  由模型按句选择；此时手动选择被忽略但不清空，关掉开关即恢复。自动模式下提示词才注入情绪规则。
- **回退**：情绪文件缺失/时长不合规/模型传错名字时只告警并回退基础参考，不让整句失声；
  切换音色清空所选情绪，删除正在使用的情绪自动回基础参考。
- **HTTP 接口**：`/tts` 与 `/audio/speech` 接受可选 `emotion`（body 或 query）。显式 `voice`
  时只认显式 `emotion`，`voice` 留空时沿用当前音色的手动情绪；qq-final 的「TTS 额外参数(JSON)」
  填 `{"emotion":"开心"}` 即可固定情绪，无需改 QQ 插件。
- **添加音色/情绪时台本默认取文件名**（仅台本为空时），表单提示改成音频里真实说的话；
  服务端同样兜底。
- **gsv.cpp 缓存保护**：参考缓存是全局 8 槽（源码 `ref_cache{8}`，miss 约 0.4–0.6 秒）；
  当前音色「基础+情绪」超过 6 条时面板提示，启动/切音色后后台预热该音色的情绪工作集
  （最后热基础参考，保证 LRU 顺序）。情绪文件统一放 `<data>/voices`，切换不触发 gsv 重启。
- 中英文案同步；补情绪校验/解析与 HTTP `emotion` 的回归测试。
- 验证：507 个单测、`pnpm typecheck`、`pnpm build`、`describe:extension` 与 `check:extension`。

## 0.12.2

- **修复已下载的资源仍被提示下载**：`Job.install()` 现在在资源已就绪时直接返回，避免面板在 ready 状态下
  再次点击「安装」时把几 GB 的运行时/gsv.cpp 重下一遍；「重新下载并替换」显式传 `force`，行为不变。
- **修复安装按钮显隐**：gsv.cpp 已有可用目录（手动选择或托管安装）时不再显示「安装」按钮，只保留
  「重新下载并替换」；PyTorch 运行时与权重都就绪时不再显示「安装并启动」，启动走「推理服务」那一行。
  补回归测试覆盖「已装好不下载」「缺失仍下载」「force 重新下载」。
- **修复「已停止」被说成「未安装」**：`stateFor()` 在本机运行时和权重都装好、但服务处于 stopped 时
  返回「已停止（资源已就绪，下一句自动启动）」，只有资源真的缺失才说「未安装」。`envPromptVars()` 的
  `sovits.state` 与 HTTP API 的 `stateText` 同步得到准确表述，模型不会把它当成不可用。
- 中英文案同步；补「已装好但停止」与「真的没装」两种状态的回归测试。
- 验证：单测、`pnpm typecheck`、`pnpm build`。

## 0.12.1

- **修复云端模式下语音状态被误判**：`stateFor()` 原先先看本地参考音频与推理服务，云端模式没有本地服务时
  会被判成「未安装」，导致 `envPromptVars()` 的 `sovits.state` 和 HTTP API 的 `stateText` 一起变错，
  模型因此不调用 `sovits_speak`。现在按引擎先分流：云端只看 `cloudReady()`，未就绪时用 `cloudIssue()`
  的原因；本地与 gsv.cpp 路径保持原逻辑不变。
- 补回归测试：云端已配置但本地服务未启动时判为可用；云端未配置时给出对应原因；本地路径行为不变。
- 验证：495 个单测、`pnpm typecheck`、`pnpm build`。

## 0.12.0

- **播放预缓冲按档位给默认值**：PyTorch 档在 CPU / 核显，或实测 RTF 持续大于 1 时，
  `playbackLead` 默认取 0.4（0.35–0.5 区间内）；GPU 档保持原有默认 0。用户显式设置过的值
  （包括显式 0）一律不覆盖，改由部署 `config.json` 里是否存在该键来判断。
- **状态卡显示实测 RTF 与首包延迟**：滑动窗口取最近 5–8 句或最多 60 秒音频，至少 3 句才下结论，
  用按音频加权的合成时长 / 音频时长算 RTF；silent / 交付句、冷启动首句（含闲置停服后第一句）
  和走过重试的句子都排除。`PanelState` 新增 `stats` 字段，统计只存内存，不写进 `config.json`。
- **引擎下拉旁新增「推荐 + 理由」**：RTF 低于 0.6 推本地；0.6–0.95 本地并建议开预缓冲；
  高于 0.95 推 gsv.cpp 或云端。进入 / 退出阈值分开做迟滞，一次会话最多改一次建议。
  没有实测样本时按硬件先验（NVIDIA / ROCm 推本地；CPU 且有 gsv 推 gsv；CPU 无 gsv 推本地并提示云端），
  界面显示「正在收集实测 n/3…」。手动选择永远优先，绝不自动切引擎。
  推荐行旁有「不再提醒」按钮，点击后持久化并隐藏整行；配置页新增默认开启的「显示引擎推荐」，
  可随时手动恢复。
- **新增「关闭流式输出」开关**：只在 PyTorch 档暴露，默认关闭（维持 `streaming_mode=3`）；
  开启后整句合成完才开播，首音会推迟。gsv.cpp 档不显示这个开关。
- 中英文案、README 相关段落同步更新。
- 验证：492 个单测、`pnpm typecheck`、`pnpm build`。

## 0.11.0

- **火山引擎新增 V3 语音合成（issue #26）**：cluster 以 `seed-` 开头时自动走 V3 HTTP 单向流式端点
  `https://openspeech.bytedance.com/api/v3/tts/unidirectional`，其余 cluster 继续走 V1。
  - 新版控制台用 `X-Api-Key` + `X-Api-Resource-Id`，`appId` 只在 V1 必填；V3 的 seed 集群不强制 appId。
  - `seed-tts-2.0` 对应豆包语音合成 2.0 音色，`seed-icl-2.0` 对应声音复刻 2.0 音色；`seed-tts-3.0`
    官方文档尚未确认，本版不对外暴露。
  - 请求音频格式用 `pcm`，逐行解析 NDJSON（音频行 `code=0`、结束行 `code=20000000`）并拼接分片，
    收齐后补 WAV 头；错误行直接报错，不把半截音频当成功。
  - 语速换算为 `audio_params.speech_rate`（1.0 倍速 = 0，范围 [-50,100]）并夹到合法区间。
  - 401/403 提示按 V1 / V3 分开：V1 认 Access Token，V3 认新版控制台 API Key 和资源 ID 代际。
  - 面板 cluster 候选、字段说明与中英文案同步更新。
- 验证：467 个单测、`tsc --noEmit`、`npm run build`。

## 0.10.9

- **gsv.cpp 已安装后保留「重新下载并替换」**：识别到可用目录时不再把安装入口整个藏掉；
  新按钮会二次确认，先停掉 gsv 服务，再把一键包下载/替换到 `runtimes/gsv-cpp/<版本>` 并切换过去。
  「安装 gsv.cpp」的显示条件改为看托管目录是否已装好，而不是只看当前目录是否可用。
- **「已安装模型」纳入 gsv.cpp 一键包**：用量扫描增加 `runtimes/gsv-cpp/<版本>`（含 `.partial`
  与 `.old-*`），显示占用并支持按条目清理/卸载。
- 验证：458 个单测、`tsc --noEmit`、`npm run build`。

## 0.10.8

- **修复颜文字导致整句无声**（issue #25）：`(´▽`)`、`(｡•́︿•̀｡)` 这类括号里全是符号的
  颜文字会被 `ttsSafe()` 清成 `()` 送进音素前端，服务端拿空音素段调 `torch.cat()` 抛
  `expected a non-empty list of Tensors`；原来的兜底又因为 `ttsPlain()` 把 `()` 清成空串而跳过重试。
  现在先在清洗阶段剥掉「括号内没有字母/数字」的整段颜文字/空括号，并保证清洗结果至少含一个
  字母或数字，否则走「Nothing to say」；带正文的句子只去掉颜文字，正文照常念。
- **兜底重试补一档「去颜文字」**：合成失败且还没出声时，先去掉颜文字重试，再去掉标点；
  总尝试次数封顶 4 次。`plain` 为空导致不重试时补一条日志，记原句开头与清洗后文本。
- 验证：455 个单测、`tsc --noEmit`、`npm run build`。

## 0.10.7

- **本机纯外放回执提前，并去掉 2.2 秒气泡空等**：`sovits_speak` 在本机纯外放（非 silent、
  未开 shareAudio）下入队即返回，不再等首块音频；同时删除 gsv.cpp 开播前最多 2.2 秒的
  `pet_say` 气泡轮询，已有气泡只检查、不阻塞。`shareAudio` / `silent` 仍等整句 PCM，
  附件句柄语义不变。
- **云端回执提前到开始播放前**：云端仍是整句 WAV，但 `onFirst` 改到音频就绪、写声卡之前，
  `sovits_speak` 不再被整段 `player.write()` 拖到播放尾才回执，气泡随开口出现。
- 验证：453 个单测、`tsc --noEmit`、`npm run build`。

## 0.10.6

- **修复工具调用标记被念出来**（市场评论区 @yutera264 报告）：模型偶尔会把工具语法
  （`<｜DSML｜ …>`、`<invoke …>`、`</text></invoke>` 等）直接写进 `sovits_speak` 的 text，
  原来的清理只认 32 字以内的 `<…>`，超长标记会被当正文朗读。现在合成前先按工具语法整段剥掉
  （可跨行，内部最多 200 字），普通短标记（`<挥手>`、`【动作】`）与正文里的 `a < b`、`<3`
  不受影响；剥完只剩标记时不合成，并记一条带原文开头的日志。
- **合成日志补指纹**：`一句合成完` 日志除 `chars` 外增加前 40 字与 8 位哈希，方便区分
  「一次调用里文本重复」和「模型调了两次」。
- 验证：450 个单测、`tsc --noEmit`、`npm run build`、`npm run check:audio`。

## 0.10.5

- **`maxVramGb` 默认再降到 10 GB**：4090 实测 10 GB 与 12 GB 速度几乎一样
  （短句 6.13 vs 6.42 s、长句 3.11 vs 2.96 s），但整卡峰值从 17.2 GB 降到 12.8 GB，
  更符合「大显存卡别被一次性顶满」的目标。10 GB 及以下的卡等于不限；长句或
  V2 Pro Plus OOM 时再往上调，0 为不限。
- 验证：442 个单测、`tsc --noEmit`、`npm run build`。

## 0.10.4

- **`maxVramGb` 默认改为 12 GB**（0 仍为不限）：12 GB 及以下的显卡等于不限，大显存卡
  默认留出余量，避免 V5 turbo 的卷积临时工作区一次性把整卡顶满；长句 OOM 时可再调高。
- 验证：442 个单测、`tsc --noEmit`、`npm run build`。

## 0.10.3

- **新增 `maxVramGb` 显存上限（默认 0 = 不限）**：托管 PyTorch 运行时启动时，在
  `api_v2.py` 顶部按 GB 调用 `torch.cuda.set_per_process_memory_fraction()`。V5 turbo 的
  s2 卷积在显存充裕时会向 cuDNN 申请十几 GB 的临时工作区；设成 8–12 GB 后通常改用更小的
  算法，实测反而更快，也不会把 24G 卡顶满。只对托管运行时生效，改完重启推理服务。
- **修正显存说明**：面板/README 里的「显卡档 2–3 GB」是稳态常驻，不是 V5 turbo 的瞬时峰值；
  文档已补上这一点。
- 验证：442 个单测（含显存钩子的插入/幂等/CRLF 用例）、`tsc --noEmit`、`npm run build`、
  用托管运行时的 Python 校验过补丁可编译且 `set_per_process_memory_fraction` 可用。

## 0.10.2

- **gsv.cpp 新增播放预缓冲 `gsvLeadMs`（默认 800 ms，0–2000）**：gsv 的流式音频按片段成块
  到达，原来「来一块写一块」会把段间空档直接听成一段一段的卡顿；现在先攒够设定时长再开播。
  预缓冲与「等 `pet_say` 气泡」并行执行，桌宠说话不会因此更晚；面板试听直接受益。
  PyTorch / 云端链路不变。
- 回复 #22 并确认 gsv 的 `stream: false` 整段返回可作为后续「稳定优先」备选。
- 验证：436 个单测、`tsc --noEmit`、`npm run build`。

## 0.10.1

- **gsv.cpp 模式气泡和声音对齐**：gsv 首块音频比 PyTorch 早得多，声音容易先于气泡。
  现在 gsv 模式开播前会等桌面宠的 `pet_say` 气泡记录出现再写声卡，最多等 2.2 秒；
  气泡已经先显示过（比上一声还新）时直接出声，不白等。面板「试听」不受影响。
- **英文 / 日文 / 韩文改由插件翻译**：配置了翻译模型时，提示词让模型把 `pet_say` 的
  原文逐字交给 `sovits_speak`，插件自己翻译再合成——模型不必先花一轮翻译，两个调用
  可以留在同一轮，气泡和声音才跟得上。没配翻译模型时维持原来的「模型自己写译文」。
- 环境提示词补充「永远先 `sovits_speak`、后 `pet_say`，不要先显示气泡再补语音」。
- **修复 gsv.cpp 闲置回收不生效**：`idleMinutes` 原来只看 PyTorch 服务的状态，gsv 模式下
  永远不会触发，服务会一直占着显存和内存；现在按真正在跑的后端计时并停掉。
- README 补充 RDNA2（`gfx1031`，RX 6700 / 6750 系列等）不在 ROCm Windows 支持列表，
  建议改用 gsv.cpp（Vulkan）；并写明 gsv 的显存 / 内存占用。
- 验证：435 个单测（含气泡等待、自动翻译规则）、`tsc --noEmit`、`npm run build`。

## 0.10.0

- **新增「本地 · gsv.cpp 加速」后端（实验，仅 V5）**：在「语音」页的语音引擎下拉里，
  本地多了 gsv.cpp 选项。它基于 ggml/Vulkan，只做 V5 turbo / V5 dev 推理，速度约为
  PyTorch 的 3 倍，适合低配或没有 NVIDIA 显卡的机器；随时可切回「本地（PyTorch）」。
- 选中后先展示局限：仅 V5、不支持训练 / ASR / 降噪 / 切片、默认 AR Q8 音质略低、
  需要 Vulkan 1.2 驱动、第三方实验引擎。PyTorch 原有的推理档 / 运行时 / 权重四行
  在该模式下隐藏，不误导用户去装 CUDA 运行时。
- 支持两种接法：填已解压的 gsv.cpp 一键包目录（插件启动 `gsv_server` 与文本前端
  sidecar），或填已在运行的 `gsv_server` 地址（只连接）。请求走 gsv.cpp 的
  `stream: true` 流式 `/tts`，参考音频按 `--allow-path` 放行；不调用
  `/set_sovits_weights`（该引擎没有此接口）。
- **一键安装**：面板新增「安装 gsv.cpp（约 3.2 GB）」，来源优先 **hf-mirror**、官方
  Hugging Face 兜底，按字节数（3,391,530,739）与 SHA-256 校验后解压到
  `runtimes/gsv-cpp/0.1.0`，国内网络可直接下载；也可继续手动选择目录或用已有服务。
- 实机验证（RTX 5070 Ti Laptop / Vulkan / v5turbo 4 步）：冷启动约 4.2 s，
  2.6 s 音频热态合成约 0.61 s，RTF ≈ 0.24。
- 参考音频：4 个内置音色的参考音频随插件包一起发，不需要联网下载；gsv.cpp 启动时
  会把包内 `assets/voices` 与当前自定义音色目录加进 `--allow-path`。
- 日语：一键包不带 pyopenjtalk 词典，插件自带 22.6 MB 词典并在首次启动时补进去，
  避免第一次日语合成去 GitHub 慢速下载。
- 自训练权重在 v1 明确不加载，面板提示「按参考音频零样本合成」；V5 的 GGUF 导出
  留待后续版本。
- 验证：433 个单测（含 gsv.cpp 外部服务、安装目录与日语词典的端到端用例）、`tsc --noEmit`、`npm run build`。

## 0.9.14

- Breeze Blue 的鉴权错误直接带排查步骤：401 说明是密钥缺失/格式不对/被删除/被禁用
  （浏览器登录会话也会 401），给出 API keys 页面和 `GET /v1/api-keys/current` 自查
  地址；403 提示检查套餐、音色归属和 key 访问范围；402 提示是 API Key 的额度上限，
  不是账户余额。
- 验证：416 个单测、`tsc --noEmit`、`npm run build`。

## 0.9.13

- 云端音色选择处补充说明：**发音语种由所选音色本身决定**；English / 日本語（先翻译）
  会把台词翻译成目标语言再合成，中文 / 粤语 / 自动识别按气泡原文送；拉取清单按当前
  语种过滤，语种本身在「台词与翻译」卡里改。
- 验证：415 个单测、`tsc --noEmit`、`npm run build`。

## 0.9.12

- **语音语言新增「粤语（直接照读）」**：合成时发 `text_lang=yue`，走运行时自带的
  Cantonese / Jyutping 前端（`唔該晒` → `m4 goi1 saai3`）。内置预设没有粤语参考，
  粤语档回退到中文参考；想要地道粤语口音，建议做一条粤语自定义音色。
- **「跟随原文」支持粤语识别**：`唔 / 咗 / 嘅 / 冇 / 佢 / 哋 / 喺 / 嚟 / 睇 / 嗰 /
  乜 / 嘢 / 咁 / 咩 / 㗎` 等粤语特征字命中时发 `yue`，其余汉字仍是 `zh`；参考台本
  的语言判断也支持粤语。
- 提示词明确粤语档要用粤语口语写台词；配置说明、README、云端音色语种显示同步。
- 验证：415 个单测、`tsc --noEmit`、`npm run build`。

## 0.9.11

- **云端语音新增 Kitta Audio（实验）**：走 OpenAI 兼容端点
  `https://kittaaudio.com/v1/audio/speech`（`kittaai.com` 同样可用），默认模型
  `fishaudio-s21pro-flash`，内置文档里的公开测试音色；支持从 `/audio/voices`
  拉取音色清单，语速按文档夹到 0.5–2，`response_format` 固定请求 `wav`。
- 接口文档已核对，但还没用真实密钥实测，面板标为实验；401/402/429 沿用现有的
  鉴权 / 额度 / 限流错误分类。
- 验证：410 个单测、`tsc --noEmit`、`npm run build`。

## 0.9.10

- **本机播放真正跟随系统默认设备**：留空「输出设备」时，每秒检查一次默认端点；
  耳机拔插、蓝牙断联重连后自动重开输出流，不再复用已经失效的旧流。
- **流存活检查与写失败恢复**：写入前检查 `isStreamRunning`，掉线立刻关流；`write`
  失败会关闭输出流并明确报错，下一句重新打开，不会再一个坏流拖死后面所有句子。
- **蓝牙刚连上时重试**：枚举为空或开流失败会隔 300 ms 再试一次，等 A2DP 就绪。
- **默认设备不再拿「列表第一个」凑数**：RtAudio 报不出默认 id 时，用 Windows
  Core Audio 的真实默认端点名匹配；匹配不到就明确报错。设备名匹配兼容大小写、
  多余空格与蓝牙重连后的「(2)」后缀。
- 指定了设备名时固定用它；设备不在会退回系统默认并记日志，插回来后自动切回。
- 验证：407 个单测、`tsc --noEmit`、`npm run build`。

## 0.9.9

- **「跟随原文（auto）」不再把语种交给运行时逐段猜**：上游 `text_lang=auto` 用
  fast_langdetect 逐段识别，中日共用汉字，`主人，`、`五十块。`、`一共五十块，`
  这类片段常被判成日语，于是同一句中文会中途变日语、`五十` 一直用日语读。
  现在 auto 按整行字符自己定语言：汉字 → `zh`，假名 → `ja`，韩文 → `ko`，
  纯拉丁 → `en`，判断不了才回 `auto`。中英混排仍走 `zh`，英文单词由运行时按英文读。
- 显式选中文 / English / 日本語 的行为不变；纯汉字写成的日语会按中文读（桌宠以中文为主）。
- 验证：406 个单测、`tsc --noEmit`、`npm run build`。

## 0.9.8

- **显卡探测失败不再当成「没有独显」（#18）**：WMI 被系统拒绝时，`GpuInfo` 返回
  `probe: 'failed'` 并保留原因；面板提示「显卡探测失败，请手动选择推理档或修复 WMI」，
  不再误报「没有检测到 NVIDIA 显卡」。WMI 失败时改用注册表
  `Control\Video\<GUID>\0000\DriverDesc` 兜底；`nvidia-smi` 失败也会把 `err.code` 写进日志。
- **NVIDIA 驱动太旧给出人话（#16）**：`torch` 抛
  `NVIDIA driver on your system is too old (found version 11040)` 时，面板与退出原因
  直接显示「驱动太旧（当前只支持 CUDA 11.4），显卡档需要 525 以上驱动」，并提示更新
  驱动或改用 CPU 档；`CUDA driver version is insufficient` / 找不到设备也各有提示。
- 验证：402 个单测、`tsc --noEmit`、`npm run build`。

## 0.9.7

- **音色表单报错就地显示**：参考音频时长错误放在「参考音频」输入框下面，台本错误在
  台本输入框下面，权重成对错误在权重字段下面；不再只往页面最底部丢一条报错。
- **分段下载失败时先停住其余段（issue #17）**：`Promise.all` 一 reject，其余三路其实
  还在写，`finally` 立刻删分片在 Windows 上会因文件被占用而失败，留下约 575 MB 的
  `.chunk*`，进度还会被旧分片的字节再累加一遍，于是显示 114%/116%。现在 catch 里先
  `abort` 并 `await Promise.allSettled`，等所有分片真正停下后再清理，进度不再虚增。
- **下载进度封顶 100%**：多来源重试 / 断点续传时 `done` 可能短暂超过 `total`，UI 的
  百分比和 `Job.status()` 都做了 0–100 截断，不会出现 114%。
- 验证：393 个单测、`tsc --noEmit`、`npm run build`。

## 0.9.6

- **火山引擎复刻音色 cluster**：自己复刻/克隆的音色要用 `volcano_icl`，系统音色用
  `volcano_tts`。面板集群输入加了这两个候选与说明；`Init Engine Instance failed` /
  `Fail to feed text` 的 500 错误现在直接提示是 voice_type / cluster 不匹配。
- **云端网络错误可诊断**：`fetch failed` 会带出 `err.cause` 的底层原因（DNS / 连接重置 /
  TLS / 代理等），并自动重试一次；Breeze Blue 偶发断连时不再只显示四个字。
- 其他厂商复核：Azure、MiniMax、ElevenLabs、MiMo、Fish、OpenAI 兼容的端点、鉴权、
  音色字段与响应解析未发现新问题。
- **重装运行时不再被推理服务锁住**：下载/解压期间服务可以继续用，真正替换 `runtime/`
  前自动停服并等文件句柄释放；替换期间禁止桌宠/接口按需拉起，装好后恢复。替换失败时
  提示检查任务管理器里残留的 python.exe。
- 验证：392 个单测、`tsc --noEmit`、`npm run build`。

## 0.9.5

- **切换云端厂商不会自动换密钥**：密钥目前是单份保存的，从 Breeze 切到火山时会把 `brz_…`
  当成火山 Access Token 发出去，表现就是 401/403。面板现在检测 `brz_` / `sk-` 前缀与当前
  厂商不符时给出警告，README 也写明「切换厂商要重新保存对应密钥」。
- 火山引擎面板补「APP ID / voice_type 缺失」提示；配合 0.9.4 的 Access Token、cluster、
  2.0 音色说明，把 401/403 的常见原因写在面板上。
- 验证：`tsc --noEmit`、389 个单测、`npm run build`。

## 0.9.4

- **火山引擎云端语音 401/403 排查**：面板把「云端密钥」按厂商区分，火山引擎明确要求
  控制台的 **Access Token**（不是 AccessKey ID / Secret Access Key / 方舟 API Key）；
  应用 ID 提示不是 AccessKey ID；集群提示标准 TTS 用 `volcano_tts`；音色提示填
  `voice_type` 而不是显示名。
- 选中火山引擎时显示专用说明；音色带 `_bigtts` 时提示「豆包语音合成 2.0 音色不支持
  V1 接口，会 403」。401/403 错误文本直接附带排查方向，不再只报状态码。
- README 增加火山引擎配置清单。验证：`tsc --noEmit`、`cloud.test.ts` 38 个用例、
  `npm run build` 全绿。

## 0.9.3

- **修多插件共用宿主时的 audify 原生崩溃**：Coopanion 的多个 World 跑在同一个
  Electron 主进程里，每个插件目录都带一份 `audify.node`；第二份被 `require` 时
  N-API 重复注册 environment cleanup hook，`node::AddEnvironmentCleanupHook`
  断言 `result.second` 失败，整个进程 `exit 134`，桌宠唱歌/说话时突然重启。
- 修复：`loadAudify()` 把加载结果挂到 `globalThis.__corticoAudifyBinding`，与
  DiffSinger / RVC 等插件共用第一份原生模块；没有其它插件加载时行为不变。
- 验证：`tsc --noEmit`、385 个单测、`check:audio` 全绿。

## 0.9.2

- **桌宠说话会自己拉起本机引擎**：`sovits_speak` 在本机服务没起时先启动并等预热完成（最多
  90 秒），再排队合成；覆盖「随 Coopanion 启动」关闭的冷启动、闲置回收后退出、服务意外停着。
  之前只有 `sleeping` 状态会唤醒，冷启动会一直回「Voice unavailable」。
- 启动超时或失败把服务端原因 / 超时说明直接回给模型，不再长时间无响应。
- **手动点「停止」仍是硬开关**：新增 `serviceHeld`，桌宠 / 对话页调用不会覆盖；面板「启动 /
  重启」会清除这个状态。配置文案与环境提示词同步说明。
- 云端模式和「已有服务地址」不变，仍按原逻辑检查可用性，不在本机启动。
- 验证：`tsc --noEmit`、385 个单测全绿；未改本机 9880 接口契约。

## 0.9.1

- 中文显示名改为「**大肥鱼语音全能包**」；英文显示名保持 `Better GPTSovits Voice — Fatfish` 不变。
- 简介加入溯源说明「原 GPTSovits 语音（`cortico-world-gpt-sovits-for-coopanion`）」，并列明现已全面支持
  本地 / 云端双引擎与 NVIDIA / AMD（ROCm，实验性）/ CPU 三种方案。
- 面板与配置页标题、README 首段、`describe.json` 的提示词标题同步新名；npm 包名、World id、
  配置字段名均未改动，已有配置不受影响。
- 验证：`tsc --noEmit` 通过；`vitest run` **28 文件 383 例** 全过；`build` 产出 `dist/webui.js` 92.8 KB；
  `check:audio` 通过；`describe:extension` / `check:extension` 通过。

## 0.9.0

- **云端多厂商**：「服务商」下拉支持 自定义（OpenAI 兼容）、OpenAI、Breeze Blue、Azure、MiniMax、
  ElevenLabs、火山引擎、小米 MiMo、Fish Audio（实验）。地址、默认模型 / 音色、鉴权头与返回格式按厂商适配；
  只接受 WAV，厂商回 mp3 时直接报错。暂未在面板开放的服务商不显示在下拉里，旧配置会自动回退到
  「自定义（OpenAI 兼容）」，地址、模型与音色仍可正常使用。
- **音色清单**：拉取按当前语种过滤（台词语种是「自动识别」时按当前台词推断），可加关键词
  （Breeze Blue 走服务端搜索，其余厂商本地排序）。每页 7 条，带上一页 / 下一页与「第 x / y 页」；
  选中的音色在别的页时页脚会提示页码并可一键跳转。清单可整块收起 / 展开，收起不改变选中、也不重新发请求。
- **无清单来源的手填入口**：OpenAI 官方、MiniMax、火山引擎、小米 MiMo、Fish Audio 在清单下方给一行
  「音色 id」+「保存云端音色」；id 为空时按钮禁用，保存复用「使用」的写入逻辑，立刻写配置并选中。
  有清单端点的厂商（自定义 OpenAI 兼容、Breeze Blue、Azure、ElevenLabs）不显示这一行。
- **云端气泡时序**：`sovits_speak` 在云端改为等整句音频真正返回并写进声卡后才回执，气泡与开口同步；
  失败、超时或被 `sovits_hush` 打断都会立刻结束等待，错误照旧可见。本地仍是首块音频进声卡就回执（至多 3 秒）。
- 验证：`tsc --noEmit` 通过；`vitest run` **28 文件 383 例** 全过；`build` 产出 `dist/webui.js` 92.8 KB；
  `check:audio` 通过；`describe:extension` / `check:extension` 通过。

## 0.8.8

- **移除「通用输出端口」**（0.8.4 加入的出站推送）：本机 23 个扩展与 npm 上音频相关包里没有消费者，
  功能与它的配置、面板卡片、测试音频按钮、非本机地址提示一并删除；`src/push.ts` 与 `tests/push.test.ts` 删除。
  - 旧配置里的 `pushEnabled` / `pushUrl` / `pushToken` 会被**静默忽略**（不报错、不影响其他字段），
    之后保存的 `config.json` 不再写出这三个字段。
  - 入站接口（`httpApi` / `httpPort` / `httpToken` 与 `http-tts.ts`）不变。
- **入站引导补一句**：「本机语音接口（通用）」卡片下方新增一行——地址填 `http://127.0.0.1:<端口>`，
  设了令牌再带 `Authorization: Bearer`；本机插件通常直接填这个地址、不用带路径（figure 的「GPT-SoVITS 地址」、
  qq-final 的「语音模型网址」）。

## 0.8.7

- **「本机语音接口（通用）」钉在联动页最顶上**：排在所有卡片之前，开关就是主开关——关着时端口与令牌置灰，
  卡片小字改说「开关关闭时端口与令牌不生效」，不再让人以为填了就在用。
  - 开关与端口**即时生效**：面板保存 `httpApi` / `httpPort` 后当场停/起或重绑，不用重启 World
    （`setConfigValue` → `reconcileHttpApi`）。关掉就真的停止监听。
  - 卡片每 2 秒读一次 `httpApiState`，显示「正在监听 127.0.0.1:9880」或没起来的原因。
- **端口被占用说人话**：绑定失败时抓 `EADDRINUSE`，面板直接显示「端口 9880 被别的程序占用 / 正被本插件的推理地址占着
  （api_v2 默认也是 9880），把上面的端口换成 9883 之类就会立刻重试」，同时仍留一条 warn 日志。
  撞的是本插件自己填的推理地址时会说具体是哪一种。
- **多客户端并发**：现有实现本来就是 FIFO 串行（`http-tts.ts` 的 `run()` 链），一次只合成一句、不换权重；
  本次不重复造队列，只把「并发上限 1、排队 + 合成合计 120 秒、超时回 502、共用当前音色」写进卡片小字。
  真机两路并发实测：两路都 200，分别 2.09 s / 3.76 s 完成，墙钟 3.76 s ≈ 两段之和，没有交叠、没有 500。
- 字段名、默认值、`link` 分组与运行语义不变，不迁移旧配置；中英文案同步。

## 0.8.6

- **「开放本机语音接口」从 QQ 卡片移出**。核实后确认 `httpApi` 是**全局入站接口**：在 `127.0.0.1:<httpPort>` 上暴露
  `/health`、`/models`、`/audio/speech`、`/tts`，任何会自己合成语音的插件都能来取，不是 QQ 专用；
  之前只是自定义面板把它摆在了「新版 QQ 插件」卡片里。
  - 面板新增通用卡片「本机语音接口（通用）」承载 `httpApi` / `httpPort` / `httpToken`；「新版 QQ 插件」卡片只留
    `channelVoice` 与对接指南。
  - 字段名、默认值、原生配置分组（`link`）与运行语义全部不变，不迁移旧配置。
  - 中英文案改成不绑定 QQ 的说法，并在卡片与 README 里说明：`httpApi` 是入站（别人来取），任何会自己合成语音的插件都能用。
- 验证：`tsc --noEmit` 通过；`vitest run` **26 文件 314 例** 全过；`build` 产出 `dist/webui.js` 77.5 KB；
  `check:audio` 通过；`describe:extension` / `check:extension` 通过；0.8.6 已装进本机宿主并核对哈希。

## 0.8.5

- **已配置后收起引导卡**：本地引擎下只要已经处于可用状态（自备目录校验通过且含 `tools/portable_runtime.py`、
  已有服务地址已填、或托管运行时就绪），「你已经装过 GPT-SoVITS 了吗」不再完整出现，只保留一行
  「当前：… · 路径」和「更换目录 / 改用已有服务」；点开才铺开完整引导，改完自动收起。
  未配置、检测失败、缺 `portable_runtime.py`、权重不配对时仍显示完整引导；0.8.4 的「识别到权重改陈述式标题」继续生效。
- **目录改点选**：接入宿主面板的原生选择器（`ctx.pickPath`，本机宿主 build 已确认支持），主按钮
  「选择目录…」弹出系统目录对话框，选中后回填只读框并**立即检测**；取消、关闭或选择器不可用时静默返回，
  不改配置、不报错。路径框默认只读，「手动输入路径」作为次要入口默认收起，点开才可粘贴（老用户与无 GUI 场景）。
- 验证：`tsc --noEmit` 通过；`vitest run` **26 文件 314 例** 全过；`build` 产出 `dist/webui.js` 78.1 KB；
  `check:audio` 通过；`describe:extension` / `check:extension` 通过；0.8.5 已装进本机宿主并核对哈希。

## 0.8.4

- **引导卡提问收紧**：本地引擎下已选定有效目录并识别出权重后，顶部标题从「你已经装过 GPT-SoVITS 了吗」改成陈述式
  「本机 GPT-SoVITS 目录」，副标题同步换成已识别到目录与权重；未选目录仍保持提问，检测失败 / 缺 `portable_runtime.py` /
  权重不配对的说明与按钮都不隐藏。

## 0.8.3

- **多连接分片下载**：`fetchVerified` 对 ≥16 MiB 的文件（运行时整包、分片、主要权重）默认开 **4 路 Range 并发**，
  每段落到独立临时文件、按序合并，再走原有的大小与 SHA-256 校验；服务端不认 Range 或某段失败时自动退回单流。
  续传语义不变：断点字节保留，分段只补剩余区间；校验失败仍然删掉重下。实测魔搭与 hf-mirror 均返回 206，
  本机单流约 1.0 / 1.6 MB/s，4 路约 2.7 / 6.0 MB/s。
- **pip 第二源**：训练依赖按 **阿里云 → 清华 → 官方 PyPI** 依次尝试，前两个镜像互为备份，
  都失败才回官方；面板日志会写明当前用的是哪个源。
- **权重源测速择优**：不再写死 hf-mirror 优先。下载权重前按主机实测速度排序（每个主机读 512 KiB、4 秒超时），
  结果缓存在数据目录的 `source-speed.json`，12 小时内不重复测速；全部测速失败或超时时保持清单原顺序，
  照样逐个来源回落。
- **CPU 整包补 GitHub 加速前缀**：`catalog.ts` 里 cpu 档的 GitHub 整包在官方 `github.com` 之后追加
  `https://ghfast.top/…` 与 `https://gh-proxy.com/…`，与 cuda / rocm 分片一致。
- 测试：新增 `fetchVerified` 分段 / 回退 / 续传 / 校验失败、测速排序、CPU 来源共 9 例，全量 **308 例** 通过。

## 0.8.2

- **训练依赖按版本判定（issue #14 漏网分支）**：`depsReady()` 之前只看 `site-packages/gradio` 目录是否存在，
  用户手动装了 `gradio 6.31.0` 时仍显示「已就绪」，启动才失败。现在读 `gradio-4.*.dist-info` 判定版本，
  口径与依赖清单里的 `gradio<5` 对齐（`funasr` 同样按 `>=1.3.7` 判定）；版本不符或只有目录没有
  `dist-info` 一律算未就绪，面板会给「安装训练依赖」入口把版本装回去。不额外起 Python 进程。
- **运行时 GitHub 分片补加速源**：`catalog.ts` 里 cuda / rocm 的 part0–part2 在官方 `github.com` 之后
  追加 `https://ghfast.top/…` 与 `https://gh-proxy.com/…` 两条回落来源；来源顺序只影响尝试次序，
  SHA-256 整包校验与断点续传逻辑未改。
- **下载来源可见**：下载过程中面板的状态行 / 训练日志会写明当前来源主机（魔搭、hf-mirror、github.com、
  ghfast.top、gh-proxy.com），切换来源时也能看出来，不再只有进度条。
- 测试：`tests/trainer-deps.test.ts` 增补 gradio 6.x、funasr 1.2、缺 dist-info 三个分支（共 10 例），
  全量 **299 例** 通过。

## 0.8.1

- **修复训练依赖假就绪（issue #14）**：`depsReady()` 原来只比对标记文件里的运行时版本与清单修订号，
  且标记全局一份、不记录装到哪个目录。运行时目录被重装/换档（cuda ↔ cpu）整目录替换后，
  包没了但标记还在，面板仍显示「训练依赖：已就绪」，启动 `webui.py` 才抛 `ModuleNotFoundError`。
  - 现在必须**实测当前运行时目录**的 `runtime/Lib/site-packages` 里确有 `gradio` 与 `funasr` 才报就绪；
  - 标记文件新增 `dir` 字段并绑定具体运行时目录；换档、卸载重下、换目录后自动失效；
  - 旧标记没有 `dir` 字段，一律视为过期（点一次「安装训练依赖」即可重新绑定，不会卡死）；
  - 启动失败原因（`No module named …`、进程退出、超时）直接显示在训练面板上，旁边就是「安装训练依赖」按钮，
    不再只写进折叠日志。
- 测试：新增 `tests/trainer-deps.test.ts`（7 例），全量 **296 例** 通过。
- 真机核对：本机旧标记下 cuda 档有 `gradio`/`funasr`、cpu 档两者都缺；新逻辑在绑定 cuda 后给出
  cuda 就绪 / cpu 未就绪，复现并修掉了「同一份标记两边都报就绪」。

## 0.8.0

- **已有 GPT-SoVITS 直接接入**：选了「本地」引擎后，面板会问「你已经装过 GPT-SoVITS 了吗」，
  三条路都放在这里，默认展开「选目录」，不必先下载运行时：
  - **有，选目录**：粘贴或自动找候选目录 → 检测（`api_v2.py` + 自带 `runtime` Python）→
    列出成对的 GPT `.ckpt` 与 SoVITS `.pth`（按文件名主干配对、读 `.pth` 版本头）和 3–10 秒参考音频 →
    点「用这个目录」。识别逻辑在新增的 `src/gptsovits-folder.ts`，只读、不写用户目录。
  - **已经在跑服务**：填地址 →「测试连接」才试连一次（`GET {base}/docs`），不自动扫 9880；
    连上才写进 `serverUrl`。地址不在本机时明确提示：「换权重与参考音频的路径在对面不存在，只提示不改」。
  - **都没有，下载托管**：回到原来的托管运行时，点「安装」即可。
- **缺 `tools/portable_runtime.py` 的整合包**：检测时直接说明起不了 `api_v2`，并引导先开
  `go-webui.bat`，再回来选「已经在跑服务」，不再让人对着 `ModuleNotFoundError` 猜。
- **配置字段不变**：仍然只写 `runtimeDir` / `serverUrl` / `weights` / `voice.audio`，没有新增字段或迁移；
  「已有服务」在跨机地址下换权重只记警告、不改对面权重（同机才真正生效）。
- **复验修复**：
  - 「自动找一找」改为异步、每个根目录限时 1.5 秒：实测失效的 `G:\` 会让 `existsSync` 卡 21 秒，
    原实现点一下面板冻 63 秒。
  - 权重配对允许**主干完全相同**的短名字（如 `foo-e10.ckpt` ↔ `foo_e8_s100.pth`），不再被 4 字符前缀门槛漏掉。
  - 选目录时同时选了权重和参考音频，会把这对权重落成一个自定义音色并切过去；否则官方预设会忽略全局自备权重，
    面板说「用上权重」但合成不生效。只选权重不选参考音频时明确提示这次不生效，且不建音色。
- 测试：新增 `tests/gptsovits-folder.test.ts`（22 例）与 `tests/world-folder.test.ts`（7 例，覆盖写入、
  自定义音色、探测三态与跨机守卫），全量 **289 例** 通过。

## 0.7.5

- **播放预缓冲（可选，默认关闭）**：新增「输出 → 播放预缓冲比例」（0–0.62，步进 0.01，默认 0，
  即保持原来的「第一块就播」）。开启后只在实测本机生成慢于播放（RTF > 1.05）时生效：先攒够本句
  预计时长的这个比例再开播；首句没有实测样本、生成快于播放、系统播放器或云端语音都自动跳过；
  从第二句起按最近几句的「秒/字 + RTF」自适应。门槛封顶 2.4 秒，保证气泡不会早于声音。
  缓冲只吸收「开头慢、后面快」的爬坡与抖动，消不掉整句平均慢于播放的尾段缺口。
- **0.7 系列首次发布**：本版把 0.7.0–0.7.4 的云端语音引擎一并带上（本地 / 云端手动切换、
  OpenAI 兼容 `POST {base}/audio/speech`、密钥 AES-256-GCM 加密存盘、云端音色清单与拉取、
  失败原因可见、云端兼容性提示）；本地链路与 QQ / RVC / 唱歌的既有行为不变。
- 测试：新增播放预缓冲门槛 9 例与配置范围断言，全量 **260 例** 通过。

## 0.7.4

- **云端音色兼容性提示**：接口不是 OpenAI 时，清单里的 OpenAI 官方音色（`alloy` / `echo` / `fable` / `onyx` /
  `nova` / `shimmer`）会带上「（OpenAI 官方）」标记；选中的正是这类音色时，云端卡顶部显示黄色说明，提示厂商
  很可能不支持并引导换成厂商音色或拉取清单。只提示、不硬拦，保存与合成行为不变。
- **云端失败可见**：上一次云端合成失败的原因（如厂商 400 不认该音色）直接显示在「音色」页云端卡（红色）；
  改地址 / 模型 / 音色或切换引擎时自动清除，避免旧错误一直挂着。此前该信息只落在「语音」页试听区，
  而试听区在云端模式下是隐藏的。
- **设置项小字**：云端地址、模型、音色、超时、密钥，以及「添加云端音色」表单下都补了一行中英双语说明，
  写明默认值 / 留空行为 / 必填与格式要求。

## 0.7.3

- **云端音色默认值（减少手工填写）**：清单为空且接口地址是 OpenAI 官方（`api.openai.com`）时，
  自动列出 6 个官方音色并默认选中 `alloy`；填好密钥即可出声。默认值按地址计算、不写盘，
  换到第三方服务商不会残留；已维护清单或显式选过音色的老配置完全不受影响。
  这个「默认值随服务商走、必填压到密钥」的取舍参考了
  [`cortico-world-voice-qq`](https://www.npmjs.com/package/cortico-world-voice-qq) 的做法（MIT），未移植其代码。
- **从服务商拉取清单**：「音色」页云端分组新增「从服务商拉取清单」，请求 `GET {base}/audio/voices`；
  支持裸数组、`{voices}`、`{data}` 与 `voice_id` 字段，成功就合并并选中第一个；404 / 401 / 网络错误
  给出可读提示，仍可手动添加。错误文本里的密钥会脱敏。
- **一致性**：就绪判断、面板显示与实际合成统一使用「生效音色」，UI 与请求不会再出现「显示 A、合成用空」的偏差。

## 0.7.2

- **「音色与台词」页并入「音色」页**：语音语言、翻译地址 / 密钥 / 模型、语速、种子、提示词语言搬进「音色」页底部的
  「台词与翻译」卡，值与选项仍走同一份 schema 与 `setConfigValue`，行为不变；确认搬完后移除整个「音色与台词」页签，
  控制台只剩「语音 / 输出与保存 / 与其他插件联动 / 推理服务 / 音色 / 训练」。
- **编辑音色不再被推理档卡住**：保存自备权重时只校验文件本身（成对、扩展名、存在性、`.pth` 版本头是否受支持），
  不再因「权重版本与当前推理档不一致」拒绝保存。文件结构有问题仍然当场报错，不会把坏路径存进列表。
- **换音色自动对齐推理模型**：选用 / 新增 / 编辑选中音色时，按 SoVITS 权重头的版本自动改「模型版本」，
  并在面板提示「已为你切换到 X 推理模型」。CPU 档强制 v2ProPlus、切不过去时改提示冲突（不谎称已切换）。
- **启动兜底**：启动时若推理模型与所选权重的版本不一致（手改配置或旧配置遗留），写一条启动警告，
  并在「语音」页顶部与「音色」页显示红字；已选云端引擎时不提示。保存不拦，但冲突在页面上看得见，
  不会等到合成时才发现。

## 0.7.1

- **语音引擎改成「语音」页顶部的下拉**：放在第一层级，新装第一件事就是选本地还是云端，之后随时可改；
  不再用「音色」页的两颗单选。
- **没选引擎时不显示任何引擎设置**：只给一条「先选择语音引擎」的提示；选好后只显示所选引擎对应的设置，
  另一个引擎的设置整组隐藏。「音色」页的本地/云端两张卡也按同样规则显隐；「与其他插件联动」等通用设置不受影响。
- 新装默认不再预选「本地」（`ttsEngine: ""`）；老配置里的 `local` / `cloud` 一律视为已选择。
  未选择时合成仍按本地走（与旧版默认一致），自动拉本地服务则等选到本地后才发生。

## 0.7.0

- **新增云端语音引擎（可选）**：手动切换「本地 / 云端」；云端调用 OpenAI 兼容的 `POST {base}/audio/speech`，
  不依赖本地运行时与权重，本机播放、9880 本地语音接口与 QQ 语音条共用同一份云端音频。
- **「音色」页新增引擎单选与云端分组**：接口地址 / 模型 / 音色 id / 超时、密码输入框（保存后只回显掩码，
  留空或提交掩码＝不修改）、云端音色清单的增删与切换；本地仍管理预设与自定义音色，切到云端时该组隐藏。
  旧宿主没有 `ui.foldSheet` 时退回普通卡。
- **密钥只加密存盘**：AES-256-GCM 写入插件数据目录；主密钥优先取部署 `.env` 的 `CORTICO_SECRET_KEY`，
  缺失时自动生成并追加（写前备份），再退回 `data/secrets/master.key`；`config.json` 只有掩码，
  错误文本里的密钥会脱敏成 `[redacted]`。
- 云端只接受 WAV（显式 `response_format: wav`）；没有首块流式，整段返回后播放；
  401/402/429 与 DNS/连接失败分别给出提示。
- 测试：新增 `tests/cloud.test.ts`（URL 拼装、错误映射、脱敏、非 WAV）与 `tests/secret-store.test.ts`
  （加解密往返、掩码、主密钥缺失写 `.env`、损坏 / 换钥 / clear）；顺带修了 `clear()` 留空文件、
  导致「已设置但解不开」的问题。

## 0.6.10

- **切换音色会立刻换权重**：以前只在下一句合成前才比对权重，且「官方音色」会继续吃全局自备权重
  （全局权重停在「祀」上时，切回 dfy/xll 听起来还是祀）。现在：
  - 选中/新增/编辑/删除音色后立刻调 `/set_gpt_weights` 与 `/set_sovits_weights` 换过去，并清掉上次失败标记；
  - 官方音色（xll / dfy / female / male）不再继承全局自备权重，一律落回当前「模型版本」的底模
    （官模 LoRA 在 0.5.3 / 0.5.9 已分别撤掉，现在只剩参考音频 + 零样本）；
  - 权重签名带上版本与「底模」，在「自备 ↔ 底模」之间切换也能识别出来。
- 说明：自定义音色自带权重优先于全局权重；全局权重只在这两类之后兜底（没有自带权重的自定义音色/自定义音频）。
- **新增「系统播放器（安全模式）」音频后端**（issue #13）：个别声卡驱动在 audify/RtAudio 的 `openStream` 里
  原生访问违例（`0xC0000005`，故障模块 `msvcp140.dll`），整个 Core 进程被终止、主程序 3 秒后自动重启，
  JS 层 `try/catch` 接不住。现在「音频后端」可选 `system`：完全不加载 audify，整句写成 WAV 交给系统播放
  （Windows 用 PowerShell 的 `SoundPlayer`、macOS 用 `afplay`），切句靠终止播放子进程。本机实测 4.2 s 音频
  5.6 s 播完（含 PowerShell 启动约 0.4 s）。默认仍是 `auto`，其他机器不受影响。

## 0.6.9

- **「模型版本」「音频后端」在配置页恢复成下拉**（市场讨论区 @Sillyhou 报告）：自定义配置页的 `x-options` 解析
  （`world.ts` 的 `optionsFor()`）只登记了音色 / 文本语言 / 提示词语言 / 推理档 / 输出设备五种，`modelVersionOptions()`
  与 `audioBackendOptions()` 落到 `default: undefined`，前端只在 `options.length` 非空时画 `select`，于是退化成手填框。
  现在两条都接上，并把这套解析抽成导出的 `panelOptionsFor()`，配置页与 `definition.ts` 共用一份，少一个 case 就会被测试抓到。
- **旧的手填值不再把 World 拖死**：0.6.8 之前在输入框里存过 `V2 Pro Plus` 这类显示名，升级后 `resolveModelVersion()`
  原样返回，`MODEL_FILES['V2 Pro Plus']` 是 undefined，`baseReady()` 的 `.every` 直接抛
  `Cannot read properties of undefined`。现在 `normalizeVoiceModel()` 把显示名 / 大小写 / 空格连字符变体归一成
  `auto` / `v5turbo` / `v2ProPlus`，认不出的值按 `auto` 处理并在启动日志提示一次；面板也按归一后的值显示，
  下拉能直接选中。`WeightsJob` 另加了「版本 key 不认时按空表处理」的兜底，`baseReady()` 不再抛。
- 测试：新增 `tests/config-options.test.ts`（四个 `x-options` 源的断言）与三条归一化用例；**19 文件 212 例全过**。
- **文案口径修正**：删掉对底模音色的主观描述，只保留可测信息。README 补了本机实测速度表——
  RTX 5070 Ti Laptop、同一句 30 字、`dfy`、不开 RVC：显卡档 V5 turbo 1.72 s / V2 Pro Plus 1.90 s（只差约一成），
  CPU 档 V2 Pro Plus 7.74 s（RTF 1.22）。CPU 上 V5 turbo 的说法改成「未实测、社区反馈不可用」，删掉未经复现的秒数。

## 0.6.8

- **QQ Bot（`cortico-world-qqbot`）的「文字 + 语音条」**：新增开关「QQ 机器人语音条」（`qqbotVoice`，默认关）。
  打开后提示词规定：在 QQ 里发语音时先 `sovits_speak` 带 `silent: true` 静音合成，再把回执里的 `[blob …]`
  填进 `qqbot_send_message` 的 `voice`，文字与语音条同一条消息发出，本机不出声。qqbot 只接受宿主句柄或
  公网 URL，**本机 9880 它取不到**，所以这条路只走附件句柄；需要 FFmpeg（qqbot 侧把 WAV 转 SILK），
  语音仅在私聊与群可用，单条上限 20 MiB。
- **NapCat 那条路保持不变、文案收紧**：`channelVoice` 只对旧 QQ 插件（`cortico-world-qq-final` /
  NapCat）的 `qq_send` 生效；它和 `qqbotVoice` **可以同时开**，两条规则按回复工具名分开，不再互相覆盖。
  `channelVoice` 开着但「开放本地语音接口」没开时，启动日志会提示一次。
- **「与其他插件联动」页改成可折叠卡片**：每个插件一张卡（新版 QQ、QQ Bot、旧版 QQ、DiffSinger、RVC），
  折叠时右侧一行摘要（`接口 已开启 · 端口 9880 · 令牌 未设置`、`语音条 已开启`、`已开启 · http://127.0.0.1:9881`），
  展开后是该插件的选项与对接说明。折叠状态交给宿主的 `foldSheet`（存面板 memo，与听搭子设置页同一套原语），
  摘要随保存即时刷新；旧宿主没有这个原语时自动退回普通卡。
- **两个 QQ 插件的地址不能混用**（实测踩坑）：QQ Bot 的消息地址是 `c2c:<OpenID>`（可能是一长串十六进制），
  旧插件只认 `private:<纯数字QQ号>` / `group:<群号>`；把 OpenID 填给 `qq_send` 会被判「目标地址无效」，
  消息直接发不出去。提示词现在明确要求「按投递消息的插件选回复工具、地址原样照抄」，
  并在工具描述里各写一遍。
- README 增加两条通道的步骤、对比表与限制（FFmpeg、20 MiB、频道只收图片）。

## 0.6.7

- **ROCm 档「中文里夹英文」整句失败**（市场评论区 @ANGOSUNG，0.6.3–0.6.6 均可复现）：0.6.3 的补齐把语料下到数据目录、
  再用 `NLTK_DATA` 指过去，但上游 `tools/portable_runtime.py` 在 `activate()` 里把 `NLTK_DATA` **硬赋值**成
  `<运行时>/runtime/nltk_data`（`RUNTIME_DIR = PROJECT_ROOT / "runtime"`），而 ROCm 运行包里没有这套语料，
  于是补齐被完全抵消——中文里夹一个英文词就 `LookupError: averaged_perceptron_tagger_eng`，整句没有声音。
  现在补齐后会把语料**复制进运行时那个目录**（已存在的文件不覆盖，运行包自带的优先），预检也从只看 `cmudict`
  扩到 `cmudict` + `averaged_perceptron_tagger_eng` 两项。已装好的用户更新插件后自动生效，不用重下运行时；
  重下运行时也不会再复发（每次启动都会重新检查并同步）。
- **AMD 支持名单补全**（#12 来信触发核查）：官方 Windows 矩阵内、四套内核已覆盖的同架构型号全部进 ROCm 档——
  RX 7900 XT / 7900 GRE / PRO W7800（gfx1100）、RX 7800 XT / 7700 XT / PRO W7700（gfx1101）、RX 9070 GRE（gfx1201）。
  这些卡与已在名单的型号共用同一套内核，不用重下运行时。识别时忽略 WMI 名字里的 `(TM)` 与多余空格
  （部分 OEM / 板卡固件的名字带这些修饰）；RX 9060 XT 本就在名单内，「大地之神」这类板卡系列名不影响识别。

## 0.6.6

- **macOS 正式可用**（#5）：`os` 加上 `darwin`，市场在 Mac 上也会展示。macOS 走「自备运行时目录」，
  不下载内置运行时（内置包仍只有 win-x64），播放交给系统 `afplay`（整句播放、无设备选择、音量走 `afplay -v`）。
  已在 Apple M3 上实测：自备运行时起服务约 11 s、试听出声、闲置停服后自动拉起、`api_v2.py` 保持上游原样即可
  （解释器参数用 `-s` 而不是 `-I`，否则 `-E` 会忽略 `PYTHONPATH`，`import tools` 失败）。
- **本地语音接口回传计时**（#7）：9880 的响应头多了 `x-sovits-first-chunk-ms`（首块就绪耗时）、
  `x-sovits-synthesis-ms`（整句合成耗时）、`x-sovits-duration-ms`（这段音频的实际时长），
  对方插件可以据此按真实时长撑气泡、按真实延迟安排开播。
- **市场简介改短，突出 AMD 支持**：一行说明「支持 AMD（ROCm，实验性）与 NVIDIA 显卡、没独显自动 CPU」，
  其余细节留给 README 与面板。
- `scripts/analyze-noise.py` 支持流式 WAV（RIFF 长度是占位值也能读），并补了「裸 PCM 用 `--rate/--channels`」的说明（#6）。
- 致谢：@ink1453 提交 macOS 平台层（PR #10）并在 Apple M3 上完成验收；@aiAsuka 的音频探针判据修掉了 0.6.4 的静音回归。
  完整名单见 [CONTRIBUTORS.md](CONTRIBUTORS.md)。

## 0.6.5

- **修 0.6.4 的静音回归**：0.6.4 的「后端探针」把**两帧**静音写给了 audify（`write()` 只接受正好一帧），
  抛出的 `Invalid size of the PCM data!` 被 catch 吞掉 → 两只后端都被判成「开流成功但没在跑」→
  **0.6.4 在 Windows 上完全没声**（与 `audioBackend` 取什么无关；从 0.6.3 升上来会突然哑掉）。
  现在探针只写一帧，长度统一走 `oneFrameBytes()`（与播放路径同一套算法），而且**探针自己失败不再判后端死刑**，
  只记一行 warn 后放行；只有「流真的停了」才换下一个后端。
- **自备运行时不再要求改 `api_v2.py`**：解释器参数从 `-I` 改成 `-s`（`-I` 会把脚本目录踢出 `sys.path`，
  还连带 `-E` 忽略 `PYTHONPATH`，自备运行时的 venv python 因此 `import tools` 失败），同时给子进程带上
  `PYTHONPATH=<运行时目录>`。上游 `api_v2.py` 在设置
  `sys.path` 之前就 `from tools.portable_runtime import …`，而 `-I` 不把脚本目录放进 `sys.path`，
  macOS 实测会 `ModuleNotFoundError: No module named 'tools'`。
- **缺权重时点名缺哪个文件**：启动失败原因里附上 `pretrained_models` 下缺失的文件，并提示 CPU 档需要
  `v2Pro/s2Gv2ProPlus.pth` 与 `sv/pretrained_eres2netv2w24s4ep4.ckpt`。
- README 的 macOS 权重清单改正（CPU 档是 V2 Pro Plus，不是 V5 turbo），并写明新句**排队**、不打断正在播的那句。

## 0.6.4

- **自备运行时预检**：启动前检查解释器与 `api_v2.py`，缺了直接报完整路径（macOS 是 `runtime/bin/python3`），
  不再等 `spawn` 抛一个没上下文的 `ENOENT`。为 #5 的 macOS 实测准备。
- **「自动」能识别「开流成功但没声音」的机器**（#8）：开流后写两帧静音、等 120 ms 查 `isStreamRunning()`，
  停了就换下一个后端（WASAPI 在这类机器上约 100 ms 内自己停掉）。显式选的档失败时仍如实报错，不偷偷改。
- **音频后端配置归一化**（#8）：`DirectSound`、`WASAPI`、`ds`、带空格都能认；认不出的值记一行 warn 按 `auto` 处理，
  不再静默退回 WASAPI。配置描述里写明手填用小写 `directsound`。

## 0.6.3

- **ROCm 档不再因为一个英文单词整句失败**：0.6.0 的 ROCm 运行时漏打了 NLTK 语料，台词里夹英文时
  `nltk` 找不到 `cmudict`，整句报 `tts failed: Resource 'cmudict' not found`（中文纯汉字不受影响）。
  现在启动前检查运行时有没有 `nltk_data/corpora/cmudict`，缺了自动下 9.5 MB 补齐包到数据目录并设
  `NLTK_DATA`；构建脚本也加了校验，缺语料直接不打包。
- 连接断开重试、失败日志里的 `tier` / `streaming` 仍是 0.6.2 的行为，本次不动。

## 0.6.2

- **ROCm 档连着说话不再断**：0.6.1 在 RX 9070 上「试听正常、实际台词频繁 `terminated`」。根因是长句被切成多段后
  走流式返回，服务端从第二段起把连接关掉；这一档改成 `cut0` + 非流式（整句一次算、一次返回），和短句试听的形态一致。
  代价是首音晚 1–2 秒，换稳定。其它档位不变（仍是 `cut2` + 流式）。
- **连接被断开时会重试一次**：`terminated` / `socket hang up` / `ECONNRESET` 这类连接层错误重发同样请求，
  不再误走「去掉标点」那条路；失败日志补上当前档位与流式模式，方便下次定位。
- **macOS 支持（自备运行时，尚未放开市场）**：内置运行时包仍然只有 win-x64，macOS 在配置里填「自备运行时目录」
  （`runtime/bin/python3` + `api_v2.py`）即可用；播放改走系统自带的 `afplay`（不再依赖随包的 win32-x64 audify 预编译件），
  `write()` 先攒 PCM、`flush()` 整段落成临时 WAV 排队播，`cut()` 停掉正在播的那条并清队列。
  推理服务按平台选解释器（Windows `runtime/python.exe` / macOS `runtime/bin/python3`）、PATH 用平台分隔符，
  macOS 子进程放进独立进程组、停服务按组收，不留孤儿进程占端口；权重目录在非 Windows 上建普通目录符号链接。
- **非 Windows 不再跑 Windows 专有探测**：显卡探测（`powershell` / `nvidia-smi`）直接短路成「没有独显」，
  ROCm 的长路径预检（读注册表）跳过；配置里的推理档只留「自动 / CPU」，音频后端只留「自动」，
  面板说明改成「需自备运行时，播放走 afplay」。
- `package.json` 的 `os` **仍是 `["win32"]`**：代码已并入 0.6.2，但等 Apple 芯片真机实测通过再放开市场。

## 0.6.1

- **模型版本改成下拉**：不再让人手填，固定三个选项（跟随推理档 / V5 turbo / V2 Pro Plus），写错值也不会进配置。
- **短句不会再被整段吞掉**（#11）：切句方法从 `cut5` 改成 `cut2`。`cut5` 逐标点切，像「晚安，」这种 2–4 字碎片会被
  api_v2 当成无效片段跳过，声音里直接少一段；`cut2` 按 50 字凑句，既不出超短碎片，长台词也仍会分块。
- **WASAPI 不灵时有退路**（#4、#8）：新增「音频后端」（自动 / WASAPI / DirectSound）。自动先试 WASAPI，
  枚举不到设备或打不开就退 DirectSound；默认设备从枚举结果里挑（不再拿 RtAudio 的 0 去开流），
  全失败时把每个后端的原因一起报出来。有的机器 WASAPI 能开流但没声音，这时手动选 DirectSound。
- **接权重目录失败不再拖垮整个 App**（#9）：启动时联接失败会变成「接不上权重目录（错误码）」的可读状态，
  只影响当前这一档，不再把异常冒到宿主。

## 0.6.0

- **AMD 显卡多了一档 ROCm 推理**：官方 Windows 矩阵里的 A 卡（RX 9070 / 9070 XT / 9060 XT / AI PRO R9700 /
  7900 XTX / PRO W7900 / RX 7700）可以像 N 卡一样在本机用 V5 turbo 跑，不再只能退回 CPU 档。
  「自动」档的顺序是 NVIDIA 显卡档 → 官方矩阵内的 A 卡走 ROCm 档 → 其余 CPU 档；显式选了哪档就照哪档。
  ROCm 是**独立目录** `runtimes/gpt-sovits/<版本>/rocm/`，共享的 `cuda` 目录一个字节都不动
  （RVC、DiffSinger 用的是同一份运行时）。
- **装之前先看两件事**：ROCm 的内核库文件名会撞 Windows 的 260 字符上限，安装前检查目标路径与长路径开关；
  没开就明确拒绝并给出开启命令，由操作者自己决定，插件不改注册表、不装驱动。默认装在
  `Program Files` 下的路径本身就超限，所以这一档基本要求先开长路径。
- **MIOpen 走快速启发式**：Windows 上 MIOpen 默认每换一句都重新 benchmark 全部 solver（社区实测换句 9.18 s），
  插件拉起推理时带 `MIOPEN_FIND_MODE=FAST` 与可写的缓存目录（同一实测 3.22 s）。
- **按架构挑独显**：启动前跑一次设备探针，按 `gcnArchName` 把核显排除在 `HIP_VISIBLE_DEVICES` 外，
  避免双显卡机器上第一个卷积就 `hipErrorInvalidKernelFile`；探针结果缓存 7 天。
- **torchaudio 解码兜底**：ROCm 版 torchaudio 的 `load` 只走 TorchCodec，运行时里用 soundfile 顶上
  （构建期写进 `sitecustomize.py`，不是运行期改包）。
- 面板新增「AMD ROCm」档位标签，以及「当前显卡不在支持名单内 / 没检测到支持的独立显卡 / ROCm 运行时还没发布 /
  路径太长」四类说明；核显不再被说成「显卡不在支持名单」。「已安装模型」里能单独看到并卸载 ROCm 运行时。
- **「自动」档有保险**：ROCm 推理服务起不来时，把 `worlds.gpt-sovits.tier` 写回 CPU 并在日志与面板说明，
  A 卡第一次真机跑不会卡在一个起不来的档上；显式选了 ROCm 的不动，照实报错。AMD 支持整体标为实验性。
- **模型版本可以单挑了**：新增「模型版本」选项（跟随推理档 / V5 turbo / V2 Pro Plus）。显卡与 ROCm 档默认还是 V5 turbo，
  也可以手动选 V2 Pro Plus（例如要加载自训的 LoRA）——首次切换多下约 300 MB 权重，自备的 V2 Pro Plus（`06` 头）LoRA
  在显卡档不再被「版本与推理档不符」挡住；CPU 档仍只能用 V2 Pro Plus。换版本会重启一次推理服务。
- **语音和气泡对不上时能查了**：`sovits_speak` 的回执带上真正念出去的那句（`Said: "…"`），翻译模式下会注明是译文；
  提示词补上「中文/自动模式 text 必须是这次 `pet_say` 的逐字副本，翻译模式气泡保持原文」；面板「试听」下方显示
  最近念的一句，听不出差别时可以直接对照。Discussions #228 里「语音说的话和气泡不一样、桌宠意识不到」就是这条。
- 训练补齐的上游整包钉住运行时同一个 commit 并校验 SHA-256（6,875,312 字节），三个来源同一份哈希。
- ROCm 运行时包：3,140,067,689 B（两片 1,992,294,400 + 1,147,773,289），解压后 7,077 MiB，
  内含 `torch 2.14.0+rocm10.1.0`、`torchaudio 2.11.0.3`、`rocm-sdk 10.1.0` 与四套 gfx 内核。
  整包放魔搭，分片放 GitHub Release；没上传或字节对不上时「自动」档仍走 CPU 档，面板会写明原因。
- 致谢：@ANGOSUNG 给出 ROCm 档的选卡 / MIOpen / 内核 / 长路径方案并在 RX 9070 上跑通；@niaolong233 提出模型版本解耦。
  完整名单见 [CONTRIBUTORS.md](CONTRIBUTORS.md)。

## 0.5.28

- **新增「已安装模型」与一键卸载**：语音面板列出已安装的运行时（CUDA / CPU / 未完成的下载 / 旧运行时残留）
  与 GPT-SoVITS 权重的占用体积，并显示「可清理 ≈X GB」；每项有「卸载」按钮，确认后先停止推理服务再删目录，
  下次要用重新下载即可。
- **共享运行时会被标出来**：「RVC / DiffSinger 共用」的提示挂在运行时那几行——这三个语音插件用的是同一份
  `runtimes/gpt-sovits/<版本>/<档>`，卸载后另外两个也要重下。
- 体积统计跳过目录联接（运行时的 `pretrained_models` 是指向权重目录的联接），不会把权重算两遍；
  运行时是几万个文件、递归要几十秒，面板用解压后的实测值标 ≈，权重则是准确值。

## 0.5.27

- **唱歌也能发到 QQ 了**：`sovits_speak` 带 `【唱】` 时，回执里也会附上整段歌曲的 `[blob …]` 音频句柄，
  不再只有一句「Sang one line」；`silent: true` 现在只表示「不在本机外放」，照样把音频交出去，
  QQ（`qqbot` / `qq-final`）可以拿同一个句柄发语音条。Discussions #228 里反馈的「唱歌递不到 QQ」就是这条。
- **说话标点处的停顿变短**：`/tts` 请求补上 `fragment_interval: 0.1`（api_v2 默认 0.3 秒会在每个切开的
  标点段之间插静音）。实测同一句在逗号处的停顿从 0.48–0.60 s 降到 0.36–0.46 s，语流更连贯。
- **播放缓冲从 20 ms 提到 40 ms**：合成稍慢或网络抖动时，原来容易出现「写不进去 → 空一段 → 再续上」的断续，
  听起来像标点卡顿；只多 40 ms 延迟，连续性明显变好。
- **AMD 显卡提示**：没检测到 NVIDIA 时会查一次显卡厂商；「自动」档直接说明「检测到 AMD 显卡（没有 CUDA），
  使用 CPU 档」，手动选了显卡档则在面板里提前警告，服务日志也记一条，避免在 AMD 机器上白下约 4 GB 显卡运行时。
  配置页的「推理档」说明补上「AMD / Intel 只能 CPU 档」。

## 0.5.26

- **按 issue #538 的建议改回「先语音、紧跟气泡」**：环境提示词（中/英）与 `sovits_speak` 的说明都改成
  在同一次回复里先调用 `sovits_speak`、紧接着调用 `pet_say`，两个调用连着发出、不等回执。`sovits_speak`
  等这一句的第一块音频写进声卡才返回（至多 3 秒），所以气泡正好在声音响起时出现。
  说明里不再写「返回时声音已经开始了」这类描述——那会让模型拆成两次回复，气泡反而晚约 1 秒。
- **不外放的句子直接回执**：`silent: true` 或关掉「本机外放」时没有声音要和气泡对齐，原先也要等满 3 秒
  才返回，现在立即返回，气泡不会白等。

## 0.5.25

- **修「重装运行时卡在最后一步：`Path is a directory: ...\GPT_SoVITS\pretrained_models`」**：旧运行时里的
  `pretrained_models` 是指向权重目录的目录联接，部分 Node/Electron 版本对联接执行 `unlink` 会直接报
  「Path is a directory」，于是下载解压全部成功、最后替换目录时失败（重试多少次都一样）。现在拆联接
  走 `unlink` → `rmdir` 两级兜底（只摘联接、绝不删权重），拆不掉时先把旧目录改名挪开再落新目录，
  装完再尽力清理，安装不再卡在这一步。
- 顺手修「启动服务时重建联接」的同类问题：已有联接改用同样的安全删除，避免个别机器上报同样的错。

## 0.5.24

- **训练 WebUI 不再卡在「运行时不完整，缺少 tools/asr、tools/uvr5」**：运行时包只打进了推理要用的
  组件，上游 `webui.py` 一启动就要 `tools/asr`、`tools/uvr5`。现在点「启动训练 WebUI」时自检，
  缺了就从上游整包（GitHub / ghfast / gh-proxy，约 7 MB）下下来，只把这两个目录解出来复制进运行时根，
  然后照常启动；补不上才报错并说明是哪一步失败。推理用户不受影响，也不会多下东西。

## 0.5.23

- **修「下载到 100% 才报安装失败」**：魔搭返回的是带 `auth_key` 的临时地址，几 GB 的运行时下到末尾
  签名过期、连接断在 99%，旧逻辑会删掉已下字节从头再来，于是永远失败。现在每个来源重试 3 次、
  **保留已下载字节并按 `Range` 续传**（重试会重新取一次签名），只有校验不过才删掉重下。
- **下载前先看磁盘**：运行时按「下载 + 解压」约 2.2 倍体积检查剩余空间，不够就直接说「磁盘空间不足」，
  不再等进度条走满才在解压那步失败。
- **解压后校验**：压缩包解完没有 `runtime/python.exe` 就明确报「下载或解压不完整」，不再把半个运行时
  落位；系统里没有 `tar.exe` 也有单独的提示。

## 0.5.22

- **桌宠/对话页也能点歌了**：`sovits_speak` 的正文以 `【唱】`（或 `[唱]` / `[sing]`）开头时，
  这句不再念，而是交给 DiffSinger 唱歌插件唱出来、直接写进本机播放器。唱不出来时自动退回念歌词，
  不影响正常出声。QQ 那条路由（本地语音接口）保持不变。

## 0.5.21

- 文档：README 与简介补上「和另外两个声音插件一起用」（说话 / 唱歌 / 变声三件套的端口与占用）。

## 0.5.20

- **本地语音接口不再因为「引擎还没起过」回 503**：以前只有休眠状态才会被唤醒，进程刚启动、
  `autoStart` 关着时接口一直报 `voice not ready`，QQ 那边的语音回复只能退回文字。
  现在接口按「运行时就绪就能拉起来」判定，第一句来取音频时自动冷启动。

## 0.5.19

- **QQ 语音里可以点歌了**：本地语音接口收到以 `【唱】`（或 `[唱]` / `[sing]`）开头的正文时，
  不再当台词念，而是转给 DiffSinger 唱歌插件（`cortico-world-singer-for-coopanion`，默认
  `http://127.0.0.1:9882`）唱出来，再把唱好的 WAV 交回调用方。QQ 里就是一条唱歌语音条。
  唱歌不依赖本插件的 TTS 是否已加载；唱不出来（插件没装、引擎没就绪）时自动退回普通语音，
  正常语音回复不受影响。地址在「与其他插件联动」组的「唱歌插件地址」里改，留空则关闭。

## 0.5.18

- **训练依赖与模型下载全面走国内可达源**：训练依赖 pip 先走阿里云镜像、失败再回官方 PyPI（清华源对 pip
  的 UA 返回 403，不能当主力；网络参数收紧，不再无谓重试卡住面板）；训练 WebUI 注入
  `HF_ENDPOINT=https://hf-mirror.com`，faster-whisper 缺模型时从镜像拉取。语音权重（s1v3 / hubert /
  roberta / fast_langdetect / V5 底模）下载源顺序改为「魔搭 → hf-mirror → huggingface」，
  国内直连 huggingface 不通的机器不再白等超时。

## 0.5.17

- **配置与训练页补显存/内存占用**：推理档说明里写清显卡档约 2–3 GB 显存（按需加载后约 1.5–2.5 GB）、
  CPU 档约 4–6 GB 内存；训练面板写清建议 6–8 GB 以上显存、16 GB 以上内存，方便低配用户提前判断。

## 0.5.16

- **修复「下载解压后缺 AR」→ `ModuleNotFoundError: No module named 'AR'`**：运行时解压不完整时
  `GPT_SoVITS/AR` 没落地，`api_v2.py` 一启动就退出。现在拉起推理前会检查，缺了就用包内自带的一份
  （上游同 commit、49 个文件、约 390 KB）自动补上，不用重装几 GB 的运行时。
- `scripts/build-runtime.sh` 同时加了归档校验：打运行时包时缺 `GPT_SoVITS/AR` 直接失败，并在根目录
  补一份 `AR`，兼容按顶层 `from AR…` 导入的入口；以后重打的运行时不会再缺。

## 0.5.15

- **修复默认输出设备切换后不跟随**（issue #3）：以前只在「配置里指定的设备名」变化时重开音频流，
  留空用系统默认时永远停在第一次打开的端点。现在每秒最多探一次系统默认设备，换了就等当前音频播完
  再重开（指定设备时不跟踪，行为不变）。
- **修复旧 QQ 插件发不了语音条**（issue #2）：`sovits_speak` 的 `silent: true` 现在会等整句合成完，
  在回执里带回一个 `[blob …]` 音频句柄，可直接填给旧 QQ 插件的 `qq_draft(voice=…)`；不需要再开
  「把整句语音交给其他插件」。非 silent 的句子仍按原来的开关决定是否回附件，气泡不会因此变慢。

## 0.5.14

- **本地语音接口补 OpenAI 探活**：新增 `GET /models`（含 `/v1/models`），qq-final / QQ-ProMAX 的
  `local` 供应商能判断「服务活着」，不再把可用的本机语音误判成未就绪而回退文字。
- **`voice_desc` 不再当音色名**：VoxCPM 形状里的 `voice_desc` 是一句描述，只在能对上已知音色时采用，
  对不上安静地用当前音色；要指定音色请用 `voice`（OpenAI 形状）。
- **README 补两种对接填法**：`local`（可点名音色、需 `/models`）与 `voxcpm`（免 Key，地址填 9880），
  并说明 QQ-ProMAX 与 qq-final 同源、填法通用。

## 0.5.13

- **出口接上 RVC 变声**：开着「出口变声」时，交给其他插件（QQ 等）的音频合成完会再过一遍本机
  RVC 插件（默认 `http://127.0.0.1:9881`），本机外放与桌宠气泡不变。RVC 没装、没开、超时或报错时
  原样返回原音频，链路不断；同一句错误日志每分钟最多一条。
- **「与其他插件联动」页新增 RVC 子卡**：检测 RVC 状态（就绪 / 没就绪 / 连不上）、端点、超时、
  变调、索引率、保护清辅音，「一键写入」写进本插件配置；「试听」直接跑一遍
  「合成 → RVC → WAV」，不用去 QQ 里试。

## 0.5.12

- **修复「启动训练 WebUI」一点就退**（实机复现出三处根因）：
  - 训练依赖安装会把 `fastapi` / `starlette` 升到与 gradio 4.44.1 不兼容的版本，首页模板渲染报
    `unhashable type: 'dict'`，`launch()` 自检失败后进程自杀。现在钉住 `fastapi==0.115.2`、`starlette==0.40.0`
    （与上游整包一致）。
  - 依赖清单补上 `faster-whisper==1.2.1`：此前「Faster Whisper」打标选项因缺包必然失败。
  - 依赖标记文件新增 `revision`：依赖清单更新后，装过的用户会重新显示「未安装」，点一次
    「安装训练依赖」即可补齐新增的包（以前只会比对运行时版本，新包永远落不了地）。
- **训练页默认版本跟随当前推理档**：显卡档 `v5turbo`、CPU 档 `v2ProPlus`，不再是上游写死的 `v2Pro`
  （默认版本一打开就提示「未下载模型」，且训出来的权重本插件也不认）。补丁锚点对不上时静默跳过，不影响启动。
- **训练启动前先查运行时可执行性**：缺 `tools/asr` / `tools/uvr5` 时直接给出中文提示
  （老运行时包不含这两个目录），不再让 Python 抛一句 `ModuleNotFoundError` 后静默退出。
- 说明：运行时包本次未重打，训练面板所需的 `tools/asr`、`tools/uvr5` 会随下一个运行时版本一并提供；
  当前版本若提示缺目录，按提示从上游整包复制即可。

## 0.5.11

- **新增「训练」面板**：可选安装训练依赖（gradio / tensorboard / funasr / modelscope 等），
  可选下载训练资源（v2ProPlus 的判别器 s2D），并可在面板内启动训练 WebUI
  （只绑 127.0.0.1，先停推理服务时释放显存）；训好的权重可到「音色」面板当自备权重选用。
- **QQ 语音对接适配 qq-final 0.6.29+**：新版已删除语义判定模型（端点、密钥、模型名三项都不再有），
  是否发语音改由主模型在 `qq_send` 里传 `voice=true` 决定。本插件的「一键写入」不再写
  `semanticJudge` / `judgeEndpoint` / `judgeModel`，指引里也不再要求配判定密钥；`local` 供应商免 API Key，
  只需实现方式、语音模型网址、音色三项。旧版 qq-final（< 0.6.29）仍按它自己的判定配置走。

## 0.5.10

- **控制台配置按分类页签展示**（参考 QQ 插件）：新增「音色与台词」「输出与保存」「与其他插件联动」
  「推理服务」四个面板，字段标题/说明与原配置页一致，选择、开关、数字、路径都在面板里直接读写，
  保存即时生效。
- **QQ 语音对接一键化**：「与其他插件联动」页底部按当前端口/音色生成 qq-final 要填的值，
  支持「复制全部」和「一键写入 QQ 配置」（先备份 config.json 再写入，重启 Coopanion 生效），
  并给出三步指引与 Token 注意事项。
- **修复 QQ 语音不发**：根因是 qq-final 的语义判定没配 DeepSeek 密钥（日志「语义判定未配置
  judgeApiKey，默认不发语音」）。一键写入现在会补齐判定端点/模型；密钥不再由本插件代填
  （qq-final 新版将支持无密钥透传），旧版需自行在部署 `.env` 配置同名变量。
- **移除旧的「配置」页**：所有配置只在控制台分类页签里改，写入改走插件自己的 `setConfigValue`，
  不再依赖框架配置表单。
- **「与其他插件联动」按插件拆子页**：新版 QQ 插件（cortico-world-qq-final）与旧版
  （cortico-world-qq）各一张卡片，中文大标题 + 英文小标题，只放各自相关的选项。
- 简介补充「AMD 显卡用户可使用 CPU 推理档」。

## 0.5.9

- **修复重装运行时误删权重**（issue #1）：Windows 上 `rmSync(dir, { recursive: true })` 会跟着目录联接
  进入 `GPT_SoVITS/pretrained_models` 并把目标权重一起删掉。现在删运行时前先逐层拆掉联接，再删真实目录；
  替换被占用时给出明确提示（issue #3：先停止推理服务再重装）。
- **`xll` 改为官方底模 + 参考音频零样本合成**：不再随包或下载训练权重（原先 220 MiB 的 `voice-xll-v1`
  只剩 GitHub 源，国内很难下，issue #2）。安装只下底模；已装过的旧权重留在目录里也不会被加载。
  自备权重的「GPT / SoVITS 权重」入口保持不变。

## 0.5.8

- **设置页拆成可折叠的四组**（参考「听搭子」的做法）：① 音色与台词、② 输出与保存、③ 与其他插件联动
  （QQ 语音）、④ 推理服务；配置太长的问题解决了，值仍是 `worlds.gpt-sovits.*`，老配置不受影响。
- **README 补全 QQ 用法**：写清支持的两类 QQ 插件（新 `cortico-world-qq-final` 走本地语音接口、
  老 `cortico-world-qq` 走附件句柄）、二选一的注意事项、qq-final 的完整填写步骤（含语音语义判定需要密钥、
  不填就不发语音）、可点名的音色清单。
- 市场简介（中英）更新到当前功能：官模音色、自定义音色、闲置停服、按需加载省显存、语音落盘与保留期、
  本地语音接口与 QQ 联动。

## 0.5.7

- **先气泡、后语音**：工具按顺序执行，`sovits_speak` 要等第一块音频才返回，原来提示词要求它排在
  `pet_say` 前面，导致「还没看到文字，声音就冒出来了」。现在提示词与 `sovits_speak` 的说明都改成
  **先 `pet_say`、再 `sovits_speak`**，文字先出现、声音随后响起。
- **新增本地语音接口**（`httpApi` / `httpPort` / `httpToken`，默认关）：在 `127.0.0.1:<端口>` 上开
  `GET /health`、OpenAI 兼容的 `POST /audio/speech`、VoxCPM 形状的 `POST /tts`，让
  **cortico-world-qq-final** 这类自己合成语音的插件把声音来源指向本插件；合成不播放、请求串行排队。
  `voice` / `voice_desc` 可点名音色（预设或自定义音色），不填用当前音色。
- **新增「其他渠道的语音交给对方插件」**（`channelVoice`，默认关）：开启后环境提示词告诉 bot 在
  QQ 这类由对方插件出语音的渠道不要调用 `sovits_speak`，免得同一句在本机又念一遍；本机对话页照常出声，
  配合本地语音接口即可把 QQ 语音切到 qq-final，同时保留本地外放。

## 0.5.6

- **新增「本机外放」开关**（`playLocally`，默认开＝照常出声）：关掉后语音只合成、不在本机出声，
  适合语音只发 QQ 的场景；桌宠气泡不受影响。
- **`sovits_speak` 新增 `silent` 参数**：某一句只想发给别的渠道（QQ 语音）而不想本机外放时带上它。
  开启「把整句语音交给其他插件」时，环境提示词会告诉 bot 发 QQ 的那句用 `silent: true`。

## 0.5.5

- **修复交给其他插件的音频是裸 PCM**：0.5.4 的附件模式把没有 RIFF 头的 PCM 当成 `audio/wav` 交出去，
  QQ 语音转码会报「Invalid data found when processing input」。现在一律补上 44 字节 WAV 头再交出去，
  文件与附件是同一段音频、同一增益。

## 0.5.4

- **新增「语音文件保留时长」**（`saveKeepHours`，默认 `0`＝一直留着）：保存新语音时顺手清掉超过 N 小时的
  `line-*.wav`；只认本插件写出的文件名，目录里别的文件不动。
- **新增「把整句语音交给其他插件」**（`shareAudio`，默认关）：开启后 `sovits_speak` 把整句音频作为回执附件
  交出去，宿主存成 `log:` 句柄；QQ 等插件可以直接把 `[blob …]` 句柄填给发送工具，不必读文件，也不需要落盘。
  代价是这句台词要等整句合成完才回执，气泡会比往常晚一点出现（最多等 45 秒，超时只回执文字）。
- 环境提示词新增 `{{sovits.share}}`：开启附件模式时告诉 bot 用哪个句柄发送同一段音频。

## 0.5.3

- **日语「大肥鱼(日中英)」换回官方底模**：`dfy` 预设不再加载 v5turbo 训练权重
  （`dfy_5-e30.ckpt` / `dfy_5_e12_s1380_l32.pth`），也不再进下载清单；官模权重只剩 `xll`。
  已下载的 dfy 权重文件留在原处不加载，面板「权重来源」显示「内置底模」。

## 0.5.2

- 市场简介开头标明「支持星落落语音包！欢迎来尝试！」，中英文卡片文案同步更新。

## 0.5.1

- **修复「自定义音色保存后没变化」**：添加/编辑音色失败时（名称为空、参考音频不是 WAV、时长不在 3–10 秒等），
  「音色」面板原来会关掉表单并把错误提示一起清掉，看起来像点了没反应；现在失败时保留表单与已填内容，
  并把服务端给的原因显示在下面。
- **切到自定义音色不再清空全局自备权重**：音色自己没配权重时保留全局配置（「音色管音色，权重是底座」），
  原来会被空权重覆盖，导致用户配好的自备权重静默失效。

## 0.5.0

- **新增官模音色「大肥鱼_星落落版本」**（`voice.preset = xll`，新装默认）：蒸自肥鱼 CosyVoice3 的
  中英双语声音，随包带中文/英文两套参考音频与台本（`xll.zh.wav` / `xll.en.wav`，4.00 s / 3.20 s）：
  - 中文语音用 `xll.zh`，英文语音用 `xll.en`；日语（CosyVoice3 本身没有日语）回退中文参考。
- **「大肥鱼(日中英)」的日语也换成特化权重**：选中 `dfy` + 显卡档时加载
  `dfy/dfy_5-e30.ckpt` + `dfy/dfy_5_e12_s1380_l32.pth`（v5turbo LoRA），比零样本更贴日语参考。
  参考音频仍是随包的 `dfy.wav`（日语）以及 `dfy.zh.wav` / `dfy.en.wav`。
- **官模按预设按需下载**：只有选中带官模的预设（`xll` / `dfy`）时才把它那两份权重加进下载清单，
  选 `female` / `male` 或自定义音色只下底模。底模齐了就能起服务，官模没下完时先出声底模，
  面板「权重来源」显示「官模」/「内置底模」，下载量按当前预设算。
- 官模权重随 GitHub Release 分发（`voice-xll-v1` / `voice-dfy-v1`），下载时校验字节数与 SHA-256。
  权重未下载完、或 CPU 档、或自备了权重时按原逻辑回退（底模 / 自备权重）。
- 音色下拉的标签补上实际参考文件名（如「大肥鱼_星落落版本(中英) · xll.zh.wav / xll.en.wav」），
  方便确认这一项到底用了哪几段音频。
- 面板「权重来源」新增「官模」状态；中英文文案同步。
- **托管运行时改为按需加载，最多省约 810 MB 显存**：启动时给随包运行时打一段幂等文本补丁
  （锚点对不上就跳过，不影响启动），BERT（约 622 MB）只在中文时加载、日/英直接送零特征，
  CNHuBERT（约 188 MB）算完参考语义立刻释放、换参考音频时再加载。自备运行时目录与已有服务不改。
- **预热只热当前语音语言**：原来中英日各合成一句，中文那句会把 BERT 拉进显存，日语/英语用户白占；
  现在只热 `textLang` 对应的一句，切到中文后的第一句会多等一会儿。
- **新增「闲置停服」配置**（`idleMinutes`，默认 `0`＝不停）：本机推理服务空闲 N 分钟就停掉，
  把显存和内存让出来；下一句 `sovits_speak` 自动重新拉起并排队等它加载，面板灯显示「已休眠」。

## 0.4.6

- **修复 CPU 档（v2ProPlus）声音发糊**：播放增益原来按「峰值约 −27 dBFS」乘 8 倍，
  实测 v2ProPlus 经 api_v2 输出的峰值约 −7.3 ~ −7.7 dBFS，乘 8 倍会把 22.6% 的样本压进
  软限幅（拐点 24000），整句 RMS 从约 −22 dBFS 抬到 −6.1 dBFS，动态被压扁。
  增益改为 2 倍（+6 dB），峰值约 −1 ~ −2 dBFS，0% 样本触发限幅。
- v2ProPlus 输出为 32 kHz，v5 的采样率更高，高频带宽本身会少一点；这是次要因素，
  本次不改变采样率与模型。

## 0.4.5

- 中文/英文同音色参考补上与原 `dfy.wav` 相同的**仅滤波**处理：高通 80 Hz + 50/100/150/200 Hz
  工频陷波（未做谱减），峰值归一 0.9。三段参考现在走同一套流程。
- 实测这两段新参考在滤波前 80 Hz 以下、45–55 Hz 的频谱能量本来就已经是 0，滤波前后差异很小
  （80–1000 Hz 占比 94.71%→94.70%、93.20%→93.19%）；这一步只是统一处理，不改变时长与台本。
- `dfy.wav` 保持原样（它本来就是滤波后的版本，不重复滤波）。

## 0.4.4

- **预设音色支持分语言参考**：`dfy` 随包新增中文/英文同音色参考 `dfy.zh.wav` / `dfy.en.wav`
  （5.18 s / 4.89 s，已裁静音并峰值归一）。语音语言选中文/英语时自动换用对应参考与台本，
  参考语言和目标语言一致，减少跨语种口音；日语仍用原来的 `dfy.wav`。
- 换参考是**逐句热切换**：参考音频与台本本来就随每次 `/tts` 请求发送，不重启服务、不换权重；
  `female` / `male` 没有对应语言参考时回退到默认中文参考。
- 修复参考音频时长校验一直失效：`readSeconds` 用 `openSync(path,'rb')`，Node 不认这个 flags，
  异常被吞掉后总是返回 `null`。改为 `'r'`，并补了真实文件与随包参考的时长测试。

## 0.4.3

- **明确「语音语言」的语义**：中文＝直接照读聊天框里的这句文字（不再先日语再翻译）；日语/英语＝先把聊天文字
  翻译成该语言再念，气泡文字保持聊天语言不变；`auto`＝跟随原文。
- 环境提示词新增 `{{sovits.language}}`，把当前规则写进系统前缀；切换语言时推 `gpt-sovits.language`
  事件告诉 bot 新规则（框架没有配置变更回调，插件每秒对一次配置）。
- 配置页的选项与说明同步更新：`中文（直接照读）` / `English（先翻译）` / `日本語（先翻译）`。

## 0.4.2

- **新增「语音语言」配置**（`textLang`，默认 `zh` 中文优先）：合成语言与界面语言解耦，可选
  中文优先（英文照读）/ 自动识别 / English / 日本語。此前固定用 api_v2 的 `auto`，短句（如「主人，」）
  会被逐段识别成日语，导致说着说着变日语、中英日混杂。
- **参考台本的语言不再交给 `auto`**：按字符集判断（假名→日语、谚文→韩语、汉字→中文、拉丁→英文），
  避免参考端音素被误判成日语。
- **新增「把语音保存成文件」**（`saveAudio` + `saveDir`，默认关闭）：每句合成完另存一个 WAV
  （默认在插件数据目录的 `gpt-sovits\out`），便于交给 QQ 机器人等外部程序发送。
- README 补上以上三项配置。

## 0.4.1

- 配置页移除「音色名称」字段：配置表单不随音色切换刷新，这一格永远显示不出实时值，
  只会让人以为没生效。改名请到「音色」面板（列表里点「编辑」）。
- 音色名称不再参与配置字段的比较，避免面板改名后被旧值回写。

## 0.4.0

- **新增「音色」面板**：自定义音色的新建、编辑、删除、切换都在这里，**有明确的「保存」按钮**，
  保存/删除后列表与状态立即刷新。新建时参考音频与台本必填、权重成对可选，缺项就地红字提示；
  编辑时音频可不重选，名称/台本/权重可直接改；每条都能一键「使用」。
- 配置页的音色下拉**移除「＋ 新建音色…」**（新建统一在「音色」面板），下拉仍列出预设与所有已保存音色，
  label 带状态（✓/缺项）、音频文件名与台本片段；配置页四个字段继续与该面板同步。
- 配置页字段说明改为指向「音色」面板。

## 0.3.7

- 音色下拉的选项里再带**台本片段**（前 12 个字）：`大肥鱼(日语) · dfy.wav · ティード パラパパパ…`，
  加上名字、✓/缺项状态，点开下拉就能确认每个音色配了什么，不依赖下面字段。
- 已向上游 [Pal-AI-Lab/Cortico#308](https://github.com/Pal-AI-Lab/Cortico/issues/308) 提 issue：
  请框架在配置值被世界改写后自动重载表单（目前配置页无推送/轮询，切音色后字段要重新点「配置」才刷新）。

## 0.3.6

- **音色下拉的选项里带上音频文件名**：预设显示「大肥鱼(日语) · dfy.wav」，自定义音色显示
  「我的音色 ✓ · cv-xxxx.wav」，缺项时仍是「（缺音频、缺台本）」。下拉每次点开实时刷新，
  不用看下面字段就能确认每个音色用的哪个文件。
- 配置表单的值是打开时加载的快照，**切换音色后再点一次「配置」标签页就会刷新**下面几个字段
  （重复点当前标签也会重新加载，已在框架源码里确认）。

## 0.3.5

- 预设音色也把包内参考音频（`assets/voices/<id>.wav`）与台本镜像进配置字段，选「大肥鱼(日语)」
  时下面不再空着；启动时就镜像一次，配置页打开即可见。合成仍以包内原文件为准，手填路径照旧优先。

## 0.3.4

- **音色下拉的选项名自带配置状态**：已配好显示「名字 ✓」，缺项显示「名字（缺音频、缺台本）」。
  下拉每次点开都重新拉取，所以状态永远是实时的，不用点开看字段就能确认配没配好。
- 选「＋ 新建音色…」时先清空名称/参考音频/台本三个字段，进入明确的空白新建态
  （删不掉的旧值不再误导）。权重保留，作为新音色的默认值。
- 说明文案写清：配置表单**没有保存按钮**，每个字段改完约 0.3 秒自动保存，表单底部会闪「✓ 已保存」；
  刚切换音色后字段可能还是上一次的值，重新点一下「配置」即刷新。

## 0.3.3

- **自定义音色改为在「配置」里管理，语音面板的音色区已移除**（面板只留状态与试听）。
  配置页的音色字段现在就是当前音色的参数：
  - 选预设 / 已保存的音色：音色名称、参考音频、台本、两个权重框会显示这个音色的实际值；
  - 选「＋ 新建音色…」：填好名称（可留空）、参考音频（3–10 秒 WAV）、台本，**填齐即自动保存**成新音色，
    权重可选（成对）；
  - 选着某个音色时改这些字段 ＝ 直接编辑该音色（改名、换音频、改台本、换权重都即时保存）。
- 切回预设时自动清掉镜像过来的音频/台本，用户手填的参考音频路径照旧生效。
- 音色参数不合格（缺台本、音频超 3–10 秒、权重只填一半）时不写入，状态栏说明原因。

## 0.3.2

- **音色下拉里多了「＋ 新建音色…」**：在配置页选中它，立即创建一个「未命名音色」并切换过去，
  可在语音页改名、点「编辑」补参考音频/台本/权重——不用先去语音页找表单。
- **选中自定义音色时，配置页的「自定义参考音频」「参考音频的台本」会显示这个音色的实际路径与台本**
  （切回预设时自动清掉镜像，用户手填的路径不受影响）。
- 语音页的自定义音色支持「编辑」：音频可不重选（保留原文件），名称/台本/权重可直接改。
- 新增音色的简介：市场按语言显示中文（`cortico.locales.zh`），不再是一行英文。
- 新建的未命名音色没有参考音频时，语音状态会明确提示去「语音」页补，而不是悄悄回落到预设。

## 0.3.1

- **配置页的音色下拉里也能选自定义音色了**：已添加的自定义音色（按名字）直接混入
  「音色」下拉，选中即切换（权重同样随音色联动）。添加/改名/删除仍在「语音」页——
  cortico 的配置表单只支持 x-hot/x-options/x-path 三种扩展，塞不进按钮。
- 「音色」字段的说明改为指向「语音」页。

## 0.3.0

- **自定义音色**：语音面板新增「自定义音色」区，可添加、改名、删除、切换。
  一条音色 = 名称 + 参考音频 + 台本（必填）+ 自备 GPT/SoVITS 权重（可选，成对）。
  点「完成添加」时逐项校验：缺必填项或权重只填一半都会提示、不会写入；
  权重填了当场校验版本与文件。选中音色配了权重时，服务就地热切换到那组权重，
  切回不带权重的音色则回到全局配置（内置底模或全局自备权重）。
- 「改回预设音色」现在会把音色选择真正切回默认预设（之前只清自定义音频路径）。

## 0.2.1

- README 重排：开头新增「普通用户：装完就能用」指南（安装 → 等自动下载 → 直接聊天）与常见问题
  （第一次没声音、换音色、用自己声音、硬件要求、隐私），开发者内容移到后半。
- 修正配置表：`voice.preset` 默认值 0.2.0 起就是 `dfy`（大肥鱼(日语)），表里还写着 `female`。

## 0.2.0

- **随包带默认音色「大肥鱼(日语)」**：`assets/voices/dfy.wav` + `dfy.txt`（5.16 秒），
  装好即用，不用自己找参考音频；原「女声 / 男声」预设仍在，可在配置里切换。
  该参考只做了滤波（高通 80 Hz + 工频陷波），没有做谱减，保留气声与呼吸，比原样干净但不发闷。
- 参考音频时长不在 3–10 秒时，合成前就报出实际时长；之前只拿到一个不带原因的 `HTTP 400`。
- 修：台词里的装饰符号(♡ ★ ♪、emoji 等)会让服务端音素前端崩掉(`torch.cat(): expected a non-empty list`)。
  合成前先把这类字符去掉；仍失败时去掉标点再重试一次（已经出过声则不重试，避免半句重复播）。
- 新增「采样种子」(`seed`)：`-1` 每次重新采样（默认，与之前一致），填 0 或正整数则同一句逐字节可复现。
- **配置里可选自备训练权重**：`weights.gpt`(`.ckpt`) 与 `weights.sovits`(`.pth`)，
  自己用 GPT-SoVITS 训的模型有地方放了，两个一起填才生效。
  启动时写进 `tts_infer.<档>.yaml`；服务在跑时改配置会调 `/set_gpt_weights` 与 `/set_sovits_weights`
  就地换，不用重启也不打断正在播的句子。读 `.pth` 头两字节判版本，和推理档对不上时先报出来，
  不等到加载底座才崩；语音页新增「权重来源」一行，填错了直接显示原因。

## 0.1.2

- 配置里加「自定义参考音频」(选择本机 WAV)和「参考音频的台本」,不用进语音页上传也能换音色。

## 0.1.1

- 随包带 audify 的预编译件，不再从 npm 装 audify:它安装时要从 GitHub 下预编译件，下不到就现场编译，没有编译工具的机器装不上。

## 0.1.0

- 首个版本：`sovits_speak` / `sovits_hush`,显卡档 V5 turbo、CPU 档 v2ProPlus,已有服务、自备目录与托管安装三种后端，
  高级模式「GPTSovits 语音」页(状态、安装、启动、音色、试听)。
- 女声、男声两个预设音色，由 MOSS-VoiceGenerator 生成。
