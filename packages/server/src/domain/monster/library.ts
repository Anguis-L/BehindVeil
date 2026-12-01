import { readFile, readdir, unlink, writeFile, mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import {
  MonsterCardSchema,
  MonsterCardInputSchema,
  type MonsterAction,
  type MonsterCard,
  type Monster,
  type MonsterCardInput,
} from '@behindveil/shared';
import type { DataLayout } from '../../adapters/storage/layout.js';
import { listModules } from '../module/library.js';
import { rollDice } from '../dice/evaluator.js';
import { createCsprngRandom, type RandomSource } from '../dice/random.js';

/**
 * 怪物卡库（M15）。
 *
 * 一张卡 = 一个模板（地精 AC15 / HP 2d6 / 攻击 +4 / 伤害 1d6+2）。
 * 放到桌上才生成实例（mon-goblin-1..3），各自独立掉血——这样一次遭遇里
 * 三只地精不会共享同一条血条。
 *
 * 存 `data/monster-cards/<id>.json`，与角色卡库同思路：文件即真相，无数据库。
 */

/** 文件名/ id 的合法字符（防路径穿越，与角色卡库同口径） */
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function isValidMonsterCardId(id: string): boolean {
  return ID_PATTERN.test(id);
}

/** 由名字生成稳定 id（中文按拼音不可行，退化为时间戳后缀保唯一） */
export function deriveMonsterCardId(name: string, now = Date.now()): string {
  const ascii = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const base = ascii === '' ? 'mon' : ascii.slice(0, 40);
  return `${base}-${now.toString(36).slice(-6)}`;
}

function cardPath(layout: DataLayout, id: string): string {
  if (!isValidMonsterCardId(id)) throw new RangeError(`非法怪物卡 id：${id}`);
  return join(layout.monsterCardsDir, `${id}.json`);
}

/** 原子写（先临时文件再 rename，TDD §6 持久化约定） */
async function writeJson(file: string, data: unknown): Promise<void> {
  await mkdir(join(file, '..'), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await rename(tmp, file);
}

export type SaveMonsterCardResult =
  { ok: true; card: MonsterCard } | { ok: false; message: string };

/** 建卡（id 与 createdAt 由服务端生成；已存在同 id 则覆盖同名卡） */
export async function saveMonsterCard(
  layout: DataLayout,
  input: MonsterCardInput,
  opts: { id?: string; now?: string } = {},
): Promise<SaveMonsterCardResult> {
  const parsed = MonsterCardInputSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, message: parsed.error.issues[0]?.message ?? '怪物卡字段不合法' };
  }
  const now = opts.now ?? new Date().toISOString();
  const id = opts.id ?? deriveMonsterCardId(parsed.data.name, Date.parse(now) || Date.now());
  const card = MonsterCardSchema.parse({ ...parsed.data, id, createdAt: now });
  await writeJson(cardPath(layout, id), card);
  return { ok: true, card };
}

export async function readMonsterCard(layout: DataLayout, id: string): Promise<MonsterCard | null> {
  if (!isValidMonsterCardId(id)) return null;
  try {
    const raw = await readFile(cardPath(layout, id), 'utf8');
    const parsed = MonsterCardSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function listMonsterCards(layout: DataLayout): Promise<MonsterCard[]> {
  let names: string[];
  try {
    names = await readdir(layout.monsterCardsDir);
  } catch {
    return [];
  }
  const cards: MonsterCard[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const card = await readMonsterCard(layout, name.slice(0, -'.json'.length));
    if (card) cards.push(card);
  }
  return cards.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
}

// ---- 模组自带怪物卡 + 全局卡库的「有效视图」（M25 / P2-5）----

/**
 * 模组包内的卡目录（可选目录）。
 *
 * 为什么要有这一层（2026-10-31 实测）：`data/` 在 `.gitignore` 里——**运行期卡库不入库**，
 * 而模组包与世界书/战斗图/初始状态不同，**从来不带怪物卡**。于是「全新部署只放一份模组包」
 * 时卡库为 0 张，Host 打开战术地图看到「卡库还没有怪物卡片」——第一幕的地精、第三幕的毒牙、
 * 第四幕的全部遭遇都开不了。本机之所以能玩，只因为 `data/monster-cards/` 是历轮试跑攒的。
 */
function moduleCardsDir(layout: DataLayout, moduleId: string): string {
  return join(layout.modulesDir, moduleId, 'monster-cards');
}

/**
 * 只读载入某个模组自带的怪物卡。
 *
 * **一律不抛错**（与 `readEffectiveWorldBook` 的「模块加载失败退回」同口径）：
 * - 目录不存在 = 可选目录的正常形态 → 空数组；
 * - 单张卡 JSON 坏 / schema 不过 → 跳过该张，其余照常。
 */
async function readModuleMonsterCards(
  layout: DataLayout,
  moduleId: string,
): Promise<MonsterCard[]> {
  if (!isValidMonsterCardId(moduleId)) return [];
  const dir = moduleCardsDir(layout, moduleId);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const out: MonsterCard[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -'.json'.length);
    if (!isValidMonsterCardId(id)) continue;
    try {
      const parsed = MonsterCardSchema.safeParse(
        JSON.parse(await readFile(join(dir, name), 'utf8')),
      );
      if (parsed.success) out.push(parsed.data);
    } catch {
      // 坏卡跳过，不拖垮整个卡库
    }
  }
  return out;
}

/**
 * 有效视图里参与合并的模组 id（**确定性**，不是「随便取一个」）。
 *
 * - 传了 `moduleRef` → 只并这一个（收窄）；
 * - 没传 → **全部已装载模组**，按 moduleId **字典序**排列。
 *
 * 为什么缺省是「全部」而不是「只有全局」：模组卡是**分发默认值**，缺省若只给全局，
 * 全新部署下 UI 必须记得传 `moduleRef` 才能看到卡——漏一个调用点，Host 又看到
 * 「卡库还没有怪物卡片」，而且这次连报错都没有（本仓四个静默失败全是
 * 「A 层改了、B 层没跟上」这一种病）。缺省的代价是装多个模组时列表变长（噪声），
 * 但那是**可用**的代价，不是坏掉的代价。
 */
async function effectiveModuleIds(
  layout: DataLayout,
  moduleRef: string | undefined,
): Promise<string[]> {
  if (moduleRef !== undefined && moduleRef !== '') {
    return isValidMonsterCardId(moduleRef) ? [moduleRef] : [];
  }
  const modules = await listModules(layout).catch(() => []);
  return modules
    .map((m) => m.id)
    .filter((id) => isValidMonsterCardId(id))
    .sort();
}

/**
 * 全局卡库 ∪ 模组自带卡的**有效视图**（Host 的卡库列表与放怪解析共用这一个函数）。
 *
 * 合并口径（**沿世界书的有效视图，不新造一套**）：
 * - **同 `cardId` → 全局层（可写层）赢**。全局卡库是 Host 改过的本地版本，模组层是
 *   可分发默认值；为自家桌改过的「地精」不能在模组重新同步时被顶掉（与
 *   `readEffectiveWorldBook` 里「房间层覆盖模组层」同构）；
 * - 模组之间同 id → **moduleId 字典序靠前者**赢（确定性，不依赖磁盘返回顺序）；
 * - 其余按 id 排序返回（列表稳定可测）。
 */
export async function readEffectiveMonsterCards(
  layout: DataLayout,
  moduleRef?: string,
): Promise<MonsterCard[]> {
  const merged = new Map<string, MonsterCard>();
  for (const card of await listMonsterCards(layout)) merged.set(card.id, card);
  for (const moduleId of await effectiveModuleIds(layout, moduleRef)) {
    for (const card of await readModuleMonsterCards(layout, moduleId)) {
      // 全局已占 → 不动；模组间先到者（字典序靠前）赢
      if (!merged.has(card.id)) merged.set(card.id, card);
    }
  }
  return [...merged.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * 单张卡的解析入口——**`POST /rooms/:id/monsters` 与列表共用同一口径**，
 * 所以「列表里看得见的，就一定放得下」，不会出现「看得见、点不了/404」。
 */
export async function findEffectiveMonsterCard(
  layout: DataLayout,
  moduleRef: string | undefined,
  cardId: string,
): Promise<MonsterCard | null> {
  const global = await readMonsterCard(layout, cardId);
  if (global !== null) return global;
  for (const moduleId of await effectiveModuleIds(layout, moduleRef)) {
    const found = (await readModuleMonsterCards(layout, moduleId)).find((c) => c.id === cardId);
    if (found !== undefined) return found;
  }
  return null;
}

export async function deleteMonsterCard(layout: DataLayout, id: string): Promise<boolean> {
  if (!isValidMonsterCardId(id)) return false;
  try {
    await unlink(cardPath(layout, id));
    return true;
  } catch {
    return false;
  }
}

/**
 * 从怪物卡并入实例的字段集合。
 *
 * `id`/`name`/`ac`/`hp`/`attackBonus`/`cardId` 不在这里——它们不是「原样拷贝」，
 * 而是在 `spawnMonsters` 里按实例语义重新生成（名字带序号、HP 由骰式掷出）。
 */
type CopiedCardFields = Partial<
  Pick<
    Monster,
    | 'cr'
    | 'damageExpr'
    | 'damageType'
    | 'speedFt'
    | 'attacksPerTurn'
    | 'reachFt'
    | 'size'
    | 'initiativeBonus'
    | 'resistances'
    | 'nonmagicalResistances'
    | 'immunities'
    | 'vulnerabilities'
    | 'ranged'
    | 'spells'
    | 'actions'
    | 'type'
    | 'sleepImmune'
    // 豁免加值（P1-10）：与 `sleepImmune` 同理——**必须在白名单里**，
    // 否则卡上填了也传不到实例 ⇒ 结算仍按 +0（「能力建好但路没修」✗）
    | 'saveBonus'
    // 状态免疫（P1-11）：同理——漏了它，卡上的「免疫魅惑」永远拦不住状态
    | 'conditionImmunities'
    | 'notes'
  >
>;

/**
 * 收集「卡 → 实例」要拷贝的字段（**唯一一处**）。
 *
 * 以后卡上加字段，只改这里 + `CopiedCardFields` 的类型清单，`spawnMonsters`
 * 的循环不用动——这样不会再出现「加了卡字段但忘了拷到实例」的静默漏拷
 * （T-M20-11 / T-M22-05 连续两批都是这么漏的）。
 *
 * 两点约定：
 * 1. **逐字段条件展开**，不要整对象展开（`...card` 会把 `id`/`createdAt`/`hpExpr`/
 *    `source` 这些卡专用字段带进实例，且会让实例多出 schema 里没有的属性）；
 *    条件展开同时保证「卡上没有的字段，实例上也不出现」——老卡/老存档读回时
 *    不会凭空长出属性。
 * 2. **复合字段必须浅拷贝**（数组 `[...]`、对象 `{...}`）：卡上只有原始值，
 *    一层就够。不拷引用的话，同卡多只实例会与卡本身共用同一个数组/对象，
 *    任何一处 `push` / 改属性都会污染全部实例（T-M22-06）。
 */
/**
 * 特殊动作的**深拷贝**（M25 / P1-1）。
 *
 * 为什么不能像 `resistances` 那样一层浅拷：`actions` 是**对象数组**，里面还嵌着
 * `area` / `save` / `damage` / `condition` / `rider.save`，射线还有 `rays[].*`。
 * 浅拷会让同卡放出的两只怪共用同一份嵌套对象——任何一处改写（Host 修正 DC、
 * 引擎补状态）都会污染全部实例与卡本身（T-M22-06 那类污染）。
 */
function copyAction(action: MonsterAction): MonsterAction {
  return {
    ...action,
    ...(action.area !== undefined ? { area: { ...action.area } } : {}),
    ...(action.save !== undefined ? { save: { ...action.save } } : {}),
    ...(action.damage !== undefined ? { damage: { ...action.damage } } : {}),
    ...(action.condition !== undefined ? { condition: { ...action.condition } } : {}),
    ...(action.rider !== undefined
      ? { rider: { effect: action.rider.effect, save: { ...action.rider.save } } }
      : {}),
    ...(action.recharge !== undefined ? { recharge: { ...action.recharge } } : {}),
    ...(action.rays !== undefined
      ? {
          rays: action.rays.map((ray) => ({
            ...ray,
            save: { ...ray.save },
            ...(ray.damage !== undefined ? { damage: { ...ray.damage } } : {}),
            ...(ray.condition !== undefined ? { condition: { ...ray.condition } } : {}),
          })),
        }
      : {}),
  };
}

function copyCardFields(card: MonsterCard): CopiedCardFields {
  return {
    ...(card.damageExpr !== undefined ? { damageExpr: card.damageExpr } : {}),
    ...(card.damageType !== undefined ? { damageType: card.damageType } : {}),
    ...(card.cr !== undefined ? { cr: card.cr } : {}),
    ...(card.speedFt !== undefined ? { speedFt: card.speedFt } : {}),
    ...(card.attacksPerTurn !== undefined ? { attacksPerTurn: card.attacksPerTurn } : {}),
    ...(card.reachFt !== undefined ? { reachFt: card.reachFt } : {}),
    ...(card.size !== undefined ? { size: card.size } : {}),
    ...(card.initiativeBonus !== undefined ? { initiativeBonus: card.initiativeBonus } : {}),
    ...(card.resistances !== undefined ? { resistances: [...card.resistances] } : {}),
    // 「只对非魔法攻击生效」的抗性（M25 / P1-2）：同样是纯 DamageType[]，浅拷一层即可
    ...(card.nonmagicalResistances !== undefined
      ? { nonmagicalResistances: [...card.nonmagicalResistances] }
      : {}),
    ...(card.immunities !== undefined ? { immunities: [...card.immunities] } : {}),
    ...(card.vulnerabilities !== undefined ? { vulnerabilities: [...card.vulnerabilities] } : {}),
    ...(card.ranged !== undefined ? { ranged: { ...card.ranged } } : {}),
    // 法术 id 列表必须浅拷贝：同卡多只实例共用同一个数组，
    // 任何一处改动都会污染全部实例（与 resistances 同一口径）
    ...(card.spells !== undefined ? { spells: [...card.spells] } : {}),
    // 特殊动作：对象数组，必须**逐层**拷（见 copyAction 注释）
    ...(card.actions !== undefined ? { actions: card.actions.map(copyAction) } : {}),
    // 生物类型（M25 / P2-2）：字符串，浅拷即可。它是「光明使者对亡灵」「龙卫对龙吐息」
    // 两项效果的判定输入，**实例上必须读得到**，所以必须进白名单
    ...(card.type !== undefined ? { type: card.type } : {}),
    // 「不需要睡眠」（P2-19）——睡眠术的免疫子句判据。布尔，浅拷即可；
    // **必须在白名单里**，否则卡上填了也传不到实例，等于「能力建好但路没修」
    ...(card.sleepImmune !== undefined ? { sleepImmune: card.sleepImmune } : {}),
    // 豁免加值（P1-10）：对象，**必须浅拷一层**（同 `ranged`/`resistances` 口径）——
    // 同卡多只实例共用一个对象的话，任何一处改动会污染全部实例
    ...(card.saveBonus !== undefined ? { saveBonus: { ...card.saveBonus } } : {}),
    // 状态免疫（P1-11）：**数组必须浅拷**（同 `spells`/`immunities` 口径）——
    // 同卡多只实例共用同一个数组，任何一处改动会污染全部实例。
    // **必须在白名单里**，否则卡上填了也传不到实例 ⇒ 免疫拦截永远不生效（「能力建好但路没修」✗）
    ...(card.conditionImmunities !== undefined
      ? { conditionImmunities: [...card.conditionImmunities] }
      : {}),
    ...(card.notes !== undefined ? { notes: card.notes } : {}),
  };
}

/**
 * 把一张怪物卡放到桌上 → 生成 count 只实例。
 *
 * HP 由**服务端**按卡上的 `hpExpr` 掷出（`2d6` → 实际血量），AI 与玩家都不传数值。
 * 实例 id 带序号（`goblin-1`、`goblin-2`），与已有怪物不冲突。
 */
export function spawnMonsters(
  card: MonsterCard,
  count: number,
  existing: Record<string, Monster> | undefined,
  random: RandomSource = createCsprngRandom(),
): { added: Monster[]; monsters: Record<string, Monster> } {
  const current = { ...(existing ?? {}) };
  const base = card.id.replace(/[^a-z0-9-]/g, '').slice(0, 40) || 'mon';
  const added: Monster[] = [];
  let seq = 1;
  for (let i = 0; i < count; i += 1) {
    while (current[`${base}-${seq}`] !== undefined) seq += 1;
    const id = `${base}-${seq}`;
    const roll = rollDice(card.hpExpr, { random });
    // HP 至少 1：骰式可能掷出 0（如 1d4-1），0 血怪物一放上来就倒地很别扭
    const max = Math.max(1, roll.total);
    const monster: Monster = {
      id,
      name: count > 1 ? `${card.name} ${seq}` : card.name,
      ac: card.ac,
      hp: { max, current: max },
      attackBonus: card.attackBonus,
      // 卡字段全量并入。**每只实例各调一次**（不能提到循环外只调一次）：
      // 复合字段的浅拷贝正是靠每次调用产生新数组/新对象来做到「实例之间不共享引用」。
      ...copyCardFields(card),
      cardId: card.id,
    };
    current[id] = monster;
    added.push(monster);
    seq += 1;
  }
  return { added, monsters: current };
}
