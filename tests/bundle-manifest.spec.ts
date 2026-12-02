import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

describe('dsh bundle manifest and build artifact compliance', () => {
  it('declares valid dsh.bundle, exports, engines, and zero workspace: ranges', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

    expect(pkg.type).toBe('module')
    expect(pkg.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
    expect(pkg.engines?.dsh).toBe('>=0.2.0-0')
    expect(pkg.exports?.['./cordis.patch.yml']).toBe('./cordis.patch.yml')
    expect(pkg.exports?.['./locale/*.json']).toBe('./locale/*.json')
    expect(pkg.exports?.['./package.json']).toBe('./package.json')

    for (const group of [pkg.dependencies, pkg.peerDependencies, pkg.devDependencies]) {
      if (!group) continue
      for (const [dep, range] of Object.entries(group as Record<string, string>)) {
        expect(range.startsWith('workspace:'), `${dep} must not use workspace: protocol`).toBe(false)
      }
    }
  })

  it('ships valid cordis.patch.yml, icon.svg, and localized metadata + detail docs', () => {
    const patchPath = path.join(ROOT, 'cordis.patch.yml')
    const patchText = fs.readFileSync(patchPath, 'utf8')
    expect(patchText).toContain('id: compaction-basic')
    expect(patchText).toContain('disabled: true')
    expect(patchText).toContain("name: 'dsh-plugin-clm'")

    expect(fs.existsSync(path.join(ROOT, 'icon.svg'))).toBe(true)
    expect(fs.existsSync(path.join(ROOT, 'NOTICE'))).toBe(true)
    expect(fs.readFileSync(path.join(ROOT, 'NOTICE'), 'utf8')).toContain(
      'https://github.com/facebookresearch/context-language-models',
    )

    for (const localeFile of ['locale/en.json', 'locale/zh.json']) {
      const data = JSON.parse(fs.readFileSync(path.join(ROOT, localeFile), 'utf8'))
      expect(typeof data.meta?.title).toBe('string')
      expect(typeof data.meta?.description).toBe('string')
      expect(typeof data.meta?.detail).toBe('string')
      expect(fs.existsSync(path.join(ROOT, data.meta.detail))).toBe(true)
    }
  })

  it('produces valid ESM build output in lib/index.js with default export', async () => {
    const entryJs = path.join(ROOT, 'lib/index.js')
    const entryDts = path.join(ROOT, 'lib/index.d.ts')
    expect(fs.existsSync(entryJs)).toBe(true)
    expect(fs.existsSync(entryDts)).toBe(true)

    const mod = await import(pathToFileURL(entryJs).href)
    expect(typeof mod.default).toBe('function')
    expect(mod.default.name).toBe('ClmCompactionEngine')
    expect(Array.isArray(mod.default.inject)).toBe(true)
    expect(mod.default.Config).toBeDefined()
  })
})
