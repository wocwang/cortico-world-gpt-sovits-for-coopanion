# 大肥鱼语音全能包

`@beitawang/cortico-world-voice-allinone`

本包是原「GPTSovits 语音」（`@wocwang/cortico-world-gpt-sovits-for-coopanion`）的续作。老用户请先卸载旧包，
再安装新包 `@beitawang/cortico-world-voice-allinone`（两个包 id 相同，不能共存；扩展 id 仍为 `gpt-sovits`，原配置与数据可直接继承）。

现已全面支持**本地 / 云端双引擎**与 **NVIDIA / AMD（ROCm，实验性）/ CPU** 三种方案；本地可选
GPT-SoVITS（PyTorch）、gsv.cpp 加速（实验，仅 V5）或 SoftVoice 轻核语音（实验，Windows + Vulkan / macOS Apple Silicon + Metal），云端支持自定义 OpenAI 兼容与多家厂商接口（填自己的 Key）。

给 Coopanion 桌宠配上真实的 GPT-SoVITS 语音：桌宠每次说话，插件就在**你自己的电脑上**把这句话合成出来、从声卡播出，全程本机运行、不上传任何录音。不想装运行时或这台机器跑不动本地模型时，也可以手动切到**云端接口**（OpenAI 兼容及多家厂商，填自己的 API Key；切到云端后，台词文字会发给所选服务商）。**AMD 与 NVIDIA 显卡都能用**——NVIDIA 走 V5 turbo；AMD 名单内的型号自动走 ROCm 档（**实验性功能，欢迎反馈**），名单外会提示「当前显卡不在支持名单内」，没有独显或 Intel 显卡走 CPU 档（v2ProPlus，慢一些但能用）。PyTorch 档在 CPU / 核显（或实测 RTF 持续大于 1）时，**播放预缓冲默认取 0.4**，减少「生成慢于播放」的断续；GPU 档维持关闭，手动调过的值不会被覆盖。语音页的状态卡会显示最近几句的**实测 RTF 与首包延迟**，引擎下拉旁给出**推荐与理由**（只建议，不会自动切引擎）。

## 支持我

项目开源免费，特别喜欢可前往我的[爱发电主页](https://afdian.com/a/wocwang) 支持我～

## 和另外两个声音插件一起用

本机这条声音链路一共三个插件，可以单独装，也可以一起装：

| 插件 | 端口 | 作用 | 启动占用 |
| --- | --- | --- | --- |
| **本插件**（GPTSovits 语音） | `:9880` | 说话：文字 → 语音，本机外放或交给 QQ | 显卡档常驻约 2–3 GB 显存（按需加载后 1.5–2.5 GB），V5 turbo 卷积瞬时工作区可能冲到十几 GB（可用 `maxVramGb` 限制）；CPU 档约 4–6 GB 内存 |
| **RVC 变声** | `:9881` | 把干声换成小肥鱼 / 星落落大肥鱼的音色 | 显卡档约 1 GB 显存、内存约 2.5 GB（实测）；启动约 25–30 秒 |
| **DiffSinger 唱歌** | `:9882` | 唱歌：歌词 → 绮萱的歌声 | 纯 CPU，内存约 1.3 GB、不占显存（实测）；引擎载入约 7–11 秒 |

配合方式：

- 说话走本插件，唱歌走 DiffSinger 唱歌插件；
- 本插件的「出口变声」可以让交给 QQ 的语音先过 RVC；
- QQ 里发 `【唱】歌词` 的语音请求会被转给唱歌插件，唱好再回传（「与其他插件联动」里的「唱歌插件地址」）。

---

## 普通用户：装完就能用

1. **安装**：在 Coopanion 插件市场搜索「大肥鱼」「语音」「声音」「说话」或「GPTSovits」安装。
2. **等待自动下载**：装好后插件会自动下载语音运行时和模型（显卡档约 4–7 GB，取决于网速，几分钟到十几分钟）。下载默认走国内镜像，大文件开 4 路分段并发（服务端不支持时自动退回单流）；权重来源会按本机实测速度择优，12 小时内复用测速结果。**期间桌宠暂时没有声音，属正常**，下载完自动出声。
3. **开始聊天**：什么都不用配置——默认音色就是「大肥鱼_星落落版本」，桌宠说话自动带声音。

控制台里的「大肥鱼语音全能包」按分类页签展示：**语音 / 输出与保存 / 与其他插件联动 / 推理服务 / 音色 / 训练**。每个分类单独点开，字段与配置页是同一份值，改完即时保存；音色、自备权重与台词翻译都在「音色」页里，不再有单独的「音色与台词」页签。

### 电脑上已经装过 GPT-SoVITS

不用再下载一遍运行时。在「语音」页把引擎选成**本地**后，第一次会看到「你已经装过 GPT-SoVITS 了吗」，三选一：

| 你的情况 | 点这个 | 接下来 |
|---|---|---|
| 有整合包 / 仓库目录 | **有，选目录**（默认） | 点「选择目录…」弹出系统目录框，选中后回填并立即检测，列出可用的训练权重与参考音频，点「用这个目录」。老用户也可以点「手动输入路径」直接粘贴根目录 |
| 已经用 `api_v2.py` 跑着服务 | **已经在跑服务** | 填地址（默认 `http://127.0.0.1:9880`），点「测试连接」；连上才保存 |
| 都没有 | **都没有，下载托管** | 回到原来的方式，点「安装」下载运行时 |

- 已经配置好（自备目录校验通过 / 已有服务地址已填 / 托管运行时就绪）之后，这张引导卡会收起成一行摘要 +
  「更换目录 / 改用已有服务」，不再每次问；点「更换」才会重新展开完整引导。
- 目录选择走宿主面板的原生选择器（Windows 系统文件夹对话框等）；取消或打不开时静默返回，不改配置、不报错。
- 目录要能看到 `api_v2.py` 和自带的 `runtime` Python（整合包才有；`git clone` 的仓库请用虚拟环境跑服务，走第二条）。
- 新版 `api_v2.py` 需要 `tools/portable_runtime.py`；缺这个文件的旧整合包会提示先双击 `go-webui.bat`，再回来选「已经在跑服务」。
- 地址不在本机时只提示、不改对面的权重：权重与参考音频的路径只在同机有效。
- 接入只改 `runtimeDir` / `serverUrl` 等既有配置，不改字段含义，也不做数据迁移。



### 常见问题

**第一次装完没声音？**
正在下载运行时与模型（看语音页的下载进度）。显卡档首次启动还要编译一次 CUDA 内核（约 1–2 分钟，只此一次）。之后每次开机都是几秒内就绪。

**提示 `ModuleNotFoundError: No module named 'AR'`？**
运行时解压不完整，缺 `GPT_SoVITS/AR`。0.5.16 起会在启动推理前自动用包内副本补齐，不用管；旧版可以重装运行时，或从上游 GPT-SoVITS 整包里把 `GPT_SoVITS/AR` 复制到运行时的同名目录。

重装/更新运行时不需要手动先停服务：下载和解压期间可以继续说话，真正替换 `runtime/` 前会自动停服并等文件句柄释放，装好后恢复。若仍提示占用，检查任务管理器里是否有残留的 `python.exe` 正在使用运行时目录。

**想换个声音？**
设置 → 「大肥鱼语音全能包」→ 音色下拉，四个预设任选：

| 音色 | 说明 |
|---|---|
| 大肥鱼_星落落版本(中英) | **默认**。蒸自肥鱼 CosyVoice3，中英双语；底模 + 参考音频零样本合成，不下载训练权重 |
| 大肥鱼(日中英) | 旧默认音色，日语参考（另有中文/英文参考）；使用官方底模 |
| 女声 | 普通话女声 |
| 男声 | 普通话男声 |

选完即生效，音频和台本都是配套的，不用填任何东西。

**想用自己（或别处）的声音？**
两条路：

- **简单**：准备一段 3–10 秒的干净录音（WAV），在语音页上传，并填上录音里说的那句话（逐字一致）。系统默认音色和上传的参考是一对，差一个字音色就会变。
- **进阶**：用 [GPT-SoVITS](https://github.com/RVC-Boss/GPT-SoVITS) 自己训练，把训出的两个文件填进「自备 GPT 权重 / 自备 SoVITS 权重」两个框，服务在跑也会就地换上、不用重启。详见下方「自备训练权重」。

**想一句话换一种演法（情绪）？**
在「音色」页下方给**当前音色**添加「情绪」：每条情绪是一段 3–10 秒参考音频 + 逐字台本，合成时换这套参考。

- **手动**：在情绪行点「选用」，之后都用它；「模型自主判断情绪」关着时有效。
- **自动**：打开卡片最下面一行「模型自主判断情绪」，模型按句在 `sovits_speak` 里传 `emotion`；此时手动选择失效（只忽略，不清空），关掉开关即恢复。只影响本插件合成的句子。开关或当前可用情绪变化时，插件会推送一条 `[gpt-sovits.emotions]` 事件告知模型可用名称，运行中切换引擎/音色/情绪后无需重载系统前缀。
- **QQ**：QQ Bot 语音条由本插件合成，自动选择生效；旧 QQ 插件（qq-final）在「TTS 额外参数(JSON)」里填 `{"emotion":"开心"}` 可固定一个情绪（`voice` 留空则沿用本插件当前音色与手动情绪）。
- **预算**：gsv.cpp 的参考缓存是全局 8 槽（键=音色+参考内容哈希），当前音色的「基础+情绪」建议不超过 6 条；超过后每次换参考可能多花约 0.4–0.6 秒。预设音色只读（可选用、试听，不能增删改）。
- **期望**：参考音频换情绪是弱控制，不同参考主要改变语气/表现力，不会像专用情感模型那样精确；音色也可能轻微漂移，建议每个音色 3–5 条差异明显的情绪。

**需要什么硬件？**
有 NVIDIA 显卡自动走显卡档（V5 turbo，又快又好）。想换另一套底模、或要加载自己训的 V2 Pro Plus LoRA 时，在「模型版本」里选 V2 Pro Plus 即可（首次切换可能多下约 300 MB 权重，服务会重启一次）；自己训的 V2 Pro Plus LoRA 只在选了这个版本时才能加载。

本机实测（RTX 5070 Ti Laptop 12 GB、同一句 30 字、`dfy` 音色、不开 RVC、暖机后中位数）：

| 推理档 | 模型 | 合成耗时 | 音频时长 | RTF |
|---|---|---|---|---|
| 显卡（CUDA） | V5 turbo | 1.72 s | 6.07 s | 0.28 |
| 显卡（CUDA） | V2 Pro Plus | 1.90 s | 6.19 s | 0.31 |
| CPU | V2 Pro Plus | 7.74 s | 6.34 s | 1.22 |

**显卡上两套底模速度只差约一成**，V2 Pro Plus 并没有慢多少；CPU 档比显卡慢 4–5 倍。CPU 档选不了 V5 turbo：我们没在 CPU 上实测过它，社区反馈是慢到出不来，代码里直接挡掉。没有 NVIDIA 但有官方支持的 AMD 显卡时走 ROCm 档（同样是 V5 turbo）：RX 9070 XT / 9070 GRE / 9070、AI PRO R9700、RX 9060 XT、RX 7900 XTX / 7900 XT / 7900 GRE、PRO W7900 / W7800、RX 7800 XT / 7700 XT / 7700、PRO W7700（四套架构：gfx1201 / gfx1200 / gfx1100 / gfx1101；板卡厂系列名如「大地之神」不影响识别，按芯片名匹配），要求 Windows 11、Adrenalin 26.2.2 或更新。首次预热如果报 MIOpen 内部错误，插件会自动改用 HYBRID 再试一次，并按显卡记住；正常卡仍用 FAST。ROCm 的内核库文件名会超过 Windows 260 字符的路径上限，所以这一档要先自己开启长路径（系统设置里改注册表 `LongPathsEnabled=1`，插件不会替你改），或者把 Coopanion 装在很短的路径下。其余显卡（含 RX 6000 系列、RX 7600 系、Intel）自动走 CPU 档（v2ProPlus），能出声但慢一些。RDNA2 的 `gfx1031`（RX 6700 / 6750 系列等）在 AMD 官方 ROCm Windows 支持表里是 Runtime ❌ / HIP SDK ❌，插件不会硬上；这类 A 卡建议改用「本地 · gsv.cpp 加速（实验）」，它走 Vulkan、不需要 ROCm，内存也比 CPU 档轻得多（见下方 gsv.cpp 章节）。

**会联网吗？会泄露隐私吗？**
联网只发生在**下载**运行时与模型的时候；之后所有语音合成都在你电脑上完成，**不上传任何录音与文本**。

**怎么让桌宠闭嘴？**
对话里直接说「安静一下」，桌宠会停掉正在念的句子。

### 和 QQ 一起用（把桌宠的声音发到 QQ）

三类 QQ 插件，按接入方式分两组：

| QQ 插件 | 接入方式 | 怎么把声音给它 | 本插件要开什么 |
|---|---|---|---|
| **`cortico-world-qq-final`**（NapCat，推荐） | NapCat / OneBot | 它自己合成语音：把它的「语音模型网址」指向本机 | 「开放本机语音接口」+「其他渠道的语音交给对方插件」 |
| **`cortico-world-qqbot`**（官方 QQ Bot） | QQ 官方 Bot API | 它只接收音频句柄：bot 先静音合成，再把 `[blob …]` 填进 `qqbot_send_message` 的 `voice` | 「QQ 机器人语音条」 |
| `cortico-world-qq`（老） | NapCat / OneBot | 让 bot 用 `sovits_speak(silent: true)` 念一句，回执带回 `[blob …]` 句柄，填进 `qq_draft` 的 voice | 「把整句语音交给其他插件」（不开时 `silent: true` 也回句柄） |

- `qq-final` 与 `qq` **都连 NapCat**：这两个二选一（同一条消息会被处理两次）。
- `qqbot` 走官方 Bot API，是另一个账号体系，**可以和 NapCat 那条同时开**；本插件里两个开关也互不冲突——提示词按回复工具分开（`qq_send` 走 `voice=true`，`qqbot_send_message` 走句柄）。
- 三条路都支持「文字 + 语音条」在同一条消息里发出，发往 QQ 的那句不在本机外放。

**接 QQ Bot（`cortico-world-qqbot`）的完整步骤：**

1. **装 FFmpeg**：QQ Bot 插件用它把 WAV 转成 SILK。`ffmpeg` 在 PATH 里就行；不在 PATH 就在 QQ Bot 配置的 `worlds.qq-official.ffmpegPath` 里填绝对路径。
2. 本插件控制台 →「与其他插件联动」→ 打开**「QQ 机器人语音条」**。**不用**开「开放本机语音接口」——qqbot 只接受宿主句柄或公网 URL，`127.0.0.1:9880` 它取不到。
3. 重启 Coopanion（改的是环境提示词，重启后新对话生效）。
4. 在 QQ 里让它用语音回一句：它先 `sovits_speak(silent: true)` 静音合成，再把回执里的 `[blob …]` 填进 `qqbot_send_message` 的 `voice`，文字与语音条在同一条消息里到达，本机不出声。

QQ Bot 这条的限制：语音条只在**私聊与群**可用，频道/频道私信只收图片；单条语音上限 **20 MiB**（常见台词 1–3 MB，不会撞）；整句 **45 秒**没合成完时回执不带附件，只会发文字。

**版本要求**：qq-final **0.6.29 起**已删除语音语义判定模型，**不需要任何密钥**——是否发语音由主模型在调 `qq_send` 时自己带 `voice=true` 决定。0.6.24 及更早的版本仍要自己配判定密钥（本插件不再代填）。

**接 qq-final 的完整步骤：**

1. 本插件控制台 →「与其他插件联动」：打开**「开放本机语音接口」**（端口默认 9880，可改），再打开**「其他渠道的语音交给对方插件」**（这样 QQ 的回复不会又在本机念一遍；本机对话页照常出声）。
2. 同一页往下有**「QQ 语音对接」**：会按当前端口和音色生成要填的值，可直接点**「一键写入 QQ 配置」**（先备份 `config.json`，然后写进 QQ 插件；重启 Coopanion 生效）；也可以点「复制全部」照着填到 qq-final 的「QQ · 语音收发」：
   ```
   实现方式（provider） = local
   语音模型网址          = http://127.0.0.1:9880
   发语音（tts）         = 开
   音色（voice）         = xll        # 可选：点名音色 xll / dfy / female / male 或自定义音色名；留空用本插件当前音色
   TTS 模型名            = tts-1
   请求超时              = 120
   ```
3. **不用配判定模型，也不用填 Key**：qq-final 0.6.29 起删掉了语音语义判定（端点/密钥/模型三项都没了），
   要不要发语音由主模型自己调 `qq_send(voice=true)` 决定；`local` 供应商本来就免 API Key。
   点「一键写入」只会写实现方式、语音模型网址、音色、超时这几项。旧版 qq-final（< 0.6.29）
   仍走它自己的判定配置，需要你自行指定密钥变量并在部署 `.env` 里配同名变量。
4. 两个插件都别忘：本插件的「推理服务」要处于就绪（面板灯绿）。本插件的接口 Token 建议留空；填了 Token 时 qq-final 的 local 方式不会带上它。改完 qq-final 的语音配置后重启 Coopanion。

**能点名哪些音色？** 本地语音接口的 `voice` 支持：预设 `xll`（星落落） / `dfy` / `female` / `male`，以及你自己建的自定义音色的**名字或 id**；认不出就用插件当前音色。要指定情绪，在请求体（或查询串）里加 `emotion`（名字或 id）：显式给了 `voice` 时就只认显式 `emotion`，`voice` 留空时沿用当前音色的手动情绪。qq-final 的「TTS 额外参数」会原样并入 `/audio/speech` 请求体，填 `{"emotion":"开心"}` 即可固定一个情绪，无需改 QQ 插件。

**注意**：`provider = custom` 也能用（同协议，但要同时填 API Key）；`native`（NapCat 自带 TTS）拿到的是**别的声音**。`voxcpm` 协议与本插件一致：把「VoxCPM 服务地址」填成 `http://127.0.0.1:9880`，用的就是本插件的声音（`/health` 探活 + `/tts` 合成，无需 API Key）。

### 和手机 CooLink 一起用

CooLink 手机上目前只有气泡与通知，**没有音频播放**，所以手机端听不到本插件的声音，也不会把电脑声音转发到手机：

- 对方在手机 CooLink 上说话/打字时，Coo 在手机这一边用 `phone_say` / `phone_ask` 回答；提示词已明确这种回复**不要**调用 `sovits_speak`，也不要为了配套额外补 `pet_say`，避免电脑突然外放或在两边各说一遍。
- 想听本插件的声音，请在电脑这一边开口（桌宠/对话页），这一句才会走 `sovits_speak` + `pet_say` 并从电脑扬声器播放；QQ 语音条等联动也不受影响。
- 以后若要手机也播放同一套声音，需要 CooLink 页面侧增加音频播放能力，再由本插件提供可取的 WAV（例如 `sovits_speak(silent: true)` 产出的音频句柄 / Core `/api/blob`，或经 0.3.0 带认证的远程接口传输；手机不能直接访问电脑的 `127.0.0.1`）。本插件不能直接跑在手机网页里。

---

## macOS（自备运行时）

内置运行时包只有 Windows（win-x64）版，macOS 这边**不下载任何运行时**，走「自备运行时目录」这条已有的入口，播放交给系统自带的 `afplay`。

**准备一个运行时目录**（`python3 -m venv runtime` 生成的布局正好是插件要找的 `runtime/bin/python3`）：

```bash
git clone https://github.com/RVC-Boss/GPT-SoVITS.git gpt-sovits
cd gpt-sovits
python3 -m venv runtime
runtime/bin/python3 -m pip install -r requirements.txt
```

**权重**：macOS 只有 CPU 档，而 CPU 档固定用 **V2 Pro Plus**（V5 turbo 在 CPU 上跑不动，配置里选了也会退回）。
`GPT_SoVITS/pretrained_models/` 下要有：

| 文件 | 字节 | 地址 |
|---|---|---|
| `s1v3.ckpt` | 155,284,856 | `https://www.modelscope.cn/models/XXXXRT/GPT-SoVITS-Pretrained/resolve/master/pretrained_models/s1v3.ckpt` |
| `chinese-hubert-base/`（3 个文件） | 188,812,078 | 同目录 `chinese-hubert-base/…` |
| `chinese-roberta-wwm-ext-large/`（3 个文件） | 651,495,070 | 同目录 `chinese-roberta-wwm-ext-large/…` |
| `fast_langdetect/lid.176.bin` | 131,266,198 | 同目录 `fast_langdetect/lid.176.bin` |
| `v2Pro/s2Gv2ProPlus.pth` | 200,125,741 | 同目录 `v2Pro/s2Gv2ProPlus.pth` |
| `sv/pretrained_eres2netv2w24s4ep4.ckpt` | 107,528,697 | 同目录 `sv/pretrained_eres2netv2w24s4ep4.ckpt` |

缺文件时 0.6.5 起会在启动失败的原因里点名缺哪个（以及上面这两条 CPU 档专用权重）。

**在配置里填**：`runtimeDir` = 上面那个 `gpt-sovits` 目录（要能看到 `api_v2.py` 与 `runtime/bin/python3`）。填好后推理档只剩「自动 / CPU」：macOS 没有可下载的运行时包，「自动」就是 CPU 档。

**限制与实测**（Apple M3，官方 GPT-SoVITS + 本插件的 xll 权重，纯 CPU）：

- 自备运行时约 7 GB（Python 依赖 + 权重），插件不会替你下。
- 播放是「整段落盘交给 `afplay`」：首字延迟等于这句的合成时间（CPU 档本来就这样）。
- 新台词**排队**，不会打断正在播的那句；要停用「停止播放」（`sovits_hush` / 面板停止），0.1 秒内 `afplay` 退出并清队列。
- 输出设备只有「系统默认」，面板不再列设备；音量仍由配置里的 `volume` 控制（`afplay -v`）。
- 速度参考：11 字 4.6 s、25 字 16.0 s、93 字约 42 s。
- 训练面板按「自备目录不支持训练」处理；要训模型请在 Windows 那边或另开一份上游仓库。
- 上游 `api_v2.py` 在设置 `sys.path` 之前就 `from tools.portable_runtime import …`，0.6.5 起插件给子进程设了 `PYTHONPATH=<运行时目录>`，不必再改运行时的 `api_v2.py`；更早的版本会报 `No module named 'tools'`。

> macOS 从 **0.6.6** 起正式放开（`os` 含 `darwin`，市场在 Mac 上也会展示）。装法同 Windows，但**没有一键运行时**：
> 必须先自备一份 GPT-SoVITS（见上）并在面板里填「自备运行时目录」。已在 Apple M3 上实测：服务就绪约 11 s、
> 试听出声、闲置停服后自动拉起，`api_v2.py` 保持上游原样即可。

### macOS 上的 SoftVoice 轻核语音（Apple Silicon + Metal，需自备运行时）

从 **0.17.0** 起 macOS 上也能选「本地 · SoftVoice（轻核语音，实验）」，仅支持 Apple Silicon（M1 及以上、macOS 14+），Intel Mac 不可用；播放仍走系统 `afplay`，其余（分句、音色包、情绪参考、热切换、缓存/gate、统计）与 Windows 共用同一套插件侧逻辑。该路径**尚未在真机验证**，欢迎反馈。

- **一键下载（托管运行时）**：GitHub Actions 工作流 [`.github/workflows/build-softvoice-mac.yml`](.github/workflows/build-softvoice-mac.yml) 在 `macos-15`（arm64）上从 qwentts.cpp 的 Metal 分支编译 `libqwen.dylib`、下载校验 Q8 模型、打包独立 Python（`numpy`/`soundfile`）与 `native-runtime.json`，产出 `softvoice-0.5.8-mac-arm64.tar.gz`。手动触发时从 Actions Artifacts 取包；推送 `softvoice-mac-v0.5.8` 标签会自动发到同名 GitHub Release。整包已发布在 Release `softvoice-mac-v0.5.8`（`1,254,148,512` 字节，SHA-256 `c516e51b242980e30c92070a6a46e09c622e1ef6e9e734a33e15f17a7301adfd`），并已回填 `src/catalog.ts` 的 `SOFTVOICE_MAC_RUNTIME`，面板会出现「下载完整运行时」按钮，校验 SHA-256 后解压到托管目录。国内主源为 ModelScope `wocwang/softvoice-for-coopanion` 的同名整包（同一 SHA-256），GitHub Release 与加速前缀作回落；下载前会并行探测各来源速度，优先从最快的可连通来源下载。
- **自行构建 / 自备**：在 Apple Silicon Mac 上运行 `bash scripts/build-softvoice-mac.sh`（可加 `--out <目录>`、`--models <已有模型目录>`）：从 qwentts.cpp 的 Metal 构建分支编译 `libqwen.dylib`，下载并校验 Q8 模型、创建含 `numpy`/`soundfile` 的 venv，并写好 `native-runtime.json`；完成后在面板选择输出目录即可。也可手动准备同样布局的运行时目录。

- **运行时自备**（插件不提供 macOS 托管下载）：运行时目录需包含：
  - `native-runtime.json`：`dylib`（如 `native/libqwen.dylib`）、`model`、`codec`（Qwen3-TTS 0.6B Base 的 Q8 GGUF）；可选 `dylibSha256`（缺省时启动自动计算）、`modelSha256` / `codecSha256`，以及 `kvContext` / `compactGraphs` / `streamTextEmbedding` / `adaptiveKv` 等参数；
  - `python/bin/python3`（或 `venv/bin/python3`/.runtime-native/venv/bin/python3）的 Python 环境，装有 `numpy` 与 `soundfile`；参考音色特征提取依赖 `soundfile`；
  - 由 [qwentts.cpp](https://github.com/ServeurpersoCom/qwentts.cpp) 的 macOS Metal 构建脚本（`-DGGML_METAL=ON -DGGML_METAL_EMBED_LIBRARY=ON -DGGML_BLAS=ON -DQWEN_SHARED=ON`）产出的 `libqwen.dylib`（ABI 5）。
- worker（`vendor/softvoice/worker.py`）在 macOS 上通过 `ctypes.CDLL` 加载 dylib、使用 Metal 后端（不强制 `GGML_BACKEND`，清除 Vulkan 环境变量，由 ggml 自动选择 Metal GPU）、用 `vm_stat` 读取可用内存、用 `setpriority` 降低进程优先级；随包附带 `vendor/softvoice/mac_compat/`（MIT，改编自上游 `coopanion_soft_voice` 的校验/音色包/参考特征逻辑，内置参考音频 `soft-child-design-2.wav`），用于替代上游仅支持 Windows 的 `native_engine.py`。
- 自备或下载的运行时目录交给插件只读使用，不写运行时目录（特征缓存写在插件数据目录或音色包/情绪文件旁）；纯英文/ASCII 路径限制只针对 Windows 原生文件接口，macOS 支持 Unicode 路径。

---

## 云端语音（可选，0.9.0 起支持多厂商，0.11.0 起支持火山引擎 V3）

不想装运行时、或这台机器跑不动本地模型时，可以把引擎切到云端：合成完照常在本机播放，
9880 本地语音接口与 QQ 语音条也照样能用这份音频。云端模式不下载运行时与权重，也不会拉起本地推理服务。

**支持的厂商**（面板「服务商」下拉）：自定义（OpenAI 兼容）、OpenAI、Breeze Blue、Azure、MiniMax、
ElevenLabs、火山引擎（V1 / V3）、小米 MiMo、Fish Audio（实验）、Kitta Audio（实验）。每家的地址、默认模型 / 音色、
鉴权头和返回格式都由插件适配，切厂商会带出该家的默认值，面板里也有对应小字说明。

**Kitta Audio** 走它的 OpenAI 兼容端点 `https://kittaaudio.com/v1/audio/speech`（`kittaai.com` 同样可用），
默认模型 `fishaudio-s21pro-flash`；内置了文档里的公开测试音色，换成自己的音色请点「从服务商拉取清单」。
接口文档已核对，但还没用真实密钥实测，所以标为实验。

**配置**：控制台「大肥鱼语音全能包」：

1. 在「语音」页最顶部的「语音引擎」下拉里选「云端」（新装默认未选择：此时只显示这一条提示，
   本地与云端的设置都不显示；选好后只显示所选引擎的设置，随时可改回「本地」）；
2. 选「服务商」。地址与模型有默认值（自定义 / OpenAI 是 `https://api.openai.com/v1` / `tts-1`）。
   **服务商是 OpenAI、且音色留空时，会自动列出 6 个官方音色并默认选中 `alloy`**；
   其余厂商按面板里的默认值或厂商文档填；
3. 在「云端密钥」粘贴密钥（OpenAI 等填 API Key；火山引擎 V1 填 Access Token，V3 的 `seed-*` 集群填新版控制台 API Key），点「保存密钥」。
   面板只回显掩码（如 `sk-1…cdef`）；**留空或把掩码原样提交都表示不修改**，想换就粘贴新密钥。
   **密钥目前是单份保存的：切换服务商不会自动换密钥**，从 Breeze 切到火山时请重新保存 Access Token，
   否则会把上一家的 key 发过去（401）；面板检测到 `brz_` / `sk-` 前缀与当前厂商不符时会给出警告；
4. 「超时」默认 60 秒，慢厂商可以调大。
5. 选 Breeze Blue 时还会出现「表演指令（Breeze Blue）」多行输入框：内容作为 `instructions` 字段发给服务商，用来控制语气、情绪与表演方式；建议与台词同语言写，最多 1000 字，留空就不发送。bot 调 `sovits_speak` 时可以传 `instruction` 按句临时覆盖这份面板默认（留空仍用面板默认），其它云端厂商暂不生效。
   Breeze Blue 的模型框会给候选：`breeze-tts-2`、`breeze-tts-2.6`（仅支持中文/英文，选它却用日/韩等语种会直接提示改用多语种模型）和 `breeze-tts-2-multilingual`（多语种）；留空则由服务商按账号自动选。面板的语速会映射为 `voice_settings.speed`（0.5–2.0）。

**火山引擎特别注意**（V1 / V3 的凭证和集群不是同一套）：

- **V1**（cluster `volcano_tts` / `volcano_icl`）：密钥填控制台的 **Access Token**，请求头是 `Bearer; <token>`；
  「应用 ID」必须填控制台的 **APP ID**；系统音色用 `volcano_tts`，自己复刻/克隆的音色用 `volcano_icl`；
  传错会报 `Init Engine Instance failed`。
- **V3**（cluster `seed-tts-2.0` / `seed-icl-2.0`）：走 `https://openspeech.bytedance.com/api/v3/tts/unidirectional`，
  密钥填**新版控制台 API Key**（`X-Api-Key`，不是 Access Token / AK/SK / 方舟 API Key）；
  `seed-tts-2.0` 用于豆包语音合成 2.0 音色，`seed-icl-2.0` 用于声音复刻 2.0 音色；appId 可不填，
  资源 ID 要和音色代际匹配，否则会 403。`seed-tts-3.0` 文档未确认，本版未开放。
- 如果之前配过 Breeze / OpenAI，切到火山后必须重新保存密钥（密钥是单份的，不会自动切换）；
- 「音色 id」填文档里的 **voice_type / speaker**（如 `zh_female_qingxin`），不是音色显示名；
- 遇到 403 先查：V1 的 cluster 与 voice_type 是否匹配、V3 的 `X-Api-Resource-Id` 是否与音色代际匹配。

**音色清单**：有清单端点的服务商（自定义 OpenAI 兼容、Breeze Blue、Azure、ElevenLabs、Kitta Audio）可以点
「从服务商拉取清单」，清单按当前语种过滤（台词语种是「自动识别」时按当前台词推断），还可以加关键词
优先显示匹配项。每页 7 条，可上一页 / 下一页，也可以把整块清单收起；点某一行的「使用」会立刻写入配置并选中，
不用再保存。选中的音色在别的页时，页脚会提示它在第几页并可一键跳过去。

没有清单端点的服务商（OpenAI 官方、MiniMax、火山引擎、小米 MiMo、Fish Audio）在清单下方给一行
「音色 id」+「保存云端音色」：填厂商文档里的 voice id（显示名默认与 id 相同），点保存即写入并立刻选中；
id 为空时按钮是灰的。

换到非 OpenAI 地址后，清单里的 OpenAI 官方音色会标上「（OpenAI 官方）」；如果当前选中的正是这类音色，
云端卡会显示黄色说明（厂商很可能不支持），引导你换成厂商音色或点「从服务商拉取清单」。插件不硬拦——
你仍然可以保存并尝试合成，但上次云端失败的原因会以红字显示在云端卡上，不会静默失败。
地址、模型、音色、超时、密钥与手填音色 id 下都有一行小字，写明默认值、留空行为与必填格式。

旧配置里已有 `local` / `cloud` 的都视为已选择；没选时合成仍按本地走（与旧版默认一致），但面板不会先展示本地设置。
旧配置里若存着暂未在面板开放的服务商，会自动回退到「自定义（OpenAI 兼容）」，地址、模型与音色仍可正常使用。

**密钥存放**：密钥用 AES-256-GCM 加密后写到插件数据目录的 `secrets/cloud-tts.bin`，`config.json` 里只有一个掩码。
主密钥优先取部署 `.env` 的 `CORTICO_SECRET_KEY`（32 字节 hex 或 base64）；没有就自动生成并追加
（写前留 `.env.bak-*` 备份），`.env` 不存在时退回 `data/secrets/master.key`。换过主密钥后旧密钥解不开，
面板会提示重新填写，不会假装成功。

**限制**：

- **只接受 WAV 响应**。请求会显式带 `response_format: "wav"`；厂商忽略它而回了 mp3 时直接报错，不会静默播放失败。
- **没有首块流式**：等整段音频返回才开始播，长句首字延迟等于这句的合成时间。
  所有引擎的 `sovits_speak` 回执都会等到这一句真正轮到出声（本机/云端都按播放器里剩余队列时长对齐），
  紧随其后的 `pet_say` 气泡与首声同步出现；多句排队时第二句会等上一句播完再显示气泡。
  只有 `silent: true` 或开启 `shareAudio` 时，才等整句 PCM 合成/交付完再回执。
- 新台词仍然排队，不打断正在播的那句；停止播放的行为与本地一致。

**排错**：401/403 是密钥问题、402 是额度不足、429 是限流，DNS 与连接失败单独归类；
错误文本里出现的密钥会自动抹成 `[redacted]`。

**诊断包**：「语音」页面新增跨引擎通用的「诊断包」区（云端/本地都能看到「导出诊断包」按钮）。点击后把**脱敏 JSON** 保存到插件数据目录的 `diagnostics/voice-diagnostics-<时间>.json`，包含平台/版本、GPU 与设备信息、各引擎状态/报告、RTF 统计和最近日志消息；不包含密钥、聊天原文与音频。环境提示词（`{{sovits.languageStatus}}`）与 `sovits_speak` 工具说明也会写明当前引擎实际支持的语音语言、目标语言，以及翻译模型是否就绪/失败回退行为（所有引擎通用）。

---

## 进阶配置（可选）

全部在控制台「大肥鱼语音全能包」的分类页签里（**输出与保存 / 与其他插件联动 / 推理服务**），音色、自备权重与台词翻译在「音色」页里设置；不填就是合理的默认值。原来的「配置」页与「音色与台词」页都已移除，两处不再重复。云端引擎的地址、密钥与音色只在「音色」页设置，不进配置表单（见上文「云端语音」）。

**① 「音色」页：音色、权重与台词**（音色与权重在页面上半部，语音语言 / 翻译 / 语速 / 种子在下方的「台词与翻译」卡）

| 配置 | 默认 | 说明 |
|---|---|---|
| `voice.preset` | `xll`（大肥鱼_星落落版本） | 预设音色：`xll` / `dfy` / `female` / `male` |
| `voice.audio`、`voice.text` | 空 | 自定义参考音频（3–10 秒 WAV）与它的台本；填了就优先于预设音色 |
| `weights.gpt`、`weights.sovits` | 空 | 自备训练权重：自己训的 s1（`.ckpt`）与 s2（`.pth`），两个都填才生效 |
| `textLang` | `zh` | 语音语言，与界面语言无关：`zh` / `yue` 直接照读聊天文字（粤语需要模型把台词写成粤语口语）；`en` / `ja` / `ko` 及 SoftVoice 的 `de` / `fr` / `es` / `it` / `ru` / `pt` 先把聊天文字翻译成该语言再念（气泡不变；译文按目标语言+原文缓存 ≤200 条，未配置翻译模型或失败时按原文语言回退朗读）；`auto` 不翻译，按每行字符判断语言（粤语特征字→粤语、其余汉字→中文、假名→日语、韩文→韩语、纯英文→英文） |
| `speed` | 1 | 语速 |
| `seed` | -1 | 采样种子：`-1` 每次随机（同一句每次听起来都不同）；填 0 或正整数则固定，同一句逐字节一致 |
| `promptLanguage` | `zh` | 发给模型的那段环境提示词用中文还是英文 |

**② 输出与保存**

| 配置 | 默认 | 说明 |
|---|---|---|
| `playLocally` | true | 本机外放。关掉后语音只合成、不在本机出声；某一句想临时不播，让 bot 调 `sovits_speak` 时带 `silent: true` |
| `volume` | 1 | 音量 0–1 |
| `outputDevice` | 空 | 输出设备名；空为跟随 Windows 当前默认输出（插拔耳机、蓝牙断联重连后会自动切过去） |
| `saveAudio` | false | 每句合成完另存一个 WAV，方便交给其他程序查看或归档 |
| `saveDir` | 空 | 语音保存目录，空为插件数据目录下的 `gpt-sovits\out` |
| `saveKeepHours` | 0 | 保存的语音保留多少小时，过期的在下次保存时清掉；只清理本插件写出的 `line-*.wav`。0 为一直留着 |
| `playbackMode` | `auto` | 统一播放策略：`auto` 沿用各引擎默认（PyTorch 自适应预缓冲、gsv.cpp 800ms、SoftVoice 零预缓冲）；`continuous` 优先连续（先攒缓冲再开播：SoftVoice 约 800ms、gsv.cpp 至少 800ms、PyTorch 按历史时长尽力攒，无样本兜底 1000ms）；`early` 优先开口（三引擎门槛归零、首块即播）。整句返回场景（云端、PyTorch 关闭流式/ROCm、系统播放器）自动等同整句缓冲，策略不生效 |
| `playbackLead` | 0（CPU / 核显自动 0.4） | 播放预缓冲比例（0–0.62）。只在本机生成慢于播放（RTF>1.05）时生效：先攒够本句预计时长的这个比例再开播，减少 CPU / 核显档的断续；首句无实测样本不缓冲，门槛封顶 2.4 秒。**没手动调过时，PyTorch 的 CPU / 核显档默认用 0.4；GPU 档保持 0**；手动设置过的值（包括显式 0）一律不覆盖。缓冲只吸收爬坡与抖动，消不掉整句平均慢于播放的尾段缺口 |
| `streamingOff` | false | 关闭 PyTorch 的流式输出：开启后 `streaming_mode` 用 0，整句合成完才开播，首音会推迟。只在「本地（PyTorch）」的语音页暴露，gsv.cpp 档不显示这个开关 |
| `recommendHints` | true | 是否在语音页引擎下拉旁显示推荐行；点推荐行旁的「不再提醒」会写 false 并隐藏，想恢复时在配置页重新打开 |
| `gsvLeadMs` | 800 | 只对 gsv.cpp 生效（0–2000 毫秒）：gsv 的流式音频按片段成块到达，先攒够这么多再开播，减少「一段一段」；0 为第一块就播。只影响开播缓冲；`sovits_speak` 会等开播回执后再让 `pet_say` 气泡出现 |

**实测性能与推荐**：状态卡的「实测性能」行只在最近 5–8 句（最多 60 秒音频）里统计，至少 3 句才下结论；按音频加权的合成时长 / 音频时长算 RTF，并显示平均首包延迟。silent / 交付句、冷启动首句（含闲置停服后第一句）和走过重试的句子都排除，统计只存在内存里，不写进 `config.json`。引擎下拉旁的「推荐」先按硬件给先验（NVIDIA / ROCm 推本地；CPU 且有 gsv.cpp 推 gsv；CPU 无 gsv 推本地并提示云端），攒够 3 句后按实测 RTF 改一次并锁定：低于 0.6 推本地，0.6–0.95 本地并建议开预缓冲，高于 0.95 推 gsv.cpp 或云端（进入 / 退出阈值分开做迟滞）。**只是建议，手动选择永远优先，绝不自动切引擎**；样本不足时显示「正在收集实测 n/3…」。推荐行旁有「不再提醒」，点击后持久化并隐藏整行；想恢复时到配置页重新打开「显示引擎推荐」（默认开启）。

留空「输出设备」时会跟随 Windows 当前默认：每秒检查一次默认端点是否变化，耳机拔插、蓝牙断联重连后自动重开输出流；蓝牙刚连上时如果设备还没就绪，会隔 300 ms 再试一次。填了设备名则固定用它，设备不在了会退回系统默认并记一条日志，插回来后自动切回。如果机器上 RtAudio 报不出默认设备，会改用 Windows Core Audio 的真实默认端点名匹配；仍然匹配不到时明确报错，不会随便挑第一个设备。——「系统播放器（安全模式）」后端则每句都交给系统默认设备，行为更简单，但每句多约 0.4 秒启动。

**③ 与其他插件联动**（QQ 语音，详见上文「和 QQ 一起用」）

| 配置 | 默认 | 说明 |
|---|---|---|
| `httpApi` | false | 开放本机语音接口（只监听 127.0.0.1）：任何会自己合成语音的插件把「语音模型网址」指过来就能用这个声音；qq-final / NapCat 是其中一个使用者。**qqbot 不吃这个地址**。联动页最上面那张卡的开关，即时生效，关着时端口/令牌不生效 |
| `httpPort` | 9880 | 语音接口端口；被占用（包括本插件自己的 api_v2）时卡片会提示，改成 9883 之类即可，改完立即重试 |
| `httpToken` | 空 | 语音接口令牌。留空不校验；填了以后对方要带 `Authorization: Bearer` 或 `?token=` |
| `channelVoice` | false | 旧 QQ 插件（qq-final / NapCat）那条路：开启后提示词让 bot 走 `qq_send` 时不要调 `sovits_speak`，改传 `voice=true`，由对方来取 9880 |
| `qqbotVoice` | false | QQ Bot 插件（qqbot）那条路：开启后提示词让 bot 先 `sovits_speak(silent: true)`，再把 `[blob …]` 填进 `qqbot_send_message` 的 `voice`。与 `channelVoice` 可同时开 |
| `shareAudio` | false | 把整句语音作为 `sovits_speak` 回执的附件交出去（qqbot / `qq_draft` 都吃这个句柄）。开启后这句要等整句合成完才回执，气泡会晚一点出现；只发 QQ 语音条时不用开，`silent: true` 也会回句柄 |

**④ 推理服务**

| 配置 | 默认 | 说明 |
|---|---|---|
| `tier` | `auto` | 推理档：`auto` / `cuda` / `cpu` |
| `autoStart` | true | 启动时自动拉起本机推理服务 |
| `idleMinutes` | 0 | 本机推理服务空闲这么多分钟就停掉，释放显存与内存；下一句自动重新拉起（会先排队等加载）。0 为不停 |
| `lowMemorySleepMiB` | 0 | 系统可用内存低于此值（MiB）时自动停掉本机推理服务（PyTorch / gsv.cpp / SoftVoice），下一句按需拉起；正在说话或排队时不会打断；0 为关闭（默认） |
| `maxVramGb` | 10 | 托管 PyTorch 运行时的进程显存上限（GB，0 为不限）。V5 turbo 在显存充裕时会申请十几 GB 的卷积临时工作区；10 GB 及以下的卡等于不限，大显存卡留出余量、不会把整卡顶满；4090 实测 10 GB 与 12 GB 速度几乎一样但更保守，长句或 V2 Pro Plus OOM 时再往上加。改完重启推理服务生效 |
| `serverUrl` | 空 | 填了就连这个已有的 api_v2 服务，不在本机启动、不下载运行时 |
| `runtimeDir` | 空 | 自备运行时目录（含 `runtime/` 与 `api_v2.py`；Windows 的 Python 在 `runtime/python.exe`，macOS 在 `runtime/bin/python3`），填了不下载运行时 |

> 同一句话「忽好忽坏」通常是 `seed=-1` 每次重新采样的缘故，不是坏了。想要稳定输出就把 `seed` 固定。

## 自备训练权重（进阶）

用 GPT-SoVITS 训出来的模型这样接：

- `.ckpt` 填 `weights.gpt`（s1 / 文本→语义），`.pth` 填 `weights.sovits`（s2 / 音色与声学），**两个必须来自同一次训练的同一轮**（如 `-e8.ckpt` 配 `_e8_*.pth`）。
- 版本自动判定：读 `.pth` 头两字节，`08` = v5turbo（显卡档）、`06` = v2ProPlus（CPU 档），其他版本会拦下并说明原因。
- 服务在跑时改配置会走 `/set_gpt_weights` + `/set_sovits_weights` 就地热换，不打断正在播的句子；清空两个框则换回内置底模。

## 训练自己的音色

想用完全属于自己的声音，可以直接在面板里训练，不必另装一套 GPT-SoVITS：

- 入口在「语音」插件的「训练」页；**训练依赖与训练资源都是可选的、手动触发**，默认不装不下。
- 训练版本跟着「模型版本」走：V5 turbo 训 **LoRA**，V2 Pro Plus 训 **v2ProPlus**；训练很吃显存，建议先勾上**「先停推理服务（释放显存）」**再开训。
- 步骤：① 点「安装训练依赖」（gradio / tensorboard / funasr / modelscope 等）→ ② 点「下载训练资源」（v2ProPlus 需要判别器 s2D，显卡档通常已就绪）→ ③ 依次「启动训练 WebUI」并「打开浏览器」→ ④ 在上游页面里走完 数据准备 → 训练。
- 训练产物（`GPT_weights*` / `SoVITS_weights*` 目录里的 `.ckpt` / `.pth`）拿到「音色」页当**「自备权重」成对选用**；v5turbo 的 s2 产物是 LoRA（版本头 `08`），v2ProPlus 是 `06`。
- 训练 WebUI 只监听 `127.0.0.1`，端口自动挑空闲的，不影响推理服务端口。

---

## 开发者信息

> 本仓库源自 [Phantivia/cortico-world-gpt-sovits-for-coopanion](https://github.com/Phantivia/cortico-world-gpt-sovits-for-coopanion)
> 的 fork（原作者同意后维护），在原版 0.1.2 之上补了参考音频时长校验、装饰符号导致合成崩溃的修复、
> 采样种子选项、自备训练权重入口与随包默认音色，改动见 [CHANGELOG.md](CHANGELOG.md)。
> 本包现由 @beitawang 维护，是原 `@wocwang/cortico-world-gpt-sovits-for-coopanion` 的续作，发布为
> `@beitawang/cortico-world-voice-allinone`；老用户请改用新包。

### 检测运行中的参考切换

```powershell
pnpm check:refs           # 查当前语音语言、参考音频、台本与时长是否对得上
pnpm check:refs -- --tts  # 再向正在跑的 api_v2 发一句测试（只写临时 WAV，不播放）
```

默认读 `D:\Program Files\Coopanion\data\home\companion\config.json`；换部署时加 `--config <路径>`。

Owner: `src/world.ts`

### 两档

| 档 | 条件 | 模型 | 本机实测(RTX 5090 Laptop / Core Ultra 9 290HX) |
|---|---|---|---|
| 显卡 | NVIDIA 显卡 | V5 turbo | 首包 0.5–1.0 s,实时率 0.22–0.41,显存 3.5 GB |
| CPU | 其余 | v2ProPlus | 首包 0.8–1.1 s,实时率 0.8–1.1,内存 5.8 GB |

推理档默认自动：`nvidia-smi` 列得出显卡就用显卡档；Windows 的 WMI 查询被安全策略拒绝时，
会改用注册表里的驱动名兜底。若面板提示「显卡探测失败」而整机确认有独显，请直接在「推理档」
里手动选择，不要等自动档——此时 `自动：没有检测到 NVIDIA 显卡` 可能只是探测被拒绝。

V5 turbo 在这台机器的 CPU 上首包 3–4 s、实时率 1.2–1.5,
跟不上播放，所以 CPU 档用 v2ProPlus。实测 v2ProPlus 的峰值约 −7~−8 dBFS，播放乘 2 倍；
以前按 −27 dBFS 乘 8 倍，会把 20% 以上样本压进软限幅，听起来发糊，已修正。

首次启动显卡档要编译 CUDA 内核，本机第一次 74 s,之后约 11 s。服务起来后用中、英、日各一句预热，预热完才算可用。

CUDA 档要求 NVIDIA 驱动 **525 以上**（推荐 550+）。驱动太旧时 `torch` 只会打一段
`NVIDIA driver on your system is too old` 的 Python 警告，面板现在会直接翻成
「驱动太旧（当前只支持 CUDA 11.x），请更新驱动或改用 CPU 档」。

### 预设音色

随包带四个预设音色，音频与台本成对放在 `assets/voices/<id>.wav` / `<id>.txt`：

| id | 名称 | 来源 |
|---|---|---|
| `xll` | 大肥鱼_星落落版本(中英) | **默认**。蒸自肥鱼 CosyVoice3（该模型卡只声明 `zh` / `en`，没有日语），中文参考 4.00 秒、英文参考 3.20 秒，台本分别是 `你听起来有点累，要不要休息一下？` / `You can always come back here.`。两段都走**仅滤波**处理：高通 80 Hz + 50/100/150/200 Hz 工频陷波，未做谱减，峰值归一 0.9。**用官方底模 + 参考音频零样本合成**，不加载随包训练权重 |
| `dfy` | 大肥鱼(日中英) | 旧默认音色。日语参考 5.16 秒（AI 合成人声，非真人录音，来源见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)），参考文字 `ティード パラパパパ ニーノ ナラナナナ ピンドン`；另带中文/英文同音色参考 `dfy.zh.wav` / `dfy.en.wav`，选中文或英文语音时自动换用。三段参考都走同一套**仅滤波**处理：高通 80 Hz + 50/100/150/200 Hz 工频陷波，未做谱减（保留气声与呼吸），峰值归一 0.9。**用官方底模**，不加载训练权重 |
| `female` | 女声 | [MOSS-VoiceGenerator](https://huggingface.co/OpenMOSS-Team/MOSS-VoiceGenerator) 按文字描述生成 |
| `male` | 男声 | 同上 |

选了「语音语言」里的中文/粤语/英语/日语时，预设音色会自动换用对应语言的参考音频与台本（`xll.zh.wav` / `xll.en.wav`、`dfy.zh.wav` / `dfy.en.wav` / `dfy.wav`）。参考音频是每次合成请求自带的，**换参考不需要重启服务，也不需要换权重**；没有对应语言参考的预设（`xll` 的日语、`female` / `male` 的日语与英语）回退到它的默认参考，粤语则统一回退到中文参考。

粤语不要求参考音频本身是粤语：`text_lang=yue` 会让运行时用 Jyutping 音素读台词，普通话参考也能出声。但参考音频会影响口音和相似度，想要地道的粤语味，建议做一条 3–10 秒粤语录音的自定义音色，台本也按粤语口语写（带 `唔 / 咗 / 嘅 / 冇` 等，插件才能把参考判成粤语）。

面板上传了自定义参考音频时用自定义的，「改回预设音色」清掉它、回到选中的预设。

`female` / `male` 的参考文字是一句带语气词的口语，时长 3–10 秒，经 Whisper 核对与参考文字一致；
描述、种子与解码参数在 `assets/voices/prompts.json`。

> 换预设音色时，参考音频与台本是一对：`<id>.wav` 与 `<id>.txt` 必须内容一致，差一个字音色就会漂。

### 训练权重

当前**不随包分发训练权重**：`xll` 也走官方底模 + 参考音频的零样本合成，安装时只下载底模。
之前 Release 里的 `voice-xll-v1` 权重不再进下载清单（已装过的文件留在权重目录里也不会被加载），
避免额外 220 MiB 下载，也避免蒸馏模型的高频质感。

想用自己训练的权重：在「音色」页或配置里填「自备 GPT 权重 / 自备 SoVITS 权重」这一对，
服务会原地切换，不需要重启。

### 给别的插件取音频（本机语音接口，入站）

`httpApi` 打开后，本插件在 `127.0.0.1:<httpPort>` 上开一个小接口，**任何**会自己合成语音的插件都可以直接拿这个声音合成；
它与 QQ 无关，qq-final / NapCat 只是其中一个使用者。

**怎么填给对方**：地址填 `http://127.0.0.1:<httpPort>`（默认 `9880`），设了令牌就再带 `Authorization: Bearer <令牌>`。
本机插件通常直接填这个地址、不用带路径——figure 的「GPT-SoVITS 地址」、qq-final 的「语音模型网址」都是这么填的。

| 路由 | 用途 |
|---|---|
| `GET /health` | 就绪状态：`{"ready":true,"state":"available"}` |
| `GET /models`（或 `/v1/models`） | OpenAI 兼容探活：返回一个模型列表，`qq-final` / `QQ-ProMAX` 的 `local` 供应商据此判断服务活着 |
| `POST /audio/speech` | OpenAI 兼容：`{model?, voice?, input, speed?}` → `audio/wav` 字节 |
| `POST /tts` | VoxCPM 形状：`{text, voice_desc?, speed?, seed?}` → `48 kHz audio/wav` 字节 |

`voice` 可以点名音色（预设 `xll` / `dfy` / `female` / `male`，或自定义音色的名字/id），不填就用插件当前音色；
`voice_desc` 是 VoxCPM 的音色描述，只在能对上已知音色时采用，对不上不会告警。

响应头里还带三个数，方便对方按真实节奏安排气泡（0.6.6 起）：

| 响应头 | 含义 |
|---|---|
| `x-sovits-first-chunk-ms` | 从收到请求到第一块音频就绪用了多少毫秒（含冷启动拉服务的时间） |
| `x-sovits-synthesis-ms` | 整句合成完用了多少毫秒 |
| `x-sovits-duration-ms` | 这段音频的实际时长（毫秒） |
合成不经过播放器，本机不会出声；多个请求自动排队，一次只合成一句。

- 这张卡在「与其他插件联动」页**最上面**，开关就是主开关：关着时端口与令牌置灰、不监听。开关与端口**即时生效**，
  改完直接停/起或重绑，不用重启 Coopanion；关掉就真的停止监听。
- **并发上限 1（FIFO）**：多个插件同时来取会按到达顺序排队；每个请求「排队 + 合成」合计最多 120 秒，超时回 502。
  所有调用共用插件当前音色，不会因为并发换权重。
- 端口默认 9880，和自备/托管的 `api_v2` 默认端口相同。被占用时卡片会直接说明是「被别的程序占用」还是
  「正被本插件的推理地址占着」，把端口改成 9883 之类没被占用的就会立刻重试。

配合 `cortico-world-qq-final`（它的语音是自己合成的）时的两种填法，二选一：

**方式 A：OpenAI 兼容（可点名音色）**

```
worlds.qqbot.voice.provider     = local          # 或 custom（要同时填 API Key）
worlds.qqbot.voice.voiceBaseUrl = http://127.0.0.1:9880
worlds.qqbot.voice.voiceVoice   = xll            # 可选：指定音色；不填用插件当前音色
worlds.qqbot.voice.voiceTimeout = 120            # 本地合成慢，默认值够
worlds.qqbot.voice.tts          = true           # 允许主模型把回复发成语音（0.6.29+ 由它自己决定，无需判定模型）
```

**方式 B：VoxCPM 形状（不需 API Key，但不能点名音色）**

```
worlds.qqbot.voice.provider  = voxcpm
worlds.qqbot.voice.voxcpmUrl = http://127.0.0.1:9880
worlds.qqbot.voice.tts       = true
```

`QQ-ProMAX` 的语音供应商与 qq-final 同源，以上两种填法同样适用。

再把本插件的 `channelVoice` 打开：提示词会告诉 bot 在 QQ 这类渠道不要自己念，避免同一句本地又响一遍。
老插件 `cortico-world-qq`（用 `[blob …]` 句柄的 `qq_draft`）继续走 `shareAudio`，两条路别同时开。

### 推理后端

按优先级取第一个：

1. **已有服务**:`worlds.gpt-sovits.serverUrl` 填一个 api_v2 地址，直接连它。
2. **自备目录**:`runtimeDir` 填一个含 `runtime/python.exe` 与 `api_v2.py` 的 GPT-SoVITS 目录(比如官方整合包),
   在里面起服务，权重用它自己的。
3. **托管安装**:面板上「安装并启动」下载本扩展打的运行时包(上游推理代码、独立 CPython 3.12 与依赖、G2PW、NLTK、
   Open JTalk 词典)和权重，装到部署根下的 `runtimes/gpt-sovits/<版本>/<档>/` 与 `models/gpt-sovits/pretrained_models/`,
   目录约定见 Cortico `docs/runtimes.md`。每个文件按顺序试多个来源，大小与 SHA-256 对上才算装好。

本机服务以 `runtime/python.exe -I -X utf8 -u api_v2.py` 在运行时根下启动，监听 127.0.0.1 的空闲端口。

### gsv.cpp 加速后端（实验，仅 V5）

「语音」页的语音引擎选「本地 · gsv.cpp 加速（实验）」后，本地推理改走
[gsv.cpp](https://github.com/KakaruHayate/gsv.cpp)：基于 ggml/Vulkan 的 C++ 引擎，
只支持 V5 turbo / V5 dev，速度约为 PyTorch 的 3 倍，适合低配或没有 NVIDIA 显卡的机器。

- **只做推理**：训练、ASR、降噪、切片仍要切回「本地（PyTorch）」；不支持 v2ProPlus 与 v1~v4。
- **两种接法**：填已解压的 gsv.cpp 一键包目录（插件启动 `gsv_server` 与文本前端 sidecar），
  或填已在运行的 `gsv_server` 地址（插件只连接，不启动进程）。
- **一键安装**：面板的「安装 gsv.cpp（约 3.2 GB）」优先从 **hf-mirror** 下载、官方 Hugging Face 兜底，
  按字节数与 SHA-256 校验后解压到 `runtimes/gsv-cpp/<版本>`；国内网络可直接下，不需要手动找包。
- **重新下载**：装好之后目录行仍保留「重新下载并替换」；二次确认后先停掉 gsv 服务，
  再把一键包下载/替换到 `runtimes/gsv-cpp/<版本>` 并切过去。
- **清理**：「已安装模型」里会把 gsv.cpp 一键包单独列出来（含没下完的包），可按条目卸载释放空间。
- **参考音频**：4 个内置音色（xll / dfy / female / male）的参考音频与台本随插件包一起发，
  不需要联网下载；自定义音色沿用你选的参考音频。
- **情绪**：沿用 PyTorch 的「音色」页情绪卡（自定义音色的增删改、手动选用、模型自主判断与试听）；
  每句 `/tts` 直接换用情绪参考音频与台本，预热时也会顺带热当前音色的情绪参考缓存。
- **日语词典**：gsv.cpp 一键包不带 pyopenjtalk 的日语词典，插件自带 22.6 MB 词典，
  首次启动自动补进去，避免第一次日语合成去 GitHub 慢速下载。
- **设备**：默认 Vulkan；老显卡 / 核显可切 CPU（约为实时的十分之一，不建议日常使用）；运行中修改目录 / 已有服务地址 / 设备会自动重启 gsv 服务让新配置生效（手动停止或休眠时不自动拉起）。
- **播放预缓冲**：流式音频按片段成块到达，默认先攒 800 ms 再开播（`gsvLeadMs`，0–2000），
  减少一段一段的卡顿；气泡由 `sovits_speak` 等首声回执对齐，不额外轮询 `pet_say`。gsv.cpp 档不显示「关闭流式输出」开关。
- **推荐**：引擎下拉旁的推荐会参考最近几句的实测 RTF；CPU 且已装 gsv.cpp 时先验推 gsv.cpp，
  实测偏慢（RTF > 0.95）时建议 gsv.cpp 或云端，但不会自动切换。
- **AMD / 没有 N 卡**：走 Vulkan，不需要 ROCm；RDNA2（如 `gfx1031` 的 RX 6700 / 6750 系列）
  也能用。实测 RTX 5070 Ti Laptop 上显存空闲约 2.0 GB、峰值约 2.6 GB，服务 + 文本前端
  内存约 1.6 GB；对比 PyTorch CPU 档的 4–6 GB 内存，16 GB 机器更不容易被吃满。
- **局限**：默认 AR Q8，音质略低于 PyTorch；项目较新，接口可能变化。
  随时可在同一位置切回「本地（PyTorch）」。

### SoftVoice 轻核语音后端（实验，Windows + Vulkan / macOS Apple Silicon + Metal，支持 10 种语音语言）

「语音」页的语音引擎选「本地 · SoftVoice（轻核语音，实验）」后，本地推理改走
[SoftVoice / coopanion-soft-voice v0.5.8](https://github.com/scarlet20252025-cloud/coopanion-soft-voice/tree/v0.5.8)
的 Qwen3-TTS 0.6B Base Q8 Vulkan 运行时（原生引擎为 qwentts.cpp `51512f1`）：

- **完整运行时 vs 便携版**：完整运行时含 `spk_enc` / `tok_enc` 完整 Q8 模型，支持内置音色、1 个预设、自建音色包与多情绪参考；便携版（`speechOnly`）只保留固定内置音色，体积更小但不能用预设/自建音色或情绪参考。
- **热切换参考**：Worker 运行中切换 SoftVoice 基础音色、自建音色包或修改情绪清单时，走带鉴权的 `/v1/voice/switch` 热切换基础参考与情绪清单，**不停止 worker、不重新加载模型**；切换期间仍会中断当前播放/队列，期间暂时无法说话。新音色首次使用（无 `features.json` 缓存）会提取特征并重建原生上下文，再做一次短预热（约 1–2 秒）；特征缓存后再次切回只需毫秒级。切换失败保留旧参考与旧配置，不会自动循环重试；配置/情绪再次变化或再次点「使用此音色」时重试；目录、设备、尾垫、Flash Attention、缓存、gate、开头裁剪等引擎参数变化仍会重启 Worker。`qt_tts_params` 本来就按请求传参考特征，因此不需要修改模型权重或原生 DLL。
- **多情绪参考**：SoftVoice 音色（内置/预设/自建）可在「音色」页情绪卡里添加多条参考（每条 3–10 秒 WAV，自动转为 24 kHz 单声道 PCM16，上限 6 条），复用 GPT-SoVITS 的列表/手动选择/自动判断/试听与工具 `emotion` 语义；worker 加载基础 + 各情绪特征，逐句按 `emotion` 切换参考，不重启模型；缓存 key 区分情绪。修改情绪会更新清单并通过热切换重载参考（不重启 worker）；便携运行时不支持情绪参考。
- **托管下载**：「下载完整运行时（推荐，约 1.3 GB）」首选从魔搭仓库 [`wocwang/softvoice-for-coopanion`](https://www.modelscope.cn/models/wocwang/softvoice-for-coopanion) 下载完整整包并解压到 `runtimes/softvoice/0.5.8/`；失败时自动退回「上游 v0.5.8 便携包（GitHub + 加速前缀）+ hf-mirror 完整 Q8 模型替换」旧流程。
  另提供可选的「下载便携版（固定音色，约 1.1 GB）」，装到独立的 `runtimes/softvoice/0.5.8-portable/`；完整版与便携版可在「已安装模型」里分别删除，互不影响；不修改用户自己选择的运行时目录。
  也可以直接填写已有的完整运行时目录（含 `native-runtime.json`）；路径必须是纯英文/ASCII（上游 Windows 原生文件接口限制），含中文时会被拒绝并提示把运行时移到英文路径。
- **全局路径提示**：「语音」页与「音色」页顶部会对所有本地模型/运行时目录做检查（托管 `runtimesRoot`/`modelsRoot`、GPT-SoVITS 自备目录、gsv.cpp 目录、SoftVoice 目录）；检测到中文或非 ASCII 字符时给出全局提示，SoftVoice 直接拒绝启动，GPT-SoVITS 与 gsv.cpp 仅提示不拦截。权重文件、参考音频与保存目录不在检查范围。
- **音色包**：支持内置 `soft-child-design-2`、随包 1 个预设音色 `dfy`（复用 GPT-SoVITS 的中文参考音频，随 npm 包分发、无需额外下载或魔搭；`xll` 星落落预设不再提供，旧数据目录副本与选中状态会自动清理回退内置音色）与自建音色包（3–15 秒 WAV + 准确转录，
  零样本参考克隆，不训练模型）。音色包 ZIP 与上游 `voice_pack.py` 格式互通；面板支持导入 ZIP 或从 WAV 创建；参考音频可点选或直接拖进文件框，台本为空时会像 GPT-SoVITS 音色/情绪表单一样自动取文件名（不含扩展名）。
  常见 WAV（44.1/48/96 kHz、立体声、8/16/24/32-bit 或 float）在创建音色包与添加 SoftVoice 情绪参考时会**自动下混单声道并重采样为 24 kHz PCM16**，无需手动转格式；标准 24 kHz 单声道 PCM16 原样保留。ZIP 导入仍按上游格式严格校验。
  **参考音频与台本支持中文 / 英语 / 日语**（`voice.json.language` 为 `Chinese` / `English` / `Japanese`）；创建表单不再手选参考语言，由台本自动判断元数据，目标合成语言仍按当前语音语言或 `auto` 逐段判断。上游 0.5.8 的 `voice_pack.validate` 只接受 `Chinese`，worker 加载非中文语言元数据时做了兼容处理（参考语言不参与推理）；对应的 ZIP 与上游工具仍保持单向兼容。
  预设与自建音色包、特征缓存只写插件数据目录的 `<dataDir>/softvoice/voices/<key>/`，不写运行时目录；预设音色不可删除，且同一参考在 Qwen3-TTS 下的音色与 GPT-SoVITS 不会完全一致，请自行试听。
- **播放链路**：复用现有 `sovits_speak` / 面板试听 / 本机 HTTP `/tts` 与 `playLine` 播放、保存、附件链路；
  固定增益 1.0，不套用 gsv 的 800 ms 提前量，也不使用 GPT-SoVITS 权重/参考校验。所有本地引擎（PyTorch / gsv.cpp / SoftVoice）的 `sovits_speak` 与气泡起声同步已升级为优先等 RtAudio 输出帧回调确认首帧真正写入设备后再返回（带 1.2–2.4s 兜底超时），不再只靠队列时长估算；系统播放器与云端保持原估算/整句路径。
- **平台与兼容**：Windows 10/11 x64 + Vulkan，或 macOS Apple Silicon（M1+）+ Metal（需自备运行时，见上方「macOS 上的 SoftVoice」）；Intel Mac 与其它平台不提供该选项。HTTP `/tts` 的 `voice` / `speed` / `seed` 会被忽略并记录日志；`job.speed` / `seed` 同理。
- **推理设备显式选择（跨引擎）**：
  - SoftVoice：`softvoiceDevice` 留空 = 自动（核显优先，否则第一个 Vulkan/Metal 设备）；可选运行时枚举出的设备名（worker `--list-devices` / `/health` 的 `devices`），传给 worker `--device`，找不到或重名会明确报错不回退；面板与配置页列出可选设备并回显实际设备；改设备自动重载 worker（不重启模型以外的逻辑）。
  - PyTorch：`torchDevice` 留空 = 自动（CUDA 默认卡 / ROCm 按架构匹配）；也可显式选 GPU 索引（CUDA 设 `CUDA_VISIBLE_DEVICES`，ROCm 设 `HIP_VISIBLE_DEVICES`）；CPU 档不使用；运行时修改重启推理服务生效。
  - gsv.cpp：`gsvCppDevice` 支持 `vulkan`（自动）、`vulkan:N`（指定 GPU 索引，传给 `gsv_server --device`）与 `cpu`；候选列表来自 `gsv_server --list-devices`；不存在的索引由 gsv_server 明确报错（`GPU N not found`），不回退；面板回显实际启动设备（自动模式显示自动选中的第一个 Vulkan GPU），外部已有服务显示「外部服务」。
- **语言（10 种，对齐上游 0.5.9）**：目标合成支持 10 种语音语言——`zh` 中文、`en` 英语、`ja` 日语、`ko` 韩语、`de` 德语、`fr` 法语、`es` 西班牙语、`it` 意大利语、`ru` 俄语、`pt` 葡萄牙语（同一固定参考音色，不换模型/种子/采样参数；上游在 0.5.8 原生运行时上验证通过）。新增 6 种（de/fr/es/it/ru/pt）仅在显式选择时生效，不参与 `auto`；`auto` 保留既有规则（假名→日语、汉字→中文、拉丁→英语、其余中文），韩文由原来的拒绝改为 `ko`；粤语 `yue` 仍明确拒绝并提示切回 PyTorch，不静默用中文冒充。参考音频与台本的 `voice.json.language` 元数据仍只支持中/英/日（由台本自动判断，可与目标语言不同，跨语种克隆效果请自行试听）。PyTorch / gsv.cpp 仍只支持 auto/zh/yue/en/ja（及单句 ko），配置页下拉按当前引擎过滤语言选项；在 PyTorch / gsv.cpp 下选中 de 等 6 种语言会在引擎区告警并在合成前明确拒绝。翻译模式产生的英/日/韩/德/法/西/意/俄/葡文本可正常送入 SoftVoice：译文按「目标语言+原文」缓存（≤200 条，改翻译配置时清空）；拉丁语系原文遇拉丁目标语言默认视为已是目标语言、不重复翻译；未配置翻译模型或翻译失败时按原文语言回退朗读（不支持的源语言用 `auto`），不用外语嗓音硬读原文。
- **短句与长句退化保护（0.16.8 / 0.16.9）**：单句生成长度按字数动态收紧（短句约 3.5 秒、60 字封顶 360 帧）；`<=16` 字短句先整段缓冲并在触发截断时按 `seed 21→22→23→29→56→77` 重试，成功后只输出最终音频，避免固定 seed 偶发不收敛时跑满 28.8 秒或把半截音频播出去；`>16` 字保持流式低延迟，使用 seed 23（0.16.9 起；实测可避开 `xll`/`dfy` 在个别长英文片段上的 seed 21 退化）。
- **低延迟（P2 fast 预设）**：默认参考尾垫 8 帧（内置 55→63 帧，超过 187 帧自动降级并写日志）+ Flash Attention 开启；
  固定 fast 采样（temperature 0.81 / subtalker 0.68；短句重试从 seed 21 起，`>16` 字流式 seed 23）；8 MiB 整句内存缓存（响应头 `X-Softvoice-Cache: hit|miss`，命中不重算、不计 RTF）；
  起播 gate（`fast` / `stable`，默认 `fast`）+ 开头静音裁剪（阈值 0.0005，保留 `8 ms` 预卷）。关闭尾垫/FA 或关闭缓存即可回到 baseline；FA 不兼容会明确启动失败，不静默降级。
- **长回复与上游细节（P3 / 0.5.9）**：中文/日文分句上限 32 字、长句优先在自然标点处靠近 24 字切开（短句不拆），减少长回复后半段音色漂移；连续句末标点/收尾引号并入前句，32 字硬切时若尾片只剩标点会并入最后一片并以 60 字封顶，不单独发纯标点片段也不拆开单词（0.16.10 / 0.16.11）；
  空格分词语言（英/韩/德/法/西/意/俄/葡）改按句末标点、逗号、空格切分，单段 ≤60 字符、目标约 40 字符且不拆单词（对齐上游 `split_words_text`）。中文/日文片段以悬空逗号/冒号/分号结尾时补「。」；其余语言补「.」并处理收尾引号/括号；worker 使用低于普通优先级；模型/DLL 的 SHA256 校验回执缓存在插件数据目录 `softvoice/verify-cache`（不写只读运行时目录）。
- **启动预热与常驻**：worker 加载模型后先跑一次短句预热再报告 ready，避免第一句台词才触发 Vulkan/Metal 内核编译；
  配置好目录或托管安装完成且 `autoStart` 开启时会提前拉起常驻 worker。配置页「推理服务」只显示「语音」页当前引擎对应的设置项。
- **推荐与统计（P3）**：SoftVoice 装好且运行时/音色可用时，引擎推荐先验优先 SoftVoice；实测 RTF 高于 0.95 时建议降级到 gsv.cpp（无则云端），其他本地引擎偏慢且 SoftVoice 可用时建议 SoftVoice；切换引擎/本地后端/SoftVoice 可用性/音色时重建推荐，**始终只是建议、不会自动切换**。统计卡显示 SoftVoice 首包/RTF，缓存命中与冷启动不计入 RTF。
- **同机 A/B 基准**：`pnpm bench:softvoice -- --runtime <完整运行时目录> [--voice-pack <音色包目录>] [--lang zh|en|ja|ko|de|fr|es|it|ru|pt] [--count 12] [--rounds 1]` 可对比 baseline 与 fast 的 firstMs/onsetMs 中位数及缓存命中；`--rounds 2` 第二轮倒序执行抵消顺序偏差（运行时需先空闲，避免与宿主同时占用 GPU）。
- **低功耗休眠**：已提供低内存自动休眠（配置 `lowMemorySleepMiB`，默认 0 关闭；低于阈值且空闲时停掉当前本地服务并标记休眠原因，下一句按需拉起，跨 PyTorch / gsv.cpp / SoftVoice）。仅卸载模型但保留 worker 的模式（上游 lowPowerMode）与自适应播放缓冲（默认 gate fast / 零预缓冲，`stable` 可按需抗欠载）已评估，暂不默认开启。
- **许可**：worker 为独立 MIT 适配层，上游 `coopanion-soft-voice` / `softvoice-stream` MIT 声明见
  `LICENSES/` 与 `THIRD_PARTY_NOTICES.md`；运行时模型权重遵循 Qwen3-TTS Apache-2.0，不随 npm 包分发。

### 自备训练权重细节

- **底模还得留着**：v5turbo 的 s2 训练产物是 LoRA 增量，加载时先读 `s2Gv5turbo.pth` 再合并，
  所以自备权重不代替底模下载。
- **生效方式**：托管与自备目录两种后端在启动时把这两条路径写进 `tts_infer.<档>.yaml`；
  服务在跑时改这两项，扩展调 `/set_gpt_weights` 与 `/set_sovits_weights` 就地换，**不用重启**，
  也不打断正在播的句子。清空这两项也走同一条路换回底模（只有连已有服务时不知道底模在哪，需要重启一次）。
- **`serverUrl`（连已有服务）也能用**：那种后端不写 yaml，自备权重完全靠就地换这条路生效。

`.pth` 头字节对照（同一张表在 `src/weights.ts`）：

| 头 | 版本 | 本扩展可用 |
|---|---|---|
| `08` | v5turbo LoRA | ✅ 显卡档 |
| `06` | v2ProPlus | ✅ CPU 档 |
| `07` | v5 LoRA | ❌ 底座不同 |
| `05` | v2Pro | ❌ |
| `04` / `03` / `02` / `01` / `00` | v4 / v3 / v2 / v1 | ❌ |

### 工具与事件

- `sovits_speak(text)`:去掉 `【…】` 与 `<…>` 标记后合成，排在没念完的句子后面。工具调用语法
  （`<｜DSML｜ …>`、`<invoke …>`、`</text></invoke>` 等）不设 32 字上限，整段剥掉，不会被念出来。
- `sovits_hush()`:停下当前一句并清空队列。
- 事件 `gpt-sovits.state`:语音变为可用或不可用(piggyback,随下一批事件送达)。环境提示词里的状态是前缀重建时的快照，以事件为准。

### 输入防护

自定义参考音频必须是 **3–10 秒**的 WAV。api_v2 收到范围外的音频只回一个不带原因的 `400 Bad Request`,
所以扩展在合成前自己量一次时长，把「实际多长、要求多长」报出来(`sovits_speak` 的返回和环境提示词里的状态都带上)。

台词里的装饰字符同理：服务端的音素前端会把 ♡ ★ ♪ 与 emoji 丢掉，某一段只剩符号时它会用空音素段去调
`torch.cat()` 并崩掉(`expected a non-empty list`)。扩展在送合成前先把这类符号去掉；
括号里没有字母/数字的整段颜文字或空括号（如 (´▽`)、(｡•́︿•̀｡)、()、「」）也会先剥掉，
清洗后连一个字母/数字都不剩时这一句不合成，走「Nothing to say」。万一还是失败，
先去掉颜文字重试，再去掉标点重试（已经出过声时不重试，免得多播半句），总尝试次数封顶。

模型偶尔会把工具调用语法（`<｜DSML｜ …>`、`<invoke …>`、`</text></invoke>`）当正文写进 `sovits_speak` 的 text。
这类标记不受普通短标记的 32 字限制，会在合成前整段剥掉（可跨行，内部最多 200 字）；剥完只剩标记时这一句不合成，
并在日志里记下原文开头。`a < b`、`<3` 这类正常的小于号不受影响。

### 致谢

AMD 与 macOS 这两块不是我一个人做出来的，完整的名单与「每个人做了什么」见 [CONTRIBUTORS.md](CONTRIBUTORS.md)。

- **@ink1453**：macOS 平台层（PR #10，`platform.ts` / `afplay` / 进程组）与 M3 真机验收，还找出了 `-I` 忽略 `PYTHONPATH` 的根因；
- **@ANGOSUNG**：ROCm 档的选卡、MIOpen、内核与长路径方案，并在 RX 9070 上跑通；
- **@aiAsuka**：音频后端探针的判据，0.6.5 的静音回归就是靠他的实测定位的。

### 开发

```bash
pnpm install
pnpm test
pnpm typecheck
pnpm build        # src/webui → dist/webui.js、dist/webui.css
```

自描述 `describe.json` 用 Cortico 的 `pnpm describe:extension <本目录>` 生成。
