# 当前状态快照

生成时间：2026-12-22T05:28:29.534Z
仓库：D:\Users\HW W\Documents\pr-gpt-sovits\repo

## 版本

- 工作区：**0.17.1**（package.json）
- npm latest：**0.16.17**（与工作区不同）

## 提交

```
d35dc0b fix(webui): unlock emotion controls across voices and separate auto toggle
3d28d98 fix(softvoice): infer reference language and accept localized voice packs
75fb021 fix(voice): make model-chosen emotions work after live config changes
2913980 fix(voice): align speech bubble timing with queued audio start
1bc483b feat(softvoice): remove xll preset and skip voice switch confirmation
c8b136f fix(cloud,gsv): keep timeouts across response bodies and apply gsv config changes live
3fb3252 fix(softvoice): keep punctuation runs with sentences and allow retrying failed hot-switch
bfc936a fix(softvoice): prevent failed hot-switch retries and keep punctuation tail intact
```

## 工作树

- `M CHANGELOG.md`
- ` M README.md`
- ` M THIRD_PARTY_NOTICES.md`
- ` M TODO.md`
- ` M package.json`
- ` M src/catalog.ts`
- ` M src/config.ts`
- ` M src/i18n.ts`
- ` M src/softvoice-install.ts`
- ` M src/softvoice.ts`
- ` M src/webui/client.ts`
- ` M src/world.ts`
- ` M tests/config-options.test.ts`
- ` M tests/softvoice-world.test.ts`
- ` M tests/softvoice.test.ts`
- ` M vendor/softvoice/worker.py`
- `?? .github/`
- `?? AGENTS.md`（别的工具生成的，未跟踪）
- `?? CLAUDE.md`（别的工具生成的，未跟踪）
- `?? scripts/build-softvoice-mac.sh`
- `?? scripts/tmp-breeze-check.ts`
- `?? vendor/softvoice/mac_compat/`

## 本机安装

- 已装版本：**0.17.0**（与工作区不同，发布后需要重装）
- 日志：`D:\Program Files\Coopanion\data\logs\core.log`（最后写入 2026-12-22T05:27:45.215Z）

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

