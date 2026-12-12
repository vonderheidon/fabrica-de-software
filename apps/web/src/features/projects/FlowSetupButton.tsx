/** "Configurar fluxo" in the project card: shows only while the setup is missing something (`flowSetupPending` is the card's); the action stays in Configurar projeto. */
export function FlowSetupButton({ pending, onOpen }: { pending: boolean | null | undefined; onOpen: (trigger: HTMLElement) => void }) {
  if (pending !== true) return null;
  return <button type="button" onClick={(event) => onOpen(event.currentTarget)}>Configurar fluxo</button>;
}
