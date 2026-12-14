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

/** The XDG folders each test gets, and the values they replaced. */
const XDG_VARIABLES = ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME'];
const xdgIsolation = { saved: {}, temp: '' };
// Outside a test (suite setup, module load) run-wide XDG config and cache
// folders are used, so nothing ever reads or writes the real ~/.config or
// ~/.cache (such as the GitHub release-asset cache).
const runXdgHome = fs.mkdtempSync(path.join(os.tmpdir(), 'unit-xdg-run-'));
process.env.XDG_CONFIG_HOME = path.join(runXdgHome, 'config');
process.env.XDG_CACHE_HOME = path.join(runXdgHome, 'cache');
process.on('exit', () => fs.rmSync(runXdgHome, { recursive: true, force: true }));
// Export for use in tests if needed
module.exports = {
  setupMocks,
  mockRelease,
  mockRepo,
  // Each test gets its own XDG config and cache folders, so the shared user
  // record and the caches never touch the real home folder or leak between tests.
  mochaHooks: {
    beforeEach() {
      xdgIsolation.temp = fs.mkdtempSync(path.join(os.tmpdir(), 'unit-xdg-'));
      for (const name of XDG_VARIABLES) {
        xdgIsolation.saved[name] = process.env[name];
        process.env[name] = path.join(xdgIsolation.temp, name === 'XDG_CACHE_HOME' ? 'cache' : 'config');
      }
    },
    afterEach() {
      for (const name of XDG_VARIABLES) {
        if (xdgIsolation.saved[name] === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = xdgIsolation.saved[name];
        }
      }
      fs.rmSync(xdgIsolation.temp, { recursive: true, force: true });
    }
  }
};
