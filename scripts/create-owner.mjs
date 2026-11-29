#!/usr/bin/env node
/**
 * 管理画面の最初のオーナーアカウントを作る。
 *   npm run create-owner            … ローカル（wrangler dev 用）のD1に作る
 *   npm run create-owner -- --remote … 本番のD1に作る
 * パスワードはこの場でハッシュ化（PBKDF2-SHA256・10万回。Worker側と同じ形式）し、平文はどこにも保存しない。
 */
import { pbkdf2Sync, randomBytes, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { rmSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const remote = process.argv.includes('--remote')
const DB_NAME = 'line-mobile-order'

function ask(question, { hidden = false } = {}) {
  return new Promise(resolve => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true })
    if (hidden) {
      rl._writeToOutput = s => {
        if (s.includes(question)) process.stdout.write(s)
        else if (s.includes('\n') || s.includes('\r')) process.stdout.write('\n')
        else process.stdout.write('*')
      }
    }
    rl.question(question, answer => {
      rl.close()
      if (hidden) process.stdout.write('\n')
      resolve(answer.trim())
    })
  })
}

const b64url = buf => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const sql = s => `'${String(s).replace(/'/g, "''")}'`

console.log(`オーナーアカウントを${remote ? '本番（--remote）' : 'ローカル'}のD1に作成します。`)
const loginId = await ask('ログインID（英数字・. _ @ -、3文字以上）: ')
if (!/^[A-Za-z0-9._@-]{3,64}$/.test(loginId)) {
  console.error('ログインIDの形式が正しくありません。')
  process.exit(1)
}
const displayName = (await ask('表示名: ')) || loginId
const password = await ask('パスワード（10文字以上・入力は表示されません）: ', { hidden: true })
if (password.length < 10) {
  console.error('パスワードは10文字以上にしてください。')
  process.exit(1)
}
const again = await ask('パスワード（確認）: ', { hidden: true })
if (password !== again) {
  console.error('パスワードが一致しません。')
  process.exit(1)
}

const iterations = 100000
const salt = randomBytes(16)
const hash = pbkdf2Sync(password, salt, iterations, 32, 'sha256')
const passwordHash = `pbkdf2-sha256$${iterations}$${b64url(salt)}$${b64url(hash)}`
const now = new Date().toISOString()
const file = '.owner-seed.sql'
writeFileSync(
  file,
  `INSERT INTO staff (id, login_id, display_name, password_hash, role, is_active, created_at, updated_at) VALUES (${sql(randomUUID())}, ${sql(loginId)}, ${sql(displayName)}, ${sql(passwordHash)}, 'owner', 1, ${sql(now)}, ${sql(now)});\n`,
)
try {
  // --yes: 本番D1へのファイル実行で出る確認（Y/n）を自動で通す
  const args = ['wrangler', 'd1', 'execute', DB_NAME, remote ? '--remote' : '--local', `--file=${file}`, '--yes']
  const r = spawnSync('npx', args, { stdio: 'inherit', shell: process.platform === 'win32' })
  if (r.status !== 0) {
    console.error('作成に失敗しました。同じログインIDがすでにある場合も失敗します。')
    process.exitCode = r.status ?? 1
  } else {
    console.log(`作成しました。管理画面（/admin/）に「${loginId}」でログインできます。`)
  }
} finally {
  // process.exit() を呼ぶと finally が動かないので、exitCode で終了コードだけ設定する
  rmSync(file, { force: true })
}
