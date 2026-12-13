/**
 * 桌面端凭据：探测与写回。
 *
 * 小浣熊桌面端把登录态写在 `~/.box-agent/config/auth.json`（`BOX_AGENT_CONFIG_DIR`
 * 可整体搬走），**一个文件只承载一份登录态** —— 所以它最多贡献账号池里的一个成员。
 *
 * 新版桌面端把 agent home 放在 profile 根目录下（实测为 `~/.office-raccoon/agent`），
 * 所以 `auth.json` 不一定在 `~/.box-agent`。探测按优先级依次尝试：
 * `RACCOON_AUTH_FILE` → `BOX_AGENT_CONFIG_DIR` → `BOX_AGENT_HOME` → 默认候选列表。
 *
 * 写回是必须的：它的 refresh token 单次使用，插件只刷不写回会让 App 下次刷新撞
 * `refresh_conflict` 并被登出。写回必须**保键序、保未知字段、原子替换**，
 * 因为这些文件属于另一个程序（ADR-2）。
 *
 * 凭据只经本模块进出；本模块不写日志、不返回 token 给展示层。
 *
 * @module dsh-connect-raccoon/credentials/desktop
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  DESKTOP_AUTH_FILENAME,
  DESKTOP_AGENT_CONFIG_SUBDIR,
  DESKTOP_AGENT_HOME_DIRNAME,
  DESKTOP_CONFIG_DIRNAME,
  DESKTOP_OFFICE_APPDATA_DIRNAME,
  DESKTOP_OFFICE_PROFILE_DIRNAME,
  DESKTOP_TOKEN_KEYS,
} from '../constants.ts';
import { decodeJwtFacts } from './vault.ts';

/** 一个候选路径与它的来源。 */
export interface DesktopCandidate {
  path: string;
  source: 'env-file' | 'env-dir' | 'env-home' | 'default';
}

/** 没读到凭据时的分类原因；界面按它给出可执行建议。 */
export type DesktopReason =
  | 'desktop-missing'
  | 'desktop-unreadable'
  | 'desktop-no-token'
  | 'desktop-encrypted';

/** 从桌面端文件读出的凭据。 */
export interface DesktopCredential {
  accessToken: string;
  refreshToken: string;
  identity?: string;
  orgName?: string;
  orgRole?: string;
  /** 访问令牌的 `name` 声明；解不出时缺省。 */
  nickname?: string;
  expiresAtMs?: number;
  /** 磁盘上原有的全部键（写回时用于保留未知字段）。 */
  rawKeys: string[];
}

/** 一次探测的完整结果。 */
export interface DesktopProbe {
  configDir: string;
  authPath: string;
  exists: boolean;
  readable: boolean;
  /** 桌面端一个文件只承载一份登录态，这里恒为 `false` 并写明原因。 */
  multiAccount: false;
  reason: DesktopReason | null;
  /** 文件里的键序是否等于 App 的写入键序（决定写回是否安全）。 */
  keyOrderMatchesApp: boolean;
  credential?: DesktopCredential;
}

/**
 * 列出候选路径，按优先级。
 *
 * `RACCOON_AUTH_FILE` 直接当文件（短路其余全部），`BOX_AGENT_CONFIG_DIR` 当目录。
 * `BOX_AGENT_HOME` 是新版桌面端的 agent home（短路默认列表）。没有显式配置时，
 * 依次尝试旧版 `~/.box-agent/config`、新版 `~/.office-raccoon/agent/config`，
 * 以及 `%APPDATA%\office-raccoon\agent\config`（环境里有 APPDATA 时；Windows 默认有）。
 *
 * @param env - 环境变量（测试注入）。
 * @param home - 用户目录（测试注入；默认 `os.homedir()`）。
 * @returns 候选路径，按优先级排列。
 */
export function desktopAuthCandidates(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): DesktopCandidate[] {
  const explicitFile = env['RACCOON_AUTH_FILE']?.trim();
  if (explicitFile !== undefined && explicitFile !== '') {
    return [{ path: path.resolve(explicitFile), source: 'env-file' }];
  }
  const explicitDir = env['BOX_AGENT_CONFIG_DIR']?.trim();
  if (explicitDir !== undefined && explicitDir !== '') {
    return [{ path: path.join(path.resolve(explicitDir), DESKTOP_AUTH_FILENAME), source: 'env-dir' }];
  }
  const explicitHome = env['BOX_AGENT_HOME']?.trim();
  if (explicitHome !== undefined && explicitHome !== '') {
    return [{
      path: path.join(path.resolve(explicitHome), DESKTOP_AGENT_CONFIG_SUBDIR, DESKTOP_AUTH_FILENAME),
      source: 'env-home',
    }];
  }
  const candidates: DesktopCandidate[] = [
    { path: path.join(home, DESKTOP_CONFIG_DIRNAME, DESKTOP_AUTH_FILENAME), source: 'default' },
    {
      path: path.join(
        home,
        DESKTOP_OFFICE_PROFILE_DIRNAME,
        DESKTOP_AGENT_HOME_DIRNAME,
        DESKTOP_AGENT_CONFIG_SUBDIR,
        DESKTOP_AUTH_FILENAME,
      ),
      source: 'default',
    },
  ];
  const appData = env['APPDATA']?.trim();
  if (appData !== undefined && appData !== '') {
    candidates.push({
      path: path.join(
        path.resolve(appData),
        DESKTOP_OFFICE_APPDATA_DIRNAME,
        DESKTOP_AGENT_HOME_DIRNAME,
        DESKTOP_AGENT_CONFIG_SUBDIR,
        DESKTOP_AUTH_FILENAME,
      ),
      source: 'default',
    });
  }
  return candidates;
}

/** 从任意值里取非空字符串。 */
function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** 判断一个值是不是「加密信封」形态；本插件不解密（见 ADR-2 的说明）。 */
function isEnvelope(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record['envelope'] === 'string' || Object.keys(record).some((key) => key.startsWith('$'));
}

/** 解析 auth.json 文档；不是对象返回 `undefined`。 */
function parseDocument(text: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : undefined;
}

/** 一个探测结果：只是「没找到」那种。 */
function missing(authPath: string, configDir: string, reason: DesktopReason): DesktopProbe {
  return {
    configDir,
    authPath,
    exists: false,
    readable: false,
    multiAccount: false,
    reason,
    keyOrderMatchesApp: false,
  };
}

/** 解析一份已读到的 auth.json 文本；成功时返回完整探测结果。 */
function probeText(authPath: string, configDir: string, text: string): DesktopProbe {
  const document = parseDocument(text);
  if (document === undefined) {
    return { ...missing(authPath, configDir, 'desktop-no-token'), exists: true, readable: true };
  }

  const rawKeys = Object.keys(document);
  // App 按插入序写这两个字段；顺序不一致意味着对面不是 App 写的（或版本变了），
  // 此时写回会改动它的文件形状，宁可不写。
  const keyOrderMatchesApp = DESKTOP_TOKEN_KEYS.every((key, index) => rawKeys[index] === key);

  const accessRaw = document['access_token'] ?? document['token'] ?? document['auth_token'];
  const refreshRaw = document['refresh_token'];
  if (isEnvelope(accessRaw) || isEnvelope(refreshRaw)) {
    return { ...missing(authPath, configDir, 'desktop-encrypted'), exists: true, readable: true, keyOrderMatchesApp };
  }
  const accessToken = str(accessRaw);
  const refreshToken = str(refreshRaw) ?? '';
  if (accessToken === undefined) {
    return { ...missing(authPath, configDir, 'desktop-no-token'), exists: true, readable: true, keyOrderMatchesApp };
  }

  const facts = decodeJwtFacts(accessToken);
  const identity = str(document['office_identity']);
  const orgName = str(document['office_org_name']);
  const orgRole = str(document['office_org_role']);
  return {
    configDir,
    authPath,
    exists: true,
    readable: true,
    multiAccount: false,
    reason: null,
    keyOrderMatchesApp,
    credential: {
      accessToken,
      refreshToken,
      rawKeys,
      ...(identity === undefined ? {} : { identity }),
      ...(orgName === undefined ? {} : { orgName }),
      ...(orgRole === undefined ? {} : { orgRole }),
      ...(facts.nickname === undefined ? {} : { nickname: facts.nickname }),
      ...(facts.expiresAtMs === undefined ? {} : { expiresAtMs: facts.expiresAtMs }),
    },
  };
}

/**
 * 探测本机桌面端凭据；只读，不刷新、不写回。
 *
 * 同一份登录态可能在旧版 `~/.box-agent` 与新版 profile 各留一个副本，所以先收集全部
 * 存在的普通文件，按修改时间从新到旧尝试：最近写入的那份才是活跃登录态。读失败的文件
 * 只记一笔并继续，不能让一个坏文件遮住后面有效的凭据。
 *
 * @param options.env - 环境变量覆盖（测试用）。
 * @param options.home - 用户目录覆盖（测试用）。
 * @returns 探测结果；永远不会抛。
 */
export async function probeDesktop(options: { env?: NodeJS.ProcessEnv; home?: string } = {}): Promise<DesktopProbe> {
  const env = options.env ?? process.env;
  const candidates = desktopAuthCandidates(env, options.home);
  const primary = candidates[0];
  if (primary === undefined) return missing('', '', 'desktop-missing');

  const existing: Array<{ candidate: DesktopCandidate; mtimeMs: number }> = [];
  for (const item of candidates) {
    try {
      const info = await stat(item.path);
      if (info.isFile()) existing.push({ candidate: item, mtimeMs: info.mtimeMs });
    } catch {
      // 不存在或不可访问：继续下一条。
    }
  }
  if (existing.length === 0) return missing(primary.path, path.dirname(primary.path), 'desktop-missing');
  // 稳定排序：mtime 相同时保持候选列表原有的优先级。
  existing.sort((left, right) => right.mtimeMs - left.mtimeMs);

  let unreadable: DesktopProbe | undefined;
  for (const { candidate } of existing) {
    const authPath = candidate.path;
    const configDir = path.dirname(authPath);
    let text: string;
    try {
      text = await readFile(authPath, 'utf8');
    } catch {
      unreadable ??= { ...missing(authPath, configDir, 'desktop-unreadable'), exists: true };
      continue;
    }
    // 只有 readFile 失败才回退；读到了但不是可用凭据（坏 JSON / 加密信封 / 没有 token）
    // 时直接返回：这是「文件确实属于客户端但内容不可用」的明确结论，宁可让用户看到
    // 真实原因，也不要静默退到一份可能过期的旧登录态。
    return probeText(authPath, configDir, text);
  }
  return unreadable ?? missing(primary.path, path.dirname(primary.path), 'desktop-missing');
}

/** 写回结果。 */
export type WriteBackResult = { ok: true; backupPath?: string } | { ok: false; reason: string };

/**
 * 把轮转后的令牌对原子写回桌面端文件。
 *
 * 保三条：未知键还在、键序不变、失败时原文件一个字节都不动（先写临时文件再 rename）。
 *
 * @param input.probe - 探测结果；必须带 `credential`（否则无从保字段）。
 * @param input.accessToken - 新的访问令牌。
 * @param input.refreshToken - 新的续期令牌。
 * @param input.backupDir - 备份目录；缺省用凭据所在目录的上一级。
 * @param input.now - 时钟（测试注入）。
 * @returns 写入结果；失败不抛。
 */
export async function writeBackDesktop(input: {
  probe: DesktopProbe;
  accessToken: string;
  refreshToken: string;
  backupDir?: string;
  now?: () => number;
}): Promise<WriteBackResult> {
  const { probe } = input;
  if (probe.credential === undefined) return { ok: false, reason: '没有可写回的凭据快照' };

  let original: string;
  try {
    original = await readFile(probe.authPath, 'utf8');
  } catch {
    return { ok: false, reason: '读不到桌面端凭据文件' };
  }
  const document = parseDocument(original);
  if (document === undefined) return { ok: false, reason: '桌面端凭据文件不是合法 JSON 对象' };
  const snapshot = probe.credential;

  // 探测之后桌面端可能又刷新过一次（它自己也会轮转 refresh token）。此时磁盘上的
  // 令牌已不是我们读过的那个，写回会覆盖它的新令牌。
  const tokensOf = (doc: Record<string, unknown>): { access: string | undefined; refresh: string } => ({
    access: str(doc['access_token'] ?? doc['token'] ?? doc['auth_token']),
    refresh: str(doc['refresh_token']) ?? '',
  });
  const atProbeTime = tokensOf(document);
  if (atProbeTime.access !== snapshot.accessToken || atProbeTime.refresh !== snapshot.refreshToken) {
    return { ok: false, reason: '桌面端凭据在探测后已被更新，放弃写回以免覆盖新令牌' };
  }

  // 别名兼容：有些客户端版本把访问令牌写在 token / auth_token 里。原文件里存在的别名
  // 一并更新，否则残留的旧别名会让读它的代码拿到过期令牌。
  const accessAliases = (['token', 'auth_token'] as const).filter(key => key in document);
  const next: Record<string, unknown> = {
    ...document,
    access_token: input.accessToken,
    ...Object.fromEntries(accessAliases.map(key => [key, input.accessToken])),
    refresh_token: input.refreshToken,
  };
  // 键序：先按 App 的序写出已知键，再把未知键按它们在原文件里的顺序追加。
  const ordered: Record<string, unknown> = {};
  for (const key of DESKTOP_TOKEN_KEYS) {
    if (key in next) ordered[key] = next[key];
  }
  for (const key of Object.keys(document)) {
    if (!(key in ordered)) ordered[key] = next[key];
  }

  const backupDir = input.backupDir ?? path.dirname(probe.authPath);
  const backupPath = path.join(backupDir, `.${DESKTOP_AUTH_FILENAME}.dsh-backup`);
  let savedBackup: string | undefined;
  // 备份放在一致性复核之前：它只写一次，不该扩大「校验 → rename」的窗口。
  try {
    await mkdir(backupDir, { recursive: true });
    // 只在备份不存在时写：保留**第一次**被替换的内容，多次刷新不会把证据冲掉。
    await stat(backupPath).then(
      () => undefined,
      async () => {
        await writeFile(backupPath, original, { encoding: 'utf8', mode: 0o600 });
        savedBackup = backupPath;
      },
    );
  } catch {
    // 备份失败不阻塞写入：备份是回滚材料，不是写入前提。
  }

  // 临时文件名带随机后缀：同进程内两次写回不会撞同一个临时文件。
  const temp = `${probe.authPath}.${String(process.pid)}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(ordered, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    // rename 前最后一次复核：备份与临时文件写完期间桌面端仍可能改动文件。
    // 比较完整原文而不只是令牌：任何字段的变化都意味着手上的 document 已过期。
    let latest: string | undefined;
    try { latest = await readFile(probe.authPath, 'utf8'); } catch { latest = undefined; }
    if (latest !== original) {
      await unlink(temp).catch(() => undefined);
      return { ok: false, reason: '桌面端凭据在写回前又被更新，已放弃以免覆盖新令牌' };
    }
    await rename(temp, probe.authPath);
  } catch {
    await unlink(temp).catch(() => undefined);
    return { ok: false, reason: '写入桌面端凭据文件失败（临时文件或替换被拒绝）' };
  }
  return { ok: true, ...(savedBackup === undefined ? {} : { backupPath: savedBackup }) };
}
