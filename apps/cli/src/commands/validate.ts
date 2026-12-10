/**
 * Validate Command - Validate HOCON test plans with the API parser and validator,
 * or with local text checks only (--offline)
 */

import * as fs from 'fs/promises';
import chalk from 'chalk';
import ora from 'ora';
import axios from 'axios';
import { errorMessage, withAuthHint } from '../errors.js';

interface ValidateOptions {
  strict?: boolean;
  offline?: boolean;
  apiUrl: string;
}

export interface RemoteValidation {
  valid: boolean;
  errors: string[];
  warnings: string[];
  executionPlan?: any;
}

/**
 * POST /api/v1/plans/validate. A plan the API rejects comes back as HTTP 400 with
 * { valid: false, errors }; that is a result, not a failure of the request.
 */
export async function validateOnServer(apiUrl: string, body: Record<string, unknown>): Promise<RemoteValidation> {
  const response = await axios.post(`${apiUrl}/api/v1/plans/validate`, body, {
    validateStatus: (status) => status < 500,
  });
  const data = response.data ?? {};
  if (typeof data.valid !== 'boolean') {
    // 401, 404 and other answers that are not a validation result.
    // The flat error shape { statusCode, error, message, code? }: show error and message
    const reason =
      typeof data.error === 'string' && typeof data.message === 'string' && data.message !== data.error
        ? `${data.error}: ${data.message}`
        : typeof data.error === 'string'
        ? data.error
        : JSON.stringify(data);
    const text = `HTTP ${response.status}: ${reason}`;
    throw new Error(withAuthHint(text, response.status, String(data.message ?? '')));
  }
  return {
    valid: data.valid,
    errors: Array.isArray(data.errors) ? data.errors.map(String) : [],
    warnings: Array.isArray(data.warnings) ? data.warnings.map(String) : [],
    executionPlan: data.executionPlan,
  };
}

export function printProblems(errors: string[], warnings: string[]): void {
  if (errors.length > 0) {
    console.log(chalk.red('\nErrors:'));
    for (const error of errors) {
      console.log(`  ${chalk.red('✗')} ${error}`);
    }
  }
  if (warnings.length > 0) {
    console.log(chalk.yellow('\nWarnings:'));
    for (const warning of warnings) {
      console.log(`  ${chalk.yellow('⚠')} ${warning}`);
    }
  }
}

export async function validateCommand(file: string, options: ValidateOptions): Promise<void> {
  const spinner = ora('Validating test plan...').start();

  let content: string;
  try {
    content = await fs.readFile(file, 'utf-8');
  } catch (err) {
    spinner.fail(chalk.red('Failed to read file'));
    console.error(chalk.red(errorMessage(err)));
    process.exit(1);
  }

  let errors: string[];
  let warnings: string[];
  let info: { name?: string; description?: string; nodes?: number };

  if (options.offline) {
    ({ errors, warnings, info } = checkLocally(content));
  } else {
    try {
      const result = await validateOnServer(options.apiUrl, { hoconContent: content });
      errors = result.errors;
      warnings = result.warnings;
      if (!result.valid && errors.length === 0) errors = ['The API reported the plan as invalid'];
      info = {
        name: result.executionPlan?.name,
        description: result.executionPlan?.description,
        nodes: result.executionPlan?.nodeCount,
      };
    } catch (err) {
      spinner.fail(chalk.red('Validation request failed'));
      console.error(chalk.red(errorMessage(err)));
      console.error(chalk.gray('Use --offline to run the local text checks only.'));
      process.exit(1);
    }
  }

  if (errors.length > 0) {
    spinner.fail(chalk.red('Validation failed'));
  } else {
    spinner.succeed(chalk.green(options.offline ? 'Local checks passed (offline)' : 'Validation passed'));
  }
  printProblems(errors, warnings);

  if (info.name || info.nodes !== undefined) {
    console.log(chalk.cyan('\nPlan Info:'));
    console.log(`  Name: ${chalk.white(info.name || 'Unknown')}`);
    if (info.description) {
      console.log(`  Description: ${chalk.gray(info.description)}`);
    }
    if (info.nodes !== undefined) {
      console.log(`  ${options.offline ? 'Nodes (all levels)' : 'Top-level nodes'}: ${chalk.white(info.nodes)}`);
    }
  }

  if (errors.length > 0 || (options.strict && warnings.length > 0)) {
    process.exit(1);
  }
}

/**
 * HOCON text without `"""…"""` strings, `"…"` strings (with backslash escapes) and
 * `#` or `//` comments. Each removed string is replaced by `""`; comments by nothing.
 */
export function stripStringsAndComments(content: string): string {
  let out = '';
  let i = 0;
  while (i < content.length) {
    if (content.startsWith('"""', i)) {
      const end = content.indexOf('"""', i + 3);
      if (end === -1) break; // unterminated: the rest is string text
      // A triple-quoted string ends at the last of a run of quotes
      let close = end + 3;
      while (content[close] === '"') close++;
      out += '""';
      i = close;
    } else if (content[i] === '"') {
      let j = i + 1;
      while (j < content.length && content[j] !== '"' && content[j] !== '\n') {
        j += content[j] === '\\' ? 2 : 1;
      }
      out += '""';
      i = j + 1;
    } else if (content[i] === '#' || content.startsWith('//', i)) {
      const end = content.indexOf('\n', i);
      if (end === -1) break;
      i = end;
    } else {
      out += content[i];
      i++;
    }
  }
  return out;
}

/** Text checks that need no server. They do not parse HOCON. */
export function checkLocally(content: string): {
  errors: string[];
  warnings: string[];
  info: { name?: string; description?: string; nodes?: number };
} {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!/\btestcraft\s*[{:=]/.test(content)) {
    errors.push('Missing root "testcraft" element');
  }
  if (!/\bplan\s*[{:=]/.test(content)) {
    errors.push('Missing "plan" element');
  }
  if (!/\bname\s*[=:]\s*\S/.test(content)) {
    errors.push('Missing plan name');
  }
  if (!content.includes('nodes')) {
    errors.push('Missing "nodes" array');
  }
  // Quoted or unquoted: version = "1.0", version = 1.0, version: 1
  if (!/\bversion\s*[=:]\s*\S/.test(content)) {
    warnings.push('Missing version, will default to 1.0');
  }
  if (content.includes('${env.')) {
    warnings.push('${env.NAME} is not supported in runs and stays as literal text; use ${__P(name,default)} and -v name=value');
  }

  // Braces and brackets inside strings and comments do not count
  const code = stripStringsAndComments(content);
  const openBraces = (code.match(/{/g) || []).length;
  const closeBraces = (code.match(/}/g) || []).length;
  if (openBraces !== closeBraces) {
    errors.push(`Unbalanced braces: ${openBraces} open, ${closeBraces} close`);
  }
  const openBrackets = (code.match(/\[/g) || []).length;
  const closeBrackets = (code.match(/]/g) || []).length;
  if (openBrackets !== closeBrackets) {
    errors.push(`Unbalanced brackets: ${openBrackets} open, ${closeBrackets} close`);
  }

  const nameMatch = content.match(/\bname\s*[=:]\s*(?:"([^"]*)"|'([^']*)'|([^\s,}]+))/);
  const descMatch = content.match(/\bdescription\s*[=:]\s*"([^"]*)"/);
  const nodeMatches = content.match(/\btype\s*[=:]\s*["'][^"']+["']/g);
  return {
    errors,
    warnings,
    info: {
      name: nameMatch?.[1] ?? nameMatch?.[2] ?? nameMatch?.[3],
      description: descMatch?.[1],
      nodes: nodeMatches?.length,
    },
  };
}
