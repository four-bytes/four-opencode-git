// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * Comment texts are never truncated (#128). A review finding is only actionable
 * with its full reasoning, suggestion and replies, so every tool that prints a
 * comment prints all of it. Output size is limited by the number of entries
 * (`limit`), never by text length.
 */

/** Line endings normalized, leading blank lines and trailing whitespace dropped; nothing else changes. */
export function normalizeCommentBody(body: string): string {
  return body.replace(/\r\n?/g, '\n').replace(/^(?:[ \t]*\n)+/, '').replace(/\s+$/, '');
}

/**
 * A comment as a header line followed by its full body, each body line indented
 * by `indent` (blank lines stay empty, no trailing spaces). An empty body yields
 * the header alone.
 */
export function formatCommentBlock(header: string, body: string, indent = '    '): string {
  const text = normalizeCommentBody(body);
  if (text === '') return header;
  const lines = text.split('\n').map((l) => (l.trim() === '' ? '' : `${indent}${l}`));
  return [`${header}:`, ...lines].join('\n');
}
