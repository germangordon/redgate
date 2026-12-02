import type { Report } from './types.js';

/** Stable serialization: key order comes from buildReport, 2-space indent, trailing newline. */
export function toJson(report: Report): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
