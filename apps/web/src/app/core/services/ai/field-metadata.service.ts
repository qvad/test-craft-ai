import { Injectable, inject } from '@angular/core';
import { NodeType } from '../../../shared/models';
import { FieldDef, NodeRegistryService } from '../node-registry.service';

/**
 * Data types supported for field values.
 */
export type FieldDataType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'enum'
  | 'json'
  | 'code'
  | 'array'
  | 'object';

/**
 * Metadata describing a configurable field for AI understanding.
 */
export interface FieldMetadata {
  /** Config key, as read by the executor */
  key: string;
  label: string;
  description: string;
  dataType: FieldDataType;
  required: boolean;
  /** For enum types, the allowed values */
  allowedValues?: string[];
  example?: unknown;
  /** Whether ${variables} can be used in this field */
  supportsVariables: boolean;
  semanticHints: string[];
  defaultValue?: unknown;
}

const DATA_TYPES: Record<FieldDef['kind'], FieldDataType> = {
  text: 'string',
  password: 'string',
  textarea: 'string',
  csv: 'string',
  number: 'number',
  boolean: 'boolean',
  select: 'enum',
  code: 'code',
  list: 'array',
  rows: 'object',
  map: 'object',
  json: 'object',
};

/**
 * Field descriptions for AI Auto-Fill, derived from the node registry so
 * the AI fills the same canonical keys the editor and the runner use.
 */
@Injectable({
  providedIn: 'root'
})
export class FieldMetadataService {
  private readonly registry = inject(NodeRegistryService);

  getFields(nodeType: NodeType): FieldMetadata[] {
    const defaults = this.registry.get(nodeType)?.defaultConfig ?? {};
    return this.registry.getFields(nodeType).map((field) => toMetadata(field, defaults[field.key]));
  }
}

function toMetadata(field: FieldDef, defaultValue: unknown): FieldMetadata {
  const dataType = DATA_TYPES[field.kind];
  const hints: string[] = [];
  if (field.hint) hints.push(field.hint);
  if (field.kind === 'rows' && field.columns) {
    hints.push(`Array of objects with keys: ${field.columns.map((c) => c.key).join(', ')}`);
  }
  if (field.kind === 'map') hints.push('Object of string keys to string values');
  if (field.kind === 'code' && field.language) hints.push(`${field.language} source`);

  const metadata: FieldMetadata = {
    key: field.key,
    label: field.label,
    description: field.hint ?? field.label,
    dataType,
    required: field.required === true,
    supportsVariables: dataType !== 'boolean' && dataType !== 'enum',
    semanticHints: hints,
  };
  if (field.options) metadata.allowedValues = field.options.map((o) => String(o.value));
  if (field.placeholder) metadata.example = field.placeholder;
  if (defaultValue !== undefined) metadata.defaultValue = defaultValue;
  return metadata;
}
