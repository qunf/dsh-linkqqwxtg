import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

import {
  CHANNELS,
  channelSelectionArgument,
  describeSelection,
  parseChannelSelection,
} from '../host/channel-selection.mjs';

const sourceDirectory = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(sourceDirectory, '../..');
const outputPath = resolve(packageRoot, 'lib/client.js');
const loaderId = process.env.DSH_IM_CLIENT_ID ?? '@xmanrui/dsh-im';
// Same switch as the Host build: the page must not offer a tab for a channel the
// Host bundle does not carry.
const selection = parseChannelSelection(channelSelectionArgument(process.argv.slice(2)));

/**
 * Drop every module that belongs to a disabled channel from the client bundle.
 *
 * The Host build can stub each disabled channel's entry because the Host only
 * loads channels through that entry. The client imports settings tabs, API
 * contracts and styles directly, so it needs a stub for every path under a
 * disabled channel directory (including the small `src/channels/<id>` helpers
 * used by shared client modules).
 */
function disabledClientChannelStubs(disabledKeys) {
  const dirs = new Set(disabledKeys
    .map((key) => CHANNELS.find((channel) => channel.key === key)?.dir)
    .filter(Boolean));
  const filter = /(?:^|\/)channels\/([a-z-]+)\//;
  const exportDeclaration = /export\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/g;
  const exportList = /export\s*\{([^}]*)\}/g;

  function collectExportNames(source) {
    const names = new Set();
    for (const match of source.matchAll(exportDeclaration)) names.add(match[1]);
    for (const match of source.matchAll(exportList)) {
      for (const part of match[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/u).pop()?.trim();
        if (/^[A-Za-z_$][\w$]*$/u.test(name ?? '')) names.add(name);
      }
    }
    if (/export\s+default\b/u.test(source)) names.add('default');
    return names;
  }

  return {
    name: 'dsh-im-disabled-client-channel-stubs',
    setup(build) {
      build.onResolve({ filter }, (args) => {
        const match = args.path.match(filter);
        if (!match || !dirs.has(match[1])) return null;
        return {
          path: resolve(args.resolveDir, args.path),
          namespace: 'dsh-im-disabled-client-channel',
        };
      });
      build.onLoad({ filter: /.*/, namespace: 'dsh-im-disabled-client-channel' }, (args) => {
        let names;
        try {
          names = collectExportNames(readFileSync(args.path, 'utf8'));
        } catch {
          names = new Set();
        }
        const pathParts = args.path.split('/');
        const channelDir = pathParts[pathParts.lastIndexOf('channels') + 1] ?? 'unknown';
        const lines = [];
        for (const name of names) {
          if (name === 'default') {
            lines.push('export default undefined;');
          } else if (name.endsWith('_RPC_CHANNEL')) {
            lines.push(`export const ${name} = ${JSON.stringify(`/${channelDir}`)};`);
          } else if (name.endsWith('_ENDPOINTS') || name.startsWith('EMPTY_')) {
            lines.push(`export const ${name} = Object.freeze({});`);
          } else if (name.startsWith('install')) {
            lines.push(`export function ${name}() { return () => {}; }`);
          } else if (name.startsWith('use')) {
            lines.push(`export function ${name}() { return undefined; }`);
          } else if (/^(normalize|safeNormalize)/u.test(name)) {
            lines.push(`export function ${name}() { return {}; }`);
          } else if (/^(is|allows|slackBot)/u.test(name)) {
            lines.push(`export function ${name}() { return false; }`);
          } else if (/^[A-Z]/u.test(name)) {
            lines.push(`export function ${name}() { return null; }`);
          } else {
            lines.push(`export function ${name}() { return undefined; }`);
          }
        }
        return { contents: lines.join('\n') || 'export {};', loader: 'js' };
      });
    },
  };
}

const result = await build({
  entryPoints: [resolve(sourceDirectory, 'index.js')],
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: ['chrome100'],
  external: ['react', 'react-dom'],
  define: {
    __DSH_IM_DISABLED_CHANNELS__: JSON.stringify(selection.disabled),
  },
  write: false,
  // The trimmed build is also what ships to Harness, so minify by default.
  // Set NODE_ENV=development only when debugging the client bundle.
  minify: process.env.NODE_ENV !== 'development',
  legalComments: 'none',
  plugins: [disabledClientChannelStubs(selection.disabled)],
});
const bundled = result.outputFiles?.[0]?.text;
if (!bundled) throw new Error('esbuild did not produce a client bundle');

const wrapped = `window.__ModuleLoader__.load({
  id: ${JSON.stringify(loaderId)},
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
${bundled}
    return module.exports;
  }
});
`;
await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, wrapped, 'utf8');
console.log(`Wrote ${outputPath} (${describeSelection(selection)})`);
