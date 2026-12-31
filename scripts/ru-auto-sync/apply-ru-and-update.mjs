#!/usr/bin/env node
/**
 * Automated Russian localization audit, deterministic polish, optional LLM auto-translation
 * (via DEEPSEEK_API_KEY), and GitHub Releases generic auto-update configuration for
 * Leostrange/DeepSeek-Harness-Desktop-RU.
 */
import fs from 'node:fs'
import path from 'node:path'

const REPO_URL = 'https://github.com/Leostrange/DeepSeek-Harness-Desktop-RU/releases/latest/download/'
const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY?.trim() || ''
const DEEPSEEK_BASE_URL = (process.env.DEEPSEEK_BASE_URL?.trim() || 'https://api.deepseek.com').replace(/\/+$/, '')
const DEEPSEEK_MODEL = process.env.DEEPSEEK_MODEL?.trim() || 'deepseek-chat'
const REPORT_PATH = process.env.RU_REPORT_PATH || 'ru-translation-report.md'

const summary = {
  deterministicApplied: [],
  deterministicSkipped: [],
  jsonFilesCreated: [],
  jsonKeysTranslated: 0,
  tsKeysTranslated: 0,
  missingRemaining: [],
  llmEnabled: Boolean(DEEPSEEK_API_KEY),
}

function extractPlaceholders(str) {
  const matches = str.match(/\{[A-Za-z0-9_.-]+\}|%[sdif]|%\d+\$[sd]/g) || []
  return matches.sort().join('|')
}

function flattenObject(obj, prefix = '') {
  const out = {}
  for (const [k, v] of Object.entries(obj || {})) {
    const key = prefix ? `${prefix}.${k}` : k
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      Object.assign(out, flattenObject(v, key))
    } else if (typeof v === 'string') {
      out[key] = v
    }
  }
  return out
}

function setNested(obj, dottedKey, value) {
  const parts = dottedKey.split('.')
  let cur = obj
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {}
    cur = cur[parts[i]]
  }
  cur[parts[parts.length - 1]] = value
}

async function translateBatch(entries) {
  // entries: Array<{ id: string, text: string }>
  if (!DEEPSEEK_API_KEY || entries.length === 0) return {}
  const results = {}
  const BATCH_SIZE = 30
  for (let i = 0; i < entries.length; i += BATCH_SIZE) {
    const chunk = entries.slice(i, i + BATCH_SIZE)
    const inputObj = Object.fromEntries(chunk.map(e => [e.id, e.text]))
    const res = await fetch(`${DEEPSEEK_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${DEEPSEEK_API_KEY}`,
      },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL,
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content:
              'You are a professional Russian UI localization engineer for DeepSeek Harness Desktop. ' +
              'Translate the English UI string values in the given JSON object into natural, concise Russian. ' +
              'STRICT RULES:\n' +
              '1. Return ONLY a JSON object with the exact same keys.\n' +
              '2. NEVER translate brand names, product names, protocols, file paths, URLs, or technical identifiers ' +
              '(e.g. DeepSeek, DeepSeek Harness, DSH, MCP, Git, SQLite, API, CLI, URL, JSON, YAML, Cron, OAuth, SSH, PR, MR, PowerShell, Node.js, Electron, Windows, macOS, Linux, Chrome, Claude Code, Codex, Finder, LiveShare, docs/DETAIL.md).\n' +
              '3. Preserve every placeholder EXACTLY verbatim: {name}, {count}, %s, %d, etc., and preserve newline escapes.\n' +
              '4. Use standard Russian software terminology (turn -> ход, cache hit -> попадание в кэш, workspace -> рабочее пространство, subagent -> субагент).',
          },
          {
            role: 'user',
            content: JSON.stringify(inputObj, null, 2),
          },
        ],
      }),
    })
    if (!res.ok) {
      console.warn(`Translation API HTTP ${res.status}: ${await res.text()}`)
      continue
    }
    const data = await res.json()
    const content = data?.choices?.[0]?.message?.content
    if (!content) continue
    let parsed
    try {
      parsed = JSON.parse(content)
    } catch (err) {
      console.warn('Failed to parse LLM translation JSON:', err.message)
      continue
    }
    for (const item of chunk) {
      const translated = parsed[item.id]
      if (typeof translated !== 'string' || translated.trim() === '') continue
      if (extractPlaceholders(item.text) !== extractPlaceholders(translated)) {
        console.warn(`Placeholder mismatch for ${item.id}: "${item.text}" -> "${translated}", skipping`)
        continue
      }
      results[item.id] = translated
    }
  }
  return results
}

function patchRuBlockIdempotent(filePath, startMarker, endMarker, replacements) {
  if (!fs.existsSync(filePath)) {
    summary.deterministicSkipped.push(`${filePath} (file not found)`)
    return
  }
  const src = fs.readFileSync(filePath, 'utf8')
  const start = src.indexOf(startMarker)
  if (start === -1) {
    summary.deterministicSkipped.push(`${filePath} (start marker not found)`)
    return
  }
  const end = src.indexOf(endMarker, start)
  if (end === -1) {
    summary.deterministicSkipped.push(`${filePath} (end marker not found)`)
    return
  }
  let block = src.slice(start, end)
  let changed = false
  for (const [from, to] of replacements) {
    if (block.includes(from)) {
      block = block.replace(from, to)
      summary.deterministicApplied.push(`${filePath}: ${from} -> ${to}`)
      changed = true
    } else if (block.includes(to)) {
      summary.deterministicSkipped.push(`${filePath}: already localized (${to})`)
    }
  }
  if (changed) {
    fs.writeFileSync(filePath, src.slice(0, start) + block + src.slice(end), 'utf8')
  }
}

function walkFiles(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.desktop-build' || entry.name === 'dist' || entry.name === 'lib') {
      continue
    }
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      walkFiles(full, predicate, out)
    } else if (predicate(full)) {
      out.push(full)
    }
  }
  return out
}

function extractBraceBlock(src, openIdx) {
  let depth = 0
  let inStr = null
  let esc = false
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === inStr) inStr = null
    } else {
      if (ch === "'" || ch === '"' || ch === '`') inStr = ch
      else if (ch === '{') depth++
      else if (ch === '}') {
        depth--
        if (depth === 0) return { start: openIdx, end: i, text: src.slice(openIdx, i + 1) }
      }
    }
  }
  return null
}

function parseSimpleTsDict(blockText) {
  const kvs = {}
  const re = /^\s*(['"])([^'"\n]+)\1\s*:\s*(['"])((?:\\.|(?!\3)[^\\\n])*)\3\s*,?\s*$/gm
  for (const m of blockText.matchAll(re)) {
    kvs[m[2]] = m[4].replace(/\\'/g, "'").replace(/\\"/g, '"').replace(/\\n/g, '\n')
  }
  return kvs
}

function escapeSingleQuotedTs(str) {
  return str.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r?\n/g, '\\n')
}

async function auditAndTranslateJsonLocales() {
  const enJsonFiles = []
  for (const root of ['packages', 'vendor']) {
    walkFiles(root, f => f.endsWith(`${path.sep}locale${path.sep}en.json`), enJsonFiles)
  }
  if (fs.existsSync('apps/desktop/installer/locales/en_US.json')) {
    enJsonFiles.push('apps/desktop/installer/locales/en_US.json')
  }

  const pendingEntries = []
  const filePlans = []

  for (const enPath of enJsonFiles) {
    const isInstaller = enPath.endsWith('en_US.json')
    const ruPath = isInstaller
      ? enPath.replace(/en_US\.json$/, 'ru_RU.json')
      : enPath.replace(/en\.json$/, 'ru.json')
    const enObj = JSON.parse(fs.readFileSync(enPath, 'utf8'))
    const ruExists = fs.existsSync(ruPath)
    const ruObj = ruExists ? JSON.parse(fs.readFileSync(ruPath, 'utf8')) : (isInstaller ? { nsisLanguage: 'RUSSIAN', strings: {}, uninstaller: {} } : {})
    const enFlat = flattenObject(enObj)
    const ruFlat = flattenObject(ruObj)

    const missingKeys = Object.keys(enFlat).filter(k => {
      if (isInstaller && k === 'nsisLanguage') return false
      if (k === 'meta.detail' && enFlat[k].endsWith('.md')) return false
      return !(k in ruFlat)
    })

    if (missingKeys.length > 0) {
      filePlans.push({ enPath, ruPath, ruExists, ruObj, enFlat, missingKeys })
      for (const k of missingKeys) {
        pendingEntries.push({ id: `${ruPath}::${k}`, text: enFlat[k] })
      }
    }
  }

  const translatedMap = await translateBatch(pendingEntries)

  for (const plan of filePlans) {
    let appliedHere = 0
    for (const k of plan.missingKeys) {
      const id = `${plan.ruPath}::${k}`
      if (translatedMap[id]) {
        setNested(plan.ruObj, k, translatedMap[id])
        appliedHere++
        summary.jsonKeysTranslated++
      } else {
        summary.missingRemaining.push(`${plan.ruPath} -> ${k} (EN: ${JSON.stringify(plan.enFlat[k])})`)
      }
    }
    if (appliedHere > 0) {
      fs.writeFileSync(plan.ruPath, JSON.stringify(plan.ruObj, null, 2) + '\n', 'utf8')
      if (!plan.ruExists) summary.jsonFilesCreated.push(plan.ruPath)
    }
  }
}

async function auditAndTranslateTsLocales() {
  const tsFiles = []
  for (const root of ['packages', 'apps/desktop/src']) {
    walkFiles(root, f => /(?:^|[\\/])locales?\.ts$/.test(f), tsFiles)
  }

  const pendingEntries = []
  const filePlans = []

  for (const fp of tsFiles) {
    const src = fs.readFileSync(fp, 'utf8')
    const enMatch = src.match(/(?:export\s+)?const\s+en(?:\s*:\s*[^=]+)?\s*=\s*\{/)
    const ruMatch = src.match(/(?:export\s+)?const\s+ru(?:\s*:\s*[^=]+)?\s*=\s*\{/)
    if (!enMatch || !ruMatch) continue
    const enBlock = extractBraceBlock(src, enMatch.index + enMatch[0].length - 1)
    const ruBlock = extractBraceBlock(src, ruMatch.index + ruMatch[0].length - 1)
    if (!enBlock || !ruBlock) continue

    const enKv = parseSimpleTsDict(enBlock.text)
    const ruKv = parseSimpleTsDict(ruBlock.text)
    const missingKeys = Object.keys(enKv).filter(k => !(k in ruKv))
    if (missingKeys.length > 0) {
      filePlans.push({ fp, ruBlock, enKv, missingKeys })
      for (const k of missingKeys) {
        pendingEntries.push({ id: `${fp}::${k}`, text: enKv[k] })
      }
    }
  }

  const translatedMap = await translateBatch(pendingEntries)

  for (const plan of filePlans) {
    const additions = []
    for (const k of plan.missingKeys) {
      const id = `${plan.fp}::${k}`
      if (translatedMap[id]) {
        additions.push(`  '${k}': '${escapeSingleQuotedTs(translatedMap[id])}',`)
        summary.tsKeysTranslated++
      } else {
        summary.missingRemaining.push(`${plan.fp} -> ${k} (EN: ${JSON.stringify(plan.enKv[k])})`)
      }
    }
    if (additions.length > 0) {
      const src = fs.readFileSync(plan.fp, 'utf8')
      const beforeClose = src.slice(0, plan.ruBlock.end)
      const needsComma = !/,\s*$/.test(beforeClose) && !/\{\s*$/.test(beforeClose)
      const insertion = (needsComma ? ',' : '') + '\n' + additions.join('\n') + '\n'
      const updated = beforeClose + insertion + src.slice(plan.ruBlock.end)
      fs.writeFileSync(plan.fp, updated, 'utf8')
    }
  }
}

function configureGitHubAutoUpdate() {
  fs.mkdirSync('apps/desktop/resources', { recursive: true })
  fs.writeFileSync(
    'apps/desktop/resources/app-update.yml',
    [
      'provider: generic',
      `url: ${REPO_URL}`,
      'channel: stable',
      "updaterCacheDirName: '@deepseek-aidsh-desktop-updater'",
      '',
    ].join('\n'),
    'utf8',
  )

  const ebPath = 'apps/desktop/scripts/electron-builder-config.mjs'
  const ebSrc = fs.readFileSync(ebPath, 'utf8')
  const appUpdateEntry =
    "...(packagesWindows ? [{ from: fileURLToPath(new URL('../resources/app-update.yml', import.meta.url)), to: 'app-update.yml' }] : []),"
  if (!ebSrc.includes('app-update.yml')) {
    const trayLine =
      "...(packagesWindows ? [{ from: fileURLToPath(new URL('../resources/tray-windows.ico', import.meta.url)), to: 'tray.ico' }] : []),"
    if (!ebSrc.includes(trayLine)) {
      throw new Error(`Could not locate tray-windows.ico extraResources entry in ${ebPath}`)
    }
    fs.writeFileSync(ebPath, ebSrc.replace(trayLine, `${trayLine}\n      ${appUpdateEntry}`), 'utf8')
  }
}

async function main() {
  // 1. Deterministic RU polish (idempotent across upstream versions)
  const timerRuPath = 'vendor/timer/locale/ru.json'
  if (fs.existsSync('vendor/timer/locale') && !fs.existsSync(timerRuPath)) {
    fs.writeFileSync(
      timerRuPath,
      JSON.stringify(
        {
          meta: {
            title: 'Таймер',
            description: 'Предоставляет другим плагинам отложенное и периодическое выполнение.',
          },
        },
        null,
        2,
      ) + '\n',
      'utf8',
    )
    summary.jsonFilesCreated.push(timerRuPath)
    summary.deterministicApplied.push(`${timerRuPath} (created)`)
  }

  patchRuBlockIdempotent(
    'packages/client/ui-conversation/src/client/locales.ts',
    'export const ru = {',
    'export const pt = {',
    [
      ["'tool.preparing.content': '{kilobytes}KB'", "'tool.preparing.content': '{kilobytes} КБ'"],
      ["'row.input': 'IN'", "'row.input': 'ВВОД'"],
      ["'row.output': 'OUT'", "'row.output': 'ВЫВОД'"],
    ],
  )

  patchRuBlockIdempotent(
    'packages/client/ui-model-selection/src/client/locales.ts',
    'export const ru = {',
    'export const pt = {',
    [["'trigger.team': 'Team'", "'trigger.team': 'Команда'"]],
  )

  patchRuBlockIdempotent(
    'packages/computer-use/cua/src/client/actions/locales.ts',
    'export const ru: Dictionary = {',
    'export const pt:',
    [
      ["'row.input': 'IN'", "'row.input': 'ВВОД'"],
      ["'row.output': 'OUT'", "'row.output': 'ВЫВОД'"],
    ],
  )

  // 2. Scan and auto-translate any newly added untranslated keys in future upstream releases
  await auditAndTranslateJsonLocales()
  await auditAndTranslateTsLocales()

  // 3. Inject GitHub Releases auto-update feed (resources/app-update.yml)
  configureGitHubAutoUpdate()

  // 4. Write report
  const lines = [
    '### Отчёт о русской локализации',
    `- Автоперевод через DeepSeek API: ${summary.llmEnabled ? 'включён' : 'отключён (секрет `DEEPSEEK_API_KEY` не задан)'}`,
    `- Детерминированные правки применены: ${summary.deterministicApplied.length}`,
    `- Создано файлов \`locale/ru.json\`: ${summary.jsonFilesCreated.length}`,
    `- Допереведено ключей JSON: ${summary.jsonKeysTranslated}, TypeScript: ${summary.tsKeysTranslated}`,
    `- Непереведённых ключей осталось: ${summary.missingRemaining.length}`,
  ]
  if (summary.missingRemaining.length > 0) {
    lines.push('', '<details><summary>Список непереведённых ключей</summary>', '')
    for (const item of summary.missingRemaining.slice(0, 100)) {
      lines.push(`- \`${item}\``)
    }
    lines.push('', '</details>')
  }
  const report = lines.join('\n') + '\n'
  fs.writeFileSync(REPORT_PATH, report, 'utf8')
  console.log(report)
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
