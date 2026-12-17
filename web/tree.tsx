import type { ComponentChildren } from "preact";
import { Icon, type IconName } from "./icons.tsx";

/** Vertical indent guide columns: 20px per depth level, aligned dead-center under each parent folder's chevron. */
export function TreeGuides({ depth }: { depth: number }) {
  if (depth <= 0) return null;
  return (
    <span class="tree-guides" aria-hidden="true">
      {Array.from({ length: depth }, (_, i) => <i key={i} />)}
    </span>
  );
}

type BaseProps = {
  depth: number;
  icon?: IconName;
  iconClass?: string;
  label: ComponentChildren;
  selected?: boolean;
  active?: boolean;
  rowClass?: string;
  mainClass?: string;
  lead?: ComponentChildren;
  badge?: ComponentChildren;
  end?: ComponentChildren;
  trailing?: ComponentChildren;
};

/** Shared folder row for both the Files IDE Explorer and the Git Changes tree. */
export function TreeFolderRow({
  depth, open, onToggle, label, selected, active, rowClass, mainClass, lead, end, trailing,
}: BaseProps & { open: boolean; onToggle: () => void }) {
  return (
    <div class={["tree-row tree-dir", selected && "sel", active && "active-dir", rowClass].filter(Boolean).join(" ")}>
      {lead}
      <button type="button" class={["tree-main", mainClass].filter(Boolean).join(" ")} aria-expanded={open} onClick={onToggle}>
        <TreeGuides depth={depth} />
        <Icon name="chevron-right" size={14} class={"tree-chev shrink-0" + (open ? " open" : "")} />
        <Icon name={open ? "folder-open" : "folder"} size={15} class="tree-folder-ico shrink-0" />
        <span class="tree-label">{label}</span>
        {end && <span class="tree-end">{end}</span>}
      </button>
      {trailing}
    </div>
  );
}

/** Shared file/leaf row for both the Files IDE Explorer and the Git Changes tree. */
export function TreeFileRow({
  depth, icon = "file", iconClass = "faint", label, badge, selected, rowClass, mainClass, lead, end, trailing, href, onClick,
}: BaseProps & { href?: string; onClick?: (e: MouseEvent) => void }) {
  const inner = (
    <>
      <TreeGuides depth={depth} />
      <span class="tree-spacer" aria-hidden="true" />
      {badge}
      <Icon name={icon} size={15} class={iconClass + " shrink-0"} />
      <span class="tree-label">{label}</span>
      {end && <span class="tree-end">{end}</span>}
    </>
  );
  const cls = ["tree-main", mainClass].filter(Boolean).join(" ");
  return (
    <div class={["tree-row tree-file", selected && "sel", rowClass].filter(Boolean).join(" ")}>
      {lead}
      {href ? (
        <a class={cls} href={href} onClick={onClick}>{inner}</a>
      ) : (
        <button type="button" class={cls} onClick={onClick}>{inner}</button>
      )}
      {trailing}
    </div>
  );
}
