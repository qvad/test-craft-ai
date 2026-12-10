/**
 * Import JMX Command - convert a JMeter .jmx plan and store it on the server
 */

import * as fs from 'fs/promises';
import chalk from 'chalk';
import ora from 'ora';
import axios from 'axios';
import { errorMessage } from '../errors.js';
import { readCsvFiles } from './run.js';

interface ImportJmxOptions {
  apiUrl: string;
  name?: string;
  csv?: string[];
  out?: string;
}

export async function importJmxCommand(file: string, options: ImportJmxOptions): Promise<void> {
  const spinner = ora('Importing JMeter plan...').start();

  try {
    const jmxContent = await fs.readFile(file, 'utf-8');
    const files = await readCsvFiles(options.csv);

    const response = await axios.post(`${options.apiUrl}/api/v1/plans/import-jmx`, {
      jmxContent,
      name: options.name,
      files,
      save: true,
    });
    const { id, name, stats, warnings, hoconContent } = response.data;

    spinner.succeed(chalk.green('JMeter plan imported'));
    console.log(`  ID: ${chalk.white(id)}`);
    console.log(`  Name: ${chalk.white(name)}`);
    console.log(`  Elements: ${stats.imported} imported, ${stats.skipped} skipped`);
    for (const warning of warnings ?? []) {
      console.log(chalk.yellow(`  ⚠ ${warning}`));
    }

    if (options.out) {
      await fs.writeFile(options.out, hoconContent, 'utf-8');
      console.log(`  HOCON written to ${chalk.cyan(options.out)}`);
    }
  } catch (err) {
    spinner.fail(chalk.red('Import failed'));
    console.error(chalk.red(errorMessage(err)));
    process.exit(1);
  }
}
