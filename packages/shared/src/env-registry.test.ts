import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ENV_CATEGORY_META,
  ENV_EXAMPLE_SECTION_META,
  ENV_REGISTRY,
  ENV_REGISTRY_ALIAS_TO_CANONICAL,
  ENV_REGISTRY_BY_KEY,
  envCategories,
  envExampleSections,
  envExposures,
  envPrecedences,
  envScopes,
  envValueTypes,
  formatEnvExample,
  formatEnvValueForDisplay,
  getCanonicalEnvVarDefinition,
  getEnvRegistryStats,
  getEnvVarDefinition,
  groupEnvVarsByCategory,
  groupEnvVarsByScope,
  isRegisteredEnvVar,
  listEnvVars,
  parseEnvExampleEntries,
  parseEnvExampleKeys,
  readEnvBoolean,
  readEnvEnum,
  readEnvNumber,
  readEnvRaw,
  readEnvString,
  resolveEnvVarDefinition
} from './env-registry.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const SOURCE_ROOTS = ['packages', 'apps', 'scripts'] as const;
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs']);
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.git', 'release', 'out', 'coverage', '.turbo', '.vite']);
const AGENTDOCK_IDENTIFIER_RE = /\b((?:AGENTDOCK|AGENT_DOCK|agentdock)_[A-Za-z0-9_]+)\b/g;
const CJK_RE = /[\u4e00-\u9fff]/;

/**
 * 源码中以 AGENTDOCK_ / AGENT_DOCK_ / agentdock_ 命名、但并非环境变量的常量、Cookie 名或飞书卡片元素 ID。
 * 任何新增非环境变量标识符须显式登记在此，并受测试校验：既不得误入 ENV_REGISTRY，也不得长期残留在白名单中。
 */
const NON_ENV_IDENTIFIERS = new Set<string>([
  // 源码常量 / 正则 / 导出对象名
  'AGENT_DOCK_REPO_DISPLAY',
  'AGENT_DOCK_REPO_URL',
  'AGENTDOCK_COOKIE_ASSIGN_RE',
  'AGENTDOCK_COOKIE_KEY_RE',
  'AGENTDOCK_ECHO_RE',
  'AGENTDOCK_ENVELOPE_KINDS',
  'AGENTDOCK_GROUP_TOOLS_ENV_KEYS',
  'AGENTDOCK_RUNTIME_ENV_KEYS',
  // 注释中用于泛指前缀的占位符（`AGENTDOCK_NOTIFY_*`）
  'AGENTDOCK_NOTIFY_',
  // 飞书卡片 element_id 标识
  'agentdock_omission',
  'agentdock_rejected_delta',
  'agentdock_restart_interrupted',
  'agentdock_snapshot_omission',
  // Web 访问鉴权 Cookie 名称及实例级前缀
  'agentdock_web',
  'agentdock_web_',
  'agentdock_web_session',
  'agentdock_web_session_'
]);

function collectProductionSourceFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(fullPath);
        continue;
      }
      if (!SOURCE_EXTENSIONS.has(extname(entry.name))) continue;
      if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) continue;
      const rel = relative(root, fullPath).replaceAll('\\', '/');
      if (rel.includes('/__tests__/')) continue;
      if (rel === 'packages/shared/src/env-registry.ts') continue;
      files.push(fullPath);
    }
  };
  for (const sub of SOURCE_ROOTS) {
    walk(join(root, sub));
  }
  return files;
}

function scanAgentDockIdentifiers(root: string): Map<string, Set<string>> {
  const hits = new Map<string, Set<string>>();
  for (const file of collectProductionSourceFiles(root)) {
    const rel = relative(root, file).replaceAll('\\', '/');
    const content = readFileSync(file, 'utf8');
    for (const match of content.matchAll(AGENTDOCK_IDENTIFIER_RE)) {
      const key = match[1];
      if (!key) continue;
      let locations = hits.get(key);
      if (!locations) {
        locations = new Set<string>();
        hits.set(key, locations);
      }
      locations.add(rel);
    }
  }
  return hits;
}

describe('env-registry metadata & architecture invariants (#187 Phase 1)', () => {
  it('keeps packages/shared/src/env-registry.ts strictly free of Node I/O and direct process.env access', () => {
    const source = readFileSync(join(REPO_ROOT, 'packages/shared/src/env-registry.ts'), 'utf8');
    const codeOnly = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|\s)\/\/.*$/gm, '');
    expect(codeOnly).not.toMatch(/from\s+['"]node:/);
    expect(codeOnly).not.toMatch(/\brequire\(\s*['"]node:/);
    expect(codeOnly).not.toMatch(/\bprocess\.env\b/);
  });

  it('has unique keys, valid enums/scopes/categories, and complete bilingual descriptions', () => {
    const seenKeys = new Set<string>();
    const categorySet = new Set<string>(envCategories);
    const valueTypeSet = new Set<string>(envValueTypes);
    const exposureSet = new Set<string>(envExposures);
    const scopeSet = new Set<string>(envScopes);
    const precedenceSet = new Set<string>(envPrecedences);
    const sectionSet = new Set<string>(envExampleSections);

    expect(ENV_REGISTRY.length).toBeGreaterThan(100);
    for (const cat of envCategories) {
      expect(ENV_CATEGORY_META[cat].labelZh.trim()).not.toBe('');
      expect(ENV_CATEGORY_META[cat].labelEn.trim()).not.toBe('');
      expect(CJK_RE.test(ENV_CATEGORY_META[cat].labelEn)).toBe(false);
      expect(CJK_RE.test(ENV_CATEGORY_META[cat].summaryEn)).toBe(false);
    }
    for (const section of envExampleSections) {
      expect(ENV_EXAMPLE_SECTION_META[section].titleZh.trim()).not.toBe('');
      expect(ENV_EXAMPLE_SECTION_META[section].titleEn.trim()).not.toBe('');
      expect(CJK_RE.test(ENV_EXAMPLE_SECTION_META[section].titleEn)).toBe(false);
      expect(CJK_RE.test(ENV_EXAMPLE_SECTION_META[section].noteEn)).toBe(false);
    }

    for (const entry of ENV_REGISTRY) {
      expect(seenKeys.has(entry.key), `Duplicate env key: ${entry.key}`).toBe(false);
      seenKeys.add(entry.key);

      expect(entry.key.trim()).toBe(entry.key);
      expect(categorySet.has(entry.category), `Invalid category on ${entry.key}`).toBe(true);
      expect(valueTypeSet.has(entry.valueType), `Invalid valueType on ${entry.key}`).toBe(true);
      expect(exposureSet.has(entry.exposure), `Invalid exposure on ${entry.key}`).toBe(true);
      expect(precedenceSet.has(entry.precedence), `Invalid precedence on ${entry.key}`).toBe(true);

      expect(entry.scope.length, `Empty scope on ${entry.key}`).toBeGreaterThan(0);
      expect(new Set(entry.scope).size, `Duplicate scope on ${entry.key}`).toBe(entry.scope.length);
      for (const scope of entry.scope) {
        expect(scopeSet.has(scope), `Invalid scope "${scope}" on ${entry.key}`).toBe(true);
      }

      expect(entry.descriptionZh.trim().length, `Missing descriptionZh on ${entry.key}`).toBeGreaterThan(0);
      expect(entry.descriptionEn.trim().length, `Missing descriptionEn on ${entry.key}`).toBeGreaterThan(0);
      expect(CJK_RE.test(entry.descriptionEn), `Unexpected CJK in descriptionEn on ${entry.key}: ${entry.descriptionEn}`).toBe(false);

      if (entry.valueType === 'enum') {
        expect(entry.enumValues && entry.enumValues.length > 0, `Enum ${entry.key} must declare enumValues`).toBe(true);
        if (entry.defaultValue !== undefined) {
          expect(
            entry.enumValues?.includes(entry.defaultValue),
            `Enum ${entry.key} defaultValue "${entry.defaultValue}" not in enumValues`
          ).toBe(true);
        }
      }

      if (entry.inEnvExample) {
        expect(
          entry.exampleSection !== undefined && sectionSet.has(entry.exampleSection),
          `inEnvExample entry ${entry.key} must declare a valid exampleSection`
        ).toBe(true);
        expect(
          entry.exampleValue !== undefined || entry.defaultValue !== undefined,
          `inEnvExample entry ${entry.key} must declare exampleValue or defaultValue`
        ).toBe(true);
      }
    }
  });

  it('enforces strict security, isolation, deprecation, and alias invariants', () => {
    const seenAliases = new Map<string, string>();

    for (const entry of ENV_REGISTRY) {
      // Security: sensitive variables can NEVER be exposed or uncommented in .env.example
      if (entry.sensitive) {
        expect(entry.exposure, `Sensitive var ${entry.key} must have exposure='never'`).toBe('never');
        expect(entry.exampleActive, `Sensitive var ${entry.key} must not be uncommented in .env.example`).not.toBe(true);
      }

      // Isolation: internal and outbound variables must never be exposed or added to .env.example
      if (entry.category === 'internal' || entry.category === 'outbound') {
        expect(entry.exposure, `${entry.category} var ${entry.key} must have exposure='never'`).toBe('never');
        expect(entry.inEnvExample, `${entry.category} var ${entry.key} must not appear in .env.example`).toBe(false);
      }

      // Deprecation integrity
      if (entry.deprecated) {
        expect(entry.inEnvExample, `Deprecated var ${entry.key} must not appear in .env.example`).toBe(false);
        const hasReplacement = Boolean(entry.deprecatedBy);
        const hasReason = Boolean(entry.deprecationReason?.trim());
        expect(
          hasReplacement || hasReason,
          `Deprecated var ${entry.key} must declare deprecatedBy or deprecationReason`
        ).toBe(true);
      }

      if (entry.deprecatedBy) {
        expect(entry.deprecated, `${entry.key} declares deprecatedBy without deprecated: true`).toBe(true);
        const target = ENV_REGISTRY_BY_KEY.get(entry.deprecatedBy);
        expect(target, `${entry.key}.deprecatedBy points to unknown key "${entry.deprecatedBy}"`).toBeDefined();
        expect(target?.key).not.toBe(entry.key);
        expect(target?.deprecated, `${entry.key}.deprecatedBy points to another deprecated key`).not.toBe(true);
      }

      // Alias uniqueness and back-link consistency
      if (entry.aliases) {
        for (const alias of entry.aliases) {
          expect(alias).not.toBe(entry.key);
          expect(
            seenAliases.has(alias),
            `Alias "${alias}" declared by both ${seenAliases.get(alias)} and ${entry.key}`
          ).toBe(false);
          seenAliases.set(alias, entry.key);
          expect(ENV_REGISTRY_ALIAS_TO_CANONICAL.get(alias)?.key).toBe(entry.key);
          const aliasDef = ENV_REGISTRY_BY_KEY.get(alias);
          if (aliasDef?.deprecatedBy) {
            expect(aliasDef.deprecatedBy).toBe(entry.key);
          }
        }
      }
    }
  });
});

describe('env-registry static drift guards (source scan & .env.example sync)', () => {
  it('registers every AGENTDOCK_* / AGENT_DOCK_* / agentdock_* env var referenced in production source code (zero omissions)', () => {
    const scanned = scanAgentDockIdentifiers(REPO_ROOT);

    // Non-env allowlist must stay accurate: never overlap ENV_REGISTRY and never hold stale entries
    const overlapping = [...NON_ENV_IDENTIFIERS].filter(id => ENV_REGISTRY_BY_KEY.has(id));
    expect(overlapping, `NON_ENV_IDENTIFIERS must not overlap ENV_REGISTRY: ${overlapping.join(', ')}`).toEqual([]);

    const staleAllowlist = [...NON_ENV_IDENTIFIERS].filter(id => !scanned.has(id));
    expect(staleAllowlist, `Stale NON_ENV_IDENTIFIERS no longer present in source: ${staleAllowlist.join(', ')}`).toEqual([]);

    // Every source-referenced AGENTDOCK_* env var must be registered
    const unregistered: string[] = [];
    for (const [key, locations] of [...scanned.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (NON_ENV_IDENTIFIERS.has(key)) continue;
      if (!isRegisteredEnvVar(key)) {
        unregistered.push(`${key} (${[...locations].join(', ')})`);
      }
    }
    expect(
      unregistered,
      `Unregistered AGENTDOCK_* environment variables found in source code:\n  - ${unregistered.join('\n  - ')}`
    ).toEqual([]);

    // Every registered AGENTDOCK_* / AGENT_DOCK_* / agentdock_* key must actually be referenced in source (zero ghosts)
    const ghostRegistryEntries = ENV_REGISTRY
      .map(entry => entry.key)
      .filter(key => /^(?:AGENTDOCK|AGENT_DOCK|agentdock)_/.test(key) && !scanned.has(key));
    expect(
      ghostRegistryEntries,
      `Registered AGENTDOCK_* entries with zero production source references (remove or verify): ${ghostRegistryEntries.join(', ')}`
    ).toEqual([]);
  });

  it('keeps legacy non-AGENTDOCK registered env vars backed by production source code', () => {
    const files = collectProductionSourceFiles(REPO_ROOT);
    const corpus = files.map(file => readFileSync(file, 'utf8')).join('\n');
    const legacyKeys = ENV_REGISTRY
      .map(entry => entry.key)
      .filter(key => !/^(?:AGENTDOCK|AGENT_DOCK|agentdock)_/.test(key));

    expect(legacyKeys.length).toBeGreaterThan(0);
    const missingLegacy = legacyKeys.filter(key => !new RegExp(`\\b${key}\\b`).test(corpus));
    expect(missingLegacy, `Legacy env vars with zero production source references: ${missingLegacy.join(', ')}`).toEqual([]);
  });

  it('keeps root .env.example 100% synchronized with ENV_REGISTRY (zero ghosts, zero omissions, safe active defaults)', () => {
    const envExamplePath = join(REPO_ROOT, '.env.example');
    const content = readFileSync(envExamplePath, 'utf8');
    const parsedEntries = parseEnvExampleEntries(content);
    const parsedKeys = parsedEntries.map(entry => entry.key);

    // 1. No duplicate declarations in .env.example
    const seen = new Set<string>();
    const duplicates: string[] = [];
    for (const key of parsedKeys) {
      if (seen.has(key)) duplicates.push(key);
      seen.add(key);
    }
    expect(duplicates, `Duplicate keys in .env.example: ${duplicates.join(', ')}`).toEqual([]);

    // 2. Explicitly guard against previously discovered ghost variable
    expect(seen.has('AGENTDOCK_ROUTER_MODEL')).toBe(false);

    // 3. Zero extra / ghost / deprecated / internal / outbound keys in .env.example
    const expectedKeys = ENV_REGISTRY.filter(entry => entry.inEnvExample).map(entry => entry.key);
    const expectedSet = new Set(expectedKeys);
    const extraOrGhost = parsedKeys.filter(key => !expectedSet.has(key));
    expect(extraOrGhost, `Unexpected or ghost keys in .env.example: ${extraOrGhost.join(', ')}`).toEqual([]);

    // 4. Zero missing user-facing keys from .env.example
    const missingFromExample = expectedKeys.filter(key => !seen.has(key));
    expect(missingFromExample, `User-facing keys missing from .env.example: ${missingFromExample.join(', ')}`).toEqual([]);

    // 5. Active (uncommented) entries must be safe, non-sensitive defaults with values
    for (const parsed of parsedEntries) {
      const def = ENV_REGISTRY_BY_KEY.get(parsed.key);
      expect(def, `.env.example key ${parsed.key} missing from ENV_REGISTRY`).toBeDefined();
      if (parsed.active) {
        expect(def?.sensitive, `Active .env.example key ${parsed.key} must not be sensitive`).toBe(false);
        expect(def?.exampleActive, `Unexpected uncommented key ${parsed.key} in .env.example`).toBe(true);
        expect(parsed.value.trim().length, `Active .env.example key ${parsed.key} must have a non-empty default`).toBeGreaterThan(0);
      }
    }

    // 6. Exact single-source parity with formatEnvExample()
    expect(content).toBe(formatEnvExample());
  });
});

describe('env-registry query, grouping, formatting & reading helpers', () => {
  it('supports exact lookup, alias lookup, and canonical traversal', () => {
    expect(getEnvVarDefinition('AGENTDOCK_PORT')?.defaultValue).toBe('4310');
    expect(getEnvVarDefinition('UNKNOWN_VAR')).toBeUndefined();

    expect(resolveEnvVarDefinition('HERDR_SOCKET_PATH')?.key).toBe('HERDR_SOCKET_PATH');
    expect(getCanonicalEnvVarDefinition('HERDR_SOCKET_PATH')?.key).toBe('AGENTDOCK_HERDR_SOCKET_PATH');
    expect(getCanonicalEnvVarDefinition('AGENTDOCK_GROUP_TOOLS_TOKEN')?.key).toBe('agentdock_group_tools_token');
    expect(getCanonicalEnvVarDefinition('AGENTDOCK_PORT')?.key).toBe('AGENTDOCK_PORT');

    expect(isRegisteredEnvVar('AGENTDOCK_LOCAL_ONLY')).toBe(true);
    expect(isRegisteredEnvVar('HERDR_SOCKET_PATH')).toBe(true);
    expect(isRegisteredEnvVar('AGENTDOCK_ROUTER_MODEL')).toBe(false);
  });

  it('filters, groups, and summarizes registry entries accurately', () => {
    const overrides = listEnvVars({ category: 'override', deprecated: false });
    expect(overrides.some(entry => entry.key === 'AGENTDOCK_LOCAL_ONLY')).toBe(true);
    expect(overrides.every(entry => entry.category === 'override')).toBe(true);

    const larkVars = listEnvVars({ scope: 'lark', inEnvExample: true });
    expect(larkVars.some(entry => entry.key === 'LARK_APP_ID')).toBe(true);
    expect(larkVars.some(entry => entry.key === 'AGENTDOCK_DISABLE_LARK_LISTENER')).toBe(true);
    expect(larkVars.some(entry => entry.key === 'AGENTDOCK_LARK_CDN_BASE_URL')).toBe(true);

    const sensitiveVars = listEnvVars({ sensitive: true });
    expect(sensitiveVars.map(entry => entry.key)).toEqual(
      expect.arrayContaining(['LARK_APP_SECRET', 'AGENTDOCK_AGENTS_JSON', 'AGENTDOCK_DESKTOP_INSTANCE', 'agentdock_group_tools_token'])
    );

    const byCategory = groupEnvVarsByCategory();
    const sumByCategory = Object.values(byCategory).reduce((acc, items) => acc + items.length, 0);
    expect(sumByCategory).toBe(ENV_REGISTRY.length);
    expect(byCategory.internal).toHaveLength(12);
    expect(byCategory.outbound).toHaveLength(21);

    const byScope = groupEnvVarsByScope();
    expect(byScope['sources-router'].every(entry => entry.deprecated === true)).toBe(true);
    expect(byScope.notifications).toHaveLength(13); // 12 outbound hook vars + AGENTDOCK_PUBLIC_URL

    const stats = getEnvRegistryStats();
    expect(stats.total).toBe(ENV_REGISTRY.length);
    expect(stats.active + stats.deprecated).toBe(stats.total);
    expect(stats.inEnvExample).toBe(listEnvVars({ inEnvExample: true }).length);
    expect(stats.sensitive).toBe(sensitiveVars.length);
  });

  it('reads raw, string, boolean, number, and enum values with alias fallback', () => {
    // Alias fallback & canonical precedence
    expect(readEnvRaw('AGENTDOCK_HERDR_SOCKET_PATH', { HERDR_SOCKET_PATH: '/tmp/herdr.sock' })).toEqual({
      key: 'HERDR_SOCKET_PATH',
      value: '/tmp/herdr.sock',
      viaAlias: true
    });
    expect(
      readEnvRaw('AGENTDOCK_HERDR_SOCKET_PATH', {
        AGENTDOCK_HERDR_SOCKET_PATH: '/tmp/canonical.sock',
        HERDR_SOCKET_PATH: '/tmp/legacy.sock'
      })
    ).toEqual({
      key: 'AGENTDOCK_HERDR_SOCKET_PATH',
      value: '/tmp/canonical.sock',
      viaAlias: false
    });
    expect(
      readEnvRaw(
        'AGENTDOCK_HERDR_SOCKET_PATH',
        { AGENTDOCK_HERDR_SOCKET_PATH: '   ', HERDR_SOCKET_PATH: '/tmp/legacy.sock' },
        { treatEmptyAsUnset: true }
      )
    ).toEqual({
      key: 'HERDR_SOCKET_PATH',
      value: '/tmp/legacy.sock',
      viaAlias: true
    });

    // String
    expect(readEnvString('AGENTDOCK_HOST', { AGENTDOCK_HOST: ' 127.0.0.1 ' })).toBe('127.0.0.1');
    expect(readEnvString('AGENTDOCK_HOST', { AGENTDOCK_HOST: '   ' }, { fallback: '0.0.0.0' })).toBe('0.0.0.0');
    expect(readEnvString('AGENTDOCK_HOST', { AGENTDOCK_HOST: '' }, { allowEmpty: true })).toBe('');

    // Boolean modes
    expect(readEnvBoolean('AGENTDOCK_LOCAL_ONLY', { AGENTDOCK_LOCAL_ONLY: 'true' }, { mode: 'strict-true' })).toBe(true);
    expect(readEnvBoolean('AGENTDOCK_LOCAL_ONLY', { AGENTDOCK_LOCAL_ONLY: '1' }, { mode: 'strict-true' })).toBe(false);
    expect(readEnvBoolean('AGENTDOCK_ALLOW_SELF_RESTART', { AGENTDOCK_ALLOW_SELF_RESTART: 'yes' }, { mode: 'truthy' })).toBe(true);
    expect(readEnvBoolean('AGENTDOCK_ALLOW_SELF_RESTART', { AGENTDOCK_ALLOW_SELF_RESTART: 'nope' }, { mode: 'truthy' })).toBe(false);
    expect(readEnvBoolean('AGENTDOCK_WEB_AUTH', { AGENTDOCK_WEB_AUTH: 'off' }, { mode: 'opt-out' })).toBe(false);
    expect(readEnvBoolean('AGENTDOCK_WEB_AUTH', { AGENTDOCK_WEB_AUTH: 'enabled' }, { mode: 'opt-out' })).toBe(true);
    expect(readEnvBoolean('AGENTDOCK_WEB_AUTH', {}, { mode: 'opt-out', fallback: true })).toBe(true);
    expect(readEnvBoolean('AGENTDOCK_HERDR_AUTO_START', { AGENTDOCK_HERDR_AUTO_START: 'invalid' }, { fallback: true })).toBe(true);

    // Number
    expect(readEnvNumber('AGENTDOCK_PORT', { AGENTDOCK_PORT: '4310' }, { integer: true, positive: true })).toBe(4310);
    expect(readEnvNumber('AGENTDOCK_PORT', { AGENTDOCK_PORT: '43.5' }, { integer: true, fallback: 4310 })).toBe(4310);
    expect(readEnvNumber('AGENTDOCK_PORT', { AGENTDOCK_PORT: '0' }, { positive: true, fallback: 4310 })).toBe(4310);
    expect(readEnvNumber('AGENTDOCK_LOG_MAX_FILES', { AGENTDOCK_LOG_MAX_FILES: '25' }, { min: 1, max: 20, fallback: 5 })).toBe(5);
    expect(readEnvNumber('AGENTDOCK_LOG_MAX_BYTES', { AGENTDOCK_LOG_MAX_BYTES: '0' }, { nonNegative: true })).toBe(0);

    // Enum
    expect(readEnvEnum('AGENTDOCK_DEFAULT_ENGINE', { AGENTDOCK_DEFAULT_ENGINE: 'HERDER' })).toBe('herder');
    expect(readEnvEnum('AGENTDOCK_DEFAULT_ENGINE', { AGENTDOCK_DEFAULT_ENGINE: 'HERDER' }, undefined, { caseInsensitive: false, fallback: 'acpx' })).toBe('acpx');
    expect(readEnvEnum('AGENTDOCK_DEFAULT_ENGINE', { AGENTDOCK_DEFAULT_ENGINE: 'unknown' }, undefined, { fallback: 'acpx' })).toBe('acpx');
  });

  it('never leaks sensitive, never-exposure, or unregistered values in display formatting', () => {
    expect(formatEnvValueForDisplay('AGENTDOCK_PORT', '4310')).toBe('4310');
    expect(formatEnvValueForDisplay('LARK_APP_SECRET', 'super-secret-token')).toBeUndefined();
    expect(formatEnvValueForDisplay('AGENTDOCK_AGENTS_JSON', '[{"env":{"API_KEY":"sk-xxx"}}]')).toBeUndefined();
    expect(formatEnvValueForDisplay('AGENTDOCK_DESKTOP_INSTANCE', 'nonce-123')).toBeUndefined();
    expect(formatEnvValueForDisplay('agentdock_group_tools_token', 'tok-123')).toBeUndefined();
    expect(formatEnvValueForDisplay('AGENTDOCK_DAEMONIZED', '1')).toBeUndefined();
    expect(formatEnvValueForDisplay('UNREGISTERED_KEY', 'anything')).toBeUndefined();
  });

  it('round-trips formatEnvExample() through parseEnvExampleKeys() with zero drift', () => {
    const rendered = formatEnvExample();
    const keys = parseEnvExampleKeys(rendered);
    const expected = listEnvVars({ inEnvExample: true }).map(entry => entry.key);
    expect(new Set(keys)).toEqual(new Set(expected));
    expect(keys.length).toBe(expected.length);
  });
});
