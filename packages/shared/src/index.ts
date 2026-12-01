/**
 * 共享契约层入口（TDD §1.2：web → shared ← server）。
 *
 * M0「契约先行」交付：message.ts / dice.ts / domain.ts / errors.ts。
 * protocol.ts（Socket 事件契约）随 T-M1-04 落地；character.ts（角色卡契约）随 T-M5-01；
 * module.ts（模组包契约）随 T-M5-05。
 */

export const APP_NAME = 'BehindVeil';

/** 前后端协议版本，握手时校验，不一致即拒绝连接 */
export const PROTOCOL_VERSION = '0.0.0';

export * from './errors.js';
export * from './dice.js';
export * from './domain.js';
export * from './narrative.js';
export * from './monster.js';
export * from './battlemap.js';
export * from './combat.js';
export * from './combat-rules.js';
export * from './combat-actions.js';
export * from './combat-hazards.js';
export * from './spells.js';
export * from './encounter.js';
export * from './mob.js';
export * from './battlemap-preset.js';
export * from './dnd2024.js';
export * from './character.js';
export * from './roster-edit.js';
export * from './module.js';
export * from './message.js';
export * from './protocol.js';
export * from './search.js';
export * from './migration.js';
