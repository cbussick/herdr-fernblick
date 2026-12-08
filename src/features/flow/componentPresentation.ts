import { createContext } from "react";
import type { CSSProperties } from "react";
import {
  Box,
  Cloud,
  Code,
  Database,
  FileText,
  Globe,
  Heart,
  Image,
  Layout,
  List,
  Lock,
  Mail,
  MessageSquare,
  PanelTop,
  Server,
  SquareDashed,
  Settings,
  Table,
  Type,
  User,
  Users,
  Zap,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ComponentData, Kind } from "./model";
import { flowCatalog } from "../../../packages/pi-live-chat/flowProtocol";

type AccentStyle = CSSProperties & { "--accent": string };
export const icons = {
  user: { label: "User", component: User },
  users: { label: "Users", component: Users },
  server: { label: "Server", component: Server },
  database: { label: "Database", component: Database },
  cloud: { label: "Cloud", component: Cloud },
  globe: { label: "Globe", component: Globe },
  lock: { label: "Lock", component: Lock },
  code: { label: "Code", component: Code },
  settings: { label: "Settings", component: Settings },
  zap: { label: "Activity", component: Zap },
  mail: { label: "Mail", component: Mail },
  heart: { label: "Heart", component: Heart },
  box: { label: "Boundary", component: Box },
  layout: { label: "Card", component: Layout },
  list: { label: "Detail", component: List },
  table: { label: "Table", component: Table },
  message: { label: "Comment", component: MessageSquare },
  file: { label: "Document", component: FileText },
  image: { label: "Image", component: Image },
} satisfies Record<string, { label: string; component: LucideIcon }>;

// Picker glyphs describe the element type, not a particular node's content.
const pickerIcons = {
  boundary: SquareDashed,
  card: PanelTop,
  icon: Image,
  detail: List,
  table: Table,
  comment: MessageSquare,
} satisfies Record<Exclude<Kind, "image">, LucideIcon>;
export const pickerItems = [
  // Image nodes originate from clipboard files, not empty component templates.
  ...flowCatalog.flatMap(({ id, name, description }) =>
    id === "image" ? [] : [{ id, name, description, Glyph: pickerIcons[id] }],
  ),
  { id: "text" as const, name: "Text", description: "A plain text label or heading.", Glyph: Type },
];

export const EditContext = createContext<(id: string) => void>(() => {});
export function componentStyle(data: ComponentData): AccentStyle {
  return { "--accent": data.color };
}
