// The documentation systems J.O.B.S recognises, from a survey of each one's own docs, and how a repository's files give
// each away. The Docs step says which one a repository uses and reads its docs folder as a place documents may already mirror the code; PO
// research and the docs search know where to look. Read only, from a file list. Pure; no `vscode` import.

export type DocsKind = 'site' | 'api' | 'spec' | 'architecture' | 'ui';

export interface DocsSystem {
  name: string;
  kind: DocsKind;
  /**
   * What gives it away, matched against the repository's relative file paths:
   * `name` a file at the root; `dir/name` that exact path; `** /name` (written without the space) that file name in any folder;
   * `*.ext` a root file with that ending; `dir/` any file under that folder.
   */
  markers: readonly string[];
  /** Where its documents live (relative), when it says. */
  docsDir?: string;
  /** Its document extensions. */
  exts: readonly string[];
  /** What it builds, never to be read as documentation. */
  output?: readonly string[];
}

const any = (name: string): string => `**/${name}`;

export const DOCS_SYSTEMS: readonly DocsSystem[] = [
  // --- site generators
  { name: 'Docusaurus', kind: 'site', markers: ['docusaurus.config.js', 'docusaurus.config.ts', 'docusaurus.config.mjs', 'docusaurus.config.cjs', 'website/docusaurus.config.js', 'website/docusaurus.config.ts'], docsDir: 'docs', exts: ['md', 'mdx'], output: ['build', '.docusaurus'] },
  { name: 'MkDocs', kind: 'site', markers: ['mkdocs.yml', 'mkdocs.yaml'], docsDir: 'docs', exts: ['md'], output: ['site'] },
  { name: 'Sphinx', kind: 'site', markers: ['docs/conf.py', 'doc/conf.py', 'docs/source/conf.py', 'source/conf.py'], docsDir: 'docs', exts: ['rst', 'md', 'ipynb'], output: ['_build'] },
  { name: 'Read the Docs', kind: 'site', markers: ['.readthedocs.yaml', '.readthedocs.yml'], exts: [] },
  { name: 'VitePress', kind: 'site', markers: [any('.vitepress/config.ts'), any('.vitepress/config.mts'), any('.vitepress/config.js'), any('.vitepress/config.mjs')], docsDir: 'docs', exts: ['md'], output: ['.vitepress/dist', '.vitepress/cache'] },
  { name: 'VuePress', kind: 'site', markers: [any('.vuepress/config.js'), any('.vuepress/config.ts')], docsDir: 'docs', exts: ['md'], output: ['.vuepress/dist'] },
  { name: 'Nextra', kind: 'site', markers: ['theme.config.tsx', 'theme.config.jsx'], exts: ['md', 'mdx'], output: ['.next', 'out'] },
  { name: 'Starlight', kind: 'site', markers: ['src/content/docs/'], docsDir: 'src/content/docs', exts: ['md', 'mdx', 'mdoc'], output: ['dist', '.astro'] },
  { name: 'GitBook', kind: 'site', markers: ['.gitbook.yaml', 'gitbook-docs.yaml'], exts: ['md'] },
  { name: 'mdBook', kind: 'site', markers: ['book.toml'], docsDir: 'src', exts: ['md'], output: ['book'] },
  { name: 'Hugo', kind: 'site', markers: ['hugo.toml', 'hugo.yaml', 'hugo.json'], docsDir: 'content', exts: ['md', 'adoc'], output: ['public', 'resources/_gen'] },
  { name: 'Jekyll', kind: 'site', markers: ['_config.yml', 'docs/_config.yml'], exts: ['md', 'markdown'], output: ['_site', '.jekyll-cache'] },
  { name: 'Antora', kind: 'site', markers: ['antora.yml', 'antora-playbook.yml', 'docs/antora.yml'], docsDir: 'modules', exts: ['adoc'], output: ['build'] },
  { name: 'Docsify', kind: 'site', markers: ['docs/_sidebar.md', '_sidebar.md'], docsDir: 'docs', exts: ['md'] },
  { name: 'Mintlify', kind: 'site', markers: ['mint.json', 'docs/mint.json'], exts: ['md', 'mdx'] },
  { name: 'Storybook', kind: 'ui', markers: ['.storybook/main.js', '.storybook/main.ts', '.storybook/main.mjs', '.storybook/main.cjs'], exts: ['mdx'], output: ['storybook-static'] },
  // --- API documentation from code comments
  { name: 'TypeDoc', kind: 'api', markers: ['typedoc.json', 'typedoc.config.js', 'typedoc.config.cjs', 'typedoc.config.mjs'], exts: [] },
  { name: 'JSDoc', kind: 'api', markers: ['jsdoc.json', 'jsdoc.conf.json', '.jsdoc.json'], exts: [] },
  { name: 'API Extractor', kind: 'api', markers: ['api-extractor.json', 'config/api-extractor.json'], exts: ['md'] },
  { name: 'Compodoc', kind: 'api', markers: ['.compodocrc.json', 'tsconfig.doc.json'], exts: [], output: ['documentation'] },
  { name: 'DocC', kind: 'api', markers: [any('Documentation.docc/')], exts: ['md'] },
  { name: 'Doxygen', kind: 'api', markers: ['Doxyfile', 'Doxyfile.in', 'docs/Doxyfile', 'doxygen.cfg'], exts: [], output: ['html', 'latex'] },
  { name: 'YARD', kind: 'api', markers: ['.yardopts'], exts: [], output: ['.yardoc'] },
  { name: 'phpDocumentor', kind: 'api', markers: ['phpdoc.xml', 'phpdoc.dist.xml'], exts: [] },
  { name: 'DocFX', kind: 'api', markers: ['docfx.json', 'docs/docfx.json'], exts: ['md'], output: ['_site'] },
  { name: 'dartdoc', kind: 'api', markers: ['dartdoc_options.yaml'], exts: [] },
  { name: 'pkgdown', kind: 'api', markers: ['_pkgdown.yml', '_pkgdown.yaml'], exts: ['md', 'Rmd'] },
  // --- specifications
  { name: 'OpenAPI', kind: 'spec', markers: ['openapi.yaml', 'openapi.yml', 'openapi.json', 'swagger.yaml', 'swagger.yml', 'swagger.json', any('openapi.yaml'), any('openapi.yml'), any('openapi.json'), any('swagger.yaml'), any('swagger.json')], exts: ['yaml', 'yml', 'json'] },
  { name: 'AsyncAPI', kind: 'spec', markers: ['asyncapi.yaml', 'asyncapi.yml', 'asyncapi.json', any('asyncapi.yaml')], exts: ['yaml', 'yml', 'json'] },
  { name: 'GraphQL schema', kind: 'spec', markers: ['schema.graphql', any('schema.graphql'), '*.graphqls', '.graphqlrc.yml', '.graphqlrc.json', 'graphql.config.ts', 'graphql.config.js'], exts: ['graphql', 'graphqls', 'gql'] },
  // --- architecture and decisions
  { name: 'Architecture decision records', kind: 'architecture', markers: ['.adr-dir', '.log4brains.yml', 'doc/adr/', 'docs/adr/', 'docs/adrs/', 'docs/decisions/', 'adr/', 'architecture/decisions/', 'docs/architecture/decisions/'], exts: ['md'] },
  { name: 'arc42', kind: 'architecture', markers: ['docs/arc42/', 'src/docs/arc42/', any('arc42-template.adoc'), any('arc42-template.md')], exts: ['adoc', 'md'] },
  { name: 'C4 / Structurizr', kind: 'architecture', markers: ['workspace.dsl', any('workspace.dsl'), 'structurizr.properties'], exts: ['dsl'] },
  { name: 'Diagrams as code', kind: 'architecture', markers: ['*.puml', '*.plantuml', '*.mmd', 'docs/diagrams/'], exts: ['puml', 'plantuml', 'mmd'] },
];

export interface DocsFound {
  system: DocsSystem;
  /** The path that gave it away. */
  evidence: string;
}

/** `** /name` (without the space) matches that file name in any folder, a few levels down at most. */
function matches(marker: string, files: readonly string[], set: ReadonlySet<string>): string | undefined {
  if (marker.startsWith('**/')) {
    const tail = marker.slice(3);
    return files.find((f) => (f === tail || f.endsWith(`/${tail}`) || (tail.endsWith('/') && (f.startsWith(tail) || f.includes(`/${tail}`)))) && f.split('/').length <= 6);
  }
  if (marker.endsWith('/')) return files.find((f) => f.startsWith(marker));
  if (marker.startsWith('*.')) return files.find((f) => !f.includes('/') && f.endsWith(marker.slice(1)));
  return set.has(marker) ? marker : undefined;
}

/** The documentation systems a repository uses, from its relative file paths (`/` separators), each once, in the catalogue's order. */
export function detectDocsSystems(files: readonly string[]): DocsFound[] {
  const set = new Set(files);
  const out: DocsFound[] = [];
  for (const system of DOCS_SYSTEMS) {
    for (const m of system.markers) {
      const hit = matches(m, files, set);
      if (hit) {
        // A folder marker names the folder: `docs/adr/`, or where `** /Documentation.docc/` (no space) was found.
        const tail = m.startsWith('**/') ? m.slice(3) : '';
        const evidence = tail.endsWith('/') ? hit.slice(0, hit.indexOf(tail) + tail.length) : m.endsWith('/') ? m : hit;
        out.push({ system, evidence });
        break;
      }
    }
  }
  return out;
}

/** "Docusaurus (docusaurus.config.ts), TypeDoc (typedoc.json)", for Activity and the questions. */
export function docsSystemsLine(found: readonly DocsFound[]): string {
  return found.map((f) => `${f.system.name} (${f.evidence})`).join(', ');
}
