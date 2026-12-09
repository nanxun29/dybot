import { readFileSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
const root = fileURLToPath(new URL('../vendor/', import.meta.url))
const lock = JSON.parse(readFileSync(join(root, 'upstreams.lock.json'), 'utf8'))
let total = 0
for (const upstream of lock.upstreams) {
  const directory = join(root, upstream.directory)
  const actual = readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
  if (actual.length !== upstream.files.length) throw Error(`${upstream.directory}: source file count changed`)
  for (const file of upstream.files) {
    const bytes = readFileSync(join(directory, file.path))
    const digest = createHash('sha256').update(bytes).digest('hex')
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
    if (file.gitBlob && blob !== file.gitBlob) throw Error(`${upstream.directory}/${file.path}: Git blob differs from source commit`)
    if (digest !== file.sha256) throw Error(`${upstream.directory}/${file.path}: upstream source modified`)
  }
  total += actual.length
  console.log(`${upstream.directory}: ${actual.length} original files verified @ ${upstream.commit}`)
}
console.log(`Verified ${total} upstream files; none removed or changed.`)
