import {
  describe,
  expect,
  it,
} from 'vitest';
import schema from '../../src/public/schemas/deployment-manifest.schema.json';

describe('deployment manifest schema', () => {
  it('allows framework-neutral evaluation declarations on items', () => {
    const evalsSchema = Object.entries(schema.definitions.item.properties)
      .find(([name]) => name === 'evals')?.[1];

    expect(evalsSchema).toEqual({
      type: 'object',
      required: ['sourcePath', 'framework'],
      properties: {
        path: { $ref: '#/definitions/bundlePath' },
        sourcePath: { type: 'string', minLength: 1 },
        framework: { type: 'string', minLength: 1 }
      },
      additionalProperties: false
    });
  });
});
