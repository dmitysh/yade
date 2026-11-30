import { useEffect, type RefObject } from "react";

export function shellPaths(paths: string[]) {
  return paths.map(path => {
    if (/^[\p{L}\p{N}/_.-]+$/u.test(path)) return path;
    if (/[\x00-\x1f\x7f-\x9f]/.test(path)) {
      // Управляющие символы в имени должны остаться частью аргумента, а не вводом терминала.
      return "$'" + path.replace(/[\\'\x00-\x1f\x7f-\x9f]/g, character => {
        if (character === "'" || character === "\\") return "\\" + character;
        return "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0");
      }) + "'";
    }
    return "'" + path.replaceAll("'", "'\\''") + "'";
  }).join(" ");
}

export function listenForPathPaste(element: HTMLElement, paste: (paths: string[]) => void) {
  const listener = (event: Event) => paste((event as CustomEvent<string[]>).detail);
  element.addEventListener("yade-paste-paths", listener);
  return () => element.removeEventListener("yade-paste-paths", listener);
}

export function usePathPaste(input: RefObject<HTMLTextAreaElement | null>, format: (paths: string[]) => string) {
  useEffect(() => {
    const element = input.current;
    if (!element) return;
    return listenForPathPaste(element, paths => {
      if (element === document.activeElement && !element.readOnly && !element.disabled) {
        document.execCommand("insertText", false, format(paths));
      }
    });
  });
}
