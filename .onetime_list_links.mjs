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
for (const f of files.sort()) {
  const lines = fs.readFileSync(f, 'utf8').split('\n')
  lines.forEach((line, i) => {
    let m
    re.lastIndex = 0
    while ((m = re.exec(line))) {
      const raw = m[1]
      if (/^(https?:|mailto:|#|data:)/.test(raw)) continue
      console.log(`${f}:${i + 1}  ${raw}`)
    }
  })
}
