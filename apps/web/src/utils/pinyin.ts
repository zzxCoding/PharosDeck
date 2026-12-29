/**
 * 零依赖离线中文拼音与首字母匹配引擎。
 * 基于浏览器与 Node 内置 ICU `zh-Hans-CN` 拼音排序规则实现全量常用汉字覆盖，
 * 并补充技术/运维高频多音字映射，支持全拼、首字母与混合前缀匹配。
 */

const CJK_RE = /[\u4e00-\u9fff]/;

const collator = new Intl.Collator('zh-Hans-CN', { sensitivity: 'base' });

// 按标准普通话音节整理的特征边界字（启动时按当前运行环境的 ICU 排序规则校验排序，保证二分稳定）
const RAW_SYLLABLE_BOUNDARIES: ReadonlyArray<readonly [string, string]> = [
  ['吖', 'a'], ['哀', 'ai'], ['安', 'an'], ['肮', 'ang'], ['凹', 'ao'],
  ['八', 'ba'], ['白', 'bai'], ['班', 'ban'], ['邦', 'bang'], ['包', 'bao'],
  ['卑', 'bei'], ['奔', 'ben'], ['崩', 'beng'], ['逼', 'bi'], ['边', 'bian'],
  ['标', 'biao'], ['憋', 'bie'], ['宾', 'bin'], ['冰', 'bing'], ['拨', 'bo'], ['不', 'bu'],
  ['擦', 'ca'], ['猜', 'cai'], ['餐', 'can'], ['苍', 'cang'], ['操', 'cao'],
  ['册', 'ce'], ['岑', 'cen'], ['曾', 'ceng'], ['叉', 'cha'], ['拆', 'chai'],
  ['搀', 'chan'], ['昌', 'chang'], ['抄', 'chao'], ['车', 'che'], ['尘', 'chen'],
  ['称', 'cheng'], ['吃', 'chi'], ['充', 'chong'], ['抽', 'chou'], ['出', 'chu'],
  ['揣', 'chuai'], ['川', 'chuan'], ['窗', 'chuang'], ['吹', 'chui'], ['春', 'chun'],
  ['戳', 'chuo'], ['疵', 'ci'], ['从', 'cong'], ['凑', 'cou'], ['粗', 'cu'],
  ['窜', 'cuan'], ['崔', 'cui'], ['村', 'cun'], ['搓', 'cuo'],
  ['搭', 'da'], ['呆', 'dai'], ['丹', 'dan'], ['当', 'dang'], ['刀', 'dao'],
  ['得', 'de'], ['灯', 'deng'], ['低', 'di'], ['颠', 'dian'], ['刁', 'diao'],
  ['爹', 'die'], ['丁', 'ding'], ['丢', 'diu'], ['东', 'dong'], ['兜', 'dou'],
  ['督', 'du'], ['端', 'duan'], ['堆', 'dui'], ['敦', 'dun'], ['多', 'duo'],
  ['妸', 'e'], ['恩', 'en'], ['儿', 'er'],
  ['发', 'fa'], ['帆', 'fan'], ['方', 'fang'], ['飞', 'fei'], ['分', 'fen'],
  ['风', 'feng'], ['坲', 'fo'], ['缶', 'fou'], ['夫', 'fu'],
  ['嘎', 'ga'], ['该', 'gai'], ['干', 'gan'], ['冈', 'gang'], ['高', 'gao'],
  ['哥', 'ge'], ['给', 'gei'], ['根', 'gen'], ['更', 'geng'], ['工', 'gong'],
  ['勾', 'gou'], ['姑', 'gu'], ['瓜', 'gua'], ['乖', 'guai'], ['关', 'guan'],
  ['光', 'guang'], ['归', 'gui'], ['滚', 'gun'], ['锅', 'guo'],
  ['哈', 'ha'], ['孩', 'hai'], ['酣', 'han'], ['夯', 'hang'], ['蒿', 'hao'],
  ['呵', 'he'], ['黑', 'hei'], ['痕', 'hen'], ['亨', 'heng'], ['轰', 'hong'],
  ['侯', 'hou'], ['乎', 'hu'], ['花', 'hua'], ['怀', 'huai'], ['欢', 'huan'],
  ['荒', 'huang'], ['灰', 'hui'], ['昏', 'hun'], ['豁', 'huo'],
  ['击', 'ji'], ['加', 'jia'], ['尖', 'jian'], ['江', 'jiang'], ['交', 'jiao'],
  ['阶', 'jie'], ['巾', 'jin'], ['京', 'jing'], ['炯', 'jiong'], ['纠', 'jiu'],
  ['居', 'ju'], ['捐', 'juan'], ['撅', 'jue'], ['军', 'jun'],
  ['咖', 'ka'], ['开', 'kai'], ['刊', 'kan'], ['康', 'kang'], ['考', 'kao'],
  ['科', 'ke'], ['肯', 'ken'], ['坑', 'keng'], ['空', 'kong'], ['抠', 'kou'],
  ['枯', 'ku'], ['夸', 'kua'], ['块', 'kuai'], ['宽', 'kuan'], ['匡', 'kuang'],
  ['亏', 'kui'], ['昆', 'kun'], ['扩', 'kuo'],
  ['垃', 'la'], ['来', 'lai'], ['兰', 'lan'], ['郎', 'lang'], ['捞', 'lao'],
  ['勒', 'le'], ['雷', 'lei'], ['棱', 'leng'], ['哩', 'li'], ['俩', 'lia'],
  ['连', 'lian'], ['良', 'liang'], ['撩', 'liao'], ['列', 'lie'], ['林', 'lin'],
  ['伶', 'ling'], ['溜', 'liu'], ['龙', 'long'], ['楼', 'lou'], ['卢', 'lu'],
  ['驴', 'lv'], ['挛', 'luan'], ['掠', 'lue'], ['抡', 'lun'], ['罗', 'luo'],
  ['妈', 'ma'], ['埋', 'mai'], ['蛮', 'man'], ['忙', 'mang'], ['猫', 'mao'],
  ['么', 'me'], ['没', 'mei'], ['门', 'men'], ['萌', 'meng'], ['咪', 'mi'],
  ['棉', 'mian'], ['苗', 'miao'], ['灭', 'mie'], ['民', 'min'], ['名', 'ming'],
  ['谬', 'miu'], ['摸', 'mo'], ['谋', 'mou'], ['母', 'mu'],
  ['拿', 'na'], ['乃', 'nai'], ['男', 'nan'], ['囊', 'nang'], ['挠', 'nao'],
  ['呢', 'ne'], ['内', 'nei'], ['嫩', 'nen'], ['能', 'neng'], ['妮', 'ni'],
  ['年', 'nian'], ['娘', 'niang'], ['鸟', 'niao'], ['捏', 'nie'], ['您', 'nin'],
  ['宁', 'ning'], ['牛', 'niu'], ['农', 'nong'], ['奴', 'nu'], ['女', 'nv'],
  ['暖', 'nuan'], ['虐', 'nue'], ['挪', 'nuo'],
  ['哦', 'o'], ['欧', 'ou'],
  ['啪', 'pa'], ['拍', 'pai'], ['攀', 'pan'], ['庞', 'pang'], ['抛', 'pao'],
  ['胚', 'pei'], ['喷', 'pen'], ['烹', 'peng'], ['批', 'pi'], ['偏', 'pian'],
  ['飘', 'piao'], ['撇', 'pie'], ['拼', 'pin'], ['平', 'ping'], ['坡', 'po'],
  ['剖', 'pou'], ['扑', 'pu'],
  ['七', 'qi'], ['掐', 'qia'], ['千', 'qian'], ['枪', 'qiang'], ['敲', 'qiao'],
  ['切', 'qie'], ['亲', 'qin'], ['青', 'qing'], ['穷', 'qiong'], ['丘', 'qiu'],
  ['区', 'qu'], ['圈', 'quan'], ['缺', 'que'], ['群', 'qun'],
  ['然', 'ran'], ['瓤', 'rang'], ['饶', 'rao'], ['惹', 're'], ['人', 'ren'],
  ['扔', 'reng'], ['日', 'ri'], ['容', 'rong'], ['揉', 'rou'], ['如', 'ru'],
  ['软', 'ruan'], ['蕊', 'rui'], ['闰', 'run'], ['若', 'ruo'],
  ['撒', 'sa'], ['腮', 'sai'], ['三', 'san'], ['桑', 'sang'], ['骚', 'sao'],
  ['色', 'se'], ['森', 'sen'], ['僧', 'seng'], ['杀', 'sha'], ['筛', 'shai'],
  ['山', 'shan'], ['伤', 'shang'], ['稍', 'shao'], ['奢', 'she'], ['申', 'shen'],
  ['升', 'sheng'], ['尸', 'shi'], ['收', 'shou'], ['书', 'shu'], ['刷', 'shua'],
  ['衰', 'shuai'], ['栓', 'shuan'], ['双', 'shuang'], ['水', 'shui'], ['吮', 'shun'],
  ['说', 'shuo'], ['丝', 'si'], ['松', 'song'], ['搜', 'sou'], ['苏', 'su'],
  ['酸', 'suan'], ['虽', 'sui'], ['孙', 'sun'], ['缩', 'suo'],
  ['塌', 'ta'], ['胎', 'tai'], ['坍', 'tan'], ['汤', 'tang'], ['掏', 'tao'],
  ['特', 'te'], ['腾', 'teng'], ['梯', 'ti'], ['天', 'tian'], ['挑', 'tiao'],
  ['贴', 'tie'], ['厅', 'ting'], ['通', 'tong'], ['偷', 'tou'], ['凸', 'tu'],
  ['湍', 'tuan'], ['推', 'tui'], ['吞', 'tun'], ['托', 'tuo'],
  ['挖', 'wa'], ['歪', 'wai'], ['弯', 'wan'], ['汪', 'wang'], ['危', 'wei'],
  ['温', 'wen'], ['翁', 'weng'], ['窝', 'wo'], ['乌', 'wu'],
  ['昔', 'xi'], ['瞎', 'xia'], ['仙', 'xian'], ['乡', 'xiang'], ['消', 'xiao'],
  ['些', 'xie'], ['心', 'xin'], ['星', 'xing'], ['兄', 'xiong'], ['休', 'xiu'],
  ['虚', 'xu'], ['宣', 'xuan'], ['薛', 'xue'], ['勋', 'xun'],
  ['丫', 'ya'], ['烟', 'yan'], ['央', 'yang'], ['腰', 'yao'], ['耶', 'ye'],
  ['一', 'yi'], ['因', 'yin'], ['英', 'ying'], ['哟', 'yo'], ['拥', 'yong'],
  ['优', 'you'], ['迂', 'yu'], ['冤', 'yuan'], ['约', 'yue'], ['晕', 'yun'],
  ['匝', 'za'], ['栽', 'zai'], ['咱', 'zan'], ['赃', 'zang'], ['遭', 'zao'],
  ['则', 'ze'], ['贼', 'zei'], ['怎', 'zen'], ['增', 'zeng'], ['渣', 'zha'],
  ['摘', 'zhai'], ['沾', 'zhan'], ['张', 'zhang'], ['招', 'zhao'], ['遮', 'zhe'],
  ['珍', 'zhen'], ['争', 'zheng'], ['之', 'zhi'], ['中', 'zhong'], ['舟', 'zhou'],
  ['朱', 'zhu'], ['抓', 'zhua'], ['拽', 'zhuai'], ['专', 'zhuan'], ['装', 'zhuang'],
  ['追', 'zhui'], ['准', 'zhun'], ['卓', 'zhuo'], ['资', 'zi'], ['宗', 'zong'],
  ['邹', 'zou'], ['租', 'zu'], ['钻', 'zuan'], ['嘴', 'zui'], ['尊', 'zun'], ['作', 'zuo'],
];

const SYLLABLE_BOUNDARIES: Array<readonly [string, string]> = [...RAW_SYLLABLE_BOUNDARIES].sort(
  (a, b) => collator.compare(a[0], b[0]),
);

// 研发与内网运维高频多音字/易偏字精确读音映射
const POLYPHONE_MAP: Record<string, readonly string[]> = {
  重: ['chong', 'zhong'],
  行: ['hang', 'xing'],
  长: ['chang', 'zhang'],
  调: ['diao', 'tiao'],
  查: ['cha'],
  单: ['dan'],
  数: ['shu'],
  传: ['chuan'],
  藏: ['cang', 'zang'],
  率: ['lv', 'shuai'],
  系: ['xi', 'ji'],
  解: ['jie'],
  秘: ['mi'],
  还: ['huan', 'hai'],
  给: ['gei'],
  校: ['xiao', 'jiao'],
  参: ['can', 'cen'],
  都: ['du', 'dou'],
  否: ['fou'],
  谁: ['shui', 'shei'],
  绿: ['lv'],
  略: ['lue'],
  女: ['nv'],
  乐: ['le', 'yue'],
  降: ['jiang', 'xiang'],
  差: ['cha'],
  卡: ['ka', 'qia'],
  模: ['mo', 'mu'],
  藏品: ['cang'],
  省: ['sheng'],
  划: ['hua'],
  强: ['qiang'],
  佛: ['fo'],
  称: ['cheng'],
  便: ['bian'],
  区: ['qu'],
  切: ['qie'],
};

const charPinyinCache = new Map<string, readonly string[]>();

export function getCharPinyins(ch: string): readonly string[] {
  const cached = charPinyinCache.get(ch);
  if (cached) return cached;

  const override = POLYPHONE_MAP[ch];
  if (override) {
    charPinyinCache.set(ch, override);
    return override;
  }

  if (!CJK_RE.test(ch)) {
    const out = [ch.toLowerCase()];
    charPinyinCache.set(ch, out);
    return out;
  }

  let lo = 0;
  let hi = SYLLABLE_BOUNDARIES.length - 1;
  let matched = '';
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const cmp = collator.compare(ch, SYLLABLE_BOUNDARIES[mid]![0]);
    if (cmp >= 0) {
      matched = SYLLABLE_BOUNDARIES[mid]![1];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const out = matched ? [matched] : [ch];
  charPinyinCache.set(ch, out);
  return out;
}

export interface TextSearchIndex {
  rawLower: string;
  fullVariants: string[];
  initialVariants: string[];
  syllablePrefixes: string[];
}

const textIndexCache = new Map<string, TextSearchIndex>();
const MAX_CACHE_SIZE = 3000;

export function buildTextSearchIndex(text: string): TextSearchIndex {
  const cached = textIndexCache.get(text);
  if (cached) return cached;

  const rawLower = text.trim().toLowerCase();
  const hasCjk = CJK_RE.test(rawLower);
  if (!hasCjk) {
    const simple: TextSearchIndex = {
      rawLower,
      fullVariants: [rawLower],
      initialVariants: [rawLower],
      syllablePrefixes: [rawLower],
    };
    if (textIndexCache.size >= MAX_CACHE_SIZE) textIndexCache.clear();
    textIndexCache.set(text, simple);
    return simple;
  }

  // 生成最多 4 组全拼与首字母组合（覆盖多音字）
  let fullAcc: string[] = [''];
  let initAcc: string[] = [''];
  const primarySyllables: string[] = [];

  for (const ch of rawLower) {
    if (CJK_RE.test(ch)) {
      const pys = getCharPinyins(ch);
      primarySyllables.push(pys[0] ?? ch);
      if (pys.length === 1) {
        const p = pys[0]!;
        const ini = p[0] ?? '';
        fullAcc = fullAcc.map((s) => s + p);
        initAcc = initAcc.map((s) => s + ini);
      } else {
        const nextFull: string[] = [];
        const nextInit: string[] = [];
        for (const p of pys) {
          const ini = p[0] ?? '';
          for (const prev of fullAcc) {
            if (nextFull.length < 4) nextFull.push(prev + p);
          }
          for (const prev of initAcc) {
            if (nextInit.length < 4) nextInit.push(prev + ini);
          }
        }
        fullAcc = nextFull;
        initAcc = nextInit;
      }
    } else if (/[a-z0-9]/.test(ch)) {
      primarySyllables.push(ch);
      fullAcc = fullAcc.map((s) => s + ch);
      initAcc = initAcc.map((s) => s + ch);
    }
  }

  // 构建以每个音节开头的后缀串，支持从词中某个字开始匹配拼音（如 "zhongxin" 命中 "订单中心"）
  const syllablePrefixes: string[] = [];
  for (let i = 0; i < primarySyllables.length; i++) {
    syllablePrefixes.push(primarySyllables.slice(i).join(''));
  }

  const index: TextSearchIndex = {
    rawLower,
    fullVariants: Array.from(new Set(fullAcc)),
    initialVariants: Array.from(new Set(initAcc)),
    syllablePrefixes,
  };
  if (textIndexCache.size >= MAX_CACHE_SIZE) textIndexCache.clear();
  textIndexCache.set(text, index);
  return index;
}

/**
 * 计算单个查询词对目标文本的匹配得分（0 表示不命中，越高越相关）。
 */
export function scoreTextMatch(text: string, rawTerm: string): number {
  const term = rawTerm.trim().toLowerCase();
  if (!term || !text.trim()) return 0;

  const idx = buildTextSearchIndex(text);
  if (idx.rawLower === term) return 120;
  if (idx.rawLower.startsWith(term)) return 104;
  if (idx.rawLower.includes(term)) return 86;

  // 纯字母或字母数字查询进一步尝试拼音全拼、首字母与音节对齐前缀
  if (/^[a-z0-9]+$/.test(term)) {
    for (const ini of idx.initialVariants) {
      if (ini === term) return 98;
    }
    for (const full of idx.fullVariants) {
      if (full === term) return 96;
    }
    for (const ini of idx.initialVariants) {
      if (ini.startsWith(term)) return 82;
    }
    for (const full of idx.fullVariants) {
      if (full.startsWith(term)) return 78;
    }
    for (const sp of idx.syllablePrefixes) {
      if (sp.startsWith(term)) return 68;
    }
    for (const ini of idx.initialVariants) {
      if (ini.includes(term)) return 56;
    }
    for (const full of idx.fullVariants) {
      if (full.includes(term)) return 46;
    }
  }

  return 0;
}
