import { PlanDetail, PlanJson } from '../api/api-types';
import { isOn, planDetailToTree, planJsonToTree, rootIdFor, treeToPlanJson, variableToJson, variablesFromJson } from './plan-json';

const sample: PlanJson = {
  name: 'Checkout',
  description: 'Buys one item',
  tags: ['smoke'],
  variables: { baseUrl: 'http://localhost:3000', user: { type: 'string', default: 'alice' } },
  settings: { stopOnError: true },
  nodes: [
    {
      id: 'tg',
      name: 'Users',
      type: 'thread-group',
      enabled: true,
      config: { threads: 2, iterations: 1 },
      children: [
        {
          id: 'req',
          name: 'GET home',
          type: 'http-request',
          enabled: true,
          timeout: 5000,
          retries: 2,
          continueOnError: true,
          description: 'home page',
          config: { method: 'GET', url: '${baseUrl}/' },
          children: [{ id: 'assert', name: 'Status 200', type: 'response-assertion', enabled: false }],
        },
      ],
    },
  ],
};

let counter = 0;
const ids = () => `gen-${++counter}`;

describe('plan-json', () => {
  beforeEach(() => (counter = 0));

  describe('planJsonToTree', () => {
    it('creates a root node for the plan with the plan name and description', () => {
      const { plan, nodes } = planJsonToTree(sample, { id: 'p1', version: 3, persisted: true }, ids);
      const root = nodes.get(rootIdFor('p1'))!;
      expect(plan.rootNodeId).toBe('root-p1');
      expect(root.type).toBe('root');
      expect(root.name).toBe('Checkout');
      expect(root.description).toBe('Buys one item');
      expect(root.children).toEqual(['tg']);
      expect(plan.version).toBe(3);
      expect(plan.persisted).toBe(true);
    });

    it('keeps node ids, order, parents and node-level fields', () => {
      const { nodes } = planJsonToTree(sample, { id: 'p1', version: 1, persisted: true }, ids);
      const req = nodes.get('req')!;
      expect(req.parentId).toBe('tg');
      expect(req.order).toBe(0);
      expect(req.timeout).toBe(5000);
      expect(req.retries).toBe(2);
      expect(req.continueOnError).toBe(true);
      expect(req.description).toBe('home page');
      expect(req.config).toEqual({ method: 'GET', url: '${baseUrl}/' });
      expect(nodes.get('assert')!.enabled).toBe(false);
      expect(nodes.get('tg')!.children).toEqual(['req']);
    });

    it('maps tags, variables and settings', () => {
      const { plan } = planJsonToTree(sample, { id: 'p1', version: 1, persisted: true }, ids);
      expect(plan.tags).toEqual(['smoke']);
      expect(plan.settings.stopOnError).toBe(true);
      expect(plan.variables.map((v) => [v.name, v.value])).toEqual([
        ['baseUrl', 'http://localhost:3000'],
        ['user', 'alice'],
      ]);
    });

    it('gives fresh ids to nodes with missing or duplicate ids', () => {
      const json: PlanJson = {
        name: 'dup',
        nodes: [
          { id: 'a', name: 'one', type: 'thread-group' },
          { id: 'a', name: 'two', type: 'thread-group' },
          { id: '', name: 'three', type: 'thread-group' },
        ],
      };
      const { nodes } = planJsonToTree(json, { id: 'p', version: 0, persisted: false }, ids);
      expect(nodes.get('root-p')!.children).toEqual(['a', 'gen-1', 'gen-2']);
    });

    it('keeps unsupported node types', () => {
      const json: PlanJson = { name: 'x', nodes: [{ id: 'n', name: 'Old', type: 'jmeter-legacy-thing', config: { a: 1 } }] };
      const { nodes } = planJsonToTree(json, { id: 'p', version: 0, persisted: false }, ids);
      expect(nodes.get('n')!.type).toBe('jmeter-legacy-thing');
      expect(nodes.get('n')!.config).toEqual({ a: 1 });
    });

    it('does not share config objects with the input', () => {
      const { nodes } = planJsonToTree(sample, { id: 'p1', version: 1, persisted: true }, ids);
      (nodes.get('req')!.config as Record<string, unknown>)['method'] = 'POST';
      expect(sample.nodes[0].children![0].config!['method']).toBe('GET');
    });
  });

  describe('treeToPlanJson', () => {
    it('round-trips plan JSON (string variables)', () => {
      const { plan, nodes } = planJsonToTree(sample, { id: 'p1', version: 1, persisted: true }, ids);
      const json = treeToPlanJson(plan, nodes);
      // Round 7 (A-1): a typed `{ type, default }` variable is written back unchanged.
      expect(json).toEqual(sample);
    });

    it('follows the children array order, not insertion order', () => {
      const { plan, nodes } = planJsonToTree(
        {
          name: 'order',
          nodes: [
            { id: 'a', name: 'A', type: 'thread-group' },
            { id: 'b', name: 'B', type: 'thread-group' },
          ],
        },
        { id: 'p', version: 0, persisted: false },
        ids
      );
      const root = nodes.get('root-p')!;
      nodes.set('root-p', { ...root, children: ['b', 'a'] });
      expect(treeToPlanJson(plan, nodes).nodes.map((n) => n.id)).toEqual(['b', 'a']);
    });

    it('uses the root node name and description', () => {
      const { plan, nodes } = planJsonToTree(sample, { id: 'p1', version: 1, persisted: true }, ids);
      const root = nodes.get('root-p1')!;
      nodes.set('root-p1', { ...root, name: 'Renamed', description: 'New text' });
      const json = treeToPlanJson(plan, nodes);
      expect(json.name).toBe('Renamed');
      expect(json.description).toBe('New text');
    });

    it('omits empty optional fields', () => {
      const { plan, nodes } = planJsonToTree(
        { name: 'bare', nodes: [{ id: 'a', name: 'A', type: 'thread-group' }] },
        { id: 'p', version: 0, persisted: false },
        ids
      );
      const json = treeToPlanJson(plan, nodes);
      expect(json).toEqual({ name: 'bare', nodes: [{ id: 'a', name: 'A', type: 'thread-group', enabled: true }] });
    });

    it('drops variables without a name', () => {
      const { plan, nodes } = planJsonToTree({ name: 'v', nodes: [] }, { id: 'p', version: 0, persisted: false }, ids);
      const json = treeToPlanJson(
        { ...plan, variables: [{ id: '1', name: ' ', value: 'x' }, { id: '2', name: 'k', value: 'v' }] },
        nodes
      );
      expect(json.variables).toEqual({ k: 'v' });
    });
  });

  it('variablesFromJson accepts strings and typed defaults', () => {
    expect(variablesFromJson({ a: 'x', b: { type: 'string', default: 'y' } }).map((v) => v.value)).toEqual(['x', 'y']);
    expect(variablesFromJson(undefined)).toEqual([]);
  });

  it('planDetailToTree marks the plan persisted with server dates', () => {
    const detail: PlanDetail = {
      ...sample,
      id: 'srv',
      version: 7,
      nodeCount: 3,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    };
    const { plan } = planDetailToTree(detail);
    expect(plan.id).toBe('srv');
    expect(plan.persisted).toBe(true);
    expect(plan.version).toBe(7);
    expect(plan.updatedAt.toISOString()).toBe('2026-01-02T00:00:00.000Z');
  });

  describe('r7-web lossless round trip', () => {
    const roundTrip = (json: PlanJson) => {
      const { plan, nodes } = planJsonToTree(json, { id: 'p', version: 1, persisted: true }, ids);
      return treeToPlanJson(plan, nodes);
    };

    it('r7-web A-1: keeps numeric, boolean, array and object variables', () => {
      const variables = {
        port: 8080,
        debug: false,
        hosts: ['a', 'b'],
        user: { value: 'bob' },
        pool: { type: 'number', default: 5 },
        empty: '',
      };
      expect(roundTrip({ name: 'v', variables, nodes: [] }).variables).toEqual(variables);
    });

    it('r7-web A-1: shows typed values as text and an edit changes only that field', () => {
      const vars = variablesFromJson({ port: 8080, hosts: ['a'], user: { value: 'bob' }, pool: { type: 'number', default: 5 } });
      expect(vars.map((v) => v.value)).toEqual(['8080', '["a"]', 'bob', '5']);
      expect(variableToJson(vars[0])).toBe(8080);
      expect(variableToJson({ ...vars[2], value: 'carol' })).toEqual({ value: 'carol' });
      expect(variableToJson({ ...vars[3], value: '7' })).toEqual({ type: 'number', default: 7 });
      expect(variableToJson({ ...vars[0], value: '9090' })).toBe(9090);
      expect(variableToJson({ ...vars[0], value: 'abc' })).toBe('abc');
    });

    it('r7-web A-2: keeps a string timeout and retries', () => {
      const json: PlanJson = {
        name: 't',
        nodes: [{ id: 'n', name: 'N', type: 'http-request', timeout: '3000', retries: '2', config: {} }],
      };
      expect(roundTrip(json).nodes[0]).toMatchObject({ timeout: '3000', retries: '2' });
      const json2: PlanJson = { name: 't', nodes: [{ id: 'n', name: 'N', type: 'http-request', timeout: '1s' }] };
      expect(roundTrip(json2).nodes[0].timeout).toBe('1s');
    });

    it('r7-web A-3: keeps settings.stopOnError = "yes" and other settings keys', () => {
      const settings = { stopOnError: 'yes', maxSteps: 100, environment: 'qa' };
      expect(roundTrip({ name: 's', settings, nodes: [] }).settings).toEqual(settings);
      expect(isOn('YES')).toBe(true);
      expect(isOn('On')).toBe(true);
      expect(isOn('no')).toBe(false);
      expect(isOn(1)).toBe(false);
    });

    it('r7-web A-4: keeps unknown plan and node keys and continueOnError = "no"', () => {
      const json: PlanJson = {
        name: 'x',
        author: 'dana',
        environments: { qa: { variables: { host: 'qa' } } },
        connections: { db: { host: 'db' } },
        nodes: [
          { id: 'n', name: 'N', type: 'http-request', enabled: true, retryDelay: '500ms', continueOnError: 'no', config: { url: 'u' } },
        ],
      };
      expect(roundTrip(json)).toEqual(json);
    });

    it('r7-web A-4: a duplicate node id is written back unchanged', () => {
      const json: PlanJson = {
        name: 'dup',
        nodes: [
          { id: 'a', name: 'one', type: 'thread-group' },
          { id: 'a', name: 'two', type: 'thread-group' },
        ],
      };
      expect(roundTrip(json).nodes.map((n) => n.id)).toEqual(['a', 'a']);
    });
  });
});
