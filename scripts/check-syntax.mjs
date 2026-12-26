import { execFileSync, spawnSync } from 'node:child_process'

const files = execFileSync('git', ['ls-files', '-z', '--', '*.js', '*.mjs'], { encoding: 'utf8' })
  .split('\0').filter(Boolean)

if (!files.length) throw new Error('未找到 Git 跟踪的 JavaScript 文件')
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
console.log('语法检查通过，共 ' + files.length + ' 个文件')
