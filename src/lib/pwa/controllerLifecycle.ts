/** First clients.claim() adopts the current document; only replacement needs fresh chunks. */
export function watchControllerReplacement(
  sw: Pick<ServiceWorkerContainer, 'controller' | 'addEventListener' | 'removeEventListener'>,
  reload: () => void,
): () => void {
  let previous = sw.controller;
  let refreshing = false;
  let active = true;
  const changed = () => {
    if (!active || !sw.controller) return;
    const next = sw.controller;
    const replaced = previous !== null && previous !== next;
    previous = next;
    if (replaced && !refreshing) {
      refreshing = true;
      reload();
    }
  };
  sw.addEventListener('controllerchange', changed);
  return () => {
    active = false;
    sw.removeEventListener('controllerchange', changed);
  };
}
