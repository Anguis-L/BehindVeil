import type { StateBoard, StateBoardPc } from '@behindveil/shared';
import type { PcRoster, RosterLookup } from '../ai-directive/executor.js';
import { dnd5eSkillModifier } from '../rulebook/dnd5e.js';
import { effectiveStr } from '../combat/item-effects.js';

/**
 * PC 名册（T-M5-04）：`PcRoster` 端口（T-M3-03）的真实实现，替换 T-M3-03a 内存 stub。
 *
 * 数值权威源 = 状态板（SDD §3.7：任何数值以状态板为准）——检定取值不再读硬编码样例，
 * 而是读活跃会话的状态板快照。板由网关内存态持有（写路径同步维护），故本实现保持
 * 端口的同步签名，不做 IO。
 *
 * target 解析（语义归名册，executor 注释）：`pc:` 后先按 memberId 精确命中，
 * 再回退 PC 名（playerName）——AI 指令块里可读的标识是叙事中的名字（memberId 是
 * nanoid），memberId 形式留给程序化调用。
 *
 * 取值按卡的类型分流（v2 FR-24）：COC7 查 `skills[技能名]`；5e **现算**修正值
 * `floor((属性−10)/2) + (熟练 ? 熟练加值 : 0)`——修正值永远由服务端算，
 * AI 与客户端都不传数值。
 */
export function createStateBoardRoster(board: StateBoard | undefined): PcRoster {
  return {
    /**
     * 攻击兜底值（M15）：5e 武器攻击 = 力量或敏捷（取高者）+ 熟练加值。
     *
     * KP 常用「攻击」「近战」「挥剑」这类词当 skill，名册查不到就整次检定失败——
     * 实测里玩家因此一整个战斗轮都打不出伤害。这里给一个符合规则的回退口径，
     * 而不是让攻击凭空失败。
     */
    attackValue(target: string): RosterLookup {
      if (!target.startsWith('pc:')) return { found: false, reason: 'pc-not-found' };
      const key = target.slice('pc:'.length);
      const pc = findPc(board, key);
      if (!pc) return { found: false, reason: 'pc-not-found' };
      const sheet = pc.pc.sheet;
      if (sheet.rulebook !== 'dnd5e') return { found: false, reason: 'skill-not-found' };
      const mod = (score: number): number => Math.floor((score - 10) / 2);
      // 力量手套（P2-7）：这里的「攻击兜底值」同样要读有效力量
      const strMod = mod(effectiveStr(sheet.items, sheet.abilities.str));
      const dexMod = mod(sheet.abilities.dex);
      const best = Math.max(strMod, dexMod);
      return {
        found: true,
        value: best,
        name: sheet.playerName,
        proficiencyBonus: sheet.proficiencyBonus,
      };
    },

    skillValue(target: string, skill: string): RosterLookup {
      if (!target.startsWith('pc:')) return { found: false, reason: 'pc-not-found' };
      const key = target.slice('pc:'.length);
      const pc = findPc(board, key);
      if (!pc) return { found: false, reason: 'pc-not-found' };
      const sheet = pc.pc.sheet;

      if (sheet.rulebook === 'dnd5e') {
        const modifier = dnd5eSkillModifier(sheet, skill);
        if (modifier === null) return { found: false, reason: 'skill-not-found' };
        // M14：把熟练加值一并给出——攻击检定（kind=attack）要额外加它。
        // 注意 value 不含 PB，攻击侧的加法由执行器负责（避免技能检定被重复加成）。
        return {
          found: true,
          value: modifier,
          name: sheet.playerName,
          proficiencyBonus: sheet.proficiencyBonus,
        };
      }

      const value = sheet.skills[skill];
      if (value === undefined) return { found: false, reason: 'skill-not-found' };
      return { found: true, value, name: sheet.playerName };
    },
  };
}

function findPc(board: StateBoard | undefined, key: string) {
  return resolvePc(board, key);
}

/**
 * PC 名册文本（进 prompt 的 `【PC 名册】` 块）。
 *
 * 为什么需要（2026-10-31 实测缺陷）：`preview.ts` 里 `pcRoster` 一直是**硬编码空串**
 * （注释写着「随 T-M5-10 评估」，此后没人回来填）。后果是 KP 完全不知道
 * `pc:<标识>` 该填什么——实测开团后 KP 用玩家**昵称**当 target，指令全被
 * 打回 `E-AI-01 名册查无 PC:pc:探测者`，整轮检定失败。
 *
 * 名册必须同时给出**两种可填的标识**，否则 KP 只能猜：
 * - `memberId`（程序化调用用的真键，`pc:m_xxx` 一定命中）；
 * - `playerName`（叙事里出现的角色名，`resolvePc` 会回退匹配）。
 *
 * 只给名字不给 memberId 也不行：同名两个角色时 `resolvePc` 会命中先出现的那个。
 * 行格式刻意紧凑（`- 角色名（职业）｜target 可填 A 或 B`），因为它是每轮常驻成本。
 */
export function pcRosterText(board: StateBoard | undefined): string {
  if (!board) return '';
  const lines: string[] = [];
  for (const [memberId, pc] of Object.entries(board.pcs)) {
    const { sheet } = pc;
    const names = sheet.playerName === memberId ? memberId : `${sheet.playerName}｜${memberId}`;
    lines.push(`- ${names}${sheet.occupation ? `（${sheet.occupation}）` : ''}`);
  }
  return lines.join('\n');
}

/**
 * target 解析的唯一实现：`pc:` 后的标识先按 memberId 精确命中，再回退 PC 名。
 * 返回板内键（memberId）——引擎写路径（damage/heal/sanity patch）需要按键定位。
 */
export function resolvePc(
  board: StateBoard | undefined,
  key: string,
): { key: string; pc: StateBoardPc } | undefined {
  if (!board) return undefined;
  const byId = board.pcs[key];
  if (byId) return { key, pc: byId };
  for (const [k, pc] of Object.entries(board.pcs)) {
    if (pc.sheet.playerName === key) return { key: k, pc };
  }
  return undefined;
}
