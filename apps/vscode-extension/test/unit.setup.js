// Unit test configuration for better mocking
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const nock = require('nock');

// Mock GitHub API responses to avoid rate limiting in unit tests
const mockRelease = {
  id: 123456,
  tag_name: 'v1.2.3',
  name: 'Test Release v1.2.3',
  published_at: '2025-09-16T08:00:00Z',
  assets: [
    {
      id: 1,
      name: 'vscode-bundle.zip',
      browser_download_url: 'https://github.com/test-owner/test-repo/releases/download/v1.2.3/vscode-bundle.zip',
      size: 4096,
      content_type: 'application/zip'
    }
  ]
};

const mockRepo = {
  id: 123456,
  name: 'test-repo',
  full_name: 'test-owner/test-repo',
  private: false
};

// Set up GitHub API mocks
function setupMocks() {
  // Clean up any existing mocks
  nock.cleanAll();

  // Mock all GitHub API endpoints
  nock('https://api.github.com')
    .get('/repos/test-owner/test-repo/releases/latest')
    .reply(200, mockRelease)
    .persist();

  nock('https://api.github.com')
    .get('/repos/test-owner/test-repo/releases')
    .query(true)
    .reply(200, [mockRelease])
    .persist();

  nock('https://api.github.com')
    .get(/\/repos\/test-owner\/test-repo\/releases\/tags\/.+/)
    .reply(200, mockRelease)
    .persist();

  nock('https://api.github.com')
    .get('/repos/test-owner/test-repo')
    .reply(200, mockRepo)
    .persist();
}

// Setup mocks immediately
setupMocks();

/**
 * The user folders tests must never touch. Each test gets its own config
 * folder. The cache folder is one per run, because modules resolve it once
 * when they load (the GitHub release-asset cache), and it is emptied before
 * each test. `AI_PRIMITIVES_HUB_CACHE`, which takes precedence over
 * `XDG_CACHE_HOME`, is unset so it never points at a real cache.
 */
const runXdgHome = fs.mkdtempSync(path.join(os.tmpdir(), 'unit-xdg-run-'));
const runCacheHome = path.join(runXdgHome, 'cache');
process.env.XDG_CONFIG_HOME = path.join(runXdgHome, 'config');
process.env.XDG_CACHE_HOME = runCacheHome;
delete process.env.AI_PRIMITIVES_HUB_CACHE;
process.on('exit', () => fs.rmSync(runXdgHome, { recursive: true, force: true }));
const isolated = { XDG_CONFIG_HOME: undefined, XDG_CACHE_HOME: undefined, AI_PRIMITIVES_HUB_CACHE: undefined };
let testConfigHome = '';
// Export for use in tests if needed
module.exports = {
  setupMocks,
  mockRelease,
  mockRepo,
  // Each test gets its own XDG config folder and an empty cache folder, so the
  // shared user record and the caches never touch the real home folder or
  // leak between tests.
  mochaHooks: {
    beforeEach() {
      for (const name of Object.keys(isolated)) {
        isolated[name] = process.env[name];
      }
      testConfigHome = fs.mkdtempSync(path.join(os.tmpdir(), 'unit-xdg-config-'));
      fs.rmSync(runCacheHome, { recursive: true, force: true });
      process.env.XDG_CONFIG_HOME = testConfigHome;
      process.env.XDG_CACHE_HOME = runCacheHome;
      delete process.env.AI_PRIMITIVES_HUB_CACHE;
    },
    afterEach() {
      for (const [name, value] of Object.entries(isolated)) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
      fs.rmSync(testConfigHome, { recursive: true, force: true });
    }
  }
};
