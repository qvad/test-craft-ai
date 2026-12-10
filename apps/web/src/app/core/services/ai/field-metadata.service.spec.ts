import { TestBed } from '@angular/core/testing';
import { FieldMetadataService } from './field-metadata.service';
import { NodeRegistryService } from '../node-registry.service';
import { SUPPORTED_NODE_TYPES } from '../../../shared/models';

describe('FieldMetadataService', () => {
  let service: FieldMetadataService;
  let registry: NodeRegistryService;

  beforeEach(() => {
    TestBed.configureTestingModule({});
    service = TestBed.inject(FieldMetadataService);
    registry = TestBed.inject(NodeRegistryService);
  });

  it('returns one entry per registry field, with the same keys', () => {
    for (const type of SUPPORTED_NODE_TYPES) {
      expect(service.getFields(type).map((f) => f.key)).toEqual(registry.getFields(type).map((f) => f.key));
    }
  });

  it('describes http-request with canonical keys and enum values', () => {
    const fields = service.getFields('http-request');
    const method = fields.find((f) => f.key === 'method')!;
    expect(method.dataType).toBe('enum');
    expect(method.allowedValues).toContain('POST');
    expect(method.defaultValue).toBe('GET');
    expect(method.supportsVariables).toBe(false);

    expect(fields.find((f) => f.key === 'serverName')!.dataType).toBe('string');
    expect(fields.find((f) => f.key === 'parameters')!.semanticHints.join(' ')).toContain('name, value');
    expect(fields.find((f) => f.key === 'bodyData')!.dataType).toBe('code');
  });

  it('maps registry kinds to data types', () => {
    const docker = service.getFields('docker-run');
    expect(docker.find((f) => f.key === 'ports')!.dataType).toBe('array');
    expect(docker.find((f) => f.key === 'environment')!.dataType).toBe('object');
  });

  it('returns no fields for unknown or unsupported types', () => {
    expect(service.getFields('not-a-type')).toEqual([]);
  });

  it('every field has a label and description', () => {
    for (const type of SUPPORTED_NODE_TYPES) {
      for (const f of service.getFields(type)) {
        expect(f.label).toBeTruthy();
        expect(f.description).toBeTruthy();
      }
    }
  });
});
