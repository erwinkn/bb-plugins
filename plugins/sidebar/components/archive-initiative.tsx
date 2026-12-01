import { useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { usePortalScopeProps } from "../lib/portal-scope";
import { HostIcon } from "../lib/host-icon";
import { formButtonClass } from "./inline-form";

/**
 * Confirmation dialog for archiving an Initiative from the sidebar.
 * Cancel is auto-focused so pressing Enter never archives by accident.
 */
export function ArchiveInitiativeDialog({
  project,
  onConfirm,
  onClose,
}: {
  /** The Initiative to archive; null keeps the dialog closed. */
  project: { id: string; name: string } | null;
  onConfirm: (projectId: string) => Promise<void>;
  onClose: () => void;
}) {
  const scope = usePortalScopeProps();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setPending(false);
    setError(null);
  }, [project?.id]);

  const handleConfirm = async () => {
    if (!project || pending) return;
    setPending(true);
    setError(null);
    try {
      await onConfirm(project.id);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog.Root
      open={project !== null}
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay {...scope} className="fixed inset-0 z-50 bg-black/40" />
        <Dialog.Content
          {...scope}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            cancelRef.current?.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (pending) event.preventDefault();
          }}
          onPointerDownOutside={(event) => {
            if (pending) event.preventDefault();
          }}
          className="fixed left-1/2 top-[20vh] z-50 flex w-[min(24rem,calc(100vw-2rem))] -translate-x-1/2 flex-col gap-3 rounded-xl border border-border bg-popover p-4 text-popover-foreground shadow-xl outline-none"
        >
          {project && (
            <>
              <div className="flex items-center gap-2">
                <Dialog.Title className="m-0 flex-1 text-sm font-medium">
                  Archive initiative
                </Dialog.Title>
                <Dialog.Close
                  aria-label="Close"
                  disabled={pending}
                  className="flex size-6 cursor-pointer items-center justify-center rounded border-0 bg-transparent text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                >
                  <HostIcon name="X" className="size-3.5" />
                </Dialog.Close>
              </div>
              <Dialog.Description className="m-0 text-sm leading-relaxed text-muted-foreground">
                Archive <span className="font-medium text-foreground">{project.name}</span>? It
                will be removed from the sidebar, while its threads stay in BB.
              </Dialog.Description>
              {error && (
                <p
                  role="alert"
                  className="m-0 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                >
                  {error}
                </p>
              )}
              <div className="flex justify-end gap-2 pt-1">
                <button
                  ref={cancelRef}
                  type="button"
                  autoFocus
                  disabled={pending}
                  onClick={onClose}
                  className={`${formButtonClass} cursor-pointer border border-border bg-background text-foreground`}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={pending}
                  onClick={() => void handleConfirm()}
                  className="cursor-pointer rounded-md border-0 bg-destructive px-3 py-1.5 text-sm font-medium text-destructive-foreground outline-none hover:bg-destructive/90 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                >
                  {pending ? "Archiving…" : "Archive initiative"}
                </button>
              </div>
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
