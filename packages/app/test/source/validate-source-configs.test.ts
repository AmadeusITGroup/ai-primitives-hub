import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import {
  generateSourceConfigMarkdown,
  listSourceConfigFiles,
  validateAllSourceConfigs,
} from '../../src/source/validate-source-configs';

let tempDir: string;

const ALLOWLISTS = `
quality_gates: [pending, approved, blocked]
kinds: [prompt, agent, mcp]
labels: [backend, frontend]
risk_indicators: [low, medium, high, unknown]
recommendations: [recommended, neutral]
`;

const HUB_CONFIG = `
sources:
  - id: acme-tool
  - id: org-tool
`;

const VALID_CONFIG = `
id: acme-tool
version: 1.2.3
author: acme
kinds:
  prompt: 2
qualityGateStatus: approved
releaseDate: '2026-01-01'
labels: [backend]
`;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'validate-source-configs-test-'));
  fs.mkdirSync(path.join(tempDir, '.config', 'sources'), { recursive: true });
  fs.writeFileSync(path.join(tempDir, '.config', 'allowlists.yaml'), ALLOWLISTS);
  fs.writeFileSync(path.join(tempDir, 'hub-config.yml'), HUB_CONFIG);
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const writeConfig = (relDir: string, name: string, content: string): void => {
  const dir = path.join(tempDir, '.config', 'sources', relDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), content);
};

describe('listSourceConfigFiles', () => {
  it('finds configs in both org-nested and flat layouts', () => {
    writeConfig('amadeus', 'org-tool.config.yaml', VALID_CONFIG);
    writeConfig('.', 'acme-tool.config.yaml', VALID_CONFIG);
    const files = listSourceConfigFiles(tempDir);
    expect(files).toContain('.config/sources/acme-tool.config.yaml');
    expect(files).toContain('.config/sources/amadeus/org-tool.config.yaml');
  });

  it('returns [] when the sources dir is absent', () => {
    fs.rmSync(path.join(tempDir, '.config', 'sources'), { recursive: true });
    expect(listSourceConfigFiles(tempDir)).toEqual([]);
  });
});

describe('validateAllSourceConfigs', () => {
  it('passes for a clean org-nested config', () => {
    writeConfig('amadeus', 'acme-tool.config.yaml', VALID_CONFIG);
    const result = validateAllSourceConfigs(tempDir);
    expect(result.ok).toBe(true);
    expect(result.totalFiles).toBe(1);
    expect(result.errors).toEqual([]);
  });

  it('aggregates errors across files and reports the offending file', () => {
    writeConfig('amadeus', 'acme-tool.config.yaml', VALID_CONFIG);
    writeConfig(
      'amadeus',
      'org-tool.config.yaml',
      VALID_CONFIG.replace('id: acme-tool', 'id: org-tool').replace('qualityGateStatus: approved', 'qualityGateStatus: bogus')
    );
    const result = validateAllSourceConfigs(tempDir);
    expect(result.ok).toBe(false);
    const bad = result.fileResults.find((r) => r.file.endsWith('org-tool.config.yaml'));
    expect(bad?.errors.some((e) => e.includes('allowlists.yaml:quality_gates'))).toBe(true);
  });

  it('reports a YAML parse error without throwing', () => {
    writeConfig('.', 'acme-tool.config.yaml', 'id: acme-tool\n  bad: : indent');
    const result = validateAllSourceConfigs(tempDir);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('YAML parse error'))).toBe(true);
  });

  it('flags an id not present in hub-config.yml', () => {
    writeConfig('.', 'ghost.config.yaml', VALID_CONFIG.replace('id: acme-tool', 'id: ghost'));
    const result = validateAllSourceConfigs(tempDir);
    expect(result.errors.some((e) => e.includes('does not match any source'))).toBe(true);
  });
});

describe('generateSourceConfigMarkdown', () => {
  it('renders a pass summary', () => {
    writeConfig('.', 'acme-tool.config.yaml', VALID_CONFIG);
    const md = generateSourceConfigMarkdown(validateAllSourceConfigs(tempDir));
    expect(md).toContain('source config(s) valid');
  });

  it('renders errors when validation fails', () => {
    writeConfig('.', 'acme-tool.config.yaml', VALID_CONFIG.replace('qualityGateStatus: approved', 'qualityGateStatus: bogus'));
    const md = generateSourceConfigMarkdown(validateAllSourceConfigs(tempDir));
    expect(md).toContain('Validation failed');
    expect(md).toContain('### Errors');
  });
});
