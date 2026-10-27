import { describe, expect, it } from 'vitest';
import {
  assetUrl,
  groupsOfKind,
  hasBothVariants,
  mapPathFor,
  parseManifest,
  resolveMapVariant,
  type ModuleAssetItem,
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
