import * as assert from 'node:assert';
import {
  suite,
  test,
} from 'mocha';
import {
  primitiveSearchNotice,
} from '../../src/ui/marketplace-view-provider';

suite('primitiveSearchNotice', () => {
  test('shows nothing when the current index answered', () => {
    assert.strictEqual(primitiveSearchNotice('current', true), undefined);
    assert.strictEqual(primitiveSearchNotice('current', false), undefined);
  });

  test('says when an earlier index answered', () => {
    assert.strictEqual(primitiveSearchNotice('previous', true), 'Results come from an earlier search index while the current one is built.');
    assert.strictEqual(primitiveSearchNotice('previous', false), 'Results come from an earlier search index.');
  });

  test('says when no index answered and search matched bundle fields only', () => {
    assert.match(primitiveSearchNotice('none', true) ?? '', /^The search index is being built\./);
    assert.match(primitiveSearchNotice('none', false) ?? '', /^The search index is not available\./);
  });
});
