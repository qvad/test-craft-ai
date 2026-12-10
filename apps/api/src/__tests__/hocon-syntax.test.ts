import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseHoconText, HoconSyntaxError } from '../modules/hocon/hocon-syntax.js';
import { HoconParser, parseHocon } from '../modules/hocon/parser.js';

const parse = (text: string, env: Record<string, string> = {}) => parseHoconText(text, { env });
const repoFile = (name: string) =>
  fileURLToPath(new URL(`../../../../tests/${name}`, import.meta.url));

describe('parseHoconText', () => {
  it('reads objects, arrays and scalar types', () => {
    expect(
      parse(`
        # comment
        testcraft {
          version = "1.0"   // trailing comment
          /* block
             comment */
          plan {
            name: "Demo"
            threads = 4
            ratio = 0.5
            enabled = true
            nothing = null
            timeout = 30s
            tags = ["a", "b",]
            nodes = [
              { name = "one", type = "http-request" }
              { name = "two" }
            ]
          }
        }
      `)
    ).toEqual({
      testcraft: {
        version: '1.0',
        plan: {
          name: 'Demo',
          threads: 4,
          ratio: 0.5,
          enabled: true,
          nothing: null,
          timeout: '30s',
          tags: ['a', 'b'],
          nodes: [{ name: 'one', type: 'http-request' }, { name: 'two' }],
        },
      },
    });
  });

  it('expands dotted keys and merges duplicate objects', () => {
    expect(parse('a.b = 1\na { c = 2 }\n"x.y" = 3')).toEqual({ a: { b: 1, c: 2 }, 'x.y': 3 });
  });

  it('keeps URLs, multi-line strings and unknown escapes intact', () => {
    const result = parse('url = http://host:80/p#frag\nre = "\\d+"\nbody = """\n{"a": "#1"}\n"""');
    expect(result).toEqual({ url: 'http://host:80/p#frag', re: '\\d+', body: '\n{"a": "#1"}\n' });
  });

  it('keeps ${name} as text and concatenates pieces', () => {
    expect(parse('a = ${x.y}\nb = ${x}"/path"\nc = "${x}/health"\nd = hello big world')).toEqual({
      a: '${x.y}',
      b: '${x}/path',
      c: '${x}/health',
      d: 'hello big world',
    });
  });

  it('uses ${?NAME} with the rest of the line as the default', () => {
    const text = 'host = ${?H} "localhost"\nport = ${?P} 6379\nkey = ${?K}';
    expect(parse(text)).toEqual({ host: 'localhost', port: 6379 });
    expect(parse(text, { H: 'db', P: '6380', K: 's3' })).toEqual({ host: 'db', port: 6380, key: 's3' });
  });

  it('records include directives', () => {
    expect(parse('include "a.conf"\ninclude "b.conf"\nx = 1')).toEqual({
      include: ['a.conf', 'b.conf'],
      x: 1,
    });
  });

  it('reports line and column for invalid input', () => {
    expect(() => parse('a {\n  b = 1\n')).toThrow(HoconSyntaxError);
    expect(() => parse('a = [1, 2')).toThrow(/closing "\]"/);
    try {
      parse('a = 1\nb 2');
      expect.unreachable();
    } catch (err) {
      expect((err as HoconSyntaxError).line).toBe(2);
    }
  });
});

describe('repository sample plans', () => {
  it.each([
    'smoke-tests.hocon',
    'integration-tests.hocon',
    'regression-suite.hocon',
    'database-context-example.hocon',
  ])('%s parses into a plan with nodes', (name) => {
    const parsed = parseHocon(readFileSync(repoFile(name), 'utf-8'));
    expect(parsed.testcraft.plan.name).toBeTruthy();
    expect(parsed.testcraft.plan.nodes.length).toBeGreaterThan(0);
  });

  it('resolves includes relative to the plan file', async () => {
    const own = parseHocon(readFileSync(repoFile('regression-suite.hocon'), 'utf-8'));
    const result = await new HoconParser().parseFile(repoFile('regression-suite.hocon'));
    expect(result.errors).toEqual([]);
    expect(result.includes).toEqual(['smoke-tests.hocon', 'integration-tests.hocon']);
    expect(result.plan.testcraft.plan.nodes.length).toBeGreaterThan(own.testcraft.plan.nodes.length);
  });
});
