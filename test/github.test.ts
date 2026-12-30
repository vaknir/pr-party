import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { remoteId } from '../src/checkout.ts'
import { claudeArgs } from '../src/claude.ts'
import type { Env } from '../src/exec.ts'
import { commentableLines, GhCli } from '../src/github.ts'

/** A `gh` that writes down how it was called. */
async function fakeGh(answer: string, exit = 0) {
  const dir = await mkdtemp(join(tmpdir(), 'gh-'))
  await writeFile(join(dir, 'answer'), answer)
  await writeFile(join(dir, 'gh'), `#!/bin/sh\nprintf '%s\\n' "$@" > ${dir}/args\ncat > ${dir}/body\ncat ${dir}/answer ${exit ? '>&2' : ''}\nexit ${exit}\n`)
  await chmod(join(dir, 'gh'), 0o755)
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` } as Env
  return { gh: new GhCli(async () => env, async () => 'git.corp.example'), args: () => readFile(join(dir, 'args'), 'utf8'), body: async () => JSON.parse(await readFile(join(dir, 'body'), 'utf8')) }
}

test('a review is a comment, never an approval, and goes to the chosen host', async () => {
  const f = await fakeGh('{}')
  await f.gh.review({ repo: 'a/b', number: 7 }, { sha: 'abc', body: 'hi', comments: [{ path: 'x.js', line: 3, body: 'y' }] })
  assert.equal(await f.args(), '--hostname\ngit.corp.example\n-X\nPOST\nrepos/a/b/pulls/7/reviews\n--input\n-\n'.replace(/^/, 'api\n'))
  assert.deepEqual(await f.body(), { commit_id: 'abc', event: 'COMMENT', body: 'hi', comments: [{ path: 'x.js', line: 3, body: 'y', side: 'RIGHT' }] })
})
test('odd repository names never reach the command', async () => {
  const f = await fakeGh('{}')
  await assert.rejects(f.gh.updateComment({ repo: '../user', number: 1 }, 1, ''), /Unexpected/)
})
test('a missing sign-in is said in plain words', async () => {
  const f = await fakeGh('To get started with GitHub CLI, please run:  gh auth login', 4)
  await assert.rejects(f.gh.me(), /signed out of GitHub.*gh auth login --hostname git.corp.example/)
})
test('line comments only land on lines the diff shows', () => {
  const lines = commentableLines('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n one\n---- old\n+++ new\n three\ndiff --git a/y b/y\ndeleted file mode 100644\n--- a/y\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n')
  assert.deepEqual([...lines].map(([f, l]) => [f, [...l]]), [['x', [1, 2, 3]]])
})
test('the same repository is recognised over SSH and HTTPS', () => {
  for (const url of ['git@git.corp.example:A/b.git', 'https://git.corp.example/a/b', 'ssh://git@git.corp.example:2222/a/b.git']) assert.equal(remoteId(url), 'git.corp.example/a/b')
})
test('an agent never gets a shell, the web or MCP servers', () => {
  for (const job of ['review', 'fix'] as const) {
    const args = claudeArgs({ job, schema: {}, model: '' })
    assert.doesNotMatch(args[args.indexOf('--tools') + 1]!, /Bash|Web/)
    assert.ok(args.includes('--strict-mcp-config'))
    assert.equal(args[args.indexOf('--setting-sources') + 1], 'user')
  }
})
