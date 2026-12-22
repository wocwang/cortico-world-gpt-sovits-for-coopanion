# Third-party notices

`assets/voices/` 有七段预设参考音频：

- `female.wav`、`male.wav` 由 [OpenMOSS-Team/MOSS-VoiceGenerator](https://huggingface.co/OpenMOSS-Team/MOSS-VoiceGenerator)(Apache-2.0)按文字描述生成，不是任何真人的录音。
- `dfy.wav`（旧默认音色，5.16 秒日语）**不是** MOSS 生成的：它取自 B 站视频《人是猫》(`BV1freb6iErC`) 的 **AI 合成人声**，
  经人声分离与滤波处理，不含真人录音，因此不涉及真人声音权利；此处标注来源只为说明出处。
  这一段只作为「随包默认音色」使用，不用于训练其他模型。
- `dfy.zh.wav`、`dfy.en.wav` 是用上面这段 AI 合成参考 + GPT-SoVITS 生成的中文/英文同音色参考（seed 20261024），
  同样不含真人录音；生成参数与台本见 `assets/voices/prompts.json`。
- `xll.zh.wav`、`xll.en.wav` 是官模「大肥鱼_星落落版本」的中文/英文参考，来自 B 站 UP 主公开的
  肥鱼 CosyVoice3 音色素材（中英双语，源素材本身即 AI 合成，不含真人录音），
  经仅滤波处理（高通 80 Hz + 工频陷波，未做谱减）与峰值归一 0.9；台本见同名 `.txt`。
  这一段只作为「随包预设音色」的参考使用。

`xll` 预设使用官方底模 + 上述参考音频零样本合成，**不随包分发训练权重**。
`dfy` 预设同样使用官方底模，不加载训练权重。

`assets/softvoice-presets/` 的 1 个 SoftVoice 预设音色 `dfy` 复用上述参考音频的中文版本（`dfy.zh.wav` 重采样到 24 kHz），不新增第三方素材；仅作为 SoftVoice 零样本参考使用。`female` / `male` / `xll` 不再随 SoftVoice 预设分发（GPT-SoVITS 预设仍使用 `assets/voices/` 中的对应文件）。

`vendor/audify/` 是 [audify](https://github.com/almoghamdani/audify) 1.10.1 官方发布的 napi-v10 win32-x64 预编译件(`audify.node`、`rtaudio.dll`、`opus.dll`),原样随包，用来放声。许可：audify MIT(`LICENSE`)、[RtAudio](https://github.com/thestk/rtaudio) MIT 式(`LICENSE.rtaudio`)、[Opus](https://opus-codec.org/) BSD-3-Clause(`COPYING.opus`)。

`vendor/ar/` 是 [RVC-Boss/GPT-SoVITS](https://github.com/RVC-Boss/GPT-SoVITS) `e91506f` 的 `GPT_SoVITS/AR/` 原样副本（49 个文件，约 390 KB，MIT），只在运行时解压不完整、缺 `GPT_SoVITS/AR` 时由插件补到运行时目录，平时不参与推理。

除下列第三方代码与上述预设参考音频外，本包不含其他第三方代码与权重。托管安装时下载：

| 内容 | 来源 | 许可 |
|---|---|---|
| GPT-SoVITS 推理代码(运行时包内) | [RVC-Boss/GPT-SoVITS](https://github.com/RVC-Boss/GPT-SoVITS) `e91506f` | MIT |
| 预训练权重(s1v3、s2Gv5turbo、vocoder、s2Gv2ProPlus、sv) | [lj1995/GPT-SoVITS](https://huggingface.co/lj1995/GPT-SoVITS)、[XXXXRT/GPT-SoVITS-Pretrained](https://www.modelscope.cn/models/XXXXRT/GPT-SoVITS-Pretrained) | MIT |
| chinese-roberta-wwm-ext-large | [hfl](https://huggingface.co/hfl/chinese-roberta-wwm-ext-large) | Apache-2.0 |
| chinese-hubert-base | [TencentGameMate](https://huggingface.co/TencentGameMate/chinese-hubert-base) | MIT |
| fast_langdetect lid.176.bin | [fastText](https://fasttext.cc/docs/en/language-identification.html) | CC BY-SA 3.0 |
| CPython 3.12(运行时包内) | [python-build-standalone](https://github.com/astral-sh/python-build-standalone) | PSF |
| PyTorch 等 Python 依赖(运行时包内) | PyPI / download.pytorch.org | 各自许可，见运行时包内各包的元数据 |
| gsv.cpp 一键包（可选，实验后端） | [KakaruHayate/gsv.cpp](https://github.com/KakaruHayate/gsv.cpp)、[GSV.CPP](https://huggingface.co/KakaruHayate/GSV.CPP) | 引擎 MIT；模型为 GPT-SoVITS 权重转换（MIT）；内含 G2PW（Apache-2.0）与 GAG（MIT） |
| Open JTalk 日语词典（随包，可选） | [r9y9/open_jtalk](https://github.com/r9y9/open_jtalk) | 修改版 BSD（BSD-3-Clause） |

## SoftVoice 第四种本机引擎（可选）

`vendor/softvoice/worker.py` 是本插件独立维护的 MIT 适配 sidecar，参考/改编了以下 MIT 项目的接口与实现思路（保留原作者版权与许可，完整文本在 `LICENSES/`）：

- [scarlet20252025-cloud/coopanion-soft-voice](https://github.com/scarlet20252025-cloud/coopanion-soft-voice/tree/v0.5.8) v0.5.8（Copyright (c) 2026 Asryto，MIT）：完整运行时加载、参考特征提取、音色包格式与 native ABI 适配参考；许可证见 `LICENSES/coopanion-soft-voice-MIT.txt`。`vendor/softvoice/mac_compat/coopanion_soft_voice/` 的 ABI/校验/音色包/参考特征模块与内置参考音频 `assets/soft-child-design-2.wav` 改编自该版本，用于 macOS 自备 Metal 运行时（`libqwen.dylib`），不修改上游文件。
- [Kpect10086/softvoice-stream](https://github.com/Kpect10086/softvoice-stream) 0.1.0（Copyright (c) 2026 Kpect10086 and SoftVoice Stream contributors，MIT）：HTTP 回环服务、宿主/令牌校验与裸 PCM 流式响应约定参考；许可证见 `LICENSES/softvoice-stream-MIT.txt`。

SoftVoice 完整运行时由用户自备或由插件从上游下载，npm 包不内嵌模型权重与运行时二进制。上游运行时含 qwentts.cpp / ggml（MIT）与 Qwen3-TTS 权重（Apache-2.0，模型来源 `Qwen/Qwen3-TTS-12Hz-0.6B-Base` / `Serveurperso/Qwen3-TTS-GGUF`），其许可证与第三方声明随下载的运行时文件保留；说明见 `LICENSES/softvoice-upstream-notices.txt`。下载安装流程不修改上游 DLL/模型，也不向只读运行时目录写脚本或特征文件。
