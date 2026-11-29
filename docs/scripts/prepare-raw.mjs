import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const docsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const publicDir = path.join(docsRoot, 'public')
const rawDir = path.join(publicDir, 'raw')

const base = (process.env.DOCS_BASE || '/agens-runtime/').replace(/\/?$/, '/')
const siteUrl = (
  process.env.DOCS_SITE_URL || `https://satyaudaybandaru.github.io${base}`
).replace(/\/?$/, '/')

const skippedDirectories = new Set([
  '.git',
  '.vitepress',
  'node_modules',
  'public',
  'scripts',
  'deploy',
  'assets'
])

const preferredOrder = [
  'index.md',
  'user/quickstart.md',
  'user/what-is-agens.md',
  'user/features.md',
  'user/how-it-works.md',
  'user/index.md',
  'user/using-agens.md',
  'user/environment-variables.md',
  'user/cloud-and-gpu.md',
  'user/troubleshooting.md',
  'MANUAL.md',
  'architecture.md',
  'full-install.md',
  'reference/index.md',
  'reference/agents.md'
]

const skippedFiles = new Set(['README.md', 'user/README.md'])

function walk(directory) {
  const entries = fs.readdirSync(directory, { withFileTypes: true })
  const files = []

  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.name !== '.') continue
    const absolute = path.join(directory, entry.name)

    if (entry.isDirectory()) {
      if (skippedDirectories.has(entry.name)) continue
      files.push(...walk(absolute))
      continue
    }

    if (entry.isFile() && entry.name.endsWith('.md')) {
      const relative = path.relative(docsRoot, absolute).split(path.sep).join('/')
      if (!skippedFiles.has(relative)) files.push(absolute)
    }
  }

  return files
}

function splitFrontmatter(source) {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (!match) return { data: {}, body: source }

  const data = {}
  for (const line of match[1].split(/\r?\n/)) {
    const field = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (!field) continue
    data[field[1]] = field[2].replace(/^['"]|['"]$/g, '')
  }

  return { data, body: source.slice(match[0].length) }
}

function stripComponents(body) {
  return body
    .replace(/<script\s+setup>[\s\S]*?<\/script>\s*/g, '')
    .replace(/^<div class="home-body[^"]*">\s*$/gm, '')
    .replace(/<\/div>\s*$/, '')
    .replace(/^<[A-Z][A-Za-z0-9]*\b[^>]*\/>\s*$/gm, '')
    .replace(/^<[A-Z][A-Za-z0-9]*\b[^>]*>\s*<\/[A-Z][A-Za-z0-9]*>\s*$/gm, '')
    .replace(/\n{4,}/g, '\n\n\n')
    .trimStart()
}

function normalizeRoute(relativePath) {
  let route = relativePath.replace(/\\/g, '/').replace(/\.md$/, '')

  if (route === 'index') return ''
  if (route.endsWith('/index')) route = route.slice(0, -'index'.length)
  if (route.endsWith('/README')) route = route.slice(0, -'README'.length)

  return route
}

function rewriteMarkdownLinks(body, relativePath) {
  return body.replace(/\]\(([^)\s]+)\)/g, (match, target) => {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(target)) return match

    const hashIndex = target.indexOf('#')
    const filePart = hashIndex === -1 ? target : target.slice(0, hashIndex)
    const hash = hashIndex === -1 ? '' : target.slice(hashIndex)

    if (!filePart.endsWith('.md')) return match

    const directory = path.posix.dirname(relativePath.split(path.sep).join('/'))
    let resolved = path.posix.normalize(path.posix.join(directory, filePart))
    resolved = normalizeRoute(resolved.replace(/\.md$/, ''))

    return `](${siteUrl}${resolved}${hash})`
  })
}

function firstHeading(body) {
  const heading = body.match(/^#\s+(.+)$/m)
  return heading ? heading[1].replace(/[*_`]/g, '').trim() : ''
}

function firstParagraph(body) {
  const withoutCode = body.replace(/```[\s\S]*?```/g, '')
  const blocks = withoutCode.split(/\n\s*\n/)

  for (const block of blocks) {
    const text = block
      .replace(/^#.*$/gm, '')
      .replace(/^>[!\s]*/gm, '')
      .replace(/^<!--[\s\S]*?-->\s*/gm, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/[`*_]/g, '')
      .trim()

    if (text.length > 40) return text.replace(/\s+/g, ' ').slice(0, 240)
  }

  return ''
}

function escapeLinkText(value) {
  return value.replace(/[[\]]/g, '')
}

fs.rmSync(rawDir, { recursive: true, force: true })
fs.mkdirSync(rawDir, { recursive: true })

const pages = walk(docsRoot).map((absolute) => {
  const relativePath = path.relative(docsRoot, absolute).split(path.sep).join('/')
  const source = fs.readFileSync(absolute, 'utf8')
  const { data, body } = splitFrontmatter(source)
  let clean = rewriteMarkdownLinks(stripComponents(body), relativePath)

  if (!/^#\s+/m.test(clean) && data.title) {
    clean = `# ${data.title}\n\n${clean}`
  }

  const rawPath = path.join(rawDir, relativePath)
  fs.mkdirSync(path.dirname(rawPath), { recursive: true })
  fs.writeFileSync(rawPath, clean)

  return {
    relativePath,
    title: data.title || firstHeading(body) || relativePath,
    description: data.description || firstParagraph(body)
  }
})

const rank = new Map(preferredOrder.map((file, index) => [file, index]))
pages.sort((a, b) => {
  const aRank = rank.has(a.relativePath) ? rank.get(a.relativePath) : 1000
  const bRank = rank.has(b.relativePath) ? rank.get(b.relativePath) : 1000
  return aRank - bRank || a.relativePath.localeCompare(b.relativePath)
})

const llms = [
  '# agens',
  '',
  '> agens is an MCP-native environment broker. It installs containerized Linux environments and exposes a desktop, shell, skills, and workflows to any MCP-capable agent.',
  '',
  '## Documentation',
  ''
]

for (const page of pages) {
  const url = `${siteUrl}${normalizeRoute(page.relativePath)}`
  const description = page.description ? `: ${page.description}` : ''
  llms.push(`- [${escapeLinkText(page.title)}](${url})${description}`)
}

llms.push('', '## Raw markdown', '', 'Every page is available as clean markdown under `/raw/`.', '')

fs.writeFileSync(path.join(publicDir, 'llms.txt'), `${llms.join('\n')}\n`)

const full = [
  '# agens — full documentation',
  '',
  `Source: ${siteUrl}`,
  '',
  'This file concatenates the agens documentation for offline reading and language models.',
  ''
]

for (const page of pages) {
  const raw = fs.readFileSync(path.join(rawDir, page.relativePath), 'utf8')
  full.push('---', '', `# ${page.title}`, '', `Source: ${siteUrl}raw/${page.relativePath}`, '', raw, '')
}

fs.writeFileSync(path.join(publicDir, 'llms-full.txt'), `${full.join('\n')}\n`)

fs.writeFileSync(
  path.join(publicDir, 'robots.txt'),
  ['User-agent: *', 'Allow: /', `Sitemap: ${siteUrl}sitemap.xml`, ''].join('\n')
)

console.log(`Prepared ${pages.length} markdown pages, llms.txt, llms-full.txt, and robots.txt.`)
