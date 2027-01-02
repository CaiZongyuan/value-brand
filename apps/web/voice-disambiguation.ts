import { synthesizeOnDevice } from '../mobile/bridge'

const PINYIN_GROUPS: Record<string, string> = {
  ai: '爱艾霭蔼',
  an: '安岸按暗案氨',
  ao: '奥傲澳敖',
  bai: '白柏百伯摆',
  bao: '宝保包报抱鲍',
  bei: '贝北倍备背悲',
  ben: '本奔苯',
  bi: '碧必毕笔比彼',
  bin: '彬斌滨宾彬濒',
  bing: '冰兵柄秉病并',
  bo: '博波泊伯勃柏搏',
  cai: '蔡才财采彩菜',
  cao: '曹草操槽',
  chang: '常畅昌长场厂唱',
  chao: '超朝潮吵炒',
  chen: '陈晨辰尘宸沉臣忱',
  cheng: '程成城诚澄承呈乘',
  chi: '池迟驰持赤',
  chong: '宠冲充崇重',
  chu: '初楚出储处触',
  chuan: '穿传川船串',
  chun: '春纯淳唇',
  cong: '聪从丛匆',
  cui: '崔翠脆粹',
  da: '搭达大答打',
  dai: '戴代带待袋黛',
  dan: '丹单淡旦但担',
  de: '德得地',
  deng: '邓登等灯凳',
  di: '迪笛底地弟第',
  ding: '丁定鼎顶订',
  dong: '董东冬懂动栋',
  du: '杜度渡独读都',
  duan: '段端短断锻',
  en: '恩摁',
  er: '尔儿二耳',
  fan: '范凡帆繁翻反饭',
  fang: '方芳访房放防仿',
  fei: '菲飞斐非肥费妃',
  fen: '芬分纷粉奋份',
  feng: '冯风峰枫丰凤封锋',
  fu: '傅付肤芙福富复副夫符',
  gan: '甘干感敢杆',
  gang: '刚钢港岗纲',
  gao: '高告膏稿搞',
  ge: '葛歌格哥各阁',
  geng: '耿耕更梗',
  gong: '龚公工宫共功供',
  gu: '顾古谷固故孤姑骨',
  guan: '关官观冠管馆惯',
  guang: '光广逛',
  gui: '桂贵归规硅',
  guo: '郭国果过锅',
  hai: '海亥害孩',
  han: '韩涵寒函汉汗含瀚',
  hang: '航行杭巷',
  hao: '郝浩豪昊好号毫皓',
  he: '何和贺赫河荷合核禾',
  hong: '红虹宏鸿洪弘弘宏',
  hou: '侯后厚候猴',
  hu: '胡湖护虎户互呼狐',
  hua: '华花桦化画话划',
  huan: '欢环换唤缓焕',
  huang: '黄皇煌晃慌',
  hui: '慧惠辉卉会汇回绘灰徽',
  ji: '季纪吉计记集极即基奇绩',
  jia: '贾嘉佳家加伽甲假价',
  jian: '简建健剑见件间兼鉴坚',
  jiang: '蒋江姜讲奖将降',
  jiao: '焦教娇交较角脚',
  jie: '杰洁捷姐结节界解介阶',
  jin: '金锦谨津进近今紧筋尽晋',
  jing: '静晶景婧京精经境敬净径',
  jiu: '九久酒就旧救',
  ju: '居菊举局聚具剧',
  juan: '娟卷捐倦',
  jun: '俊君军骏均钧郡',
  kai: '凯开楷慨',
  kang: '康抗慷',
  ke: '可柯科克客课刻',
  kong: '孔空控恐',
  kuan: '宽款',
  kun: '坤昆困',
  la: '拉辣蜡腊',
  lai: '赖来莱',
  lan: '兰蓝岚栏览懒澜',
  lang: '朗浪狼廊',
  le: '乐勒',
  lei: '雷蕾磊类泪累',
  li: '李理丽莉立力黎礼利历励梨离',
  lian: '连莲练联炼脸链',
  liang: '梁良亮量凉粮',
  liao: '廖疗聊料辽',
  lin: '林琳霖临邻琳鳞',
  ling: '玲凌灵铃菱令领零龄',
  liu: '刘柳流留六溜',
  long: '龙隆笼陇',
  lou: '楼露娄',
  lu: '卢陆露路鲁录鹿芦',
  lv: '吕绿律旅履',
  luan: '栾乱',
  lun: '伦论轮',
  luo: '罗洛落络骆',
  ma: '马玛码妈麻',
  mai: '麦迈买卖',
  man: '曼满慢漫',
  mao: '毛茂冒帽猫',
  mei: '美梅玫妹每眉媚',
  men: '门闷们',
  meng: '孟梦萌蒙盟猛',
  mi: '米密蜜迷秘觅',
  mian: '绵棉免面',
  miao: '苗妙描秒庙',
  min: '敏民闵悯敏珉',
  ming: '明茗铭名鸣命',
  mo: '墨莫默末陌磨',
  mou: '牟某谋',
  mu: '沐木慕牧穆母目',
  na: '娜纳拿那哪',
  nan: '南楠男难暖',
  ni: '妮尼泥逆你拟',
  nian: '念年粘',
  ning: '宁凝柠拧',
  niu: '牛纽扭',
  nong: '农浓弄',
  nu: '努怒',
  nuo: '诺娜挪',
  ou: '欧偶藕',
  pan: '潘攀盼盘判',
  pang: '庞旁胖',
  pei: '佩培裴配陪沛',
  peng: '彭鹏朋蓬捧',
  pi: '皮批疲匹',
  pian: '片偏篇',
  piao: '飘朴票漂',
  ping: '萍平苹评凭瓶屏',
  po: '破坡泊颇',
  pu: '普朴浦谱铺',
  qi: '琪琦奇七启齐棋祈绮溪起期企气',
  qian: '钱浅倩千谦茜签前迁潜牵',
  qiang: '强墙抢枪',
  qiao: '乔巧桥俏翘悄',
  qin: '秦琴勤芹亲钦沁',
  qing: '晴清青庆卿轻倾情请',
  qiong: '琼穷',
  qiu: '邱秋丘球求',
  qu: '曲屈区取趣去',
  quan: '全泉权劝圈',
  que: '缺确却雀',
  qun: '群裙',
  ran: '然染燃冉',
  rao: '饶绕扰',
  ren: '任仁人忍认韧',
  rong: '蓉荣融容溶绒',
  rou: '柔肉揉',
  ru: '茹如儒入乳',
  ruan: '阮软',
  rui: '瑞锐蕊睿',
  run: '润闰',
  ruo: '若弱',
  sa: '萨洒撒',
  sai: '赛塞',
  san: '三散伞',
  sang: '桑丧嗓',
  sao: '扫嫂',
  se: '色涩瑟',
  sen: '森',
  sha: '沙莎纱砂',
  shan: '珊山善衫闪杉单扇',
  shang: '尚商上赏伤',
  shao: '邵少绍烧梢',
  she: '佘社设涉舍射',
  shen: '沈审深申神伸身慎',
  sheng: '盛生声升胜圣省',
  shi: '石诗施时师实世事士氏式势适',
  shou: '守手首寿收受瘦',
  shu: '舒书淑树数署术述熟',
  shua: '刷耍',
  shuai: '帅衰率',
  shuang: '双霜爽',
  shui: '水税睡谁',
  shun: '顺瞬舜',
  shuo: '硕说烁',
  si: '思斯丝司四似私死',
  song: '宋松颂送耸',
  su: '苏素速宿诉塑肃',
  suan: '算酸蒜',
  sui: '隋随岁穗碎',
  sun: '孙损笋',
  suo: '索所锁缩',
  ta: '塔踏他她它',
  tai: '泰台太态抬',
  tan: '谭谈檀坦探碳叹',
  tang: '唐糖汤堂躺烫',
  tao: '陶涛桃淘套讨',
  te: '特',
  teng: '滕腾藤疼',
  ti: '提体题替梯踢',
  tian: '田甜天添填',
  tiao: '条调跳挑',
  tie: '铁贴帖',
  ting: '婷廷亭听停庭挺',
  tong: '彤童同桐通统痛',
  tou: '头投透偷',
  tu: '涂图土兔途徒',
  tuan: '团',
  tui: '推退腿',
  tun: '屯吞',
  tuo: '拓托拖妥脱',
  wa: '娃瓦挖哇',
  wai: '外歪',
  wan: '万婉晚碗弯湾完玩顽',
  wang: '王汪望旺往忘网',
  wei: '魏卫微薇维伟威唯为位未味委纬蔚',
  wen: '文温雯闻稳问纹吻',
  weng: '翁嗡',
  wo: '沃我握卧',
  wu: '吴武伍物无五舞午务悟雾',
  xi: '曦希熙溪西夕汐喜惜洗细戏席习袭',
  xia: '夏霞侠下峡暇',
  xian: '贤仙鲜先闲显险现线限献纤',
  xiang: '向香湘祥翔想响享像项相',
  xiao: '萧肖晓小笑校效孝宵潇',
  xie: '谢协斜写鞋血械',
  xin: '欣心新辛馨芯鑫昕忻信',
  xing: '星兴行幸形型姓醒性杏',
  xiong: '熊雄兄胸',
  xiu: '秀修休袖绣',
  xu: '徐许旭序绪续需须虚絮',
  xuan: '萱轩宣旋选玄炫',
  xue: '薛雪学血穴',
  xun: '勋寻询迅训讯循',
  ya: '雅亚芽压押鸭牙',
  yan: '阎严颜妍燕彦言研艳延岩炎演眼验',
  yang: '杨阳洋扬养样央氧仰',
  yao: '姚瑶遥尧耀要药腰',
  ye: '叶夜业野页爷液',
  yi: '易艺意怡依伊宜奕忆逸一仪以义益医移疑亦',
  yin: '尹银音引印因阴吟茵',
  ying: '莹颖盈英樱影映应迎营硬',
  yong: '勇永泳咏拥用涌',
  you: '尤优悠游友有又右幼佑',
  yu: '于余俞宇雨语羽瑜玉钰育郁域遇予预',
  yuan: '袁元原圆媛远愿院源缘园',
  yue: '悦月越岳跃约阅乐',
  yun: '云韵芸匀允运蕴',
  zai: '再在载仔',
  zan: '赞暂咱',
  zang: '藏脏葬',
  zao: '早枣造噪燥',
  ze: '泽则责择',
  zeng: '曾增赠',
  zha: '查扎炸闸',
  zhai: '翟宅摘债窄',
  zhan: '詹展战站占湛',
  zhang: '张章掌长账涨丈障',
  zhao: '赵昭照兆找招朝',
  zhe: '哲折者浙遮',
  zhen: '珍真甄臻振镇阵针诊',
  zheng: '郑正征整政证争挣',
  zhi: '枝知之芝织志智治值置质直植指纸至致',
  zhong: '钟中忠终重众种',
  zhou: '周洲舟昼轴皱',
  zhu: '朱珠竹主祝住注助筑著柱',
  zhuan: '专转传赚',
  zhuang: '庄装壮状撞',
  zhui: '追坠缀',
  zhun: '准谆',
  zhuo: '卓琢着桌浊',
  zi: '子紫梓姿资自字滋',
  zong: '宗总纵踪综',
  zou: '邹走奏',
  zu: '祖组足族阻租',
  zuan: '钻纂',
  zui: '最醉嘴罪',
  zun: '尊遵',
  zuo: '左佐作做座坐昨',
}

const PINYIN_BY_CHAR = new Map<string, string>()
for (const [syllable, chars] of Object.entries(PINYIN_GROUPS)) {
  for (const ch of chars) {
    if (!PINYIN_BY_CHAR.has(ch)) {
      PINYIN_BY_CHAR.set(ch, syllable)
    }
  }
}

const HAN_RE = /\p{Script=Han}/u
const BOUNDARY_STOP_WORDS = new Set([
  '预约',
  '明天',
  '今天',
  '后天',
  '下午',
  '上午',
  '晚上',
  '中午',
  '帮我',
  '请问',
  '取消',
  '查询',
  '查看',
  '安排',
  '改约',
  '删除',
  '课程',
  '会员',
  '教练',
  '顾问',
  '时间',
  '周六',
  '周日',
  '下周',
  '本周',
])
const PARTICLE_CHARS = new Set(['的', '了', '和', '与', '在', '给', '把', '让', '帮', '去', '来', '为', '约', '点'])

export type VoiceDisambiguationEntityKind = 'member' | 'employee' | 'service'

export type VoiceDisambiguationEntity = {
  kind: VoiceDisambiguationEntityKind
  id: string
  name: string
  subtitle?: string
  matchReason: 'exact' | 'homophone' | 'fuzzy'
  score: number
}

export type EntityDisambiguation = {
  query: string
  kind: VoiceDisambiguationEntityKind | 'mixed'
  candidates: VoiceDisambiguationEntity[]
}

export type DateDisambiguation = {
  phrase: string
  slots: string[]
}

export type VoiceDisambiguationContext = {
  members?: ReadonlyArray<{
    memberId: string
    name: string
    phone?: string
    tier?: string
    accountId?: string | null
  }>
  employees?: ReadonlyArray<{
    employeeId: string
    name: string
    role?: string
  }>
  services?: ReadonlyArray<{
    serviceId: string
    name: string
    nameEn?: string
  }>
}

export type VoiceDisambiguationResult = {
  transcript: string
  ambiguous: boolean
  entityDisambiguations: EntityDisambiguation[]
  dateDisambiguations: DateDisambiguation[]
  resolvedEntities: VoiceDisambiguationEntity[]
}

export function charToPinyin(ch: string): string {
  return PINYIN_BY_CHAR.get(ch) ?? ch.toLowerCase()
}

export function toPinyin(text: string): string {
  let out = ''
  for (const ch of text.trim()) {
    if (/\s/.test(ch)) continue
    out += charToPinyin(ch)
  }
  return out
}

export function editDistance(a: string, b: string): number {
  if (a === b) return 0
  const m = a.length
  const n = b.length
  if (m === 0) return n
  if (n === 0) return m
  let prev = Array.from({ length: n + 1 }, (_, j) => j)
  let curr = new Array<number>(n + 1)
  for (let i = 1; i <= m; i++) {
    curr[0] = i
    const ca = a[i - 1]!
    for (let j = 1; j <= n; j++) {
      const cost = ca === b[j - 1]! ? 0 : 1
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost)
    }
    const tmp = prev
    prev = curr
    curr = tmp
  }
  return prev[n]!
}

type CatalogEntry = {
  kind: VoiceDisambiguationEntityKind
  id: string
  name: string
  subtitle?: string
  isHan: boolean
  pinyin: string
  lower: string
}

type SpanMatch = {
  start: number
  end: number
  query: string
  entity: VoiceDisambiguationEntity
}

function buildCatalog(context: VoiceDisambiguationContext): CatalogEntry[] {
  const entries: CatalogEntry[] = []
  for (const m of context.members ?? []) {
    const name = m.name.trim()
    if (name.length < 2) continue
    entries.push({
      kind: 'member',
      id: m.memberId,
      name,
      subtitle: [m.tier, m.accountId === null ? '未绑账号' : ''].filter(Boolean).join(' · ') || undefined,
      isHan: HAN_RE.test(name),
      pinyin: toPinyin(name),
      lower: name.toLowerCase(),
    })
  }
  for (const e of context.employees ?? []) {
    const name = e.name.trim()
    if (name.length < 2) continue
    entries.push({
      kind: 'employee',
      id: e.employeeId,
      name,
      subtitle: e.role || undefined,
      isHan: HAN_RE.test(name),
      pinyin: toPinyin(name),
      lower: name.toLowerCase(),
    })
  }
  for (const s of context.services ?? []) {
    const name = s.name.trim()
    if (name.length < 2) continue
    entries.push({
      kind: 'service',
      id: s.serviceId,
      name,
      subtitle: s.nameEn || undefined,
      isHan: HAN_RE.test(name),
      pinyin: toPinyin(name),
      lower: name.toLowerCase(),
    })
  }
  return entries
}

function isPureHan(text: string): boolean {
  if (!text) return false
  for (const ch of text) {
    if (!HAN_RE.test(ch)) return false
  }
  return true
}

function findEntityMatches(transcript: string, catalog: readonly CatalogEntry[]): SpanMatch[] {
  const matches: SpanMatch[] = []
  const lowerTranscript = transcript.toLowerCase()

  for (const entry of catalog) {
    if (entry.isHan) {
      const targetLen = entry.name.length
      if (targetLen < 2 || targetLen > transcript.length) continue
      const targetChars = Array.from(entry.name)
      const targetPinyins = targetChars.map(charToPinyin)

      for (let i = 0; i <= transcript.length - targetLen; i++) {
        const window = transcript.slice(i, i + targetLen)
        if (!isPureHan(window)) continue
        if (BOUNDARY_STOP_WORDS.has(window)) continue

        if (window === entry.name) {
          matches.push({
            start: i,
            end: i + targetLen,
            query: window,
            entity: {
              kind: entry.kind,
              id: entry.id,
              name: entry.name,
              subtitle: entry.subtitle,
              matchReason: 'exact',
              score: 1,
            },
          })
          continue
        }

        const windowChars = Array.from(window)
        if (windowChars.some((ch) => PARTICLE_CHARS.has(ch))) continue

        const windowPinyins = windowChars.map(charToPinyin)
        const allMapped = windowChars.every((ch) => PINYIN_BY_CHAR.has(ch)) &&
          targetChars.every((ch) => PINYIN_BY_CHAR.has(ch))
        const windowPinyin = windowPinyins.join('')

        if (allMapped && windowPinyin === entry.pinyin) {
          matches.push({
            start: i,
            end: i + targetLen,
            query: window,
            entity: {
              kind: entry.kind,
              id: entry.id,
              name: entry.name,
              subtitle: entry.subtitle,
              matchReason: 'homophone',
              score: 0.92,
            },
          })
          continue
        }

        const charDist = editDistance(window, entry.name)
        if (charDist === 1) {
          const sameFirst = windowChars[0] === targetChars[0] || (allMapped && windowPinyins[0] === targetPinyins[0])
          const pinyinDist = allMapped ? editDistance(windowPinyin, entry.pinyin) : 99
          if (sameFirst && (targetLen >= 3 || pinyinDist <= 1)) {
            matches.push({
              start: i,
              end: i + targetLen,
              query: window,
              entity: {
                kind: entry.kind,
                id: entry.id,
                name: entry.name,
                subtitle: entry.subtitle,
                matchReason: 'fuzzy',
                score: 0.78,
              },
            })
          }
        }
      }
    } else {
      const exactIdx = lowerTranscript.indexOf(entry.lower)
      if (exactIdx >= 0) {
        const before = exactIdx > 0 ? lowerTranscript[exactIdx - 1]! : ' '
        const after = exactIdx + entry.lower.length < lowerTranscript.length ? lowerTranscript[exactIdx + entry.lower.length]! : ' '
        if (!/[a-z0-9]/i.test(before) && !/[a-z0-9]/i.test(after)) {
          matches.push({
            start: exactIdx,
            end: exactIdx + entry.lower.length,
            query: transcript.slice(exactIdx, exactIdx + entry.lower.length),
            entity: {
              kind: entry.kind,
              id: entry.id,
              name: entry.name,
              subtitle: entry.subtitle,
              matchReason: 'exact',
              score: 1,
            },
          })
          continue
        }
      }

      if (entry.lower.length >= 3 && !entry.lower.includes(' ')) {
        const tokenRe = /[A-Za-z][A-Za-z0-9_-]{2,}/g
        let m: RegExpExecArray | null
        while ((m = tokenRe.exec(transcript)) !== null) {
          const token = m[0]!
          const dist = editDistance(token.toLowerCase(), entry.lower)
          if (dist === 1) {
            matches.push({
              start: m.index,
              end: m.index + token.length,
              query: token,
              entity: {
                kind: entry.kind,
                id: entry.id,
                name: entry.name,
                subtitle: entry.subtitle,
                matchReason: 'fuzzy',
                score: 0.8,
              },
            })
          }
        }
      }
    }
  }

  return matches
}

function slotsForChinesePeriod(day: string, period: string): string[] {
  if (/^(清晨|早上|早晨|上午)$/.test(period)) {
    return [`${day} 09:30`, `${day} 10:30`, `${day} 11:30`]
  }
  if (period === '中午') {
    return [`${day} 12:00`, `${day} 13:00`]
  }
  if (period === '下午') {
    return [`${day} 14:00`, `${day} 15:30`, `${day} 17:00`]
  }
  return [`${day} 18:30`, `${day} 19:30`, `${day} 20:30`]
}

function hasExplicitClockAfter(text: string, endIndex: number): boolean {
  const tail = text.slice(endIndex, endIndex + 12)
  return /^\s*(?:\d{1,2}\s*[:：点时]|[一二两三四五六七八九十]{1,3}\s*点|at\s+\d{1,2})/i.test(tail)
}

function detectDateDisambiguations(transcript: string): DateDisambiguation[] {
  const out: DateDisambiguation[] = []
  const coveredRanges: Array<[number, number]> = []

  const zhDayPeriodRe = /(今天|今日|明天|明日|后天|大后天|本周[一二三四五六日天]|下周[一二三四五六日天]|这周[一二三四五六日天]|周末)(清晨|早上|早晨|上午|中午|下午|傍晚|晚上|晚间)/g
  let match: RegExpExecArray | null
  while ((match = zhDayPeriodRe.exec(transcript)) !== null) {
    const start = match.index
    const end = start + match[0]!.length
    coveredRanges.push([start, end])
    if (hasExplicitClockAfter(transcript, end)) continue
    out.push({
      phrase: match[0]!,
      slots: slotsForChinesePeriod(match[1]!, match[2]!),
    })
  }

  const overlapsCovered = (start: number, end: number) =>
    coveredRanges.some(([cs, ce]) => start < ce && end > cs)

  const zhPeriodOnlyRe = /(上午|下午|晚上|傍晚)/g
  while ((match = zhPeriodOnlyRe.exec(transcript)) !== null) {
    const start = match.index
    const end = start + match[0]!.length
    if (overlapsCovered(start, end)) continue
    coveredRanges.push([start, end])
    if (hasExplicitClockAfter(transcript, end)) continue
    out.push({
      phrase: match[0]!,
      slots: slotsForChinesePeriod('今天', match[1]!),
    })
  }

  const enDayPeriodRe = /\b(today|tomorrow|next\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))\s+(morning|afternoon|evening)\b/gi
  while ((match = enDayPeriodRe.exec(transcript)) !== null) {
    const start = match.index
    const end = start + match[0]!.length
    if (overlapsCovered(start, end)) continue
    coveredRanges.push([start, end])
    if (hasExplicitClockAfter(transcript, end)) continue
    const rawDay = match[1]!
    const dayLabel = rawDay.charAt(0).toUpperCase() + rawDay.slice(1).toLowerCase()
    const period = match[2]!.toLowerCase()
    const slots =
      period === 'morning'
        ? [`${dayLabel} 09:30`, `${dayLabel} 10:30`, `${dayLabel} 11:30`]
        : period === 'afternoon'
          ? [`${dayLabel} 14:00`, `${dayLabel} 15:30`, `${dayLabel} 17:00`]
          : [`${dayLabel} 18:30`, `${dayLabel} 19:30`, `${dayLabel} 20:30`]
    out.push({ phrase: match[0]!, slots })
  }

  if (out.length === 0 && /(?:预约|排课|排班|改约|约课|book|schedule)/i.test(transcript)) {
    const bareDayRe = /(明天|明日|后天|下周[一二三四五六日天]|周末)/g
    while ((match = bareDayRe.exec(transcript)) !== null) {
      const start = match.index
      const end = start + match[0]!.length
      if (overlapsCovered(start, end) || hasExplicitClockAfter(transcript, end)) continue
      out.push({
        phrase: match[0]!,
        slots: [`${match[1]!} 10:00`, `${match[1]!} 14:00`, `${match[1]!} 16:30`],
      })
    }
  }

  return out
}

export function disambiguateVoiceIntent(
  transcript: string,
  context: VoiceDisambiguationContext,
): VoiceDisambiguationResult {
  const clean = transcript.trim()
  if (!clean) {
    return {
      transcript: clean,
      ambiguous: false,
      entityDisambiguations: [],
      dateDisambiguations: [],
      resolvedEntities: [],
    }
  }

  const catalog = buildCatalog(context)
  const rawMatches = findEntityMatches(clean, catalog)

  const sorted = [...rawMatches].sort((a, b) => a.start - b.start || b.end - a.end || b.entity.score - a.entity.score)
  const groups: Array<{ start: number; end: number; query: string; candidates: Map<string, VoiceDisambiguationEntity> }> = []

  for (const item of sorted) {
    const existing = groups.find((g) => item.start < g.end && item.end > g.start)
    if (existing) {
      const key = `${item.entity.kind}:${item.entity.id}`
      const prev = existing.candidates.get(key)
      if (!prev || item.entity.score > prev.score) {
        existing.candidates.set(key, item.entity)
      }
      if (item.end - item.start > existing.end - existing.start) {
        existing.start = item.start
        existing.end = item.end
        existing.query = item.query
      }
    } else {
      const map = new Map<string, VoiceDisambiguationEntity>()
      map.set(`${item.entity.kind}:${item.entity.id}`, item.entity)
      groups.push({ start: item.start, end: item.end, query: item.query, candidates: map })
    }
  }

  const entityDisambiguations: EntityDisambiguation[] = []
  const resolvedEntities: VoiceDisambiguationEntity[] = []

  for (const group of groups) {
    const ranked = Array.from(group.candidates.values()).sort(
      (a, b) => b.score - a.score || a.id.localeCompare(b.id),
    )
    if (ranked.length >= 2) {
      const kinds = new Set(ranked.map((item) => item.kind))
      entityDisambiguations.push({
        query: group.query,
        kind: kinds.size === 1 ? ranked[0]!.kind : 'mixed',
        candidates: ranked,
      })
    } else if (ranked.length === 1) {
      resolvedEntities.push(ranked[0]!)
    }
  }

  const dateDisambiguations = detectDateDisambiguations(clean)

  return {
    transcript: clean,
    ambiguous: entityDisambiguations.length > 0 || dateDisambiguations.length > 0,
    entityDisambiguations,
    dateDisambiguations,
    resolvedEntities,
  }
}

export function applyVoiceDisambiguation(
  transcript: string,
  choices: {
    entities?: Record<string, VoiceDisambiguationEntity>
    dates?: Record<string, string>
  },
): { text: string; selectedEntities: VoiceDisambiguationEntity[] } {
  let rewritten = transcript
  const selectedEntities: VoiceDisambiguationEntity[] = []

  if (choices.entities) {
    for (const [query, chosen] of Object.entries(choices.entities)) {
      if (!query || !chosen) continue
      selectedEntities.push(chosen)
      rewritten = rewritten.replace(query, chosen.name)
    }
  }

  if (choices.dates) {
    for (const [phrase, slot] of Object.entries(choices.dates)) {
      if (!phrase || !slot) continue
      rewritten = rewritten.replace(phrase, slot)
    }
  }

  return { text: rewritten.trim(), selectedEntities }
}

export type PrivacySpokenSummaryOptions = {
  maskPii?: boolean
  maxLength?: number
}

export function buildPrivacySpokenSummary(
  text: string,
  options: PrivacySpokenSummaryOptions = {},
): string {
  const maskPii = options.maskPii !== false
  const maxLength = Math.max(20, options.maxLength ?? 160)

  let clean = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/\|?[\s:-]+\|[\s|:-]*/g, ' ')
    .replace(/\|/g, ' ')

  if (maskPii) {
    // Redact internal IDs, emails, and Chinese phone/ID numbers before stripping underscore emphasis.
    clean = clean
      .replace(/\b(?:mem|apr|appr|emp|rec|rule|vba|nonce|tok|usr|rcpt)[_-][A-Za-z0-9_-]{3,}\b/gi, '[编号已脱敏]')
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[编号已脱敏]')
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[邮箱已脱敏]')
      .replace(/(?<!\d)\d{6}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g, '[证件已脱敏]')
      .replace(/(?<!\d)(1[3-9]\d)[\s-]?\d{4}[\s-]?(\d{4})(?!\d)/g, '$1****$2')
  }

  clean = clean
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, '$1')
    .replace(/(?<!\w)_([^_]+)_(?!\w)/g, '$1')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (clean.length <= maxLength) return clean
  return `${clean.slice(0, maxLength - 1).trimEnd()}…`
}

// Track active on-device NeuTTS audio playback so cancelling privacy speech stops cleanly without touching OS TTS.
let activePrivacyAudio: HTMLAudioElement | null = null
let activePrivacyAudioUrl: string | null = null
let activePrivacyController: AbortController | null = null

export function speakPrivacySummaryLocally(text: string, lang = 'zh-CN'): string {
  const summary = buildPrivacySpokenSummary(text, { maskPii: true })
  if (!summary || typeof window === 'undefined') return summary
  stopPrivacySpeechLocally()
  const controller = new AbortController()
  activePrivacyController = controller
  const language: 'zh' | 'en' = lang.toLowerCase().startsWith('en') ? 'en' : 'zh'
  void synthesizeOnDevice({
    text: summary,
    language,
    format: 'wav',
    signal: controller.signal,
  })
    .then((result) => {
      if (controller.signal.aborted || activePrivacyController !== controller) return
      if (!result.ok || result.engine !== 'neutts-local' || !result.audioBase64) return
      if (typeof Audio !== 'function' || typeof URL.createObjectURL !== 'function') return
      const binary = atob(result.audioBase64)
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
      const blob = new Blob([bytes], { type: result.mime || 'audio/wav' })
      const url = URL.createObjectURL(blob)
      const audio = new Audio(url)
      activePrivacyAudio = audio
      activePrivacyAudioUrl = url
      const cleanup = () => {
        if (activePrivacyAudio === audio) activePrivacyAudio = null
        if (activePrivacyAudioUrl === url) {
          URL.revokeObjectURL(url)
          activePrivacyAudioUrl = null
        }
      }
      audio.onended = cleanup
      audio.onerror = cleanup
      void audio.play().catch(cleanup)
    })
    .catch(() => {
      if (activePrivacyController === controller) activePrivacyController = null
    })
  return summary
}

export function stopPrivacySpeechLocally(): void {
  activePrivacyController?.abort()
  activePrivacyController = null
  if (activePrivacyAudio) {
    try {
      activePrivacyAudio.onended = null
      activePrivacyAudio.onerror = null
      activePrivacyAudio.pause()
      activePrivacyAudio.removeAttribute('src')
    } catch {
    }
    activePrivacyAudio = null
  }
  if (activePrivacyAudioUrl) {
    try {
      URL.revokeObjectURL(activePrivacyAudioUrl)
    } catch {
    }
    activePrivacyAudioUrl = null
  }
}
