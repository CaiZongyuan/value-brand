# 语音交互调研

## 听写与录音

豆包的手机端展示图将文字输入、长按语音提示和更多操作放在同一行。Vivian 的触控输入栏借鉴这个布局，加入滑动反馈，右滑可先核对转写，松开后沿用原消息发送和重试流程。[豆包 App Store 展示图](https://apps.apple.com/cn/app/id6459478672) · [输入栏参考](https://appllama.io/r/zpibnj)

ChatGPT 网页端和 Claude 手机端分别提供麦克风听写和波形通话。单次口述的结果可以修改，发送由用户决定。Claude 支持取消录入。[ChatGPT 听写](https://help.openai.com/en/articles/12168547-voice-dictation-faq) · [Claude 听写](https://support.claude.com/en/articles/10065434-use-dictation-on-claude-mobile) · [Claude 语音模式](https://support.claude.com/en/articles/11101966-use-voice-mode)

iPhone 可以定位光标后听写，Gboard 允许选词后口述替换。iPhone 的「信息」把语音附件放在「＋ → 音频」，录完可以试听后再发送。[Apple 听写](https://support.apple.com/guide/iphone/dictate-text-iph2c0651d2/ios) · [Gboard](https://support.google.com/gboard/answer/2781851?hl=en&co=GENIE.Platform%3DAndroid) · [音频消息](https://support.apple.com/guide/iphone/send-and-receive-audio-messages-iph2e42d3117/ios)

Open WebUI 在空草稿且无附件时显示通话按钮。LibreChat 以原草稿和最新识别结果重建预览，能撤回临时结果和取消听写。输入栏布局与音量反馈可参考 AppLlama 和 Affect UI。[Open WebUI](https://github.com/open-webui/open-webui/blob/8f8ff29b4c6e869049ccc915b2d73ab5ff3f03d4/src/lib/components/chat/MessageInput.svelte#L3129-L3159) · [LibreChat](https://github.com/LibreChat-AI/LibreChat/blob/1587bdc6226d5f812e98844c5f25fcec46e3d11a/client/src/hooks/Input/useDictation.ts#L218-L234) · [Gradient Keyboard Suggestions](https://appllama.io/r/zpibnj) · [Voice Capture](https://www.affectui.com/illustrations/voice-capture)

## 实时对话

ChatGPT 把语音入口放在麦克风旁，并提供独立的静音与结束操作。Affect UI 的 Voice Chat 将声音状态放在屏幕中央，文字靠近声源，Voice Flow 展示选声、麦克风授权、通话与回到文字会话的过程。宠物可以承担中央状态反馈，保留原来熟悉的形象和点按反应。[ChatGPT Voice](https://help.openai.com/en/articles/20001274-chatgpt-voice) · [Voice Chat](https://www.affectui.com/mobile/voice-chat) · [Voice Flow](https://www.affectui.com/mobile/voice-flow) · [Garden Daylight](https://appllama.io/r/ye2f7n) · [Bloub 动作接口](https://bloub.meowsora.com/docs/controls/)

ChatGPT Voice 允许边听边看文字和历史。Gemini Live 将麦克风静音与结束通话分开，静音期间助手可以继续说话。ElevenLabs 的控制栏将收音、键盘和结束分开处理。[ChatGPT Voice](https://help.openai.com/en/articles/20001274-chatgpt-voice) · [Gemini Live](https://support.google.com/gemini/answer/15274899?hl=en&co=GENIE.Platform%3DAndroid) · [ElevenLabs](https://github.com/elevenlabs/ui/blob/ab51fc716103525ec3746b4ec70cd868aae3a34c/apps/www/registry/elevenlabs-ui/ui/conversation-bar.tsx#L202-L239) · [Glass Toolbar Menu](https://appllama.io/r/agnvqp)

LiveKit Agents 把疑似插话作为可恢复的暂停，允许根据持续时间和识别词数判断是否打断。默认误打断恢复等待为两秒。Vivian 现有识别器能提供临时文字和稳定文字，因此可以在临时文字出现时暂停，撤回时恢复，确认新句后再终止上一轮。系统朗读在不同平台的暂停能力存在差异。[LiveKit 话轮](https://docs.livekit.io/agents/logic/turns/#false-interruptions) · [恢复逻辑](https://github.com/livekit/agents/blob/08db4e9e727f1ff6246d89a4c50ae1e7a9984543/livekit-agents/livekit/agents/voice/agent_activity.py#L6241-L6268) · [平台差异](https://github.com/mdn/browser-compat-data/blob/main/api/SpeechSynthesis.json#L144-L187)

## 回复朗读

豆包的官方说明将语音输入、语音输出和语音通话列为常用能力。结合本次提出的自动播放体验，Vivian 在对话内提供一键开关，在偏好中集中试听和选择音色。普通新回复的播放策略与通话中的发声分开。[豆包产品页](https://apps.apple.com/cn/app/id6459478672) · [产品规则](PRODUCT.md#听写和实时语音)

ChatGPT 移动端经典界面允许针对一条回复启动朗读。Chrome 与 macOS 的朗读控制提供暂停、继续等动作。[ChatGPT](https://help.openai.com/en/articles/8142208-using-the-chatgpt-mobile-app-classic-experience) · [Chrome](https://support.google.com/chrome/answer/14768725?hl=en) · [macOS](https://support.apple.com/guide/mac-help/have-your-mac-speak-text-thats-on-the-screen-mh27448/mac) · [Artwork Tinted Player](https://appllama.io/r/w7ebud)

Speech Runtime 的 Web SDK 提供 TinyASR 和调度能力，NeuTTS 依赖原生引擎。命令行每次合成都会打开模型，正文通过命令参数传递。本机已有常驻的 NeuTTS Mini 1 服务，可以在内存中逐段合成 WAV，交给浏览器播放。测试时需区分音频生成、播放器控制和实机听感。[Web SDK](https://github.com/CaiZongyuan/speech-runtime/blob/7e5a5a0a9c91573349088c24c956029508fe37d6/docs/WEB.md) · [原生合成接口](https://github.com/CaiZongyuan/speech-runtime/blob/7e5a5a0a9c91573349088c24c956029508fe37d6/docs/TTS.md) · [本项目实现](ARCHITECHTURE.md#本机语音)
