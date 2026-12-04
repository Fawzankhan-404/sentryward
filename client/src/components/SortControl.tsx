import { useId } from "react"
import { ArrowDown, ArrowUp } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import type { Sort } from "@/hooks/use-sort"

// Select needs a non-empty value for "no sort".
const DEFAULT_ORDER = "default"

// Stands in for a table's sortable headers on cards: a column picker and a
// direction toggle, rather than the headers' three-step cycle.
export function SortControl<K extends string>({
  columns,
  defaultLabel,
  sort,
  onSortChange,
}: {
  columns: { key: K; label: string }[]
  // What the list is in with no column sorted, e.g. "Most recently seen".
  defaultLabel: string
  sort: Sort<K>
  onSortChange: (sort: Sort<K>) => void
}) {
  const id = useId()
  const DirIcon = sort?.dir === "desc" ? ArrowDown : ArrowUp
  return (
    <div className="flex items-center gap-2 pb-2">
      <Label htmlFor={id} className="shrink-0 font-normal text-muted-foreground">
        Sort by
      </Label>
      <Select
        value={sort?.key ?? DEFAULT_ORDER}
        onValueChange={(value) =>
          onSortChange(value === DEFAULT_ORDER ? null : { key: value as K, dir: sort?.dir ?? "asc" })
        }
      >
        <SelectTrigger id={id} size="sm" className="min-w-0 flex-1">
          <SelectValue />
        </SelectTrigger>
        <SelectContent position="popper" align="start">
          <SelectItem value={DEFAULT_ORDER}>{defaultLabel}</SelectItem>
          {columns.map((column) => (
            <SelectItem key={column.key} value={column.key}>
              {column.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {sort && (
        <Button
          variant="outline"
          size="icon-sm"
          aria-label={sort.dir === "asc" ? "Sorted ascending, sort descending" : "Sorted descending, sort ascending"}
          onClick={() => onSortChange({ key: sort.key, dir: sort.dir === "asc" ? "desc" : "asc" })}
        >
          <DirIcon />
        </Button>
      )}
    </div>
  )
}
