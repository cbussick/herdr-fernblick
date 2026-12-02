import { SaxesParser } from "saxes";

function rejectDocument(): never {
  throw new Error("Unsupported SVG document");
}

// Recognize a complete SVG document, not arbitrary XML or HTML containing <svg>.
// This is file validation, not sanitization: direct navigation is isolated by
// the response's CSP. Never inject the returned bytes into application markup.
export function isSvgPreview(bytes: Buffer): boolean {
  const parser = new SaxesParser({ xmlns: true });
  parser.on("doctype", rejectDocument);
  parser.on("processinginstruction", rejectDocument);
  parser.on("xmldecl", ({ encoding }) => {
    if (encoding && !/^utf-8$/i.test(encoding)) {
      rejectDocument();
    }
  });
  let depth = 0;
  parser.on("opentag", ({ local, uri }) => {
    if (depth === 0 && (local !== "svg" || uri !== "http://www.w3.org/2000/svg")) {
      rejectDocument();
    }
    // Bound the namespace stack as well as the file size.
    if (++depth > 256) {
      rejectDocument();
    }
  });
  parser.on("closetag", () => {
    depth--;
  });
  try {
    parser.write(new TextDecoder("utf-8", { fatal: true }).decode(bytes)).close();
    return true;
  } catch {
    return false;
  }
}

// The same URL is used in <img> and by the lightbox's "Open link" action.
// Direct navigation must not grant an SVG scripts, network loads or app origin.
export const svgPreviewPolicy =
  "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
