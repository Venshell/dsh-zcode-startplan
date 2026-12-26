import { execFileSync } from 'node:child_process'

const [archive, tag] = process.argv.slice(2)
if (!archive || !tag?.startsWith('v') || tag.length < 2) {
  throw new Error('用法：node scripts/verify-release-package.mjs <tarball> <v标签>')
}
const manifest = JSON.parse(execFileSync('tar', ['-xOf', archive, 'package/package.json'], {
  encoding: 'utf8',
  maxBuffer: 1024 * 1024,
}))
const expected = tag.slice(1)
if (manifest.version !== expected || manifest.dsh?.version !== expected) {
  throw new Error('发布包版本与标签不一致')
}
console.log('发布包版本验证通过：' + expected)
