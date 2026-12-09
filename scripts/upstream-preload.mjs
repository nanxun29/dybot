import { registerHooks, createRequire } from 'node:module'
const playwright = createRequire(import.meta.url).resolve('playwright-core')
// The original remote bridge pins an absolute installation path. Redirect that one
// deployment path to the same pinned package, without editing the original tests.
registerHooks({ resolve(specifier, context, nextResolve) {
  return nextResolve(specifier === '/persistent/pw/node_modules/playwright' ? playwright : specifier, context)
} })
