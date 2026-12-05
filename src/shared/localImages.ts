// The backend accepts only absolute VPS paths, never browser-relative URLs.
export function isLocalImagePath(value: string): boolean {
  return (
    value.startsWith("/") &&
    !value.startsWith("//") &&
    value.length <= 4096 &&
    // eslint-disable-next-line no-control-regex -- Reject control characters in filesystem paths.
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

// Shared by image previews and explicit wiki file links; never discover vaults.
export function resolveLocalPath(destination: string, cwd?: string): string | undefined {
  let path = destination;
  try {
    path = decodeURIComponent(destination);
  } catch {
    // A literal percent sign is legal in a Linux filename.
  }
  if (!destination.startsWith("/")) {
    // Relative filesystem paths need the Pi session's directory. Never fall back
    // to the browser URL/server cwd or reinterpret schemes, network paths or ~.
    if (
      !cwd ||
      !isLocalImagePath(cwd) ||
      !path ||
      /^[a-z][a-z\d+.-]*:/i.test(path) ||
      /^[\\/~#?]/.test(path)
    ) {
      return;
    }
    // Preserve ./ and ../ for filesystem resolution, including directory symlinks.
    path = `${cwd.replace(/\/+$/, "")}/${path}`;
  }
  if (isLocalImagePath(path)) {
    return path;
  }
}

export const wikiImageSuffix = /\.(?:png|jpe?g|gif|webp|svg)$/i;

export function isWikiImageStem(path: string) {
  return /\/[^/.]+$/.test(path);
}

const localImageEndpoint = "/api/local-images?";
const imageUrl = (path: string) => `${localImageEndpoint}path=${encodeURIComponent(path)}`;

// path is already decoded and resolved against the session cwd.
export function wikiImageSource(path: string): string | undefined {
  if (wikiImageSuffix.test(path)) {
    return imageUrl(path);
  }
  if (isWikiImageStem(path)) {
    return imageUrl(path) + "&match=stem";
  }
}

export function localImageFailureHint(src: string) {
  if (src.startsWith(localImageEndpoint)) {
    const params = new URLSearchParams(src.slice(localImageEndpoint.length));
    const path = params.get("path");
    if (path) {
      return params.get("match") === "stem"
        ? `No preview for “${path}”. Check the directory and include the exact image extension.`
        : `Image unavailable at “${path}”.`;
    }
  }
}

export function localImageSource(destination: string, cwd?: string): string | undefined {
  const path = resolveLocalPath(destination, cwd);
  if (path) {
    return imageUrl(path);
  }
}
