import { describe, expect, it } from 'vitest';
import {
  assetUrl,
  coverImageOf,
  gameMapAssetsOf,
  groupsOfKind,
  hasBothVariants,
  mapPathFor,
  parseManifest,
  resolveMapVariant,
  type ModuleAssetItem,
  type ModuleAssetManifest,
} from './module-gallery';

/**
 * 模组图册纯逻辑。
 *
 * 重点是 URL 拼装：官方地图文件名含空格与括号
 * （`The Sword Coast (Player).webp`），必须逐段编码，否则 `/` 会被整体编码掉，
 * 服务端拿到一个扁平字符串就匹配不到文件。
 */

describe('assetUrl', () => {
  it('普通路径正常拼装', () => {
    expect(assetUrl('lmop', 'maps/Phandalin.webp')).toBe(
      '/modules/lmop/assets/maps/Phandalin.webp',
    );
  });

  it('文件名含空格与括号时逐段编码（斜杠不被编码）', () => {
    const out = assetUrl('lmop', 'maps/The Sword Coast (Player).webp');
    expect(out).toBe('/modules/lmop/assets/maps/The%20Sword%20Coast%20(Player).webp');
    // 路径分隔符必须保留，否则服务端无法按目录查找
    expect(out.split('/').filter((s) => s !== '')).toHaveLength(5);
  });

  it('模组 id 也做编码（防御异常 id）', () => {
    expect(assetUrl('a b', 'x.webp')).toBe('/modules/a%20b/assets/x.webp');
  });

  it('忽略空段', () => {
    expect(assetUrl('lmop', '/maps//a.webp')).toBe('/modules/lmop/assets/maps/a.webp');
  });
});

const bothVariants: ModuleAssetItem = {
  id: 'phandalin',
  title: '凡达林',
  dm: 'maps/Phandalin.webp',
  player: 'maps/Phandalin (Player).webp',
};

const dmOnly: ModuleAssetItem = { id: 'x', title: 'X', dm: 'maps/X.webp' };

describe('版本解析', () => {
  it('两版都有 → hasBothVariants true', () => {
    expect(hasBothVariants(bothVariants)).toBe(true);
    expect(hasBothVariants(dmOnly)).toBe(false);
  });

  it('mapPathFor 取对应版本，缺失返回 null', () => {
    expect(mapPathFor(bothVariants, 'dm')).toBe('maps/Phandalin.webp');
    expect(mapPathFor(bothVariants, 'player')).toBe('maps/Phandalin (Player).webp');
    expect(mapPathFor(dmOnly, 'player')).toBe(null);
  });

  it('请求的版本缺失时退化到另一版', () => {
    expect(resolveMapVariant(dmOnly, 'player')).toBe('dm');
    expect(resolveMapVariant({ id: 'y', title: 'Y', player: 'p.webp' }, 'dm')).toBe('player');
  });

  it('两版都没有 → null（组件渲染「这一版没有提供」）', () => {
    expect(resolveMapVariant({ id: 'z', title: 'Z' }, 'dm')).toBe(null);
  });

  it('空字符串路径视为缺失', () => {
    expect(mapPathFor({ id: 'w', title: 'W', dm: '' }, 'dm')).toBe(null);
  });
});

describe('parseManifest', () => {
  const good = {
    version: 1,
    groups: [
      {
        id: 'maps',
        title: '地图集',
        kind: 'map',
        items: [{ id: 'a', title: 'A', dm: 'a.webp', player: 'a-p.webp' }],
      },
      {
        id: 'characters',
        title: '预生成角色',
        kind: 'character',
        items: [{ id: 'c1', title: '角色一', pages: ['1.webp', '2.webp'] }],
      },
    ],
  };

  it('正常清单解析成功', () => {
    const m = parseManifest(good);
    expect(m).not.toBe(null);
    expect(m?.groups).toHaveLength(2);
    expect(groupsOfKind(m, 'map')).toHaveLength(1);
    expect(groupsOfKind(m, 'character')).toHaveLength(1);
  });

  it('结构不对 → null（组件整块隐藏，不弄坏页面）', () => {
    expect(parseManifest(null)).toBe(null);
    expect(parseManifest({})).toBe(null);
    expect(parseManifest({ groups: 'nope' })).toBe(null);
    expect(parseManifest({ groups: [] })).toBe(null);
  });

  it('丢弃缺 id/title 的坏条目，保留好的', () => {
    const m = parseManifest({
      groups: [
        {
          id: 'maps',
          title: '地图集',
          kind: 'map',
          items: [{ id: '', title: 'x' }, { id: 'ok', title: '好' }, { title: '没 id' }],
        },
      ],
    });
    expect(m?.groups[0]?.items).toHaveLength(1);
    expect(m?.groups[0]?.items[0]?.id).toBe('ok');
  });

  it('非法 kind 的分组被丢弃', () => {
    const m = parseManifest({
      groups: [
        { id: 'a', title: 'A', kind: 'weird', items: [{ id: 'x', title: 'X' }] },
        { id: 'b', title: 'B', kind: 'map', items: [{ id: 'y', title: 'Y', dm: 'y.webp' }] },
      ],
    });
    expect(m?.groups).toHaveLength(1);
    expect(m?.groups[0]?.id).toBe('b');
  });

  it('pages 里的非字符串被过滤', () => {
    const m = parseManifest({
      groups: [
        {
          id: 'c',
          title: 'C',
          kind: 'character',
          items: [{ id: 'p', title: 'P', pages: ['1.webp', 2, '', '3.webp'] }],
        },
      ],
    });
    expect(m?.groups[0]?.items[0]?.pages).toEqual(['1.webp', '3.webp']);
  });

  it('空 items 的分组被丢弃', () => {
    const m = parseManifest({
      groups: [
        { id: 'empty', title: '空', kind: 'map', items: [] },
        { id: 'ok', title: '好', kind: 'map', items: [{ id: 'i', title: 'I', dm: 'i.webp' }] },
      ],
    });
    expect(m?.groups).toHaveLength(1);
    expect(m?.groups[0]?.id).toBe('ok');
  });

  it('保留 desc 与 warn（剧透提醒要靠它）', () => {
    const m = parseManifest({
      groups: [
        {
          id: 'maps',
          title: '地图集',
          kind: 'map',
          desc: '说明',
          warn: 'DM 版会剧透',
          items: [{ id: 'i', title: 'I', dm: 'i.webp' }],
        },
      ],
    });
    expect(m?.groups[0]?.desc).toBe('说明');
    expect(m?.groups[0]?.warn).toBe('DM 版会剧透');
  });
});

/**
 * 剧本选择界面只给一张简介图（M25）。
 *
 * 用户反馈：选剧本时把 7 张地图（DM/玩家两版）+ 5 张角色卡全铺出来，
 * 一屏全是缩略图，看不清「这个剧本讲什么」。选剧本只要一张印象图，
 * 其余地图在游戏内按时机展示（`gameMapAssetsOf`）。
 */
describe('coverImageOf（选剧本只给一张图）', () => {
  const lmopLike = (): ModuleAssetManifest => ({
    version: 1,
    groups: [
      {
        id: 'maps',
        title: '地图集',
        kind: 'map',
        items: [
          {
            id: 'coast',
            title: '剑湾区域图',
            desc: '整片冒险区域',
            dm: 'maps/Coast.webp',
            player: 'maps/Coast (Player).webp',
          },
          {
            id: 'phandalin',
            title: '凡达林',
            dm: 'maps/Phandalin.webp',
            player: 'maps/Phandalin (Player).webp',
          },
        ],
      },
      {
        id: 'characters',
        title: '预生成角色',
        kind: 'character',
        items: [{ id: 'fighter', title: '人类战士', pages: ['characters/c1.webp'] }],
      },
    ],
  });

  it('只返回一张，不是把整本图册铺开', () => {
    const cover = coverImageOf('lmop', lmopLike());
    expect(cover).not.toBeNull();
    expect(cover?.src).toContain('/modules/lmop/assets/');
  });

  it('优先取玩家版（选剧本界面玩家也会看到，DM 版剧透）', () => {
    const cover = coverImageOf('lmop', lmopLike());
    // 剑湾区域图的玩家版，不是 DM 版
    expect(cover?.src).toContain('Coast%20(Player).webp');
  });

  it('只有 DM 版时退化用它（总比没有图强）', () => {
    const manifest: ModuleAssetManifest = {
      version: 1,
      groups: [
        {
          id: 'maps',
          title: '地图集',
          kind: 'map',
          items: [{ id: 'only-dm', title: '只有 DM 版', dm: 'maps/OnlyDm.webp' }],
        },
      ],
    };
    const cover = coverImageOf('m', manifest);
    expect(cover?.src).toContain('OnlyDm.webp');
  });

  it('没有地图时退到角色卡首页', () => {
    const manifest: ModuleAssetManifest = {
      version: 1,
      groups: [
        {
          id: 'characters',
          title: '角色',
          kind: 'character',
          items: [{ id: 'c', title: '角色一', pages: ['characters/p1.webp'] }],
        },
      ],
    };
    const cover = coverImageOf('m', manifest);
    expect(cover?.src).toContain('p1.webp');
  });

  it('显式封面分组优先于地图（模组作者可以指定）', () => {
    const manifest: ModuleAssetManifest = {
      version: 1,
      groups: [
        {
          id: 'maps',
          title: '地图集',
          kind: 'map',
          items: [{ id: 'm1', title: '地图', dm: 'maps/a.webp' }],
        },
        {
          id: 'cover',
          title: '封面',
          kind: 'map',
          items: [{ id: 'cover', title: '封面图', dm: 'cover.webp' }],
        },
      ],
    };
    const cover = coverImageOf('m', manifest);
    expect(cover?.src).toContain('cover.webp');
  });

  it('没有素材索引 → null（组件整块隐藏，不是错误）', () => {
    expect(coverImageOf('m', null)).toBeNull();
  });

  it('有分组但一张图都没有 → null', () => {
    const manifest: ModuleAssetManifest = {
      version: 1,
      groups: [{ id: 'g', title: 'G', kind: 'map', items: [{ id: 'x', title: 'X' }] }],
    };
    expect(coverImageOf('m', manifest)).toBeNull();
  });
});

/**
 * 游戏内可用的地图清单（M25）。
 *
 * 修的是一个真 bug：`BattleMapPanel` 此前读 `data.assets`，
 * 但 `GET /modules/:id/assets` 返回 `{ groups }`——底图选项永远是空的。
 */
describe('gameMapAssetsOf（游戏内按时机展示地图）', () => {
  const manifest: ModuleAssetManifest = {
    version: 1,
    groups: [
      {
        id: 'maps',
        title: '地图集',
        kind: 'map',
        items: [
          {
            id: 'hideout',
            title: '鸦爪巢穴',
            dm: 'maps/Hideout.webp',
            player: 'maps/Hideout (Player).webp',
          },
          { id: 'castle', title: '鸦爪堡', dm: 'maps/Castle.webp' },
        ],
      },
      {
        id: 'characters',
        title: '角色',
        kind: 'character',
        items: [{ id: 'c', title: '角色', pages: ['characters/p1.webp'] }],
      },
    ],
  };

  it('列出全部地图（不是只有一张——这些是给游戏内用的）', () => {
    const maps = gameMapAssetsOf('lmop', manifest);
    expect(maps).toHaveLength(2);
    expect(maps.map((m) => m.title)).toEqual(['鸦爪巢穴', '鸦爪堡']);
  });

  it('每项同时给 DM 与玩家两版 URL', () => {
    const maps = gameMapAssetsOf('lmop', manifest);
    const hideout = maps.find((m) => m.id === 'hideout');
    expect(hideout?.dmUrl).toContain('Hideout.webp');
    expect(hideout?.playerUrl).toContain('Hideout%20(Player).webp');
  });

  it('缺版本给 null（不是空串，调用方据此判断）', () => {
    const maps = gameMapAssetsOf('lmop', manifest);
    const castle = maps.find((m) => m.id === 'castle');
    expect(castle?.dmUrl).toContain('Castle.webp');
    expect(castle?.playerUrl).toBeNull();
  });

  it('不含角色卡（角色卡不当地图底图）', () => {
    const maps = gameMapAssetsOf('lmop', manifest);
    expect(maps.some((m) => m.title === '角色')).toBe(false);
  });

  it('两版都没有的项被跳过', () => {
    const m: ModuleAssetManifest = {
      version: 1,
      groups: [{ id: 'maps', title: 'M', kind: 'map', items: [{ id: 'x', title: 'X' }] }],
    };
    expect(gameMapAssetsOf('m', m)).toEqual([]);
  });

  it('没有索引 → 空数组', () => {
    expect(gameMapAssetsOf('m', null)).toEqual([]);
  });
});
