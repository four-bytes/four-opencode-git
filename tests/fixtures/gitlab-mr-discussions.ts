// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// Recorded shape of GET /projects/:id/merge_requests/:iid/discussions (GitLab 17),
// trimmed to the fields the adapter reads plus a few it must ignore. Ids and
// names are synthetic.

/** Open inline thread on a diff line, with one human reply. */
export const INLINE_OPEN = {
  id: '6a9c1750b37d513a43987b574953fceb50b03ce7',
  individual_note: false,
  notes: [
    {
      id: 1126,
      type: 'DiffNote',
      body: 'This query runs inside the loop.\nPlease hoist it.',
      author: { id: 1, username: 'reviewer', name: 'Re Viewer', bot: false },
      created_at: '2026-12-15T10:00:00.000Z',
      system: false,
      resolvable: true,
      resolved: false,
      resolved_by: null,
      position: {
        base_sha: 'aaa',
        head_sha: 'bbb',
        position_type: 'text',
        old_path: 'src/Service/Foo.php',
        new_path: 'src/Service/Foo.php',
        old_line: null,
        new_line: 42,
      },
    },
    {
      id: 1127,
      type: 'DiffNote',
      body: 'Will do.',
      author: { id: 2, username: 'dev', name: 'Dev', bot: false },
      created_at: '2026-12-15T11:00:00.000Z',
      system: false,
      resolvable: true,
      resolved: false,
      position: {
        old_path: 'src/Service/Foo.php',
        new_path: 'src/Service/Foo.php',
        old_line: null,
        new_line: 42,
      },
    },
  ],
};

/** Plain MR comment: not resolvable, no position. */
export const GENERAL_NOTE = {
  id: '87805b7c09016a7058e91bdbe7b29d1f284a39e6',
  individual_note: true,
  notes: [
    {
      id: 1128,
      type: null,
      body: 'Looks good overall.',
      author: { id: 1, username: 'reviewer', name: 'Re Viewer', bot: false },
      created_at: '2026-12-15T09:00:00.000Z',
      system: false,
      resolvable: false,
      position: null,
    },
  ],
};

/** System note (pushed commits): must never show up. */
export const SYSTEM_NOTE = {
  id: '3f2c1d1e5b0a4c8d9e7f6a5b4c3d2e1f0a9b8c7d',
  individual_note: true,
  notes: [
    {
      id: 1129,
      type: null,
      body: 'added 1 commit\n\n<ul><li>abc123 - fix</li></ul>',
      author: { id: 2, username: 'dev', name: 'Dev', bot: false },
      created_at: '2026-12-15T12:00:00.000Z',
      system: true,
      resolvable: false,
    },
  ],
};

/** Resolved inline thread on an old (removed) line. */
export const INLINE_RESOLVED = {
  id: 'b1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0',
  individual_note: false,
  notes: [
    {
      id: 1130,
      type: 'DiffNote',
      body: 'Typo in the comment.',
      author: { id: 1, username: 'reviewer', name: 'Re Viewer', bot: false },
      created_at: '2026-12-15T08:00:00.000Z',
      system: false,
      resolvable: true,
      resolved: true,
      resolved_by: { id: 2, username: 'dev' },
      position: {
        old_path: 'README.md',
        new_path: 'README.md',
        old_line: 7,
        new_line: null,
      },
    },
  ],
};

/** Open thread started by a bot account: listed, but never blocks. */
export const BOT_THREAD = {
  id: 'c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00',
  individual_note: false,
  notes: [
    {
      id: 1131,
      type: 'DiffNote',
      body: 'Consider a constant here.',
      author: { id: 9, username: 'review_bot', name: 'Review Bot', bot: true },
      created_at: '2026-12-15T13:00:00.000Z',
      system: false,
      resolvable: true,
      resolved: false,
      position: { old_path: 'src/a.ts', new_path: 'src/a.ts', old_line: null, new_line: 3 },
    },
  ],
};

export const ALL_DISCUSSIONS = [GENERAL_NOTE, INLINE_RESOLVED, INLINE_OPEN, SYSTEM_NOTE, BOT_THREAD];
