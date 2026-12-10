#!/usr/bin/env node

/**
 * TestCraft CLI
 *
 * Command-line tool for running TestCraft test plans.
 * Designed for CI/CD integration (Jenkins, GitHub Actions, etc.)
 */

import { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import * as fs from 'fs/promises';
import { config } from 'dotenv';
import axios from 'axios';
import { runCommand } from './commands/run.js';
import { validateCommand } from './commands/validate.js';
import { exportCommand } from './commands/export.js';
import { importCommand } from './commands/import.js';
import { importJmxCommand } from './commands/import-jmx.js';
import { listCommand } from './commands/list.js';
import { setApiKey } from './auth.js';
import { errorMessage } from './errors.js';
import { TEMPLATES } from './templates.js';

// Load environment variables
config();

// No API call waits forever on a stalled connection (the run itself is followed on its stream)
axios.defaults.timeout = 30_000;

const program = new Command();

/** No commander default: the help text would print the key. */
const API_KEY_HELP = 'API key, sent as the X-API-Key header (default: the TESTCRAFT_API_KEY environment variable)';

program
  .name('testcraft')
  .description('TestCraft AI - Visual Test Orchestration Platform CLI')
  .version('1.0.0')
  .hook('preAction', (_program, command) => {
    setApiKey(command.opts().apiKey ?? process.env.TESTCRAFT_API_KEY);
  });

// Run test plan
program
  .command('run <file>')
  .description('Run a test plan from a HOCON file or a JMeter .jmx file')
  .option('-e, --environment <env>', 'Environment to use (dev, staging, prod)')
  .option('-v, --var <vars...>', 'Variables in format KEY=VALUE (also read by ${__P(KEY)})')
  .option('-o, --output <dir>', 'Output directory for reports', './reports')
  .option('-f, --format <formats...>', 'Report formats (json, junit, html, markdown, csv; checked before the run)', ['json', 'junit'])
  .option('--csv <files...>', 'CSV files used by CSV Data Set Config elements (.jmx only)')
  .option('--api-url <url>', 'TestCraft API URL', process.env.TESTCRAFT_API_URL || 'http://localhost:3000')
  .option('--api-key <key>', API_KEY_HELP)
  .option('--dry-run', 'Validate and show execution plan without running')
  .option('--verbose', 'Enable verbose output')
  .option('--ci', 'CI mode - also exit 1 when tests fail (errors and cancelled runs always exit non-zero)')
  .action(runCommand);

// Validate test plan
program
  .command('validate <file>')
  .description('Validate a HOCON test plan file with the API parser and validator')
  .option('--strict', 'Fail on warnings')
  .option('--offline', 'Run local text checks only, without the API (does not parse HOCON)')
  .option('--api-url <url>', 'TestCraft API URL', process.env.TESTCRAFT_API_URL || 'http://localhost:3000')
  .option('--api-key <key>', API_KEY_HELP)
  .action(validateCommand);

// Export test plan
program
  .command('export <id> <file>')
  .description('Export test plan from server to HOCON file')
  .option('--api-url <url>', 'TestCraft API URL', process.env.TESTCRAFT_API_URL || 'http://localhost:3000')
  .option('--api-key <key>', API_KEY_HELP)
  .action(exportCommand);

// Import test plan
program
  .command('import <file>')
  .description('Import HOCON test plan to server')
  .option('--api-url <url>', 'TestCraft API URL', process.env.TESTCRAFT_API_URL || 'http://localhost:3000')
  .option('--api-key <key>', API_KEY_HELP)
  .option('--name <name>', 'Override test plan name')
  .action(importCommand);

// Import JMeter plan
program
  .command('import-jmx <file>')
  .description('Convert a JMeter .jmx plan and store it on the server')
  .option('--api-url <url>', 'TestCraft API URL', process.env.TESTCRAFT_API_URL || 'http://localhost:3000')
  .option('--api-key <key>', API_KEY_HELP)
  .option('--name <name>', 'Plan name')
  .option('--csv <files...>', 'CSV files used by CSV Data Set Config elements')
  .option('--out <file>', 'Also write the converted HOCON to this file')
  .action(importJmxCommand);

// List test plans
program
  .command('list')
  .description('List test plans on server')
  .option('--api-url <url>', 'TestCraft API URL', process.env.TESTCRAFT_API_URL || 'http://localhost:3000')
  .option('--api-key <key>', API_KEY_HELP)
  .option('--tags <tags...>', 'Filter by tags')
  .option('--search <query>', 'Search by name or description')
  .option('--json', 'Output as JSON')
  .action(listCommand);

// Init command - create sample test plan
program
  .command('init')
  .description('Create a sample HOCON test plan')
  .option('-t, --template <template>', `Template to use (${Object.keys(TEMPLATES).join(', ')})`, 'http')
  .option('-o, --output <file>', 'Output file', 'test-plan.conf')
  .action(async (options) => {
    const spinner = ora('Creating test plan...').start();

    const template = TEMPLATES[options.template];
    if (!template) {
      spinner.fail(chalk.red(`Unknown template "${options.template}"`));
      console.error(`Templates: ${Object.keys(TEMPLATES).join(', ')}`);
      process.exit(1);
    }

    try {
      await fs.writeFile(options.output, template, 'utf-8');
      spinner.succeed(chalk.green(`Created ${options.output}`));
      console.log(chalk.cyan(`\nNext steps:`));
      console.log(`  1. Edit ${options.output} to customize your test`);
      console.log(`  2. Run: ${chalk.yellow(`testcraft validate ${options.output}`)}`);
      console.log(`  3. Run: ${chalk.yellow(`testcraft run ${options.output}`)}`);
    } catch (err) {
      spinner.fail(chalk.red('Failed to create test plan'));
      console.error(chalk.red(errorMessage(err)));
      process.exit(1);
    }
  });

// Version info
program
  .command('version')
  .description('Show version information')
  .action(() => {
    console.log(chalk.cyan('TestCraft CLI'));
    console.log(`Version: ${chalk.yellow('1.0.0')}`);
    console.log(`Node.js: ${chalk.yellow(process.version)}`);
    console.log(`Platform: ${chalk.yellow(process.platform)}`);
  });

program.parse();
