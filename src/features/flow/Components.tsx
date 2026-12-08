import { memo, useContext } from "react";
import { Handle, NodeResizer } from "@xyflow/react";
import type { NodeProps } from "@xyflow/react";
import { Box, Pencil } from "lucide-react";
import type { ComponentData, ComponentNode } from "./model";
import { handleLayout } from "./handleLayout";
import { componentStyle, EditContext, icons } from "./componentPresentation";
import styles from "./Playground.module.css";

export function Icon({ name, size = 24 }: { name: string; size?: number }) {
  const Glyph = Object.entries(icons).find(([key]) => key === name)?.[1].component ?? Box;
  return <Glyph size={size} strokeWidth={1.7} aria-hidden="true" />;
}

function Picture({ data }: { data: ComponentData }) {
  return data.image ? (
    <img className={styles["node-image"]} src={data.image} alt="" draggable={false} />
  ) : data.icon ? (
    <Icon name={data.icon} />
  ) : null;
}
export const ComponentContent = memo(function ComponentContent({ data }: { data: ComponentData }) {
  const showPicture = !!(data.image || data.icon);
  if (data.kind === "image") {
    return (
      <img
        className={styles["standalone-image"]}
        src={data.image}
        alt={data.title}
        draggable={false}
      />
    );
  }
  if (data.kind === "boundary") {
    return (
      <div className={styles["boundary-label"]}>
        {showPicture && <Picture data={data} />}
        <span>{data.title || "Boundary"}</span>
      </div>
    );
  }
  if (data.kind === "icon") {
    return (
      <div className={styles["icon-content"]}>
        <div className={styles["icon-tile"]}>{showPicture && <Picture data={data} />}</div>
        <strong>{data.title || "Untitled"}</strong>
        {data.subtitle && <span className={styles["subtitle"]}>{data.subtitle}</span>}
      </div>
    );
  }
  return (
    <>
      <header className={styles["node-heading"]}>
        {showPicture && (data.kind !== "card" || !data.image) && (
          <div className={styles["small-tile"]}>
            <Picture data={data} />
          </div>
        )}
        <div>
          <strong>{data.title || "Untitled"}</strong>
          {data.subtitle && <div className={styles["subtitle"]}>{data.subtitle}</div>}
        </div>
      </header>
      {data.kind === "card" && data.image && (
        <img className={styles["card-image"]} src={data.image} alt="" draggable={false} />
      )}
      {(data.kind === "card" || data.kind === "comment") && data.body && (
        <p className={styles["body"]}>{data.body}</p>
      )}
      {data.kind === "detail" && (
        <div className={styles["detail-fields"]}>
          {data.fields.map((field, index) => (
            <div
              key={index}
              className={field.type === "group" ? styles["group-field"] : styles["detail-field"]}
              style={{ background: field.color || undefined }}
            >
              {field.label && <span className={styles["field-label"]}>{field.label}</span>}
              <span>{field.value || "—"}</span>
            </div>
          ))}
        </div>
      )}
      {data.kind === "table" && (
        <div
          className={`${styles["table-wrap"]} ${styles["no-drag"]} ${styles["no-pan"]} ${styles["no-wheel"]}`}
        >
          <table className={styles["node-table"]}>
            <thead>
              <tr>
                {data.columns.map((column, i) => (
                  <th key={i}>{column || "Column"}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.rows.map((row, i) => (
                <tr key={i}>
                  {row.map((cell, j) => (
                    <td key={j}>{cell || "—"}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
});
export function ComponentView({ id, data, selected, isConnectable }: NodeProps<ComponentNode>) {
  const edit = useContext(EditContext);
  const image = data.kind === "image";
  return (
    <div
      className={styles["component"]}
      style={componentStyle(data)}
      data-kind={data.kind}
      data-selected={selected}
      data-attachment-node={id}
      data-testid={`component-${id}`}
    >
      <NodeResizer
        isVisible={selected}
        minWidth={image ? 1 : data.kind === "boundary" ? 260 : data.kind === "icon" ? 110 : 220}
        minHeight={image ? 1 : data.kind === "boundary" ? 180 : 80}
        keepAspectRatio={image}
        color={data.color}
        handleClassName={styles["no-drag"]}
        lineClassName={styles["no-drag"]}
      />
      {handleLayout.map((slot) => (
        <Handle
          key={slot.id}
          type="source"
          id={slot.id}
          isConnectable={isConnectable}
          isConnectableStart={isConnectable}
          style={slot.style}
          position={slot.position}
          className={`${styles["handle"]} ${styles["no-drag"]}`}
        />
      ))}
      <ComponentContent data={data} />
      {selected && !image && (
        <button
          type="button"
          className={`${styles["edit-badge"]} ${styles["no-drag"]}`}
          aria-label={`Edit ${data.title || "component"}`}
          onClick={(event) => {
            event.stopPropagation();
            edit(id);
          }}
        >
          <Pencil size={13} /> Edit
        </button>
      )}
    </div>
  );
}
