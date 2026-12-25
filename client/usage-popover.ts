let active: { dismiss(): void } | undefined;

// A newly opened usage surface replaces the previous one, including surfaces
// owned by a different timeline row or composer.
export function claimUsagePopover(dismiss: () => void): () => void {
  const previous = active;
  const current = { dismiss };
  active = current;
  previous?.dismiss();
  return () => {
    if (active === current) active = undefined;
  };
}

export function createUsagePopoverOwner() {
  const dismissers = new Set<() => void>();
  return {
    attach(dismiss: () => void) {
      dismissers.add(dismiss);
      return () => dismissers.delete(dismiss);
    },
    dismiss() {
      const pending = [...dismissers];
      dismissers.clear();
      for (const dismiss of pending) dismiss();
    },
  };
}

export type UsagePopoverOwner = ReturnType<typeof createUsagePopoverOwner>;
