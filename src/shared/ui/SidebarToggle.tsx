import { PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen } from "lucide-react";
import styles from "./SidebarToggle.module.css";

export function SidebarToggle({
  side,
  name,
  open,
  controls,
  onClick,
}: {
  side: "left" | "right";
  name: string;
  open: boolean;
  controls: string;
  onClick: () => void;
}) {
  const Icon =
    side === "left"
      ? open
        ? PanelLeftClose
        : PanelLeftOpen
      : open
        ? PanelRightClose
        : PanelRightOpen;
  const action = open ? "Einklappen" : "Ausklappen";
  const label = `${action}: ${name}`;
  return (
    <button
      lang="de"
      className={styles.toggle}
      data-ui="sidebar-toggle"
      type="button"
      title={label}
      aria-label={label}
      aria-controls={controls}
      aria-expanded={open}
      onClick={(event) => {
        event.currentTarget.focus({ preventScroll: true });
        onClick();
      }}
    >
      <Icon aria-hidden="true" size={18} />
      {action}
    </button>
  );
}
