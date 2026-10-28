import { submitControlRequest, saveImage } from './control.mjs';
export async function nativeSee(abs, ext, opts) {
  let state = await submitControlRequest({ op: 'snapshot' });
  if (state.context.path !== abs) {
    await submitControlRequest({ op: 'open', snapshot: state.snapshot, path: abs });
  }
  const deadline = Date.now() + 60000;
  for (;;) {
    state = await submitControlRequest({ op: 'snapshot' });
    if (state.context.path?.normalize('NFC') !== abs.normalize('NFC')) throw new Error('Current file changed or the requested file could not be opened');
    if (state.context.error) throw new Error(state.context.error);
    const model = ['model3d', 'cad', 'skp'].includes(state.context.kind);
    if (!state.context.loading && (!model || state.viewer)) break;
    if (Date.now() > deadline) throw new Error('Omia is still loading this file; no rendered result is available yet');
    await new Promise(r => setTimeout(r, 250));
  }
  if (opts.page) throw new Error('Native view has no page extraction. Use omia goto for paged documents.');
  if (opts.png) state = await submitControlRequest({ op: 'snapshot', expectedPath: abs, png: true });
  return saveImage({ ...state, file: abs, format: ext, kind: state.context.kind, source: 'Omia native viewer' }, opts.out);
}
