// 把 build.sh 打好的版本上传到网站的 R2 存储桶。
// 用法: node scripts/plus/release/publish.mjs dist-release/v2.273.3-plus.1 [--local]
//   网站是单独的项目，默认在本仓库旁边的 quickpanel-site，放在别处时用 SITE_DIR=目录 指定；要先装好它的依赖
//   第一次还要在网站目录执行 npx wrangler login 和 npx wrangler r2 bucket create quickpanel-releases
//   --local 只放进本机的模拟存储，配合网站的 pnpm preview:cf 试用，不碰 Cloudflare 账户
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2), local = args.includes('--local'), arg = args.find(a => !a.startsWith('--'))
const stop = m => { console.error(m); process.exit(1) }
if (!arg) stop('用法: node scripts/plus/release/publish.mjs 版本目录 [--local]')
const dir = resolve(arg), tag = basename(dir)
if (!/^v\d+\.\d+\.\d+-plus\.\d+$/.test(tag) || !existsSync(join(dir, 'release.json'))) stop(`${dir} 不是 build.sh 打好的版本目录`)

const site = resolve(process.env.SITE_DIR || fileURLToPath(new URL('../../../../quickpanel-site', import.meta.url))), bin = join(site, 'node_modules/wrangler/bin/wrangler.js')
if (!existsSync(bin)) stop(`${site} 里没有 wrangler。请先装好网站的依赖，或用 SITE_DIR 指定网站目录`)
const bucket = process.env.BUCKET || 'quickpanel-releases', where = local ? '--local' : '--remote'
const wrangler = (...a) => spawnSync(process.execPath, [bin, 'r2', 'object', ...a, where], { cwd: site, encoding: 'utf8', maxBuffer: 1 << 26 })
const put = (key, file) => {
  for (let i = 1; ; i++) {
    const r = wrangler('put', `${bucket}/${key}`, '--file', file)
    if (r.status === 0) return console.log(`已上传 ${key}`)
    if (i === 3) stop(`上传 ${key} 失败，已停止。最新版本没有切换，修好后重新执行即可。\n${r.stderr || r.stdout}`)
  }
}

// 上传前再核对一遍，坏文件不外传
const release = JSON.parse(readFileSync(join(dir, 'release.json'), 'utf8')), sums = readFileSync(join(dir, 'checksums.txt'), 'utf8')
if (release.version !== tag) stop('release.json 里的版本号和目录名不一致')
for (const f of release.files) {
  const got = createHash('sha256').update(readFileSync(join(dir, f.name))).digest('hex')
  if (got !== f.sha256 || !sums.includes(`${got}  ${f.name}`)) stop(`${f.name} 和校验表对不上，请重新打包`)
}
for (const n of ['api', 'agent', 'cli', 'mcp']) for (const a of ['amd64', 'arm64']) {
  if (!release.files.some(f => f.name === `dockpanel-${n}-linux-${a}`)) { const m = `缺少 dockpanel-${n}-linux-${a}`; local ? console.warn(m) : stop(`${m}，两种处理器都要编译`) }
}

const tmp = mkdtempSync(join(tmpdir(), 'dpplus-publish-'))
try {
  const old = join(tmp, 'versions.json'), r = wrangler('get', `${bucket}/versions.json`, '--file', old)
  let list = []
  if (r.status === 0 && existsSync(old)) list = JSON.parse(readFileSync(old, 'utf8'))
  // 只有明确说“没有这个文件”才当成第一次发布，其他错误不能把版本列表清空
  else if (!/does not exist|not found|404|10007/i.test(r.stderr + r.stdout)) stop(`读不到现有的版本列表，已停止\n${r.stderr || r.stdout}`)
  const same = list.find(v => v.version === tag)
  if (same && JSON.stringify(same.files) !== JSON.stringify(release.files)) stop(`${tag} 已经发布过，内容不一样。请换一个序号重新打包`)
  for (const n of readdirSync(dir)) put(`${tag}/${n}`, join(dir, n))
  const num = v => v.match(/\d+/g).map(Number), newer = (a, b) => { const x = num(a), y = num(b); for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return y[i] - x[i]; return 0 }
  const all = [release, ...list.filter(v => v.version !== tag)].sort((a, b) => newer(a.version, b.version))
  writeFileSync(join(tmp, 'v.json'), JSON.stringify(all)); writeFileSync(join(tmp, 'l.json'), JSON.stringify(all[0])); writeFileSync(join(tmp, 'l.txt'), all[0].version + '\n')
  // 文件都到齐了才切换最新版本
  put('versions.json', join(tmp, 'v.json')); put('latest.json', join(tmp, 'l.json')); put('latest.txt', join(tmp, 'l.txt'))
  console.log(`完成，最新版本是 ${all[0].version}${local ? '（仅本机）' : ''}`)
} finally { rmSync(tmp, { recursive: true, force: true }) }
