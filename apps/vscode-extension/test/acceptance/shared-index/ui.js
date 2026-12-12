/* global require, process, setTimeout, module -- real Marketplace acceptance helpers */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const vscode = require('vscode');

const observeMs = Number(process.env.APH_SHARED_INDEX_OBSERVE_MS || '0');
const output = observeMs > 0 ? vscode.window.createOutputChannel('Shared index acceptance') : undefined;

async function observe(message, delay = 0) {
  process.stdout.write(`ACCEPTANCE: ${message}\n`);
  if (output) {
    output.appendLine(message);
    vscode.window.setStatusBarMessage(message, observeMs + delay);
    void vscode.window.showInformationMessage(message);
  }
  if (delay) {
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

async function marketplaceFrame(page) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      if (await frame.locator('#searchBox').isVisible().catch(() => false)) {
        return frame;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Marketplace search box did not become visible');
}

async function assertAbsent(file) {
  await assert.rejects(fs.lstat(file), (error) => error.code === 'ENOENT', `Expected no file at ${file}`);
}

module.exports = { observe, observeMs, marketplaceFrame, assertAbsent };
