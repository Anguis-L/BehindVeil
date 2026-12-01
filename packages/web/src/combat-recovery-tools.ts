import { adminRequestJson, type ApiResult, type FetchDeps } from './http.js';

/**
 * 「稳定恢复」与「坠落伤害」的数据层（P1-9）。
 *
 * 两个机制在服务端早就绪了（`POST /rooms/:roomId/combat/recover-stable` 与
 * `POST /rooms/:roomId/combat/fall`，都走管理面令牌），但前端**零入口**——
 * 玩家与 Host 只能绕过界面手打 HTTP，等于功能不存在。这里把两件事补上：
 * 可见性判定、输入清洗、回包排版。
 *
 * ## 三条边界（本仓规矩，逐条都有出处）
 *
 * 1. **管理面 HTTP 只有一处实现**：`http.ts` 的 `adminRequestJson`。
 *    本文件**不拼头、不翻译 401**（`tests/web-http-guard.test.ts` 会守住这条）。
 *    两个接口都是 POST 带 body ⇒ `Content-Type` 由 `http.ts` 自动拼，这里别自己拼。
 * 2. **这里不做任何规则计算**：掷几小时、几颗骰、会不会倒地，全由服务端算。
 *    前端只做三件事：判「能不能点」（读板上的事实，不猜规则）、把输入送上去、把回包排成人话。
 *    ⚠️ 尤其**不许**把「不足 10 尺不受伤」写成前端门禁——那条规则在服务端，
 *    前端写死一份就成了同一规则的两处实现（迟早漂）。
 * 3. **灰态必须写清为什么**：本仓不许让人对着灰按钮猜。
 */

/* ------------------------------------------------------------------ *
 * 稳定恢复（服务端：POST /rooms/:roomId/combat/recover-stable）
 * ------------------------------------------------------------------ */

/**
 * 判定要读的那几个字段（结构化子集）。
 *
 * 刻意**不收整张 `PCSheet`**：那会让本模块与规则书细节耦合，而这里只需要
 * 「是不是 5e 卡 / 血是不是 0 / 伤势稳不稳定」三件事。
 * 两种血量形状都收得进来（5e 是 `{max,current}`，COC 是数字）。
 */
export interface RecoverySheetLike {
  rulebook?: string;
  hp?: RecoveryHpLike | number;
  deathSaves?: RecoveryDeathSavesLike | null;
}

/** 5e 卡的血量形状（本模块只读 `current`，其余字段原样收下不解释） */
export interface RecoveryHpLike {
  current?: number;
  max?: number;
}

/** 死亡豁免记录（只读 `stable` / `dead`，计数原样收下不解释） */
export interface RecoveryDeathSavesLike {
  stable?: boolean;
  dead?: boolean;
  successes?: number;
  failures?: number;
}

/** 「能不能点稳定恢复」+ 不能点时的原因 */
export interface StableRecoveryAvailability {
  enabled: boolean;
  /** 不可用原因；可用时为空串 */
  reason: string;
}

/** 稳定恢复只对 5e 卡成立（服务端同口径：`只有 5e 角色卡适用稳定恢复`） */
const RECOVERABLE_RULEBOOK = 'dnd5e';

/**
 * 稳定恢复的可见性判定。
 *
 * **判定顺序与服务端逐条对齐**（`gateway/http/combat-recovery.ts` 的 400 分支）：
 * 规则书 → 生命值 → 是否死亡 → 是否稳定。顺序不是随意的：服务端先查生命值，
 * 前端就也得先说「生命值不是 0」——否则会对着一个满血角色说「伤势尚未稳定」，
 * Host 就会去点「协助急救」（那是另一条规则、另一条链）。
 *
 * 灰态文案照抄服务端语义，但**写成界面能直接念的短句**（服务端那句带主语与
 * 补充说明，这里是按钮旁的提示，句子要短）。
 */
export function stableRecoveryAvailability(sheet: RecoverySheetLike): StableRecoveryAvailability {
  if (sheet.rulebook !== RECOVERABLE_RULEBOOK) {
    return { enabled: false, reason: '只有 5e 角色卡适用稳定恢复' };
  }
  const hp = typeof sheet.hp === 'object' && sheet.hp !== null ? sheet.hp.current : undefined;
  if (hp !== 0) {
    return { enabled: false, reason: '角色生命值不是 0' };
  }
  const deathSaves = sheet.deathSaves;
  if (deathSaves?.dead === true) {
    return { enabled: false, reason: '角色已经死亡' };
  }
  if (deathSaves?.stable !== true) {
    return { enabled: false, reason: '伤势尚未稳定' };
  }
  return { enabled: true, reason: '' };
}

/** `POST /combat/recover-stable` 的回包 */
export interface StableRecoveryResponse {
  ok: boolean;
  /** 掷出的 1d4 面值（1–4 小时）——服务端掷，前端不猜 */
  hours: number;
  /** 恢复后的生命值（服务端固定给 1） */
  hp: number;
}

/**
 * 稳定恢复回包 → 人话。
 *
 * `name` 缺省时主语是「角色」；给了角色名就念名字（面板上那一行正是这个人）。
 */
export function formatStableRecoveryResult(resp: StableRecoveryResponse, name?: string): string {
  const who = name === undefined || name.trim() === '' ? '角色' : name.trim();
  return `${who}恢复 ${resp.hp} 点生命值（经过 ${resp.hours} 小时）`;
}

/** 稳定恢复失败的人话：服务端 message 优先，兜底给本操作专属的一句 */
export function stableRecoveryFailureText(message?: string): string {
  const text = message?.trim() ?? '';
  return text === '' ? '稳定恢复失败' : text;
}

/* ------------------------------------------------------------------ *
 * 坠落伤害（服务端：POST /rooms/:roomId/combat/fall）
 * ------------------------------------------------------------------ */

/**
 * 可作为坠落目标的令牌。
 *
 * `tokenId` 形如 `pc:<memberId>` / `mon:<monsterId>`（地图令牌的 id 口径）。
 * 怪物没有角色卡 ⇒ `rulebook` 缺省即可用；PC 必须带自己的规则书。
 */
export interface FallTarget {
  tokenId: string;
  /** PC 卡的规则书；怪物没有这一项 */
  rulebook?: string;
  /** 展示名（面板下拉用） */
  label: string;
}

/** 「能不能对这个令牌结算坠落」+ 不能时的原因 */
export interface FallAvailability {
  enabled: boolean;
  reason: string;
}

/**
 * 坠落目标的可见性判定。
 *
 * 只挡两件服务端一定会挡的事：**令牌格式不对**、**PC 不是 5e 卡**。
 * 刻意**不挡**「怪物没在地图上」这类服务端才知道的事——那属于服务端裁决，
 * 它的 message 会原样透出来（前端替它猜 = 第二份规则实现）。
 */
export function fallAvailability(target: FallTarget | null | undefined): FallAvailability {
  if (target === null || target === undefined || target.tokenId.trim() === '') {
    return { enabled: false, reason: '先选一个令牌（角色或怪物）' };
  }
  if (!/^(?:pc|mon):.+$/.test(target.tokenId)) {
    return { enabled: false, reason: '令牌格式不对（应为 pc:<角色> 或 mon:<怪物>）' };
  }
  if (target.tokenId.startsWith('pc:') && target.rulebook !== RECOVERABLE_RULEBOOK) {
    return { enabled: false, reason: '只有 5e 角色卡适用坠落伤害' };
  }
  return { enabled: true, reason: '' };
}

/** 落差下界（与服务端 schema 的 `min(0)` 对齐） */
export const FALL_FEET_MIN = 0;
/** 落差上界（与服务端 schema 的 `max(500)` 对齐） */
export const FALL_FEET_MAX = 500;

/**
 * 输入框的规范化：夹到 0–500 的整数。
 *
 * **只给输入框失焦用**（让 Host 少挨一次服务端 400）。提交前仍走
 * `buildFallPayload` 的严格校验——夹紧是为了手感，不是为了替 Host 改答案。
 */
export function clampFallFeet(value: number | string): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return FALL_FEET_MIN;
  return Math.max(FALL_FEET_MIN, Math.min(FALL_FEET_MAX, Math.trunc(n)));
}

/** `POST /combat/fall` 的请求体 */
export interface FallPayload {
  tokenId: string;
  /** 落差（尺） */
  feet: number;
}

/**
 * 落差 → 请求体。**非法值被拒**（不发请求、给人话），不做静默夹紧。
 *
 * 为什么「输入框夹紧、提交拒绝」分两步：夹紧是输入框手感，拒绝是**不替 Host
 * 改答案**——负数/小数被悄悄改成 0 尺，Host 会看到「不足 10 尺，什么也没发生」，
 * 以为规则生效了，其实是他手滑。与 `monster-tools.ts` 的
 * `buildAddMonstersPayload` 同一口径。
 */
export function buildFallPayload(
  tokenId: string,
  feet: number | string,
): { ok: true; payload: FallPayload } | { ok: false; message: string } {
  const id = tokenId.trim();
  if (id === '') return { ok: false, message: '先选一个令牌（角色或怪物）' };
  if (feet === '') return { ok: false, message: '落差要填一个数字（尺）' };
  const n = typeof feet === 'number' ? feet : Number(feet);
  if (!Number.isFinite(n)) return { ok: false, message: '落差要填一个数字（尺）' };
  if (!Number.isInteger(n)) return { ok: false, message: '落差要填整数（尺）' };
  if (n < FALL_FEET_MIN) return { ok: false, message: '落差不能是负数' };
  if (n > FALL_FEET_MAX) return { ok: false, message: `落差最多 ${FALL_FEET_MAX} 尺` };
  return { ok: true, payload: { tokenId: id, feet: n } };
}

/** `POST /combat/fall` 的回包 */
export interface FallResponse {
  ok: boolean;
  /** 伤害骰式（如 `2d6`）；**不足 10 尺时为 null**（无伤害，因此也不倒地） */
  expr: string | null;
  /** 本次实际落地的伤害量 */
  damage: number;
  /** 是否倒地 */
  prone: boolean;
}

/**
 * 坠落回包 → 人话。
 *
 * `expr === null` 是服务端给的「不足 10 尺」判决（**前端不自己判这条规则**：
 * 那是服务端的职责，前端只负责把回包念出来）。
 */
export function formatFallResult(resp: FallResponse, feet: number): string {
  if (resp.expr === null) return '不足 10 尺：没有伤害，也没有倒地';
  const prone = resp.prone ? '（并倒地）' : '';
  return `坠落 ${feet} 尺：${resp.expr} → 造成 ${resp.damage} 点伤害${prone}`;
}

/** 坠落结算失败的人话：服务端 message 优先，兜底给本操作专属的一句 */
export function fallFailureText(message?: string): string {
  const text = message?.trim() ?? '';
  return text === '' ? '坠落结算失败' : text;
}

/* ------------------------------------------------------------------ *
 * HTTP 调用（面板用；头与错误翻译全在 http.ts）
 * ------------------------------------------------------------------ */

/**
 * 稳定恢复（`POST /rooms/:roomId/combat/recover-stable`）。
 *
 * 只送 `tokenId`（`pc:<memberId>`）——**小时数由服务端掷 1d4**，客户端传不得。
 */
export async function fetchRecoverStable(
  roomId: string,
  tokenId: string,
  deps: FetchDeps,
): Promise<ApiResult<StableRecoveryResponse>> {
  return adminRequestJson<StableRecoveryResponse>(
    `/rooms/${encodeURIComponent(roomId)}/combat/recover-stable`,
    { method: 'POST', body: { tokenId } },
    deps,
  );
}

/**
 * 坠落结算（`POST /rooms/:roomId/combat/fall`）。
 *
 * 只送「谁 + 几尺」——**伤害骰数与是否倒地由服务端算**（每 10 尺 1d6、上限 20d6、
 * 不足 10 尺无伤害也不倒地）。前端算一遍就成了同一规则的两份实现。
 */
export async function fetchFall(
  roomId: string,
  payload: FallPayload,
  deps: FetchDeps,
): Promise<ApiResult<FallResponse>> {
  return adminRequestJson<FallResponse>(
    `/rooms/${encodeURIComponent(roomId)}/combat/fall`,
    { method: 'POST', body: payload },
    deps,
  );
}
