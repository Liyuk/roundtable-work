// Subdirectory-scoped rules: `.roundtable/rules/<dir>.md` applies when a referenced path lies under `<dir>`.
const PATH = /[\w.-]+(?:\/[\w.-]+)+/g;

/** Path-like tokens (`a/b.ext`) mentioned in free text, in order of appearance. */
export const mentionedPaths = (text = '') => [...text.matchAll(PATH)].map(match => match[0]);

/** Rule texts for directories that contain a referenced path, sorted by directory so the order is stable. */
export function selectDirectoryRules(files, referencedPaths) {
  return files
    .map(file => ({ text: file.text, dir: file.path.replace(/^\.roundtable\/rules\//, '').replace(/\.md$/, '') }))
    .filter(({ dir }) => referencedPaths.some(path => path === dir || path.startsWith(`${dir}/`)))
    .sort((a, b) => (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0))
    .map(({ text }) => text);
}
