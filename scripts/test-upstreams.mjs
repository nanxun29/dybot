import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'
const root = fileURLToPath(new URL('../', import.meta.url))
const name = process.argv.find(arg=>arg.startsWith('--project='))?.slice(10) ?? 'dsh-douyin'
const projects = {
  'dsh-douyin': {cwd:'vendor/dsh-douyin',glob:'tests/*.test.mjs',preload:true},
  'dsh-douyin-agent': {cwd:'vendor/dsh-douyin-agent',glob:'tests/*.test.mjs'},
  'dsh-bot-v2': {cwd:'vendor/dsh-bot-v2/dsh-aurabot',glob:'test/douyin*.test.js'},
}
const project = projects[name]
if (!project) throw Error('Unknown upstream project')
const docker = process.platform === 'win32' && !process.argv.includes('--native')
const preload = project.preload ? ['--import',docker?'file:///work/scripts/upstream-preload.mjs':pathToFileURL(join(root,'scripts/upstream-preload.mjs')).href] : []
const nodeArgs = [...preload,'--test',project.glob]
const command = docker ? 'docker' : process.execPath
const args = docker ? ['run','--rm','--network','none','--mount',`type=bind,source=${root.replace(/[\\/]$/,'')},target=/work,readonly`,'--workdir',`/work/${project.cwd}`,'--entrypoint','node',process.env.DYBO_TEST_IMAGE||'dsh-aurabot-douyin/app:local',...nodeArgs] : nodeArgs
const result = spawnSync(command,args,{cwd:docker?root:join(root,project.cwd),stdio:'inherit',windowsHide:true})
if (result.error) throw result.error
process.exitCode = result.status ?? 1
