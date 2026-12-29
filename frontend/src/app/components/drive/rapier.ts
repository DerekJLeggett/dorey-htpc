// All drive worlds share the same WASM module. Concurrent init calls can
// replace its memory while another world already holds live body handles.
type Rapier = typeof import('@dimforge/rapier3d-compat');
let pending: Promise<Rapier> | undefined;

export function loadRapier(): Promise<Rapier> {
  return pending ??= import('@dimforge/rapier3d-compat').then(async rapier => {
    await rapier.init();
    return rapier;
  }).catch(error => {
    pending = undefined;
    throw error;
  });
}
