# 当前状态快照

生成时间：2026-12-22T03:42:27.652Z
仓库：D:\Users\HW W\Documents\pr-gpt-sovits\repo

## 版本

- 工作区：**0.16.16**（package.json）
- npm latest：**0.15.1**（与工作区不同）

## 提交

```
75fb021 fix(voice): make model-chosen emotions work after live config changes
2913980 fix(voice): align speech bubble timing with queued audio start
1bc483b feat(softvoice): remove xll preset and skip voice switch confirmation
c8b136f fix(cloud,gsv): keep timeouts across response bodies and apply gsv config changes live
3fb3252 fix(softvoice): keep punctuation runs with sentences and allow retrying failed hot-switch
bfc936a fix(softvoice): prevent failed hot-switch retries and keep punctuation tail intact
0c535b2 fix(softvoice): stabilize long streaming and 32-char split edge
7733729 fix(softvoice): retry short lines that hit generation cap
```

## 工作树

- `M CHANGELOG.md`
- ` M README.md`
- ` M TODO.md`
- ` M package.json`
- ` M src/i18n.ts`
- ` M src/softvoice.ts`
- ` M src/webui/client.ts`
- ` M tests/softvoice-world.test.ts`
- ` M tests/softvoice.test.ts`
- ` M vendor/softvoice/worker.py`
- `?? AGENTS.md`（别的工具生成的，未跟踪）
- `?? CLAUDE.md`（别的工具生成的，未跟踪）
- `?? scripts/tmp-breeze-check.ts`

## 本机安装

- 已装版本：**0.16.16**（与工作区一致）
- 日志：`D:\Program Files\Coopanion\data\logs\core.log`（最后写入 2026-12-22T03:39:28.588Z）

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

