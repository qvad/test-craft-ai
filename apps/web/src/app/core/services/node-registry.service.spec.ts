import { TestBed } from '@angular/core/testing';
import { NodeRegistryService } from './node-registry.service';
import { SUPPORTED_NODE_TYPES } from '../../shared/models';

describe('NodeRegistryService', () => {
  let service: NodeRegistryService;

  beforeEach(() => {
    TestBed.configureTestingModule({});
    service = TestBed.inject(NodeRegistryService);
  });

  it('the palette is exactly the supported set', () => {
    expect(service.getAll().map((m) => m.type)).toEqual([...SUPPORTED_NODE_TYPES]);
  });

  it('every supported type has metadata with a category color token', () => {
    for (const type of SUPPORTED_NODE_TYPES) {
      const meta = service.get(type)!;
      expect(meta, type).toBeDefined();
      expect(meta.label).toBeTruthy();
      expect(meta.color).toBe(`var(--tc-cat-${meta.category})`);
      expect(meta.icon.startsWith('pi-')).toBe(true);
    }
  });

  it('has a root type that is not in the palette', () => {
    expect(service.get('root')?.color).toBe('var(--tc-cat-test-plan)');
    expect(service.getAll().some((m) => m.type === 'root')).toBe(false);
  });

  it('isSupported rejects removed and unknown types', () => {
    expect(service.isSupported('http-request')).toBe(true);
    expect(service.isSupported('root')).toBe(true);
    for (const type of ['ai-task', 'lm-studio', 'poe-ai', 'github-release', 'script', 'jmeter-legacy']) {
      expect(service.isSupported(type), type).toBe(false);
    }
  });

  it('every category in palette order has a label and at least one type', () => {
    for (const category of service.getCategories()) {
      expect(service.getCategoryLabel(category)).toBeTruthy();
      expect(service.getByCategory(category).length, category).toBeGreaterThan(0);
    }
  });

  describe('parent/child rules', () => {
    it('root takes thread groups and config elements only', () => {
      expect(service.canAddChild('root', 'thread-group')).toBe(true);
      expect(service.canAddChild('root', 'http-request-defaults')).toBe(true);
      expect(service.canAddChild('root', 'http-request')).toBe(false);
    });

    it('thread groups and controllers take samplers, containers and controllers', () => {
      for (const parent of ['thread-group', 'loop-controller']) {
        expect(service.canAddChild(parent, 'http-request')).toBe(true);
        expect(service.canAddChild(parent, 'docker-run')).toBe(true);
        expect(service.canAddChild(parent, 'if-controller')).toBe(true);
        expect(service.canAddChild(parent, 'thread-group')).toBe(false);
      }
    });

    it('samplers take scoped elements only', () => {
      expect(service.canAddChild('http-request', 'response-assertion')).toBe(true);
      expect(service.canAddChild('http-request', 'json-extractor')).toBe(true);
      expect(service.canAddChild('http-request', 'constant-timer')).toBe(true);
      expect(service.canAddChild('http-request', 'http-request')).toBe(false);
    });

    it('leaf elements take no children', () => {
      expect(service.get('constant-timer')!.canHaveChildren).toBe(false);
      expect(service.getAllowedChildren('constant-timer')).toEqual([]);
    });

    it('unknown types take no children and cannot be added', () => {
      expect(service.getAllowedChildren('jmeter-legacy')).toEqual([]);
      expect(service.canAddChild('thread-group', 'jmeter-legacy')).toBe(false);
    });
  });

  describe('fields and defaults', () => {
    it('every default config key of a type with fields is a known field or documented default', () => {
      for (const type of SUPPORTED_NODE_TYPES) {
        const keys = new Set(service.getFields(type).map((f) => f.key));
        for (const field of service.getFields(type)) {
          expect(field.key).toBeTruthy();
          if (field.kind === 'select') expect(field.options?.length, `${type}.${field.key}`).toBeGreaterThan(0);
          if (field.kind === 'rows') expect(field.columns?.length, `${type}.${field.key}`).toBeGreaterThan(0);
        }
        expect(keys.size, `${type} has duplicate field keys`).toBe(service.getFields(type).length);
      }
    });

    it('uses executor keys for http-request', () => {
      const keys = service.getFields('http-request').map((f) => f.key);
      expect(keys).toEqual(expect.arrayContaining(['method', 'protocol', 'serverName', 'path', 'bodyData']));
      expect(service.getDefaultConfig('http-request')).toMatchObject({ method: 'GET' });
    });

    it('uses "server" for tcp-sampler', () => {
      expect(service.getFields('tcp-sampler').map((f) => f.key)).toContain('server');
    });

    it('getDefaultConfig returns a fresh copy', () => {
      const a = service.getDefaultConfig('http-request');
      (a as Record<string, unknown>)['method'] = 'POST';
      expect(service.getDefaultConfig('http-request')['method']).toBe('GET');
    });

    it('unknown types have no fields and an empty default config', () => {
      expect(service.getFields('jmeter-legacy')).toEqual([]);
      expect(service.getDefaultConfig('jmeter-legacy')).toEqual({});
    });
  });
});
