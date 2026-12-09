// Fixture shapes for the mock MCP server (server.mjs). Kept separate so a
// test can import the same data it expects the server to answer with,
// without parsing server.mjs.

export const fixtures = {
  projects: [{ key: 'ENG', name: 'Engineering', id: '10000' }],
  spaces: [{ key: 'ENG', name: 'Engineering' }],
};
