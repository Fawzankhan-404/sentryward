import type { DraggableAttributes, DraggableSyntheticListeners } from "@dnd-kit/core"
import { GripVertical } from "lucide-react"

// A drag handle for @dnd-kit sortable items (the config editor's ordered lists).
export function DragHandle({
  label,
  handleRef,
  attributes,
  listeners,
}: {
  label: string
  handleRef: (element: HTMLElement | null) => void
  attributes: DraggableAttributes
  listeners: DraggableSyntheticListeners
}) {
  return (
    <button
      ref={handleRef}
      type="button"
      className="-ml-1 flex h-8 w-5 shrink-0 cursor-grab touch-none items-center justify-center rounded text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none active:cursor-grabbing"
      {...attributes}
      {...listeners}
      aria-label={label}
    >
      <GripVertical className="size-4" />
    </button>
  )
}
