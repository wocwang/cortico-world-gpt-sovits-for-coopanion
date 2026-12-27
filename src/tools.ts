import type { ToolSpec } from 'cortico/core/types.ts';

/** 工具声明(不含 handler);`describe.tools` 与 `tools()` 都从这里取。 */
export const SOVITS_TOOL_DECLS: readonly ToolSpec[] = [
  {
    name: 'sovits_speak',
    description: 'Say a line aloud on the computer in your voice, after any line still playing. Emit it in the same reply as the pet_say it voices, immediately followed by that pet_say, without waiting for this result: tools run in order, so the bubble appears as the voice begins. Use it only for computer lines shown with pet_say: if the line is delivered on another body or channel — for example a phone line spoken with phone_say in CooLink — do not call this tool and do not add a pet_say just to pair with it. Bubble markup (【…】 and <…>) is skipped, so the text can be the pet_say script verbatim. The result echoes what was actually synthesized as Said: "…" — compare the bubble against it rather than assuming they matched (under English/Japanese/Korean it may be the translation). If the text starts with 【唱】 (also [唱] or [sing]), the rest is treated as a lyric line and sung in your voice by the DiffSinger singing plugin instead of being spoken; if that plugin is missing or not ready the line is simply spoken, so it is always safe to try. A sung line is also handed back as an audio attachment (with silent: true, or when lines are handed to other plugins), so a QQ voice message can send the same song. On QQ: to send a voice bar through the QQ Bot plugin, call this with silent: true first and pass the [blob …] handle from the result to qqbot_send_message\u0027s voice; through the old QQ plugin (qq_send), do not call this tool at all — pass voice=true there instead. Reply with the tool of the plugin that delivered the message: an address like c2c:<openid> (letters) belongs to qqbot_send_message, while private:<digits> belongs to qq_send — never pass one plugin\u0027s address to the other.',
    tags: ['speak'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string', maxLength: 2000, description: 'The line to say.' },
        silent: { type: 'boolean', description: 'true synthesizes the line without playing it on this computer: use it for a line meant for another channel (a QQ voice bar sent through qqbot_send_message, for example) that should not be heard here. The result still carries the [blob …] audio handle for that send tool.' },
        emotion: { type: 'string', description: 'Optional emotion for this line (a name from the available-emotions list this plugin announces). Use it only when the plugin instructions or a [gpt-sovits.emotions] event lists available emotions for the current voice; otherwise omit it.' },
        lang: { type: 'string', enum: ['zh', 'ja', 'en', 'yue', 'ko', 'de', 'fr', 'es', 'it', 'ru', 'pt', 'auto'], description: 'Optional speech language for this line only: zh, ja, en, yue, ko, de, fr, es, it, ru, pt, or auto (let the runtime detect mixed Chinese/Japanese/Korean lines segment by segment). Omit it to use the configured speech language; explicit values force the whole line, and invalid values are ignored. The SoftVoice local engine supports zh, ja, en, ko, de, fr, es, it, ru and pt (yue is rejected); other local engines support zh, ja, en, yue, ko and auto (de/fr/es/it/ru/pt are SoftVoice-only).' },
        instruction: { type: 'string', maxLength: 1000, description: 'Optional performance direction for this line (tone, emotion, delivery), written in the same language as the line, up to 1000 characters. Used only when the cloud engine is active with Breeze Blue and overrides the panel default for this line; ignored by local engines and other cloud providers.' },
      },
      required: ['text'],
    },
  },
  {
    name: 'sovits_hush',
    description: 'Stop the voice now: the line playing is cut and queued lines are dropped. Bubbles are not affected.',
    tags: ['speak'],
    parameters: { type: 'object', additionalProperties: false, properties: {} },
  },
];
