import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const docsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = path.resolve(docsRoot, '..')
const repo = 'https://github.com/satyaudaybandaru/agens-runtime'

const v2Plan =
  `${repo}/blob/main/v2_docs/v2.2/ACTION-PLAN.md`
const v21 = `${repo}/blob/main/v2_docs/V2.1.md`

const mirrors = [
  {
    label: 'INSTALL.md → full-install.md',
    from: path.join(repoRoot, 'INSTALL.md'),
    to: path.join(docsRoot, 'full-install.md'),
    transform(source) {
      const withNote = source.replace(
        /^(# .+\r?\n)/,
        `$1\n> This page mirrors the repository installation manual. The source of truth is [\`INSTALL.md\`](${repo}/blob/main/INSTALL.md).\n`
      )
      return withNote.replace(
        /\]\(README\.md#install-with-an-ai-agent\)/g,
        `](${repo}#install-with-an-ai-agent)`
      )
    }
  },
  {
    label: 'reference-template/README.md → reference/index.md',
    from: path.join(repoRoot, 'reference-template', 'README.md'),
    to: path.join(docsRoot, 'reference', 'index.md'),
    transform(source) {
      return source
        .replace(/\]\(AGENTS\.md\)/g, '](agents.md)')
        .replace(/\]\(\.\.\/\.\.\/v2_docs\/v2\.2\/ACTION-PLAN\.md\)/g, `](${v2Plan})`)
        .replace(/\]\(\.\.\/v2_docs\/V2\.1\.md\)/g, `](${v21})`)
    }
  },
  {
    label: 'reference-template/AGENTS.md → reference/agents.md',
    from: path.join(repoRoot, 'reference-template', 'AGENTS.md'),
    to: path.join(docsRoot, 'reference', 'agents.md'),
    transform(source) {
      return source
    }
  }
]

let copied = 0

for (const mirror of mirrors) {
  if (!fs.existsSync(mirror.from)) {
    console.warn(`skip ${mirror.label}: source not found`)
    continue
  }

  const source = fs.readFileSync(mirror.from, 'utf8')
  fs.mkdirSync(path.dirname(mirror.to), { recursive: true })
  fs.writeFileSync(mirror.to, mirror.transform(source))
  copied += 1
}

if (copied) {
  console.log(`Synced ${copied} mirrored page(s) from the repository root.`)
}
