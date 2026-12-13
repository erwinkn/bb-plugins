import { experimental_useCodeTheme as useCodeTheme } from "@get-bb/plugin-sdk/app";
import type { FileContents } from "@pierre/diffs";
import { Editor, type EditorFactory } from "@pierre/diffs/edit";
import { EditProvider, File, Virtualizer } from "@pierre/diffs/react";
import { useLayoutEffect, useRef, useState } from "react";

import { isMarkdown } from "../shared/files";

const createEditor: EditorFactory<undefined, undefined> = (type, options) => new Editor(type, options);

// Pierre resolves its theme on the shadow host. Keep Shiki's tokens but use BB's
// surface for the editor, including the sticky gutter and virtualized rows.
const editorCSS = `
  :host {
    background-color: var(--background);
    --diffs-bg: var(--background);
    --diffs-bg-buffer: var(--background);
    --diffs-bg-context: var(--background);
    --diffs-bg-context-gutter: var(--background);
  }
  [data-editor-active-line] {
    --diffs-line-bg: color-mix(in srgb, var(--accent) 45%, var(--background));
    --diffs-editor-line-highlight-border: transparent;
  }
`;

// Focus alone leaves a fresh document without a caret and drops initial input.
function focus(editor: Editor<"file">) {
  editor.focus({ preventScroll: true, lineNumber: editor.getViewState().selections?.length ? undefined : 1 });
}

export function FileEditor({
  path,
  text,
  visible,
  autoFocus,
  onChange,
}: {
  path: string;
  text: string;
  visible: boolean;
  autoFocus: boolean;
  onChange: (text: string) => void;
}) {
  const { theme, mode } = useCodeTheme();
  const markdown = isMarkdown(path);
  const editor = useRef<Editor<"file"> | null>(null);
  const focusPending = useRef(false);
  const current = useRef(text);
  const revision = useRef(0);
  const [file, setFile] = useState<FileContents>(() => ({
    name: path,
    contents: text,
    lang: markdown ? "markdown" : undefined,
  }));

  // Pierre owns the buffer. Echoing each edit back as a file replacement breaks undo
  // and selection. Change the key on external replacements, even a revert to the initial text.
  useLayoutEffect(() => {
    if (text === current.current) return;
    current.current = text;
    const cacheKey = String(++revision.current);
    setFile((prev) => ({ ...prev, contents: text, cacheKey }));
  }, [text]);

  useLayoutEffect(() => {
    if (!visible) focusPending.current = false;
    else if (autoFocus || markdown) {
      if (editor.current) focus(editor.current);
      else focusPending.current = true;
    }
  }, [visible, autoFocus, markdown]);

  return (
    <div
      hidden={!visible}
      className="h-full min-h-0 bg-background"
      onClick={(event) => {
        if (event.target instanceof HTMLDivElement && editor.current) focus(editor.current);
      }}
    >
      <EditProvider createEditor={createEditor}>
        <Virtualizer className="h-full overflow-auto">
          <File
            edit
            disableWorkerPool
            file={file}
            options={{
              disableFileHeader: true,
              unsafeCSS: editorCSS,
              useTokenTransformer: true,
              // BB resolves useCodeTheme in the same Pierre runtime that renders File.
              theme: theme?.name ?? `pierre-${mode}`,
              themeType: theme?.type ?? mode,
              preferredHighlighter: "shiki-js",
              overflow: markdown ? "wrap" : "scroll",
            }}
            editorOptions={{
              ownsVerticalViewport: true,
              onAttach(instance) {
                editor.current = instance;
                if (focusPending.current) focus(instance);
                focusPending.current = false;
              },
            }}
            onEditChange={({ file: { contents } }) => {
              if (contents === current.current) return;
              current.current = contents;
              onChange(contents);
            }}
          />
        </Virtualizer>
      </EditProvider>
    </div>
  );
}
