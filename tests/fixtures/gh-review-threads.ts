// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// GraphQL pull request for forge_pr_threads (#129): old resolved/outdated thread, new open
// thread with a reply, older open outdated thread, one conversation comment, one empty and
// one non-empty review body. Ids and names are synthetic.
export const GH_PR = {
  reviewThreads: {
    totalCount: 3,
    nodes: [
      {
        id: 'PRRT_old', isResolved: true, isOutdated: true, isCollapsed: true, path: 'src/Old.php', line: null,
        comments: { totalCount: 1, nodes: [
          { id: 'c1', databaseId: 501, author: { login: 'linus' }, body: '**Nit**: rename this', createdAt: '2026-12-01T09:00:00Z', originalCommit: { oid: 'aaa111' } },
        ] },
      },
      {
        id: 'PRRT_new', isResolved: false, isOutdated: false, isCollapsed: false, path: 'src/Service/Builder.php', line: 362,
        comments: { totalCount: 2, nodes: [
          { id: 'c2', databaseId: 601, author: { login: 'linus' }, body: '**Important**: visitors on public account pages are sent to the login page.\n\nKeep public routes.', createdAt: '2026-12-14T10:00:00Z', originalCommit: { oid: 'bbb222' } },
          { id: 'c3', databaseId: 602, author: { login: 'robby' }, body: 'Agreed, fixing.', createdAt: '2026-12-15T08:00:00Z', originalCommit: { oid: 'bbb222' } },
        ] },
      },
      {
        id: 'PRRT_mid', isResolved: false, isOutdated: true, isCollapsed: false, path: 'src/Controller/X.php', line: 10,
        comments: { totalCount: 1, nodes: [
          { id: 'c4', databaseId: 701, author: { login: 'linus' }, body: 'Why?', createdAt: '2026-12-10T10:00:00Z', originalCommit: { oid: 'ccc333' } },
        ] },
      },
    ],
  },
  comments: { totalCount: 1, nodes: [
    { databaseId: 801, author: { login: 'linus' }, body: 'Overall: two findings, see inline.', createdAt: '2026-12-14T11:00:00Z' },
  ] },
  reviews: { totalCount: 2, nodes: [
    { databaseId: 901, author: { login: 'linus' }, body: '', submittedAt: '2026-12-14T10:05:00Z' },
    { databaseId: 902, author: { login: 'linus' }, body: 'Changes requested.', submittedAt: '2026-12-14T10:06:00Z' },
  ] },
};
export const ghPayload = () => JSON.stringify({ data: { repository: { pullRequest: GH_PR } } });
