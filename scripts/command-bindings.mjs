import {spawnSync} from 'node:child_process'
import {readFileSync, writeFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {rustTestArgs, rustTestEnv} from './rust-test.mjs'

// Regenerate the Tauri Specta command bindings, or verify they are up to date.
//
//   node scripts/command-bindings.mjs update
//   node scripts/command-bindings.mjs check
//
// The binding file is a build contract, not a runtime guarantee: `cargo test`
// includes commands whose cfg also lists `test`, so the generated surface is a
// superset of the default `external-desktop-plugins` build.
//
// The file keeps tauri-specta's raw output. It is machine-generated and excluded
// from `format` / `format:check` (see package.json), so formatter changes never
// rewrite generated code; the check compares raw output byte for byte.
const root = fileURLToPath(new URL('..', import.meta.url))
const bindingsPath = 'src/services/bindings.gen.ts'
const baselinePath = 'scripts/command-bindings-baseline.json'
const mode = process.argv[2] ?? 'check'
if (!['update', 'check'].includes(mode)) {
  console.error('Usage: node scripts/command-bindings.mjs <update|check>')
  process.exit(2)
}

function run(program, args, options = {}) {
  const result = spawnSync(program, args, {cwd: root, stdio: 'inherit', ...options})
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

function git(args) {
  const result = spawnSync('git', args, {cwd: root, encoding: 'utf8'})
  if (result.error) throw result.error
  return {status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim()}
}

function macroBlock(file, marker) {
  const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
  const start = text.indexOf(marker)
  if (start < 0) throw new Error(`Missing ${marker} in ${file}`)
  let depth = 1
  for (let index = start + marker.length; index < text.length; index++) {
    if (text[index] === '[') depth++
    else if (text[index] === ']') {
      depth--
      if (depth === 0) return text.slice(start + marker.length, index)
    }
  }
  throw new Error(`Unclosed ${marker} in ${file}`)
}

function splitTopLevel(block) {
  const parts = []
  let depth = 0
  let current = ''
  for (const character of block) {
    if (character === '[' || character === '(' || character === '<' || character === '{') depth++
    else if (character === ']' || character === ')' || character === '>' || character === '}') depth--
    if (character === ',' && depth === 0) {
      parts.push(current)
      current = ''
    } else current += character
  }
  parts.push(current)
  return parts
}

function commandNames(file, marker) {
  return new Set(
    splitTopLevel(macroBlock(file, marker))
      .map(part => part.replace(/#\[[^\]]*\]/g, '').trim())
      .filter(Boolean)
      .map(path => path.split('::').pop())
  )
}

function updateBaseline(uncovered) {
  writeFileSync(new URL(`../${baselinePath}`, import.meta.url), `${JSON.stringify({uncovered}, null, 2)}\n`)
}

function checkBaseline(uncovered) {
  const expected = JSON.parse(readFileSync(new URL(`../${baselinePath}`, import.meta.url), 'utf8')).uncovered
  const actual = new Set(uncovered)
  const expectedSet = new Set(expected)
  const added = [...actual].filter(name => !expectedSet.has(name))
  const removed = [...expectedSet].filter(name => !actual.has(name))
  if (!added.length && !removed.length) return
  console.error('Command binding coverage changed. Run `npm run bindings:update` and commit the baseline.')
  if (added.length) console.error(`  not collected yet: ${added.join(', ')}`)
  if (removed.length) console.error(`  now collected: ${removed.join(', ')}`)
  process.exit(1)
}

// The exporter test is `#[ignore]`d so a plain `cargo test` never rewrites the
// checked-in file; ask libtest to run ignored tests here.
run('cargo', rustTestArgs(['export_bindings', '--', '--ignored']), {
  env: rustTestEnv()
})

const handler = commandNames('src-tauri/src/lib.rs', 'generate_handler![')
const collected = commandNames('src-tauri/src/bindings.rs', 'collect_commands![')
const stray = [...collected].filter(name => !handler.has(name))
if (stray.length) {
  console.error(`Commands collected for bindings but missing from generate_handler!: ${stray.join(', ')}`)
  process.exit(1)
}
const uncovered = [...handler].filter(name => !collected.has(name)).sort()

if (mode === 'update') {
  updateBaseline(uncovered)
  console.log(`Bindings updated; ${collected.size} collected, ${uncovered.length} still pending.`)
} else {
  const drift = git(['status', '--porcelain', '--', bindingsPath])
  if (drift.status !== 0) throw new Error(drift.stderr)
  if (drift.stdout) {
    console.error(`${bindingsPath} is stale. Run \`npm run bindings:update\` and commit the result.`)
    process.exit(1)
  }
  checkBaseline(uncovered)
  console.log(`Bindings up to date; ${collected.size} collected, ${uncovered.length} still pending.`)
}
