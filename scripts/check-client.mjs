/**
 * 客户端 bundle 的静态自检。
 *
 * 浏览器半边是**手写的经典脚本**、从不进打包器（进了会引入第二份 React），
 * 所以没有类型检查兜底。这个脚本补上最要紧的四类检查：
 *
 * 1. **能解析**：用 `new Function` 让引擎真的解析一遍（语法错立刻暴露）。
 * 2. **没有模块语法**：`import` / `export` 会让它不再是经典脚本，加载即失败。
 * 3. **引用的 i18n 键都存在**：`t('xxx')` 里写了不存在的键，界面会显示原始键名。
 * 4. **硬编码的宿主路径与包名与 `src/constants.ts` 逐字一致**：
 *    写错一个字符不会报错，只会让整个界面永远读不到状态（白屏）。
 *
 * 用法：`node scripts/check-client.mjs`
 */

import { readFileSync } from 'node:fs';

const CLIENT_PATH = 'src/client/bundle.js';
const CONSTANTS_PATH = 'src/constants.ts';

const source = readFileSync(CLIENT_PATH, 'utf8');
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const problems = [];

// 1. 能解析。
try {
  new Function(source);
  console.log('ok   语法可解析');
} catch (error) {
  problems.push(`语法错误：${error instanceof Error ? error.message : String(error)}`);
}

// 2. 没有模块语法。只匹配行首：字符串与注释里的同名内容不该误报。
const moduleSyntax = [];
source.split(/\r?\n/).forEach((line, index) => {
  const trimmed = line.trim();
  if (/^(import|export)\s/.test(trimmed) || /^(import|export)\{/.test(trimmed)) {
    moduleSyntax.push(`${String(index + 1)}: ${trimmed.slice(0, 60)}`);
  }
});
if (moduleSyntax.length === 0) console.log('ok   没有 import/export');
else problems.push(`发现模块语法（必须改掉）：\n    ${moduleSyntax.join('\n    ')}`);

// 3. i18n 键齐全。字典是 `var zh = { ... }` / `var en = { ... }`。
function keysOf(dictName) {
  const start = source.indexOf(`var ${dictName} = {`);
  if (start === -1) return undefined;
  const end = source.indexOf('\n  };', start);
  if (end === -1) return undefined;
  const body = source.slice(start, end);
  const keys = new Set();
  for (const match of body.matchAll(/^\s{4}([A-Za-z_][\w]*):/gm)) keys.add(match[1]);
  return keys;
}

const zh = keysOf('zh');
const en = keysOf('en');
if (zh === undefined || en === undefined) {
  problems.push('找不到 zh / en 字典');
} else {
  console.log(`ok   zh 键 ${String(zh.size)} 个，en 键 ${String(en.size)} 个`);
  const onlyZh = [...zh].filter((key) => !en.has(key));
  const onlyEn = [...en].filter((key) => !zh.has(key));
  if (onlyZh.length === 0 && onlyEn.length === 0) console.log('ok   zh 与 en 键一致');
  else {
    if (onlyZh.length > 0) problems.push(`只有 zh 有：${onlyZh.join(', ')}`);
    if (onlyEn.length > 0) problems.push(`只有 en 有：${onlyEn.join(', ')}`);
  }

  const used = new Set();
  for (const match of source.matchAll(/\bt\('([A-Za-z_][\w]*)'/g)) used.add(match[1]);
  const missing = [...used].filter((key) => !zh.has(key) || !en.has(key));
  if (missing.length === 0) console.log(`ok   用到的 ${String(used.size)} 个 i18n 键都存在`);
  else problems.push(`t() 引用了不存在的键：${missing.join(', ')}`);

  const unused = [...zh].filter((key) => !used.has(key));
  if (unused.length > 0) console.log(`note ${String(unused.length)} 个键未被 t() 引用：${unused.slice(0, 12).join(', ')}${unused.length > 12 ? ' …' : ''}`);
}

// 4. 关键契约：bundle id 必须是包名，且通过宿主的模块加载器注册。
//    两种写法都合法：`__ModuleLoader__.load({…})` 直调，或先取 `globalThis.__ModuleLoader__`
//    再 `loader.load({…})`（后者便于在加载器缺席时干净退出）。
const hasLoader =
  source.includes('__ModuleLoader__.load') ||
  (/__ModuleLoader__/.test(source) && /\bloader\.load\s*\(/.test(source));
if (!hasLoader) problems.push('没有通过 __ModuleLoader__ 注册（宿主不会加载这个 bundle）');
else console.log('ok   通过 __ModuleLoader__ 注册');
if (!source.includes(`'${pkg.name}'`)) problems.push(`没有出现包名 '${pkg.name}'`);
else console.log(`ok   出现包名 ${pkg.name}`);

// 5. 宿主路径逐字一致：从 constants.ts 抽值，再在 bundle 里找同名常量。
const constants = readFileSync(CONSTANTS_PATH, 'utf8');
for (const key of ['STATUS_PATH', 'ACTION_PATH']) {
  const match = new RegExp(`export const ${key} = '([^']+)'`).exec(constants);
  if (match === null) {
    problems.push(`src/constants.ts 里找不到 ${key}`);
    continue;
  }
  const expected = match[1];
  if (source.includes(expected)) console.log(`ok   ${key} 与宿主一致（${expected}）`);
  else problems.push(`bundle 里没有宿主路径 ${expected}`);
}

// 6. 思考档位列表：浏览器半边手抄了一份，必须与 constants.ts 的 EFFORT_LEVELS 一致。
//    两边漂移不会报错，只会让界面出现一个宿主不认识的勾选框（或反过来少一个）。
const effortHost = /export const EFFORT_LEVELS = \[([^\]]+)\] as const;/.exec(constants);
const effortBrowser = /var EFFORT_LEVELS = \[([^\]]+)\];/.exec(source);
if (effortHost === null || effortBrowser === null) {
  problems.push('找不到 EFFORT_LEVELS（宿主 src/constants.ts 或浏览器 bundle 里缺一处）');
} else {
  const levels = (text) =>
    text.split(',').map((item) => item.trim().replace(/^'|'$/g, '')).filter((item) => item !== '');
  const hostLevels = levels(effortHost[1]);
  const browserLevels = levels(effortBrowser[1]);
  if (hostLevels.join('|') !== browserLevels.join('|')) {
    problems.push(`EFFORT_LEVELS 不一致：宿主 [${hostLevels.join(', ')}]，浏览器 [${browserLevels.join(', ')}]`);
  } else {
    console.log(`ok   EFFORT_LEVELS 与宿主一致（${hostLevels.join(' / ')}）`);
  }
}

// 7. 令牌字段绝不该出现在浏览器半边。
//    claim_token 也算：领取凭证只留在宿主内存，页面里任何脚本都不该拿到它。
const leaked = [...source.matchAll(/\b(accessToken|refreshToken|access_token|refresh_token|claimToken|claim_token)\b/g)].length;
if (leaked === 0) console.log('ok   bundle 里没有令牌字段（含 claim_token）');
else problems.push(`bundle 里出现令牌字段 ${String(leaked)} 处（必须删掉）`);

// 8. 运行产物与源一致：浏览器真正加载的是 lib/client.js（package.json exports './client'），
//    只改 src/client/bundle.js 而忘了 copy-client，本地自检全绿、实际跑的却是旧代码。
//    2026-12-19 真的踩过：一份 nextAt 清理只进了 src，lib 里没有，运行时定时器空转。
//    这里直接比内容；lib 不存在时跳过（首次构建前）。
try {
  const built = readFileSync('lib/client.js', 'utf8');
  if (built === source) {
    console.log('ok   lib/client.js 与 src/client/bundle.js 一致');
  } else {
    problems.push('lib/client.js 与 src/client/bundle.js 不一致：先跑 node scripts/copy-client.mjs（否则用户跑的是旧代码）');
  }
} catch (error) {
  // 只有「文件还不存在」（首次构建前）可以跳过。读不动、是目录、权限被拒
  // 都必须报错 —— 否则守卫会被一个静默的 catch 架空，等于没有。
  if (error !== null && typeof error === 'object' && error.code === 'ENOENT') {
    console.log('note lib/client.js 不存在，跳过产物一致性检查');
  } else {
    problems.push(`读不到 lib/client.js，无法确认产物与源一致：${error instanceof Error ? error.message : String(error)}`);
  }
}

if (problems.length > 0) {
  console.error('\n发现问题：');
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exitCode = 1;
} else {
  console.log('\n客户端 bundle 自检全部通过。');
}
