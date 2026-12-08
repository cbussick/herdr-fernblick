import { isDomElement, isHtmlElement } from "../../shared/lib/dom";
import { createPortal } from "react-dom";
import type { BoardEditorProps } from "../whiteboard/editorTypes";
import type { BoardScene } from "../../../packages/pi-live-chat/boardProtocol";
import {
  toDiagram,
  fromDiagram,
  exportFlowScene,
  importFlowScene,
  readBoardImage,
  verifySceneImages,
  MAX_FLOW_BACKUP_BYTES,
  replacementScene,
} from "./scene";
import type { DecodedBoardImage } from "./scene";
import "@xyflow/react/dist/style.css";
import "@fontsource/nunito/400.css";
import "@fontsource/nunito/600.css";
import "@fontsource/nunito/700.css";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ClipboardEvent } from "react";
import {
  addEdge,
  applyEdgeChanges,
  applyNodeChanges,
  ConnectionMode,
  Controls,
  MarkerType,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  SelectionMode,
  useReactFlow,
  useStoreApi,
} from "@xyflow/react";
import type {
  Connection,
  Edge,
  EdgeChange,
  IsValidConnection,
  NodeChange,
  XYPosition,
  NodeMouseHandler,
  EdgeMouseHandler,
} from "@xyflow/react";
import { Copy, Download, Pencil, RotateCcw, Search, Trash2, X } from "lucide-react";
import { ComponentView, Icon } from "./Components";
import { EditContext, pickerItems } from "./componentPresentation";
import { BoardMiniMap } from "./BoardMiniMap";
import { useHandleProximity } from "./useHandleProximity";
import { usePanCamera } from "./PanCamera";
import { PlacementPreview } from "./PlacementPreview";
import type { Placement } from "./PlacementPreview";
import { PrimitiveView } from "./Primitives";
import { InlineTextEditor } from "./InlineTextEditor";
import { defaultPrimitiveProps } from "../../../packages/pi-live-chat/primitiveProtocol";
import { ColorPicker, ComponentEditor, Modal } from "./Editor";
import { DrawingTools, InkSurface, InkView } from "./Drawing";
import { InkContext } from "./inkContext";
import type { Tool } from "./Drawing";
import { applyInkCommand, isInk, maxBoardPoints } from "./ink";
import type { InkNode } from "./ink";
import { useBoardHistory } from "./history";
import { defaults, edgeOptions, makeId, makeNode } from "./model";
import type { ComponentData, ComponentNode, CanvasNode, PrimitiveNode, Kind } from "./model";
import styles from "./Playground.module.css";

const fitOptions = { padding: 0.18 };
// Keep small scenes mounted; reserve viewport checks and mount churn for larger boards.
const viewportCullingThreshold = 50;
function deselect<T extends { selected?: boolean }>(item: T): T {
  return item.selected ? { ...item, selected: false } : item;
}
const deleteKeys = ["Backspace", "Delete"];
// Reserve the primary mouse button for the marquee; retain middle-drag and touch navigation.
const middleButton = [1];
const nodeTypes = { component: ComponentView, ink: InkView, primitive: PrimitiveView };
type Editing = { data: ComponentData; id?: string };
function Playground(props: BoardEditorProps) {
  const { scene, generation, locked, onError } = props;
  const [initial] = useState(() => toDiagram(scene));
  const base = useRef(scene);
  const callbacks = useRef(props);
  useLayoutEffect(() => {
    callbacks.current = props;
  }, [props]);
  const appliedGeneration = useRef(generation);
  const pointerIds = useRef(new Set<number>());
  const idleFrame = useRef<number | null>(null);
  const [pendingImport, setPendingImport] = useState<BoardScene | null>(null);
  const replacementInFlight = useRef(false);
  const [replacementBusy, setReplacementBusy] = useState(false);
  const [nodes, setNodes] = useState(initial.nodes);
  const [edges, setEdges] = useState(initial.edges);
  const [query, setQuery] = useState("");
  const [picking, setPicking] = useState(false);
  const pickerTrigger = useRef<HTMLElement | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [placement, setPlacement] = useState<{
    draft: Placement;
    pointer: XYPosition | null;
  } | null>(null);
  const pickerPointer = useRef<XYPosition | null>(null);
  const [textDraft, setTextDraft] = useState<PrimitiveNode | null>(null);
  const visibleNodes = useMemo(
    () =>
      textDraft
        ? nodes.map((node) => (node.id === textDraft.id ? { ...node, hidden: true } : node))
        : nodes,
    [nodes, textDraft],
  );
  const [edgeEditing, setEdgeEditing] = useState<Edge | null>(null);
  const [resetting, setResetting] = useState(false);
  const [tool, setTool] = useState<Tool>("select");
  const [penColor, setPenColor] = useState("#243044");
  const [penSize, setPenSize] = useState(5);
  const [hiddenInk, setHiddenInk] = useState(new Set<string>());
  const [message, setMessage] = useState("");
  const flow = useReactFlow<CanvasNode>();
  const flowStore = useStoreApi<CanvasNode>();
  const panCamera = usePanCamera();
  const pending = useRef<"edit" | "geometry" | null>(null);
  const historyGroup = useRef<symbol | undefined>(undefined);
  const historyFrame = useRef<number | null>(null);
  const [revision, setRevision] = useState(0);
  const touch = useCallback(() => {
    historyGroup.current ??= Symbol("local board edit");
    if (historyFrame.current !== null) {
      cancelAnimationFrame(historyFrame.current);
    }
    historyFrame.current = requestAnimationFrame(() => {
      historyFrame.current = null;
      if (!pointerIds.current.size) {
        historyGroup.current = undefined;
      }
    });
    pending.current = "edit";
    setRevision((v) => v + 1);
  }, []);
  const history = useBoardHistory(
    () => base.current,
    (next) => {
      if (callbacks.current.locked || pointerIds.current.size) {
        return false;
      }
      const diagram = toDiagram(next);
      base.current = next;
      pending.current = null;
      setNodes(diagram.nodes);
      setEdges(diagram.edges);
      callbacks.current.onChange(next);
      callbacks.current.onError("");
      focusEditor();
      return true;
    },
    setMessage,
  );
  function chooseTool(next: Tool) {
    setTool(next);
    setNodes((current) => current.map(deselect));
    setEdges((current) => current.map(deselect));
  }
  function commitInk(before: Array<InkNode>, after: Array<InkNode>) {
    if (!before.length && !after.length) {
      return;
    }
    setNodes((current) => applyInkCommand(current, { before, after }, false));
    touch();
  }
  const canvas = useRef<HTMLDivElement>(null);
  const pasteRequest = useRef<symbol | null>(null);
  const insertPastedImage = useRef<(image: DecodedBoardImage) => void>(() => {});
  useLayoutEffect(
    () => () => {
      // Ignore a late read after switching, locking, or replacing the board.
      pasteRequest.current = null;
    },
    [generation, locked],
  );
  function focusEditor() {
    canvas.current
      ?.closest<HTMLElement>('[data-testid="flow-board-editor"]')
      ?.focus({ preventScroll: true });
  }
  const selected = nodes.filter((node) => node.selected);
  const selectedEdges = edges.filter((edge) => edge.selected);
  const one = selected.length === 1 ? selected[0] : undefined;
  const boundaries = nodes.filter(
    (node): node is ComponentNode => node.type === "component" && node.data.kind === "boundary",
  );
  // External generations and lock transitions invalidate local editor UI before
  // children render, rather than first committing a stale interactive canvas.
  const [incoming, setIncoming] = useState<{ generation: number; error: string | null }>({
    generation,
    error: null,
  });
  const [renderedLocked, setRenderedLocked] = useState(locked);
  if (incoming.generation !== generation) {
    try {
      const next = toDiagram(scene);
      setNodes(next.nodes);
      setEdges(next.edges);
      setHiddenInk(new Set());
      setPlacement(null);
      setTextDraft(null);
      setPicking(false);
      setEditing(null);
      setEdgeEditing(null);
      setPendingImport(null);
      setIncoming({ generation, error: null });
    } catch (error) {
      setIncoming({ generation, error: String(error) });
    }
  }
  if (renderedLocked !== locked) {
    setRenderedLocked(locked);
    if (locked) {
      setPlacement(null);
      setTextDraft(null);
      setPicking(false);
      setTool("select");
      setNodes((current) => current.map(deselect));
      setEdges((current) => current.map(deselect));
      setEditing(null);
      setEdgeEditing(null);
      setPendingImport(null);
    }
  }
  const modal = !!(
    picking ||
    editing ||
    placement ||
    textDraft ||
    edgeEditing ||
    resetting ||
    pendingImport
  );
  const canSelect = !locked && !modal && tool === "select";
  const panOnDrag = tool === "pan" || (locked && tool === "select") || (canSelect && middleButton);
  const connectionRadius = useHandleProximity(canvas, canSelect);
  const modalRef = useRef(modal);
  useEffect(() => {
    if (!modal && pickerTrigger.current) {
      if (!locked) {
        pickerTrigger.current.focus({ preventScroll: true });
      }
      pickerTrigger.current = null;
    }
  }, [modal, locked]);
  const handleKey = useEffectEvent((event: KeyboardEvent) => {
    if (
      locked ||
      !(
        isDomElement(document.activeElement) &&
        document.activeElement.closest('[data-testid="flow-board-editor"]')
      ) ||
      modal ||
      (isDomElement(event.target) &&
        event.target.closest("input, textarea, select, [contenteditable=true]"))
    ) {
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
      event.preventDefault();
      if (event.shiftKey) {
        history.redo();
      } else {
        history.undo();
      }
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "y") {
      event.preventDefault();
      history.redo();
    } else if (event.key === "Escape" && tool !== "select") {
      event.stopPropagation();
      chooseTool("select");
    }
  });
  useEffect(() => {
    const key = (event: KeyboardEvent) => handleKey(event);
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  // Effects are ordered: publish final edits before announcing gesture/modal idle.
  useLayoutEffect(() => {
    if (
      !pending.current ||
      (pending.current === "geometry" && pointerIds.current.size) ||
      appliedGeneration.current !== generation
    ) {
      return;
    }
    pending.current = null;
    try {
      const next = fromDiagram({ nodes, edges }, base.current);
      if (JSON.stringify(next) !== JSON.stringify(base.current)) {
        history.record(base.current, next, historyGroup.current);
        base.current = next;
        callbacks.current.onChange(next);
      }
      callbacks.current.onError("");
    } catch (error) {
      callbacks.current.onError(error instanceof Error ? error.message : "Invalid board");
    }
  }, [nodes, edges, revision, generation, history]);
  useLayoutEffect(() => {
    if (appliedGeneration.current === generation) {
      return;
    }
    if (incoming.error !== null) {
      onError(incoming.error);
      return;
    }
    try {
      history.reconcile(base.current, scene);
      base.current = scene;
      pending.current = null;
      historyGroup.current = undefined;
      appliedGeneration.current = generation;
    } catch (error) {
      onError(String(error));
    }
  }, [generation, scene, history, onError, incoming]);
  useEffect(() => {
    callbacks.current.onReady({
      fit: () => {
        void flow.fitView({ padding: 0.18 });
      },
    });
    return () => {
      callbacks.current.onReady(null);
      if (idleFrame.current !== null) {
        cancelAnimationFrame(idleFrame.current);
      }
      if (historyFrame.current !== null) {
        cancelAnimationFrame(historyFrame.current);
      }
      callbacks.current.onInteraction?.(false);
    };
  }, [flow]);
  useLayoutEffect(() => {
    modalRef.current = modal;
    callbacks.current.onInteraction?.(modalRef.current || pointerIds.current.size > 0);
  }, [modal, revision]);
  useEffect(() => {
    // Observe release outside the canvas too (mouse drags needn't have pointer capture).
    const finish = () => {
      if (idleFrame.current !== null) {
        cancelAnimationFrame(idleFrame.current);
      }
      // React Flow may deliver the last sample in the subsequent mouseup handler.
      idleFrame.current = requestAnimationFrame(() => {
        idleFrame.current = null;
        if (!pointerIds.current.size) {
          historyGroup.current = undefined;
          // The layout effects publish pending geometry before telling the host it is idle.
          setRevision((v) => v + 1);
        }
      });
    };
    const release = (event: PointerEvent) => {
      if (pointerIds.current.delete(event.pointerId)) {
        finish();
      }
    };
    const clearPointers = () => {
      // Background tabs may suspend animation frames; don't strand an interrupted edit.
      if (pointerIds.current.size || idleFrame.current !== null) {
        pointerIds.current.clear();
        if (idleFrame.current !== null) {
          cancelAnimationFrame(idleFrame.current);
        }
        idleFrame.current = null;
        historyGroup.current = undefined;
        setRevision((v) => v + 1);
      }
    };
    const visibility = () => {
      if (document.hidden) {
        clearPointers();
      }
    };
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", release, true);
    window.addEventListener("lostpointercapture", release, true);
    window.addEventListener("blur", clearPointers);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", release, true);
      window.removeEventListener("lostpointercapture", release, true);
      window.removeEventListener("blur", clearPointers);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);
  const edit = useCallback(
    (id: string) => {
      const node = flow.getNode(id);
      if (locked || placement) {
        return;
      }
      if (node?.type === "component" && node.data.kind !== "image") {
        setEditing({ id, data: node.data });
      } else if (node?.type === "primitive" && node.data.shape === "text") {
        setTextDraft(node);
      }
    },
    [flow, locked, placement],
  );
  function add(kind: Exclude<Kind, "image"> | "text") {
    if (locked) {
      return;
    }
    setPicking(false);
    if (nodes.length >= 300) {
      setMessage("This playground is limited to 300 components.");
      return;
    }
    setTool("select");
    if (kind === "text") {
      setPlacement({ draft: "text", pointer: pickerPointer.current });
    } else {
      setEditing({ data: defaults(kind) });
    }
  }
  function place(position: XYPosition) {
    if (!placement || locked) {
      return;
    }
    setPlacement(null);
    if (placement.draft === "text") {
      pickerTrigger.current = null;
      setTextDraft({
        id: makeId(),
        type: "primitive",
        position,
        connectable: false,
        data: {
          kind: "primitive",
          shape: "text",
          drawing: { ...defaultPrimitiveProps(), textBox: [1, 1] },
        },
      });
      return;
    }
    const node = { ...placement.draft, selected: true, position };
    // A selected boundary parents a drop inside its bounds, not elsewhere on the canvas.
    if (node.data.kind !== "boundary" && one?.data.kind === "boundary") {
      const bounds = flow.getNodesBounds([one.id]);
      const x = position.x - bounds.x,
        y = position.y - bounds.y;
      if (x >= 0 && x < bounds.width && y >= 0 && y < bounds.height) {
        node.parentId = one.id;
        node.position = { x, y };
      }
    }
    setNodes((current) =>
      [...current.map(deselect), node].toSorted(
        (a, b) => Number(b.data.kind === "boundary") - Number(a.data.kind === "boundary"),
      ),
    );
    setEdges((current) => current.map(deselect));
    touch();
  }
  function finishText(result: PrimitiveNode | null) {
    setTextDraft(null);
    if (!result || locked) {
      return;
    }
    const node = { ...result, selected: true };
    setNodes((current) =>
      current.some((n) => n.id === node.id)
        ? current.map((n) => (n.id === node.id ? node : deselect(n)))
        : [...current.map(deselect), node],
    );
    setEdges((current) => current.map(deselect));
    touch();
  }
  function save(data: ComponentData) {
    if (locked || !editing) {
      return;
    }
    setEditing(null);
    if (editing.id === undefined) {
      setPlacement({ draft: makeNode(data.kind, 0, 0, data), pointer: pickerPointer.current });
      return;
    }
    setNodes((current) =>
      current.map((node) =>
        node.id === editing.id && node.type === "component" ? { ...node, data } : node,
      ),
    );
    touch();
  }
  // React Flow mirrors these props into its subscribed store. Changing a handler's
  // identity on each position update wakes every node/edge subscriber again.
  const changeNodes = useCallback(
    (changes: Array<NodeChange<CanvasNode>>) => {
      if (locked && changes.some((c) => c.type !== "dimensions" || c.resizing)) {
        return;
      }
      setNodes((current) => applyNodeChanges(changes, current));
      if (
        changes.some(
          (c) => c.type !== "select" && (c.type !== "dimensions" || c.resizing !== undefined),
        )
      ) {
        if (
          pointerIds.current.size &&
          changes.every(
            (c) => c.type === "position" || c.type === "dimensions" || c.type === "select",
          )
        ) {
          pending.current ??= "geometry";
        } else {
          touch();
        }
      }
    },
    [locked, touch],
  );
  const changeEdges = useCallback(
    (changes: Array<EdgeChange>) => {
      if (locked) {
        return;
      }
      // A marquee selects nodes. React Flow also emits a positive selection change
      // for every incident edge, even when its other endpoint is outside the box.
      const accepted = flowStore.getState().userSelectionRect
        ? changes.filter((change) => change.type !== "select" || !change.selected)
        : changes;
      if (!accepted.length) {
        return;
      }
      setEdges((current) => applyEdgeChanges(accepted, current));
      if (changes.some((c) => c.type !== "select")) {
        touch();
      }
    },
    [locked, touch, flowStore],
  );
  const openNode = useCallback<NodeMouseHandler<CanvasNode>>((_, node) => edit(node.id), [edit]);
  const openEdge = useCallback<EdgeMouseHandler>(
    (_, edge) => {
      if (!locked) {
        setEdgeEditing({ ...edge });
      }
    },
    [locked],
  );
  const validConnection = useCallback<IsValidConnection>(
    (connection) =>
      connection.source !== connection.target &&
      flow.getNode(connection.source)?.type === "component" &&
      flow.getNode(connection.target)?.type === "component",
    [flow],
  );
  const connect = useCallback(
    (connection: Connection) => {
      if (locked) {
        return;
      }
      if (edges.length >= 1000) {
        setMessage("This playground is limited to 1,000 connections.");
        return;
      }
      setEdges((current) => addEdge({ ...connection, ...edgeOptions, id: makeId() }, current));
      touch();
    },
    [locked, edges.length, touch],
  );
  function duplicate() {
    if (locked) {
      return;
    }
    const originals = nodes.filter(
      (n) => n.selected || (n.parentId && selected.some((parent) => parent.id === n.parentId)),
    );
    if (nodes.length + originals.length > 300) {
      setMessage("Not duplicated: the canvas would exceed 300 components.");
      return;
    }
    const entries = originals.map((node) => ({ node, id: makeId() }));
    const ids = new Map(entries.map(({ node, id }) => [node.id, id]));
    const copies: Array<CanvasNode> = entries.map(({ node: n, id }) => ({
      ...structuredClone(n),
      id,
      selected: true,
      position: {
        x: n.position.x + (n.parentId && ids.has(n.parentId) ? 0 : 35),
        y: n.position.y + (n.parentId && ids.has(n.parentId) ? 0 : 35),
      },
      parentId: n.parentId ? ids.get(n.parentId) || n.parentId : undefined,
    }));
    const copiedEdges = edges.flatMap((edge) => {
      const source = ids.get(edge.source);
      const target = ids.get(edge.target);
      return source && target ? [{ ...edge, id: makeId(), source, target, selected: false }] : [];
    });
    if (edges.length + copiedEdges.length > 1000) {
      setMessage("Not duplicated: the canvas would exceed 1,000 connections.");
      return;
    }
    if (
      [...nodes, ...copies].filter(isInk).reduce((sum, n) => sum + n.data.points.length, 0) >
      maxBoardPoints
    ) {
      setMessage("Not duplicated: the canvas would exceed the drawing point limit.");
      return;
    }
    setNodes((current) => [...current.map(deselect), ...copies]);
    setEdges((current) => [...current, ...copiedEdges]);
    touch();
  }
  function reparent(parentId: string) {
    if (locked || one?.type !== "component" || one.data.kind === "boundary") {
      return;
    }
    const oldParent = nodes.find((n) => n.id === one.parentId);
    const parent = nodes.find((n) => n.id === parentId);
    setNodes((current) =>
      current.map((n) =>
        n.id !== one.id
          ? n
          : {
              ...n,
              parentId: parent?.id,
              position: {
                x: n.position.x + (oldParent?.position.x || 0) - (parent?.position.x || 0),
                y: n.position.y + (oldParent?.position.y || 0) - (parent?.position.y || 0),
              },
            },
      ),
    );
    touch();
  }
  useLayoutEffect(() => {
    insertPastedImage.current = ({ url, width: naturalWidth, height: naturalHeight }) => {
      const bounds = canvas.current?.getBoundingClientRect();
      if (
        locked ||
        modal ||
        pointerIds.current.size ||
        pending.current ||
        appliedGeneration.current !== generation ||
        !bounds?.width ||
        !bounds.height
      ) {
        setMessage("Image not pasted. Focus the canvas and try again.");
        return;
      }

      const zoom = flow.getZoom();
      const scale = Math.min(
        1,
        400 / Math.max(naturalWidth, naturalHeight),
        (bounds.width * 0.8) / (zoom * naturalWidth),
        (bounds.height * 0.8) / (zoom * naturalHeight),
      );
      const width = Math.max(1, naturalWidth * scale);
      const height = Math.max(1, naturalHeight * scale);
      const center = flow.screenToFlowPosition({
        x: bounds.left + bounds.width / 2,
        y: bounds.top + bounds.height / 2,
      });
      const node = makeNode("image", center.x - width / 2, center.y - height / 2, {
        ...defaults("image"),
        title: "Pasted image",
        image: url,
      });
      node.style = { width, height };
      node.selected = true;
      const nextNodes = [...nodes.map(deselect), node];
      const nextEdges = edges.map(deselect);
      // Validate before touching the canvas or history, so a rejected asset leaves
      // the board editable without an invalid card blocking subsequent saves.
      const next = fromDiagram({ nodes: nextNodes, edges: nextEdges }, base.current);
      history.record(base.current, next);
      base.current = next;
      setTool("select");
      setNodes(nextNodes);
      setEdges(nextEdges);
      setMessage("");
      callbacks.current.onChange(next);
      callbacks.current.onError("");
    };
  });

  function pasteImage(event: ClipboardEvent<HTMLDivElement>) {
    if (
      event.defaultPrevented ||
      locked ||
      modal ||
      pointerIds.current.size ||
      !isDomElement(event.target) ||
      !event.currentTarget.contains(event.target) ||
      event.target.closest(
        "input, textarea, select, [contenteditable]:not([contenteditable=false])",
      )
    ) {
      return;
    }
    const file = Array.from(event.clipboardData.files).find((item) =>
      item.type.startsWith("image/"),
    );
    if (!file) {
      return;
    }
    event.preventDefault();
    if (pasteRequest.current) {
      setMessage("Wait for the current image to finish loading, then try again.");
      return;
    }
    const request = Symbol();
    pasteRequest.current = request;
    void (async () => {
      try {
        const image = await readBoardImage(file);
        if (pasteRequest.current === request) {
          insertPastedImage.current(image);
        }
      } catch (error) {
        if (pasteRequest.current === request) {
          setMessage(error instanceof Error ? error.message : "Could not paste image.");
        }
      } finally {
        if (pasteRequest.current === request) {
          pasteRequest.current = null;
        }
      }
    })();
  }

  function clearDrawing() {
    if (locked || replacementInFlight.current) {
      return;
    }
    chooseTool("select");
    setNodes([]);
    setEdges([]);
    touch();
    setResetting(false);
  }
  async function replaceDrawing(source: BoardScene) {
    if (locked || replacementInFlight.current) {
      return;
    }
    const before = base.current;
    replacementInFlight.current = true;
    setReplacementBusy(true);
    try {
      await callbacks.current.onBeforeReplace?.();
      if (callbacks.current.locked || base.current !== before) {
        throw new Error("Drawing changed while preserving recovery. Try again.");
      }
      const next = replacementScene(source, before);
      const diagram = toDiagram(next);
      base.current = next;
      pending.current = null;
      history.clear();
      chooseTool("select");
      setNodes(diagram.nodes);
      setEdges(diagram.edges);
      callbacks.current.onChange(next);
      callbacks.current.onError("");
      setPendingImport(null);
      setResetting(false);
      requestAnimationFrame(() => void flow.fitView({ padding: 0.18 }));
    } catch (error) {
      callbacks.current.onError(
        error instanceof Error ? error.message : "Could not preserve recovery",
      );
    } finally {
      replacementInFlight.current = false;
      setReplacementBusy(false);
    }
  }
  function download() {
    const url = URL.createObjectURL(
      new Blob([exportFlowScene(base.current)], { type: "application/json" }),
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = "whiteboard.flow.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  const libraryContent = picking && (
    <>
      <label className={styles["search"]}>
        <Search size={16} />
        <input
          aria-label="Find a component"
          placeholder="Find a component…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      <div className={styles["library-items"]}>
        {pickerItems
          .filter(({ name, description }) =>
            `${name} ${description}`.toLowerCase().includes(query.toLowerCase()),
          )
          .map(({ id, name, description, Glyph }) => (
            <button
              type="button"
              key={id}
              className={styles["library-item"]}
              disabled={locked}
              onClick={() => add(id)}
              aria-label={`Add ${name}`}
            >
              <span className={styles["library-icon"]}>
                <Glyph size={21} strokeWidth={1.7} aria-hidden="true" />
              </span>
              <span>
                <strong>{name}</strong>
                <small>{description}</small>
              </span>
            </button>
          ))}
      </div>
    </>
  );
  const headerActions = (
    <div className={styles["header-actions"]}>
      <label className={styles["upload"]}>
        Import
        <input
          disabled={locked || !!placement}
          type="file"
          aria-label="Import flow JSON"
          accept=".json,application/json"
          onChange={(e) => {
            void (async () => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (!file) {
                return;
              }
              try {
                if (file.size > MAX_FLOW_BACKUP_BYTES) {
                  throw new Error("Import exceeds 12 MiB");
                }
                const next = importFlowScene(await file.text());
                await verifySceneImages(next);
                if (!callbacks.current.locked) {
                  setPendingImport(next);
                }
              } catch (error) {
                onError(String(error));
              }
            })();
          }}
        />
      </label>
      <button
        type="button"
        className={styles["secondary"]}
        disabled={locked}
        aria-label="Download"
        title="Download"
        aria-haspopup={props.onDownload ? "menu" : undefined}
        aria-expanded={props.onDownload ? !!props.downloadMenuOpen : undefined}
        aria-controls={props.downloadMenuOpen ? "board-download-menu" : undefined}
        onClick={(event) => (props.onDownload ? props.onDownload(event.currentTarget) : download())}
      >
        <Download size={16} />
        <span>Download</span>
      </button>
      <button
        type="button"
        disabled={locked || !!placement}
        className={styles["secondary"]}
        aria-label="Clear canvas"
        title="Clear canvas"
        onClick={() => setResetting(true)}
      >
        <RotateCcw size={16} />
        <span>Clear</span>
      </button>
    </div>
  );
  return (
    <div
      className={styles["app"]}
      data-testid="flow-board-editor"
      tabIndex={0}
      aria-label="Whiteboard canvas"
      onPaste={pasteImage}
      onPointerUpCapture={(event) => {
        if (editing || picking) {
          pickerPointer.current =
            event.pointerType === "touch" ? null : { x: event.clientX, y: event.clientY };
        }
      }}
      onKeyDownCapture={() => {
        if (editing || picking) {
          pickerPointer.current = null;
        }
      }}
      onPointerDownCapture={(e) => {
        if (!(isDomElement(e.target) && e.target.closest("input,textarea,select,button"))) {
          e.currentTarget.focus({ preventScroll: true });
        }
        if (locked) {
          return;
        }
        if (!pointerIds.current.size) {
          historyGroup.current = Symbol("pointer edit");
        }
        pointerIds.current.add(e.pointerId);
        callbacks.current.onInteraction?.(true);
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && (modal || tool !== "select")) {
          e.stopPropagation();
          if (placement) {
            e.preventDefault();
            setPlacement(null);
          } else if (!modal) {
            e.preventDefault();
            chooseTool("select");
          }
        }
      }}
    >
      {props.headerActions === undefined ? (
        <header className={styles["app-header"]}>
          <h1>Component canvas</h1>
          {headerActions}
        </header>
      ) : props.headerActions ? (
        createPortal(headerActions, props.headerActions)
      ) : null}
      <div className={styles["workspace"]}>
        <main
          ref={canvas}
          className={styles["canvas"]}
          aria-label="Diagram canvas"
          data-tool={tool}
          data-single-node-selected={!!one}
          data-testid="canvas"
        >
          <EditContext.Provider value={edit}>
            <InkContext.Provider value={hiddenInk}>
              <ReactFlow<CanvasNode>
                nodes={visibleNodes}
                edges={edges}
                nodeTypes={nodeTypes}
                onNodesChange={changeNodes}
                onEdgesChange={changeEdges}
                onConnect={connect}
                connectionMode={ConnectionMode.Loose}
                isValidConnection={validConnection}
                onNodeDoubleClick={openNode}
                onEdgeDoubleClick={openEdge}
                onlyRenderVisibleElements={nodes.length + edges.length >= viewportCullingThreshold}
                defaultEdgeOptions={edgeOptions}
                fitView={initial.nodes.length > 0}
                fitViewOptions={fitOptions}
                minZoom={0.15}
                maxZoom={2}
                noDragClassName={styles["no-drag"]}
                noPanClassName={styles["no-pan"]}
                noWheelClassName={styles["no-wheel"]}
                deleteKeyCode={locked || modal || tool !== "select" ? null : deleteKeys}
                nodesDraggable={canSelect}
                nodesConnectable={canSelect}
                connectionRadius={connectionRadius}
                elementsSelectable={canSelect}
                selectionOnDrag={canSelect}
                selectionMode={SelectionMode.Partial}
                onSelectionEnd={() => {
                  if (one) {
                    // The lone node, not the hidden group drag handle, takes arrow keys.
                    canvas.current
                      ?.querySelector<HTMLElement>(".react-flow__node.selected")
                      ?.focus({ preventScroll: true });
                  }
                }}
                autoPanOnSelection={false}
                nodesFocusable={!placement}
                edgesFocusable={!placement}
                onMoveStart={panCamera.start}
                onMoveEnd={panCamera.end}
                panOnDrag={panOnDrag}
                panActivationKeyCode="Space"
                zoomOnDoubleClick={tool === "select" || tool === "pan"}
                elevateNodesOnSelect={false}
                attributionPosition="bottom-left"
                proOptions={{ hideAttribution: false }}
              >
                {panCamera.backdrop}
                {placement && (
                  <PlacementPreview
                    draft={placement.draft}
                    initialPointer={placement.pointer}
                    onPlace={place}
                    onCancel={() => setPlacement(null)}
                  />
                )}
                {textDraft && (
                  <InlineTextEditor key={textDraft.id} node={textDraft} onFinish={finishText} />
                )}
                {!locked && !modal && (tool === "draw" || tool === "erase") && (
                  <InkSurface
                    key={generation}
                    tool={tool}
                    color={penColor}
                    size={penSize}
                    nodes={nodes}
                    onCommit={commitInk}
                    onHidden={setHiddenInk}
                    onMessage={setMessage}
                  />
                )}
                <Panel position="bottom-right" className={styles["canvas-footer"]}>
                  <div className={message ? styles["status-toast"] : undefined}>
                    <span role="status">{message}</span>
                    {message && (
                      <button
                        type="button"
                        className={styles["icon-button"]}
                        aria-label="Dismiss board status"
                        onClick={() => {
                          setMessage("");
                          focusEditor();
                        }}
                      >
                        <X size={16} />
                      </button>
                    )}
                  </div>
                  <div
                    className={styles["canvas-navigation"]}
                    role="group"
                    aria-label="Canvas navigation"
                  >
                    <Controls
                      className={styles["viewport-controls"]}
                      showInteractive={false}
                      fitViewOptions={fitOptions}
                    />
                    <BoardMiniMap />
                  </div>
                </Panel>
              </ReactFlow>
              <div hidden={!!placement}>
                <DrawingTools
                  tool={tool}
                  setTool={chooseTool}
                  color={penColor}
                  setColor={setPenColor}
                  size={penSize}
                  setSize={setPenSize}
                  history={history}
                  disabled={locked || modal}
                  picking={picking}
                  onAddComponent={() => {
                    pickerTrigger.current = isHtmlElement(document.activeElement)
                      ? document.activeElement
                      : null;
                    setQuery("");
                    setPicking(true);
                  }}
                />
              </div>
              {!locked &&
                !placement &&
                !textDraft &&
                tool === "select" &&
                (selected.length > 0 || selectedEdges.length > 0) && (
                  <div className={styles["selection-bar"]} aria-label="Selection actions">
                    <span>{selected.length + selectedEdges.length} selected</span>
                    {((one?.type === "component" && one.data.kind !== "image") ||
                      (one?.type === "primitive" && one.data.shape === "text")) && (
                      <button
                        type="button"
                        onClick={() => edit(one.id)}
                        className={styles["secondary"]}
                      >
                        <Pencil size={15} /> Edit
                      </button>
                    )}
                    {!selected.length && selectedEdges.length === 1 && (
                      <button
                        type="button"
                        className={styles["secondary"]}
                        onClick={() => setEdgeEditing({ ...selectedEdges[0] })}
                      >
                        <Pencil size={15} /> Edit connection
                      </button>
                    )}
                    {!!selected.length && (
                      <button
                        type="button"
                        onClick={duplicate}
                        className={styles["icon-button"]}
                        aria-label="Duplicate selection"
                      >
                        <Copy size={17} />
                      </button>
                    )}
                    {one?.type === "component" && one.data.kind !== "boundary" && (
                      <select
                        aria-label="Component boundary"
                        value={one.parentId || ""}
                        onChange={(e) => reparent(e.target.value)}
                      >
                        <option value="">Outside boundaries</option>
                        {boundaries.map((b) => (
                          <option key={b.id} value={b.id}>
                            Inside {b.data.title}
                          </option>
                        ))}
                      </select>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        void flow.deleteElements({ nodes: selected, edges: selectedEdges });
                      }}
                      className={styles["icon-button"]}
                      aria-label="Delete selection"
                    >
                      <Trash2 size={17} />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setNodes((current) => current.map(deselect));
                        setEdges((current) => current.map(deselect));
                      }}
                      className={styles["icon-button"]}
                      aria-label="Clear selection"
                    >
                      <X size={16} />
                    </button>
                  </div>
                )}
              {nodes.length === 0 && !placement && !textDraft && (
                <div className={styles["empty"]}>
                  <Icon name="layout" size={34} />
                  <h2>Your canvas is ready</h2>
                  <p>Choose Add component or paste an image to get started.</p>
                </div>
              )}
            </InkContext.Provider>
          </EditContext.Provider>
        </main>
      </div>
      {picking && (
        <Modal title="Add a component" onClose={() => setPicking(false)}>
          <div className={styles["component-picker"]}>{libraryContent}</div>
        </Modal>
      )}
      {editing && (
        <ComponentEditor
          initial={editing.data}
          isNew={!editing.id}
          onSave={save}
          onBack={() => {
            setEditing(null);
            setPicking(true);
          }}
          onClose={() => setEditing(null)}
        />
      )}
      {edgeEditing && (
        <Modal title="Edit connection" onClose={() => setEdgeEditing(null)}>
          <form
            className={styles["connection-form"]}
            onSubmit={(event) => {
              event.preventDefault();
              if (locked) {
                return;
              }
              setEdges((current) =>
                current.map((edge) => (edge.id === edgeEditing.id ? edgeEditing : edge)),
              );
              touch();
              setEdgeEditing(null);
            }}
          >
            <label className={styles["form-field"]}>
              Label
              <input
                autoFocus
                maxLength={256}
                value={typeof edgeEditing.label === "string" ? edgeEditing.label : ""}
                onChange={(e) => setEdgeEditing({ ...edgeEditing, label: e.target.value })}
              />
            </label>
            <fieldset className={styles["fieldset"]}>
              <legend>Color</legend>
              <ColorPicker
                value={String(edgeEditing.style?.stroke || edgeOptions.style.stroke)}
                onChange={(stroke) =>
                  setEdgeEditing({
                    ...edgeEditing,
                    style: { ...edgeEditing.style, stroke },
                    markerEnd: { type: MarkerType.ArrowClosed, color: stroke },
                  })
                }
              />
            </fieldset>
            <footer className={styles["dialog-footer"]}>
              <button
                type="button"
                className={styles["secondary"]}
                onClick={() => setEdgeEditing(null)}
              >
                Cancel
              </button>
              <button type="submit" className={styles["primary"]}>
                Save connection
              </button>
            </footer>
          </form>
        </Modal>
      )}
      {pendingImport && (
        <Modal
          title="Replace this drawing?"
          onClose={() => {
            if (!replacementInFlight.current) {
              setPendingImport(null);
            }
          }}
        >
          <div className={styles["reset-body"]}>
            <p>
              Import replaces the current drawing. A local recovery copy is saved first; download a
              backup for longer-term storage.
            </p>
            <footer className={styles["dialog-footer"]}>
              <button
                type="button"
                className={styles["secondary"]}
                disabled={replacementBusy}
                onClick={() => setPendingImport(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className={styles["primary"]}
                disabled={locked || replacementBusy}
                onClick={() => void replaceDrawing(pendingImport)}
              >
                Replace drawing
              </button>
            </footer>
          </div>
        </Modal>
      )}
      {resetting && (
        <Modal
          title="Clear canvas?"
          size="compact"
          onClose={() => {
            if (!replacementInFlight.current) {
              setResetting(false);
            }
          }}
        >
          <div className={styles["confirmation-body"]}>
            <p>Remove all elements. You can undo this.</p>
            <footer className={styles["dialog-footer"]}>
              <button
                type="button"
                className={styles["secondary"]}
                data-autofocus
                onClick={() => setResetting(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className={styles["danger"]}
                disabled={locked}
                onClick={clearDrawing}
              >
                Clear canvas
              </button>
            </footer>
          </div>
        </Modal>
      )}
    </div>
  );
}
export default function FlowBoardEditor(props: BoardEditorProps) {
  return (
    <ReactFlowProvider>
      <Playground {...props} />
    </ReactFlowProvider>
  );
}
