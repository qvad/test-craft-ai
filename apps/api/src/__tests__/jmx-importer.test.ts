/**
 * Importer tests over unmodified Apache JMeter sample plans (see fixtures/jmeter/NOTICE.md).
 * Each file must import without throwing, report counts that add up, and survive a
 * HOCON round trip with the same node tree.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { importJmx, JmxImportError } from '../modules/jmeter/jmx-importer.js';
import { parseHocon, serializeToHocon } from '../modules/hocon/parser.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(here, 'fixtures/jmeter');
const fixtures = readdirSync(dir).filter((f) => f.endsWith('.jmx')).sort();

function shape(nodes: any[] = []): any[] {
  return nodes.map((n) => ({ name: n.name, type: n.type, children: shape(n.children) }));
}

function countNodes(nodes: any[] = []): number {
  return nodes.reduce((sum, n) => sum + 1 + countNodes(n.children), 0);
}

describe('JMX importer on Apache JMeter sample plans', () => {
  it('has the 8 fixtures', () => {
    expect(fixtures).toHaveLength(8);
  });

  for (const file of fixtures) {
    it(`imports ${file}`, () => {
      const result = importJmx(readFileSync(path.join(dir, file), 'utf8'));
      const { stats, plan } = result;

      expect(stats.elements).toBe(stats.imported + stats.skipped);
      expect(Object.values(stats.byType).reduce((a, b) => a + b, 0)).toBe(stats.imported);
      expect(countNodes(plan.nodes)).toBe(stats.imported);
      // Skipped elements are explained (identical messages are merged, so not one per element).
      if (stats.skipped > 0) expect(result.warnings.length).toBeGreaterThan(0);

      const roundTrip = parseHocon(serializeToHocon(plan)).testcraft.plan;
      expect(shape(roundTrip.nodes)).toEqual(shape(plan.nodes));
    });
  }

  it('rejects input that is not a JMeter plan', () => {
    expect(() => importJmx('<html></html>')).toThrow(JmxImportError);
    expect(() => importJmx('<jmeterTestPlan><hashTree><Foo/></hashTree></jmeterTestPlan>')).toThrow(JmxImportError);
  });
});
