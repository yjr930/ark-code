import fs from 'node:fs'
import path from 'node:path'

const root = 'docs'
const files = []
function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name)
    if (e.isDirectory()) walk(p)
    else if (e.name.endsWith('.md')) files.push(p)
  }
}
walk(root)

const re = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
let total = 0, broken = 0
for (const f of files.sort()) {
  const text = fs.readFileSync(f, 'utf8')
  const lines = text.split('\n')
  lines.forEach((line, i) => {
    let m
    re.lastIndex = 0
    while ((m = re.exec(line))) {
      const raw = m[1]
      if (/^(https?:|mailto:|#|data:)/.test(raw)) continue
      const target = raw.split('#')[0]
      if (!target) continue
      total++
      const resolved = path.normalize(path.join(path.dirname(f), decodeURIComponent(target)))
      if (!fs.existsSync(resolved)) {
        broken++
        console.log(`BROKEN ${f}:${i + 1} -> ${raw}  (resolved ${resolved})`)
      }
    }
  })
}
console.log(`total relative links: ${total}, broken: ${broken}`)
