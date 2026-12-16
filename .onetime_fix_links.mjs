import fs from 'node:fs'
import path from 'node:path'

const edits = [
  ['docs/archive/design/component-release-model.md', /\]\(\.\.\/standard\/README\.md/g, '](../../standard/README.md'],
  ['docs/archive/research/2026-12-11-component-release-notes.md', /\]\(\.\.\/standard\/README\.md/g, '](../../standard/README.md'],
  ['docs/archive/research/agent-release-process-design.md', /\]\(\.\.\/standard\/README\.md/g, '](../../standard/README.md'],
  ['docs/archive/research/agents-ide-parity-2026-12-13.md', /\]\(\.\.\/standard\/README\.md/g, '](../../standard/README.md'],
  ['docs/archive/research/pi-ark-0.1.22-dev.5-arkcode-adaptation.md', /\]\(\.\.\/standard\/README\.md/g, '](../../standard/README.md']
]
for (const [file, re, rep] of edits) {
  const before = fs.readFileSync(file, 'utf8')
  const after = before.replace(re, rep)
  if (before !== after) {
    fs.writeFileSync(file, after)
    console.log(`edited ${file}`)
  }
}
for (const f of ['ide-features.md', 'service-capabilities.md', 'visual-spec-2.md', 'web-features.md']) {
  const file = path.join('docs/archive/research/parity-2026-12-13', f)
  const before = fs.readFileSync(file, 'utf8')
  const after = before.replace(/\]\(\.\.\/\.\.\/standard\/README\.md/g, '](../../../standard/README.md')
  if (before !== after) {
    fs.writeFileSync(file, after)
    console.log(`edited ${file}`)
  }
}
