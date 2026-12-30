// Makes the trial's small project as a normal Git folder, for a test with two real people:
//   node dev/test-repo.mjs ~/party-test
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DEMO } from '../src/demo.ts'

const dir = resolve(process.argv[2] ?? 'party-test')
if (existsSync(dir)) { console.error(`${dir} already exists. Choose a new folder.`); process.exit(1) }
mkdirSync(dir, { recursive: true })
const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: ['ignore', 'ignore', 'inherit'] })
const write = (files, message) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  git('add', '-A')
  git('commit', '-m', message)
}
git('init', '-b', 'main')
write(DEMO.base, 'Start')
git('checkout', '-b', DEMO.branch)
write(DEMO.change, DEMO.title)
git('checkout', 'main')
console.log(`Ready: ${dir}, with the change on the branch ${DEMO.branch}.`)
