export default async ({phase}) => ({exitCode:0, output:phase === 'reviewing' ? '审查结论：通过' : 'ok'});
export async function preDispatch() { return { ok: true }; }
export const commitTime = async () => '2026-01-01T00:00:00Z';