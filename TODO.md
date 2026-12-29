# TODO — 更好的GPTSovits 语音（Coopanion 插件）

> 最后更新：2026-12-29（Asia/Shanghai）
> 工作区版本：**0.19.1**；本机 `data\extensions` 已装 **0.19.1**（因 `cortico-world-opencode-quota` 已下架导致 `pnpm add` 解析失败，改为同步 package.json/lockfile 后从 0.19.1 tgz 手工覆盖安装目录；已重启宿主，模型下拉选项显示正常、不再重叠）
> 详细交接见 [HANDOFF.md](HANDOFF.md)；机器可读的状态见 [docs/STATE.md](docs/STATE.md)（`node scripts/handoff.mjs --write` 重新生成）；
> 开新会话的提示词见 [docs/handoff-prompt.md](docs/handoff-prompt.md)；ROCm 代验清单见 [docs/rocm-acceptance.md](docs/rocm-acceptance.md)。
> 本机训练产物（「祀」音色）在 `D:/Program Files/Coopanion/data/home/companion/data/trainers/shi`，训练记录 `D:/Program Files/Coopanion/data/shi-training.md`。

## 0.19.1 — Breeze Blue 适配 Breeze TTS 2.6（已完成代码与单测，已装并真机验收模型下拉）

> 轻量适配（2026-12-28）：官方文档暂未写 2.6，实测 `GET /v1/models` 已返回 `breeze-tts-2.6`（仅 en/zh），默认留空仍走 Breeze TTS 2。

- [x] 面板：Breeze Blue 模型改为原生下拉（自动留空 / `breeze-tts-2`（仅中/英）/ `breeze-tts-2.6`（仅中/英）/ `breeze-tts-2-multilingual`）与专属提示；模型留空默认行为不变；不再用 datalist，避免浏览器自动填充与候选下拉重叠（真机反馈两次修正）；模型与集群文本框仍加 `autocomplete="off"`。
- [x] 语种校验：`breeze-tts-2` / `breeze-tts-2.6` 显式选定时仅允许 zh/en，其它语种发请求前明确报错并提示改用 `breeze-tts-2-multilingual`；服务端 422 附带模型/语种排查提示。
- [x] 语速：Breeze Blue 的 `speed` 映射到 `voice_settings.speed`（夹取 0.5–2.0，1 倍不发）。
- [x] 配置说明 / README / CHANGELOG 同步，`describe.json` 经 `extension-describe` 核对一致。
- [x] 验证：`pnpm typecheck`、`pnpm test`（44 文件 694 例）、`pnpm build`、`pnpm check:audio`、Cortico `extension-check` 通过；`pnpm pack` 产出 0.19.1 tgz。
- [x] **本机安装（绕过 pnpm 堵塞）**：`cortico-world-opencode-quota` 已于 2026-12-25 从 npm 下架（E404），`pnpm add` 报 `ERR_PNPM_NO_VERSIONS`，且 `pnpm install` 因既有 `cortico-world-avcall` link 路径不一致无法走 frozen lockfile；已备份 `package.json`/`pnpm-lock.yaml`（`*.bak-breeze-20261229`），同步 voice-allinone 指向 0.19.1 tgz 与 integrity，并用 `robocopy /MIR` 将 0.19.1 tgz 覆盖到已安装插件目录，核对 `package.json` version=0.19.1、`dist/webui.js` 含 2.6 逻辑。
- [x] **真机验收（面板）**：完全退出宿主（含托盘）重启后，音色页云端选 Breeze Blue，模型下拉（自动 / `breeze-tts-2` / `breeze-tts-2.6` / `breeze-tts-2-multilingual`）显示正常、仅一层，不再与浏览器自动填充重叠。
- [ ] **待后续使用确认**：`breeze-tts-2.6` 中英合成、显式 ja/ko 语种报错提示、调语速后请求带 `voice_settings.speed`。

## 0.19.0 — 轻核语音 0.5.10 对齐与跨引擎增强（已完成代码与单测，已装待真机验收）

> 对齐上游 `coopanion-soft-voice` 引擎 0.5.10 / World 0.4.14，并补齐跨引擎能力（2026-12-27）。

- [x] **SoftVoice 10 语言**：目标语音语言扩为 zh/en/ja/ko/de/fr/es/it/ru/pt；新增 6 种仅显式可选、不参与 auto；保留假名→ja、汉字→zh、拉丁→en，韩文 auto 由拒绝改为 ko；yue 仍拒绝。空格语言 60/40 词边界分句（CJK 仍 32/24），worker 按语言补句末标点。
- [x] **翻译层扩 10 语言**：翻译目标覆盖 en/ja/ko/de/fr/es/it/ru/pt；译文按「目标语言+原文」LRU 缓存 ≤200 条、改翻译配置时清空；拉丁目标遇拉丁原文不重复翻译、西里尔原文识别为 ru；未配置/失败按原文语言回退（不支持的源语言用 auto）。10 语言仍仅 SoftVoice 可选，PyTorch / gsv.cpp / 云端拒绝并告警。
- [x] **推理设备显式选择**：SoftVoice `softvoiceDevice`（worker `--list-devices` / `--device`，找不到/重名报错）；PyTorch `torchDevice`（CUDA `CUDA_VISIBLE_DEVICES`、ROCm `HIP_VISIBLE_DEVICES`，ROCm 探针缓存设备表）；gsv.cpp `gsvCppDevice` 扩展 `vulkan` / `vulkan:N` / `cpu`（解析 `gsv_server --list-devices`）；面板与配置页动态下拉并回显实际设备。
- [x] **起声同步真实首帧**：Player 接入 RtAudio `frameOutputCallback` 逐帧等待队列（含开流探测帧占位与尾巴 flush）；`playLine` 等真实首帧再放行 `sovits_speak` 与气泡（安全兜底超时）；系统播放器/云端回退队列估算；`hush` 立即放行。
- [x] **低功耗休眠增强**：新增 `lowMemorySleepMiB`（默认 0 关闭），每 15 秒检查可用内存，低于阈值且空闲时复用 `sleep()` 停服；日志/状态/提示词区分 idle 与 low-memory；唤醒清除原因。
- [x] **统一播放策略**：新增 `playbackMode` = `auto` / `continuous` / `early`，映射 PyTorch / gsv.cpp / SoftVoice 开播门槛；整句返回场景不生效（配置说明与 README 已标注）。
- [x] **诊断包 + 环境提示词语言说明**：面板跨引擎「导出诊断包」→ `dataDir/diagnostics/voice-diagnostics-<时间>.json` 脱敏 JSON（平台/版本、GPU 与设备、引擎状态/报告、SoftVoice 运行时与校验缓存状态、RTF 统计、最近日志消息）；不含密钥、聊天原文与音频。新增 `{{sovits.languageStatus}}` 与 `sovits_speak` 语言/翻译状态说明，`describe.json` 已重生成。
- [x] **验证**：`pnpm typecheck`、`pnpm test`（44 文件 687 例）、`pnpm build`、`pnpm check:audio`、Cortico `extension-check` 全通过。
- [ ] **真机验收（需重启宿主后验证）**：真实运行时新语言合成、多卡设备选择与回显、真实声卡首帧时序、低内存 15 秒轮询、诊断包面板按钮交互。
- [ ] **后续可选 / 已后置**：主面板对整句返回场景的播放策略置灰提示；SoftVoice 进程内只卸载模型保留 worker（原生支持未确认）；跨引擎重复语句 PCM 缓存；主语言 / 语音语言分离（已决定保留单一 `textLang`）；自动更新检查与自动提交 Issue（已确认不做）。

## 后续规划 — SoftVoice macOS（Apple Silicon + Metal）

> 状态：**0.17.2 已按方案 B 落地代码 + 本机构建脚本 + GitHub Actions 自建整包已发布（Release `softvoice-mac-v0.5.8`）并回填 catalog，插件端 darwin 一键下载已启用；仍待 Mac 真机验证**；Intel Mac 不支持。调研日期：2026-12-21。

### 0.17.1 已落地（CI 自建 + 一键下载，待构建上传/真机验证）

- [x] `.github/workflows/build-softvoice-mac.yml`：`macos-15`（arm64）拉取 qwentts.cpp Metal PR 分支（优先固定提交 `e3ac783`）`buildmetal.sh` 编译 `libqwen.dylib`，下载校验 Q8 模型，引入固定 SHA-256 的 python-build-standalone 3.12（aarch64-apple-darwin）并装 `numpy`/`soundfile`，写 `native-runtime.json`，打包 `softvoice-0.5.8-mac-arm64.tar.gz`；手动触发产物在 Artifacts，推 `softvoice-mac-v*` 标签时附加到 GitHub Release。
- [x] `src/catalog.ts` 新增 `SOFTVOICE_MAC_RUNTIME` + `softvoiceMacRuntimePublished()`；`SoftvoiceJob` 增加 darwin 托管安装（校验 SHA-256、解压、检查完整性、替换托管目录），macOS 拒绝便携版；面板按 `downloadPublished` 显示下载区或未发布提示（隐藏便携版按钮）。
- [x] macOS 取消纯英文路径限制（仅 Windows 保留）；新增单测覆盖 darwin 托管安装、Unicode 路径、清单与工作流一致。
- [x] **构建并上传 macOS 运行时整包**：GitHub Actions `Build SoftVoice macOS runtime` 在 `macos-15`（arm64）成功（run 50999988325），Release `softvoice-mac-v0.5.8` 已发布 `softvoice-0.5.8-mac-arm64.tar.gz`（1,254,148,512 B，SHA-256 `c516e51b…01adfd`）；`src/catalog.ts` 的 `SOFTVOICE_MAC_RUNTIME` 已回填并启用。
- [x] **下载来源测速择优 + ModelScope 国内源（0.17.3）**：`fetchVerified` 下载前并行测所有来源并按实测速度排序（失败回落顺序同样按速度；测不出退回清单顺序，权重走 `SourceRanker` 缓存不重复探测）；`SOFTVOICE_MAC_RUNTIME` 增加 ModelScope 国内主源，`softvoice-0.5.8-mac-arm64.tar.gz` 已上传到 `wocwang/softvoice-for-coopanion` 根目录（size 1,254,148,512 / SHA-256 `c516e51b…01adfd`，ModelScope API 列表与下载 URL 实测 206、约 2.45 MB/s）；实测记录见 CHANGELOG 0.17.3。
- [ ] **Mac 真机验证一键下载**：面板显示并可用「下载完整运行时」、校验解压、启动 worker、Metal 推理出声（另需确认 dylib 导出符号/ABI 5 与 Flash Attention 稳定性）。

### 0.17.0 已落地（方案 B，待真机验证）

- [x] 插件侧平台判定 `softvoicePlatformSupported` / `softvoicePlatformProblem`：`localBackendOptions`、`world.ts` 状态/启动/安装/推荐、`client.ts` 下拉与提示统一改为 Windows x64 或 macOS arm64；Intel Mac / 其它平台隐藏选项并给出原因。
- [x] `inspectSoftvoiceRuntime` 支持 macOS 自备运行时：`bin/python3` 候选、`native-runtime.json` 的 `dylib`（兼容 `dll`）/ `model` / `codec`；mac 只认 `native-runtime.json`，缺文件点名 `libqwen.dylib` 与 `bin/python3`。
- [x] 面板在 macOS 隐藏托管下载按钮并提示自备目录；托管下载/便携版仍仅 Windows；配置/面板/i18n/README/包简介同步。
- [x] `vendor/softvoice/worker.py`：`C.CDLL` 加载 dylib、Metal 设备（不强制 `GGML_BACKEND`，清除 Vulkan 变量由 ggml 自动选 Metal）、`vm_stat` 内存检查、`setpriority` 降优先级、macOS/Linux venv 的 `lib/python*/site-packages` 路径、阶段文案通用化。
- [x] `scripts/build-softvoice-mac.sh`：Apple Silicon 上从 qwentts.cpp Metal 分支构建 `libqwen.dylib`、下载校验 Q8 模型、创建含 `numpy`/`soundfile` 的 venv 并写入 `native-runtime.json`（未在真机实测）。
- [x] `vendor/softvoice/mac_compat/coopanion_soft_voice/`（MIT，源自上游 v0.5.8）：`native_abi`、`native_engine`（mac 版 settings/devices/校验）、`config`、`voice_pack`、`reference_cache`、`integrity_cache`、`memory_policy`、`native_capabilities` 与内置参考音频 `assets/soft-child-design-2.wav`；worker 在 macOS 下优先加载它。
- [x] 单测：平台判定、mac 运行时识别与缺文件、Windows 便携包在 mac 被拒、后端选项按平台裁剪；`tsc --noEmit`、单测、`build`、`check:audio`、`py_compile` 通过。
- [ ] **Mac 真机验证（无 Mac，待补）**：用 qwentts.cpp Metal 分支构建 `libqwen.dylib`（ABI 5）并准备含 `numpy`/`soundfile` 的 Python 环境与 Q8 模型，按 `native-runtime.json`（`dylib` 字段）布局；验证安装/选择目录、内置/预设/自建音色、多情绪热切换、zh/en/ja、长句分段、休眠重启、缓存/RTF、afplay 播放与首声延迟。
- [ ] 真机通过后再考虑：macOS 运行时构建/分发（GitHub Actions macOS arm64 自建 + SHA256 固定）、是否放开托管下载与 `README` 性能基线数据。

### 调研结论

- 上游轻核 `coopanion-soft-voice` 最新 **v0.5.9**（2026-12-21）仍定位「Windows Coopanion 的独立 Vulkan 语音扩展」，Release 资产只有 `coopanion-local-voice-0.5.9-windows-x64.zip`；仓库无 macOS 分支、Metal PR/发布。GitHub 上唯一可见 fork（`StevenZero58/coopanion-soft-voice`）仍是旧的 0.5.6 副本，没有 Metal 改动；公开 GitHub/npm 未找到可直接安装的「轻核 Mac 版」。
- 底层引擎 `ServeurpersoCom/qwentts.cpp` 明确支持 **CPU / CUDA / Metal / Vulkan**，24 kHz 单声道、10+ 语言、零样本克隆、流式 PCM；GGML 的 SNAKE / COL2IM_1D 等算子都有 Metal kernel。Mac 上跑同款 Qwen3-TTS 0.6B Base 在技术上是可行的。
- **关于「macOS 上用 Vulkan」**：macOS 没有原生 Vulkan 驱动，但可通过 **MoltenVK** 把 Vulkan 调用转译到 Metal，所以「Vulkan 程序能跑在 Mac 上」在原理上成立；但这不是原生 Vulkan，兼容性与性能取决于 ggml/qwentts.cpp 在 MoltenVK 下的编译与实测（未在公开仓库看到 qwentts.cpp 的 macOS Vulkan 官方构建）。而且轻核官方 Windows 整包是 PE 格式 `libqwen.dll` + Windows 内嵌 Python + `C.WinDLL` / `windll.kernel32`，**MoltenVK 不能直接让 Windows 包在 Mac 上运行**（除非额外套 Wine/CrossOver 整套 Windows 运行时，不作为方案）。
- **原生 Metal 已有更直接的构建方式**：qwentts.cpp 上游 PR #39（`build: add a Metal + BLAS recipe for Apple GPUs`，当前 open，2026-10-12）新增 `buildmetal.sh`：`cmake .. -DGGML_METAL=ON -DGGML_METAL_EMBED_LIBRARY=ON -DGGML_BLAS=ON -DQWEN_SHARED=ON`，同时产出 `libqwen.dylib`；作者已在 M4 上验证导出 18 个 `qt_*` 符号、ctypes 能加载 dylib 并通过 Metal 后端合成。该 PR/补丁可直接作为 Mac 构建脚本参考，比走 Vulkan/MoltenVK 少一层转译、更符合 Apple Silicon 路线。
- 公开第三方 macOS arm64 Metal 预编译：`Ise-Kaey/Remi-AI-Services` 的 qwentts 包（`qwentts-2edb35f-b3-macos-arm64.tar.gz`，构建于 macOS 26、目标 macOS 14+、M1 及以上、**无 Intel 版**；固定 commit `2edb35f`，非 qwentts 官方 Release）。自带 `tts-server`：OpenAI 兼容 `/v1/audio/speech`（`response_format: pcm` 流式 s16le 24 kHz 单声道 / `wav` 一次返回）、`/v1/audio/voices`（base64 WAV + `ref_text` 注册克隆音色，重启丢失）、`/health`；另有 `qwen-tts` CLI。
- 另有 MLX / Rust Metal 等 Mac 原生 Qwen3-TTS 路径（同模型、不同运行时与权重格式），不作为本插件默认路线，但可作为对照/备选。
- 我们 0.16.5 已具备 **音色包校验 + 任意常见 WAV 自动转 24 kHz 单声道 PCM16**，Mac 路线可直接复用；现有 macOS 播放层（系统 `afplay`）也无需重写。

### 当前代码层面的阻塞

- `src/config.ts`：`localBackendOptions` 仅在 `win32` 暴露 `softvoice`。
- `src/softvoice.ts`：`inspectSoftvoiceRuntime` 对非 `win32` 直接报错；运行时探测只认 `.dll`；`SoftvoiceJob`/`softvoice-install.ts` 只下载 Windows 完整/便携整包并在非 `win32` 拒绝安装。
- `vendor/softvoice/worker.py` 与上游 `coopanion_soft_voice`：依赖 `libqwen.dll`、`qt_extract_voice_ref`、Windows `C.WinDLL` / `windll.kernel32`（内存与优先级）、Windows 内嵌 Python，不能直接换成 `.dylib` 就跑。

### 方案 A（推荐先做）：macOS 走 `qwentts.cpp` `tts-server` sidecar

- **范围**：Apple Silicon（M1+、macOS 14+）本地 SoftVoice；不支持 Intel Mac。
- **运行时**：固定 qwentts.cpp commit + **原生 Metal**（PR #39 的 `buildmetal.sh` / `GGML_METAL=ON` + `GGML_BLAS=ON`）构建，优先用 GitHub Actions macOS arm64 从源码自建（或使用第三方 Metal 预编译但固定 commit 并校验 SHA256）；模型为 Qwen3-TTS 0.6B Base Q8 GGUF talker + tokenizer（`qwen3-tts.spk_enc.sample_rate=24000`，与现有模型同源；需核对现有 ModelScope 完整包内 GGUF 是否可直接复用，Mac 运行时单独打包到托管目录，不能复用 Windows 整包）。Vulkan/MoltenVK 只作为备选调研项，不作为首选。
- **接入方式**：`SoftvoiceServer` 增加 `darwin` 分支：启动 `tts-server` sidecar（随机本地端口、只监听 `127.0.0.1`、`/health` 就绪检查）；音色包经 `/v1/audio/voices` 注册（进程重启后自动重注册内存音色表）；`/v1/audio/speech` 用 `response_format: pcm` 读 s16le 24 kHz 单声道流；播放复用现有 macOS 系统播放器（`afplay`）。
- **功能分期**：一期先打通引擎选项、目录/下载、内置/预设/自建音色、参考语言 zh/en/ja、基础流式与试听、现有 `sovits_speak` / HTTP `/tts` / QQ 联动；二期在 TS 侧或 Mac 专用 worker 补多情绪逐句切换、8 MiB 整句缓存、起播 gate 与开头静音裁剪、参考尾垫 / Flash Attention 等价开关（`tts-server` 有 `--no-fa`，需实测 Metal 下默认行为与稳定性）。
- **UI/配置**：`localBackendOptions` 在 darwin 显示 SoftVoice（标注 Apple Silicon）；`inspectSoftvoiceRuntime` 支持 darwin 的 `native-runtime.json`（Metal 可执行文件 / dylib 字段）；「已安装模型」、删除/重装、路径提示按平台区分；README 与 `README.md` 的 macOS 章节同步。
- **验收**：需要 Apple Silicon 真机（macOS 14+）：安装/选择运行时、内置/预设/自建音色与参考语言、多情绪、日语/英语、32 字分段、休眠/重启、RTF/首包统计、缓存命中；与云端/PyTorch 共用播放/保存/QQ/HTTP 接口回归。

### 方案 B（功能与 Windows 完全对齐，工作量更大）：移植我们的 worker 到 macOS

- 用 qwentts.cpp PR #39 的 `buildmetal.sh`（`GGML_METAL=ON` + `GGML_METAL_EMBED_LIBRARY=ON` + `GGML_BLAS=ON` + `QWEN_SHARED=ON`）构建 `libqwen.dylib`（PR 作者已在 M4 验证导出符号与 ctypes 合成）；`worker.py` 改为 `ctypes.CDLL` 加载 dylib，去掉 Windows `kernel32` / `BELOW_NORMAL_PRIORITY_CLASS` / `.dll` 假设，用 soundfile 读取 24 kHz 单声道参考并调用 `qt_extract_voice_ref` / `qt_synthesize`；打包 macOS Python 环境（soundfile/numpy）或要求用户自备。
- 可保留多情绪预加载、清单指纹防抖重载、8 MiB 缓存、gate/静音裁剪、参考尾垫/FA、低于普通优先级等全部现有设计；需真机验证 ABI 一致性、内存/显存占用与性能基线。

### 临时验证路径（不改代码）

- Mac 上自行编译/运行 qwentts.cpp 的 `tts-server`（Metal），在插件引擎选择「云端 → 自定义 OpenAI 兼容接口」，地址填 `http://127.0.0.1:<端口>/v1`（模型填服务 alias，音色填已注册的 voice 名），可先试同模型效果；没有 SoftVoice 面板、预设、多情绪与缓存/gate，仅作方案验证。

### 待确认 / 前置

- [ ] 找到用户提到的「Mac 上 Metal 轻核」具体实现/仓库，确认是 qwentts.cpp sidecar、Metal 原生 dylib、Vulkan/MoltenVK 还是 Wine/CrossOver/MLX，直接参考其运行时/性能数据，避免重复造轮子。
- [ ] 若确认走 Vulkan/MoltenVK：先在 Mac 上验证 ggml Vulkan 后端在 MoltenVK 的可用性、性能与算子兼容性；预期收益低于原生 Metal，默认不优先。
- [ ] Apple Silicon 真机测试环境（M 系列 + macOS 14+）与性能基线（首包、RTF、内存/显存）。
- [ ] Mac 运行时分发方式与许可确认（qwentts.cpp MIT、模型 Apache-2.0；第三方预编译需校验，长期用 CI 自建）。
- [ ] 真机数据出来后再决定选 A（sidecar）或 B（dylib + worker 移植），排期与升版（不阻塞当前 0.16.x）。

## P1 — SoftVoice 第四种本机引擎（0.16.0，已装待验收）

- [x] 新增 `src/softvoice.ts` 核心模块：完整运行时检查（拒绝 speechOnly）、音色包校验/存储（上游 `voice_pack` 格式与 key 算法）、≤60 字分句、裸 PCM 解码、`SoftvoiceServer` 生命周期/单并发队列/429 重试/取消。
- [x] 新增 `vendor/softvoice/worker.py`（P1 baseline，仅中文）：完整运行时加载与模型哈希校验、内置/自建音色特征提取与包内 `features.json` 缓存、`qt_synthesize` 裸 PCM 流、Host/token/16 KiB 限制、429 busy；P1 不启用参考尾垫/FA/缓存/gate/静音裁剪。
- [x] 配置与托管下载：`localBackend='softvoice'`、7 个 SoftVoice 配置项、平台过滤与归一；`SoftvoiceJob` 下载上游 v0.5.8 便携包 + hf-mirror 完整 Q8 模型并生成完整 `native-runtime.json`；用户自备运行时目录只读使用。
- [x] `world.ts`：状态机/生命周期/休眠唤醒、`speak/pump/playLine/request/synthStream/synthesizeForApi` 接入、固定增益 1.0 与 `leadTargetMs=0`、音色包 invoke 动作、切换事务与失败回退、配置指纹防抖重载、托管运行时 usage 条目。
- [x] WebUI：引擎下拉 `local:softvoice`、SoftVoice `sfSec` 区块（运行时/下载/服务与当前音色摘要）；SoftVoice 音色管理移到「音色」页，沿用 GPT-SoVITS 本地音色卡的列表 + 使用/删除 + 添加表单交互，支持 ZIP 导入/WAV 创建/切换确认。
- [x] 全局路径提示（方案 A）：检查托管运行时/模型根目录、GPT-SoVITS 自备目录、gsv.cpp 目录、SoftVoice 目录中的中文/非 ASCII 路径，在「语音」「音色」页顶部横幅列出；SoftVoice 仍硬拒绝启动，其余引擎仅提示不拦截；权重/参考音频/保存目录不检查。
- [x] 推理服务配置页按「语音」页当前引擎过滤（PyTorch/gsv.cpp/SoftVoice 各自字段），不再全部堆出。
- [x] SoftVoice 首句延迟：worker 启动加载后短句预热再 ready；目录/安装就绪且 autoStart 时提前拉起常驻 worker（对照本机 softvoice-stream 的做法；fast/FA/gate/缓存仍留 P2）。
- [x] 文档与许可：README SoftVoice 章节、`LICENSES/`/`THIRD_PARTY_NOTICES.md`、`describe.json` 重新生成。
- [x] 仓库级验证：`pnpm typecheck`、`pnpm test`（41 文件 574 例）、`pnpm build`、`pnpm check:audio`、`pnpm describe:extension`、`pnpm check:extension`、`python -m py_compile vendor/softvoice/worker.py` 通过。
- [ ] 真机验收（用户重启宿主）：SoftVoice 入口可见；完整运行时下载/选择；内置音色 + 自建音色包能出声；切换失败回退；停止/休眠/重启；非中文拒绝。
- [ ] 真实完整运行时下载（约 2.4 GB）与真实 Vulkan GPU 合成联调；P1 代码与单测使用伪 worker。
- [x] P2 低延迟三件：参考尾垫默认 8 帧（55→63、上限 187 自动降级）、Flash Attention 默认开启、fast 采样固定（21/0.81/0.68）；8 MiB 整句缓存 + `X-Softvoice-Cache` + 缓存命中不计 RTF；gate fast/stable + 开头静音裁剪（8ms 预卷）+ flush/定时器清理；面板显示引擎实际参数；`pnpm bench:softvoice` A/B 基准脚本。
- [ ] P2 真机 A/B（36 句 baseline vs fast、缓存命中、stable 负载）用户验收。
- [x] P3 语言与推荐整合：worker `zh/en/ja`；`softvoiceLangFor` 全量规则（显式透传、auto 压平、yue/ko 拒绝）；speak/API 逐段早校验与翻译文本对接；`RecommendChoice` 增 `softvoice`、先验/实测降级/上下文重置；面板统计注记与 yue/ko 引擎区警告；`sovits_speak` 工具描述补充 SoftVoice 语言限制。
- [x] P3 上游优化移植：`complete_native_piece` 混语悬空标点补句号；worker `BELOW_NORMAL_PRIORITY_CLASS`；模型/DLL SHA256 回执缓存到 `dataDir/softvoice/verify-cache`；长回复 24/32 字自然分段；`pnpm bench:softvoice` 支持 `--lang` 与 `--rounds` 配对顺序。
- [ ] P3 评估后暂不默认启用：低功耗休眠只卸载模型（保留停进程休眠兜底）、自适应播放缓冲（保留 gate fast / `stable`）；如需再单独做真机 A/B。
- [ ] P3 真机验收（重启宿主）：面板先验 SoftVoice、日/英显式与 auto 混排、yue/ko 拒绝、译文送入、32 字分段、缓存/RTF 统计、A/B 基准。
- [x] 魔搭镜像与双包安装：上传完整整包与上游便携包到 `wocwang/softvoice-for-coopanion`；安装器首选完整整包（失败退回旧流程）；新增可选便携版下载与独立目录 `0.5.8-portable/`；完整/便携两包可在「已安装模型」分别删除；语音页鸣谢上游 SoftVoice Stream。
- [ ] 真机验证便携版下载/使用/单独删除与完整整包下载（需重启宿主/空闲时实测）。
- [x] SoftVoice 多情绪参考：复用 `config.emotions` 与情绪面板/工具 emotion/自动判断；worker 清单预加载与逐句切换不重启；增删改触发防抖重载；便携运行时拒绝；删除音色包清理情绪与特征缓存；593 单测通过。
- [ ] 真机验收 SoftVoice 多情绪：添加/编辑/删除/试听、手动与自动情绪逐句切换、无重启、缓存与统计正常。
- [x] 0.16.3 表单拖拽与复用：抽出共用 `fileBase64` / `pickedFile` / `wireWavDrop`；SoftVoice「从 WAV 创建音色包」支持拖拽/点选 WAV 且台本为空自动填文件名，与 GPT-SoVITS 音色/情绪表单一致；复用「台本默认取文件名」提示；593 单测通过。
- [ ] 真机验收 0.16.3（重启宿主）：SoftVoice 从 WAV 创建音色包时拖拽或点选 WAV，台本自动填文件名（去掉扩展名）且仍可手改；GPT-SoVITS 音色/情绪表单拖拽与点选行为不变；提交后能成功创建音色包。
- [x] 0.16.4 SoftVoice 参考语言与 gsv.cpp 情绪：放宽 `voice.json.language` 到 Chinese/English/Japanese（创建表单选择、ZIP 导入保留，拒绝其它语言），目标合成仍 zh/en/ja；修复 `sovits_speak` 的 `lang` 参数旧描述「SoftVoice 仅支持 zh」；「音色」页情绪卡对 gsv.cpp 显示并复用 PyTorch 自定义音色情绪（含 `/tts` 情绪参考单测）；596 单测通过。
- [ ] 真机验收 0.16.4（重启宿主）：SoftVoice + 语音语言日语时 `sovits_speak` 正常念日语、不再误称只支持中文；从 WAV 创建日语/英语参考音色包（选对参考语言+台本）并试听；导入含 `language: Japanese/English` 的 ZIP 成功；gsv.cpp 下音色页可见情绪卡，自定义音色可添加/选用/试听/自动判断且出口换参考。
- [x] 0.16.5 SoftVoice 参考 WAV 自动重采样：`normalizeSoftvoiceRefWav` 支持 PCM 8/16/24/32-bit、float32/64、WAVE_FORMAT_EXTENSIBLE、多声道下混与 Blackman 窗带限 sinc 重采样到 24 kHz 单声道 PCM16；标准 24 kHz 单声道 PCM16 原样保留；从 WAV 创建音色包与 SoftVoice 情绪参考（添加/编辑）共用；598 单测通过。
- [ ] 真机验收 0.16.5（重启宿主）：用 48 kHz/44.1 kHz 或立体声 WAV 在 SoftVoice「从 WAV 创建音色包」直接创建成功并试听（无需手动转 24 kHz）；用同样 WAV 添加 SoftVoice 情绪参考成功；标准 24 kHz 单声道 WAV 行为不变。
- [x] 0.16.6 移除 SoftVoice 随包预设 `female` / `male`（只保留 `xll` / `dfy`）；自动清理旧数据目录残留、退役预设情绪配置与选中状态（回退内置音色）；599 单测通过。
- [ ] 真机验收 0.16.6（重启宿主）：SoftVoice 音色页只显示 `xll`、`dfy` 两个预设，不再出现 `female` / `male`；旧数据目录残留自动消失；GPT-SoVITS 的 4 个预设仍然可用。
- [x] 0.16.7 SoftVoice 基础音色/情绪清单热切换：worker 新增 `/v1/voice/switch`；世界层运行中走 `hotSwitchSoftvoiceSpec` 不重启 worker、不重载模型；失败保留旧音色；首次无特征缓存的新音色提取特征后短预热，之后缓存切换毫秒级；602 单测与真实运行时冒烟通过。
- [ ] 真机验收 0.16.7（重启宿主）：SoftVoice 运行中在 `builtin` / `xll` / `dfy` / 自建音色包之间点击「使用此音色」，worker PID 不变、无重新加载/预热过程，切换后下一句用新音色且正常出声；增删改情绪不再重启 worker；切换失败（如损坏包）保留旧音色并提示。
- [x] 0.16.8 排查并修复 SoftVoice 短句退化（dfy「你好。」、xll「你好！」固定 seed 21 不收敛到 360 帧上限）：动态单句 token 上限、`<=16` 字短句缓冲校验、截断时按 seed 序列 21→22→23→29→56→77 重试；真实冒烟两例均恢复（约 0.65–0.70 秒），其余正常。
- [ ] 真机验收 0.16.8（重启宿主）：SoftVoice 下 dfy「你好。」与 xll「你好！」能正常出声、不再报「生成达到上限」或连接断开；普通短句/长句听感与延迟无明显回归。
- [x] 0.16.9 基准期间发现并修复：`>16` 字流式改用 seed 23（修复英文 `Line 3`/`dfy Line 10-11` 等 seed 21 长片段退化）；`splitSoftvoiceText` 修复 33 字句末标点被单独切成一片的问题；602 单测通过；基准数据见 CHANGELOG 0.16.9。
- [ ] 真机验收 0.16.9（重启宿主）：英文长句（如「Line 3 measures first-audio latency and steady generation speed for the local voice.」）与 33 字整句正常输出、不再连接断开/报「没有可念的文字」；短句重试、热切换、首包延迟保持正常。
- [x] 0.16.10 调试修复：参考热切换失败记录失败指纹避免面板轮询每 500ms 重复尝试；热切换换音色成功后重置 SoftVoice RTF/首包窗口；32 字硬切遇纯标点尾部改为并入最后一片（33 字整句一片、64+句号 `32+33`），不拆词；新增单测，603 例通过。
- [ ] 真机验收 0.16.10（重启宿主）：热切换失败后不反复触发切换（旧音色保留）；切换不同音色后统计窗口从 0 重新累计；33 字标点结尾整句一次正常合成。
- [x] 0.16.11 继续调试：连续句末标点/收尾引号并入前句（避免纯标点片段 400）；尾部标点并入以 worker 60 字封顶；纯标点输入返回空并明确报错；同音色热切换失败后点「使用此音色」可手动重试；随机分句模糊测试 2 万例无越界/纯标点片段；真实运行时边界句通过；604 例单测通过。
- [ ] 真机验收 0.16.11（重启宿主）：32 字后接 `！？` 或带收尾引号的长句能正常出声；同音色情绪热切换失败后再次点「使用此音色」可重试且不再循环；其余热切换/统计/首包保持正常。
- [x] 0.16.12 云端/gsv 调试：`synthCloud` 与 `fetchCloudVoices` 超时/取消覆盖响应体读取（防卡死队列）；gsv 运行中改目录/地址/设备自动重启；gsv 启动代次保护修复停止后旧轮询覆盖状态与 sidecar 报错空等；新增 5 项单测，609 例通过。
- [ ] 真机验收 0.16.12（重启宿主）：云端厂家返回 200 头后卡住/断流时能按超时或 hush 立即结束、不卡队列；gsv 运行中切换 Vulkan/CPU 或改地址/目录会重启服务并最终就绪；连接已有 gsv 服务期间点停止不会跳回 ready/error。
- [x] 0.16.13 SoftVoice 移除星落落 `xll-8b209ac77575` 预设（只保留 `dfy`），删除包内资源并自动清理旧副本/情绪/选中状态回退内置音色；音色页切换 SoftVoice 音色不再弹确认框直接切换；单测与二级校验通过。
- [ ] 真机验收 0.16.13（重启宿主）：SoftVoice 音色页只显示内置 `soft-child-design-2` 与预设 `dfy`（不再有星落落），旧 `xll` 副本/情绪消失、若原本选中 xll 则回退内置；点「使用」直接切换不再弹确认框；GPT-SoVITS 的星落落预设仍正常。
- [x] 0.16.14 修复各引擎「气泡快消失了声音才出来」：`sovits_speak` 统一等这一句真正轮到出声再回执；播放器 `write()` 返回队列剩余时长、`flush()` 返回系统播放器入队前排队时长并新增 `queuedMs()`；多句排队时按上一句剩余时长推迟下一句气泡；系统播放器延后到整句 flush 后；hush/停止立刻放行等待；新增本地/云端排队、hush、系统播放器与 gsv 时序单测，文档同步。
- [ ] 真机验收 0.16.14（重启宿主）：本地 PyTorch / gsv.cpp / SoftVoice 与云端下，单句或多句回复的气泡都在对应这句声音响起时出现、不再早于声音数秒；中途 `sovits_hush` 或停止后等待中的工具调用立即结束、不卡住。
- [x] 0.16.15 修复「模型自主判断情绪」运行中开启/切引擎后不生效：`sovits_speak` 工具始终保留 `emotion` 参数位；新增 `gpt-sovits.emotions` 事件在启动/开关/可用情绪变化时告知模型当前可用名称（关闭也通知）；环境提示词与 describe 同步；单测覆盖参数常驻与事件推送。
- [ ] 真机验收 0.16.15（重启宿主后）：在 gsv.cpp 自定义音色（有情绪参考）开启「模型自主判断情绪」后，对话里让模型用带情绪语气说话，`sovits_speak` 调用参数应出现 `emotion` 且取值为界面列出的名称，保存的音频/听感使用对应情绪参考；切到没有情绪的音色或关闭开关后模型不再传 `emotion`。
- [x] 0.16.16 SoftVoice 参考语言自动判断 + 非中文音色包兼容：创建表单去掉参考语言手选，按转录自动判断 `voice.json.language`；worker 兼容上游 0.5.8 的 `Chinese` 限制，修复切换日语 `roxy` 包报「当前版本仅支持 Chinese 音色包」；真实运行时验证旧日语包可加载。
- [ ] 真机验收 0.16.16（重启宿主后）：SoftVoice「从 WAV 创建音色包」不再有参考语言下拉，日语/英语台本自动写入对应元数据；切换现有 `roxy` 日语音色包不再报「仅支持 Chinese 音色包」，能正常热切换并出声。
- [x] 0.16.17 情绪页修复：在有情绪的音色勾选「模型自主判断情绪」后切到无情绪音色，仍可取消勾选并添加情绪（复选框始终可点、添加按钮不再因自动开关隐藏）；「添加情绪」与「模型自主判断情绪」分成独立行并加间距/分隔线。
- [ ] 真机验收 0.16.17（重启宿主后）：在 roxy 等有情绪音色勾选「模型自主判断情绪」，切到没有情绪的音色（SoftVoice 内置/预设或 GPT 预设）后复选框可取消勾选；可编辑但无情绪的音色仍能看到并使用「添加情绪」；按钮与复选框不再挤在同一行。



## P0 — 移除「通用输出端口」+ 入站引导补一句（0.8.8，已装）

- [x] **删除功能**：`src/push.ts`、`tests/push.test.ts` 删除；`world.ts` 去掉 `PushSink`、合成完成入队推送与积压丢弃调用点；
      `client.ts` 删除 `link-push` 卡片（含「发送测试音频」与非本机地址提示）。
- [x] **配置**：`pushEnabled` / `pushUrl` / `pushToken` 从接口、默认值、`configSchema`、中英文案里移除；
      旧配置里残留的三个字段**静默忽略**，保存后不再写出。
- [x] **入站引导**：「本机语音接口（通用）」卡片下方新增一行 `apiHowTo`——地址 `http://127.0.0.1:<端口>`，
      有令牌加 `Authorization: Bearer`；本机插件通常直接填地址、不用带路径。入站接口 `httpApi` / `http-tts.ts` 未改。
- [x] 一级验证：`tsc --noEmit` 通过；`vitest run` 26 文件 **309 例** 全过；`build` / `check:audio` 通过。
- [x] 二级验证：`describe:extension` + `check:extension` 通过。
- [x] 本机安装：0.8.8 tgz 已装进 Coopanion，关键文件哈希与工作区一致。
- [ ] 真机验收（需重启宿主）：联动页没有推送卡片；接口卡下方能看到填写引导；老 `config.json` 带三个字段可正常启动。

## P0 — 接口卡置顶 + 端口占用提示 + 并发说明（0.8.7，已装待真机验收）

- [x] **位置**：`client.ts` 的 `link-api` 卡片在 0.8.6 就已经是联动页第一张（`ctx.root.append(api.el)` 先于其它卡片），
      本次把它变成真正的「主开关」：`httpApi` 关着时 `httpPort` / `httpToken` 置灰，小字换成 `apiOffHint`
      「开关关闭时端口与令牌不生效」。
- [x] **即时生效**：`world.ts` 的 `setConfigValue` 保存 `.httpApi` / `.httpPort` 后调用 `reconcileHttpApi()`：
      关掉 → `close()` 并清空 `httpTts`；开或换端口 → 重新 `startHttpApi()`；`httpApiStarting` 防重入。
- [x] **端口占用**：`startHttpApi` 抓 `EADDRINUSE` 存进 `httpApiIssue`；面板每 2 秒 `ctx.invoke('httpApiState')`，
      显示「被别的程序占用」或「正被本插件的推理地址占着（api_v2 默认也是 9880）」，并提示换成 9883。
      真机验证：对已被占用的 9880 直接调 `startHttpTts` → `REJECTED code=EADDRINUSE`。
- [x] **并发**：`http-tts.ts` 的 `run()` 链本来就是 FIFO 串行（并发 1），不另造队列；卡片小字写明
      「并发上限 1、排队 + 合成合计 120 秒、共用插件当前音色」。真机两路并发打 9880：两路都 200，
      2.09 s / 3.76 s 完成，墙钟 3.76 s ≈ 两段之和（串行、无交叠、无 500）。
- [x] **验证**：`tsc --noEmit` 通过；`vitest run` 26 文件 **315 例** 全过（新增 EADDRINUSE 1 例）；
      `build` 产出 `dist/webui.js` 80.5 KB / `dist/webui.css` 1.7 KB；`check:audio` 通过。
- [ ] 真机验收（需重启宿主）：联动页最上面是这张卡；关掉开关后 9880 应无监听；手动占住 9880 再开开关，
      卡片应显示「被别的程序占用」；改端口后不重启也应恢复监听。

## P0 — 「开放本机语音接口」确认为全局并移出 QQ 卡片（0.8.6，已装待真机验收）

- [x] 核实：`httpApi`（`config.ts:87/195/451`，分组 `link`）是**全局入站接口**；
      `world.ts:1278` 起服务，`http-tts.ts:220` 只绑 `127.0.0.1`，暴露 `/health`、`/models`、`/audio/speech`、`/tts`，
      token 可选；调用方不限于 QQ。`channelVoice` 才是 QQ 专用提示词开关（`world.ts:1195` 只用于旧 qq-final 的提示词）。
- [x] 面板：新增通用卡片「本机语音接口（通用）」承载 `httpApi` / `httpPort` / `httpToken`（`client.ts:1414-1419`）；
      「新版 QQ 插件」卡片只留 `channelVoice` 与对接指南。
- [x] 文案：中英文改成不绑定 QQ，说明这是入站接口（别人来取）。
      字段名、默认值、原生配置分组与运行语义不变，不做迁移。
- [x] 验证：`tsc` 通过；`vitest run` **26 文件 314 例** 全过；`build` 产出 `dist/webui.js` 77.5 KB；`check:audio` 通过；
      `describe:extension` / `check:extension` 通过；0.8.6 已装本机，关键文件哈希一致。
- [ ] 真机验收（需重启宿主）：联动页确认「本机语音接口（通用）」是独立卡片、QQ 卡片只剩渠道规则；
      开关接口与 QQ 渠道规则互不影响。

## P0 — 已配置收起引导 + 目录点选（0.8.5，已装待真机验收）

- [x] **已配置后收起引导卡**：`PanelState.setup.ready` 由 World 计算：自备目录 `isRuntimeDir` + 有
      `tools/portable_runtime.py`、已有服务地址已填、托管运行时就绪。ready 时引导卡只留
      「当前：… · 路径」+「更换目录 / 改用已有服务」，点开才铺开，改完自动收起。
      未配置 / 检测失败 / 缺 portable / 权重不配对仍显示完整引导；0.8.4 的陈述式标题继续生效。
- [x] **目录改点选**：用宿主面板 `ctx.pickPath({ kind: 'directory' })`（宿主 build 已确认存在），
      主按钮「选择目录…」→ 系统文件夹对话框 → 回填只读框 → 立即 `checkFolder()`；取消 / 异常静默。
      路径框默认只读，「手动输入路径」次要入口默认收起，点开才可编辑。
- [x] 一级验证：`tsc --noEmit` 通过；`vitest run` **26 文件 314 例** 全过；`build` 产出 `dist/webui.js` 78.1 KB；`check:audio` 通过。
- [x] 二级验证：`describe:extension` + `check:extension` 通过（0.8.5；仅既有 `sovits_speak` 默认配置描述告警与标签词表证书跳过）。
- [x] 本机安装：0.8.5 tgz 已装进 Coopanion；`dist/webui.js`、`src/world.ts`、`src/webui/client.ts` 哈希与工作区一致。
- [ ] 真机验收（需重启宿主）：点「选择目录…」确认系统对话框真的弹出、选中后回填并自动检测、取消无副作用；
      已配置状态下确认引导卡只剩一行摘要；清空配置后确认完整引导回来。

## P0 — 引导卡收紧（0.8.4，已装）

- [x] **引导卡提问收紧**：本地引擎下已选定有效目录并识别出权重后，标题改成陈述式「本机 GPT-SoVITS 目录」、
      副标题改成「已识别到目录与权重」；未选目录仍保持提问，检测失败 / 缺 `portable_runtime.py` /
      权重不配对的说明与按钮都不隐藏。
- [x] 一级验证：`tsc --noEmit` 通过；`vitest run` 全过；`build` 产出 `dist/webui.js` 74.2 KB；`check:audio` 通过。
- [x] 二级验证：`describe:extension` + `check:extension` 通过。
- [x] 本机安装：0.8.4 tgz 已装进 Coopanion；`dist/webui.js` 哈希与工作区一致。
- [ ] 真机验收：已配置状态下确认引导卡只剩摘要行。

## P0 — 下载提速（0.8.3 全部落地）

- [x] 训练依赖按版本判定：读 `gradio-4.*.dist-info`（`funasr>=1.3.7`），gradio 6.x / 缺 dist-info 算未就绪。
- [x] 运行时 GitHub 分片（cuda / rocm part0–part2）补 `ghfast.top` / `gh-proxy.com` 回落，官方仍排第一。
- [x] CPU 整包的 GitHub 兜底同样补两个加速前缀（与 cuda / rocm 分片一致）。
- [x] **多连接分片下载**：`fetchVerified` 对 ≥16 MiB 的文件默认开 4 路 Range 并发，按序合并；
      服务端不认 Range / 某段失败自动退回单流；SHA-256 整包校验与断点续传语义不变。
- [x] **pip 第二源**：训练依赖按 阿里云 → 清华 → 官方 PyPI 依次尝试（实测阿里云 1.47 MB/s > 清华 0.36 > 官方 0.03）。
- [x] **权重源测速择优**：不再写死 hf-mirror 优先；下载前按实测速度排序（每主机读 512 KiB、4 秒超时），
      结果缓存在数据目录 `source-speed.json` 12 小时；全部测速失败时保持清单原顺序。
- [x] 下载来源可见：面板状态行 / 训练日志显示当前来源主机，切源可见。

## P0 — 训练依赖假就绪（issue #14，0.8.1 已修）

- [x] `depsReady(dataDir, runtimeDir)` 实测当前运行时 `site-packages` 里的 `gradio` / `funasr`，不再只信标记。
- [x] 标记新增 `dir` 并绑定运行时目录；旧标记无 `dir` 视为过期，重装一次即重新绑定。
- [x] 启动失败原因（`No module named …` / 退出码 / 超时）进 `TrainerState.startError`，面板红字直显 + 「安装训练依赖」按钮。
- [x] `tests/trainer-deps.test.ts` 7 例；真机 cuda 有包 / cpu 缺包已核。
- [ ] 真机验收：cpu 档启动训练 → 面板直接显示缺 `gradio` 并可一键补装。

## P0 — 已有 GPT-SoVITS 接入（0.8.0，已完成待真机验收）

目标：用户下载插件前已经有完整 GPT-SoVITS 时，不再重复下载运行时。选了「本地」引擎后再问，
三选一（选目录 / 已在跑服务 / 下载托管），默认推「选目录」。

- [x] **目录识别**：新增 `src/gptsovits-folder.ts`——`inspectFolder()` 检查 `api_v2.py`、`runtime` Python、
      `tools/portable_runtime.py`；`walk()` 跳过 `runtime` / `pretrained_models` 等大目录；
      `pairWeights()` 按文件名主干配对 `.ckpt` / `.pth`，版本复用 `sovitsVersion()` / `checkWeights()`；
      参考音频只收 3–10 秒 wav，同名 `.txt` / `.lab` 当台本；Windows 长路径走 `fsPath()`。
- [x] **候选扫描**：`findFolders()` 在桌面 / 下载 / 文档与 Windows 盘根下一层找名字像 GPT-SoVITS 的目录，
      只给用户点选，不自动接入。
- [x] **服务探测**：`probeService()` 只在用户点「测试连接」时 `GET {base}/docs`，不自动扫 9880；
      `isLocalService()` 判断是否本机。
- [x] **World**：`findFolders` / `inspectFolder` / `applyFolder` / `probeService` / `useManaged` 五个方法；
      `applyFolder()` 服务端重新检查目录后才写 `runtimeDir` / `weights` / `voice.audio`；
      `PanelState.setup` 暴露当前接入方式；`applyWeights()` 对非本机服务只警告、不换权重。
- [x] **面板 UI**：「语音」页本地组顶部三选一卡；目录输入 + 检测 / 自动找 + 权重与参考音频列表 + 用这个目录；
      服务地址 + 测试连接 + 跨机提示；托管按钮回到「安装」。中英文案各 33 条。
- [x] **测试**：`tests/gptsovits-folder.test.ts` 20 例；全量 **280 例** 通过。
- [ ] **验收**：按 [docs/cloud-acceptance.md](docs/cloud-acceptance.md) 第 0d 节跑三条接入路径。

## P0 — 云端语音引擎（进行中，2026-11-08 开始）

目标：**本地 + 云端都通用**。手动切引擎；云端走 OpenAI 兼容的 `POST {base}/audio/speech`；
密钥用 AES-256-GCM 加密存盘（主密钥 `CORTICO_SECRET_KEY` 在部署 `.env`，没有就自动生成并追加）；
`config.json` 只留掩码；云端音色单独一份清单，与本地音色互不干扰。

- [x] **后端**（提交 `72e3938`）：`src/cloud.ts`（只收 WAV、错误分类、密钥脱敏）、`src/secret-store.ts`
      （AES-256-GCM、主密钥从 `.env` 读、缺失则生成并追加且写前备份、读不到时降级到 `data/secrets/master.key`）、
      `src/config.ts`（`ttsEngine` / `cloudBaseUrl` / `cloudModel` / `cloudVoiceId` / `cloudVoices` / `cloudKeyMask` / `cloudTimeoutMs` + schema）、
      `src/world.ts`（`engine()` / `cloudReady()` / `cloudIssue()` / `playCloudLine()`、`pump()` 与 9880 分流、
      面板状态字段、`setEngine` / `saveCloudKey` / `clearCloudKey` / `setCloudField` / `setCloudVoices`）。`tsc` 通过。
- [x] **面板 UI**（0.7.1 调整）：「语音」页最顶部是「语音引擎」**下拉**（请选择 / 本地 / 云端），新装默认未选择——
      此时只显示提示、不显示任何引擎设置；选好后只显示所选引擎的设置，另一个整组隐藏。「音色」页的本地/云端卡
      按同一规则显隐；通用设置（插件联动等）不受影响。老配置里的 `local` / `cloud` 视为已选择，未选择时合成按本地走。
- [x] **面板 UI**（「音色」页）：L1 音色分组（本地显示预设+自定义音色，云端显示云端音色清单）；
      云端分组含地址/模型/音色 id/超时 + 密码输入框（保存后只回显掩码，留空或提交掩码＝不修改）+ 音色增删。
      旧宿主没有 `ui.foldSheet` 时退回普通卡。
- [x] **测试**：`tests/cloud.test.ts`（URL 拼装、错误映射、脱敏、非 WAV 报错）、`tests/secret-store.test.ts`
      （加解密往返、掩码、主密钥缺失时写 `.env`、损坏/换钥/clear）。顺带修 `clear()` 留空文件导致「已设置但解不开」。
- [x] **文档**：README 加「云端语音」小节（配置步骤、密钥存放位置、限制：没有首块流式、整段返回）；
      CHANGELOG 新增 `## 0.7.0` 条目，并把已发布的 `## 未发布` 改回 `## 0.6.10`。
- [x] **版本**：工作区升到 **0.7.0**（新增能力，走 minor）；0.7.1 再升一档，改「语音引擎」入口与显隐；
      0.7.2 再升一档，去重「音色与台词」页并改权重/推理档交互。
- [x] **去重（0.7.2）**：「音色与台词」页的 `textLang` / `translateEndpoint` / `translateApiKeySecret` /
      `translateModel` / `speed` / `seed` / `promptLanguage` 搬进「音色」页底部「台词与翻译」卡（同一 schema、
      同一 `setConfigValue`），确认齐全后从 `webUi().panels` 移除整个 `cfg-voice` 页签（`configGroups` 保留供读取）。
- [x] **权重与推理档解耦（0.7.2）**：`weights.ts` 拆出 `checkWeights()`，保存音色只校验文件结构；
      换/新增/编辑选中音色时 `alignModel()` 按 SoVITS 版本头自动改 `voiceModel` 并回执 `modelSwitched`；
      `start()` 写不匹配警告，面板 `mismatch` 显示红字（云端引擎时不提示）。
- [x] **云端音色默认值（0.7.3）**：`src/cloud-voices.ts` 内置 OpenAI 官方 6 个音色；清单为空且地址是
      `api.openai.com` 时自动列出并默认 `alloy`，不写盘、老配置优先；`cloudReady()` / 面板 / 合成统一走
      「生效音色」。新增「从服务商拉取清单」（`GET {base}/audio/voices`，成功合并、失败可读提示），
      `tests/cloud-voices.test.ts` 覆盖默认值、解析、鉴权与脱敏。默认值策略参考 `cortico-world-voice-qq`（MIT），未移植代码。
- [x] **云端兼容性提示与设置小字（0.7.4）**：非 OpenAI 地址下把官方音色标「（OpenAI 官方）」；选中的是官方音色时
      云端卡显示黄色说明（不硬拦）。`lastError` 在云端卡以红字显示，换地址/模型/音色/引擎时清除。
      云端地址/模型/音色/超时/密钥与添加音色表单补中英双语小字（默认值、留空行为、必填与格式）。
- [ ] **发布**：等主人点头再 npm publish + 打 tag / push + 市场同步 + 回帖。
- [ ] **验收**：按 [docs/cloud-acceptance.md](docs/cloud-acceptance.md) 跑（真实厂商出声、9880 走云端、QQ 语音条带云端音频）。


## P0 — 0.6.0 / 0.6.1 发布（已完成，待真机代验）

- [x] **0.6.5 已发布**（2026-11-02 23:00，紧急）：修 0.6.4 的**静音回归**——0.6.4 的后端探针把两帧写给 audify
      （`write()` 只接受正好一帧），抛的 `Invalid size of the PCM data!` 被吞 → 两只后端都被判死 → **0.6.4 在 Windows 上
      完全没声**（与 `audioBackend` 取值无关）。修法：帧长统一走 `oneFrameBytes()`（与播放路径同一套算法），
      探针自己写失败不再判后端死刑（只 warn 后放行）。已在本机用随包 audify 真机对过（一帧 5120 B 成功、两帧抛错）。
      同时带 `-I` → `-s` 的自备运行时修复（#5）。
- [x] **0.6.1 已发布**（2026-11-02）：模型版本改下拉；`cut5` → `cut2`（#11）；音频后端 WASAPI/DirectSound 回退（#4、#8）；
      权重联接失败不再拖垮 App（#9）；版本号 0.6.1，已 `git push`（`a9bbc01`）。
- [x] issue 已回复 #2/#3/#4/#5/#6/#7/#9/#11；#9、#11 已关闭。
- [ ] 本机 `data\extensions` 仍是 0.6.0，要验证下拉与新后端需重装 0.6.1。

- [x] **打 ROCm 运行时整包**（2026-11-01）：`gpt-sovits-e91506f-1-win-x64-rocm.zip`
      **3,140,067,689 B**，SHA-256 `0b3f7f70…ccc945`，解压 **7,077 MiB**；
      分片 `.part0` 1,992,294,400 B、`.part1` 1,147,773,289 B。产物在 `D:\gsv-build-rocm\`。
- [x] 回填 `src/catalog.ts`：`RUNTIME_ASSETS.rocm` 的 bytes / sha256 / sources / parts 与
      `RUNTIME_EXTRACT_BYTES.rocm = 7,420,772,352` 已写入（sources 指向 `wocwang/gpt-sovits-for-coopanion`，
      若最终用别的魔搭仓名，改 `MS_SELF` 一处即可）。
- [x] **上传**：魔搭 `wocwang/gpt-sovits-for-coopanion`（整包，实测 `206 / 3140067689`）+ GitHub
      Release `runtime-e91506f-1` 两个分片（字节一致）。
- [x] `npm publish 0.6.0`：registry `dist-tags.latest = 0.6.0`（发布返回 202，约 4 分钟后生效）。
- [x] #228 定向回复：@chenshaoju、@Felixs777、@273126559、@ashfsdd 四位求 AMD 支持的（附清单），
      以及 @ANGOSUNG（告知正式版已上线、欢迎用 RX 9070 试）。
- [ ] **社区真机代验**：按 [docs/rocm-acceptance.md](docs/rocm-acceptance.md) 跑一遍，结果回填 HANDOFF §2；
      起不来时把日志贴回 #228。

## P1 — 收尾

- [x] **模型版本与推理档解耦（#228 新反馈，@niaolong233）**（0.6.0 已实现）：有人在显卡档想用自己训的 v2ProPlus 模型，
      但显卡档只认 v5turbo，自备的 v2ProPlus 权重被 `resolveTrained()` 以「当前推理档用的是 v5turbo」拒掉，放不进去。
      做法：新增配置 `voiceModel: 'auto' | 'v5turbo' | 'v2ProPlus'`（默认 auto = 现在的行为），
      `version()` 改为读它；CPU 档选 v5turbo 仍然忽略（社区反馈慢到出不来；我们未在 CPU 上实测过 v5turbo）；
      权重按钮按所选版本下载（切到 v2ProPlus 多下约 307 MB：s2Gv2ProPlus + eres2netv2）；
      训练面板的默认版本（`COOPANION_TRAINER_VERSION`）跟着这个配置走；`OUTPUT_GAIN` 已按版本区分，不用改。
      验收：显卡档 + 自备 `06` 权重能加载出声；切回 auto 恢复 v5turbo；面板文案中英同步；补 `world`/`weights` 单测。
- [ ] `check:extension` 的两条 warning：
      ① `sovits_speak` 在默认配置下的 description 与 `describe.tools` 声明不一致（历史遗留，市场只显示声明）；
      ② 标签词表读不到（本机证书吊销检查坏了，`UNABLE_TO_VERIFY_LEAF_SIGNATURE`），换台机器或设
      `CORTICO_MARKET_INDEX_BASE` 镜像再核一次。
- [ ] 0.6.0 发布说明里写清：ROCm 只支持官方 8 款卡、要 Win11 + Adrenalin 26.2.2+、要自己开长路径；
      一键写入 QQ 配置会改 QQ 插件配置（认证风险已知）。
- [ ] 可选：把「逐项复制」按钮作为「不想让插件写配置」的替代交互加回来（0.5.29 的那两个提交还在历史里）。

## P1.5 — macOS（0.6.6 已正式发布）

- [x] 按 #10 的路线实现（2026-11-02）：`src/platform.ts` 收口解释器/tar/PATH/发布判定/播放差异（全部带 `platform` 参数，
      darwin 分支在 Windows 上也能跑单测）；`player.ts` 走 `afplay`（攒 PCM → 临时 WAV → 排队播，`cut()` 停播+清队列）；
      `server.ts` / `trainer.ts` / `install.ts` 改用平台解释器与 PATH，macOS 子进程独立进程组按组收，
      权重目录在非 Windows 上建普通目录符号链接。`tests/platform.test.ts` 14 例。
- [x] 顺带收口：`gpu.ts` 非 Windows 直接短路（不 spawn `powershell`/`nvidia-smi`）；`assertRocmPaths` 跳过读注册表；
      `tierOptions` 只给「自动 / CPU」、`audioBackendOptions` 只给「自动」；面板新增 `tierMac` 说明。
- [x] 说明写清：自备运行时约 7 GB、`afplay` 只整段播（首字延迟＝合成时间）、无设备选择（音量仍走 `afplay -v`）。
- [x] **M3 真机实测**（#10 作者 ink1453，2026-11-02）：五项全过——启用/面板、自备运行时起服务、试听出声、
      排队不打断（口径作废）、闲置停服后自动拉起；`core.log` 无 warn。实测暴露两个问题，都已修：
      ① CPU 档恒用 V2 Pro Plus（说明书写错了，已改 README，并加「缺权重点名」提示）；
      ② `-I` 与上游 `api_v2.py` 的 `from tools.portable_runtime import …` 冲突——`-I` 会踢掉脚本目录、
      还连带 `-E` 忽略 `PYTHONPATH`，改用 `-s`（`PYTHON_ARGS`）后自备运行时的 venv 能直接 `import tools`。
- [x] **0.6.10 已发布**（2026-11-06）：① 切换音色立刻换权重（选中/增删改后直接调 `/set_*_weights` 并清失败标记；
      官方音色不再继承全局自备权重；权重签名带版本与底模，修掉「切回 dfy 还是祀的声音」）；② 新增「系统播放器
      （安全模式）」音频后端，不加载 audify、WAV 交系统播放，绕开 #13 的 RtAudio 原生崩溃（本机 4.2 s 音频
      5.6 s 播完）；③ 修正官模 LoRA 的过时说法。214 例全过；#13 已回；市场同步 #775。
- [x] **0.6.9 已发布**（2026-11-04）：① 配置页「模型版本」「音频后端」恢复下拉（`panelOptionsFor` 补 case 并抽出导出，
      `tests/config-options.test.ts` 盯着四个选项源）；② `normalizeVoiceModel()` 把旧手填显示名归一成 key（未知回 auto +
      启动 warn），`WeightsJob` 空表兜底，修掉 `baseReady()` 抛 `Cannot read properties of undefined`；③ 文案删掉底模音色
      主观描述，README 补实测速度表（显卡 1.72/1.90 s、CPU 7.74 s）。212 例全过；市场同步 #719。
- [x] **0.6.8 已发布**（2026-11-04）：QQ Bot（qqbot）「文字+语音条」：新增 `qqbotVoice` 开关，提示词规定
      `sovits_speak(silent: true)` → `[blob …]` → `qqbot_send_message.voice`；旧插件（qq-final / NapCat）
      继续走 9880 的 `qq_send voice=true`；两个开关可同开、按回复工具名分规则。补了两个坑：9880 对 qqbot 无效
      （它只认句柄/公网 URL）、`c2c:<OpenID>` 不能喂给只收纯数字的 `qq_send`。联动页改成五张 `ui.foldSheet`
      折叠卡（带摘要，旧宿主回退普通卡）。206 例全过；市场同步 #715；讨论 #228 已发说明。
- [x] **0.6.7 已发布**（2026-11-04）：① ROCm NLTK 语料同步进运行时（市场评论区 @ANGOSUNG 报告；上游
      `tools/portable_runtime.py` 把 `NLTK_DATA` 硬赋值到 `<运行时>/runtime/nltk_data`，只补数据目录无效）；
      ② AMD 名单补全 7 个同架构型号 + `(TM)`/空格归一化（#12 触发核查）。197 例全过；市场同步 issue #709。
- [x] **0.6.6 已发布**（2026-11-03）：`os` 加 `darwin`，macOS 正式可用；`0.6.5-mac.2` 上 ink 复验通过
      （`api_v2.py` 保持上游原样、服务 11 s 就绪）；PR #10 已评论并关闭（署名保留）；市场同步 issue #691。
- [ ] **等 ink 装正式版后回最后一次结果**：他说过「装正式版后再回一次结果」，通过就关 #5。

## P1.6 — 待主人拍板 / 已调研待做（2026-11-02 记）

- [x] **#6 长句电流声：已按「口径差异、非缺陷」收尾**（2026-11-03）。ink 用同一份 `scripts/analyze-noise.py`
      重算他那批样本：长句 1.73–1.81 %、短句 2.56–2.59 %、spikes 全 0，与我们这边同量级；之前 5–9 % 是
      另一套指标（20 ms 帧高频能量 p95 的相对差）。数据记在 docs/noise-ab.md。**不改默认流式/切句参数**；
      若他主观仍有电流声，另开一条按原始 WAV 查播放链。
- [x] **#6 的本地 A/B 已做完**（2026-11-02，11 组：v5turbo/cuda 9 组 + v2ProPlus/cpu 2 组）：**本机复现不出电流声**
      （高频占比 1.1–1.8 %、咔哒尖峰全 0，各组合差异 <0.3 个百分点），所以「分段/流式接缝」假设在本机不成立，
      **暂不改默认参数**。附带发现：CPU 档流式比非流式慢约 35 %（37.6 s vs 27.7 s / 20 s 音频）。
      方法与数据见 docs/noise-ab.md，分析脚本 scripts/analyze-noise.py 已入库；下一步请 ink 用同一脚本重算他那份样本。
- [x] **#7 响应头已随 0.6.6 发布**：`x-sovits-first-chunk-ms` / `x-sovits-synthesis-ms` / `x-sovits-duration-ms`；
      对方确认「不急需 chunked PCM」，真流式端点单开一轮再做（约束：RVC 要整段、队列并发语义、客户端适配）。
- [x] **正式版已带 `darwin`**：0.6.6 发布，市场同步 #691。

## P2 — 冻结项 / 已知但先不动

- [ ] **ONNX / TensorRT 推理引擎：不做**（2026-11-02 主人决定）。收益不确定、要再养一条推理链与一份 3–4 GB 运行时；
      若以后重启，先看 `High-Logic/Genie-TTS` 是否支持 v5turbo，并在本机（RTX 5070 Ti Laptop）量基线再定。

- [ ] 云端 TTS：主人保留意见，未拍板，不实现。
- [ ] QQ 语音投递 `qq_audio`：主人说先不管。
- [ ] 仓库清理：先不动；`*.tgz` 留着备用（注意 0.5.28 的 tgz 已被本轮重打包覆盖）。
- [ ] 显卡档 4.14 GB 真机下载未实测；GitHub 兜底源国内不可用。
- [ ] 解压过程不可取消。
- [ ] ROCm 档只有 gfx1201（RX 9070）真机验证；gfx1101（RX 7800 XT）首次反馈 FAST 报 `miopenStatusInternalError`，0.13.7 加了「预热失败自动切 HYBRID 并记忆」，待社区复验。
