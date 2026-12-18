/**
 * JSON Schema adapter for the core SchemaValidator port (currently backed by Ajv).
 * Used by governance configuration loading.
 * @module governance/json-schema-validator
 */
import {
  isDeepStrictEqual,
} from 'node:util';
import {
  type SchemaValidationOutcome,
  type SchemaValidator,
} from '@ai-primitives-hub/core';
import Ajv, {
  type ValidateFunction,
} from 'ajv';
import addFormats from 'ajv-formats';

export interface JsonSchemaValidatorOptions {
  /** Strict schema mode. Off by default to accept the repository's existing schemas. */
  strict?: boolean;
  /** Schemas available to references in validated documents. */
  schemas?: object[];
}

export class JsonSchemaValidator implements SchemaValidator {
  private readonly ajv: Ajv;
  private readonly compiled = new WeakMap<object, ValidateFunction>();

  public constructor(options: JsonSchemaValidatorOptions = {}) {
    this.ajv = new Ajv({ allErrors: true, strict: options.strict ?? false });
    addFormats(this.ajv);
    this.ajv.addFormat('semver', /^\d+\.\d+\.\d+(-[a-zA-Z0-9.-]+)?$/);
    for (const schema of options.schemas ?? []) {
      this.ajv.addSchema(schema);
    }
  }

  public validate(schema: object, data: unknown): SchemaValidationOutcome {
    let validate = this.compiled.get(schema);
    if (!validate) {
      const id = '$id' in schema && typeof schema.$id === 'string' ? schema.$id : undefined;
      const registered = id ? this.ajv.getSchema(id) : undefined;
      validate = registered && isDeepStrictEqual(registered.schema, schema) ? registered : this.ajv.compile(schema);
      this.compiled.set(schema, validate);
    }
    const valid = validate(data) === true;
    return {
      valid,
      issues: valid
        ? []
        : (validate.errors ?? []).map((error) => ({
          instancePath: error.instancePath,
          keyword: error.keyword,
          message: error.message ?? 'validation failed',
          params: error.params as Record<string, unknown>
        }))
    };
  }
}
