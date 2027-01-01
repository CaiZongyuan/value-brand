# Fioly Air 设计语言 v0.1

Fioly 的统一视觉与交互标准，先在 Android 确立，再同步到 Web、Desktop、iOS 和其他品牌应用。产品行为以 [PRODUCT.md](PRODUCT.md) 为准，本文只约束外观、材质、布局和动效。效果图见 [首页四时](images/fioly-air/air-homes.jpg)、[核心界面](images/fioly-air/air-screens.jpg)、[规范板](images/fioly-air/air-board.jpg) 和 [改版前后](images/fioly-air/air-before-after.jpg)。

## 现状问题

| 问题 | 表现 | 位置 |
| --- | --- | --- |
| 颜色整屏覆盖 | 每个时段重写 `onSurface`、`primary`、`primaryContainer`，金色时刻变棕、暮色变紫，切换后控件像换了一套应用 | [ChatTheme.kt](../apps/mobile/android/app/src/main/java/com/valuebrand/app/ChatTheme.kt) |
| 夜景厚重 | 花枝和远景叠 `0x55483F72` 紫色滤镜，按钮、输入框和标签栏用 `#202639` 一类实心深色 | [GardenLandscape.kt](../apps/mobile/android/app/src/main/java/com/valuebrand/app/GardenLandscape.kt) |
| 首页顶部拥挤 | 菜单、名称、铃铛、朗读、新话题、完整对话、装扮共 7 个入口，每个都是带描边的圆 | [GardenHome.kt](../apps/mobile/android/app/src/main/java/com/valuebrand/app/GardenHome.kt) |
| 底部两层厚胶囊 | 输入框与标签栏都用接近不透明的面和实心选中段，加上白色实心发送键 | [ChatComposer.kt](../apps/mobile/android/app/src/main/java/com/valuebrand/app/ChatComposer.kt)、[ChatNavigation.kt](../apps/mobile/android/app/src/main/java/com/valuebrand/app/ChatNavigation.kt) |
| 字重偏重 | 问候 46sp SemiBold，助手名用衬线粗体，深青 `#245953` 实心主按钮 | GardenHome.kt、[presets.css](../apps/web/presets.css) |
| 消息噪音 | 每条回复常驻复制、引用、朗读、重新生成四个按钮，本人气泡用时段主色填充 | [ChatMessage.kt](../apps/mobile/android/app/src/main/java/com/valuebrand/app/ChatMessage.kt) |

## 原则

1. **光在背景，界面恒定。** 时段只改变天光层。文字、控件、卡片、选中态在所有时段使用同一套规则，避免切换时的割裂。
2. **花瓣而不是玻璃。** 材质取自 Fioly 标志：半透明、带细纤维、边缘透亮的花瓣纸。
3. **一屏一颗露珠。** 每屏最多一个强调主操作，其余操作退为花瓣或文字。
4. **形象即状态。** 助手形象同时承担待命、在听、思考、回答和需要你五种状态提示，不另加转圈图标。

## 材质

| 材质 | 用途 | 规格 |
| --- | --- | --- |
| 天光 Sky | 首页场景、页面顶部氛围带 | 唯一允许大面积用色的层。页面氛围带高 220–300dp，向下渐隐到纸面 |
| 薄雾 Mist | 内容与输入区的底 | 自下而上从纸面渐隐，覆盖屏幕下部 50% 左右，保证任意光线下的可读性 |
| 花瓣 Petal | 按钮、芯片、卡片、输入框、标签栏、面板 | 白 62%（强 80%），背景模糊 22dp，饱和度 1.5；1px 顶部高光白 92%，0.5px 外描边墨色 6%，阴影 e1 |
| 露珠 Dew | 发送、开始通话、确认 | 径向渐变：Sky 500 核心 → `#8DB7F7` → `#D6E6FD` → 近白边缘；1.5px 白色内圈，左上高光，蓝色柔影 |
| 花蕊 Pollen | 待跟进、未读、新内容 | `#F2B53A` 圆点或计数，带 10px 暖色光晕。不用于装饰，不闪烁 |

纸面叠加 7% 强度的细噪点（叠加混合），还原标志花瓣的纤维感。

## 颜色

### 中性色（所有时段不变）

| Token | 值 | 用途 |
| --- | --- | --- |
| `paper` | `#FAFBFD` | 页面底 |
| `cloud` | `#F2F4F8` | 凹陷面、未选中芯片、输入内嵌标签 |
| `ink` | `#1B2130` | 标题与正文 |
| `ink-2` | `#586074` | 次要文字、图标 |
| `ink-3` | `#9198A9` | 占位、时间、元信息 |
| `hair` | `ink` 8% | 分隔线、描边 |

### 品牌色（取自标志的天空、花瓣与花蕊）

| Token | 值 | 用途 |
| --- | --- | --- |
| `sky-600` | `#3F7BE0` | 选中文字与图标、链接 |
| `sky-500` | `#5B95F2` | 露珠核心、开关、计数 |
| `sky-300` | `#A9C8FA` | 进度、思考弧线 |
| `sky-100` | `#E6F0FE` | 选中底 |
| `pollen` | `#F2B53A` | 需要留意的信号 |
| `rose` | `#E66A78` | 错误、结束通话、危险操作 |
| `leaf` | `#4FAE86` | 成功、在听 |

红色只用于错误和危险操作。未读数改用天空蓝计数或花蕊金，不再用红色徽标。

### 四时天光

每个时段只替换下表中的 4 个 token。夜晚额外切换为月光文字与 10–16% 白的花瓣。

| 时段 | 天光 `a1 → a2 → a3` | 光晕 `glow` | 纸面 `paper-t` | 阴影色相 `sc` |
| --- | --- | --- | --- | --- |
| 清晨 | `#A7C8EE → #CADFF3 → #E9F0F5` | 暖白 95% | `#F9FBFD` | `52 74 128` |
| 金色时刻 | `#EDC38F → #F6DBB7 → #F8EEE2` | 蜜色 95% | `#FCFAF6` | `122 88 40` |
| 暮色 | `#D2A4C0 → #E6C8DA → #F0E6F0` | 桃色 90% | `#FBF9FC` | `104 70 112` |
| 夜晚 | `#121834 → #1D2550 → #2C3464` | 月光蓝 34% | `#242A4B` | `4 6 20` |

- `paper-t` 与 `paper` 的色差不超过 4%，页面之间只感到光线不同，不会像换了主题。
- 花枝在金色时刻和暮色只做轻微调色（棕褐 ≤18%、色相 ≤14°），夜晚降低饱和与亮度并加月光边缘光，去掉整层紫色滤镜。
- 深色外观默认夜晚；「经典」预设沿用这套结构，只把天光换成暖白纸与陶土色强调。

## 字体

Android 使用系统 Roboto 与 Noto Sans CJK，Web 使用 Inter 与 Noto Sans SC。字重只用 400 和 500，数字徽标可用 600，不使用粗体。

| 级别 | 字号/行高 | 字重 | 用途 |
| --- | --- | --- | --- |
| Display | 30/38 | 500，字距 −1% | 首页问候，最多两行 |
| Title | 26/34 | 500 | 一级页面标题 |
| Headline | 17/24 | 500 | 导航栏、面板、卡片标题 |
| Body | 16/26 | 400 | 消息正文，中文行高 1.6 |
| Callout | 15/22 | 400 | 输入框、列表主文字 |
| Secondary | 14/20 | 400 | 预览、说明 |
| Label | 12.5/16 | 500，字距 +8% | 时段、日期、分组 |
| Caption | 12/16 | 500 | 时间、状态 |

助手名称改用无衬线 17sp/500，衬线只保留在「经典」预设。

## 形状、间距与阴影

- 圆角：8 标签 · 12 缩略图 · 16 列表项 · 22 卡片 · 28 面板 · 全圆用于按钮、输入框、芯片和标签栏。嵌套时内圆角等于外圆角减内边距。
- 间距：4dp 网格，页边距 20，分组间距 28，列表行高 64–72。
- 触控：最小 48dp；图标按钮视觉 40dp，图标 20dp、线宽 1.6。
- 阴影取当前天光色相：`e1 = 0 1 2 /5%, 0 8 20 −8 /16%` 用于芯片、按钮、列表卡；`e2 = 0 2 6 /5%, 0 20 44 −16 /26%` 用于输入框、面板和浮层。
- 按下：缩放 0.97，外阴影换为 2px 内阴影。

## 动效

| 项目 | 规格 |
| --- | --- |
| 曲线 | `cubic-bezier(.22,1,.36,1)`；按压用弹簧，阻尼 0.8、刚度 500 |
| 时长 | 140 反馈 · 240 组件 · 420 页面 · 1200 换光 |
| 换光 | 天光层交叉淡入，同时 6dp 模糊过渡；控件与文字不闪烁、不重排 |
| 形象 | 待命每 4 秒呼吸一次（缩放 1 → 1.03）；在听为叶绿涟漪随音量扩散；思考为天空蓝弧线缓慢旋转；回答为光环随语音明暗 |
| 输入框 | 待输入、可发送、按住说话、回复中四态在同一容器内变形 |
| 减少动效 | 全部替换为 120ms 淡入淡出，形象和花枝静止 |

## 组件

### 首页

- **顶栏**：菜单 · 助手名 ⌄ · 铃铛 · 新话题。铃铛有待跟进时显示花蕊点。朗读开关移到对话页顶栏，装扮花园移到光线面板，完整对话由问候下方的状态芯片进入（没有待办时显示「继续主对话」）。
- **问候区**：Label「清晨 · 1月1日 星期五 ⌄」（点击打开光线面板）→ Display 问候 → 一枚花瓣状态芯片，显示最重要的一件事：待确认、继续对话或提醒。
- **场景**：天光 → 远景（模糊 1.6dp、饱和度 0.8）→ 两侧花枝（柔焦 1.2dp）→ 近景虚化花枝（模糊 10dp、透明 38%）→ 形象与光晕 → 薄雾 → 纸纹。
- **快捷短句**：花瓣芯片，38dp，左对齐可横滑。

### 光线面板

花瓣底面板，四个时段缩略图横排，当前时段带浅蓝描边并标注「现在」。下方为「跟随时间」「循环播放」单选，再下是「装扮花园」入口。

### 输入框

- 加号为 52dp 花瓣圆钮，输入框为 52dp 全圆花瓣。
- 执行位置以内嵌 `cloud` 小标签显示在输入框内（「本机 ⌄」），满足私聊输入区直接显示执行位置的要求。
- 空闲显示麦克风；有文字时麦克风变为露珠发送键；回复中变为停止键；按住说话时整个输入框变成凹陷的声波槽，提示「松开发送 · 上滑取消」。

### 对话

- **顶栏**：返回 · 助手头像（带状态环）· 名称与当前进展 · 朗读 · 更多。
- **氛围带**：顶部 300dp 当前天光，叠一层极度虚化的助手形象，向下渐隐到纸面。
- **本人消息**：白 72% 花瓣气泡，圆角 22/22/8/22，墨色文字，不再用主色填充。
- **助手消息**：无气泡，正文直接落在纸面。结构化结果用花瓣卡片承载（列表行、缩略图、次要信息）。
- **思考**：折叠为一行 Caption「已思考 8 秒 · 查阅 3 个来源 ›」。
- **工具进度**：花瓣进度条卡，含转圈、标题、当前步骤、百分比、3px 渐变进度和下方柔和光晕。
- **消息操作**：只在最新一条回复下常驻，其他回复长按显示。图标 18dp、`ink-3`、无底。
- 群聊和真人私聊才显示发言人名称。

### 实时通话

全屏天光，形象居中，外圈三层涟漪表示音量。状态芯片「在听 · 思考 · 回答」，实时字幕放在花瓣卡里，未确认的字用 `ink-3`。底部四个 60dp 控件：字幕、静音、结束（玫瑰露珠）、转文字。

### 标签栏与列表

- **标签栏**：62dp 花瓣全圆胶囊。选中项为 `sky-100` 底与 `sky-600` 图文，未选中 `ink-3`，未读用花蕊金计数。「助手」图标改为标志的花瓣线稿。
- **页面标题**：Title 26sp 左对齐，右侧花瓣图标按钮。
- **筛选芯片**：`cloud` 底；选中为 `sky-100` 底、`sky-600` 字、蓝色柔影。
- **列表**：助手会话置顶为花瓣卡；其余行无卡片，48dp 柔色渐变方形头像（圆角 16）、名称 16/500、预览 14 `ink-2`、时间 12 `ink-3`、天空蓝计数。

### 按钮与控件

| 类型 | 规格 |
| --- | --- |
| 主要 | 浅天空蓝渐变底 `#EAF2FF → #D9E7FD`，`#2A5FC2` 文字，蓝色柔影 |
| 次要 | 强花瓣底，墨色文字 |
| 文字 | 无底，`ink-2` |
| 危险 | `#FCE9EC` 底，`#B93E4E` 文字 |
| 开关 | 开为天空蓝渐变轨道，关为 `cloud` 凹陷轨道，白色圆钮带柔影 |

### 桌面与 Web

效果图：[首页清晨](images/fioly-air/air-desk-home-morning.jpg)、[首页夜晚](images/fioly-air/air-desk-home-night.jpg)、[对话与助手主页](images/fioly-air/air-desk-chat.jpg)、[消息](images/fioly-air/air-desk-messages.jpg)、[我的](images/fioly-air/air-desk-me.jpg)。Desktop 与 Web 共用同一套页面，宽度不足 800px 时切换为手机布局。

- **侧栏**：264px，白 42% 花瓣带模糊，右侧 0.5px 亮边。顶部字标；「新建话题」用主要按钮（浅天空蓝），不再用深青实心；导航行 40px、圆角 14，选中为 `sky-100` 底与 `sky-600` 图文，数量徽标用花蕊金；「最近话题」用 Label 样式；底部账号行。
- **顶栏**：侧栏开关 · 助手名 ⌄ · 铃铛 · 新话题，均为 40px 花瓣圆钮。朗读只出现在对话顶栏。
- **首页**：舞台铺满天光场景，内容列宽 720px 居中。问候 40/50，其余与手机一致。输入框为两行花瓣托盘：上行文字，下行加号、执行位置、麦克风和露珠键（空闲时为实时对话，有文字时为发送）。
- **对话**：顶部氛围带 + 虚化形象；消息列宽 680–720px 居中；答案卡在桌面可横排三列。点助手名称后右侧展开 360px 强花瓣面板「助手主页」，分段切换待跟进、动态、任务、记忆，待确认事项用花蕊点与主要按钮。
- **列表页**（消息、应用、服务）：页面标题 30/38 左对齐，右侧主要按钮；分段控件为 `cloud` 凹槽 + 白色选中块；列表放在一张花瓣卡里，行圆角 18，选中行为白 80%。
- **设置页**（我的）：头像 64、名称 Title、快捷操作为花瓣胶囊；设置项分组为强花瓣卡，行高 56、0.5px 分隔线；输入框为 `cloud` 凹陷，聚焦时变白并加 1.5px `sky-300` 描边与 5px 浅蓝光环。
- **弹窗与面板**：强花瓣底、圆角 28、e2 阴影，遮罩为墨色 16% 加 3px 模糊。

## 跨端 Token

同一组名称用于所有平台，Web 以 CSS 变量提供，Android 以 Compose 对象提供，iOS 以 Swift 常量提供。

| 名称 | Web | Android | iOS |
| --- | --- | --- | --- |
| 中性色 | `--air-paper` `--air-cloud` `--air-ink` `--air-ink-2` `--air-ink-3` `--air-hair` | `Air.paper` … `Air.hair` | `Air.paper` … |
| 品牌色 | `--air-sky-600` … `--air-pollen` `--air-rose` `--air-leaf` | `Air.sky600` … | `Air.sky600` … |
| 天光 | `--air-a1` `--air-a2` `--air-a3` `--air-glow` `--air-paper-t` `--air-sc` | `Ambient(phase)` | `Ambient(phase)` |
| 材质 | `.air-petal` `.air-dew` | `Modifier.petal()`、`DewButton` | `.petal()`、`DewButton` |
| 阴影 | `--air-e1` `--air-e2` | `Modifier.airShadow(level)` | `.airShadow(level)` |

## Android 落地顺序

1. **Token 层**：在 ChatTheme.kt 引入 `Air` 常量与 `Ambient(phase)`，`chatPalette` 不再按时段重写 `onSurface`、`primary`；`chatBackground` 改为顶部氛围带加纸面。
2. **材质层**：新增 `Modifier.petal()`、`DewButton`、`PollenDot`。API 31 及以上用模糊实现花瓣，以下回退为 86% 白。纸纹用平铺噪点位图。
3. **首页**：GardenHome.kt 精简顶栏、调整问候与状态芯片；GardenLandscape.kt 去掉整层色彩滤镜，加入柔焦、近景虚化、薄雾和纸纹。
4. **对话与输入**：ChatComposer.kt 单行输入、内嵌执行位置、露珠发送与四态变形；ChatMessage.kt 改气泡、思考折叠、进度卡和操作收纳。
5. **导航与语音**：ChatNavigation.kt 标签栏；VoiceCall.kt 形象状态环与字幕卡。
6. **WebView 页面**：在 [tokens.css](../packages/ui/tokens.css) 与 [presets.css](../apps/web/presets.css) 更新花园预设变量，让消息、应用、服务和「我的」在 Android 内保持一致，再推广到 Web 与 Desktop。

每一步都在模拟器上截取四个时段的首页、对话、消息和通话，与 [效果图](images/fioly-air/air-homes.jpg) 对照验收。

## 参考

| 来源 | 借鉴点 |
| --- | --- |
| [Garden Daylight Onboarding · AppLlama](https://appllama.io/r/ye2f7n) | 柔焦花园、自然光、细腻纹理、时段标签与花瓣胶囊按钮 |
| [Presence Status Switcher · AppLlama](https://appllama.io/r/esjhju) | 浅色标签栏、选中只染浅底、状态胶囊 |
| [Particle Answer Cards · AppLlama](https://appllama.io/r/8q2nmt) | 对话中的结构化答案卡、白底输入框与单一强调发送键 |
| [Observing Dynamic Island · AppLlama](https://appllama.io/r/vnavyy) | 「已思考 15 秒」式的思考折叠与观察状态 |
| [Glass Toolbar Menu · AppLlama](https://appllama.io/r/agnvqp) | 底部玻璃栏展开为导航菜单的层级 |
| [Progress Pill](https://www.affectui.com/illustrations/progress-pill)、[Voice Capture](https://www.affectui.com/illustrations/voice-capture)、[Gradient Floor](https://www.affectui.com/motion/gradient-floor) · Affect UI | 进度胶囊与下方彩色光晕、凹陷声波槽、底部光晕 |
| [Chat Composer · Affect UI](https://www.affectui.com/components/chat-composer) | 输入框内嵌执行位置等上下文 |
| [Framer 分类 · Collect UI](https://collectui.com/designs/framer-ui-design-inspiration) | 浅灰凸起按钮与液态玻璃按钮的材质层次 |
