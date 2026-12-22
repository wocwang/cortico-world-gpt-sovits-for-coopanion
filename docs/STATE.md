# 当前状态快照

生成时间：2026-12-22T08:46:50.656Z
仓库：D:\Users\HW W\Documents\pr-gpt-sovits\repo

## 版本

- 工作区：**0.17.3**（package.json）
- npm latest：**0.16.17**（与工作区不同）

## 提交

```
9956355 feat(softvoice): publish macOS arm64 runtime and enable one-click download
de45987 fix(ci): use macos-15 arm64 runner for SoftVoice runtime build
dd56522 feat(softvoice): add macOS Apple Silicon Metal runtime support
d35dc0b fix(webui): unlock emotion controls across voices and separate auto toggle
3d28d98 fix(softvoice): infer reference language and accept localized voice packs
75fb021 fix(voice): make model-chosen emotions work after live config changes
2913980 fix(voice): align speech bubble timing with queued audio start
1bc483b feat(softvoice): remove xll preset and skip voice switch confirmation
```

## 工作树

- `M CHANGELOG.md`
- ` M README.md`
- ` M TODO.md`
- ` M package.json`
- ` M src/catalog.ts`
- ` M src/install.ts`
- ` M tests/install.test.ts`
- ` M tests/softvoice.test.ts`
- `?? AGENTS.md`（别的工具生成的，未跟踪）
- `?? CLAUDE.md`（别的工具生成的，未跟踪）
- `?? scripts/tmp-breeze-check.ts`

## 本机安装

- 已装版本：**0.17.3**（与工作区一致）
- 日志：`D:\Program Files\Coopanion\data\logs\core.log`（最后写入 2026-12-22T08:22:46.607Z）

## 宿主配置（gpt-sovits）

- 语音引擎：local
- 推理档：auto　模型版本：v2ProPlus　文本语言：ja
- 当前音色：{"preset":"cv-mxj5ameq-adbn","audio":"D:\\Program Files\\Coopanion\\data\\home\\companion\\data\\gpt-sovits\\voices\\cv-mxj5ameq-adbn.wav","text":"はいそうですねルディ身長大きくなりましたね","name":"roxy","emotion":""}
- 权重：{"gpt":"D:\\Download\\Roxy3.0\\模型文件\\Roxy3.0.ckpt","sovits":"D:\\Download\\Roxy3.0\\模型文件\\Roxy3.0.pth"}
- 自定义音色：祀(cv-shi)、roxy(cv-mxj5ameq-adbn)
- 联动开关：channelVoice=false qqbotVoice=true httpApi=true shareAudio=false
- 云端：地址=https://api.breeze.blue/v1 模型=（空） 音色=voc_ajqrrv6a656e 密钥已设=是

## 训练产物

- `shi`（有 exp/）
- 训练记录：`D:\Program Files\Coopanion\data\shi-training.md`

