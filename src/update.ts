/** Minimal GitHub Release updater for the installed plugin copy. */
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { WORKBUDDY_VERSION } from './version.ts'

const API_URL = 'https://api.github.com/repos/Faide-cyber/dsh-workbuddy/releases/latest'
const PACKAGE_ROOT = dirname(fileURLToPath(import.meta.url))
const INSTALL_ROOT = dirname(PACKAGE_ROOT)
const COPY_ENTRIES = ['lib', 'docs', 'package.json', 'README.md', 'README.zh.md', 'CHANGELOG.md', 'CHANGELOG.en.md', 'LICENSE', 'cordis.patch.yml']
interface ReleaseInfo { tag: string; assetUrl: string }

function isNewer(left: string, right: string): boolean {
  const a = left.split('.').map(Number)
  const b = right.split('.').map(Number)
  return (a[0] ?? 0) > (b[0] ?? 0) || a[0] === b[0] && ((a[1] ?? 0) > (b[1] ?? 0) || a[1] === b[1] && (a[2] ?? 0) > (b[2] ?? 0))
}

function getJson(url: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const request = fetch(url, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': `dsh-workbuddy/${WORKBUDDY_VERSION}` } })
    void request.then(async response => {
      if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`)
      resolve(await response.json())
    }).catch(reject)
  })
}

export async function checkGitHubUpdate(): Promise<{ state: string; version?: string; reason?: string }> {
  try {
    const release = await getJson(API_URL)
    const tag = typeof release?.tag_name === 'string' ? release.tag_name.replace(/^v/u, '') : ''
    if (!/^\d+\.\d+\.\d+$/u.test(tag)) throw new Error('latest release has no stable version')
    const asset = Array.isArray(release.assets)
      ? release.assets.find((item: any) => typeof item?.browser_download_url === 'string' && item.browser_download_url.endsWith('.tgz'))
      : undefined
    if (asset === undefined) throw new Error('release has no tgz asset')
    return isNewer(tag, WORKBUDDY_VERSION) ? { state: 'available', version: tag } : { state: 'up-to-date', version: tag }
  } catch (error: unknown) {
    return { state: 'error', reason: error instanceof Error ? error.message : String(error) }
  }
}

async function latestRelease(): Promise<ReleaseInfo> {
  const release = await getJson(API_URL)
  const tag = typeof release?.tag_name === 'string' ? release.tag_name.replace(/^v/u, '') : ''
  if (!/^\d+\.\d+\.\d+$/u.test(tag)) throw new Error('latest release has no stable version')
  const asset = Array.isArray(release.assets)
    ? release.assets.find((item: any) => typeof item?.browser_download_url === 'string' && item.browser_download_url.endsWith('.tgz'))
    : undefined
  if (asset === undefined) throw new Error('release has no tgz asset')
  return { tag, assetUrl: asset.browser_download_url }
}

export async function updateFromGitHub(): Promise<{ state: string; version?: string; reason?: string }> {
  try {
    const { tag, assetUrl } = await latestRelease()
    if (!isNewer(tag, WORKBUDDY_VERSION)) return { state: 'up-to-date', version: tag }
    const response = await fetch(assetUrl, { headers: { 'User-Agent': `dsh-workbuddy/${WORKBUDDY_VERSION}` } })
    if (!response.ok) throw new Error(`download HTTP ${response.status}`)
    const bytes = Buffer.from(await response.arrayBuffer())
    const updateRoot = join(resolveDshHome(), 'storages', 'dsh-workbuddy', 'updates', tag)
    rmSync(updateRoot, { recursive: true, force: true })
    mkdirSync(updateRoot, { recursive: true })
    const tgz = join(updateRoot, basename(assetUrl))
    writeFileSync(tgz, bytes)
    const result = spawnSync('npm.cmd', ['install', '--prefix', updateRoot, '--ignore-scripts', '--no-package-lock', tgz], { encoding: 'utf8', timeout: 120_000, shell: true })
    if (result.status !== 0) throw new Error((result.stderr || result.stdout || 'npm install failed').slice(-500))
    const staged = join(updateRoot, 'node_modules', 'dsh-workbuddy')
    const manifest = JSON.parse(readFileSync(join(staged, 'package.json'), 'utf8')) as { version?: string }
    if (manifest.version !== tag) throw new Error('downloaded package version mismatch')
    for (const entry of COPY_ENTRIES) cpSync(join(staged, entry), join(INSTALL_ROOT, entry), { recursive: true, force: true })
    return { state: 'updated', version: tag }
  } catch (error: unknown) {
    return { state: 'error', reason: error instanceof Error ? error.message : String(error) }
  }
}
