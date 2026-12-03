/**
 * 帮助页 Markdown 解析器对**真实文档**的覆盖锁定。
 *
 * 为什么必须有：解析器是「受控文档」的实现——覆盖面靠「文档里出现的构件集可枚举」成立。
 * 文档加一个新构件（代码围栏、嵌套引用……）时，通用解析器最多渲染得难看，而这里会
 * **静默丢内容**。故断言「解析真实文档不产出 unknown 块」：加构件时本用例先红，
 * 再决定补解析还是改写文档。
 */
import { describe, it, expect } from 'vitest'
import { headingId, parseGuide, parseInline } from '@/features/help/guide-markdown'
import guideRaw from '@docs/user-guide.md?raw'

const guide = parseGuide(guideRaw)

describe('真实文档：构件覆盖', () => {
  it('不产出 unknown 块（文档出现新构件时此处先红）', () => {
    const unknown = guide.blocks.filter((b) => b.kind === 'unknown')
    expect(unknown.map((b) => `L${b.line}: ${b.text}`)).toEqual([])
  })

  it('一级标题被抽为页面标题，不留在正文块里', () => {
    expect(guide.title).toBe('MC_Commander 用户向导')
    const h1 = guide.blocks.filter((b) => b.kind === 'heading' && b.depth === 1)
    expect(h1).toEqual([])
  })

  it('标题层级与顺序：7 个二级 + 6 个三级', () => {
    const heads = guide.blocks.filter((b) => b.kind === 'heading')
    expect(heads.filter((b) => b.depth === 2)).toHaveLength(7)
    expect(heads.filter((b) => b.depth === 3)).toHaveLength(6)
  })

  it('目录里 12 条锚点链接全部能在标题 id 上解析（改标题不更目录即红）', () => {
    const ids = new Set(guide.blocks.flatMap((b) => (b.kind === 'heading' ? [b.id] : [])))
    const anchors = [...guideRaw.matchAll(/\]\(#([^)]+)\)/g)].map((m) => m[1]!)
    expect(anchors).toHaveLength(12)
    const dangling = anchors.filter((a) => !ids.has(a))
    expect(dangling).toEqual([])
  })

  it('表格：2 张，表头与数据行列数一致', () => {
    const tables = guide.blocks.filter((b) => b.kind === 'table')
    expect(tables).toHaveLength(2)
    for (const t of tables) {
      expect(t.head.length).toBeGreaterThan(0)
      for (const row of t.rows) expect(row).toHaveLength(t.head.length)
    }
  })

  it('列表：目录 1 个有序项 + 6 个嵌套子项；正文列表齐备', () => {
    const lists = guide.blocks.flatMap((b) => (b.kind === 'list' ? [b.list] : []))
    const toc = lists[0]!
    expect(toc.ordered).toBe(true)
    expect(toc.items).toHaveLength(6)
    expect(toc.items[4]!.sub?.items).toHaveLength(6)
    expect(toc.items[4]!.sub?.ordered).toBe(false)
  })

  it('引用块 3 处、分隔线 6 条', () => {
    expect(guide.blocks.filter((b) => b.kind === 'quote')).toHaveLength(3)
    expect(guide.blocks.filter((b) => b.kind === 'divider')).toHaveLength(6)
  })

  it('截图 5 张被解析出来（站内不渲染，见 help-page 说明）', () => {
    const images = guide.blocks.filter((b) => b.kind === 'image')
    expect(images).toHaveLength(5)
    for (const img of images) expect(img.src).toMatch(/^assets\/screenshots\/.+\.png$/)
  })

  it('正文没有裸 HTML 与代码围栏（否则解析器会漏渲染）', () => {
    expect(guideRaw).not.toMatch(/^\s*```/m)
    expect(guideRaw.replace(/[^<]*<[^a-zA-Z/][^>]*>[^<]*/g, '')).not.toMatch(/<[a-z]/i)
  })
})

describe('软换行合并', () => {
  it('段落折行只在两个 ASCII 词之间补空格', () => {
    const { blocks } = parseGuide(
      'Minecraft\nServer\n\n确认——\n面板\n继续\n（可重试）。\n请查看进度。',
    )
    expect(blocks).toEqual([
      { kind: 'paragraph', inline: [{ kind: 'text', text: 'Minecraft Server' }] },
      {
        kind: 'paragraph',
        inline: [{ kind: 'text', text: '确认——面板继续（可重试）。请查看进度。' }],
      },
    ])
  })

  it('缩进续行并入所属列表项，并解析行内标记', () => {
    const { blocks } = parseGuide('- 归档快照可\n  **挂载**到其他服务器。\n- 定期清理')
    expect(blocks).toEqual([
      {
        kind: 'list',
        list: {
          ordered: false,
          items: [
            {
              inline: [
                { kind: 'text', text: '归档快照可' },
                { kind: 'strong', text: '挂载' },
                { kind: 'text', text: '到其他服务器。' },
              ],
            },
            { inline: [{ kind: 'text', text: '定期清理' }] },
          ],
        },
      },
    ])
  })
})

describe('行内构件', () => {
  it('加粗 / 行内代码 / 链接 / 图片四类齐备且顺序正确', () => {
    expect(parseInline('**加粗**与`代码`')).toEqual([
      { kind: 'strong', text: '加粗' },
      { kind: 'text', text: '与' },
      { kind: 'code', text: '代码' },
    ])
    expect(parseInline('见 [文档](https://example.com) 与 ![图](../screenshots/a.png)')).toEqual([
      { kind: 'text', text: '见 ' },
      { kind: 'link', text: '文档', href: 'https://example.com' },
      { kind: 'text', text: ' 与 ' },
      { kind: 'image', alt: '图', src: '../screenshots/a.png' },
    ])
  })

  it('标题锚点规则：去标点、空白转连字符、保留 CJK', () => {
    expect(headingId('仪表盘（终端与命令）')).toBe('仪表盘终端与命令')
    expect(headingId('1. 部署面板')).toBe('1-部署面板')
  })

  it('slug 冲突时补序去重（否则目录链接静默指向第一个同名标题）', () => {
    const parsed = parseGuide('# T\n\n## 同名\n\n## 同名')
    const ids = parsed.blocks.filter((b) => b.kind === 'heading').map((b) => b.id)
    expect(ids).toEqual(['同名', '同名-2'])
  })
})
