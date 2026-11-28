import { createContext } from "react";

export const InkContext = createContext<ReadonlySet<string>>(new Set());
