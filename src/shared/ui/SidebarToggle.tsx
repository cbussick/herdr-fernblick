import { PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen } from "lucide-react";
import type { Ref } from "react";
import styles from "./SidebarToggle.module.css";

export function SidebarToggle({
  side,
  name,
  open,
  controls,
  onClick,
  ref,
}: {
  side: "left" | "right";
  name: string;
  open: boolean;
  controls: string;
  onClick: () => void;
  ref?: Ref<HTMLButtonElement>;
}) {
  const Icon =
    side === "left"
      ? open
        ? PanelLeftClose
        : PanelLeftOpen
      : open
        ? PanelRightClose
        : PanelRightOpen;
  const label = `${open ? "Collapse" : "Expand"} ${name}`;
  return (
    <button
      ref={ref}
      className={styles.toggle}
      data-ui="sidebar-toggle"
      type="button"
      title={label}
      aria-label={label}
      aria-controls={controls}
      aria-expanded={open}
      onClick={onClick}
    >
      <Icon aria-hidden="true" size={24} />
    </button>
  );
}
