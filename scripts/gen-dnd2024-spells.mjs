#!/usr/bin/env node
/**
 * 生成 D&D 2024（PHB24 / 不全书）法术机制数据与各职业法术位表。
 *
 * 数据源（唯一权威）：00.development/refs/DND5e_chm_full/玩家手册2024/
 *   - 法术详述/{0环..九环}.htm  （GBK 编码，391 条法术）
 *   - 角色职业/{职业}/{职业}.htm （GBK 编码，含每环法术位表）
 *
 * 只抽取机制字段：绝不把规则书效应正文写入产物。
 * 用法：node scripts/gen-dnd2024-spells.mjs
 *
 * 产物（examples/ 入库，data/ 为运行时副本）：
 *   examples/dnd2024/spells/mechanics.json
 *   examples/dnd2024/spell-slots.json
 *   data/dnd2024/spells/mechanics.json
 *   data/dnd2024/spell-slots.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REF_DIR = path.join(ROOT, '00.development/refs/DND5e_chm_full/玩家手册2024');
const SPELL_DIR = path.join(REF_DIR, '法术详述');
const CLASS_DIR = path.join(REF_DIR, '角色职业');

const MECHANICS_REL = 'examples/dnd2024/spells/mechanics.json';
const SLOTS_REL = 'examples/dnd2024/spell-slots.json';
const RUNTIME_COPIES = [
  ['examples/dnd2024/spells/mechanics.json', 'data/dnd2024/spells/mechanics.json'],
  ['examples/dnd2024/spell-slots.json', 'data/dnd2024/spell-slots.json'],
];

/** 环阶来自所在文件，不靠 meta 里的「戏法 / X环」字样。 */
const LEVEL_FILES = [
  ['0环.htm', 0],
  ['一环.htm', 1],
  ['二环.htm', 2],
  ['三环.htm', 3],
  ['四环.htm', 4],
  ['五环.htm', 5],
  ['六环.htm', 6],
  ['七环.htm', 7],
  ['八环.htm', 8],
  ['九环.htm', 9],
];

const SCHOOLS = new Set(['塑能', '防护', '死灵', '幻术', '变化', '惑控', '预言', '咒法']);

/**
 * 职业名 → 职业 id。**只收本库收录的职业**：法师/术士/吟游诗人/德鲁伊/圣武士，
 * 以及 M25 补的牧师（LMoP 官方卡需要）。游荡者本体不施法（诡术师子职才是施法者，
 * 子职数据不在本轮范围），所以它不在这张表里；游侠/魔契师/奇械师仍未收录。
 */
const CLASS_MAP = new Map([
  ['吟游诗人', 'bard'],
  ['牧师', 'cleric'],
  ['德鲁伊', 'druid'],
  ['圣武士', 'paladin'],
  ['术士', 'sorcerer'],
  ['法师', 'wizard'],
]);

/** 有「每环法术位」表的职业（游荡者没有，它是诡术师子职才施法）。 */
const SLOT_CLASSES = [
  ['bard', '吟游诗人'],
  ['cleric', '牧师'],
  ['druid', '德鲁伊'],
  ['paladin', '圣武士'],
  ['sorcerer', '术士'],
  ['wizard', '法师'],
];

const ABILITY_MAP = new Map([
  ['力量', 'str'],
  ['敏捷', 'dex'],
  ['体质', 'con'],
  ['智力', 'int'],
  ['感知', 'wis'],
  ['魅力', 'cha'],
]);

const DAMAGE_TYPES = new Map([
  ['强酸', 'acid'],
  ['寒冷', 'cold'],
  ['火焰', 'fire'],
  ['力场', 'force'],
  ['闪电', 'lightning'],
  ['黯蚀', 'necrotic'],
  ['暗蚀', 'necrotic'],
  ['毒素', 'poison'],
  ['心灵', 'psychic'],
  ['光耀', 'radiant'],
  ['雷鸣', 'thunder'],
  ['钝击', 'bludgeoning'],
  ['穿刺', 'piercing'],
  ['斩击', 'slashing'],
  ['挥砍', 'slashing'],
]);
const DAMAGE_TYPE_ALT = [...DAMAGE_TYPES.keys()].join('|');

/** 人工核对过（对照原文逐条确认）的法术；其余一律 reviewed:false。 */
const REVIEWED = new Set([
  'Acid Splash',
  'Burning Hands',
  'Charm Person',
  'Cure Wounds',
  'Detect Magic',
  'Fire Bolt',
  'Fireball',
  'Healing Word',
  'Lightning Bolt',
  'Magic Missile',
  'Mage Armor',
  'Misty Step',
  'Shield',
  'Sleep',
  'Thunderwave',
  'Wall of Fire',
]);

// ---------------------------------------------------------------- 基础工具

function readGbk(file) {
  return new TextDecoder('gbk').decode(fs.readFileSync(file));
}

/** 去标签 + 解码实体 + 折叠空白（保留词间空格，用于标题 / meta）。 */
function cleanText(raw) {
  return raw
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 机制短语：中文正文里的空格是排版噪声，统一去掉，保证产物稳定；顺带削掉句末标点。 */
function phrase(raw) {
  return cleanText(raw)
    .replace(/\s+/g, '')
    .replace(/[。；;]+$/, '');
}

/** 正文：去掉所有空白后用于正则分析（「半径 20 尺」与「半径20尺」等价）。 */
function compact(raw) {
  return cleanText(raw).replace(/\s+/g, '');
}

function cnNumber(token) {
  const CN = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  if (/^\d+$/.test(token)) return Number(token);
  if (token.length === 1) return CN[token];
  if (token.startsWith('十')) return 10 + (CN[token[1]] ?? 0);
  if (token.includes('十')) {
    const [tens, ones] = token.split('十');
    return (CN[tens] ?? 0) * 10 + (ones ? (CN[ones] ?? 0) : 0);
  }
  return undefined;
}

/**
 * 原子写 JSON。
 *
 * **格式必须与 prettier 一致**：这两个文件入库，`pnpm verify` 的 `format:check`
 * 会检查它们；若生成器输出与 prettier 不同，每次重跑生成器都会让门禁变红。
 * 因此这里直接调用仓库自带的 prettier（与 `.prettierrc.json` 同一套配置），
 * 而不是自己拼 `JSON.stringify` 的缩进——后者会把短数组展开成多行。
 */
async function writeJsonAtomic(relPath, data) {
  const file = path.join(ROOT, relPath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const prettier = await import('prettier');
  const config = (await prettier.resolveConfig(file)) ?? {};
  const text = await prettier.format(JSON.stringify(data), { ...config, parser: 'json' });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

// ---------------------------------------------------------------- 单块解析

/** 按 <H4 切块；id 属性在 2024 文件里是空的，不可依赖。 */
function splitBlocks(html) {
  return html.split(/<H4/i).slice(1);
}

function blockTitle(block) {
  const end = block.search(/<\/H4>/i);
  if (end < 0) return '';
  const open = block.indexOf('>');
  if (open < 0 || open > end) return '';
  return cleanText(block.slice(open + 1, end));
}

/** 标题「中文名｜English Name」；分隔符全角竖线，兜底用 /。 */
function splitTitle(title) {
  const bar = title.indexOf('｜');
  if (bar >= 0) {
    return { name: title.slice(0, bar).trim(), enName: title.slice(bar + 1).trim() };
  }
  const m = title.match(/^(.+?)\/([A-Za-z][A-Za-z0-9'’\-.,: ]*)$/);
  if (m) return { name: m[1].trim(), enName: m[2].trim() };
  return null;
}

/** 取 <STRONG>标签：</STRONG> 后面的值（到下一个 <BR> 或 </P> 为止）。 */
function field(block, label) {
  const re = new RegExp(`<STRONG>${label}：</STRONG>([\\s\\S]*?)(?:<BR>|</P>)`, 'i');
  const m = block.match(re);
  return m ? phrase(m[1]) : null;
}

/**
 * 效应正文：从「持续时间」字段那一行之后开始，到第一个 </P> 结束。
 * primary = 该段全部文字（含升环 / 戏法强化小节）；
 * effect  = 去掉升环 / 戏法强化之后的部分（判定攻击、豁免、伤害、区域只看它）。
 */
function splitBody(block) {
  const idx = block.search(/<STRONG>持续时间：<\/STRONG>/i);
  if (idx < 0) return { primary: '', effect: '' };
  const after = block.slice(idx);
  const br = after.search(/<BR>/i);
  if (br < 0) return { primary: '', effect: '' };
  const rest = after.slice(br + 4);
  const close = rest.search(/<\/P>/i);
  const primary = compact(close < 0 ? rest : rest.slice(0, close));
  const effect = primary.split(/升环施法|戏法强化/)[0];
  return { primary, effect };
}

/** meta：`塑能 戏法（…）` 或 `一环 死灵（…）`，学派位置会换。 */
function parseMeta(block) {
  const m = block.match(/<EM>([\s\S]*?)<\/EM>/i);
  if (!m) return null;
  const text = cleanText(m[1]);
  const paren = text.indexOf('（');
  const head = (paren >= 0 ? text.slice(0, paren) : text).trim();
  const classText = paren >= 0 ? text.slice(paren + 1).replace(/）.*$/, '') : '';
  const school = head.split(/\s+/).find((token) => SCHOOLS.has(token));
  const classes = [];
  for (const token of classText.split(/[、,，]/)) {
    const id = CLASS_MAP.get(token.trim());
    if (id && !classes.includes(id)) classes.push(id);
  }
  return { school, classes };
}

/**
 * 反应法术的触发条件归一（M24）。
 *
 * 规则书里施法时间为「反应」的法术全库只有 4 条，逐条核对过：
 *   护盾术      → 被攻击命中 / 被当作魔法飞弹的目标（两种触发，取前者的枚举）
 *   羽落术      → 你或 60 尺内可见生物坠落
 *   炼狱叱喝    → 受到 60 尺内可见生物的伤害
 *   法术反制    → 看见 60 尺内生物施法
 *
 * 判据用原文短语的关键词；认不出返回 undefined（不猜），调用方会把它当「无法自动判定」。
 */
function reactionTriggerOf(text) {
  // 顺序按「原文先说什么」排：护盾术原文是「当你被攻击命中**或被**作为魔法飞弹的目标时」，
  // 首要触发是「被攻击命中」，魔法飞弹是附加情形。把魔法飞弹排在前面会判错（实测踩过）。
  if (/攻击命中/.test(text)) return 'hit-by-attack';
  if (/魔法飞弹/.test(text)) return 'targeted-by-magic-missile';
  if (/坠落/.test(text)) return 'falling';
  if (/受到[^。；]{0,20}伤害|受到来自/.test(text)) return 'damaged-by-visible-creature';
  if (/施展[^。；]{0,20}法术|施展一道/.test(text)) return 'creature-casts-spell';
  return undefined;
}

function castingTime(text) {
  if (!text) return null;
  const kind = /反应/.test(text)
    ? 'reaction'
    : /附赠动作/.test(text)
      ? 'bonus'
      : /仪式|分钟|小时|日|轮/.test(text)
        ? 'longer'
        : 'action';
  const out = { kind, text };
  if (kind === 'reaction') {
    const triggerKind = reactionTriggerOf(text);
    if (triggerKind !== undefined) out.triggerKind = triggerKind;
  }
  return out;
}

function rangeField(text) {
  if (!text) return null;
  let kind;
  let ft;
  if (/无限/.test(text)) kind = 'unlimited';
  else if (/特殊|其他|视野/.test(text)) kind = 'special';
  else if (/自身/.test(text)) kind = 'self';
  else if (/触碰/.test(text)) kind = 'touch';
  else if (/里/.test(text)) {
    const m = text.match(/(\d+)里/);
    if (m) {
      kind = 'ranged';
      ft = Number(m[1]) * 5280;
    } else kind = 'special';
  } else if (/尺/.test(text)) {
    const m = text.match(/(\d+)尺/);
    if (m) {
      kind = 'ranged';
      ft = Number(m[1]);
    } else kind = 'special';
  } else kind = 'special';
  return ft === undefined ? { kind, text } : { kind, ft, text };
}

function components(text) {
  if (!text) return null;
  return { v: /V/.test(text), s: /S/.test(text), m: /M/.test(text) };
}

const DURATION_UNIT_ROUNDS = new Map([
  ['轮', 1],
  ['分钟', 10],
  ['小时', 600],
  ['日', 14400],
  ['天', 14400],
]);

function durationField(text) {
  if (!text) return null;
  const concentration = /专注/.test(text);
  let rounds;
  if (/立即/.test(text)) rounds = 0;
  else if (/直至|直到|解除|触发|特殊/.test(text)) rounds = undefined;
  else {
    const m =
      text.match(/([一二三四五六七八九十]+|\d+)轮/) ||
      text.match(/([一二三四五六七八九十]+|\d+)(分钟|小时|日|天)/);
    if (m) {
      const n = cnNumber(m[1]);
      const unit = m[2] ?? '轮';
      const per = DURATION_UNIT_ROUNDS.get(unit);
      if (n !== undefined && per) rounds = n * per;
    }
  }
  const out = { concentration };
  if (rounds !== undefined) out.rounds = rounds;
  out.text = text;
  return out;
}

/** 攻击优先于豁免；两者都有时记 note。 */
function findAttack(text) {
  // 有的法术写「近战攻击检定：加值等于你的法术攻击加值」或「对目标进行一次远程攻击检定」，
  // 而不是「法术攻击」。只认施法者对目标发动的攻击，不认「有生物以近战攻击检定命中你」。
  return (
    /(近战|远程)法术攻击/.test(text) ||
    /(?:近战|远程)攻击检定[：:]加值等于你的法术攻击/.test(text) ||
    /对(?:该)?目标(?:分别)?进行一次(?:近战|远程)攻击检定/.test(text)
  );
}

function findSaveAbility(text) {
  const re = /(力量|敏捷|体质|智力|感知|魅力)(?:豁免检定|豁免)/g;
  for (const m of text.matchAll(re)) {
    const before = text.slice(Math.max(0, m.index - 26), m.index);
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 12);
    if (/优势|劣势|加值|减值/.test(after)) continue;
    if (!/必须|通过|进行|成功于|迫使|成功/.test(before)) continue;
    return ABILITY_MAP.get(m[1]);
  }
  return undefined;
}

function findHalfOnSuccess(text) {
  // 「一半伤害」「仅承受前述伤害的一半」「半伤」等；条件类豁免（豁免成功则效应终止）不算。
  return /一半伤害|一半的伤害|半数伤害|伤害减半|只受一半|仅受一半|受一半伤害|半伤|一半[^。]{0,6}伤害|伤害[^。]{0,6}一半/.test(
    text,
  );
}

/**
 * 主伤害骰：第一个「XdY（+固定加值）点<伤害类型>伤害」。
 * 骰子后面跟「+你的施法属性调整值」时，expr 只留骰子，并记 note（不是固定数值）。
 */
function findDamage(text) {
  const typeRe = new RegExp(`^(?:[+＋加][^点]{0,24})?点?的?(${DAMAGE_TYPE_ALT})`);
  for (const m of text.matchAll(/(\d+d\d+)/g)) {
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 34);
    const fixed = after.match(/^[+＋加](\d+)/);
    const typeMatch = after.match(typeRe);
    if (!typeMatch) continue;
    const variable = /^[+＋加](?:你的)?(?:施法属性调整值|法术环阶|施法属性)/.test(after);
    return {
      expr: fixed ? `${m[1]}+${fixed[1]}` : m[1],
      type: DAMAGE_TYPES.get(typeMatch[1]),
      variableBonus: variable,
    };
  }
  // 少数写法把骰子与伤害类型分开（如「累积的火焰伤害……基础伤害为12d6」）。
  const base = text.match(/(?:基础伤害为|基础伤害是)(\d+d\d+)/);
  if (base) {
    const type = text.match(new RegExp(`(${DAMAGE_TYPE_ALT})伤害`));
    if (type) return { expr: base[1], type: DAMAGE_TYPES.get(type[1]), variableBonus: false };
  }
  // 固定数值伤害（如「受到20点光耀伤害」）没有伤害骰，按规则不抽，交给 notes 说明。
  return null;
}

/** 戏法强化：5/11/17 级的伤害骰；出现「2d8或2d12」这类多选项就不抽。 */
function findCantrip(text) {
  const pairs = [...text.matchAll(/(\d+)级[^（(]{0,6}[（(]([^）)]+)[）)]/g)];
  const out = {};
  for (const [, level, value] of pairs) {
    if (!['5', '11', '17'].includes(level)) continue;
    const v = value.replace(/\s+/g, '');
    if (!/^\d+d\d+$/.test(v)) return { ambiguous: true };
    out[level] = v;
  }
  if (out['5'] && out['11'] && out['17']) return { value: out };
  return out['5'] ? { partial: true } : null;
}

/**
 * 升环施法：只认「每比X环高一环 … 单一增量」。
 * 出现多个数值（如「金刚拳 2d8，擒拿掌 2d6」）或目标数增量时视为复合，不抽。
 */
function findUpcast(text) {
  const m = text.match(/每比[一二三四五六七八九十\d]+环高一环|每高一环/);
  if (!m) return null;
  const tail = text.slice(m.index, m.index + 60).replace(/（注[^）]*）/g, '');
  if (/额外选择|多指定|多创造|多唤起|多制造|射线|持续时间|半径就增加|加仑|目标$/.test(tail)) {
    return { kind: 'nonDamage' };
  }
  const nums = [...tail.matchAll(/(\d+d\d+|\d+)/g)].map((x) => x[1]);
  if (nums.length === 0) return { kind: 'nonDamage' };
  if (nums.length > 1) return { kind: 'compound', values: nums };
  const only = nums[0];
  if (!/^\d+d\d+$/.test(only) && !/^\d+$/.test(only)) return { kind: 'compound' };
  return { value: only };
}

function findHealing(text) {
  // 「恢复等同于2d8+你施法属性调整值点生命值」/「恢复量等于2d4+你的施法属性调整值」。
  const m = text.match(/恢复[^。]{0,40}?(\d+d\d+)(?:\s*[+＋]\s*(\d+))?/);
  if (!m) return null;
  return { expr: m[2] ? `${m[1]}+${m[2]}` : m[1] };
}

/**
 * 区域：按形状关键词定位，再在关键词左侧窗口里取尺寸。
 * 优先「半径N尺 / N尺半径」，否则取最近的「N尺」。
 * 光照半径（「明亮光照/微光光照」）与影像尺寸不算作用区域，先排除。
 */
const AREA_RULES = [
  { shape: 'sphere', keyword: /球状/g },
  { shape: 'cone', keyword: /锥状|锥形/g },
  { shape: 'cube', keyword: /立方/g },
  { shape: 'cylinder', keyword: /柱状/g },
  { shape: 'line', keyword: /线状/g },
  { shape: 'aura', keyword: /光环/g },
];

// 「物件大小」「幻象影像」「光照半径」说的是物件/光照尺寸，不是作用区域。
const AREA_EXCLUDE_BEFORE = /光照|照明|明亮|微光|影像|幻象|图片|物件|物体|空间|大小|部分/;
const AREA_EXCLUDE_AFTER = /光照|照明|明亮|微光|光芒|处于微光/;

function sizeBefore(text, index, shape) {
  const window = text.slice(Math.max(0, index - 26), index);
  const patterns =
    shape === 'line'
      ? [/(\d+)尺长/, /长(\d+)尺/, /半径(\d+)尺/, /(\d+)尺半径/, /(\d+)尺/]
      : [/(?:半径)(\d+)尺/, /(\d+)尺(?:半径|直径)/, /(\d+)尺/];
  for (const re of patterns) {
    const hits = [...window.matchAll(new RegExp(re.source, 'g'))];
    if (hits.length) return Number(hits[hits.length - 1][1]);
  }
  return undefined;
}

function findArea(text) {
  const found = [];
  for (const rule of AREA_RULES) {
    for (const m of text.matchAll(rule.keyword)) {
      const before = text.slice(Math.max(0, m.index - 26), m.index);
      const after = text.slice(m.index, m.index + 8);
      if (AREA_EXCLUDE_BEFORE.test(before) || AREA_EXCLUDE_AFTER.test(after)) continue;
      const ft = sizeBefore(text, m.index, rule.shape);
      if (ft === undefined) continue;
      found.push({ index: m.index, area: { shape: rule.shape, ft } });
    }
  }
  if (!found.length) return null;
  found.sort((a, b) => a.index - b.index);
  return found[0];
}

/** 取「最先出现」的目标描述，而不是按优先级猜：正文第一句通常就在说选什么目标。 */
const TARGETING_RULES = [
  {
    kind: 'point',
    re: /施法距离内(?:的)?(?:你)?(?:能看见的|可见的|你可见的)?(?:一点|一处|一个点)|指定(?:一点|一处|地点|一个点)|以该点|以该处|以那一点/,
  },
  { kind: 'point', re: /施法距离内[^，。；]{0,14}(?:一点|一处|未占据空间)|指定的一点|指定的地点/ },
  { kind: 'point', re: /区域|立方|球状|锥状|锥形|柱状|线状|光环/ },
  {
    kind: 'creatures',
    re: /(?:至多|最多)[一二三四五六七八九十\d]+(?:个|名|只)[^，。；]{0,12}?(?:生物|类人|野兽|物件|目标)|每名[^，。；]{0,16}生物|每个[^，。；]{0,16}生物|所有[^，。；]{0,10}生物|任意数量[^，。；]{0,10}生物|一个或多个目标|指定(?:的)?(?:生物|生物们)/,
  },
  {
    kind: 'creature',
    re: /一名[^，。；]{0,16}?(?:生物|野兽)|一个[^，。；]{0,16}?生物|一只[^，。；]{0,10}?野兽|某个目标|目标生物/,
  },
  {
    kind: 'object',
    re: /[一某][个件][^，。；]{0,18}?(?:物件|物体|物品)|非魔法物件|一件[^，。；]{0,14}(?:武器|护甲)|一具尸体|一具[^，。；]{0,8}遗骸|一件[^，。；]{0,10}物件/,
  },
];

function findTargeting(effect, rangeKind, areaHit) {
  /**
   * 顺序至关重要：**先判 area，再判 rangeKind='self'**。
   *
   * `range.kind='self'` 只表示源点在你身上，不表示「只影响你自己」。雷鸣波、燃烧之手、
   * 闪电束、灵体卫士等 29 条法术都是 `range=self` + 范围效应——若先按 range 判成 `self`，
   * 引擎会拒绝它们的合法目标，实战中直接施不出来（实测踩过）。
   */
  if (areaHit) return 'point';
  if (rangeKind === 'self') return 'self';
  const candidates = [];
  for (const rule of TARGETING_RULES) {
    const m = effect.match(rule.re);
    if (!m) continue;
    // 「空间可容纳至多八名生物」「同时维持至多三个效应」这类是容量/维持描述，不是选目标。
    if (m[0].startsWith('至多') || m[0].startsWith('最多')) {
      const before = effect.slice(Math.max(0, m.index - 8), m.index);
      if (/容纳|同时维持/.test(before)) continue;
    }
    candidates.push({ index: m.index, kind: rule.kind });
  }
  if (!candidates.length) return undefined;
  candidates.sort((a, b) => a.index - b.index);
  return candidates[0].kind;
}

// ---------------------------------------------------------------- 法术产物

const warnings = [];
const skipped = [];

function buildSpell(block, level) {
  const title = blockTitle(block);
  const names = splitTitle(title);
  if (!names) {
    skipped.push({ title, reason: '标题缺少「中文名｜English Name」分隔符' });
    return null;
  }
  const meta = parseMeta(block);
  if (!meta) {
    skipped.push({ title, reason: '缺少 <EM> 学派/环阶行' });
    return null;
  }
  if (!meta.school) {
    skipped.push({ title, reason: `meta 中找不到 8 学派之一：${title}` });
    return null;
  }
  const castRaw = field(block, '施法时间');
  const rangeRaw = field(block, '施法距离');
  const compRaw = field(block, '法术成分');
  const durRaw = field(block, '持续时间');
  if (!castRaw || !rangeRaw || !compRaw || !durRaw) {
    skipped.push({ title, reason: '四个机制字段（施法时间/距离/成分/持续时间）有缺失' });
    return null;
  }

  const { primary, effect } = splitBody(block);
  const casting = castingTime(castRaw);
  const range = rangeField(rangeRaw);
  const comps = components(compRaw);
  const dur = durationField(durRaw);
  const areaHit = findArea(effect);
  const notes = [];

  const attack = findAttack(effect);
  const saveAbility = findSaveAbility(effect);
  const damage = findDamage(effect);
  const healing = findHealing(effect);
  let resolution;
  if (attack) resolution = 'attack';
  else if (saveAbility) resolution = 'save';
  else if (damage) resolution = 'auto';
  else resolution = 'utility';
  // 攻击优先；同时还有豁免段的（如冰刃的爆裂）单独记一句机制备注。
  if (attack && saveAbility) notes.push('同时含豁免');

  const damageOut = damage ? { expr: damage.expr, type: damage.type } : null;
  if (damage?.variableBonus) notes.push('伤害另加施法属性调整值');
  if (damageOut) {
    const cantrip = findCantrip(primary);
    if (cantrip?.value) damageOut.cantrip = cantrip.value;
    else if (cantrip?.ambiguous) notes.push('戏法强化含多选项，未抽');
    else if (cantrip?.partial) notes.push('戏法强化仅部分等级可读，未抽');

    const upcast = findUpcast(primary);
    if (upcast?.value) damageOut.upcastPerLevel = upcast.value;
    else if (upcast?.kind === 'compound') notes.push('升环描述复合，未抽');
  } else {
    const upcast = findUpcast(primary);
    if (upcast?.kind === 'compound') notes.push('升环描述复合，未抽');
    /**
     * 治疗系与伤害**走同一套升环抽取**（M25 修）。
     *
     * 此前这里只把「有升环」写进 notes（「升环仅提升治疗量，未计入 damage」），
     * 而 `healing.upcastPerLevel` 一直是空的——后果是「升环施疗伤术」结算时
     * 治疗量毫无变化（规则书原文：每比一环高一环 +2d8）。数据侧补上增量后，
     * 升环才真的有效；notes 里那句也不再成立，故不再写。
     *
     * 全库只有 7 条治疗法术，且**没有一条同时有伤害**，所以治疗升环只出现在
     * 这个分支里（有伤害的那条分支仍在上面走 damage 口径）。
     */
    if (healing && upcast?.value) healing.upcastPerLevel = upcast.value;
  }

  if (damage === null && !healing) {
    // 「选择将伤害类型改为X，或维持原本类型」这类是玩家二选一，不是缺数据。
    if (
      /选择[^。；]{0,40}伤害类型[：:]|选择[^。；]{0,24}类型的伤害|所选类型[^。；]{0,6}伤害|伤害的类型为[^。；]{0,16}的一种/.test(
        effect,
      )
    ) {
      notes.push('伤害类型由施法者选择，未抽');
    } else if (/将其伤害类型改为/.test(effect)) {
      notes.push('伤害类型可为原类型或所选类型');
    } else if (new RegExp(`\\d+点(?:${DAMAGE_TYPE_ALT})伤害`).test(effect)) {
      notes.push('固定数值伤害，无伤害骰，未抽');
    }
  }
  if (areaHit === null) {
    const wall = /(?:一面|一道|一堵|一排)[^。；]{0,26}墙|墙[^。；]{0,8}(?:出现|成型|升起)/.exec(
      effect,
    );
    // 「例如一面墙」「（例如由力场墙创造的墙壁）」是举例，不是在创造墙体。
    if (
      wall &&
      !/例如|比如|诸如|譬如|（/.test(effect.slice(Math.max(0, wall.index - 6), wall.index))
    ) {
      notes.push('墙体形状无对应 area 枚举，未抽');
    }
  }
  if (healing && !damage) notes.push('仅治疗，无伤害骰');
  /**
   * 「豁免/攻击 + 无伤害」这类法术（交友术、魅惑人类、定身术…）机制上是
   * 「豁免成功则免疫 / 失败则陷入状态」，规则书本身没有伤害骰。
   *
   * 引擎对 attack/save/auto 三类会去找伤害骰，找不到就什么都不结算——若不写备注，
   * 玩家点了施法会看到「什么也没发生」。补一条机制备注让网关与界面能如实说明
   * 「这道法术只施加状态，效果由 KP 叙事裁决」。
   */
  if (damage === null && !healing && resolution !== 'utility') {
    notes.push('无伤害骰，效果为状态或位移，由 KP 叙事裁决');
  }

  const out = {
    /**
     * 稳定 id（M24 契约必填）：英文名小写、去标点、空格转连字符。
     *
     * 例：`Acid Splash` → `acid-splash`；`Bigby's Hand` → `bigbys-hand`。
     * 这是契约的检索主键，客户端传它最稳（中文名可能带空格或异体字）。
     */
    id: slugOf(names.enName, names.name),
    enName: names.enName,
    name: names.name,
    level,
    school: meta.school,
    classes: meta.classes,
  };
  out.castingTime = casting;
  out.range = range;
  out.components = comps;
  out.duration = dur;
  out.resolution = resolution;
  /**
   * 法术攻击形态（M24 契约）：attack 类必填，其余不填。
   * 判据：正文写「远程法术攻击」→ ranged；写「近战法术攻击」→ melee。
   */
  if (resolution === 'attack') {
    out.attackKind = /远程法术攻击/.test(effect) ? 'ranged' : 'melee';
  }
  if (saveAbility) {
    out.save = { ability: saveAbility, halfOnSuccess: findHalfOnSuccess(effect) };
  }
  if (damageOut) out.damage = damageOut;
  if (healing) out.healing = healing;
  if (areaHit) {
    /**
     * 源点是否属于区域（M24 契约必填）：规则书原文口径——
     * 球状/柱状**包含**；锥/线/立方/光环**不包含**（除创造者选择包含）。
     * 这是规则条文，不是推断（`术语汇编/效应区域.htm`）。
     */
    out.area = {
      ...areaHit.area,
      originIncluded: areaHit.area.shape === 'sphere' || areaHit.area.shape === 'cylinder',
    };
  }
  const targeting = findTargeting(effect, range?.kind, areaHit);
  if (targeting) out.targeting = targeting;
  out.ritual = /仪式/.test(castRaw);
  out.reviewed = REVIEWED.has(names.enName);
  if (notes.length) out.notes = notes.join('；').slice(0, 60);
  return out;
}

/**
 * 英文名 → 稳定 slug。
 *
 * 英文名缺失时退回中文名（极小概率，但契约要求 id 非空，宁可退化也不留空）。
 * 只保留 ASCII 字母数字，其余一律视为分隔符——这样 `Bigby's Hand`、
 * `Tasha's Hideous Laughter` 这类带撇号的也能得到稳定结果。
 */
function slugOf(enName, cnName) {
  const source = (enName ?? '').trim() !== '' ? enName : (cnName ?? '');
  const slug = source
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug !== '' ? slug : 'spell-unknown';
}

function readSpells() {
  const spells = [];
  for (const [file, level] of LEVEL_FILES) {
    const full = path.join(SPELL_DIR, file);
    if (!fs.existsSync(full)) {
      warnings.push(`缺少环阶文件：${file}`);
      continue;
    }
    const html = readGbk(full);
    for (const block of splitBlocks(html)) {
      if (!blockTitle(block)) continue;
      const spell = buildSpell(block, level);
      if (spell) spells.push(spell);
    }
  }
  return spells;
}

// ---------------------------------------------------------------- 法术位表

const RING_COLUMNS = ['一环', '二环', '三环', '四环', '五环', '六环', '七环', '八环', '九环'];

function parseSlotTable(rawHtml, classId) {
  // 源文件个别单元格收尾被写坏（法师表第 3 级行是 `</TD< TR>`），先修标签再解析，
  // 否则该行会被吞掉，20 行只剩 19 行。
  const html = rawHtml.replace(/<\/TD<\s*TR>/gi, '</TD></TR>');
  const tables = [...html.matchAll(/<TABLE[^>]*>([\s\S]*?)<\/TABLE>/gi)];
  const table = tables.find((t) => /每环法术位/.test(t[1]));
  if (!table) throw new Error(`${classId}: 找不到含「每环法术位」的表`);
  const rows = [...table[1].matchAll(/<TR[^>]*>([\s\S]*?)<\/TR>/gi)].map((r) =>
    [...r[1].matchAll(/<TD([^>]*)>([\s\S]*?)<\/TD>/gi)].map((c) => ({
      text: cleanText(c[2]),
      colspan: Number((c[1].match(/colspan\s*=\s*"?(\d+)/i) ?? [])[1] ?? 1),
      rowspan: Number((c[1].match(/rowspan\s*=\s*"?(\d+)/i) ?? [])[1] ?? 1),
    })),
  );

  // 按表头文字定位列：rowspan=2 的表头占两行，第二行只填剩下的列。
  const header = [];
  let col = 0;
  for (const cell of rows[0]) {
    for (let i = 0; i < cell.colspan; i += 1)
      header[col++] = { name: cell.text, rowspan: cell.rowspan };
  }
  let col2 = 0;
  for (const cell of rows[1] ?? []) {
    while (col2 < header.length && header[col2].rowspan >= 2) col2 += 1;
    for (let i = 0; i < cell.colspan; i += 1) {
      header[col2] = { name: cell.text, rowspan: 1 };
      col2 += 1;
    }
  }
  const names = header.map((h) => h?.name ?? '');
  const indexOf = (name) => names.indexOf(name);
  const levelCol = indexOf('等级');
  const cantripCol = indexOf('戏法');
  const preparedCol = indexOf('准备法术');
  const ringCols = RING_COLUMNS.map(indexOf);
  if (levelCol < 0) throw new Error(`${classId}: 表头缺少「等级」列`);
  if (ringCols.filter((i) => i >= 0).length === 0) throw new Error(`${classId}: 表头缺少环阶列`);

  const out = [];
  for (const row of rows.slice(2)) {
    const cells = row.map((c) => c.text);
    const level = Number(cells[levelCol]);
    if (!Number.isInteger(level) || level < 1 || level > 20) continue;
    const slots = ringCols.map((i) => {
      if (i < 0) return 0;
      const v = cells[i] ?? '';
      const n = Number(v);
      return Number.isInteger(n) && n >= 0 ? n : 0;
    });
    const entry = { level };
    if (cantripCol >= 0) {
      const n = Number(cells[cantripCol]);
      if (Number.isInteger(n)) entry.cantrips = n;
    }
    if (preparedCol >= 0) {
      const n = Number(cells[preparedCol]);
      if (Number.isInteger(n)) entry.prepared = n;
    }
    entry.slots = slots;
    out.push(entry);
  }
  if (out.length !== 20) warnings.push(`${classId}: 法术位表行数为 ${out.length}（预期 20）`);
  return out;
}

function readSlots() {
  const classes = {};
  for (const [classId, cnName] of SLOT_CLASSES) {
    const file = path.join(CLASS_DIR, cnName, `${cnName}.htm`);
    if (!fs.existsSync(file)) throw new Error(`${classId}: 缺少 ${file}`);
    classes[classId] = parseSlotTable(readGbk(file), classId);
  }
  return classes;
}

// ---------------------------------------------------------------- 统计与主流程

function statsOf(spells) {
  const byResolution = { attack: 0, save: 0, auto: 0, utility: 0 };
  let area = 0;
  let reviewed = 0;
  let withDamage = 0;
  let withHealing = 0;
  let withCantrip = 0;
  let withUpcast = 0;
  let emptyClasses = 0;
  let ritual = 0;
  let concentration = 0;
  for (const s of spells) {
    byResolution[s.resolution] += 1;
    if (s.area) area += 1;
    if (s.reviewed) reviewed += 1;
    if (s.damage) withDamage += 1;
    if (s.damage?.cantrip) withCantrip += 1;
    if (s.damage?.upcastPerLevel) withUpcast += 1;
    if (s.healing) withHealing += 1;
    if (s.classes.length === 0) emptyClasses += 1;
    if (s.ritual) ritual += 1;
    if (s.duration?.concentration) concentration += 1;
  }
  return {
    total: spells.length,
    byResolution,
    area,
    reviewed,
    withDamage,
    withHealing,
    withCantrip,
    withUpcast,
    emptyClasses,
    ritual,
    concentration,
  };
}

async function main() {
  const spells = readSpells();
  const slots = readSlots();
  const generatedAt = new Date().toISOString();

  const mechanics = {
    source: 'PHB24 / 不全书 玩家手册2024 法术详述',
    generatedAt,
    spells,
  };
  const slotData = {
    source: 'PHB24 / 不全书 玩家手册2024 角色职业',
    generatedAt,
    classes: slots,
  };

  await writeJsonAtomic(MECHANICS_REL, mechanics);
  await writeJsonAtomic(SLOTS_REL, slotData);
  for (const [from, to] of RUNTIME_COPIES) {
    const data = fs.readFileSync(path.join(ROOT, from));
    const target = path.join(ROOT, to);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(`${target}.tmp`, data);
    fs.renameSync(`${target}.tmp`, target);
  }

  const stats = statsOf(spells);
  const seen = new Map();
  for (const s of spells) seen.set(s.enName, (seen.get(s.enName) ?? 0) + 1);
  const duplicates = [...seen.entries()].filter(([, n]) => n > 1).map(([name]) => name);

  console.log(`spells: ${stats.total}`);
  console.log(
    `resolution: attack=${stats.byResolution.attack} save=${stats.byResolution.save} auto=${stats.byResolution.auto} utility=${stats.byResolution.utility}`,
  );
  console.log(
    `damage=${stats.withDamage} cantrip=${stats.withCantrip} upcast=${stats.withUpcast} healing=${stats.withHealing} area=${stats.area} concentration=${stats.concentration} ritual=${stats.ritual}`,
  );
  console.log(`classes=[] : ${stats.emptyClasses}   reviewed=true : ${stats.reviewed}`);
  console.log(
    `skipped: ${skipped.length}   warnings: ${warnings.length}   duplicate enName: ${duplicates.length}`,
  );
  for (const s of skipped) console.log(`  SKIP ${s.title} :: ${s.reason}`);
  for (const w of warnings) console.log(`  WARN ${w}`);
  for (const d of duplicates) console.log(`  DUP ${d}`);
  console.log(
    `slots: ${Object.entries(slots)
      .map(([k, v]) => `${k}=${v.length}`)
      .join(' ')}`,
  );
  console.log(`out: ${MECHANICS_REL} / ${SLOTS_REL} (+ data/ 副本)`);
}

await main();
